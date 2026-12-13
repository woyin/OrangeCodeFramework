// Package httpx holds the transport helpers shared by every HTTP handler: the
// RFC 9457 problem envelope, JSON responses, request identifiers, timestamps
// and HTML escaping for public output.
package httpx

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"html"
	"net/http"
	"strings"
)

// Content types used by the API.
const (
	ContentTypeJSON    = "application/json"
	ContentTypeProblem = "application/problem+json"
)

// Problem codes from the frozen wire contract.
const (
	CodeInvalidCredentials  = "INVALID_CREDENTIALS"
	CodeSessionRevoked      = "SESSION_REVOKED"
	CodeCSRFInvalid         = "CSRF_INVALID"
	CodeForbidden           = "FORBIDDEN"
	CodeNotFound            = "NOT_FOUND"
	CodeMethodNotAllowed    = "METHOD_NOT_ALLOWED"
	CodeValidationError     = "VALIDATION_ERROR"
	CodeUnsupportedMedia    = "UNSUPPORTED_MEDIA_TYPE"
	CodePayloadTooLarge     = "PAYLOAD_TOO_LARGE"
	CodePreconditionRequire = "PRECONDITION_REQUIRED"
	CodeVersionConflict     = "VERSION_CONFLICT"
	CodeSlugConflict        = "SLUG_CONFLICT"
	CodeEmailConflict       = "EMAIL_CONFLICT"
	CodeInvalidTransition   = "INVALID_STATE_TRANSITION"
	CodeArticleNotEditable  = "ARTICLE_NOT_EDITABLE"
	CodeCategoryInUse       = "CATEGORY_IN_USE"
	CodeSelfDisable         = "SELF_DISABLE_FORBIDDEN"
	CodeLastAdmin           = "LAST_ADMIN_FORBIDDEN"
	CodeRateLimited         = "RATE_LIMITED"
	CodeServiceUnavailable  = "SERVICE_UNAVAILABLE"
	CodeInternalError       = "INTERNAL_ERROR"
)

// Problem is the RFC 9457 envelope. Field order and names are part of the
// frozen wire contract; no additional keys are permitted.
type Problem struct {
	Type      string `json:"type"`
	Title     string `json:"title"`
	Status    int    `json:"status"`
	Code      string `json:"code"`
	RequestID string `json:"requestId"`
	Detail    string `json:"detail,omitempty"`
}

var problemTitles = map[string]string{
	CodeInvalidCredentials:  "Invalid credentials",
	CodeSessionRevoked:      "Session revoked",
	CodeCSRFInvalid:         "Invalid CSRF token",
	CodeForbidden:           "Forbidden",
	CodeNotFound:            "Not found",
	CodeMethodNotAllowed:    "Method not allowed",
	CodeValidationError:     "Validation failed",
	CodeUnsupportedMedia:    "Unsupported media type",
	CodePayloadTooLarge:     "Payload too large",
	CodePreconditionRequire: "Precondition required",
	CodeVersionConflict:     "Version conflict",
	CodeSlugConflict:        "Slug conflict",
	CodeEmailConflict:       "Email conflict",
	CodeInvalidTransition:   "Invalid state transition",
	CodeArticleNotEditable:  "Article not editable",
	CodeCategoryInUse:       "Category in use",
	CodeSelfDisable:         "Self disable forbidden",
	CodeLastAdmin:           "Last admin forbidden",
	CodeRateLimited:         "Too many requests",
	CodeServiceUnavailable:  "Service unavailable",
	CodeInternalError:       "Internal error",
}

// TitleFor returns the human readable title of a problem code.
func TitleFor(code string) string {
	if title, ok := problemTitles[code]; ok {
		return title
	}
	return "Request failed"
}

// TypeFor returns the stable problem type URI for a code.
func TypeFor(code string) string {
	return "https://orangecms.example/problems/" + strings.ReplaceAll(strings.ToLower(code), "_", "-")
}

type contextKey int

const requestIDKey contextKey = iota

// WithRequestID stores the request identifier in the context.
func WithRequestID(ctx context.Context, id string) context.Context {
	return context.WithValue(ctx, requestIDKey, id)
}

// RequestID returns the request identifier stored by the middleware.
func RequestID(ctx context.Context) string {
	id, _ := ctx.Value(requestIDKey).(string)
	return id
}

// NewRequestID returns a 16-byte hex request identifier.
func NewRequestID() string {
	var buf [16]byte
	if _, err := rand.Read(buf[:]); err != nil {
		return "request-id-unavailable"
	}
	return hex.EncodeToString(buf[:])
}

// WriteProblem writes a problem+json response. The request identifier always
// comes from the request context so the body and the X-Request-ID header match.
func WriteProblem(w http.ResponseWriter, r *http.Request, status int, code, detail string) {
	requestID := RequestID(r.Context())
	if requestID == "" {
		requestID = NewRequestID()
		w.Header().Set("X-Request-ID", requestID)
	}
	body := Problem{
		Type:      TypeFor(code),
		Title:     TitleFor(code),
		Status:    status,
		Code:      code,
		RequestID: requestID,
		Detail:    detail,
	}
	w.Header().Set("Content-Type", ContentTypeProblem)
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(body)
}

// WriteJSON writes a JSON response with the given status code.
func WriteJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", ContentTypeJSON)
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}

// EscapeHTML neutralises raw HTML so public endpoints never serve active markup.
func EscapeHTML(value string) string { return html.EscapeString(value) }
