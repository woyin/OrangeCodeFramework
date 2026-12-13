package api

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/orangecms/arm-b/backend/internal/domain"
)

func TestParsePaging(t *testing.T) {
	tests := []struct {
		name         string
		query        string
		wantPage     int
		wantPageSize int
		wantErr      bool
	}{
		{"defaults", "", 1, 20, false},
		{"explicit", "page=3&pageSize=100", 3, 100, false},
		{"page zero", "page=0", 0, 0, true},
		{"page negative", "page=-1", 0, 0, true},
		{"page text", "page=abc", 0, 0, true},
		{"pageSize zero", "pageSize=0", 0, 0, true},
		{"pageSize too large", "pageSize=101", 0, 0, true},
		{"pageSize text", "pageSize=ten", 0, 0, true},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			values, err := url.ParseQuery(test.query)
			if err != nil {
				t.Fatalf("ParseQuery: %v", err)
			}
			page, pageSize, err := parsePaging(values)
			if test.wantErr {
				if err == nil {
					t.Fatalf("parsePaging(%q) returned no error", test.query)
				}
				return
			}
			if err != nil {
				t.Fatalf("parsePaging(%q): %v", test.query, err)
			}
			if page != test.wantPage || pageSize != test.wantPageSize {
				t.Fatalf("got (%d, %d), want (%d, %d)", page, pageSize, test.wantPage, test.wantPageSize)
			}
		})
	}
}

func TestParseIfMatch(t *testing.T) {
	tests := []struct {
		header  string
		version int
		present bool
		wantErr bool
	}{
		{"", 0, false, false},
		{"\"1\"", 1, true, false},
		{"\"42\"", 42, true, false},
		{"1", 0, true, true},
		{"\"0\"", 0, true, true},
		{"\"01\"", 1, true, false},
		{"\"1a\"", 0, true, true},
		{"\"1\", \"2\"", 0, true, true},
		{"\"\"", 0, true, true},
		{"\"-1\"", 0, true, true},
	}
	for _, test := range tests {
		request := httptest.NewRequest(http.MethodPut, "/api/v1/articles/x", nil)
		if test.header != "" {
			request.Header.Set("If-Match", test.header)
		}
		version, present, err := parseIfMatch(request)
		if present != test.present {
			t.Errorf("If-Match %q: present = %v, want %v", test.header, present, test.present)
		}
		if test.wantErr {
			if err == nil {
				t.Errorf("If-Match %q: expected an error", test.header)
			}
			continue
		}
		if err != nil {
			t.Errorf("If-Match %q: %v", test.header, err)
			continue
		}
		if version != test.version {
			t.Errorf("If-Match %q: version = %d, want %d", test.header, version, test.version)
		}
	}
}

func TestDecodeBodyRejections(t *testing.T) {
	type payload struct {
		Title string `json:"title"`
	}
	tests := []struct {
		name    string
		body    string
		wantErr bool
	}{
		{"valid", `{"title":"ok"}`, false},
		{"unknown field", `{"title":"ok","status":"published"}`, true},
		{"trailing object", `{"title":"ok"}{"title":"again"}`, true},
		{"malformed", `{"title":`, true},
		{"wrong type", `{"title":5}`, true},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			var target payload
			err := decodeBody([]byte(test.body), &target)
			if test.wantErr != (err != nil) {
				t.Fatalf("decodeBody(%q) error = %v, wantErr %v", test.body, err, test.wantErr)
			}
		})
	}
}

