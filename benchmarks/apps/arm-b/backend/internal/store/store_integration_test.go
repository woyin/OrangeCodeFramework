package store_test

import (
	"context"
	"errors"
	"os"
	"testing"

	"github.com/orangecms/arm-b/backend/internal/domain"
	"github.com/orangecms/arm-b/backend/internal/store"
)

// These tests need a real PostgreSQL instance. They are skipped unless
// DATABASE_URL is set, so `go test ./...` stays hermetic.
func openTestStore(t *testing.T) *store.Store {
	t.Helper()
	dsn := os.Getenv("DATABASE_URL")
	if dsn == "" {
		t.Skip("DATABASE_URL is not set; skipping PostgreSQL integration test")
	}
	ctx := context.Background()
	st, err := store.Open(ctx, dsn)
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(st.Close)
	if err := st.Migrate(ctx); err != nil {
		t.Fatalf("migrate: %v", err)
	}
	return st
}

func TestMigrateAndSeedAreIdempotent(t *testing.T) {
	st := openTestStore(t)
	ctx := context.Background()
	if err := st.Seed(ctx); err != nil {
		t.Fatalf("seed: %v", err)
	}
	users, total, err := st.ListUsers(ctx, 1, 100)
	if err != nil {
		t.Fatalf("list users: %v", err)
	}
	if total != len(users) {
		t.Fatalf("total = %d, items = %d", total, len(users))
	}
	if err := st.Seed(ctx); err != nil {
		t.Fatalf("second seed: %v", err)
	}
	_, after, err := st.ListUsers(ctx, 1, 100)
	if err != nil {
		t.Fatalf("list users after reseed: %v", err)
	}
	if after != total {
		t.Fatalf("reseed changed the user count: %d -> %d", total, after)
	}
	for _, email := range []string{
		"admin@example.com", "editor@example.com", "author@example.com",
		"author2@example.com", "disabled@example.com",
	} {
		user, err := st.UserByEmail(ctx, email)
		if err != nil {
			t.Fatalf("seed user %s missing: %v", email, err)
		}
		if email == "disabled@example.com" && user.Active {
			t.Fatalf("seed user %s must start disabled", email)
		}
		if email != "disabled@example.com" && !user.Active {
			t.Fatalf("seed user %s must start active", email)
		}
	}
}

