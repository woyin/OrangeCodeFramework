package api

import (
	"errors"
	"fmt"
	"net/http"
	"strings"
	"unicode/utf8"

	"github.com/orangecms/arm-b/backend/internal/domain"
	"github.com/orangecms/arm-b/backend/internal/httpx"
	"github.com/orangecms/arm-b/backend/internal/store"
)

type articleInput struct {
	Title      *string   `json:"title"`
	Slug       *string   `json:"slug"`
	Body       *string   `json:"body"`
	CategoryID *string   `json:"categoryId"`
	Tags       *[]string `json:"tags"`
}

type articleValues struct {
	Title      string
	Slug       string
	Body       string
	CategoryID string
	Tags       []string
}

// parseArticleInput validates the ArticleInput schema. Unknown or missing keys
// are rejected; tag case and duplicates are never normalised away.
func parseArticleInput(body []byte) (articleValues, error) {
	var input articleInput
	if err := decodeBody(body, &input); err != nil {
		return articleValues{}, err
	}
	if input.Title == nil {
		return articleValues{}, fail("title", "is required")
	}
	title := *input.Title
	if count := utf8.RuneCountInString(title); count < 1 || count > maxTitleRunes {
		return articleValues{}, fail("title", "must be between 1 and 160 characters")
	}
	if input.Slug == nil {
		return articleValues{}, fail("slug", "is required")
	}
	slug := *input.Slug
	if count := utf8.RuneCountInString(slug); count < 1 || count > maxSlugRunes {
		return articleValues{}, fail("slug", "must be between 1 and 120 characters")
	}
	if !slugPattern.MatchString(slug) {
		return articleValues{}, fail("slug", "must match ^[a-z0-9]+(?:-[a-z0-9]+)*$")
	}
	if input.Body == nil {
		return articleValues{}, fail("body", "is required")
	}
	bodyText := *input.Body
	if count := utf8.RuneCountInString(bodyText); count < 1 || count > maxBodyRunes {
		return articleValues{}, fail("body", "must be between 1 and 50000 characters")
	}
	if input.CategoryID == nil {
		return articleValues{}, fail("categoryId", "is required")
	}
	categoryID := strings.ToLower(*input.CategoryID)
	if !uuidPattern.MatchString(categoryID) {
		return articleValues{}, fail("categoryId", "must be a UUID")
	}
	if input.Tags == nil {
		return articleValues{}, fail("tags", "is required")
	}
	tags := *input.Tags
	if err := validateTags(tags); err != nil {
		return articleValues{}, err
	}
	return articleValues{Title: title, Slug: slug, Body: bodyText, CategoryID: categoryID, Tags: tags}, nil
}

// validateTags enforces the strict lowercase tag contract.
func validateTags(tags []string) error {
	if len(tags) > maxTags {
		return fail("tags", "must contain at most 10 items")
	}
	seen := make(map[string]struct{}, len(tags))
	for index, tag := range tags {
		if utf8.RuneCountInString(tag) > maxTagRunes || !tagPattern.MatchString(tag) {
			return fail(fmt.Sprintf("tags[%d]", index), "must match ^[a-z0-9][a-z0-9-]{0,39}$")
		}
		if _, duplicate := seen[tag]; duplicate {
			return fail(fmt.Sprintf("tags[%d]", index), "must be unique")
		}
		seen[tag] = struct{}{}
	}
	return nil
}

// loadVisibleArticle loads an article and hides foreign articles from authors.
func (s *Server) loadVisibleArticle(r *http.Request, id string, caller principal) (domain.Article, error) {
	article, err := s.store.ArticleByID(r.Context(), id)
	if err != nil {
		return domain.Article{}, err
	}
	if caller.User.Role == domain.RoleAuthor && !caller.owns(article) {
		return domain.Article{}, store.ErrNotFound
	}
	return article, nil
}

func (s *Server) articleFilter(r *http.Request, caller principal) (store.ArticleFilter, error) {
	values := r.URL.Query()
	page, pageSize, err := parsePaging(values)
	if err != nil {
		return store.ArticleFilter{}, err
	}
	query, err := validateQueryText(values.Get("q"))
	if err != nil {
		return store.ArticleFilter{}, err
	}
	categoryID, err := validateCategoryFilter(values.Get("categoryId"))
	if err != nil {
		return store.ArticleFilter{}, err
	}
	tag, err := validateTagFilter(values.Get("tag"))
	if err != nil {
		return store.ArticleFilter{}, err
	}
	status := values.Get("status")
	if status != "" && !domain.ValidStatus(status) {
		return store.ArticleFilter{}, fail("status", "must be one of draft, in_review, published, archived")
	}
	return store.ArticleFilter{
		ViewerRole: caller.User.Role,
		ViewerID:   caller.User.ID,
		Query:      query,
		Status:     status,
		CategoryID: categoryID,
		Tag:        tag,
		Page:       page,
		PageSize:   pageSize,
	}, nil
}

