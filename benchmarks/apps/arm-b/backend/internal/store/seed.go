package store

import (
	"context"
	"fmt"
	"os"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/orangecms/arm-b/backend/internal/auth"
	"github.com/orangecms/arm-b/backend/internal/domain"
)

// SeedPasswordEnv overrides the seeded password (local development only).
const SeedPasswordEnv = "SEED_PASSWORD"

// defaultSeedPassword matches the frozen benchmark seed credentials.
const defaultSeedPassword = "Benchmark-Passw0rd-1"

// seedClock is the deterministic timestamp base for seeded rows.
var seedClock = time.Date(2024, time.January, 2, 9, 0, 0, 0, time.UTC)

type seedUser struct {
	ID          string
	Email       string
	DisplayName string
	Role        domain.Role
	Active      bool
}

var seedUsers = []seedUser{
	{"11111111-1111-4111-8111-000000000001", "admin@example.com", "Ada Admin", domain.RoleAdmin, true},
	{"11111111-1111-4111-8111-000000000002", "admin2@example.com", "Bruno Admin", domain.RoleAdmin, true},
	{"11111111-1111-4111-8111-000000000003", "editor@example.com", "Cleo Editor", domain.RoleEditor, true},
	{"11111111-1111-4111-8111-000000000004", "editor2@example.com", "Dana Editor", domain.RoleEditor, true},
	{"11111111-1111-4111-8111-000000000005", "author@example.com", "Eli Author", domain.RoleAuthor, true},
	{"11111111-1111-4111-8111-000000000006", "author2@example.com", "Fern Author", domain.RoleAuthor, true},
	{"11111111-1111-4111-8111-000000000007", "author3@example.com", "Gus Author", domain.RoleAuthor, true},
	{"11111111-1111-4111-8111-000000000008", "author4@example.com", "Hana Author", domain.RoleAuthor, true},
	{"11111111-1111-4111-8111-000000000009", "disabled@example.com", "Ida Disabled", domain.RoleAuthor, false},
}

type seedCategory struct {
	ID   string
	Name string
	Slug string
}

var seedCategories = []seedCategory{
	{"22222222-2222-4222-8222-000000000001", "Engineering", "engineering"},
	{"22222222-2222-4222-8222-000000000002", "Product", "product"},
	{"22222222-2222-4222-8222-000000000003", "Design", "design"},
	{"22222222-2222-4222-8222-000000000004", "Operations", "operations"},
}

type seedArticle struct {
	ID          string
	Title       string
	Slug        string
	Body        string
	CategoryID  string
	Tags        []string
	AuthorID    string
	Status      string
	PublishedAt *time.Time
}

func seedPublished(base time.Time) *time.Time {
	value := base
	return &value
}

var seedArticles = []seedArticle{
	{
		ID:          "33333333-3333-4333-8333-000000000001",
		Title:       "Welcome to the OrangeCMS editorial handbook",
		Slug:        "welcome-to-the-orangecms-handbook",
		Body:        "This seeded article describes the editorial workflow: draft, review, publish, archive.",
		CategoryID:  "22222222-2222-4222-8222-000000000001",
		Tags:        []string{"getting-started", "handbook"},
		AuthorID:    "11111111-1111-4111-8111-000000000005",
		Status:      domain.StatusPublished,
		PublishedAt: seedPublished(seedClock.Add(2 * time.Hour)),
	},
	{
		ID:          "33333333-3333-4333-8333-000000000002",
		Title:       "Release notes for the spring content audit",
		Slug:        "release-notes-spring-content-audit",
		Body:        "We reviewed every published article and archived the obsolete ones.",
		CategoryID:  "22222222-2222-4222-8222-000000000002",
		Tags:        []string{"release-notes"},
		AuthorID:    "11111111-1111-4111-8111-000000000006",
		Status:      domain.StatusPublished,
		PublishedAt: seedPublished(seedClock.Add(3 * time.Hour)),
	},
	{
		ID:         "33333333-3333-4333-8333-000000000003",
		Title:      "Draft: design tokens migration plan",
		Slug:       "draft-design-tokens-migration-plan",
		Body:       "Work in progress. Not visible to public readers until published.",
		CategoryID: "22222222-2222-4222-8222-000000000003",
		Tags:       []string{"design", "draft"},
		AuthorID:   "11111111-1111-4111-8111-000000000005",
		Status:     domain.StatusDraft,
	},
}

// Seed inserts the deterministic benchmark dataset. It is idempotent: existing
// deterministic identifiers are left untouched.
func (s *Store) Seed(ctx context.Context) error {
	password := os.Getenv(SeedPasswordEnv)
	if password == "" {
		password = defaultSeedPassword
	}
	hashed, err := auth.Hash(password, auth.DefaultParams)
	if err != nil {
		return err
	}
	return s.inTx(ctx, func(tx pgx.Tx) error {
		for index, user := range seedUsers {
			createdAt := seedClock.Add(time.Duration(index) * time.Minute)
			if _, err := tx.Exec(ctx, `INSERT INTO users (id, email, display_name, role, password_hash, active, created_at)
				VALUES ($1::uuid, $2, $3, $4, $5, $6, $7) ON CONFLICT (id) DO NOTHING`,
				user.ID, user.Email, user.DisplayName, string(user.Role), hashed, user.Active, createdAt); err != nil {
				return fmt.Errorf("store: seed user %s: %w", user.Email, err)
			}
		}
		for index, category := range seedCategories {
			if _, err := tx.Exec(ctx,
				`INSERT INTO categories (id, name, slug) VALUES ($1::uuid, $2, $3) ON CONFLICT (id) DO NOTHING`,
				category.ID, category.Name, category.Slug); err != nil {
				return fmt.Errorf("store: seed category %s: %w", category.Slug, err)
			}
			_ = index
		}
		for index, article := range seedArticles {
			createdAt := seedClock.Add(time.Duration(index) * time.Minute)
			if _, err := tx.Exec(ctx, `INSERT INTO articles
				(id, title, slug, body, category_id, tags, author_id, status, version, created_at, updated_at, published_at)
				VALUES ($1::uuid, $2, $3, $4, $5::uuid, $6, $7::uuid, $8, 1, $9, $9, $10) ON CONFLICT (id) DO NOTHING`,
				article.ID, article.Title, article.Slug, article.Body, article.CategoryID, article.Tags,
				article.AuthorID, article.Status, createdAt, article.PublishedAt); err != nil {
				return fmt.Errorf("store: seed article %s: %w", article.Slug, err)
			}
			if _, err := tx.Exec(ctx, `INSERT INTO article_revisions
				(id, article_id, version, title, slug, body, category_id, tags, status, created_at)
				VALUES (gen_random_uuid(), $1::uuid, 1, $2, $3, $4, $5::uuid, $6, $7, $8)
				ON CONFLICT (article_id, version) DO NOTHING`,
				article.ID, article.Title, article.Slug, article.Body, article.CategoryID, article.Tags,
				article.Status, createdAt); err != nil {
				return fmt.Errorf("store: seed revision %s: %w", article.Slug, err)
			}
		}
		return nil
	})
}
