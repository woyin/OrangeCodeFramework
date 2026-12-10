// Package orangeserve binds typed application operations to native Go HTTP handlers.
package orangeserve

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"regexp"
	"strings"
	"sync"
	"time"
)

const (
	defaultTimeout   = 10 * time.Second
	defaultBodyLimit = 256 * 1024
)

// Route sets the transport policy for one operation. Public access must be
// explicit. Zero timeout, body limit and status values use server defaults.
type Route struct {
	Method        string
	Path          string
	Public        bool
	Timeout       time.Duration
	MaxBodyBytes  int64
	SuccessStatus int
	// Logger receives request ID, operation ID, status and elapsed time.
	Logger *slog.Logger
}

// Operation binds, authorizes and executes one typed service function. Bind
// must only parse input. Protected operations require Authorize, which runs
// before Bind. Ownership checks that need parsed input belong in Execute.
// Validate and ValidateOutput may be nil when the service enforces the values.
type Operation[I, O any] struct {
	ID             string
	Bind           func(*http.Request) (I, error)
	Authorize      func(*http.Request) error
	Validate       func(I) error
	Execute        func(context.Context, I) (O, error)
	ValidateOutput func(O) error
}

// Registry adds operation ID uniqueness to a standard ServeMux.
type Registry struct {
	mux *http.ServeMux
	mu  sync.Mutex
	ids map[string]struct{}
}

// NewRegistry uses the caller's mux or creates one when mux is nil.
func NewRegistry(mux *http.ServeMux) *Registry {
	if mux == nil {
		mux = http.NewServeMux()
	}
	return &Registry{mux: mux, ids: make(map[string]struct{})}
}

// ServeHTTP delegates to the native mux.
func (r *Registry) ServeHTTP(w http.ResponseWriter, request *http.Request) {
	r.mux.ServeHTTP(w, request)
}

var operationID = regexp.MustCompile(`^[a-z][a-z0-9]*([.-][a-z0-9]+)*$`)

// Register adds the typed operation with a native method and path pattern.
// It returns an error for a configuration conflict and preserves other routes.
func Register[I, O any](registry *Registry, route Route, operation Operation[I, O]) error {
	if err := checkOperation(route, operation); err != nil {
		return err
	}
	route = route.withDefaults()
	registry.mu.Lock()
	defer registry.mu.Unlock()
	if _, exists := registry.ids[operation.ID]; exists {
		return fmt.Errorf("operation %q already registered", operation.ID)
	}
	if err := registerPattern(registry.mux, route.Method+" "+route.Path, handleOperation(route, operation)); err != nil {
		return err
	}
	registry.ids[operation.ID] = struct{}{}
	return nil
}

func checkOperation[I, O any](route Route, operation Operation[I, O]) error {
	if !operationID.MatchString(operation.ID) || operation.Bind == nil || operation.Execute == nil {
		return errors.New("operation requires a stable ID, Bind and Execute")
	}
	if route.Public == (operation.Authorize != nil) {
		return errors.New("operation requires exactly one of Public access or Authorize")
	}
	return route.validate()
}

func (route Route) validate() error {
	if route.Method == "" || !strings.HasPrefix(route.Path, "/") || strings.ContainsAny(route.Method+route.Path, " \t\r\n") {
		return errors.New("route requires a method and an absolute URL path")
	}
	if route.Timeout < 0 || route.MaxBodyBytes < 0 {
		return errors.New("route limits must be positive or use the defaults")
	}
	if route.SuccessStatus != 0 && (route.SuccessStatus < 200 || route.SuccessStatus > 299) {
		return errors.New("success status must be in the 2xx range")
	}
	return nil
}

func (route Route) withDefaults() Route {
	if route.Timeout == 0 {
		route.Timeout = defaultTimeout
	}
	if route.MaxBodyBytes == 0 {
		route.MaxBodyBytes = defaultBodyLimit
	}
	if route.SuccessStatus == 0 {
		route.SuccessStatus = http.StatusOK
	}
	return route
}

func registerPattern(mux *http.ServeMux, pattern string, handler http.Handler) (err error) {
	defer func() {
		if recover() != nil {
			err = fmt.Errorf("invalid or conflicting HTTP route %q", pattern)
		}
	}()
	mux.Handle(pattern, handler)
	return nil
}

type requestIDKey struct{}

// RequestID returns the server-issued identifier carried by an operation context.
func RequestID(ctx context.Context) string {
	value, _ := ctx.Value(requestIDKey{}).(string)
	return value
}

func handleOperation[I, O any](route Route, operation Operation[I, O]) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requestID := rand.Text()
		started := time.Now()
		status := route.SuccessStatus
		w.Header().Set("X-Request-ID", requestID)
		defer func() {
			if recover() != nil {
				status = writeProblem(w, requestID, nil)
			}
			if route.Logger != nil {
				route.Logger.LogAttrs(r.Context(), slog.LevelInfo, "HTTP operation completed",
					slog.String("request_id", requestID),
					slog.String("operation_id", operation.ID),
					slog.Int("status", status),
					slog.Duration("duration", time.Since(started)),
				)
			}
		}()
		ctx, cancel := context.WithTimeout(context.WithValue(r.Context(), requestIDKey{}, requestID), route.Timeout)
		defer cancel()
		r = r.WithContext(ctx)
		r.Body = http.MaxBytesReader(w, r.Body, route.MaxBodyBytes)
		body, err := runOperation(r, operation, route.SuccessStatus)
		if err == nil {
			err = ctx.Err()
		}
		if err != nil {
			status = writeProblem(w, requestID, err)
			return
		}
		if body != nil {
			w.Header().Set("Content-Type", "application/json")
		}
		w.WriteHeader(route.SuccessStatus)
		if body != nil {
			_, _ = w.Write(body)
		}
	})
}

func runOperation[I, O any](request *http.Request, operation Operation[I, O], status int) ([]byte, error) {
	input, err := bindInput(request, operation)
	if err != nil {
		return nil, err
	}
	ctx := request.Context()
	output, err := operation.Execute(ctx, input)
	if err != nil {
		return nil, err
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if operation.ValidateOutput != nil {
		if err := operation.ValidateOutput(output); err != nil {
			return nil, errors.New("invalid operation output")
		}
	}
	if status == http.StatusNoContent || status == http.StatusResetContent {
		return nil, nil
	}
	return json.Marshal(output)
}

func bindInput[I, O any](request *http.Request, operation Operation[I, O]) (I, error) {
	var zero I
	if operation.Authorize != nil {
		if err := operation.Authorize(request); err != nil {
			return zero, err
		}
	}
	if err := request.Context().Err(); err != nil {
		return zero, err
	}
	input, err := operation.Bind(request)
	if err != nil {
		return zero, err
	}
	if operation.Validate != nil {
		if err := operation.Validate(input); err != nil {
			return zero, errors.Join(ErrInvalidRequest, err)
		}
	}
	return input, request.Context().Err()
}
