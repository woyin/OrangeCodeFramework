package orangeserve

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

type article struct {
	Title string `json:"title"`
}

func draftOperation() Operation[article, article] {
	return Operation[article, article]{
		ID:   "articles.create",
		Bind: JSONBody[article],
		Authorize: func(r *http.Request) error {
			if r.Header.Get("X-Test-Role") != "editor" {
				return ErrForbidden
			}
			return nil
		},
		Validate: func(input article) error {
			if input.Title != "Draft" {
				return errors.New("private field details")
			}
			return nil
		},
		Execute: func(_ context.Context, input article) (article, error) {
			return input, nil
		},
	}
}

func TestOperationHTTPContract(t *testing.T) {
	mux := http.NewServeMux()
	registry := NewRegistry(mux)
	route := Route{Method: http.MethodPost, Path: "/articles/{id}", MaxBodyBytes: 32, SuccessStatus: http.StatusCreated}
	if err := Register(registry, route, draftOperation()); err != nil {
		t.Fatal(err)
	}
	mux.HandleFunc("GET /health", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) })
	if err := Register(registry, route, draftOperation()); err == nil {
		t.Fatal("accepted duplicate operation")
	}
	other := draftOperation()
	other.ID = "articles.other"
	if err := Register(registry, route, other); err == nil {
		t.Fatal("accepted duplicate route")
	}
	route.Path = "/other"
	if err := Register(registry, route, other); err != nil {
		t.Fatalf("failed registration must leave ID available: %v", err)
	}

	for _, test := range []struct {
		name, contentType, role, body string
		status                        int
		code                          string
	}{
		{"created", "application/json; charset=utf-8", "editor", `{"title":"Draft"}`, 201, ""},
		{"unauthorized", "application/json", "", `{"title":"Draft"}`, 403, "forbidden"},
		{"authorization precedes binding", "application/json", "", `{"title":`, 403, "forbidden"},
		{"missing media type", "", "editor", `{"title":"Draft"}`, 415, "unsupported_media_type"},
		{"malformed json", "application/json", "editor", `{"title":`, 400, "invalid_request"},
		{"unknown field", "application/json", "editor", `{"extra":true}`, 400, "invalid_request"},
		{"wrong field case", "application/json", "editor", `{"Title":"Draft"}`, 400, "invalid_request"},
		{"duplicate member", "application/json", "editor", `{"title":"D","title":"Draft"}`, 400, "invalid_request"},
		{"trailing value", "application/json", "editor", `{"title":"Draft"} {}`, 400, "invalid_request"},
		{"null", "application/json", "editor", "null", 400, "invalid_request"},
		{"oversized", "application/json", "editor", `{"title":"` + strings.Repeat("p", 30) + `"}`, 413, "payload_too_large"},
		{"invalid enum", "application/json", "editor", `{"title":"Other"}`, 400, "invalid_request"},
		{"absent required field", "application/json", "editor", `{}`, 400, "invalid_request"},
	} {
		t.Run(test.name, func(t *testing.T) {
			request := httptest.NewRequest(http.MethodPost, "/articles/42", strings.NewReader(test.body))
			request.Header.Set("Content-Type", test.contentType)
			request.Header.Set("X-Test-Role", test.role)
			request.Header.Set("X-Request-ID", "client supplied")
			recorder := httptest.NewRecorder()
			mux.ServeHTTP(recorder, request)
			if recorder.Code != test.status {
				t.Fatalf("status %d, want %d", recorder.Code, test.status)
			}
			requestID := recorder.Header().Get("X-Request-ID")
			if requestID == "" || requestID == "client supplied" {
				t.Fatalf("unexpected request ID: %q", requestID)
			}
			if test.code == "" {
				if recorder.Body.String() != `{"title":"Draft"}` {
					t.Fatalf("unexpected body: %s", recorder.Body)
				}
				return
			}
			if recorder.Header().Get("Content-Type") != "application/problem+json" {
				t.Fatal("incorrect media type")
			}
			var problem Problem
			if err := json.Unmarshal(recorder.Body.Bytes(), &problem); err != nil {
				t.Fatal(err)
			}
			if problem.Code != test.code || problem.Status != test.status || problem.RequestID != requestID {
				t.Fatalf("unexpected problem: %+v", problem)
			}
			if strings.Contains(recorder.Body.String(), "private field") {
				t.Fatal("validation details leaked")
			}
		})
	}
	recorder := httptest.NewRecorder()
	mux.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/health", nil))
	if recorder.Code != http.StatusNoContent {
		t.Fatalf("native handler returned %d", recorder.Code)
	}
}

