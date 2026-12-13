package platform

import (
	"encoding/json"
	"errors"
	"net/http"

	"example.com/orangecode/orangeserve"
)

// Problem codes from the frozen wire contract. No other code is ever emitted.
const (
	CodeInvalidCredentials     = "INVALID_CREDENTIALS"
	CodeSessionRevoked         = "SESSION_REVOKED"
	CodeCSRFInvalid            = "CSRF_INVALID"
	CodeForbidden              = "FORBIDDEN"
	CodeNotFound               = "NOT_FOUND"
	CodeValidation             = "VALIDATION_ERROR"
	CodeUnsupportedMediaType   = "UNSUPPORTED_MEDIA_TYPE"
	CodePayloadTooLarge        = "PAYLOAD_TOO_LARGE"
	CodePreconditionRequired   = "PRECONDITION_REQUIRED"
	CodeVersionConflict        = "VERSION_CONFLICT"
	CodeSlugConflict           = "SLUG_CONFLICT"
	CodeEmailConflict          = "EMAIL_CONFLICT"
	CodeInvalidStateTransition = "INVALID_STATE_TRANSITION"
	CodeArticleNotEditable     = "ARTICLE_NOT_EDITABLE"
	CodeCategoryInUse          = "CATEGORY_IN_USE"
	CodeSelfDisableForbidden   = "SELF_DISABLE_FORBIDDEN"
	CodeLastAdminForbidden     = "LAST_ADMIN_FORBIDDEN"
	CodeRateLimited            = "RATE_LIMITED"
	CodeServiceUnavailable     = "SERVICE_UNAVAILABLE"
	CodeInternalError          = "INTERNAL_ERROR"
)

// marker maps one CMS problem code to the OrangeServe error marker that
// selects the matching HTTP status. The operation response keeps its own code.
func marker(code string) error {
	switch code {
	case CodeInvalidCredentials, CodeSessionRevoked:
		return orangeserve.ErrUnauthorized
	case CodeCSRFInvalid, CodeForbidden:
		return orangeserve.ErrForbidden
	case CodeNotFound:
		return orangeserve.ErrNotFound
	case CodeValidation:
		return orangeserve.ErrInvalidRequest
	case CodeUnsupportedMediaType:
		return orangeserve.ErrUnsupportedMediaType
	case CodePayloadTooLarge:
		return orangeserve.ErrPayloadTooLarge
	case CodePreconditionRequired:
		return orangeserve.ErrPreconditionRequired
	case CodeVersionConflict, CodeSlugConflict, CodeEmailConflict, CodeInvalidStateTransition,
		CodeArticleNotEditable, CodeCategoryInUse, CodeSelfDisableForbidden, CodeLastAdminForbidden:
		return orangeserve.ErrConflict
	case CodeRateLimited:
		return orangeserve.ErrRateLimited
	case CodeServiceUnavailable:
		return orangeserve.ErrUnavailable
	}
	return errors.New("internal error")
}

// Fail records the CMS problem code and optional public detail on the request
// state and returns the OrangeServe marker for its HTTP status.
func Fail(state *State, code, detail string) error {
	if state != nil {
		state.Code = code
		state.Detail = detail
	}
	return marker(code)
}

// statusOf reports the HTTP status the CMS contract assigns to one code.
func statusOf(code string) int {
	switch code {
	case CodeInvalidCredentials, CodeSessionRevoked:
		return http.StatusUnauthorized
	case CodeCSRFInvalid, CodeForbidden:
		return http.StatusForbidden
	case CodeNotFound:
		return http.StatusNotFound
	case CodeValidation:
		return http.StatusBadRequest
	case CodeUnsupportedMediaType:
		return http.StatusUnsupportedMediaType
	case CodePayloadTooLarge:
		return http.StatusRequestEntityTooLarge
	case CodePreconditionRequired:
		return http.StatusPreconditionRequired
	case CodeVersionConflict, CodeSlugConflict, CodeEmailConflict, CodeInvalidStateTransition,
		CodeArticleNotEditable, CodeCategoryInUse, CodeSelfDisableForbidden, CodeLastAdminForbidden:
		return http.StatusConflict
	case CodeRateLimited:
		return http.StatusTooManyRequests
	case CodeServiceUnavailable:
		return http.StatusServiceUnavailable
	}
	return http.StatusInternalServerError
}

// codeForStatus is the fallback used when a failure has no recorded CMS code,
// such as a panic inside an operation.
func codeForStatus(status int) string {
	switch status {
	case http.StatusBadRequest:
		return CodeValidation
	case http.StatusUnauthorized:
		return CodeSessionRevoked
	case http.StatusForbidden:
		return CodeForbidden
	case http.StatusNotFound:
		return CodeNotFound
	case http.StatusRequestEntityTooLarge:
		return CodePayloadTooLarge
	case http.StatusUnsupportedMediaType:
		return CodeUnsupportedMediaType
	case http.StatusPreconditionFailed, http.StatusConflict:
		return CodeVersionConflict
	case http.StatusPreconditionRequired:
		return CodePreconditionRequired
	case http.StatusTooManyRequests:
		return CodeRateLimited
	case http.StatusServiceUnavailable:
		return CodeServiceUnavailable
	}
	return CodeInternalError
}

// problem extends the shared OrangeServe problem with the optional public
// detail. The embedded fields flatten into type, title, status, code, requestId.
type problem struct {
	orangeserve.Problem
	Detail string `json:"detail,omitempty"`
}

func encodeProblem(w http.ResponseWriter, status int, code, requestID, detail string) {
	w.Header().Set("Content-Type", "application/problem+json")
	w.Header().Set("X-Request-ID", requestID)
	w.WriteHeader(status)
	body := problem{
		Problem: orangeserve.Problem{
			Type: "about:blank", Title: http.StatusText(status),
			Status: status, Code: code, RequestID: requestID,
		},
	}
	if detail != "" && status != http.StatusInternalServerError {
		body.Detail = detail
	}
	_ = json.NewEncoder(w).Encode(body)
}

// WriteProblem writes one CMS problem response with the given code.
func WriteProblem(w http.ResponseWriter, requestID, code, detail string) {
	encodeProblem(w, statusOf(code), code, requestID, detail)
}

// NotFound reports an unknown API route with the shared problem envelope.
func NotFound(w http.ResponseWriter, r *http.Request) {
	WriteProblem(w, RequestID(r.Context()), CodeNotFound, "unknown API route")
}