func (s *Server) handleListArticles(w http.ResponseWriter, r *http.Request) {
	caller, ok := s.requireAuth(w, r, false)
	if !ok {
		return
	}
	filter, err := s.articleFilter(r, caller)
	if err != nil {
		writeValidation(w, r, err)
		return
	}
	articles, total, err := s.store.ListArticles(r.Context(), filter)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	items := make([]articleJSON, 0, len(articles))
	for _, article := range articles {
		items = append(items, toArticleJSON(article))
	}
	httpx.WriteJSON(w, http.StatusOK, pageJSON{Items: items, Total: total, Page: filter.Page, PageSize: filter.PageSize})
}

func (s *Server) handleCreateArticle(w http.ResponseWriter, r *http.Request) {
	body, ok := readBody(w, r)
	if !ok {
		return
	}
	caller, ok := s.requireAuth(w, r, true)
	if !ok {
		return
	}
	values, err := parseArticleInput(body)
	if err != nil {
		writeValidation(w, r, err)
		return
	}
	requestID := httpx.RequestID(r.Context())
	article, err := s.store.CreateArticle(r.Context(), store.CreateArticleInput{
		ID:         store.NewID(),
		Title:      values.Title,
		Slug:       values.Slug,
		Body:       values.Body,
		CategoryID: values.CategoryID,
		Tags:       values.Tags,
		AuthorID:   caller.User.ID,
		ActorID:    caller.User.ID,
		RequestID:  requestID,
	})
	if err != nil {
		s.fail(w, r, err)
		return
	}
	w.Header().Set("ETag", etagFor(article.Version))
	w.Header().Set("Location", "/api/v1/articles/"+article.ID)
	httpx.WriteJSON(w, http.StatusCreated, toArticleJSON(article))
}

func (s *Server) handleGetArticle(w http.ResponseWriter, r *http.Request) {
	caller, ok := s.requireAuth(w, r, false)
	if !ok {
		return
	}
	id, err := parsePathID(r, "id")
	if err != nil {
		writeValidation(w, r, err)
		return
	}
	article, err := s.loadVisibleArticle(r, id, caller)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	w.Header().Set("ETag", etagFor(article.Version))
	httpx.WriteJSON(w, http.StatusOK, toArticleJSON(article))
}

func (s *Server) handleUpdateArticle(w http.ResponseWriter, r *http.Request) {
	body, ok := readBody(w, r)
	if !ok {
		return
	}
	caller, ok := s.requireAuth(w, r, true)
	if !ok {
		return
	}
	id, err := parsePathID(r, "id")
	if err != nil {
		writeValidation(w, r, err)
		return
	}
	if _, err := s.loadVisibleArticle(r, id, caller); err != nil {
		s.fail(w, r, err)
		return
	}
	expected, present, err := parseIfMatch(r)
	if err != nil {
		writeValidation(w, r, err)
		return
	}
	if !present {
		problem(w, r, http.StatusPreconditionRequired, httpx.CodePreconditionRequire,
			"If-Match header with the current article version is required")
		return
	}
	values, err := parseArticleInput(body)
	if err != nil {
		writeValidation(w, r, err)
		return
	}
	article, err := s.store.UpdateArticle(r.Context(), store.UpdateArticleInput{
		ID:              id,
		ExpectedVersion: expected,
		Title:           values.Title,
		Slug:            values.Slug,
		Body:            values.Body,
		CategoryID:      values.CategoryID,
		Tags:            values.Tags,
		ActorID:         caller.User.ID,
		RequestID:       httpx.RequestID(r.Context()),
	})
	if err != nil {
		s.fail(w, r, err)
		return
	}
	w.Header().Set("ETag", etagFor(article.Version))
	httpx.WriteJSON(w, http.StatusOK, toArticleJSON(article))
}

