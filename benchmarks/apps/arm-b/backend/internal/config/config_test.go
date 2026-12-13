package config

import (
	"testing"
	"time"
)

func envFrom(values map[string]string) func(string) string {
	return func(key string) string { return values[key] }
}

func TestLoadFromRequiresDatabaseURL(t *testing.T) {
	if _, err := LoadFrom(envFrom(map[string]string{})); err == nil {
		t.Fatal("LoadFrom must require DATABASE_URL")
	}
}

func TestLoadFromDefaults(t *testing.T) {
	cfg, err := LoadFrom(envFrom(map[string]string{"DATABASE_URL": "postgres://localhost/cms"}))
	if err != nil {
		t.Fatalf("LoadFrom: %v", err)
	}
	if cfg.Addr != DefaultAddr {
		t.Errorf("Addr = %q, want %q", cfg.Addr, DefaultAddr)
	}
	if cfg.SessionTTL != DefaultSessionTTL {
		t.Errorf("SessionTTL = %v, want %v", cfg.SessionTTL, DefaultSessionTTL)
	}
	if cfg.AllowInsecureCookie {
		t.Error("AllowInsecureCookie must default to false so cookies carry Secure")
	}
}

func TestLoadFromOverrides(t *testing.T) {
	cfg, err := LoadFrom(envFrom(map[string]string{
		"DATABASE_URL":          "postgres://localhost/cms",
		"ADDR":                  "",
		"OCF_ADDR":              "127.0.0.1:9090",
		"ALLOW_INSECURE_COOKIE": "true",
		"SESSION_TTL":           "45m",
	}))
	if err != nil {
		t.Fatalf("LoadFrom: %v", err)
	}
	if cfg.Addr != "127.0.0.1:9090" {
		t.Errorf("Addr = %q, want the OCF_ADDR fallback", cfg.Addr)
	}
	if !cfg.AllowInsecureCookie {
		t.Error("AllowInsecureCookie must honour ALLOW_INSECURE_COOKIE")
	}
	if cfg.SessionTTL != 45*time.Minute {
		t.Errorf("SessionTTL = %v, want 45m", cfg.SessionTTL)
	}

	if _, err := LoadFrom(envFrom(map[string]string{
		"DATABASE_URL": "postgres://localhost/cms",
		"SESSION_TTL":  "soon",
	})); err == nil {
		t.Fatal("LoadFrom must reject an invalid SESSION_TTL")
	}
	if _, err := LoadFrom(envFrom(map[string]string{
		"DATABASE_URL": "postgres://localhost/cms",
		"SESSION_TTL":  "-1h",
	})); err == nil {
		t.Fatal("LoadFrom must reject a negative SESSION_TTL")
	}
}
