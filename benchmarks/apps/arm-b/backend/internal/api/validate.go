package api

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/orangecms/arm-b/backend/internal/httpx"
)

// Body and field limits from the frozen CMS contract.
const (
	maxBodyBytes    = 256 * 1024
	maxTitleRunes   = 160
	maxSlugRunes    = 120
	maxBodyRunes    = 50000
	maxTags         = 10
	maxTagRunes     = 40
	maxQueryRunes   = 200
	maxPageSize     = 100
	defaultPageSize = 20
)

var (
	slugPattern  = regexp.MustCompile(`^[a-z0-9]+(?:-[a-z0-9]+)*$`)
	tagPattern   = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,39}$`)
	uuidPattern  = regexp.MustCompile(`^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`)
	emailPattern = regexp.MustCompile(`^[^@\s]+@[^@\s]+\.[^@\s]+$`)
)

// validationError is a field level rejection rendered as 400 VALIDATION_ERROR.
type validationError struct {
	Field   string
	Problem string
}

func (e validationError) Error() string {
	if e.Field == "" {
		return e.Problem
	}
	return fmt.Sprintf("field %q %s", e.Field, e.Problem)
}

func fail(field, problem string) error { return validationError{Field: field, Problem: problem} }

// problem writes a problem+json response.
func problem(w http.ResponseWriter, r *http.Request, status int, code, detail string) {
	httpx.WriteProblem(w, r, status, code, detail)
}

// writeValidation renders a validation error as 400 VALIDATION_ERROR.
func writeValidation(w http.ResponseWriter, r *http.Request, err error) {
	var verr validationError
	if errors.As(err, &verr) {
		problem(w, r, http.StatusBadRequest, httpx.CodeValidationError, verr.Error())
		return
	}
	problem(w, r, http.StatusBadRequest, httpx.CodeValidationError, "the request is invalid")
}

// isJSONContentType reports whether the request body uses a JSON media type.
func isJSONContentType(raw string) bool {
	if raw == "" {
		return false
	}
	mediaType, _, err := mime.ParseMediaType(raw)
	if err != nil {
		return false
	}
	return mediaType == "application/json" || strings.HasSuffix(mediaType, "+json")
}

// readBody enforces the media type and payload limit before authentication so
// that 415 and 413 keep precedence over 401 and 403.
func readBody(w http.ResponseWriter, r *http.Request) ([]byte, bool) {
	if !isJSONContentType(r.Header.Get("Content-Type")) {
		problem(w, r, http.StatusUnsupportedMediaType, httpx.CodeUnsupportedMedia, "Content-Type must be application/json")
		return nil, false
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxBodyBytes))
	if err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			problem(w, r, http.StatusRequestEntityTooLarge, httpx.CodePayloadTooLarge, "request body must not exceed 262144 bytes")
			return nil, false
		}
		problem(w, r, http.StatusBadRequest, httpx.CodeValidationError, "request body could not be read")
		return nil, false
	}
	return body, true
}

// decodeBody rejects unknown fields and trailing tokens.
func decodeBody(body []byte, target any) error {
	decoder := json.NewDecoder(bytes.NewReader(body))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(target); err != nil {
		var typeErr *json.UnmarshalTypeError
		switch {
		case errors.As(err, &typeErr):
			return fail(typeErr.Field, "has the wrong JSON type")
		case strings.HasPrefix(err.Error(), "json: unknown field "):
			return validationError{Problem: "unknown field " + strings.TrimPrefix(err.Error(), "json: unknown field ")}
		default:
			return validationError{Problem: "must be one valid JSON object"}
		}
	}
	if err := decoder.Decode(new(json.RawMessage)); !errors.Is(err, io.EOF) {
		return validationError{Problem: "must contain exactly one JSON object"}
	}
	return nil
}

// parsePaging validates page and pageSize query parameters.
func parsePaging(values url.Values) (int, int, error) {
	page := 1
	pageSize := defaultPageSize
	if raw := values.Get("page"); raw != "" {
		parsed, err := strconv.Atoi(raw)
		if err != nil || parsed < 1 {
			return 0, 0, fail("page", "must be an integer greater than or equal to 1")
		}
		page = parsed
	}
	if raw := values.Get("pageSize"); raw != "" {
		parsed, err := strconv.Atoi(raw)
		if err != nil || parsed < 1 || parsed > maxPageSize {
			return 0, 0, fail("pageSize", "must be an integer between 1 and 100")
		}
		pageSize = parsed
	}
	return page, pageSize, nil
}

// parseIfMatch extracts the expected version from an If-Match header.
func parseIfMatch(r *http.Request) (version int, present bool, err error) {
	raw := strings.TrimSpace(r.Header.Get("If-Match"))
	if raw == "" {
		return 0, false, nil
	}
	if len(raw) < 3 || raw[0] != '"' || raw[len(raw)-1] != '"' {
		return 0, true, fail("If-Match", "must be a quoted numeric version such as \"3\"")
	}
	digits := raw[1 : len(raw)-1]
	for _, char := range digits {
		if char < '0' || char > '9' {
			return 0, true, fail("If-Match", "must be a quoted numeric version such as \"3\"")
		}
	}
	parsed, convErr := strconv.Atoi(digits)
	if convErr != nil || parsed < 1 {
		return 0, true, fail("If-Match", "must be a quoted numeric version such as \"3\"")
	}
	return parsed, true, nil
}

// parsePathID validates a UUID path parameter.
func parsePathID(r *http.Request, name string) (string, error) {
	value := r.PathValue(name)
	if !uuidPattern.MatchString(value) {
		return "", fail(name, "must be a UUID")
	}
	return strings.ToLower(value), nil
}

// parseRevisionVersion validates the numeric revision path parameter.
func parseRevisionVersion(raw string) (int, error) {
	if raw == "" {
		return 0, fail("version", "must be a positive revision number")
	}
	for _, char := range raw {
		if char < '0' || char > '9' {
			return 0, fail("version", "must be a positive revision number")
		}
	}
	parsed, err := strconv.Atoi(raw)
	if err != nil || parsed < 1 {
		return 0, fail("version", "must be a positive revision number")
	}
	return parsed, nil
}

// validateQueryText validates the optional q search parameter.
func validateQueryText(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if utf8.RuneCountInString(trimmed) > maxQueryRunes {
		return "", fail("q", "must not exceed 200 characters")
	}
	return trimmed, nil
}

// validateCategoryFilter validates the optional categoryId filter.
func validateCategoryFilter(raw string) (string, error) {
	if raw == "" {
		return "", nil
	}
	if !uuidPattern.MatchString(raw) {
		return "", fail("categoryId", "must be a UUID")
	}
	return strings.ToLower(raw), nil
}

// validateTagFilter validates the optional tag filter.
func validateTagFilter(raw string) (string, error) {
	if raw == "" {
		return "", nil
	}
	if !tagPattern.MatchString(raw) {
		return "", fail("tag", "must match the lowercase tag pattern")
	}
	return raw, nil
}
