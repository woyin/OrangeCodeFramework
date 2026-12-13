package auth

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"testing"
	"time"

	"example.com/orangecode/arm-e/internal/platform"
	"example.com/orangecode/orangeserve"
)

// fixedAccounts is a credential directory that keeps the test free of a database.
type fixedAccounts map[string]struct {
	user platform.User
	hash string
}

func (f fixedAccounts) find(_ context.Context, email string) (platform.User, string, error) {
	entry, ok := f[email]
	if !ok {
		return platform.User{}, "", sql.ErrNoRows
	}
	return entry.user, entry.hash, nil
}

// TestLoginAntiEnumeration proves that an unknown email, a wrong credential and
// a disabled account all answer 401 INVALID_CREDENTIALS and never 403.
func TestLoginAntiEnumeration(t *testing.T) {
	app := platform.NewApp(platform.Config{Argon: platform.DefaultArgon, SessionTTL: time.Hour})
	hash, err := platform.HashPassword(platform.DefaultArgon, "correct-credential")
	if err != nil {
		t.Fatalf("HashPassword returned %v", err)
	}
	entry := func(id, email string, active bool) struct {
		user platform.User
		hash string
	} {
		return struct {
			user platform.User
			hash string
		}{platform.User{ID: id, Email: email, Role: platform.RoleAuthor, Active: active}, hash}
	}
	accounts := fixedAccounts{
		"author@example.com":   entry("00000000-0000-4000-8000-000000000020", "author@example.com", true),
		"disabled@example.com": entry("00000000-0000-4000-8000-000000000030", "disabled@example.com", false),
	}

	tests := []struct{ name, email, credential string }{
		{"unknown email", "missing@example.com", "correct-credential"},
		{"wrong credential", "author@example.com", "wrong-credential"},
		{"disabled account", "disabled@example.com", "correct-credential"},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			state := &platform.State{Header: http.Header{}, RequestID: "request-id"}
			ctx := platform.WithState(context.Background(), state)
			session, err := login(ctx, app, accounts, loginRequest{
				LoginInput: LoginInput{Email: test.email, Secret: test.credential},
				Address:    "198.51.100.7",
			})
			if err == nil {
				t.Fatal("the login must fail")
			}
			if !errors.Is(err, orangeserve.ErrUnauthorized) {
				t.Fatalf("error %v must classify as 401", err)
			}
			if state.Code != platform.CodeInvalidCredentials {
				t.Fatalf("code = %q, want %s", state.Code, platform.CodeInvalidCredentials)
			}
			if session.CSRFToken != "" || session.User.ID != "" {
				t.Fatal("a failed login must not return a session")
			}
			if len(state.Header) != 0 {
				t.Fatalf("a failed login must not set headers: %v", state.Header)
			}
		})
	}
}
