package main

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"example.com/orangecode/starter/internal/features/articles"
	"example.com/orangecode/starter/internal/generated"
)

func TestStandaloneArticles(t *testing.T) {
	req := httptest.NewRequest(http.MethodGet, "/api/articles", nil)
	rec := httptest.NewRecorder()
	routes(articles.Fixture).ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d", rec.Code)
	}
	var body generated.ArticlesResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if len(body.Items) != 1 || body.Items[0].Id == "" || body.Items[0].Title != "Orange starter article" {
		t.Fatalf("response = %+v", body)
	}
}

func TestArticleRoutes(t *testing.T) {
	for _, tc := range []struct {
		name, method, path string
		listErr            error
		status             int
		body               string
	}{
		{"unavailable", http.MethodGet, "/api/articles", errors.New("private database error"), 503, ""},
		{"empty", http.MethodGet, "/api/articles", nil, 200, "{\"items\":[]}\n"},
		{"wrong method", http.MethodPost, "/api/articles", nil, 405, "Method Not Allowed\n"},
		{"wrong path", http.MethodGet, "/api/other", nil, 404, "404 page not found\n"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			list := func(ctx context.Context) ([]articles.Article, error) {
				if _, ok := ctx.Deadline(); !ok {
					t.Fatal("missing query deadline")
				}
				return nil, tc.listErr
			}
			rec := httptest.NewRecorder()
			routes(list).ServeHTTP(rec, httptest.NewRequest(tc.method, tc.path, nil))
			if rec.Code != tc.status || rec.Body.String() != tc.body {
				t.Fatalf("response = %d %q", rec.Code, rec.Body.String())
			}
		})
	}
}

func TestRunConfig(t *testing.T) {
	for _, tc := range []struct {
		args []string
		env  map[string]string
		want string
	}{
		{[]string{"unknown"}, nil, "usage:"},
		{[]string{"serve", "extra"}, nil, "usage:"},
		{[]string{"migrate"}, nil, "DATABASE_URL is required"},
		{[]string{"seed"}, map[string]string{"DATABASE_URL": "postgres://user:private@invalid:bad/db"}, "invalid DATABASE_URL"},
		{nil, map[string]string{"OCF_ADDR": "127.0.0.1:bad"}, "listen tcp"},
	} {
		err := run(t.Context(), tc.args, func(key string) string { return tc.env[key] })
		if err == nil || !strings.Contains(err.Error(), tc.want) || strings.Contains(err.Error(), "private") {
			t.Errorf("run(%v) = %v, want error containing %q", tc.args, err, tc.want)
		}
	}
}

func TestRunCancellation(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	err := run(ctx, []string{"serve"}, func(key string) string {
		if key == "OCF_ADDR" {
			return "127.0.0.1:0"
		}
		return ""
	})
	if err != nil {
		t.Fatal(err)
	}
}

func TestCanceledRequest(t *testing.T) {
	req := httptest.NewRequest(http.MethodGet, "/api/articles", nil)
	ctx, cancel := context.WithCancel(req.Context())
	cancel()
	rec := httptest.NewRecorder()
	routes(func(ctx context.Context) ([]articles.Article, error) {
		return nil, ctx.Err()
	}).ServeHTTP(rec, req.WithContext(ctx))
	if rec.Code != http.StatusServiceUnavailable || rec.Body.Len() != 0 {
		t.Fatalf("status = %d body = %q", rec.Code, rec.Body.String())
	}
}

func TestDatabaseCommandsCancel(t *testing.T) {
	for _, command := range []string{"migrate", "seed"} {
		t.Run(command, func(t *testing.T) {
			ctx, cancel := context.WithCancel(t.Context())
			cancel()
			err := run(ctx, []string{command}, func(key string) string {
				if key == "DATABASE_URL" {
					return "postgres://ocf@127.0.0.1:5432/ocf?sslmode=disable"
				}
				return ""
			})
			if err == nil || !strings.Contains(err.Error(), "database "+command+" failed") {
				t.Fatalf("run(%q) = %v, want a database failure", command, err)
			}
		})
	}
}
