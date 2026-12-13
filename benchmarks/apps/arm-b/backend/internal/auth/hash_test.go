package auth

import (
	"strings"
	"testing"
)

func testParams() Params {
	return Params{Memory: 8 * 1024, Time: 1, Threads: 1, KeyLen: 32, SaltLen: 16}
}

func TestHashAndVerify(t *testing.T) {
	encoded, err := Hash("correct horse battery staple", testParams())
	if err != nil {
		t.Fatalf("Hash: %v", err)
	}
	if !strings.HasPrefix(encoded, "$argon2id$v=19$") {
		t.Fatalf("unexpected encoding %q", encoded)
	}
	ok, err := Verify(encoded, "correct horse battery staple")
	if err != nil || !ok {
		t.Fatalf("Verify(matching) = (%v, %v), want (true, nil)", ok, err)
	}
	ok, err = Verify(encoded, "wrong secret")
	if err != nil {
		t.Fatalf("Verify(wrong): %v", err)
	}
	if ok {
		t.Fatal("Verify(wrong) = true, want false")
	}
}

func TestHashUsesUniqueSalt(t *testing.T) {
	first, err := Hash("same secret value", testParams())
	if err != nil {
		t.Fatalf("Hash: %v", err)
	}
	second, err := Hash("same secret value", testParams())
	if err != nil {
		t.Fatalf("Hash: %v", err)
	}
	if first == second {
		t.Fatal("two hashes of the same secret must differ (random salt)")
	}
}

func TestVerifyRejectsMalformedHash(t *testing.T) {
	cases := []string{
		"",
		"plain-text",
		"$argon2id$v=19$m=8192,t=1,p=1$onlyfour",
		"$bcrypt$v=19$m=8192,t=1,p=1$c2FsdA$aGFzaA",
		"$argon2id$v=19$m=8192,t=1,p=1$!!!$aGFzaA",
	}
	for _, encoded := range cases {
		if _, err := Verify(encoded, "any secret"); err == nil {
			t.Errorf("Verify(%q) returned no error", encoded)
		}
	}
}

func TestVerifyRejectsIncompatibleVersion(t *testing.T) {
	encoded, err := Hash("a secret value", testParams())
	if err != nil {
		t.Fatalf("Hash: %v", err)
	}
	broken := strings.Replace(encoded, "$v=19$", "$v=16$", 1)
	if _, err := Verify(broken, "a secret value"); err == nil {
		t.Fatal("Verify must reject an unknown Argon2 version")
	}
}
