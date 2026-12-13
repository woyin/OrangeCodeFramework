package public

import (
	"context"
	"net/http"
	"time"

	"example.com/orangecode/arm-e/internal/platform"
	"example.com/orangecode/orangeserve"
)

// Health is the documented probe body.
type Health struct {
	Status string `json:"status"`
}

const healthy = "ok"

// RegisterHealth installs the liveness and readiness probes.
func RegisterHealth(registry *orangeserve.Registry, app *platform.App) error {
	if err := orangeserve.Register(registry,
		orangeserve.Route{Method: http.MethodGet, Path: "/api/v1/health/live", Public: true},
		orangeserve.Operation[struct{}, Health]{
			ID:   "public.health.live",
			Bind: func(*http.Request) (struct{}, error) { return struct{}{}, nil },
			Execute: func(context.Context, struct{}) (Health, error) {
				return Health{Status: healthy}, nil
			},
		},
	); err != nil {
		return err
	}
	return orangeserve.Register(registry,
		orangeserve.Route{Method: http.MethodGet, Path: "/api/v1/health/ready", Public: true},
		orangeserve.Operation[struct{}, Health]{
			ID:   "public.health.ready",
			Bind: func(*http.Request) (struct{}, error) { return struct{}{}, nil },
			Execute: func(ctx context.Context, _ struct{}) (Health, error) {
				state := platform.StateOf(ctx)
				probe, cancel := context.WithTimeout(ctx, 2*time.Second)
				defer cancel()
				if err := app.DB.PingContext(probe); err != nil {
					return Health{}, platform.Fail(state, platform.CodeServiceUnavailable, "the database is not reachable")
				}
				return Health{Status: healthy}, nil
			},
		},
	)
}
