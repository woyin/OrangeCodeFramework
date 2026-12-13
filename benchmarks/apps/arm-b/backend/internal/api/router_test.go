package api

import (
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"sort"
	"strings"
	"testing"
)

// routerTestServer builds a server without a database: routing, the problem
// envelope and the handlers that fail before touching persistence.
func routerTestServer(t *testing.T) *Server {
	t.Helper()
	return New(nil, Options{
		Logger: slog.New(slog.NewTextHandler(io.Discard, &slog.HandlerOptions{Level: slog.LevelError})),
		Pinger: stubPinger{},
	})
}

func served(server *Server, method, target string) *httptest.ResponseRecorder {
	recorder := httptest.NewRecorder()
	server.Handler().ServeHTTP(recorder, httptest.NewRequest(method, target, nil))
	return recorder
}

func decodeProblem(t *testing.T, recorder *httptest.ResponseRecorder) map[string]any {
	t.Helper()
	if got := recorder.Header().Get("Content-Type"); got != "application/problem+json" {
		t.Fatalf("content type = %q, want application/problem+json", got)
	}
	var problem map[string]any
	if err := json.Unmarshal(recorder.Body.Bytes(), &problem); err != nil {
		t.Fatalf("decode problem: %v", err)
	}
	return problem
}

// TestRouterServesTheFrozenOperationTable proves the Gin route table still
// exposes every operation of the frozen contract plus the two additive
// revision operations, and mirrors GET on HEAD like net/http method patterns.
func TestRouterServesTheFrozenOperationTable(t *testing.T) {
	server := routerTestServer(t)

	get := []string{
		"/api/v1/health/live",
		"/api/v1/health/ready",
		"/api/v1/me",
		"/api/v1/public/articles",
		"/api/v1/public/articles/:slug",
		"/api/v1/public/categories",
		"/api/v1/articles",
		"/api/v1/articles/:id",
		"/api/v1/articles/:id/revisions",
		"/api/v1/categories",
		"/api/v1/users",
		"/api/v1/audit",
	}
	post := []string{
		"/api/v1/auth/login",
		"/api/v1/auth/logout",
		"/api/v1/articles",
		"/api/v1/articles/:id/transition",
		"/api/v1/articles/:id/revisions/:version/restore",
		"/api/v1/categories",
		"/api/v1/users",
	}
	put := []string{"/api/v1/articles/:id", "/api/v1/categories/:id"}
	patch := []string{"/api/v1/articles/:id", "/api/v1/categories/:id", "/api/v1/users/:id"}
	remove := []string{"/api/v1/articles/:id", "/api/v1/categories/:id"}

	want := make(map[string]bool)
	record := func(method string, paths []string) {
		for _, path := range paths {
			want[method+" "+path] = true
		}
	}
	record(http.MethodGet, get)
	record(http.MethodHead, get)
	record(http.MethodPost, post)
	record(http.MethodPut, put)
	record(http.MethodPatch, patch)
	record(http.MethodDelete, remove)

	got := make([]string, 0, len(server.engine.Routes()))
	seen := make(map[string]bool)
	for _, route := range server.engine.Routes() {
		key := route.Method + " " + route.Path
		if seen[key] {
			t.Fatalf("duplicate route registration %q", key)
		}
		seen[key] = true
		got = append(got, key)
	}
	sort.Strings(got)

	missing := make([]string, 0)
	for key := range want {
		if !seen[key] {
			missing = append(missing, key)
		}
	}
	sort.Strings(missing)
	if len(missing) > 0 {
		t.Fatalf("missing routes: %v", missing)
	}
	extra := make([]string, 0)
	for key := range seen {
		if !want[key] {
			extra = append(extra, key)
		}
	}
	sort.Strings(extra)
	if len(extra) > 0 {
		t.Fatalf("unexpected routes: %v", extra)
	}
	if len(got) != len(want) {
		t.Fatalf("registered %d routes, want %d", len(got), len(want))
	}
}

