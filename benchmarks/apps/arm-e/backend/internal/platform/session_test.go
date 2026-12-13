package platform

import (
	"net/http"
	"strings"
	"testing"
)

func testSession(role string) *Session {
	return &Session{
		CSRFToken: "csrf-token",
		User:      User{ID: "00000000-0000-4000-8000-000000000020", Role: role, Active: true},
	}
}

func TestAuthorizeSessionEnforcesCSRF(t *testing.T) {
	state := &State{Header: http.Header{}}
	err := authorizeSession(state, testSession(RoleAuthor), http.MethodPost, "", nil)
	if err == nil {
		t.Fatal("a mutating request without X-CSRF-Token must fail")
	}
	if state.Code != CodeCSRFInvalid {
		t.Fatalf("code = %q, want %s", state.Code, CodeCSRFInvalid)
	}
	state = &State{Header: http.Header{}}
	if err := authorizeSession(state, testSession(RoleAuthor), http.MethodPost, "other", nil); err == nil || state.Code != CodeCSRFInvalid {
		t.Fatal("a wrong CSRF token must be rejected")
	}
	state = &State{Header: http.Header{}}
	if err := authorizeSession(state, testSession(RoleAuthor), http.MethodGet, "", nil); err != nil {
		t.Fatalf("a GET must not require a CSRF token: %v", err)
	}
	state = &State{Header: http.Header{}}
	if err := authorizeSession(state, testSession(RoleAuthor), http.MethodPost, "csrf-token", nil); err != nil {
		t.Fatalf("the bound CSRF token must be accepted: %v", err)
	}
}

func TestAuthorizeSessionEnforcesRoles(t *testing.T) {
	state := &State{Header: http.Header{}}
	err := authorizeSession(state, testSession(RoleAuthor), http.MethodGet, "", []string{RoleEditor, RoleAdmin})
	if err == nil || state.Code != CodeForbidden {
		t.Fatalf("an author must not pass an editor gate: %v %q", err, state.Code)
	}
	state = &State{Header: http.Header{}}
	if err := authorizeSession(state, testSession(RoleEditor), http.MethodGet, "", []string{RoleEditor, RoleAdmin}); err != nil {
		t.Fatalf("an editor must pass an editor gate: %v", err)
	}
}

func TestSessionCookieAttributes(t *testing.T) {
	secure := NewApp(Config{SessionTTL: 8 * 3600e9})
	cookie := secure.sessionCookie("token", secure.Now().Add(secure.Config.SessionTTL))
	for _, part := range []string{"ocf_session=token", "HttpOnly", "SameSite=Lax", "Secure", "Path=/"} {
		if !strings.Contains(cookie, part) {
			t.Fatalf("cookie %q must contain %q", cookie, part)
		}
	}
	insecure := NewApp(Config{AllowInsecureCookie: true})
	if strings.Contains(insecure.sessionCookie("token", insecure.Now()), "Secure") {
		t.Fatal("ALLOW_INSECURE_COOKIE must remove the Secure attribute")
	}
	cleared := insecure.sessionCookie("", insecure.Now())
	if !strings.Contains(cleared, "Max-Age=0") || !strings.Contains(cleared, "ocf_session=;") {
		t.Fatalf("a cleared cookie must expire immediately: %q", cleared)
	}
}

func TestHashTokenIsStableAndOpaque(t *testing.T) {
	if hashToken("token") != hashToken("token") {
		t.Fatal("the token hash must be stable")
	}
	if hashToken("token") == "token" || len(hashToken("token")) != 64 {
		t.Fatal("the session store must keep a SHA-256 hash, never the token")
	}
}

func TestLoginLimiterBlocksAfterRepeatedFailures(t *testing.T) {
	app := NewApp(Config{})
	address := "203.0.113.9"
	if app.LoginBlocked(address) {
		t.Fatal("a fresh address must not be blocked")
	}
	for index := 0; index < LoginFailureLimit; index++ {
		app.RecordLoginFailure(address)
	}
	if !app.LoginBlocked(address) {
		t.Fatal("the limiter must block after the documented failure count")
	}
	if app.LoginBlocked("203.0.113.10") {
		t.Fatal("the limiter must not block another address")
	}
}

func TestCodeForStatusFallback(t *testing.T) {
	cases := map[int]string{
		http.StatusBadRequest: CodeValidation, http.StatusUnauthorized: CodeSessionRevoked,
		http.StatusForbidden: CodeForbidden, http.StatusNotFound: CodeNotFound,
		http.StatusRequestEntityTooLarge: CodePayloadTooLarge,
		http.StatusUnsupportedMediaType: CodeUnsupportedMediaType,
		http.StatusConflict: CodeVersionConflict, http.StatusPreconditionRequired: CodePreconditionRequired,
		http.StatusTooManyRequests: CodeRateLimited, http.StatusServiceUnavailable: CodeServiceUnavailable,
		http.StatusInternalServerError: CodeInternalError,
	}
	for status, want := range cases {
		if got := codeForStatus(status); got != want {
			t.Fatalf("codeForStatus(%d) = %q, want %q", status, got, want)
		}
	}
}
