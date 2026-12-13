//go:build integration

package integration

import (
	"context"
	"database/sql"
	"errors"
	"os"
	"testing"
	"time"

	"example.com/orangecode/orangeserve"
	_ "github.com/jackc/pgx/v5/stdlib"
)

func TestOrangeServeTransaction(t *testing.T) {
	source := os.Getenv("OCF_TEST_DATABASE_URL")
	if source == "" {
		t.Fatal("OCF_TEST_DATABASE_URL is required for the PostgreSQL integration test")
	}
	db, err := sql.Open("pgx", source)
	if err != nil {
		t.Fatal("could not configure PostgreSQL")
	}
	t.Cleanup(func() { _ = db.Close() })
	// This example keeps the temporary table on the same PostgreSQL session.
	db.SetMaxOpenConns(1)
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	if _, err := db.ExecContext(ctx, "CREATE TEMP TABLE example_articles (title text NOT NULL)"); err != nil {
		t.Fatalf("create temporary articles table: %v", err)
	}

	insert := func(tx *sql.Tx, title string) error {
		_, err := tx.ExecContext(ctx, "INSERT INTO example_articles (title) VALUES ($1)", title)
		return err
	}
	if err := orangeserve.InTransaction(ctx, db, nil, func(tx *sql.Tx) error {
		return insert(tx, "Published article")
	}); err != nil {
		t.Fatalf("commit article: %v", err)
	}
	rejected := errors.New("article rejected")
	if err := orangeserve.InTransaction(ctx, db, nil, func(tx *sql.Tx) error {
		if err := insert(tx, "Rejected article"); err != nil {
			return err
		}
		return rejected
	}); !errors.Is(err, rejected) {
		t.Fatalf("rollback error = %v, want rejected article", err)
	}

	var count int
	var title string
	if err := db.QueryRowContext(ctx, "SELECT count(*), min(title) FROM example_articles").Scan(&count, &title); err != nil {
		t.Fatalf("read persisted articles: %v", err)
	}
	if count != 1 || title != "Published article" {
		t.Fatalf("persisted articles = %d, %q", count, title)
	}
}