func TestArticleOptimisticLockingAndAuditRetention(t *testing.T) {
	st := openTestStore(t)
	ctx := context.Background()
	if err := st.Seed(ctx); err != nil {
		t.Fatalf("seed: %v", err)
	}

	author, err := st.UserByEmail(ctx, "author@example.com")
	if err != nil {
		t.Fatalf("load author: %v", err)
	}
	editor, err := st.UserByEmail(ctx, "editor@example.com")
	if err != nil {
		t.Fatalf("load editor: %v", err)
	}
	category, err := st.CreateCategory(ctx, domain.Category{
		ID: store.NewID(), Name: "Integration " + store.NewID(), Slug: "integration-" + store.NewID(),
	}, editor.ID, "test-request")
	if err != nil {
		t.Fatalf("create category: %v", err)
	}

	article, err := st.CreateArticle(ctx, store.CreateArticleInput{
		ID:         store.NewID(),
		Title:      "Integration draft",
		Slug:       "integration-" + store.NewID(),
		Body:       "Body text",
		CategoryID: category.ID,
		Tags:       []string{"alpha"},
		AuthorID:   author.ID,
		ActorID:    author.ID,
		RequestID:  "test-request",
	})
	if err != nil {
		t.Fatalf("create article: %v", err)
	}
	if article.Version != 1 || article.Status != domain.StatusDraft || article.PublishedAt != nil {
		t.Fatalf("unexpected new article: %+v", article)
	}

	updated, err := st.UpdateArticle(ctx, store.UpdateArticleInput{
		ID:              article.ID,
		ExpectedVersion: article.Version,
		Title:           "Integration draft v2",
		Slug:            article.Slug,
		Body:            "Body text v2",
		CategoryID:      category.ID,
		Tags:            []string{"alpha", "beta"},
		ActorID:         author.ID,
		RequestID:       "test-request",
	})
	if err != nil {
		t.Fatalf("update article: %v", err)
	}
	if updated.Version != 2 {
		t.Fatalf("version = %d, want 2", updated.Version)
	}

	_, err = st.UpdateArticle(ctx, store.UpdateArticleInput{
		ID:              article.ID,
		ExpectedVersion: article.Version,
		Title:           "Stale writer",
		Slug:            article.Slug,
		Body:            "stale",
		CategoryID:      category.ID,
		Tags:            []string{"alpha"},
		ActorID:         author.ID,
		RequestID:       "test-request",
	})
	if !errors.Is(err, store.ErrVersionConflict) {
		t.Fatalf("stale update error = %v, want ErrVersionConflict", err)
	}

	revisions, revisionTotal, err := st.ListRevisions(ctx, article.ID, 1, 100)
	if err != nil {
		t.Fatalf("list revisions: %v", err)
	}
	if revisionTotal != 2 || len(revisions) != 2 {
		t.Fatalf("revisions = %d/%d, want 2", revisionTotal, len(revisions))
	}

	if err := st.DeleteArticle(ctx, store.DeleteArticleInput{
		ID:              article.ID,
		ExpectedVersion: updated.Version,
		ActorID:         author.ID,
		RequestID:       "test-request",
	}); err != nil {
		t.Fatalf("delete article: %v", err)
	}
	if _, err := st.ArticleByID(ctx, article.ID); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("article still readable after delete: %v", err)
	}

	events, _, err := st.ListAudit(ctx, 1, 100)
	if err != nil {
		t.Fatalf("list audit: %v", err)
	}
	seen := map[string]bool{}
	for _, event := range events {
		if event.TargetID != article.ID {
			continue
		}
		seen[event.Action] = true
		if event.RequestID == "" || event.ActorID == "" || event.Timestamp.IsZero() {
			t.Fatalf("incomplete audit event: %+v", event)
		}
	}
	for _, action := range []string{domain.AuditArticleCreate, domain.AuditArticleUpdate, domain.AuditArticleDelete} {
		if !seen[action] {
			t.Errorf("audit log is missing %q for the deleted article", action)
		}
	}

	if err := st.DeleteCategory(ctx, category.ID, editor.ID, "test-request"); err != nil {
		t.Fatalf("delete category: %v", err)
	}
}

func TestDeleteCategoryInUseIsRejected(t *testing.T) {
	st := openTestStore(t)
	ctx := context.Background()
	if err := st.Seed(ctx); err != nil {
		t.Fatalf("seed: %v", err)
	}
	author, err := st.UserByEmail(ctx, "author@example.com")
	if err != nil {
		t.Fatalf("load author: %v", err)
	}
	category, err := st.CreateCategory(ctx, domain.Category{
		ID: store.NewID(), Name: "In use " + store.NewID(), Slug: "in-use-" + store.NewID(),
	}, author.ID, "test-request")
	if err != nil {
		t.Fatalf("create category: %v", err)
	}
	if _, err := st.CreateArticle(ctx, store.CreateArticleInput{
		ID: store.NewID(), Title: "Keeps the category", Slug: "keeps-" + store.NewID(),
		Body: "Body", CategoryID: category.ID, Tags: []string{"alpha"},
		AuthorID: author.ID, ActorID: author.ID, RequestID: "test-request",
	}); err != nil {
		t.Fatalf("create article: %v", err)
	}
	if err := st.DeleteCategory(ctx, category.ID, author.ID, "test-request"); !errors.Is(err, store.ErrCategoryInUse) {
		t.Fatalf("delete in-use category error = %v, want ErrCategoryInUse", err)
	}
}
