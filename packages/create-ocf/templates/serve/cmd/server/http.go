package main

import (
	"context"
	"encoding/json"
	"net/http"
	"time"

	"example.com/orangecode/starter/internal/features/articles"
	"example.com/orangecode/starter/internal/generated"
)

func routes(list articles.List) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/articles", func(w http.ResponseWriter, r *http.Request) {
		ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
		defer cancel()
		items, err := list(ctx)
		if err != nil {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		payload := generated.ArticlesResponse{Items: make([]generated.Article, 0, len(items))}
		for _, item := range items {
			payload.Items = append(payload.Items, generated.Article{Id: item.ID, Title: item.Title})
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(payload)
	})
	return mux
}
