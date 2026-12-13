// Command server runs the OrangeCMS API and its explicit migrate and seed jobs.
package main

import (
	"context"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"example.com/orangecode/arm-e/internal/features/articles"
	"example.com/orangecode/arm-e/internal/features/audit"
	"example.com/orangecode/arm-e/internal/features/auth"
	"example.com/orangecode/arm-e/internal/features/categories"
	"example.com/orangecode/arm-e/internal/features/public"
	"example.com/orangecode/arm-e/internal/features/users"
	"example.com/orangecode/arm-e/internal/platform"
	"example.com/orangecode/orangeserve"
)

func main() {
	if err := run(); err != nil {
		log.Fatal(err)
	}
}

func run() error {
	command := "serve"
	if len(os.Args) > 1 {
		command = os.Args[1]
	}
	config, err := platform.LoadConfig()
	if err != nil {
		return err
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	switch command {
	case "migrate":
		return migrate(ctx, config)
	case "seed":
		return seed(ctx, config)
	case "serve":
		return serve(ctx, config)
	default:
		return fmt.Errorf("unknown command %q: use migrate, seed or serve", command)
	}
}

func migrate(ctx context.Context, config platform.Config) error {
	app, err := platform.New(ctx, config)
	if err != nil {
		return err
	}
	defer func() { _ = app.Close() }()
	if err := platform.Migrate(ctx, app.DB); err != nil {
		return err
	}
	log.Print("migrate: schema is current")
	return nil
}

func seed(ctx context.Context, config platform.Config) error {
	app, err := platform.New(ctx, config)
	if err != nil {
		return err
	}
	defer func() { _ = app.Close() }()
	if err := platform.Migrate(ctx, app.DB); err != nil {
		return err
	}
	if err := platform.Seed(ctx, app); err != nil {
		return err
	}
	log.Print("seed: deterministic accounts and categories are present")
	return nil
}

func serve(ctx context.Context, config platform.Config) error {
	app, err := platform.New(ctx, config)
	if err != nil {
		return err
	}
	defer func() { _ = app.Close() }()
	handler, err := routes(app)
	if err != nil {
		return err
	}
	listener, err := net.Listen("tcp", config.Addr)
	if err != nil {
		return err
	}
	log.Printf("serve: listening on %s", config.Addr)
	return orangeserve.Serve(ctx, orangeserve.NewHTTPServer(handler), listener, 10*time.Second)
}

// routes composes every feature into the native mux behind the shared middleware.
func routes(app *platform.App) (http.Handler, error) {
	mux := http.NewServeMux()
	mux.HandleFunc("/", platform.NotFound)
	registry := orangeserve.NewRegistry(mux)
	for _, register := range []func(*orangeserve.Registry, *platform.App) error{
		auth.Register, users.Register, categories.Register, articles.Register, public.Register, audit.Register,
	} {
		if err := register(registry, app); err != nil {
			return nil, err
		}
	}
	return platform.Middleware(registry), nil
}
