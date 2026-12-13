// Command server runs the OrangeCMS Arm B backend: schema migration, seed and
// the HTTP API. It depends on the Go standard library, the Gin router (v1.12.0),
// pgx and argon2.
package main

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"log/slog"

	"github.com/orangecms/arm-b/backend/internal/api"
	"github.com/orangecms/arm-b/backend/internal/config"
	"github.com/orangecms/arm-b/backend/internal/store"
)

const usage = `Usage: server <command>

Commands:
  migrate   apply the database schema
  seed      insert the deterministic benchmark dataset
  serve     run the HTTP API (default)

Environment:
  DATABASE_URL           PostgreSQL connection string (required)
  ADDR / OCF_ADDR        listen address (default 127.0.0.1:8080)
  ALLOW_INSECURE_COOKIE  set to 1 for local HTTP testing (disables Secure cookies)
  SESSION_TTL            session lifetime (default 8h)
  SEED_PASSWORD          override the seeded account secret
`

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, "arm-b:", err)
		os.Exit(1)
	}
}

func run() error {
	command := "serve"
	if len(os.Args) > 1 {
		command = os.Args[1]
	}
	switch command {
	case "help", "-h", "--help":
		fmt.Fprint(os.Stdout, usage)
		return nil
	case "migrate", "seed", "serve":
	default:
		return fmt.Errorf("unknown command %q\n\n%s", command, usage)
	}

	cfg, err := config.Load()
	if err != nil {
		return err
	}
	ctx := context.Background()
	st, err := store.Open(ctx, cfg.DatabaseURL)
	if err != nil {
		return err
	}
	defer st.Close()

	switch command {
	case "migrate":
		if err := st.Migrate(ctx); err != nil {
			return err
		}
		fmt.Fprintln(os.Stdout, "migrations applied")
		return nil
	case "seed":
		if err := st.Seed(ctx); err != nil {
			return err
		}
		fmt.Fprintln(os.Stdout, "seed data applied")
		return nil
	default:
		return serve(ctx, cfg, st)
	}
}

func serve(ctx context.Context, cfg config.Config, st *store.Store) error {
	logger := slog.New(slog.NewJSONHandler(os.Stdout, &slog.HandlerOptions{Level: slog.LevelInfo}))
	handler := api.New(st, api.Options{
		Logger:        logger,
		SecureCookies: !cfg.AllowInsecureCookie,
		SessionTTL:    cfg.SessionTTL,
	}).Handler()

	server := &http.Server{
		Addr:              cfg.Addr,
		Handler:           handler,
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       30 * time.Second,
		WriteTimeout:      30 * time.Second,
		IdleTimeout:       60 * time.Second,
	}

	shutdownCtx, stop := signal.NotifyContext(ctx, os.Interrupt, syscall.SIGTERM)
	defer stop()

	failures := make(chan error, 1)
	go func() {
		logger.Info("listening", "addr", cfg.Addr)
		if err := server.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			failures <- err
		}
	}()

	select {
	case err := <-failures:
		return err
	case <-shutdownCtx.Done():
	}

	logger.Info("shutting down")
	timeout, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	return server.Shutdown(timeout)
}
