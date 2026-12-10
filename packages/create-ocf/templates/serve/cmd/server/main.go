package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"net/http"
	"os"
	"os/signal"
	"slices"
	"syscall"
	"time"

	"example.com/orangecode/starter/internal/features/articles"
	"example.com/orangecode/starter/internal/platform/db/storage"
	"example.com/orangecode/starter/migrations"
	"github.com/jackc/pgx/v5/pgxpool"
)

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := run(ctx, os.Args[1:], os.Getenv); err != nil {
		log.Print(err)
		os.Exit(1)
	}
}

func run(ctx context.Context, args []string, getenv func(string) string) error {
	command, err := parseCommand(args)
	if err != nil {
		return err
	}
	url := getenv("DATABASE_URL")
	if url == "" {
		if command != "serve" {
			return errors.New("DATABASE_URL is required for database commands")
		}
		return serve(ctx, getenv("OCF_ADDR"), articles.Fixture)
	}
	pool, err := pgxpool.New(ctx, url)
	if err != nil {
		return errors.New("invalid DATABASE_URL")
	}
	defer pool.Close()
	queries := storage.New(pool)
	if command != "serve" {
		return prepareDatabase(ctx, pool, queries, command)
	}
	return serve(ctx, getenv("OCF_ADDR"), func(ctx context.Context) ([]articles.Article, error) {
		rows, err := queries.ListArticles(ctx)
		items := make([]articles.Article, 0, len(rows))
		for _, row := range rows {
			items = append(items, articles.Article{ID: row.ID, Title: row.Title})
		}
		return items, err
	})
}

func parseCommand(args []string) (string, error) {
	if len(args) == 0 {
		return "serve", nil
	}
	if len(args) != 1 || !slices.Contains([]string{"serve", "migrate", "seed"}, args[0]) {
		return "", errors.New("usage: server [serve|migrate|seed]")
	}
	return args[0], nil
}

func prepareDatabase(ctx context.Context, pool *pgxpool.Pool, queries *storage.Queries, command string) error {
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	var err error
	if command == "migrate" {
		_, err = pool.Exec(ctx, migrations.Articles)
	} else {
		err = queries.SeedArticle(ctx, storage.SeedArticleParams{
			ID: "db-introduction", Title: "Orange PostgreSQL article",
		})
	}
	if err != nil {
		return fmt.Errorf("database %s failed (check connection and run migrate before seed)", command)
	}
	return nil
}

func serve(ctx context.Context, addr string, list articles.List) error {
	if addr == "" {
		addr = "127.0.0.1:8080"
	}
	server := http.Server{
		Addr: addr, Handler: routes(list), ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout: 10 * time.Second, WriteTimeout: 15 * time.Second, IdleTimeout: 60 * time.Second,
	}
	done := make(chan error, 1)
	go func() { done <- server.ListenAndServe() }()
	select {
	case err := <-done:
		return err
	case <-ctx.Done():
		shutdown, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		return server.Shutdown(shutdown)
	}
}
