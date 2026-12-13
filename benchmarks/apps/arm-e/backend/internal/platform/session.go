package platform

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"database/sql"
	"encoding/hex"
	"errors"
	"net/http"
	"strings"
	"sync"
	"time"
)

// CookieName is the HttpOnly session cookie.
const CookieName = "ocf_session"

// CSRFHeader carries the session-bound CSRF token on mutating requests.
const CSRFHeader = "X-CSRF-Token"

// LoginFailureWindow and LoginFailureLimit define the login rate limit. The
// limit counts failed attempts only, so a normal test run never reaches it.
const (
	LoginFailureWindow = time.Minute
	LoginFailureLimit  = 20
)

// User is one stored CMS account.
type User struct {
	ID          string
	Email       string
	DisplayName string
	Role        string
	Active      bool
	CreatedAt   time.Time
}

// UserView is the wire shape of a user. It never carries credential material.
type UserView struct {
	ID          string `json:"id"`
	Email       string `json:"email"`
	DisplayName string `json:"displayName"`
	Role        string `json:"role"`
	Active      bool   `json:"active"`
	CreatedAt   string `json:"createdAt"`
}

// View converts a stored user into its public representation.
func (u User) View() UserView {
	return UserView{
		ID: u.ID, Email: u.Email, DisplayName: u.DisplayName,
		Role: u.Role, Active: u.Active, CreatedAt: FormatTime(u.CreatedAt),
	}
}

// Session is one live server-stored session.
type Session struct {
	TokenHash string
	CSRFToken string
	ExpiresAt time.Time
	User      User
}

// SessionView is the login and GET /me response body.
type SessionView struct {
	User      UserView `json:"user"`
	CSRFToken string   `json:"csrfToken"`
}

// View converts a session into its public representation.
func (s *Session) View() SessionView {
	return SessionView{User: s.User.View(), CSRFToken: s.CSRFToken}
}

func hashToken(token string) string {
	sum := sha256.Sum256([]byte(token))
	return hex.EncodeToString(sum[:])
}

// Authenticate resolves the session cookie into a live session. A missing,
// expired, revoked or disabled session is reported as an authentication error.
func (a *App) Authenticate(r *http.Request) (*Session, error) {
	cookie, err := r.Cookie(CookieName)
	if err != nil || cookie.Value == "" {
		return nil, errors.New("session cookie is missing")
	}
	hash := hashToken(cookie.Value)
	session := &Session{TokenHash: hash}
	row := a.DB.QueryRowContext(r.Context(),
		`SELECT s.csrf_token, s.expires_at, u.id::text, u.email, u.display_name, u.role, u.active, u.created_at
		 FROM sessions s JOIN users u ON u.id = s.user_id
		 WHERE s.id = $1 AND s.revoked_at IS NULL`, hash)
	err = row.Scan(&session.CSRFToken, &session.ExpiresAt, &session.User.ID, &session.User.Email,
		&session.User.DisplayName, &session.User.Role, &session.User.Active, &session.User.CreatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, errors.New("session is unknown or revoked")
	}
	if err != nil {
		return nil, err
	}
	if !session.User.Active || !session.ExpiresAt.After(a.Now()) {
		_ = a.RevokeSession(r.Context(), hash)
		return nil, errors.New("session is revoked")
	}
	return session, nil
}

// StartSession stores a new session, sets the cookie and returns the session.
// Every login rotates the opaque session identifier.
func (a *App) StartSession(ctx context.Context, state *State, user User) (*Session, error) {
	token := NewToken()
	session := &Session{
		TokenHash: hashToken(token),
		CSRFToken: NewToken(),
		ExpiresAt: a.Now().Add(a.Config.SessionTTL),
		User:      user,
	}
	if _, err := a.DB.ExecContext(ctx,
		`INSERT INTO sessions (id, user_id, csrf_token, created_at, expires_at) VALUES ($1, $2::uuid, $3, $4, $5)`,
		session.TokenHash, user.ID, session.CSRFToken, a.Now(), session.ExpiresAt); err != nil {
		return nil, err
	}
	state.SetHeader("Set-Cookie", a.sessionCookie(token, session.ExpiresAt))
	return session, nil
}

