package main

import (
	"net/http"

	"example.com/orangecode/starter/internal/features/articles"
)

func routes(list articles.List) http.Handler {
	mux := http.NewServeMux()
	mux.Handle("GET /api/articles", articles.ListHandler(list))
	return mux
}
