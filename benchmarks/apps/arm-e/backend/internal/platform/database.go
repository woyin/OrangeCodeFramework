package platform

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"os"
	"time"

	"github.com/jackc/pgx/v5/pgconn"
	_ "github.com/jackc/pgx/v5/stdlib"

	"example.com/orangecode/orangeserve"
)

// App holds the process dependencies shared by every feature.
type App struct {
	Config Config
	DB     *sql.DB
	clock  func() time.Time
	logins loginLimiter
}

// NewApp builds the process dependencies without opening the database.
func NewApp(config Config) *App {
	return &App{Config: config, clock: time.Now}
}

// New opens the PostgreSQL pool and verifies it with a readiness probe.
func New(ctx context.Context, config Config) (*App, error) {
	app := NewApp(config)
	db, err := sql.Open("pgx", config.DatabaseURL)
	if err != nil {
		return nil, fmt.Errorf("open database: %w", err)
	}
	db.SetMaxOpenConns(16)
	db.SetMaxIdleConns(8)
	db.SetConnMaxLifetime(30 * time.Minute)
	probe, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	if err := db.PingContext(probe); err != nil {
		return nil, fmt.Errorf("ping database: %w", err)
	}
	app.DB = db
	return app, nil
}

// Now returns the current time truncated to milliseconds. Truncation keeps the
// stored ordering identical to the RFC 3339 value a client can observe.
func (a *App) Now() time.Time {
	return a.clock().UTC().Truncate(time.Millisecond)
}

// LoginBlocked reports whether the client address exceeded the failure limit.
func (a *App) LoginBlocked(address string) bool {
	return a.logins.blocked(a.Now(), address)
}

// RecordLoginFailure counts one failed login for the client address.
func (a *App) RecordLoginFailure(address string) {
	a.logins.record(a.Now(), address)
}

// Close releases the database pool.
func (a *App) Close() error { return a.DB.Close() }

// schema is the complete CMS schema. It is idempotent so migrate can rerun.
var schema = []string{
	`CREATE TABLE IF NOT EXISTS users (
		id uuid PRIMARY KEY,
		email text NOT NULL COLLATE "C" UNIQUE,
		display_name text NOT NULL,
		role text NOT NULL CHECK (role IN ('admin', 'editor', 'author')),
		password_hash text NOT NULL,
		active boolean NOT NULL,
		created_at timestamptz NOT NULL
	)`,
	`CREATE TABLE IF NOT EXISTS categories (
		id uuid PRIMARY KEY,
		name text NOT NULL COLLATE "C",
		slug text NOT NULL COLLATE "C" UNIQUE
	)`,
	`CREATE TABLE IF NOT EXISTS articles (
		id uuid PRIMARY KEY,
		title text NOT NULL,
		slug text NOT NULL COLLATE "C" UNIQUE,
		body text NOT NULL,
		category_id uuid NOT NULL REFERENCES categories (id),
		tags jsonb NOT NULL,
		author_id uuid NOT NULL REFERENCES users (id),
		status text NOT NULL CHECK (status IN ('draft', 'in_review', 'published', 'archived')),
		version integer NOT NULL CHECK (version > 0),
		created_at timestamptz NOT NULL,
		updated_at timestamptz NOT NULL,
		published_at timestamptz
	)`,
	`CREATE TABLE IF NOT EXISTS sessions (
		id text PRIMARY KEY,
		user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
		csrf_token text NOT NULL,
		created_at timestamptz NOT NULL,
		expires_at timestamptz NOT NULL,
		revoked_at timestamptz
	)`,
	`CREATE TABLE IF NOT EXISTS audit_events (
		id uuid PRIMARY KEY,
		actor_id uuid NOT NULL,
		action text NOT NULL CHECK (action IN (
			'article.create', 'article.update', 'article.delete', 'article.submit',
			'article.approve', 'article.reject', 'article.archive',
			'category.create', 'category.update', 'category.delete',
			'user.create', 'user.activate', 'user.deactivate')),
		target_type text NOT NULL CHECK (target_type IN ('article', 'category', 'user')),
		target_id uuid NOT NULL,
		occurred_at timestamptz NOT NULL,
		request_id text NOT NULL,
		details jsonb NOT NULL
	)`,
	`CREATE INDEX IF NOT EXISTS articles_public_order ON articles (published_at DESC, id ASC) WHERE status = 'published'`,
	`CREATE INDEX IF NOT EXISTS articles_console_order ON articles (updated_at DESC, id ASC)`,
	`CREATE INDEX IF NOT EXISTS articles_author_idx ON articles (author_id)`,
	`CREATE INDEX IF NOT EXISTS articles_category_idx ON articles (category_id)`,
	`CREATE INDEX IF NOT EXISTS categories_name_order ON categories (name ASC, id ASC)`,
	`CREATE INDEX IF NOT EXISTS users_created_order ON users (created_at DESC, id ASC)`,
	`CREATE INDEX IF NOT EXISTS audit_order ON audit_events (occurred_at DESC, id ASC)`,
	`CREATE INDEX IF NOT EXISTS sessions_user_idx ON sessions (user_id)`,
}

// Migrate creates the CMS schema. Each statement runs inside one transaction.
func Migrate(ctx context.Context, db *sql.DB) error {
	for _, statement := range schema {
		if _, err := db.ExecContext(ctx, statement); err != nil {
			return fmt.Errorf("apply schema: %w", err)
		}
	}
	return nil
}

// seedUser is one deterministic seed account.
type seedUser struct {
	ID          string
	Email       string
	DisplayName string
	Role        string
	Active      bool
}

