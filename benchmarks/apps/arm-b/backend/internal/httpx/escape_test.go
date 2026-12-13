package httpx

import (
	"strings"
	"testing"
)

func TestEscapeHTMLNeutralisesMarkup(t *testing.T) {
	input := `<script>alert("xss")</script> <img src=x onerror=alert(1)>`
	escaped := EscapeHTML(input)
	for _, forbidden := range []string{"<script", "<img"} {
		if strings.Contains(escaped, forbidden) {
			t.Errorf("escaped output still contains %q: %s", forbidden, escaped)
		}
	}
	if !strings.Contains(escaped, "&lt;script&gt;") {
		t.Errorf("escaped output lost the text content: %s", escaped)
	}
	if EscapeHTML("plain text") != "plain text" {
		t.Error("plain text must survive escaping unchanged")
	}
}
