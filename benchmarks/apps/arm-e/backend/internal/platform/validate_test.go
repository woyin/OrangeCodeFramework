package platform

import (
	"net/url"
	"strings"
	"testing"
)

func TestValidateTags(t *testing.T) {
	tests := []struct {
		name string
		tags []string
		ok   bool
	}{
		{"valid", []string{"alpha", "beta-2", "c3"}, true},
		{"max length", []string{strings.Repeat("a", 40)}, true},
		{"too long", []string{strings.Repeat("a", 41)}, false},
		{"uppercase", []string{"Upper"}, false},
		{"invalid character", []string{"not a tag!"}, false},
		{"duplicate", []string{"same", "same"}, false},
		{"missing", nil, false},
		{"empty list", []string{}, true},
		{"eleven items", []string{"a1", "a2", "a3", "a4", "a5", "a6", "a7", "a8", "a9", "a10", "a11"}, false},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			err := ValidateTags(test.tags)
			if (err == nil) != test.ok {
				t.Fatalf("ValidateTags(%v) error = %v, want ok=%v", test.tags, err, test.ok)
			}
		})
	}
}

func TestValidSlugAndText(t *testing.T) {
	for _, slug := range []string{"a", "draft-1", "release-2026-01"} {
		if !ValidSlug(slug) {
			t.Fatalf("ValidSlug(%q) = false, want true", slug)
		}
	}
	for _, slug := range []string{"", "Upper", "double--dash", "-lead", "trail-", strings.Repeat("a", 121), "with space"} {
		if ValidSlug(slug) {
			t.Fatalf("ValidSlug(%q) = true, want false", slug)
		}
	}
	if !ValidText("x", 1, 160) || ValidText("", 1, 160) || ValidText(strings.Repeat("t", 161), 1, 160) {
		t.Fatal("ValidText must enforce both bounds")
	}
	if !ValidText(strings.Repeat("é", 160), 1, 160) {
		t.Fatal("ValidText must count runes, not bytes")
	}
}

func TestValidEmailAndUUID(t *testing.T) {
	if !ValidEmail("admin@example.com") || ValidEmail("not-an-address") || ValidEmail("a@b") {
		t.Fatal("ValidEmail must require a local and a dotted domain")
	}
	if !ValidUUID("00000000-0000-4000-8000-000000000001") {
		t.Fatal("ValidUUID must accept a canonical UUID")
	}
	for _, value := range []string{"", "not-a-uuid", "00000000-0000-4000-8000-00000000000"} {
		if ValidUUID(value) {
			t.Fatalf("ValidUUID(%q) = true, want false", value)
		}
	}
}

func TestParseIfMatch(t *testing.T) {
	for header, want := range map[string]int{`"1"`: 1, `"7"`: 7, `"999"`: 999, `  "4"  `: 4} {
		version, present, err := ParseIfMatch(header)
		if !present || err != nil || version != want {
			t.Fatalf("ParseIfMatch(%q) = %d, %v, %v; want %d", header, version, present, err, want)
		}
	}
	for _, header := range []string{"7", `"0"`, `"-1"`, `"abc"`, `"1`, `""`, `W/"2"`} {
		if _, present, err := ParseIfMatch(header); !present || err == nil {
			t.Fatalf("ParseIfMatch(%q) must report a malformed present header", header)
		}
	}
}

func TestPagination(t *testing.T) {
	page, pageSize, err := Pagination(url.Values{})
	if err != nil || page != 1 || pageSize != 20 {
		t.Fatalf("defaults = %d/%d err=%v, want 1/20", page, pageSize, err)
	}
	page, pageSize, err = Pagination(url.Values{"page": {"3"}, "pageSize": {"100"}})
	if err != nil || page != 3 || pageSize != 100 {
		t.Fatalf("explicit = %d/%d err=%v, want 3/100", page, pageSize, err)
	}
	for _, values := range []url.Values{
		{"page": {"0"}}, {"page": {"-1"}}, {"page": {"abc"}}, {"pageSize": {"0"}}, {"pageSize": {"101"}}, {"pageSize": {"x"}},
	} {
		if _, _, err := Pagination(values); err == nil {
			t.Fatalf("Pagination(%v) must fail", values)
		}
	}
}

func TestEscapeHTML(t *testing.T) {
	escaped := EscapeHTML(`<script>alert("xss")</script> & more`)
	for _, forbidden := range []string{"<script", "</script>", "<img", `"xss"`} {
		if strings.Contains(escaped, forbidden) {
			t.Fatalf("EscapeHTML left %q in %q", forbidden, escaped)
		}
	}
	if !strings.Contains(escaped, "&amp;") {
		t.Fatalf("EscapeHTML must escape ampersands: %q", escaped)
	}
}
