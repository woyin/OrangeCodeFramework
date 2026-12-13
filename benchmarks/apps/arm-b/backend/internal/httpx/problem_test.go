package httpx

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestWriteProblemEnvelope(t *testing.T) {
	request := httptest.NewRequest(http.MethodGet, "/api/v1/articles", nil)
	request = request.WithContext(WithRequestID(request.Context(), "req-123"))
	recorder := httptest.NewRecorder()

	WriteProblem(recorder, request, http.StatusConflict, CodeVersionConflict, "the article changed")

	if got := recorder.Code; got != http.StatusConflict {
		t.Fatalf("status = %d, want %d", got, http.StatusConflict)
	}
	if got := recorder.Header().Get("Content-Type"); got != ContentTypeProblem {
		t.Fatalf("content type = %q, want %q", got, ContentTypeProblem)
	}
	var problem Problem
	if err := json.Unmarshal(recorder.Body.Bytes(), &problem); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if problem.RequestID != "req-123" {
		t.Errorf("requestId = %q, want %q", problem.RequestID, "req-123")
	}
	if problem.Status != http.StatusConflict {
		t.Errorf("status field = %d, want %d", problem.Status, http.StatusConflict)
	}
	if problem.Code != CodeVersionConflict {
		t.Errorf("code = %q, want %q", problem.Code, CodeVersionConflict)
	}
	if problem.Title == "" || problem.Type == "" {
		t.Errorf("title and type must not be empty: %+v", problem)
	}
}

func TestWriteProblemOmitsEmptyDetail(t *testing.T) {
	request := httptest.NewRequest(http.MethodGet, "/api/v1/articles", nil)
	recorder := httptest.NewRecorder()
	WriteProblem(recorder, request, http.StatusNotFound, CodeNotFound, "")

	var raw map[string]any
	if err := json.Unmarshal(recorder.Body.Bytes(), &raw); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if _, present := raw["detail"]; present {
		t.Fatal("empty detail must be omitted from the problem body")
	}
	for _, key := range []string{"type", "title", "status", "code", "requestId"} {
		if _, present := raw[key]; !present {
			t.Errorf("problem body is missing %q", key)
		}
	}
	if len(raw) != 5 {
		t.Errorf("problem body has %d keys, want 5: %v", len(raw), raw)
	}
}

func TestWriteProblemGeneratesRequestID(t *testing.T) {
	request := httptest.NewRequest(http.MethodGet, "/api/v1/health/live", nil)
	recorder := httptest.NewRecorder()
	WriteProblem(recorder, request, http.StatusInternalServerError, CodeInternalError, "")

	header := recorder.Header().Get("X-Request-ID")
	if header == "" {
		t.Fatal("X-Request-ID header must be set")
	}
	var problem Problem
	if err := json.Unmarshal(recorder.Body.Bytes(), &problem); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if problem.RequestID != header {
		t.Errorf("problem.requestId = %q, want %q", problem.RequestID, header)
	}
}

func TestEveryCodeHasTitleAndType(t *testing.T) {
	codes := []string{
		CodeInvalidCredentials, CodeSessionRevoked, CodeCSRFInvalid, CodeForbidden, CodeNotFound,
		CodeValidationError, CodeUnsupportedMedia, CodePayloadTooLarge, CodePreconditionRequire,
		CodeVersionConflict, CodeSlugConflict, CodeEmailConflict, CodeInvalidTransition,
		CodeArticleNotEditable, CodeCategoryInUse, CodeSelfDisable, CodeLastAdmin, CodeRateLimited,
		CodeServiceUnavailable, CodeInternalError,
	}
	for _, code := range codes {
		if TitleFor(code) == "" {
			t.Errorf("TitleFor(%q) is empty", code)
		}
		if TypeFor(code) == "" {
			t.Errorf("TypeFor(%q) is empty", code)
		}
		if TypeFor(code) == TypeFor("") && code != "" {
			t.Errorf("TypeFor(%q) fell back to the unknown-code type", code)
		}
	}
}

func TestFormatTimeUsesMillisecondUTC(t *testing.T) {
	value := time.Date(2024, time.March, 4, 5, 6, 7, 123456789, time.FixedZone("offset", 3600))
	if got, want := FormatTime(value), "2024-03-04T04:06:07.123Z"; got != want {
		t.Fatalf("FormatTime = %q, want %q", got, want)
	}
	if got := FormatOptionalTime(nil); got != nil {
		t.Fatalf("FormatOptionalTime(nil) = %v, want nil", *got)
	}
	formatted := FormatOptionalTime(&value)
	if formatted == nil || *formatted != "2024-03-04T04:06:07.123Z" {
		t.Fatalf("FormatOptionalTime = %v", formatted)
	}
}

func TestTruncateToMillis(t *testing.T) {
	value := time.Date(2024, time.March, 4, 5, 6, 7, 987654321, time.UTC)
	got := TruncateToMillis(value)
	if got.Nanosecond() != 987000000 {
		t.Fatalf("nanoseconds = %d, want 987000000", got.Nanosecond())
	}
	if got.Location() != time.UTC {
		t.Fatalf("location = %v, want UTC", got.Location())
	}
}
