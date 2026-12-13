package api

import (
	"errors"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/orangecms/arm-b/backend/internal/auth"
	"github.com/orangecms/arm-b/backend/internal/domain"
	"github.com/orangecms/arm-b/backend/internal/httpx"
	"github.com/orangecms/arm-b/backend/internal/store"
)

const sessionCookieName = "cms_session"

// principal is the authenticated caller.
type principal struct {
	Session domain.Session
	User    domain.User
}

func (p principal) isAdmin() bool   { return p.User.Role == domain.RoleAdmin }
func (p principal) canReview() bool { return p.User.Role.CanReview() }
func (p principal) owns(article domain.Article) bool {
	return article.AuthorID == p.User.ID
}

// resolveSession maps the session cookie to a live session and active user.
func (s *Server) resolveSession(r *http.Request) (found principal, ok bool, cookiePresent bool) {
	cookie, err := r.Cookie(sessionCookieName)
	if err != nil || strings.TrimSpace(cookie.Value) == "" {
		return principal{}, false, false
	}
	session, user, err := s.store.SessionByTokenHash(r.Context(), auth.HashToken(cookie.Value))
	if err != nil {
		return principal{}, false, true
	}
	return principal{Session: session, User: user}, true, true
}

// requireAuth resolves the session, enforces CSRF for state-changing requests
// and writes the problem response itself when the caller is not authorised.
func (s *Server) requireAuth(w http.ResponseWriter, r *http.Request, requireCSRF bool) (principal, bool) {
	caller, ok, cookiePresent := s.resolveSession(r)
	if !ok {
		if cookiePresent {
			problem(w, r, http.StatusUnauthorized, httpx.CodeSessionRevoked, "the session is no longer valid")
			return principal{}, false
		}
		problem(w, r, http.StatusUnauthorized, httpx.CodeInvalidCredentials, "authentication is required")
		return principal{}, false
	}
	if requireCSRF {
		token := r.Header.Get("X-CSRF-Token")
		if token == "" || !auth.Equal(token, caller.Session.CSRF) {
			problem(w, r, http.StatusForbidden, httpx.CodeCSRFInvalid, "X-CSRF-Token is missing or does not match the session")
			return principal{}, false
		}
	}
	return caller, true
}

// requireReviewer enforces editor or administrator capability.
func (s *Server) requireReviewer(w http.ResponseWriter, r *http.Request, caller principal) bool {
	if caller.canReview() {
		return true
	}
	problem(w, r, http.StatusForbidden, httpx.CodeForbidden, "editor or administrator role required")
	return false
}

// requireAdmin enforces administrator capability.
func (s *Server) requireAdmin(w http.ResponseWriter, r *http.Request, caller principal) bool {
	if caller.isAdmin() {
		return true
	}
	problem(w, r, http.StatusForbidden, httpx.CodeForbidden, "administrator role required")
	return false
}

type loginInput struct {
	Email    *string `json:"email"`
	Password *string `json:"password"`
}

