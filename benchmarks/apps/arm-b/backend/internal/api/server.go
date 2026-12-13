// Package api exposes the OrangeCMS HTTP contract: routing, the problem
// envelope, authentication, CSRF, role checks and handler orchestration.
package api

import (
	"context"
	"log/slog"
	"net/http"
	"time"

	"github.com/gin-gonic/gin"

	"github.com/orangecms/arm-b/backend/internal/auth"
	"github.com/orangecms/arm-b/backend/internal/store"
)

// Pinger reports database readiness for the readiness probe.
type Pinger interface {
	Ping(ctx context.Context) error
}

// Options configures the HTTP server. Zero values are replaced with production
// safe defaults.
type Options struct {
	Logger        *slog.Logger
	SecureCookies bool
	SessionTTL    time.Duration
	Pinger        Pinger
	Now           func() time.Time
}

// Server wires HTTP routes to the persistence layer.
type Server struct {
	store         *store.Store
	logger        *slog.Logger
	secureCookies bool
	sessionTTL    time.Duration
	pinger        Pinger
	now           func() time.Time
	limiter       *loginLimiter
	dummyHash     string
	engine        *gin.Engine
}

// New builds the server and its route table.
func New(st *store.Store, opts Options) *Server {
	server := &Server{
		store:         st,
		logger:        opts.Logger,
		secureCookies: opts.SecureCookies,
		sessionTTL:    opts.SessionTTL,
		pinger:        opts.Pinger,
		now:           opts.Now,
		limiter:       newLoginLimiter(30, time.Minute),
	}
	if server.logger == nil {
		server.logger = slog.Default()
	}
	if server.sessionTTL <= 0 {
		server.sessionTTL = 8 * time.Hour
	}
	if server.now == nil {
		server.now = func() time.Time { return time.Now().UTC().Truncate(time.Millisecond) }
	}
	if server.pinger == nil && st != nil {
		server.pinger = st
	}
	if seed, seedErr := auth.NewToken(); seedErr == nil {
		if hash, hashErr := auth.Hash("timing-equalizer-"+seed, auth.DefaultParams); hashErr == nil {
			server.dummyHash = hash
		}
	}
	server.engine = server.newRouter()
	return server
}

// Handler returns the fully wrapped HTTP handler. The Gin engine is wrapped by
// the net/http middleware chain so request identifiers, panic recovery and
// access logging also cover the router's 404 and 405 fallbacks.
func (s *Server) Handler() http.Handler {
	return s.withRequestID(s.withRecovery(s.withLogging(s.engine)))
}