// TestRouterPublishesPathParameters proves the Gin parameters reach the
// net/http handlers through Request.PathValue: a matched parameter route
// answers its own validation problem instead of NOT_FOUND.
func TestRouterPublishesPathParameters(t *testing.T) {
	server := routerTestServer(t)

	recorder := served(server, http.MethodGet, "/api/v1/public/articles/Not_A_Slug")
	if recorder.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400", recorder.Code)
	}
	problem := decodeProblem(t, recorder)
	if problem["code"] != "VALIDATION_ERROR" || problem["status"] != float64(http.StatusBadRequest) {
		t.Fatalf("problem = %v", problem)
	}

	// A well-formed slug passes validation and reaches the store call. Without a
	// database that call panics and the recovery middleware answers 500; a 400
	// would mean the router never published the parameter.
	recorder = served(server, http.MethodGet, "/api/v1/public/articles/valid-slug")
	if recorder.Code != http.StatusInternalServerError {
		t.Fatalf("status = %d, want 500 from the reached store call", recorder.Code)
	}
	if problem := decodeProblem(t, recorder); problem["code"] != "INTERNAL_ERROR" {
		t.Fatalf("code = %v, want INTERNAL_ERROR", problem["code"])
	}

	// Console routes resolve their parameters after authentication, so an
	// unauthenticated request must be answered by the handler, not the router.
	recorder = served(server, http.MethodGet, "/api/v1/articles/not-a-uuid")
	if recorder.Code != http.StatusUnauthorized {
		t.Fatalf("status = %d, want 401", recorder.Code)
	}
	if problem := decodeProblem(t, recorder); problem["code"] != "INVALID_CREDENTIALS" {
		t.Fatalf("code = %v, want INVALID_CREDENTIALS", problem["code"])
	}

	recorder = served(server, http.MethodPost, "/api/v1/articles/6f1e1b1a-0000-4000-8000-000000000000/revisions/1/restore")
	if recorder.Code != http.StatusUnauthorized {
		t.Fatalf("status = %d, want 401", recorder.Code)
	}
}

func TestRouterAnswersUnsupportedMethodWithProblem(t *testing.T) {
	server := routerTestServer(t)

	recorder := served(server, http.MethodPost, "/api/v1/health/live")
	if recorder.Code != http.StatusMethodNotAllowed {
		t.Fatalf("status = %d, want 405", recorder.Code)
	}
	problem := decodeProblem(t, recorder)
	if problem["code"] != "METHOD_NOT_ALLOWED" || problem["status"] != float64(http.StatusMethodNotAllowed) {
		t.Fatalf("problem = %v", problem)
	}
	if problem["requestId"] != recorder.Header().Get("X-Request-ID") {
		t.Fatal("problem.requestId must equal X-Request-ID")
	}

	recorder = served(server, http.MethodPut, "/api/v1/categories")
	if recorder.Code != http.StatusMethodNotAllowed {
		t.Fatalf("status = %d, want 405", recorder.Code)
	}
}

func TestRouterDoesNotRedirectTrailingSlash(t *testing.T) {
	server := routerTestServer(t)

	for _, target := range []string{"/api/v1/health/live/", "/api/v1/articles/"} {
		recorder := served(server, http.MethodGet, target)
		if recorder.Code != http.StatusNotFound {
			t.Fatalf("%s: status = %d, want 404", target, recorder.Code)
		}
		if problem := decodeProblem(t, recorder); problem["code"] != "NOT_FOUND" {
			t.Fatalf("%s: code = %v, want NOT_FOUND", target, problem["code"])
		}
		if location := recorder.Header().Get("Location"); location != "" {
			t.Fatalf("%s: unwanted redirect to %q", target, location)
		}
	}
}

func TestRouterServesHeadForReadOperations(t *testing.T) {
	server := routerTestServer(t)

	recorder := served(server, http.MethodHead, "/api/v1/health/live")
	if recorder.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", recorder.Code)
	}
	if recorder.Header().Get("X-Request-ID") == "" {
		t.Fatal("HEAD response must carry X-Request-ID")
	}
	if strings.Contains(recorder.Header().Get("Content-Type"), "problem") {
		t.Fatalf("content type = %q", recorder.Header().Get("Content-Type"))
	}
}

// TestRouterRejectsUnregisteredMethods keeps gin's automatic OPTIONS handling
// from quietly answering a method the contract does not define.
func TestRouterRejectsUnregisteredMethods(t *testing.T) {
	server := routerTestServer(t)

	recorder := served(server, http.MethodOptions, "/api/v1/articles")
	if recorder.Code != http.StatusMethodNotAllowed {
		t.Fatalf("status = %d, want 405", recorder.Code)
	}
	if problem := decodeProblem(t, recorder); problem["code"] != "METHOD_NOT_ALLOWED" {
		t.Fatalf("code = %v, want METHOD_NOT_ALLOWED", problem["code"])
	}
}
