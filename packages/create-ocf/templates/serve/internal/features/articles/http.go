package articles

import (
	"context"
	"encoding/json"
	"net/http"
	"time"

	"example.com/orangecode/starter/internal/generated"
)

// ListHandler serves the starter article list from an explicitly supplied source.
func ListHandler(list List) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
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
}