func TestReadBodyEnforcesMediaTypeAndLimit(t *testing.T) {
	tests := []struct {
		name        string
		contentType string
		body        string
		wantStatus  int
		wantOK      bool
	}{
		{"json", "application/json", `{"title":"ok"}`, 0, true},
		{"json charset", "application/json; charset=utf-8", `{"title":"ok"}`, 0, true},
		{"text plain", "text/plain", `{"title":"ok"}`, http.StatusUnsupportedMediaType, false},
		{"missing", "", `{"title":"ok"}`, http.StatusUnsupportedMediaType, false},
		{"too large", "application/json", strings.Repeat("a", maxBodyBytes+1), http.StatusRequestEntityTooLarge, false},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			request := httptest.NewRequest(http.MethodPost, "/api/v1/articles", strings.NewReader(test.body))
			if test.contentType != "" {
				request.Header.Set("Content-Type", test.contentType)
			}
			recorder := httptest.NewRecorder()
			body, ok := readBody(recorder, request)
			if ok != test.wantOK {
				t.Fatalf("readBody ok = %v, want %v (status %d)", ok, test.wantOK, recorder.Code)
			}
			if test.wantOK {
				if string(body) != test.body {
					t.Fatalf("body = %q, want %q", body, test.body)
				}
				return
			}
			if recorder.Code != test.wantStatus {
				t.Fatalf("status = %d, want %d", recorder.Code, test.wantStatus)
			}
			if got := recorder.Header().Get("Content-Type"); got != "application/problem+json" {
				t.Fatalf("content type = %q, want application/problem+json", got)
			}
		})
	}
}

func TestValidateTags(t *testing.T) {
	tests := []struct {
		name    string
		tags    []string
		wantErr bool
	}{
		{"valid", []string{"alpha", "beta-2", "x", "0-nine"}, false},
		{"empty list", []string{}, false},
		{"uppercase", []string{"Upper-Case"}, true},
		{"spaces", []string{"not a tag"}, true},
		{"punctuation", []string{"bad!"}, true},
		{"leading dash", []string{"-leading"}, true},
		{"duplicate", []string{"same", "same"}, true},
		{"too long", []string{strings.Repeat("a", 41)}, true},
		{"too many", []string{"a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k"}, true},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			err := validateTags(test.tags)
			if test.wantErr != (err != nil) {
				t.Fatalf("validateTags(%v) error = %v, wantErr %v", test.tags, err, test.wantErr)
			}
		})
	}
}

func TestParseArticleInput(t *testing.T) {
	valid := `{"title":"A title","slug":"a-slug","body":"Body","categoryId":"22222222-2222-4222-8222-000000000001","tags":["alpha"]}`
	tests := []struct {
		name    string
		body    string
		wantErr bool
	}{
		{"valid", valid, false},
		{"missing tags", `{"title":"A title","slug":"a-slug","body":"Body","categoryId":"22222222-2222-4222-8222-000000000001"}`, true},
		{"missing title", `{"slug":"a-slug","body":"Body","categoryId":"22222222-2222-4222-8222-000000000001","tags":[]}`, true},
		{"long title", `{"title":"` + strings.Repeat("t", 161) + `","slug":"a-slug","body":"Body","categoryId":"22222222-2222-4222-8222-000000000001","tags":[]}`, true},
		{"empty body", `{"title":"A title","slug":"a-slug","body":"","categoryId":"22222222-2222-4222-8222-000000000001","tags":[]}`, true},
		{"bad slug", `{"title":"A title","slug":"Bad Slub","body":"Body","categoryId":"22222222-2222-4222-8222-000000000001","tags":[]}`, true},
		{"bad category", `{"title":"A title","slug":"a-slug","body":"Body","categoryId":"not-a-uuid","tags":[]}`, true},
		{"unknown field", `{"title":"A title","slug":"a-slug","body":"Body","categoryId":"22222222-2222-4222-8222-000000000001","tags":[],"status":"published"}`, true},
		{"uppercase tag", `{"title":"A title","slug":"a-slug","body":"Body","categoryId":"22222222-2222-4222-8222-000000000001","tags":["Alpha"]}`, true},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			values, err := parseArticleInput([]byte(test.body))
			if test.wantErr != (err != nil) {
				t.Fatalf("parseArticleInput error = %v, wantErr %v", err, test.wantErr)
			}
			if !test.wantErr {
				if values.Slug != "a-slug" || values.Title != "A title" {
					t.Fatalf("unexpected values %+v", values)
				}
			}
		})
	}
}

