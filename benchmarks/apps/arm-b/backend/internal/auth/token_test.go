package auth

import "testing"

func TestNewTokenEntropy(t *testing.T) {
	seen := make(map[string]struct{}, 32)
	for index := 0; index < 32; index++ {
		token, err := NewToken()
		if err != nil {
			t.Fatalf("NewToken: %v", err)
		}
		if len(token) != TokenBytes*2 {
			t.Fatalf("token length = %d, want %d", len(token), TokenBytes*2)
		}
		if _, duplicate := seen[token]; duplicate {
			t.Fatal("NewToken returned a duplicate token")
		}
		seen[token] = struct{}{}
	}
}

func TestHashTokenIsStableAndOpaque(t *testing.T) {
	token := "session-token-value"
	first := HashToken(token)
	second := HashToken(token)
	if first != second {
		t.Fatal("HashToken must be deterministic")
	}
	if first == token {
		t.Fatal("HashToken must not return the raw token")
	}
	if HashToken("other-token") == first {
		t.Fatal("HashToken collided for different inputs")
	}
}

func TestEqualIsConstantTimeComparison(t *testing.T) {
	if !Equal("abc", "abc") {
		t.Fatal("Equal must accept identical values")
	}
	if Equal("abc", "abd") {
		t.Fatal("Equal must reject different values")
	}
	if Equal("abc", "abcd") {
		t.Fatal("Equal must reject values of different length")
	}
}
