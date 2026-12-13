package main

import (
	"context"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"example.com/orangecode/example-full/internal/features/articles"
	"example.com/orangecode/orangeserve"
)

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	handler, err := routes()
	if err != nil {
		log.Fatal(err)
	}
	address := os.Getenv("OCF_ADDR")
	if address == "" {
		address = "127.0.0.1:8080"
	}
	listener, err := net.Listen("tcp", address)
	if err != nil {
		log.Fatal(err)
	}
	if err := orangeserve.Serve(ctx, orangeserve.NewHTTPServer(handler), listener, 5*time.Second); err != nil {
		log.Fatal(err)
	}
}

func routes() (http.Handler, error) {
	registry := orangeserve.NewRegistry(http.NewServeMux())
	if err := articles.Register(registry); err != nil {
		return nil, err
	}
	return registry, nil
}
