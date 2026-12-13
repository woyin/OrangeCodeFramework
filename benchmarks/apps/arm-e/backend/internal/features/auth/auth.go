// Package auth owns login, logout and the current session view.
package auth

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"net/url"
	"strings"
	"sync"

	"example.com/orangecode/arm-e/internal/platform"
	"example.com/orangecode/orangeserve"
)

// LoginInput is the documented credential body.
type LoginInput struct {
	Email  string `json:"email"`
	Secret string `json:"password"`
}

type loginRequest struct {
	LoginInput
	Address string
}

// accountStore resolves one account for login. The SQL implementation is the
// only one used in production; tests supply a fixed directory.
type accountStore interface {
	find(ctx context.Context, email string) (platform.User, string, error)
}

type sqlAccounts struct{ db *sql.DB }

func (s sqlAccounts) find(ctx context.Context, email string) (platform.User, string, error) {
	user := platform.User{}
	var stored string
	err := s.db.QueryRowContext(ctx,
		`SELECT id::text, email, display_name, role, active, created_at, password_hash
		 FROM users WHERE email = $1`, email).
		Scan(&user.ID, &user.Email, &user.DisplayName, &user.Role, &user.Active, &user.CreatedAt, &stored)
	return user, stored, err
}

// Register installs the authentication operations.
func Register(registry *orangeserve.Registry, app *platform.App) error {
	if err := orangeserve.Register(registry,
		orangeserve.Route{Method: http.MethodPost, Path: "/api/v1/auth/login", Public: true},
		orangeserve.Operation[loginRequest, platform.SessionView]{
			ID:      "auth.login",
			Bind:    bindLogin,
			Execute: func(ctx context.Context, input loginRequest) (platform.SessionView, error) {
				return login(ctx, app, sqlAccounts{db: app.DB}, input)
			},
		},
	); err != nil {
		return err
	}
	if err := orangeserve.Register(registry,
		orangeserve.Route{Method: http.MethodPost, Path: "/api/v1/auth/logout", SuccessStatus: http.StatusNoContent},
		orangeserve.Operation[struct{}, struct{}]{
			ID:        "auth.logout",
			Authorize: app.RequireLogin(),
			Bind:      func(*http.Request) (struct{}, error) { return struct{}{}, nil },
			Execute: func(ctx context.Context, _ struct{}) (struct{}, error) {
				return struct{}{}, logout(ctx, app)
			},
		},
	); err != nil {
		return err
	}
	return orangeserve.Register(registry,
		orangeserve.Route{Method: http.MethodGet, Path: "/api/v1/me"},
		orangeserve.Operation[struct{}, platform.SessionView]{
			ID:        "auth.me",
			Authorize: app.RequireLogin(),
			Bind:      func(*http.Request) (struct{}, error) { return struct{}{}, nil },
			Execute: func(ctx context.Context, _ struct{}) (platform.SessionView, error) {
				state := platform.StateOf(ctx)
				return state.Session.View(), nil
			},
		},
	)
}

// bindLogin parses the credential body. The login origin and the failure rate
// limit are checked here so the documented error order is preserved.
func bindLogin(r *http.Request) (loginRequest, error) {
	state := platform.StateOf(r.Context())
	input, err := orangeserve.JSONBody[LoginInput](r)
	if err != nil {
		return loginRequest{}, err
	}
	if !sameOrigin(r) {
		return loginRequest{}, platform.Fail(state, platform.CodeCSRFInvalid, "the login origin does not match the server")
	}
	address := r.RemoteAddr
	if index := strings.LastIndex(address, ":"); index > 0 {
		address = address[:index]
	}
	input.Email = platform.NormalizeEmail(input.Email)
	if !platform.ValidEmail(input.Email) || input.Secret == "" {
		return loginRequest{}, platform.Fail(state, platform.CodeValidation, "email and credential are required")
	}
	return loginRequest{LoginInput: input, Address: address}, nil
}

// sameOrigin reports whether the browser Origin header names the public host.
// The same-origin reverse proxy forwards the public host in X-Forwarded-Host,
// so both the request host and the forwarded host are accepted. A request
// without an Origin header comes from a non-browser client and passes.
func sameOrigin(r *http.Request) bool {
	origin := r.Header.Get("Origin")
	if origin == "" {
		return true
	}
	parsed, err := url.Parse(origin)
	if err != nil || parsed.Host == "" {
		return false
	}
	if strings.EqualFold(parsed.Host, r.Host) {
		return true
	}
	for _, forwarded := range strings.Split(r.Header.Get("X-Forwarded-Host"), ",") {
		if candidate := strings.TrimSpace(forwarded); candidate != "" && strings.EqualFold(parsed.Host, candidate) {
			return true
		}
	}
	return false
}

var (
	dummyOnce sync.Once
	dummyHash string
)

// login verifies the credentials uniformly: an unknown email, a wrong
// password and a disabled account all answer 401 INVALID_CREDENTIALS.
func login(ctx context.Context, app *platform.App, accounts accountStore, input loginRequest) (platform.SessionView, error) {
	state := platform.StateOf(ctx)
	if app.LoginBlocked(input.Address) {
		return platform.SessionView{}, platform.Fail(state, platform.CodeRateLimited, "too many failed login attempts, retry later")
	}
	dummyOnce.Do(func() {
		if hash, err := platform.HashPassword(app.Config.Argon, platform.NewToken()); err == nil {
			dummyHash = hash
		}
	})
	user, stored, err := accounts.find(ctx, input.Email)
	if errors.Is(err, sql.ErrNoRows) {
		platform.VerifyPassword(dummyHash, input.Secret)
		app.RecordLoginFailure(input.Address)
		return platform.SessionView{}, platform.Fail(state, platform.CodeInvalidCredentials, "the supplied credentials are not valid")
	}
	if err != nil {
		return platform.SessionView{}, err
	}
	if !platform.VerifyPassword(stored, input.Secret) || !user.Active {
		app.RecordLoginFailure(input.Address)
		return platform.SessionView{}, platform.Fail(state, platform.CodeInvalidCredentials, "the supplied credentials are not valid")
	}
	session, err := app.StartSession(ctx, state, user)
	if err != nil {
		return platform.SessionView{}, err
	}
	return session.View(), nil
}

// logout revokes the stored session and clears the cookie.
func logout(ctx context.Context, app *platform.App) error {
	state := platform.StateOf(ctx)
	if err := app.RevokeSession(ctx, state.Session.TokenHash); err != nil {
		return err
	}
	app.ClearSessionCookie(state)
	return nil
}