func (s *Server) handleLogin(w http.ResponseWriter, r *http.Request) {
	body, ok := readBody(w, r)
	if !ok {
		return
	}
	clientKey := clientAddress(r)
	if !s.limiter.allow(clientKey, s.now()) {
		problem(w, r, http.StatusTooManyRequests, httpx.CodeRateLimited, "too many failed sign-in attempts")
		return
	}
	var input loginInput
	if err := decodeBody(body, &input); err != nil {
		writeValidation(w, r, err)
		return
	}
	email := strings.TrimSpace(deref(input.Email))
	password := deref(input.Password)
	if email == "" || len(email) > 254 || !emailPattern.MatchString(email) {
		problem(w, r, http.StatusBadRequest, httpx.CodeValidationError, "field \"email\" must be a valid address")
		return
	}
	if password == "" || len(password) > 256 {
		problem(w, r, http.StatusBadRequest, httpx.CodeValidationError, "field \"credentials\" must contain the account secret")
		return
	}

	user, err := s.store.UserByEmail(r.Context(), email)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			s.verifyDummy(password)
			s.limiter.fail(clientKey, s.now())
			problem(w, r, http.StatusUnauthorized, httpx.CodeInvalidCredentials, "email or credentials are incorrect")
			return
		}
		s.fail(w, r, err)
		return
	}
	if !user.Active {
		s.verifyDummy(password)
		s.limiter.fail(clientKey, s.now())
		problem(w, r, http.StatusUnauthorized, httpx.CodeInvalidCredentials, "email or credentials are incorrect")
		return
	}
	matches, err := auth.Verify(user.PasswordHash, password)
	if err != nil || !matches {
		s.limiter.fail(clientKey, s.now())
		problem(w, r, http.StatusUnauthorized, httpx.CodeInvalidCredentials, "email or credentials are incorrect")
		return
	}

	token, err := auth.NewToken()
	if err != nil {
		s.fail(w, r, err)
		return
	}
	csrf, err := auth.NewToken()
	if err != nil {
		s.fail(w, r, err)
		return
	}
	now := s.now()
	session := domain.Session{
		ID:        store.NewID(),
		TokenHash: auth.HashToken(token),
		CSRF:      csrf,
		UserID:    user.ID,
		CreatedAt: now,
		ExpiresAt: now.Add(s.sessionTTL),
	}
	if err := s.store.CreateSession(r.Context(), session); err != nil {
		s.fail(w, r, err)
		return
	}
	s.limiter.reset(clientKey)
	http.SetCookie(w, s.sessionCookie(token, session.ExpiresAt))
	httpx.WriteJSON(w, http.StatusOK, sessionJSON{User: toUserJSON(user), CSRFToken: csrf})
}

func (s *Server) handleLogout(w http.ResponseWriter, r *http.Request) {
	caller, ok := s.requireAuth(w, r, true)
	if !ok {
		return
	}
	if err := s.store.RevokeSession(r.Context(), caller.Session.TokenHash); err != nil {
		s.fail(w, r, err)
		return
	}
	http.SetCookie(w, s.clearSessionCookie())
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) handleMe(w http.ResponseWriter, r *http.Request) {
	caller, ok := s.requireAuth(w, r, false)
	if !ok {
		return
	}
	httpx.WriteJSON(w, http.StatusOK, sessionJSON{User: toUserJSON(caller.User), CSRFToken: caller.Session.CSRF})
}

func (s *Server) sessionCookie(value string, expires time.Time) *http.Cookie {
	return &http.Cookie{
		Name:     sessionCookieName,
		Value:    value,
		Path:     "/",
		HttpOnly: true,
		Secure:   s.secureCookies,
		SameSite: http.SameSiteLaxMode,
		Expires:  expires,
	}
}

func (s *Server) clearSessionCookie() *http.Cookie {
	return &http.Cookie{
		Name:     sessionCookieName,
		Value:    "",
		Path:     "/",
		HttpOnly: true,
		Secure:   s.secureCookies,
		SameSite: http.SameSiteLaxMode,
		MaxAge:   -1,
	}
}

// verifyDummy spends the same work as a real verification so unknown and
// disabled accounts do not leak through response timing.
func (s *Server) verifyDummy(candidate string) {
	if s.dummyHash == "" {
		return
	}
	_, _ = auth.Verify(s.dummyHash, candidate)
}

func deref(value *string) string {
	if value == nil {
		return ""
	}
	return *value
}

func clientAddress(r *http.Request) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return host
}

// loginLimiter counts failed sign-in attempts per client address.
type loginLimiter struct {
	mu     sync.Mutex
	hits   map[string][]time.Time
	limit  int
	window time.Duration
}

func newLoginLimiter(limit int, window time.Duration) *loginLimiter {
	return &loginLimiter{hits: make(map[string][]time.Time), limit: limit, window: window}
}

func (l *loginLimiter) allow(key string, now time.Time) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	return len(l.prune(key, now)) < l.limit
}

func (l *loginLimiter) fail(key string, now time.Time) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.hits[key] = append(l.prune(key, now), now)
}

func (l *loginLimiter) reset(key string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	delete(l.hits, key)
}

func (l *loginLimiter) prune(key string, now time.Time) []time.Time {
	cutoff := now.Add(-l.window)
	recent := make([]time.Time, 0, len(l.hits[key]))
	for _, hit := range l.hits[key] {
		if hit.After(cutoff) {
			recent = append(recent, hit)
		}
	}
	if len(recent) == 0 {
		delete(l.hits, key)
		return nil
	}
	l.hits[key] = recent
	return recent
}
