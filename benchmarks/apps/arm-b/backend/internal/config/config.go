// Package config loads runtime configuration from the process environment.
package config

import (
	"errors"
	"fmt"
	"os"
	"strings"
	"time"
)

// DefaultAddr is the loopback address the HTTP server binds when no address is configured.
const DefaultAddr = "127.0.0.1:8080"

// DefaultSessionTTL is the session lifetime required by the CMS specification.
const DefaultSessionTTL = 8 * time.Hour

// Config holds every setting the server needs. It contains no database schema
// knowledge so that migration, seed and serve share one loading path.
type Config struct {
	DatabaseURL         string
	Addr                string
	AllowInsecureCookie bool
	SessionTTL          time.Duration
}

// Load reads the configuration from the process environment.
func Load() (Config, error) { return LoadFrom(os.Getenv) }

// LoadFrom reads the configuration from the supplied lookup function, which
// keeps the loader testable without mutating process state.
func LoadFrom(getenv func(string) string) (Config, error) {
	cfg := Config{
		DatabaseURL:         strings.TrimSpace(getenv("DATABASE_URL")),
		Addr:                firstNonEmpty(getenv("ADDR"), getenv("OCF_ADDR"), DefaultAddr),
		AllowInsecureCookie: parseBool(getenv("ALLOW_INSECURE_COOKIE")),
		SessionTTL:          DefaultSessionTTL,
	}
	if cfg.DatabaseURL == "" {
		return Config{}, errors.New("DATABASE_URL is required")
	}
	if raw := strings.TrimSpace(getenv("SESSION_TTL")); raw != "" {
		ttl, err := time.ParseDuration(raw)
		if err != nil {
			return Config{}, fmt.Errorf("invalid SESSION_TTL %q: %w", raw, err)
		}
		if ttl <= 0 {
			return Config{}, fmt.Errorf("invalid SESSION_TTL %q: must be positive", raw)
		}
		cfg.SessionTTL = ttl
	}
	return cfg, nil
}

func firstNonEmpty(values ...string) string {
	for _, value := range values {
		if trimmed := strings.TrimSpace(value); trimmed != "" {
			return trimmed
		}
	}
	return ""
}

func parseBool(raw string) bool {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "1", "true", "yes", "on":
		return true
	default:
		return false
	}
}
