package platform

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func decodeProblem(t *testing.T, body []byte) map[string]any {
	t.Helper()
	decoded := map[string]any{}
	if err := json.Unmarshal(body, &decoded); err != nil {
		t.Fatalf("problem body is not JSON: %v (%s)", err, body)
	}
	return decoded
}

func TestMiddlewareRejectsBodyContractViolations(t *testing.T) {
	tests := []struct {
		name        string
		contentType string
		size        int64
		wantStatus  int
		wantCode    string
	}{
		{"non JSON content type", "text/plain", 8, http.StatusUnsupportedMediaType, CodeUnsupportedMediaType},
		{"oversized JSON body", "application/json", MaxBodyBytes + 1, http.StatusRequestEntityTooLarge, CodePayloadTooLarge},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			reached := false
			handler := Middleware(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { reached = true }))
			request := httptest.NewRequest(http.MethodPost, "/api/v1/articles", strings.NewReader("{}"))
			request.Header.Set("Content-Type", test.contentType)
			request.ContentLength = test.size
			recorder := httptest.NewRecorder()
			handler.ServeHTTP(recorder, request)

			if reached {
				t.Fatal("the guarded request must not reach the operation")
			}
			if recorder.Code != test.wantStatus {
				t.Fatalf("status = %d, want %d", recorder.Code, test.wantStatus)
			}
			problem := decodeProblem(t, recorder.Body.Bytes())
			if problem["code"] != test.wantCode {
				t.Fatalf("code = %v, want %s", problem["code"], test.wantCode)
			}
			requestID := recorder.Header().Get("X-Request-ID")
			if requestID == "" || problem["requestId"] != requestID {
				t.Fatalf("requestId %v must equal the X-Request-ID header %q", problem["requestId"], requestID)
			}
		})
	}
}

func TestMiddlewareNormalizesGenericProblemCodes(t *testing.T) {
	inner := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// OrangeServe writes its own problem body with a generic code.
		w.Header().Set("X-Request-ID", "request-1")
		w.Header().Set("Content-Type", "application/problem+json")
		w.WriteHeader(http.StatusBadRequest)
		_, _ = w.Write([]byte(`{"type":"about:blank","title":"Bad Request","status":400,"code":"invalid_request","requestId":"request-1"}`))
	})
	recorder := httptest.NewRecorder()
	Middleware(inner).ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/api/v1/articles", nil))

	problem := decodeProblem(t, recorder.Body.Bytes())
	if problem["code"] != CodeValidation {
		t.Fatalf("code = %v, want %s", problem["code"], CodeValidation)
	}
	if problem["requestId"] != "request-1" || recorder.Header().Get("X-Request-ID") != "request-1" {
		t.Fatal("the operation request id must be preserved")
	}
	for _, key := range []string{"type", "title", "status", "code", "requestId", "detail"} {
		if _, ok := problem[key]; !ok && key != "detail" {
			t.Fatalf("problem is missing %q: %v", key, problem)
		}
	}
	if len(problem) > len([]string{"type", "title", "status", "code", "requestId", "detail"}) {
		t.Fatalf("problem carries unexpected keys: %v", problem)
	}
}

func TestMiddlewareUsesRecordedCodeAndHeaders(t *testing.T) {
	inner := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		state := StateOf(r.Context())
		state.SetHeader("ETag", `"3"`)
		if err := Fail(state, CodeVersionConflict, "the article version changed"); err != nil {
			w.Header().Set("Content-Type", "application/problem+json")
			w.WriteHeader(http.StatusConflict)
			_, _ = w.Write([]byte(`{"type":"about:blank","title":"Conflict","status":409,"code":"conflict"}`))
		}
	})
	recorder := httptest.NewRecorder()
	Middleware(inner).ServeHTTP(recorder, httptest.NewRequest(http.MethodPut, "/api/v1/articles/x", nil))

	problem := decodeProblem(t, recorder.Body.Bytes())
	if problem["code"] != CodeVersionConflict || problem["detail"] != "the article version changed" {
		t.Fatalf("problem = %v, want the recorded code and detail", problem)
	}
	if problem["status"] != float64(http.StatusConflict) {
		t.Fatalf("problem status = %v", problem["status"])
	}
}

func TestMiddlewareKeepsSuccessfulResponses(t *testing.T) {
	inner := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		state := StateOf(r.Context())
		state.SetHeader("ETag", `"2"`)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusCreated)
		_, _ = w.Write([]byte(`{"status":"ok"}`))
	})
	recorder := httptest.NewRecorder()
	Middleware(inner).ServeHTTP(recorder, httptest.NewRequest(http.MethodPost, "/api/v1/articles", nil))

	if recorder.Code != http.StatusCreated || recorder.Body.String() != `{"status":"ok"}` {
		t.Fatalf("response = %d %s", recorder.Code, recorder.Body.String())
	}
	if recorder.Header().Get("ETag") != `"2"` {
		t.Fatalf("ETag header = %q", recorder.Header().Get("ETag"))
	}
	if recorder.Header().Get("X-Request-ID") == "" {
		t.Fatal("every response needs an X-Request-ID")
	}
}

func TestMiddlewareInternalErrorsLeakNothing(t *testing.T) {
	inner := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		panic("database password is not a public detail")
	})
	recorder := httptest.NewRecorder()
	Middleware(inner).ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/api/v1/articles", nil))

	problem := decodeProblem(t, recorder.Body.Bytes())
	if problem["code"] != CodeInternalError {
		t.Fatalf("code = %v, want %s", problem["code"], CodeInternalError)
	}
	if _, ok := problem["detail"]; ok {
		t.Fatalf("internal errors must not carry a detail: %v", problem)
	}
}
