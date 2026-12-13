// Package articles exposes the example's public article read operation.
package articles

import (
	"context"
	"net/http"

	"example.com/orangecode/example-full/internal/generated"
	"example.com/orangecode/orangeserve"
)

// Register installs the public GET operation on the supplied application registry.
func Register(registry *orangeserve.Registry) error {
	return orangeserve.Register(registry,
		orangeserve.Route{Method: http.MethodGet, Path: "/api/articles", Public: true},
		orangeserve.Operation[struct{}, generated.ArticlesResponse]{
			ID:   "articles.list",
			Bind: readListRequest,
			Execute: func(context.Context, struct{}) (generated.ArticlesResponse, error) {
				return generated.ArticlesResponse{
					Items: []generated.Article{{Id: "example", Title: "Article from OrangeServe"}},
				}, nil
			},
		},
	)
}

func readListRequest(*http.Request) (struct{}, error) {
	return struct{}{}, nil
}
