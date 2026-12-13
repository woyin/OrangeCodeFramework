package api

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

type stubPinger struct{ err error }

func (p stubPinger) Ping(context.Context) error { return p.err }

func newTestServer(t *testing.T, pinger Pinger) *Server {
	t.Helper()
	return New(nil, Options{
		Logger: slog.New(slog.NewTextHandler(io.Discard, &slog.HandlerOptions{Level: slog.LevelError})),
		Pinger: pinger,
	})
}

func TestLivenessProbe(t *testing.T) {
	server := newTestServer(t, stubPinger{})
	request := httptest.NewRequest(http.MethodGet, "/api/v1/health/live", nil)
	recorder := httptest.NewRecorder()
	server.Handler().ServeHTTP(recorder, request)

	if recorder.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", recorder.Code)
	}
	if got := recorder.Header().Get("Content-Type"); !strings.Contains(got, "application/json") {
		t.Fatalf("content type = %q", got)
	}
	if recorder.Header().Get("X-Request-ID") == "" {
		t.Fatal("X-Request-ID header must be present")
	}
	var body map[string]any
	if err := json.Unmarshal(recorder.Body.Bytes(), &body); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(body) != 1 || body["status"] != "ok" {
		t.Fatalf("body = %v, want {status: ok}", body)
	}
}

func TestReadinessProbe(t *testing.T) {
	t.Run("ready", func(t *testing.T) {
		server := newTestServer(t, stubPinger{})
		recorder := httptest.NewRecorder()
		server.Handler().ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/api/v1/health/ready", nil))
		if recorder.Code != http.StatusOK {
			t.Fatalf("status = %d, want 200", recorder.Code)
		}
	})

	t.Run("database down", func(t *testing.T) {
		server := newTestServer(t, stubPinger{err: errors.New("connection refused")})
		recorder := httptest.NewRecorder()
		request := httptest.NewRequest(http.MethodGet, "/api/v1/health/ready", nil)
		server.Handler().ServeHTTP(recorder, request)
		if recorder.Code != http.StatusServiceUnavailable {
			t.Fatalf("status = %d, want 503", recorder.Code)
		}
		if got := recorder.Header().Get("Content-Type"); got != "application/problem+json" {
			t.Fatalf("content type = %q, want application/problem+json", got)
		}
		var problem struct {
			Code      string `json:"code"`
			Status    int    `json:"status"`
			RequestID string `json:"requestId"`
		}
		if err := json.Unmarshal(recorder.Body.Bytes(), &problem); err != nil {
			t.Fatalf("decode: %v", err)
		}
		if problem.Code != "SERVICE_UNAVAILABLE" || problem.Status != http.StatusServiceUnavailable {
			t.Fatalf("problem = %+v", problem)
		}
		if problem.RequestID != recorder.Header().Get("X-Request-ID") {
			t.Fatalf("requestId %q does not match the header %q", problem.RequestID, recorder.Header().Get("X-Request-ID"))
		}
	})

	t.Run("no database configured", func(t *testing.T) {
		server := newTestServer(t, nil)
		recorder := httptest.NewRecorder()
		server.Handler().ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/api/v1/health/ready", nil))
		if recorder.Code != http.StatusServiceUnavailable {
			t.Fatalf("status = %d, want 503", recorder.Code)
		}
	})
}

func TestUnknownRouteUsesProblemEnvelope(t *testing.T) {
	server := newTestServer(t, stubPinger{})
	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodGet, "/api/v1/__unknown", nil)
	server.Handler().ServeHTTP(recorder, request)

	if recorder.Code != http.StatusNotFound {
		t.Fatalf("status = %d, want 404", recorder.Code)
	}
	if got := recorder.Header().Get("Content-Type"); got != "application/problem+json" {
		t.Fatalf("content type = %q", got)
	}
	var problem map[string]any
	if err := json.Unmarshal(recorder.Body.Bytes(), &problem); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if problem["code"] != "NOT_FOUND" {
		t.Fatalf("code = %v, want NOT_FOUND", problem["code"])
	}
	if problem["requestId"] != recorder.Header().Get("X-Request-ID") {
		t.Fatal("problem.requestId must equal X-Request-ID")
	}
}

func TestRequestIDPropagation(t *testing.T) {
	server := newTestServer(t, stubPinger{})

	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodGet, "/api/v1/health/live", nil)
	request.Header.Set("X-Request-ID", "supplied-id")
	server.Handler().ServeHTTP(recorder, request)
	if got := recorder.Header().Get("X-Request-ID"); got != "supplied-id" {
		t.Fatalf("X-Request-ID = %q, want supplied-id", got)
	}

	recorder = httptest.NewRecorder()
	request = httptest.NewRequest(http.MethodGet, "/api/v1/health/live", nil)
	request.Header.Set("X-Request-ID", strings.Repeat("x", 200))
	server.Handler().ServeHTTP(recorder, request)
	if got := recorder.Header().Get("X-Request-ID"); got == strings.Repeat("x", 200) || got == "" {
		t.Fatalf("oversized X-Request-ID must be replaced, got %q", got)
	}
}

func TestRecoveryWritesInternalErrorProblem(t *testing.T) {
	server := &Server{logger: slog.New(slog.NewTextHandler(io.Discard, nil))}
	handler := server.withRequestID(server.withRecovery(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		panic("boom")
	})))
	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/api/v1/articles", nil))

	if recorder.Code != http.StatusInternalServerError {
		t.Fatalf("status = %d, want 500", recorder.Code)
	}
	var problem map[string]any
	if err := json.Unmarshal(recorder.Body.Bytes(), &problem); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if problem["code"] != "INTERNAL_ERROR" {
		t.Fatalf("code = %v, want INTERNAL_ERROR", problem["code"])
	}
	if strings.Contains(recorder.Body.String(), "boom") {
		t.Fatal("panic details must never reach the response body")
	}
}
