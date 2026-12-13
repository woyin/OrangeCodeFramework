package api

import (
	"net/http"
	"strings"

	"github.com/orangecms/arm-b/backend/internal/auth"
	"github.com/orangecms/arm-b/backend/internal/domain"
	"github.com/orangecms/arm-b/backend/internal/httpx"
	"github.com/orangecms/arm-b/backend/internal/store"
)

type userInput struct {
	Email       *string `json:"email"`
	DisplayName *string `json:"displayName"`
	Role        *string `json:"role"`
	Password    *string `json:"password"`
}

type userActiveInput struct {
	Active *bool `json:"active"`
}

func (s *Server) handleListUsers(w http.ResponseWriter, r *http.Request) {
	caller, ok := s.requireAuth(w, r, false)
	if !ok {
		return
	}
	if !s.requireAdmin(w, r, caller) {
		return
	}
	page, pageSize, err := parsePaging(r.URL.Query())
	if err != nil {
		writeValidation(w, r, err)
		return
	}
	users, total, err := s.store.ListUsers(r.Context(), page, pageSize)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	items := make([]userJSON, 0, len(users))
	for _, user := range users {
		items = append(items, toUserJSON(user))
	}
	httpx.WriteJSON(w, http.StatusOK, pageJSON{Items: items, Total: total, Page: page, PageSize: pageSize})
}

func (s *Server) handleCreateUser(w http.ResponseWriter, r *http.Request) {
	body, ok := readBody(w, r)
	if !ok {
		return
	}
	caller, ok := s.requireAuth(w, r, true)
	if !ok {
		return
	}
	if !s.requireAdmin(w, r, caller) {
		return
	}
	var input userInput
	if err := decodeBody(body, &input); err != nil {
		writeValidation(w, r, err)
		return
	}
	if input.Email == nil {
		problem(w, r, http.StatusBadRequest, httpx.CodeValidationError, "field \"email\" is required")
		return
	}
	email := strings.ToLower(strings.TrimSpace(*input.Email))
	if len(email) > 254 || !emailPattern.MatchString(email) {
		problem(w, r, http.StatusBadRequest, httpx.CodeValidationError, "field \"email\" must be a valid address")
		return
	}
	if input.DisplayName == nil || strings.TrimSpace(*input.DisplayName) == "" || len(*input.DisplayName) > 100 {
		problem(w, r, http.StatusBadRequest, httpx.CodeValidationError, "field \"displayName\" must be between 1 and 100 characters")
		return
	}
	role, valid := domain.ParseRole(*input.Role)
	if input.Role == nil || !valid {
		problem(w, r, http.StatusBadRequest, httpx.CodeValidationError, "field \"role\" must be one of admin, editor, author")
		return
	}
	if input.Password == nil || len(*input.Password) < 12 || len(*input.Password) > 256 {
		problem(w, r, http.StatusBadRequest, httpx.CodeValidationError, "field \"credentials\" must be between 12 and 256 characters")
		return
	}
	hashed, err := auth.Hash(*input.Password, auth.DefaultParams)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	created, err := s.store.CreateUser(r.Context(), store.CreateUserInput{
		ID:           store.NewID(),
		Email:        email,
		DisplayName:  strings.TrimSpace(*input.DisplayName),
		Role:         role,
		PasswordHash: hashed,
		ActorID:      caller.User.ID,
		RequestID:    httpx.RequestID(r.Context()),
	})
	if err != nil {
		s.fail(w, r, err)
		return
	}
	w.Header().Set("Location", "/api/v1/users/"+created.ID)
	httpx.WriteJSON(w, http.StatusCreated, toUserJSON(created))
}

func (s *Server) handleSetUserActive(w http.ResponseWriter, r *http.Request) {
	body, ok := readBody(w, r)
	if !ok {
		return
	}
	caller, ok := s.requireAuth(w, r, true)
	if !ok {
		return
	}
	if !s.requireAdmin(w, r, caller) {
		return
	}
	id, err := parsePathID(r, "id")
	if err != nil {
		writeValidation(w, r, err)
		return
	}
	var input userActiveInput
	if err := decodeBody(body, &input); err != nil {
		writeValidation(w, r, err)
		return
	}
	if input.Active == nil {
		problem(w, r, http.StatusBadRequest, httpx.CodeValidationError, "field \"active\" is required")
		return
	}
	updated, err := s.store.SetUserActive(r.Context(), id, *input.Active, caller.User.ID, httpx.RequestID(r.Context()))
	if err != nil {
		s.fail(w, r, err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, toUserJSON(updated))
}
