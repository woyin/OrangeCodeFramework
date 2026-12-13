package api

import (
	"net/http"
	"strings"
	"unicode/utf8"

	"github.com/orangecms/arm-b/backend/internal/httpx"
	"github.com/orangecms/arm-b/backend/internal/store"
)

func (s *Server) handleListPublicArticles(w http.ResponseWriter, r *http.Request) {
	values := r.URL.Query()
	page, pageSize, err := parsePaging(values)
	if err != nil {
		writeValidation(w, r, err)
		return
	}
	query, err := validateQueryText(values.Get("q"))
	if err != nil {
		writeValidation(w, r, err)
		return
	}
	categoryID, err := validateCategoryFilter(values.Get("categoryId"))
	if err != nil {
		writeValidation(w, r, err)
		return
	}
	tag, err := validateTagFilter(values.Get("tag"))
	if err != nil {
		writeValidation(w, r, err)
		return
	}
	articles, total, err := s.store.ListArticles(r.Context(), store.ArticleFilter{
		Public:     true,
		Query:      query,
		CategoryID: categoryID,
		Tag:        tag,
		Page:       page,
		PageSize:   pageSize,
	})
	if err != nil {
		s.fail(w, r, err)
		return
	}
	items := make([]publicArticleJSON, 0, len(articles))
	for _, article := range articles {
		items = append(items, toPublicArticleJSON(article))
	}
	httpx.WriteJSON(w, http.StatusOK, pageJSON{Items: items, Total: total, Page: page, PageSize: pageSize})
}

func (s *Server) handleGetPublicArticle(w http.ResponseWriter, r *http.Request) {
	slug := strings.TrimSpace(r.PathValue("slug"))
	if count := utf8.RuneCountInString(slug); count < 1 || count > maxSlugRunes || !slugPattern.MatchString(slug) {
		problem(w, r, http.StatusBadRequest, httpx.CodeValidationError,
			"field \"slug\" must match ^[a-z0-9]+(?:-[a-z0-9]+)*$")
		return
	}
	article, err := s.store.ArticleBySlugPublished(r.Context(), slug)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	// No ETag here: the public view must not disclose the internal version counter.
	httpx.WriteJSON(w, http.StatusOK, toPublicArticleJSON(article))
}