func TestParsePathIDAndRevisionVersion(t *testing.T) {
	request := httptest.NewRequest(http.MethodGet, "/api/v1/articles/x", nil)
	request.SetPathValue("id", "11111111-1111-4111-8111-000000000001")
	if id, err := parsePathID(request, "id"); err != nil || id != "11111111-1111-4111-8111-000000000001" {
		t.Fatalf("parsePathID = (%q, %v)", id, err)
	}
	request.SetPathValue("id", "not-a-uuid")
	if _, err := parsePathID(request, "id"); err == nil {
		t.Fatal("parsePathID must reject a malformed identifier")
	}
	for _, raw := range []string{"", "0", "-1", "abc", "1.5"} {
		if _, err := parseRevisionVersion(raw); err == nil {
			t.Errorf("parseRevisionVersion(%q) returned no error", raw)
		}
	}
	if version, err := parseRevisionVersion("7"); err != nil || version != 7 {
		t.Fatalf("parseRevisionVersion(\"7\") = (%d, %v)", version, err)
	}
}

func TestValidateFilters(t *testing.T) {
	if query, err := validateQueryText("  needle  "); err != nil || query != "needle" {
		t.Fatalf("validateQueryText = (%q, %v)", query, err)
	}
	if _, err := validateQueryText(strings.Repeat("a", 201)); err == nil {
		t.Fatal("validateQueryText must reject more than 200 characters")
	}
	if value, err := validateCategoryFilter(""); err != nil || value != "" {
		t.Fatalf("empty category filter = (%q, %v)", value, err)
	}
	if _, err := validateCategoryFilter("nope"); err == nil {
		t.Fatal("validateCategoryFilter must reject a non-UUID")
	}
	if value, err := validateTagFilter("alpha-1"); err != nil || value != "alpha-1" {
		t.Fatalf("validateTagFilter = (%q, %v)", value, err)
	}
	if _, err := validateTagFilter("Alpha"); err == nil {
		t.Fatal("validateTagFilter must reject uppercase tags")
	}
}

func TestIsJSONContentType(t *testing.T) {
	for _, raw := range []string{"application/json", "application/json; charset=utf-8", "application/problem+json"} {
		if !isJSONContentType(raw) {
			t.Errorf("isJSONContentType(%q) = false, want true", raw)
		}
	}
	for _, raw := range []string{"", "text/plain", "application/jsonx", "application/"} {
		if isJSONContentType(raw) {
			t.Errorf("isJSONContentType(%q) = true, want false", raw)
		}
	}
}

func TestETagForQuotesVersion(t *testing.T) {
	if got := etagFor(1); got != "\"1\"" {
		t.Fatalf("etagFor(1) = %q", got)
	}
	if got := etagFor(12); got != "\"12\"" {
		t.Fatalf("etagFor(12) = %q", got)
	}
}

func domainArticleWithMarkup() domain.Article {
	published := time.Date(2024, time.May, 1, 9, 0, 0, 0, time.UTC)
	return domain.Article{
		ID:          "33333333-3333-4333-8333-000000000001",
		Title:       "Markup title",
		Slug:        "markup-title",
		Body:        `Safe prefix <script>alert("xss")</script> <img src=x onerror=alert(1)> safe suffix`,
		CategoryID:  "22222222-2222-4222-8222-000000000001",
		Tags:        []string{"alpha"},
		AuthorID:    "11111111-1111-4111-8111-000000000005",
		Status:      domain.StatusPublished,
		Version:     1,
		CreatedAt:   published,
		UpdatedAt:   published,
		PublishedAt: &published,
	}
}

func TestPublicProjectionEscapesHTML(t *testing.T) {
	article := toPublicArticleJSON(domainArticleWithMarkup())
	if strings.Contains(article.Body, "<script") || strings.Contains(article.Body, "<img") {
		t.Fatalf("public article still carries markup: %s", article.Body)
	}
	if !strings.Contains(article.Body, "&lt;script&gt;") {
		t.Fatalf("public article lost its escaped body: %s", article.Body)
	}
	if article.PublishedAt == "" {
		t.Fatal("published articles must expose publishedAt")
	}
	encoded, err := json.Marshal(article)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	var keys map[string]any
	if err := json.Unmarshal(encoded, &keys); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	want := []string{"title", "slug", "body", "categoryId", "tags", "id", "publishedAt"}
	if len(keys) != len(want) {
		t.Fatalf("public article keys = %v, want %v", keys, want)
	}
	for _, key := range want {
		if _, present := keys[key]; !present {
			t.Errorf("public article is missing %q", key)
		}
	}
}
