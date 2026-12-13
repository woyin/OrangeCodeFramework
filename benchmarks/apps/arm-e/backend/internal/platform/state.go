package platform

import (
	"context"
	"net/http"
)

// State carries per-request facts between middleware, Authorize, Bind and
// Execute. It is created once per request and never shared between requests.
type State struct {
	// Code and Detail describe the failure currently being reported.
	Code   string
	Detail string
	// Header collects response headers an operation must add, such as ETag.
	Header http.Header
	// Session is the authenticated caller once Authorize has run.
	Session *Session
	// RequestID is the identifier of the current request.
	RequestID string
}

type stateKey struct{}

// WithState stores the request state on the context.
func WithState(ctx context.Context, state *State) context.Context {
	return context.WithValue(ctx, stateKey{}, state)
}

// StateOf returns the request state installed by Middleware.
func StateOf(ctx context.Context) *State {
	state, _ := ctx.Value(stateKey{}).(*State)
	return state
}

// SetHeader records a response header that Middleware writes for the operation.
func (s *State) SetHeader(name, value string) {
	if s == nil || s.Header == nil {
		return
	}
	s.Header.Set(name, value)
}
