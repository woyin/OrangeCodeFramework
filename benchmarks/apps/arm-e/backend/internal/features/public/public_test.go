package public

import (
	"database/sql"
	"strings"
	"testing"
	"time"
)

func fixedRow(values []any) func(...any) error {
	return func(dest ...any) error {
		for index, target := range dest {
			switch pointer := target.(type) {
			case *string:
				*pointer = values[index].(string)
			case *[]byte:
				*pointer = []byte(values[index].(string))
			case *sql.NullTime:
				*pointer = values[index].(sql.NullTime)
			}
		}
		return nil
	}
}

// TestPublicArticleEscaping proves that stored raw HTML can never reach the
// public endpoint as markup.
func TestPublicArticleEscaping(t *testing.T) {
	published := sql.NullTime{Time: time.Date(2026, 3, 4, 5, 6, 7, 0, time.UTC), Valid: true}
	item, err := scanArticle(fixedRow([]any{
		"00000000-0000-4000-8000-000000000900", `XSS <script>alert("xss")</script>`, "pub-xss",
		`Safe prefix <img src=x onerror=alert(1)> safe suffix`, "00000000-0000-4000-8000-000000000100",
		`["alpha"]`, published,
	}))
	if err != nil {
		t.Fatalf("scanArticle returned %v", err)
	}
	rendered := item.Title + item.Body
	if strings.Contains(rendered, "<script") || strings.Contains(rendered, "<img") {
		t.Fatalf("public content still holds markup: %q", rendered)
	}
	if !strings.Contains(rendered, "Safe prefix") || item.PublishedAt == "" {
		t.Fatalf("public content lost its text or timestamp: %v", item)
	}
	if len(item.Tags) != 1 || item.Tags[0] != "alpha" {
		t.Fatalf("tags = %v", item.Tags)
	}
}
