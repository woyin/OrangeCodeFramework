package api

import (
	"net/http"
	"strings"
	"unicode/utf8"

	"github.com/orangecms/arm-b/backend/internal/domain"
	"github.com/orangecms/arm-b/backend/internal/httpx"
	"github.com/orangecms/arm-b/backend/internal/store"
)

type categoryInput struct {
	Name *string `json:"name"`
	Slug *string `json:"slug"`
}

func parseCategoryInput(body []byte) (domain.Category, error) {
	var input categoryInput
	if err := decodeBody(body, &input); err != nil {
		return domain.Category{}, err
	}
	if input.Name == nil {
		return domain.Category{}, fail("name", "is required")
	}
	name := strings.TrimSpace(*input.Name)
	if count := utf8.RuneCountInString(name); count < 1 || count > 100 {
		return domain.Category{}, fail("name", "must be between 1 and 100 characters")
	}
	if input.Slug == nil {
		return domain.Category{}, fail("slug", "is required")
	}
	slug := *input.Slug
	if count := utf8.RuneCountInString(slug); count < 1 || count > maxSlugRunes {
		return domain.Category{}, fail("slug", "must be between 1 and 120 characters")
	}
	if !slugPattern.MatchString(slug) {
		return domain.Category{}, fail("slug", "must match ^[a-z0-9]+(?:-[a-z0-9]+)*$")
	}
	return domain.Category{Name: name, Slug: slug}, nil
}

// handleListCategories serves the authenticated console category list.
func (s *Server) handleListCategories(w http.ResponseWriter, r *http.Request) {
	if _, ok := s.requireAuth(w, r, false); !ok {
		return
	}
	s.writeCategoryPage(w, r)
}

// handleListPublicCategories serves the anonymous category list.
func (s *Server) handleListPublicCategories(w http.ResponseWriter, r *http.Request) {
	s.writeCategoryPage(w, r)
}

func (s *Server) writeCategoryPage(w http.ResponseWriter, r *http.Request) {
	page, pageSize, err := parsePaging(r.URL.Query())
	if err != nil {
		writeValidation(w, r, err)
		return
	}
	categories, total, err := s.store.ListCategories(r.Context(), page, pageSize)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	items := make([]categoryJSON, 0, len(categories))
	for _, category := range categories {
		items = append(items, toCategoryJSON(category))
	}
	httpx.WriteJSON(w, http.StatusOK, pageJSON{Items: items, Total: total, Page: page, PageSize: pageSize})
}

func (s *Server) handleCreateCategory(w http.ResponseWriter, r *http.Request) {
	body, ok := readBody(w, r)
	if !ok {
		return
	}
	caller, ok := s.requireAuth(w, r, true)
	if !ok {
		return
	}
	if !s.requireReviewer(w, r, caller) {
		return
	}
	category, err := parseCategoryInput(body)
	if err != nil {
		writeValidation(w, r, err)
		return
	}
	category.ID = store.NewID()
	created, err := s.store.CreateCategory(r.Context(), category, caller.User.ID, httpx.RequestID(r.Context()))
	if err != nil {
		s.fail(w, r, err)
		return
	}
	w.Header().Set("Location", "/api/v1/categories/"+created.ID)
	httpx.WriteJSON(w, http.StatusCreated, toCategoryJSON(created))
}

func (s *Server) handleUpdateCategory(w http.ResponseWriter, r *http.Request) {
	body, ok := readBody(w, r)
	if !ok {
		return
	}
	caller, ok := s.requireAuth(w, r, true)
	if !ok {
		return
	}
	if !s.requireReviewer(w, r, caller) {
		return
	}
	id, err := parsePathID(r, "id")
	if err != nil {
		writeValidation(w, r, err)
		return
	}
	category, err := parseCategoryInput(body)
	if err != nil {
		writeValidation(w, r, err)
		return
	}
	category.ID = id
	updated, err := s.store.UpdateCategory(r.Context(), category, caller.User.ID, httpx.RequestID(r.Context()))
	if err != nil {
		s.fail(w, r, err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, toCategoryJSON(updated))
}

func (s *Server) handleDeleteCategory(w http.ResponseWriter, r *http.Request) {
	caller, ok := s.requireAuth(w, r, true)
	if !ok {
		return
	}
	if !s.requireReviewer(w, r, caller) {
		return
	}
	id, err := parsePathID(r, "id")
	if err != nil {
		writeValidation(w, r, err)
		return
	}
	if err := s.store.DeleteCategory(r.Context(), id, caller.User.ID, httpx.RequestID(r.Context())); err != nil {
		s.fail(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