func (s *Server) handleDeleteArticle(w http.ResponseWriter, r *http.Request) {
	caller, ok := s.requireAuth(w, r, true)
	if !ok {
		return
	}
	id, err := parsePathID(r, "id")
	if err != nil {
		writeValidation(w, r, err)
		return
	}
	if _, err := s.loadVisibleArticle(r, id, caller); err != nil {
		s.fail(w, r, err)
		return
	}
	expected, present, err := parseIfMatch(r)
	if err != nil {
		writeValidation(w, r, err)
		return
	}
	if !present {
		problem(w, r, http.StatusPreconditionRequired, httpx.CodePreconditionRequire,
			"If-Match header with the current article version is required")
		return
	}
	if err := s.store.DeleteArticle(r.Context(), store.DeleteArticleInput{
		ID:              id,
		ExpectedVersion: expected,
		ActorID:         caller.User.ID,
		RequestID:       httpx.RequestID(r.Context()),
	}); err != nil {
		s.fail(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

type transitionInput struct {
	Action *string `json:"action"`
}

func (s *Server) handleTransitionArticle(w http.ResponseWriter, r *http.Request) {
	body, ok := readBody(w, r)
	if !ok {
		return
	}
	caller, ok := s.requireAuth(w, r, true)
	if !ok {
		return
	}
	id, err := parsePathID(r, "id")
	if err != nil {
		writeValidation(w, r, err)
		return
	}
	if _, err := s.loadVisibleArticle(r, id, caller); err != nil {
		s.fail(w, r, err)
		return
	}
	expected, present, err := parseIfMatch(r)
	if err != nil {
		writeValidation(w, r, err)
		return
	}
	if !present {
		problem(w, r, http.StatusPreconditionRequired, httpx.CodePreconditionRequire,
			"If-Match header with the current article version is required")
		return
	}
	var input transitionInput
	if err := decodeBody(body, &input); err != nil {
		writeValidation(w, r, err)
		return
	}
	action := deref(input.Action)
	if !domain.ValidTransitionAction(action) {
		problem(w, r, http.StatusBadRequest, httpx.CodeValidationError,
			"field \"action\" must be one of submit, approve, reject, archive")
		return
	}
	if !s.allowTransition(w, r, caller, action) {
		return
	}
	article, err := s.store.TransitionArticle(r.Context(), store.TransitionInput{
		ID:              id,
		ExpectedVersion: expected,
		Action:          action,
		ActorID:         caller.User.ID,
		RequestID:       httpx.RequestID(r.Context()),
	})
	if err != nil {
		s.fail(w, r, err)
		return
	}
	w.Header().Set("ETag", etagFor(article.Version))
	httpx.WriteJSON(w, http.StatusOK, toArticleJSON(article))
}

// allowTransition enforces the role matrix for workflow actions.
func (s *Server) allowTransition(w http.ResponseWriter, r *http.Request, caller principal, action string) bool {
	switch action {
	case domain.ActionApprove, domain.ActionReject, domain.ActionArchive:
		if !caller.canReview() {
			problem(w, r, http.StatusForbidden, httpx.CodeForbidden, "editor or administrator role required")
			return false
		}
	}
	return true
}

func (s *Server) handleListRevisions(w http.ResponseWriter, r *http.Request) {
	caller, ok := s.requireAuth(w, r, false)
	if !ok {
		return
	}
	id, err := parsePathID(r, "id")
	if err != nil {
		writeValidation(w, r, err)
		return
	}
	if _, err := s.loadVisibleArticle(r, id, caller); err != nil {
		s.fail(w, r, err)
		return
	}
	page, pageSize, err := parsePaging(r.URL.Query())
	if err != nil {
		writeValidation(w, r, err)
		return
	}
	revisions, total, err := s.store.ListRevisions(r.Context(), id, page, pageSize)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	items := make([]revisionJSON, 0, len(revisions))
	for _, revision := range revisions {
		items = append(items, toRevisionJSON(revision))
	}
	httpx.WriteJSON(w, http.StatusOK, pageJSON{Items: items, Total: total, Page: page, PageSize: pageSize})
}

func (s *Server) handleRestoreRevision(w http.ResponseWriter, r *http.Request) {
	caller, ok := s.requireAuth(w, r, true)
	if !ok {
		return
	}
	id, err := parsePathID(r, "id")
	if err != nil {
		writeValidation(w, r, err)
		return
	}
	if _, err := s.loadVisibleArticle(r, id, caller); err != nil {
		s.fail(w, r, err)
		return
	}
	expected, present, err := parseIfMatch(r)
	if err != nil {
		writeValidation(w, r, err)
		return
	}
	if !present {
		problem(w, r, http.StatusPreconditionRequired, httpx.CodePreconditionRequire,
			"If-Match header with the current article version is required")
		return
	}
	version, err := parseRevisionVersion(r.PathValue("version"))
	if err != nil {
		writeValidation(w, r, err)
		return
	}
	article, err := s.store.RestoreRevision(r.Context(), store.RestoreRevisionInput{
		ID:              id,
		RevisionVersion: version,
		ExpectedVersion: expected,
		ActorID:         caller.User.ID,
		RequestID:       httpx.RequestID(r.Context()),
	})
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			problem(w, r, http.StatusNotFound, httpx.CodeNotFound, "revision not found")
			return
		}
		s.fail(w, r, err)
		return
	}
	w.Header().Set("ETag", etagFor(article.Version))
	httpx.WriteJSON(w, http.StatusOK, toArticleJSON(article))
}