var seedUsers = []seedUser{
	{"00000000-0000-4000-8000-000000000001", "admin@example.com", "Ada Admin", RoleAdmin, true},
	{"00000000-0000-4000-8000-000000000002", "admin2@example.com", "Bruno Admin", RoleAdmin, true},
	{"00000000-0000-4000-8000-000000000010", "editor@example.com", "Cleo Editor", RoleEditor, true},
	{"00000000-0000-4000-8000-000000000011", "editor2@example.com", "Dana Editor", RoleEditor, true},
	{"00000000-0000-4000-8000-000000000020", "author@example.com", "Eli Author", RoleAuthor, true},
	{"00000000-0000-4000-8000-000000000021", "author2@example.com", "Fern Author", RoleAuthor, true},
	{"00000000-0000-4000-8000-000000000022", "author3@example.com", "Gus Author", RoleAuthor, true},
	{"00000000-0000-4000-8000-000000000023", "author4@example.com", "Hana Author", RoleAuthor, true},
	{"00000000-0000-4000-8000-000000000030", "disabled@example.com", "Ida Disabled", RoleAuthor, false},
}

var seedCategories = []struct{ ID, Name, Slug string }{
	{"00000000-0000-4000-8000-000000000100", "Engineering", "engineering"},
	{"00000000-0000-4000-8000-000000000101", "Product", "product"},
	{"00000000-0000-4000-8000-000000000102", "Design", "design"},
	{"00000000-0000-4000-8000-000000000103", "Operations", "operations"},
}

// seedClock is the deterministic seed timestamp base.
var seedClock = time.Date(2024, time.January, 2, 9, 0, 0, 0, time.UTC)

// SeedPassword resolves the shared seed password.
func SeedPassword() string {
	if override := os.Getenv("CMS_SEED_PASSWORD"); override != "" {
		return override
	}
	return "Benchmark-Passw0rd-1"
}

// Seed writes the deterministic reference CMS dataset. Repeated runs leave
// existing rows untouched, so credentials are never silently replaced.
func Seed(ctx context.Context, app *App) error {
	secret := SeedPassword()
	hashes := make([]string, 0, len(seedUsers))
	for range seedUsers {
		hash, err := HashPassword(app.Config.Argon, secret)
		if err != nil {
			return err
		}
		hashes = append(hashes, hash)
	}
	return InTx(ctx, app.DB, func(tx *sql.Tx) error {
		for index, user := range seedUsers {
			created := seedClock.Add(time.Duration(index) * time.Minute)
			if _, err := tx.ExecContext(ctx,
				`INSERT INTO users (id, email, display_name, role, password_hash, active, created_at)
				 VALUES ($1::uuid, $2, $3, $4, $5, $6, $7) ON CONFLICT (id) DO NOTHING`,
				user.ID, user.Email, user.DisplayName, user.Role, hashes[index], user.Active, created); err != nil {
				return err
			}
		}
		for _, category := range seedCategories {
			if _, err := tx.ExecContext(ctx,
				`INSERT INTO categories (id, name, slug) VALUES ($1::uuid, $2, $3) ON CONFLICT DO NOTHING`,
				category.ID, category.Name, category.Slug); err != nil {
				return err
			}
		}
		// Resolve foreign keys by their public seed identifiers to preserve existing IDs.
		_, err := tx.ExecContext(ctx, `INSERT INTO articles
			(id, title, slug, body, category_id, tags, author_id, status, version, created_at, updated_at, published_at)
			SELECT seed.id::uuid, seed.title, seed.slug, seed.body, categories.id, seed.tags::jsonb, users.id, seed.status, 1,
			       $1::timestamptz + seed.created_offset * interval '1 minute',
			       $1::timestamptz + seed.created_offset * interval '1 minute',
			       $1::timestamptz + seed.published_offset * interval '1 hour'
			FROM (VALUES
			  ('00000000-0000-4000-8000-000000000200', 'Welcome to the OrangeCMS editorial handbook', 'welcome-to-the-orangecms-handbook',
			   'This seeded article describes the editorial workflow: draft, review, publish, archive.',
			   'engineering', 'author@example.com', '["getting-started","handbook"]', 'published', 0, 2),
			  ('00000000-0000-4000-8000-000000000201', 'Release notes for the spring content audit', 'release-notes-spring-content-audit',
			   'We reviewed every published article and archived the obsolete ones.',
			   'product', 'author2@example.com', '["release-notes"]', 'published', 1, 3),
			  ('00000000-0000-4000-8000-000000000202', 'Draft: design tokens migration plan', 'draft-design-tokens-migration-plan',
			   'Work in progress. Not visible to public readers until published.',
			   'design', 'author@example.com', '["design","draft"]', 'draft', 2, NULL)
			) AS seed(id, title, slug, body, category, author, tags, status, created_offset, published_offset)
			JOIN categories ON categories.slug = seed.category
			JOIN users ON users.email = seed.author
			ON CONFLICT DO NOTHING`, seedClock)
		return err
	})
}

// InTx runs the callback inside one OrangeServe transaction. It commits only
// on success and rolls back on failure or panic.
func InTx(ctx context.Context, db *sql.DB, run func(*sql.Tx) error) error {
	return orangeserve.InTransaction(ctx, db, nil, run)
}

// IsUniqueViolation reports whether the error is a unique constraint breach.
func IsUniqueViolation(err error) bool {
	var pgErr *pgconn.PgError
	return errors.As(err, &pgErr) && pgErr.Code == "23505"
}

// IsForeignKeyViolation reports whether the error is a foreign key breach.
func IsForeignKeyViolation(err error) bool {
	var pgErr *pgconn.PgError
	return errors.As(err, &pgErr) && pgErr.Code == "23503"
}