// RevokeSession deletes one stored session by its token hash.
func (a *App) RevokeSession(ctx context.Context, tokenHash string) error {
	_, err := a.DB.ExecContext(ctx, `DELETE FROM sessions WHERE id = $1`, tokenHash)
	return err
}

// RevokeUserSessions deletes every session of one account inside a transaction.
func RevokeUserSessions(ctx context.Context, tx *sql.Tx, userID string) error {
	_, err := tx.ExecContext(ctx, `DELETE FROM sessions WHERE user_id = $1::uuid`, userID)
	return err
}

// ClearSessionCookie asks the client to drop its session cookie.
func (a *App) ClearSessionCookie(state *State) {
	state.SetHeader("Set-Cookie", a.sessionCookie("", time.Unix(0, 0).UTC()))
}

func (a *App) sessionCookie(value string, expires time.Time) string {
	parts := []string{
		CookieName + "=" + value,
		"Path=/",
		"HttpOnly",
		"SameSite=Lax",
		"Expires=" + expires.UTC().Format(http.TimeFormat),
	}
	if !a.Config.AllowInsecureCookie {
		parts = append(parts, "Secure")
	}
	if value == "" {
		parts = append(parts, "Max-Age=0")
	}
	return strings.Join(parts, "; ")
}

// Require authenticates the request, enforces the CSRF token on mutating
// requests and checks the caller role. Authentication is answered before the
// CSRF check and both are answered before any resource lookup.
func (a *App) Require(roles ...string) func(*http.Request) error {
	return func(r *http.Request) error {
		state := StateOf(r.Context())
		session, err := a.Authenticate(r)
		if err != nil {
			return Fail(state, CodeSessionRevoked, "the session is missing, expired or revoked")
		}
		return authorizeSession(state, session, r.Method, r.Header.Get(CSRFHeader), roles)
	}
}

// authorizeSession applies the CSRF and role rules to one authenticated session.
func authorizeSession(state *State, session *Session, method, csrfToken string, roles []string) error {
	state.Session = session
	if mutating(method) && !equalToken(csrfToken, session.CSRFToken) {
		return Fail(state, CodeCSRFInvalid, "X-CSRF-Token is missing or does not match the session")
	}
	if len(roles) > 0 && !hasRole(session.User.Role, roles) {
		return Fail(state, CodeForbidden, "the caller role does not permit this operation")
	}
	return nil
}

// RequireLogin authenticates without a role restriction.
func (a *App) RequireLogin() func(*http.Request) error { return a.Require() }

func mutating(method string) bool {
	return method != http.MethodGet && method != http.MethodHead && method != http.MethodOptions
}

func hasRole(role string, allowed []string) bool {
	for _, candidate := range allowed {
		if candidate == role {
			return true
		}
	}
	return false
}

func equalToken(given, expected string) bool {
	if given == "" || expected == "" {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(given), []byte(expected)) == 1
}

// loginLimiter counts failed logins per client address inside a sliding window.
type loginLimiter struct {
	mu       sync.Mutex
	failures map[string][]time.Time
}

func (l *loginLimiter) blocked(now time.Time, key string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	return len(l.recent(now, key)) >= LoginFailureLimit
}

func (l *loginLimiter) record(now time.Time, key string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.failures == nil {
		l.failures = make(map[string][]time.Time)
	}
	for address := range l.failures {
		if len(l.recent(now, address)) == 0 {
			delete(l.failures, address)
		}
	}
	l.failures[key] = append(l.recent(now, key), now)
}

func (l *loginLimiter) recent(now time.Time, key string) []time.Time {
	kept := l.failures[key][:0]
	for _, at := range l.failures[key] {
		if now.Sub(at) < LoginFailureWindow {
			kept = append(kept, at)
		}
	}
	return kept
}