func TestConcurrentOperationsHonorContextAndHideInternalErrors(t *testing.T) {
	registry := NewRegistry(http.NewServeMux())
	op := Operation[string, string]{
		ID:   "article.lookup",
		Bind: func(r *http.Request) (string, error) { return r.PathValue("id"), nil },
		Execute: func(ctx context.Context, id string) (string, error) {
			if RequestID(ctx) == "" {
				return "", errors.New("request ID missing")
			}
			switch id {
			case "blocked":
				<-ctx.Done()
				return "", ctx.Err()
			case "panic":
				panic("private source content")
			case "internal":
				return "", errors.New("private service data")
			case "absent":
				return "", errors.Join(ErrNotFound, errors.New("private lookup data"))
			default:
				return id, nil
			}
		},
	}
	if err := Register(registry, Route{Method: http.MethodGet, Path: "/article/{id}", Public: true, Timeout: 15 * time.Millisecond}, op); err != nil {
		t.Fatal(err)
	}
	var group sync.WaitGroup
	for path, status := range map[string]int{"blocked": 504, "panic": 500, "internal": 500, "absent": 404, "ok": 200} {
		group.Go(func() {
			response := httptest.NewRecorder()
			registry.ServeHTTP(response, httptest.NewRequest(http.MethodGet, "/article/"+path, nil))
			if response.Code != status || strings.Contains(response.Body.String(), "private") {
				t.Errorf("%s: got %d, want %d (%s)", path, response.Code, status, response.Body)
			}
		})
	}
	group.Wait()
}

func TestOperationRejectsInvalidComposition(t *testing.T) {
	for _, tc := range []struct {
		name   string
		update func(*Route, *Operation[article, article])
	}{
		{"missing ID", func(_ *Route, op *Operation[article, article]) { op.ID = "" }},
		{"missing binder", func(_ *Route, op *Operation[article, article]) { op.Bind = nil }},
		{"missing service", func(_ *Route, op *Operation[article, article]) { op.Execute = nil }},
		{"missing access policy", func(_ *Route, op *Operation[article, article]) { op.Authorize = nil }},
		{"ambiguous access policy", func(route *Route, _ *Operation[article, article]) { route.Public = true }},
		{"missing method", func(route *Route, _ *Operation[article, article]) { route.Method = "" }},
		{"relative route", func(route *Route, _ *Operation[article, article]) { route.Path = "relative" }},
		{"invalid timeout", func(route *Route, _ *Operation[article, article]) { route.Timeout = -time.Nanosecond }},
		{"invalid limit", func(route *Route, _ *Operation[article, article]) { route.MaxBodyBytes = -1 }},
		{"missing success status semantics", func(route *Route, _ *Operation[article, article]) { route.SuccessStatus = 400 }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			registry := NewRegistry(nil)
			route := Route{Method: http.MethodPost, Path: "/articles"}
			op := draftOperation()
			tc.update(&route, &op)
			if err := Register(registry, route, op); err == nil {
				t.Fatal("invalid composition accepted")
			}
		})
	}
}

