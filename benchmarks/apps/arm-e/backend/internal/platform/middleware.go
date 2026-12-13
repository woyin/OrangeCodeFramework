package platform

import (
	"bytes"
	"context"
	"mime"
	"net/http"
)

// MaxBodyBytes is the documented request body limit for JSON endpoints.
const MaxBodyBytes = 256 * 1024

// Middleware installs the request identifier, enforces the body contract before
// authentication and rewrites every failure into the RFC 9457 problem envelope
// with a CMS problem code.
func Middleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		state := &State{Header: http.Header{}, RequestID: NewToken()}
		recorder := &recorder{header: http.Header{}}
		run(next, recorder, state, r.WithContext(WithState(r.Context(), state)))
		flush(w, recorder, state)
	})
}

// run executes the guarded operation chain. An escaping panic becomes the shared
// 500 problem, so the RFC 9457 contract also holds outside OrangeServe handlers.
func run(next http.Handler, recorder *recorder, state *State, r *http.Request) {
	defer func() {
		if recovered := recover(); recovered != nil {
			recorder.reset()
			state.Code = CodeInternalError
			state.Detail = ""
			encodeProblem(recorder, http.StatusInternalServerError, CodeInternalError, state.RequestID, "")
		}
	}()
	if code, detail := bodyContractViolation(r); code != "" {
		WriteProblem(recorder, state.RequestID, code, detail)
		return
	}
	next.ServeHTTP(recorder, r)
}

// RequestID returns the identifier of the running request.
func RequestID(ctx context.Context) string {
	if state := StateOf(ctx); state != nil && state.RequestID != "" {
		return state.RequestID
	}
	return ""
}

func bodyContractViolation(r *http.Request) (code, detail string) {
	switch r.Method {
	case http.MethodPost, http.MethodPut, http.MethodPatch:
	default:
		return "", ""
	}
	if raw := r.Header.Get("Content-Type"); raw != "" {
		mediaType, _, err := mime.ParseMediaType(raw)
		if err != nil || mediaType != "application/json" {
			return CodeUnsupportedMediaType, "Content-Type must be application/json"
		}
	} else if r.ContentLength > 0 {
		return CodeUnsupportedMediaType, "Content-Type must be application/json"
	}
	if r.ContentLength > MaxBodyBytes {
		return CodePayloadTooLarge, "the request body exceeds 256 KiB"
	}
	return "", ""
}

// recorder buffers one operation response so the envelope can be normalised.
type recorder struct {
	header http.Header
	status int
	body   bytes.Buffer
}

func (r *recorder) Header() http.Header { return r.header }

func (r *recorder) reset() {
	r.status = 0
	r.body.Reset()
}

func (r *recorder) WriteHeader(status int) {
	if r.status == 0 {
		r.status = status
	}
}

func (r *recorder) Write(payload []byte) (int, error) {
	if r.status == 0 {
		r.status = http.StatusOK
	}
	return r.body.Write(payload)
}

func flush(w http.ResponseWriter, recorder *recorder, state *State) {
	requestID := recorder.header.Get("X-Request-ID")
	if requestID == "" {
		requestID = state.RequestID
	}
	for name, values := range recorder.header {
		if name == "X-Request-ID" {
			continue
		}
		for _, value := range values {
			w.Header().Add(name, value)
		}
	}
	for name, values := range state.Header {
		w.Header().Del(name)
		for _, value := range values {
			w.Header().Add(name, value)
		}
	}
	w.Header().Set("X-Request-ID", requestID)
	status := recorder.status
	if status == 0 {
		status = http.StatusOK
	}
	if status >= 400 {
		code := state.Code
		if code == "" {
			code = codeForStatus(status)
		}
		encodeProblem(w, status, code, requestID, state.Detail)
		return
	}
	w.WriteHeader(status)
	if recorder.body.Len() > 0 {
		_, _ = w.Write(recorder.body.Bytes())
	}
}
