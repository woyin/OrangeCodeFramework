// Package store is the PostgreSQL persistence layer (pgx/v5). Every mutation
// that must be atomic (article writes, workflow transitions, audit events) runs
// inside one transaction so a success audit exists exactly when the mutation
// committed.
package store

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
)

// Sentinel errors translated into problem codes by the HTTP layer.
var (
	ErrNotFound         = errors.New("store: not found")
	ErrEmailConflict    = errors.New("store: email conflict")
	ErrSlugConflict     = errors.New("store: slug conflict")
	ErrCategoryInUse    = errors.New("store: category in use")
	ErrVersionConflict  = errors.New("store: version conflict")
	ErrArticleNotEdited = errors.New("store: article not editable")
	ErrInvalidState     = errors.New("store: invalid state transition")
	ErrSessionNotFound  = errors.New("store: session not found")
	ErrSelfDisable      = errors.New("store: self disable forbidden")
	ErrLastAdmin        = errors.New("store: last admin protected")
)

// Store owns the connection pool.
type Store struct {
	pool *pgxpool.Pool
	now  func() time.Time
}

// New wraps an existing pool. The clock is injectable for tests.
func New(pool *pgxpool.Pool) *Store {
	return &Store{pool: pool, now: func() time.Time { return time.Now().UTC().Truncate(time.Millisecond) }}
}

// Open connects to PostgreSQL and verifies the connection.
func Open(ctx context.Context, dsn string) (*Store, error) {
	cfg, err := pgxpool.ParseConfig(dsn)
	if err != nil {
		return nil, fmt.Errorf("store: parse DATABASE_URL: %w", err)
	}
	cfg.MaxConns = 10
	cfg.MaxConnLifetime = time.Hour
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		return nil, fmt.Errorf("store: connect: %w", err)
	}
	store := New(pool)
	if err := store.Ping(ctx); err != nil {
		pool.Close()
		return nil, err
	}
	return store, nil
}

// Close releases every pooled connection.
func (s *Store) Close() { s.pool.Close() }

// Ping reports database readiness for the readiness probe.
func (s *Store) Ping(ctx context.Context) error {
	if err := s.pool.Ping(ctx); err != nil {
		return fmt.Errorf("store: ping: %w", err)
	}
	return nil
}

// migrationStatements run in order and are idempotent.
var migrationStatements = []string{
	`CREATE TABLE IF NOT EXISTS users (
		id uuid PRIMARY KEY,
		email text NOT NULL,
		display_name text NOT NULL,
		role text NOT NULL CHECK (role IN ('admin', 'editor', 'author')),
		password_hash text NOT NULL,
		active boolean NOT NULL DEFAULT true,
		created_at timestamptz NOT NULL
	)`,
	`CREATE UNIQUE INDEX IF NOT EXISTS users_email_key ON users ((lower(email)))`,
	`CREATE TABLE IF NOT EXISTS sessions (
		id uuid PRIMARY KEY,
		token_hash text NOT NULL UNIQUE,
		csrf_token text NOT NULL,
		user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
		created_at timestamptz NOT NULL,
		expires_at timestamptz NOT NULL
	)`,
	`CREATE INDEX IF NOT EXISTS sessions_user_id_idx ON sessions (user_id)`,
	`CREATE TABLE IF NOT EXISTS categories (
		id uuid PRIMARY KEY,
		name text NOT NULL,
		slug text NOT NULL
	)`,
	`CREATE UNIQUE INDEX IF NOT EXISTS categories_slug_key ON categories (slug)`,
	`CREATE TABLE IF NOT EXISTS articles (
		id uuid PRIMARY KEY,
		title text NOT NULL,
		slug text NOT NULL,
		body text NOT NULL,
		category_id uuid NOT NULL REFERENCES categories (id),
		tags text[] NOT NULL DEFAULT '{}',
		author_id uuid NOT NULL REFERENCES users (id),
		status text NOT NULL CHECK (status IN ('draft', 'in_review', 'published', 'archived')),
		version integer NOT NULL CHECK (version >= 1),
		created_at timestamptz NOT NULL,
		updated_at timestamptz NOT NULL,
		published_at timestamptz
	)`,
	`CREATE UNIQUE INDEX IF NOT EXISTS articles_slug_key ON articles (slug)`,
	`CREATE INDEX IF NOT EXISTS articles_public_order_idx ON articles (published_at DESC, id ASC) WHERE status = 'published'`,
	`CREATE INDEX IF NOT EXISTS articles_console_order_idx ON articles (updated_at DESC, id ASC)`,
	`CREATE INDEX IF NOT EXISTS articles_author_idx ON articles (author_id)`,
	`CREATE INDEX IF NOT EXISTS articles_category_idx ON articles (category_id)`,
	`CREATE TABLE IF NOT EXISTS article_revisions (
		id uuid PRIMARY KEY,
		article_id uuid NOT NULL,
		version integer NOT NULL,
		title text NOT NULL,
		slug text NOT NULL,
		body text NOT NULL,
		category_id uuid NOT NULL,
		tags text[] NOT NULL DEFAULT '{}',
		status text NOT NULL,
		created_at timestamptz NOT NULL,
		UNIQUE (article_id, version)
	)`,
	`CREATE TABLE IF NOT EXISTS audit_events (
		id uuid PRIMARY KEY,
		actor_id uuid NOT NULL,
		action text NOT NULL,
		target_type text NOT NULL,
		target_id uuid NOT NULL,
		timestamp timestamptz NOT NULL,
		request_id text NOT NULL,
		details jsonb NOT NULL DEFAULT '{}'::jsonb
	)`,
	`CREATE INDEX IF NOT EXISTS audit_events_order_idx ON audit_events (timestamp DESC, id ASC)`,
}

// Migrate applies the schema. Statements are idempotent so repeated runs are safe.
func (s *Store) Migrate(ctx context.Context) error {
	return s.inTx(ctx, func(tx pgx.Tx) error {
		for _, statement := range migrationStatements {
			if _, err := tx.Exec(ctx, statement); err != nil {
				return fmt.Errorf("store: migrate: %w", err)
			}
		}
		return nil
	})
}

func (s *Store) inTx(ctx context.Context, fn func(pgx.Tx) error) error {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return fmt.Errorf("store: begin: %w", err)
	}
	committed := false
	defer func() {
		if !committed {
			_ = tx.Rollback(context.WithoutCancel(ctx))
		}
	}()
	if err := fn(tx); err != nil {
		return err
	}
	if err := tx.Commit(ctx); err != nil {
		return fmt.Errorf("store: commit: %w", err)
	}
	committed = true
	return nil
}

// mapWriteError translates unique and foreign-key violations into sentinels.
func mapWriteError(err error) error {
	var pgErr *pgconn.PgError
	if !errors.As(err, &pgErr) {
		return err
	}
	switch pgErr.Code {
	case "23505":
		switch pgErr.ConstraintName {
		case "users_email_key":
			return ErrEmailConflict
		case "categories_slug_key", "articles_slug_key":
			return ErrSlugConflict
		default:
			return fmt.Errorf("store: unique violation %s: %w", pgErr.ConstraintName, err)
		}
	case "23503":
		return ErrCategoryInUse
	default:
		return err
	}
}
