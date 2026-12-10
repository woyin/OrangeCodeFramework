// Package articles exposes the starter's public articles feature.
package articles

import "context"

// Article is the starter's public list entry.
type Article struct {
	ID    string `json:"id"`
	Title string `json:"title"`
}

// List retrieves public articles using the request context.
type List func(context.Context) ([]Article, error)

// Fixture provides standalone starter articles.
func Fixture(context.Context) ([]Article, error) {
	return []Article{{ID: "introduction", Title: "Orange starter article"}}, nil
}
