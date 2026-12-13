package auth

import (
	"net/http/httptest"
	"testing"
)

// TestLoginOriginCheck covers the same-origin rule used by the login endpoint.
func TestLoginOriginCheck(t *testing.T) {
	tests := []struct {
		name      string
		host      string
		origin    string
		forwarded string
		ok        bool
	}{
		{"no origin", "127.0.0.1:8080", "", "", true},
		{"direct origin", "127.0.0.1:8080", "http://127.0.0.1:8080", "", true},
		{"proxied origin", "10.0.0.5:8080", "https://cms.example.com", "cms.example.com", true},
		{"forwarded list", "10.0.0.5:8080", "https://cms.example.com", "cms.example.com, proxy.internal", true},
		{"foreign origin", "127.0.0.1:8080", "https://attacker.example", "", false},
		{"foreign origin with unrelated forward", "127.0.0.1:8080", "https://attacker.example", "other.example", false},
		{"opaque origin", "127.0.0.1:8080", "null", "", false},
		{"malformed origin", "127.0.0.1:8080", "::not a url::", "", false},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			request := httptest.NewRequest("POST", "http://"+test.host+"/api/v1/auth/login", nil)
			request.Host = test.host
			if test.origin != "" {
				request.Header.Set("Origin", test.origin)
			}
			if test.forwarded != "" {
				request.Header.Set("X-Forwarded-Host", test.forwarded)
			}
			if got := sameOrigin(request); got != test.ok {
				t.Fatalf("sameOrigin(host=%q origin=%q forwarded=%q) = %v, want %v", test.host, test.origin, test.forwarded, got, test.ok)
			}
		})
	}
}
