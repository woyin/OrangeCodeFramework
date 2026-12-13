// Package platform holds the process configuration, PostgreSQL access, session
// handling and the HTTP error contract shared by every OrangeCMS feature.
package platform

import (
	"errors"
	"os"
	"strings"
	"time"
)

// Argon is the Argon2id parameter set used for every stored password.
// The values follow the OWASP password-storage recommendation.
type Argon struct {
	Memory      uint32
	Iterations  uint32
	Parallelism uint8
	SaltLength  uint32
	KeyLength   uint32
}

// DefaultArgon is the single approved password-hashing configuration.
var DefaultArgon = Argon{Memory: 19 * 1024, Iterations: 2, Parallelism: 1, SaltLength: 16, KeyLength: 32}

// Config carries the runtime settings read from the environment.
type Config struct {
	DatabaseURL         string
	Addr                string
	AllowInsecureCookie bool
	SessionTTL          time.Duration
	Argon               Argon
}

// LoadConfig reads DATABASE_URL, ADDR or OCF_ADDR and ALLOW_INSECURE_COOKIE.
func LoadConfig() (Config, error) {
	databaseURL := strings.TrimSpace(os.Getenv("DATABASE_URL"))
	if databaseURL == "" {
		return Config{}, errors.New("DATABASE_URL is required")
	}
	addr := strings.TrimSpace(os.Getenv("ADDR"))
	if addr == "" {
		addr = strings.TrimSpace(os.Getenv("OCF_ADDR"))
	}
	if addr == "" {
		addr = "127.0.0.1:8080"
	}
	return Config{
		DatabaseURL:         databaseURL,
		Addr:                addr,
		AllowInsecureCookie: truthy(os.Getenv("ALLOW_INSECURE_COOKIE")),
		SessionTTL:          8 * time.Hour,
		Argon:               DefaultArgon,
	}, nil
}

func truthy(value string) bool {
	switch strings.ToLower(strings.TrimSpace(value)) {
	case "1", "true", "yes", "on":
		return true
	}
	return false
}
