package api

import (
	"errors"
	"net/http"
	"strconv"

	"github.com/orangecms/arm-b/backend/internal/domain"
	"github.com/orangecms/arm-b/backend/internal/httpx"
	"github.com/orangecms/arm-b/backend/internal/store"
)

// Wire shapes. Key sets are frozen by cms.openapi.json; no extra keys allowed.

type userJSON struct {
	ID          string `json:"id"`
	Email       string `json:"email"`
	DisplayName string `json:"displayName"`
	Role        string `json:"role"`
	Active      bool   `json:"active"`
	CreatedAt   string `json:"createdAt"`
}

type sessionJSON struct {
	User      userJSON `json:"user"`
	CSRFToken string   `json:"csrfToken"`
}

type articleJSON struct {
	Title       string   `json:"title"`
	Slug        string   `json:"slug"`
	Body        string   `json:"body"`
	CategoryID  string   `json:"categoryId"`
	Tags        []string `json:"tags"`
	ID          string   `json:"id"`
	AuthorID    string   `json:"authorId"`
	Status      string   `json:"status"`
	Version     int      `json:"version"`
	CreatedAt   string   `json:"createdAt"`
	UpdatedAt   string   `json:"updatedAt"`
	PublishedAt *string  `json:"publishedAt"`
}

type publicArticleJSON struct {
	Title       string   `json:"title"`
	Slug        string   `json:"slug"`
	Body        string   `json:"body"`
	CategoryID  string   `json:"categoryId"`
	Tags        []string `json:"tags"`
	ID          string   `json:"id"`
	PublishedAt string   `json:"publishedAt"`
}

type categoryJSON struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	Slug string `json:"slug"`
}

type auditJSON struct {
	ID         string         `json:"id"`
	ActorID    string         `json:"actorId"`
	Action     string         `json:"action"`
	TargetType string         `json:"targetType"`
	TargetID   string         `json:"targetId"`
	Timestamp  string         `json:"timestamp"`
	RequestID  string         `json:"requestId"`
	Details    map[string]any `json:"details"`
}

type revisionJSON struct {
	Version    int      `json:"version"`
	Title      string   `json:"title"`
	Slug       string   `json:"slug"`
	Body       string   `json:"body"`
	CategoryID string   `json:"categoryId"`
	Tags       []string `json:"tags"`
	Status     string   `json:"status"`
	CreatedAt  string   `json:"createdAt"`
}

type pageJSON struct {
	Items    any `json:"items"`
	Total    int `json:"total"`
	Page     int `json:"page"`
	PageSize int `json:"pageSize"`
}

func toUserJSON(user domain.User) userJSON {
	return userJSON{
		ID:          user.ID,
		Email:       user.Email,
		DisplayName: user.DisplayName,
		Role:        string(user.Role),
		Active:      user.Active,
		CreatedAt:   httpx.FormatTime(user.CreatedAt),
	}
}

func toArticleJSON(article domain.Article) articleJSON {
	tags := article.Tags
	if tags == nil {
		tags = []string{}
	}
	return articleJSON{
		Title:       article.Title,
		Slug:        article.Slug,
		Body:        article.Body,
		CategoryID:  article.CategoryID,
		Tags:        tags,
		ID:          article.ID,
		AuthorID:    article.AuthorID,
		Status:      article.Status,
		Version:     article.Version,
		CreatedAt:   httpx.FormatTime(article.CreatedAt),
		UpdatedAt:   httpx.FormatTime(article.UpdatedAt),
		PublishedAt: httpx.FormatOptionalTime(article.PublishedAt),
	}
}

// toPublicArticleJSON projects the anonymous view. Raw HTML is escaped so the
// public endpoint can never serve active markup.
func toPublicArticleJSON(article domain.Article) publicArticleJSON {
	tags := make([]string, 0, len(article.Tags))
	for _, tag := range article.Tags {
		tags = append(tags, httpx.EscapeHTML(tag))
	}
	publishedAt := ""
	if article.PublishedAt != nil {
		publishedAt = httpx.FormatTime(*article.PublishedAt)
	}
	return publicArticleJSON{
		Title:       httpx.EscapeHTML(article.Title),
		Slug:        article.Slug,
		Body:        httpx.EscapeHTML(article.Body),
		CategoryID:  article.CategoryID,
		Tags:        tags,
		ID:          article.ID,
		PublishedAt: publishedAt,
	}
}