func TestOperationOutputAndCancelledInput(t *testing.T) {
	for _, tc := range []struct {
		name         string
		status, want int
		validate     func(string) error
		cancel       bool
	}{
		{"204 response has no representation", 204, 204, nil, false},
		{"unsafe output is hidden", 200, 500, func(string) error { return errors.New("private response data") }, false},
		{"already cancelled request never executes", 200, 408, nil, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			registry := NewRegistry(nil)
			bound := false
			op := Operation[struct{}, string]{
				ID:             "example.show",
				Bind:           func(*http.Request) (struct{}, error) { bound = true; return struct{}{}, nil },
				Execute:        func(context.Context, struct{}) (string, error) { return "private response data", nil },
				ValidateOutput: tc.validate,
			}
			if err := Register(registry, Route{Method: "GET", Path: "/", Public: true, SuccessStatus: tc.status}, op); err != nil {
				t.Fatal(err)
			}
			request := httptest.NewRequest(http.MethodGet, "/", nil)
			if tc.cancel {
				ctx, cancel := context.WithCancel(request.Context())
				cancel()
				request = request.WithContext(ctx)
			}
			recorder := httptest.NewRecorder()
			registry.ServeHTTP(recorder, request)
			if recorder.Code != tc.want || strings.Contains(recorder.Body.String(), "private") {
				t.Fatalf("unexpected response: %d %s", recorder.Code, recorder.Body)
			}
			if tc.cancel && bound {
				t.Fatal("cancelled request reached binder")
			}
			if tc.status == 204 && (recorder.Body.Len() != 0 || recorder.Header().Get("Content-Type") != "") {
				t.Fatal("204 supplied representation")
			}
		})
	}
}

func FuzzJSONOperation(f *testing.F) {
	f.Add(`{"title":"Draft"}`)
	f.Add("{}")
	f.Add("null")
	f.Fuzz(func(t *testing.T, body string) {
		registry := NewRegistry(nil)
		op := draftOperation()
		op.Authorize = nil
		err := Register(registry, Route{Method: http.MethodPost, Path: "/", Public: true, MaxBodyBytes: 64}, op)
		if err != nil {
			t.Fatal(err)
		}
		request := httptest.NewRequest(http.MethodPost, "/", strings.NewReader(body))
		request.Header.Set("Content-Type", "application/json")
		recorder := httptest.NewRecorder()
		registry.ServeHTTP(recorder, request)
		switch recorder.Code {
		case http.StatusOK, http.StatusBadRequest, http.StatusRequestEntityTooLarge:
		default:
			t.Fatalf("unexpected status %d", recorder.Code)
		}
	})
}

func TestDeadlineDuringOutputValidationPreventsSuccess(t *testing.T) {
	registry := NewRegistry(nil)
	op := Operation[struct{}, context.Context]{
		ID:             "example.validate",
		Bind:           func(*http.Request) (struct{}, error) { return struct{}{}, nil },
		Execute:        func(ctx context.Context, _ struct{}) (context.Context, error) { return ctx, nil },
		ValidateOutput: func(ctx context.Context) error { <-ctx.Done(); return nil },
	}
	err := Register(registry, Route{Method: http.MethodGet, Path: "/", Public: true, Timeout: 25 * time.Millisecond}, op)
	if err != nil {
		t.Fatal(err)
	}
	recorder := httptest.NewRecorder()
	registry.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/", nil))
	if recorder.Code != http.StatusGatewayTimeout {
		t.Fatalf("unexpected status %d", recorder.Code)
	}
}

func TestOperationLogsOnlySafeCorrelatedMetadata(t *testing.T) {
	var log bytes.Buffer
	registry := NewRegistry(nil)
	op := draftOperation()
	op.Execute = func(context.Context, article) (article, error) {
		return article{}, errors.New("private database error")
	}
	route := Route{
		Method: http.MethodPost, Path: "/articles",
		Logger: slog.New(slog.NewJSONHandler(&log, nil)),
	}
	if err := Register(registry, route, op); err != nil {
		t.Fatal(err)
	}
	request := httptest.NewRequest(http.MethodPost, "/articles", strings.NewReader(`{"title":"Draft"}`))
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("X-Test-Role", "editor")
	recorder := httptest.NewRecorder()
	registry.ServeHTTP(recorder, request)
	var attributes map[string]any
	if err := json.Unmarshal(log.Bytes(), &attributes); err != nil {
		t.Fatal(err)
	}
	if attributes["request_id"] != recorder.Header().Get("X-Request-ID") ||
		attributes["operation_id"] != "articles.create" || attributes["status"] != float64(500) {
		t.Fatalf("unexpected log: %s", log.String())
	}
	for _, private := range []string{"private database error", "Draft", "editor"} {
		if strings.Contains(log.String(), private) {
			t.Fatalf("private data in log: %s", log.String())
		}
	}
}
