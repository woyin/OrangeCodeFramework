package platform

import "testing"

func TestPasswordHashRoundTrip(t *testing.T) {
	hash, err := HashPassword(DefaultArgon, "correct horse battery staple")
	if err != nil {
		t.Fatalf("HashPassword returned %v", err)
	}
	if !VerifyPassword(hash, "correct horse battery staple") {
		t.Fatal("the stored hash must verify the original credential")
	}
	if VerifyPassword(hash, "wrong credential") {
		t.Fatal("a wrong credential must not verify")
	}
	second, err := HashPassword(DefaultArgon, "correct horse battery staple")
	if err != nil {
		t.Fatalf("HashPassword returned %v", err)
	}
	if hash == second {
		t.Fatal("two hashes of one credential must differ because the salt is random")
	}
}

func TestVerifyPasswordRejectsMalformedHashes(t *testing.T) {
	for _, encoded := range []string{"", "plain", "$argon2i$v=19$m=1,t=1,p=1$c2FsdA$aGFzaA", "$argon2id$v=19$m=x,t=1,p=1$c2FsdA$aGFzaA"} {
		if VerifyPassword(encoded, "anything") {
			t.Fatalf("VerifyPassword(%q) must fail", encoded)
		}
	}
}

func TestHashPasswordRejectsEmptyCredential(t *testing.T) {
	if _, err := HashPassword(DefaultArgon, ""); err == nil {
		t.Fatal("an empty credential must not be hashed")
	}
}