func toCategoryJSON(category domain.Category) categoryJSON {
	return categoryJSON{ID: category.ID, Name: category.Name, Slug: category.Slug}
}

func toAuditJSON(event domain.AuditEvent) auditJSON {
	details := event.Details
	if details == nil {
		details = map[string]any{}
	}
	return auditJSON{
		ID:         event.ID,
		ActorID:    event.ActorID,
		Action:     event.Action,
		TargetType: event.TargetType,
		TargetID:   event.TargetID,
		Timestamp:  httpx.FormatTime(event.Timestamp),
		RequestID:  event.RequestID,
		Details:    details,
	}
}

func toRevisionJSON(revision domain.Revision) revisionJSON {
	tags := revision.Tags
	if tags == nil {
		tags = []string{}
	}
	return revisionJSON{
		Version:    revision.Version,
		Title:      revision.Title,
		Slug:       revision.Slug,
		Body:       revision.Body,
		CategoryID: revision.CategoryID,
		Tags:       tags,
		Status:     revision.Status,
		CreatedAt:  httpx.FormatTime(revision.CreatedAt),
	}
}

// etagFor renders the strong ETag of an article version.
func etagFor(version int) string { return "\"" + strconv.Itoa(version) + "\"" }

// fail maps a store sentinel error to the frozen problem contract. Internal
// errors are logged with the request identifier and never serialised.
func (s *Server) fail(w http.ResponseWriter, r *http.Request, err error) {
	switch {
	case errors.Is(err, store.ErrNotFound):
		problem(w, r, http.StatusNotFound, httpx.CodeNotFound, "")
	case errors.Is(err, store.ErrSlugConflict):
		problem(w, r, http.StatusConflict, httpx.CodeSlugConflict, "slug is already in use")
	case errors.Is(err, store.ErrEmailConflict):
		problem(w, r, http.StatusConflict, httpx.CodeEmailConflict, "email is already registered")
	case errors.Is(err, store.ErrCategoryInUse):
		problem(w, r, http.StatusConflict, httpx.CodeCategoryInUse, "category still contains articles")
	case errors.Is(err, store.ErrVersionConflict):
		problem(w, r, http.StatusConflict, httpx.CodeVersionConflict, "the article changed since it was read")
	case errors.Is(err, store.ErrArticleNotEdited):
		problem(w, r, http.StatusConflict, httpx.CodeArticleNotEditable, "only drafts can be changed")
	case errors.Is(err, store.ErrInvalidState):
		problem(w, r, http.StatusConflict, httpx.CodeInvalidTransition, "the action is not allowed from the current status")
	case errors.Is(err, store.ErrSelfDisable):
		problem(w, r, http.StatusConflict, httpx.CodeSelfDisable, "an administrator cannot disable their own account")
	case errors.Is(err, store.ErrLastAdmin):
		problem(w, r, http.StatusConflict, httpx.CodeLastAdmin, "the last active administrator must stay active")
	default:
		s.logger.Error("request failed",
			"request_id", httpx.RequestID(r.Context()),
			"method", r.Method,
			"path", r.URL.Path,
			"error", err,
		)
		problem(w, r, http.StatusInternalServerError, httpx.CodeInternalError, "")
	}
}

// handleNotFound answers unknown routes with the problem envelope.
func (s *Server) handleNotFound(w http.ResponseWriter, r *http.Request) {
	problem(w, r, http.StatusNotFound, httpx.CodeNotFound, "no route matches this request")
}

// handleLive reports process health.
func (s *Server) handleLive(w http.ResponseWriter, r *http.Request) {
	httpx.WriteJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}

// handleReady reports database readiness.
func (s *Server) handleReady(w http.ResponseWriter, r *http.Request) {
	if s.pinger == nil {
		problem(w, r, http.StatusServiceUnavailable, httpx.CodeServiceUnavailable, "database is not configured")
		return
	}
	if err := s.pinger.Ping(r.Context()); err != nil {
		s.logger.Error("readiness probe failed",
			"request_id", httpx.RequestID(r.Context()),
			"error", err,
		)
		problem(w, r, http.StatusServiceUnavailable, httpx.CodeServiceUnavailable, "database is unreachable")
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}
