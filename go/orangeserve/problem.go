package orangeserve

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
)

// Error markers report a documented problem while preserving the service cause
// through standard wrapping with fmt.Errorf or errors.Join.
var (
	ErrInvalidRequest       = errors.New("invalid request")
	ErrUnauthorized         = errors.New("authentication required")
	ErrForbidden            = errors.New("forbidden")
	ErrNotFound             = errors.New("not found")
	ErrConflict             = errors.New("conflict")
	ErrPayloadTooLarge      = errors.New("payload too large")
	ErrUnsupportedMediaType = errors.New("unsupported media type")
	ErrUnprocessable        = errors.New("unprocessable content")
	ErrPreconditionRequired = errors.New("precondition required")
	ErrRateLimited          = errors.New("too many requests")
	ErrUnavailable          = errors.New("service unavailable")
)

// Problem describes an HTTP failure without carrying private error messages.
type Problem struct {
	Type      string `json:"type"`
	Title     string `json:"title"`
	Status    int    `json:"status"`
	Code      string `json:"code"`
	RequestID string `json:"requestId"`
}

func writeProblem(w http.ResponseWriter, requestID string, err error) int {
	status, code := classify(err)
	payload := Problem{
		Type: "about:blank", Title: http.StatusText(status),
		Status: status, Code: code, RequestID: requestID,
	}
	w.Header().Set("Content-Type", "application/problem+json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
	return status
}

func classify(err error) (int, string) {
	mappings := [...]struct {
		err    error
		status int
		code   string
	}{
		{context.DeadlineExceeded, http.StatusGatewayTimeout, "deadline_exceeded"},
		{context.Canceled, http.StatusRequestTimeout, "request_cancelled"},
		{ErrInvalidRequest, http.StatusBadRequest, "invalid_request"},
		{ErrUnauthorized, http.StatusUnauthorized, "unauthorized"},
		{ErrForbidden, http.StatusForbidden, "forbidden"},
		{ErrNotFound, http.StatusNotFound, "not_found"},
		{ErrConflict, http.StatusConflict, "conflict"},
		{ErrPayloadTooLarge, http.StatusRequestEntityTooLarge, "payload_too_large"},
		{ErrUnsupportedMediaType, http.StatusUnsupportedMediaType, "unsupported_media_type"},
		{ErrUnprocessable, http.StatusUnprocessableEntity, "unprocessable_content"},
		{ErrPreconditionRequired, http.StatusPreconditionRequired, "precondition_required"},
		{ErrRateLimited, http.StatusTooManyRequests, "rate_limited"},
		{ErrUnavailable, http.StatusServiceUnavailable, "service_unavailable"},
	}
	for _, mapping := range mappings {
		if errors.Is(err, mapping.err) {
			return mapping.status, mapping.code
		}
	}
	return http.StatusInternalServerError, "internal_error"
}
