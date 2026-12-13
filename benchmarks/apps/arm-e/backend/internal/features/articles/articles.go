// Package articles owns the authenticated article console: listing, creation,
// draft editing, workflow transitions and draft deletion.
package articles

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"

	"example.com/orangecode/arm-e/internal/platform"
	"example.com/orangecode/orangeserve"
)

// Article is the documented console article view.
type Article struct {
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

// ArticlePage is the paginated console article list.
type ArticlePage struct {
	Items    []Article `json:"items"`
	Total    int       `json:"total"`
	Page     int       `json:"page"`
	PageSize int       `json:"pageSize"`
}

// Workflow states from the frozen contract.
const (
	StatusDraft     = "draft"
	StatusInReview  = "in_review"
	StatusPublished = "published"
	StatusArchived  = "archived"
)

// Workflow actions from the frozen contract.
const (
	ActionSubmit  = "submit"
	ActionApprove = "approve"
	ActionReject  = "reject"
	ActionArchive = "archive"
)

const articleColumns = `id::text, title, slug, body, category_id::text, tags, author_id::text, status, version, created_at, updated_at, published_at`

type record struct {
	ID          string
	Title       string
	Slug        string
	Body        string
	CategoryID  string
	Tags        []string
	AuthorID    string
	Status      string
	Version     int
	CreatedAt   time.Time
	UpdatedAt   time.Time
	PublishedAt *time.Time
}

func scanRecord(scan func(...any) error) (record, error) {
	var stored record
	var tags []byte
	var publishedAt sql.NullTime
	if err := scan(&stored.ID, &stored.Title, &stored.Slug, &stored.Body, &stored.CategoryID, &tags, &stored.AuthorID,
		&stored.Status, &stored.Version, &stored.CreatedAt, &stored.UpdatedAt, &publishedAt); err != nil {
		return record{}, err
	}
	if len(tags) > 0 {
		if err := json.Unmarshal(tags, &stored.Tags); err != nil {
			return record{}, err
		}
	}
	if stored.Tags == nil {
		stored.Tags = []string{}
	}
	if publishedAt.Valid {
		value := publishedAt.Time
		stored.PublishedAt = &value
	}
	return stored, nil
}

func (stored record) view() Article {
	return Article{
		Title: stored.Title, Slug: stored.Slug, Body: stored.Body, CategoryID: stored.CategoryID,
		Tags: stored.Tags, ID: stored.ID, AuthorID: stored.AuthorID, Status: stored.Status,
		Version: stored.Version, CreatedAt: platform.FormatTime(stored.CreatedAt),
		UpdatedAt: platform.FormatTime(stored.UpdatedAt), PublishedAt: platform.FormatTimePtr(stored.PublishedAt),
	}
}

type listRequest struct {
	state      *platform.State
	Page       int
	PageSize   int
	Query      string
	CategoryID string
	Tag        string
	Status     string
	AuthorID   string
}

type getRequest struct {
	state *platform.State
	ID    string
}

type bodyInput struct {
	Title      string    `json:"title"`
	Slug       string    `json:"slug"`
	Body       string    `json:"body"`
	CategoryID string    `json:"categoryId"`
	Tags       *[]string `json:"tags"`
}

func (input bodyInput) tagList() []string {
	if input.Tags == nil {
		return nil
	}
	return *input.Tags
}

type createRequest struct {
	state *platform.State
	bodyInput
}

type updateRequest struct {
	state *platform.State
	ID    string
	Version int
	bodyInput
}

type deleteRequest struct {
	state *platform.State
	ID      string
	Version int
}

type transitionRequest struct {
	state *platform.State
	ID      string
	Version int
	Action  string
}

type transitionBody struct {
	Action string `json:"action"`
}

// Register installs the six console article operations.
func Register(registry *orangeserve.Registry, app *platform.App) error {
	login := app.RequireLogin()
	if err := orangeserve.Register(registry,
		orangeserve.Route{Method: http.MethodGet, Path: "/api/v1/articles"},
		orangeserve.Operation[listRequest, ArticlePage]{
			ID: "articles.list", Authorize: login,
			Bind: bindList,
			Execute: func(ctx context.Context, input listRequest) (ArticlePage, error) {
				return list(ctx, app, input)
			},
		},
	); err != nil {
		return err
	}
	if err := orangeserve.Register(registry,
		orangeserve.Route{Method: http.MethodPost, Path: "/api/v1/articles", SuccessStatus: http.StatusCreated},
		orangeserve.Operation[createRequest, Article]{
			ID: "articles.create", Authorize: login,
			Bind:     bindCreate(app),
			Validate: validateCreate,
			Execute: func(ctx context.Context, input createRequest) (Article, error) {
				return create(ctx, app, input)
			},
		},
	); err != nil {
		return err
	}
	if err := orangeserve.Register(registry,
		orangeserve.Route{Method: http.MethodGet, Path: "/api/v1/articles/{id}"},
		orangeserve.Operation[getRequest, Article]{
			ID: "articles.get", Authorize: login,
			Bind: bindGet(app),
			Execute: func(ctx context.Context, input getRequest) (Article, error) {
				return get(ctx, app, input)
			},
		},
	); err != nil {
		return err
	}
	if err := orangeserve.Register(registry,
		orangeserve.Route{Method: http.MethodPut, Path: "/api/v1/articles/{id}"},
		orangeserve.Operation[updateRequest, Article]{
			ID: "articles.update", Authorize: login,
			Bind:     bindUpdate(app),
			Validate: validateUpdate,
			Execute: func(ctx context.Context, input updateRequest) (Article, error) {
				return update(ctx, app, input)
			},
		},
	); err != nil {
		return err
	}
	if err := orangeserve.Register(registry,
		orangeserve.Route{Method: http.MethodDelete, Path: "/api/v1/articles/{id}", SuccessStatus: http.StatusNoContent},
		orangeserve.Operation[deleteRequest, struct{}]{
			ID: "articles.delete", Authorize: login,
			Bind: bindDelete(app),
			Execute: func(ctx context.Context, input deleteRequest) (struct{}, error) {
				return struct{}{}, remove(ctx, app, input)
			},
		},
	); err != nil {
		return err
	}
	return orangeserve.Register(registry,
		orangeserve.Route{Method: http.MethodPost, Path: "/api/v1/articles/{id}/transition"},
		orangeserve.Operation[transitionRequest, Article]{
			ID: "articles.transition", Authorize: login,
			Bind:     bindTransition(app),
			Validate: validateTransition,
			Execute: func(ctx context.Context, input transitionRequest) (Article, error) {
				return transition(ctx, app, input)
			},
		},
	)
}

// Bind performs parsing and the lookups that decide 404 and 428 before the
// field checks in Validate, so the documented error precedence is preserved.
func bindList(r *http.Request) (listRequest, error) {
	state := platform.StateOf(r.Context())
	page, pageSize, err := platform.Pagination(r.URL.Query())
	if err != nil {
		return listRequest{}, platform.Fail(state, platform.CodeValidation, err.Error())
	}
	values := r.URL.Query()
	request := listRequest{state: state, Page: page, PageSize: pageSize, Query: values.Get("q"),
		CategoryID: values.Get("categoryId"), Tag: values.Get("tag"), Status: values.Get("status")}
	if request.CategoryID != "" && !platform.ValidUUID(request.CategoryID) {
		return listRequest{}, platform.Fail(state, platform.CodeValidation, "categoryId must be a UUID")
	}
	switch request.Status {
	case "", StatusDraft, StatusInReview, StatusPublished, StatusArchived:
	default:
		return listRequest{}, platform.Fail(state, platform.CodeValidation, "status must be draft, in_review, published or archived")
	}
	if request.Tag != "" && !platform.ValidTag(request.Tag) {
		return listRequest{}, platform.Fail(state, platform.CodeValidation, "tag must match ^[a-z0-9][a-z0-9-]{0,39}$")
	}
	if state.Session.User.Role == platform.RoleAuthor {
		request.AuthorID = state.Session.User.ID
	}
	return request, nil
}

func bindCreate(app *platform.App) func(*http.Request) (createRequest, error) {
	return func(r *http.Request) (createRequest, error) {
		state := platform.StateOf(r.Context())
		input, err := orangeserve.JSONBody[bodyInput](r)
		if err != nil {
			return createRequest{}, err
		}
		if !platform.ValidUUID(input.CategoryID) {
			return createRequest{}, platform.Fail(state, platform.CodeValidation, "categoryId must be a UUID")
		}
		if err := requireCategory(r.Context(), app, state, input.CategoryID); err != nil {
			return createRequest{}, err
		}
		return createRequest{state: state, bodyInput: input}, nil
	}
}

func bindGet(app *platform.App) func(*http.Request) (getRequest, error) {
	return func(r *http.Request) (getRequest, error) {
		state := platform.StateOf(r.Context())
		id, err := pathID(state, r)
		if err != nil {
			return getRequest{}, err
		}
		if _, err := loadForCaller(r.Context(), app, state, id); err != nil {
			return getRequest{}, err
		}
		return getRequest{state: state, ID: id}, nil
	}
}

func bindUpdate(app *platform.App) func(*http.Request) (updateRequest, error) {
	return func(r *http.Request) (updateRequest, error) {
		state := platform.StateOf(r.Context())
		id, err := pathID(state, r)
		if err != nil {
			return updateRequest{}, err
		}
		if _, err := loadForCaller(r.Context(), app, state, id); err != nil {
			return updateRequest{}, err
		}
		version, err := requireVersion(state, r.Header.Get("If-Match"))
		if err != nil {
			return updateRequest{}, err
		}
		input, err := orangeserve.JSONBody[bodyInput](r)
		if err != nil {
			return updateRequest{}, err
		}
		if !platform.ValidUUID(input.CategoryID) {
			return updateRequest{}, platform.Fail(state, platform.CodeValidation, "categoryId must be a UUID")
		}
		if err := requireCategory(r.Context(), app, state, input.CategoryID); err != nil {
			return updateRequest{}, err
		}
		return updateRequest{state: state, ID: id, Version: version, bodyInput: input}, nil
	}
}

func bindDelete(app *platform.App) func(*http.Request) (deleteRequest, error) {
	return func(r *http.Request) (deleteRequest, error) {
		state := platform.StateOf(r.Context())
		id, err := pathID(state, r)
		if err != nil {
			return deleteRequest{}, err
		}
		if _, err := loadForCaller(r.Context(), app, state, id); err != nil {
			return deleteRequest{}, err
		}
		version, err := requireVersion(state, r.Header.Get("If-Match"))
		if err != nil {
			return deleteRequest{}, err
		}
		return deleteRequest{state: state, ID: id, Version: version}, nil
	}
}

func bindTransition(app *platform.App) func(*http.Request) (transitionRequest, error) {
	return func(r *http.Request) (transitionRequest, error) {
		state := platform.StateOf(r.Context())
		id, err := pathID(state, r)
		if err != nil {
			return transitionRequest{}, err
		}
		if _, err := loadForCaller(r.Context(), app, state, id); err != nil {
			return transitionRequest{}, err
		}
		version, err := requireVersion(state, r.Header.Get("If-Match"))
		if err != nil {
			return transitionRequest{}, err
		}
		body, err := orangeserve.JSONBody[transitionBody](r)
		if err != nil {
			return transitionRequest{}, err
		}
		return transitionRequest{state: state, ID: id, Version: version, Action: body.Action}, nil
	}
}

func validateCreate(input createRequest) error {
	return checkFields(input.state, input.bodyInput)
}

func validateUpdate(input updateRequest) error {
	return checkFields(input.state, input.bodyInput)
}

func validateTransition(input transitionRequest) error {
	switch input.Action {
	case ActionSubmit, ActionApprove, ActionReject, ActionArchive:
		return nil
	}
	return platform.Fail(input.state, platform.CodeValidation, "action must be submit, approve, reject or archive")
}

func checkFields(state *platform.State, input bodyInput) error {
	if !platform.ValidText(input.Title, 1, 160) {
		return platform.Fail(state, platform.CodeValidation, "title must hold 1 to 160 characters")
	}
	if !platform.ValidSlug(input.Slug) {
		return platform.Fail(state, platform.CodeValidation, "slug must be a lowercase slug of 1 to 120 characters")
	}
	if !platform.ValidText(input.Body, 1, 50000) {
		return platform.Fail(state, platform.CodeValidation, "body must hold 1 to 50000 characters")
	}
	if !platform.ValidUUID(input.CategoryID) {
		return platform.Fail(state, platform.CodeValidation, "categoryId must be a UUID")
	}
	if err := platform.ValidateTags(input.tagList()); err != nil {
		return platform.Fail(state, platform.CodeValidation, err.Error())
	}
	return nil
}

func pathID(state *platform.State, r *http.Request) (string, error) {
	id := r.PathValue("id")
	if !platform.ValidUUID(id) {
		return "", platform.Fail(state, platform.CodeValidation, "id must be a UUID")
	}
	return id, nil
}

func requireVersion(state *platform.State, header string) (int, error) {
	version, present, err := platform.ParseIfMatch(header)
	if err != nil {
		return 0, platform.Fail(state, platform.CodeValidation, err.Error())
	}
	if !present {
		return 0, platform.Fail(state, platform.CodePreconditionRequired, "If-Match with the current version is required")
	}
	return version, nil
}

func requireCategory(ctx context.Context, app *platform.App, state *platform.State, categoryID string) error {
	found := false
	if err := app.DB.QueryRowContext(ctx,
		`SELECT EXISTS (SELECT 1 FROM categories WHERE id = $1::uuid)`, categoryID).Scan(&found); err != nil {
		return err
	}
	if !found {
		return platform.Fail(state, platform.CodeNotFound, "the category does not exist")
	}
	return nil
}

// loadForCaller reads one article and applies the ownership rule: an author may
// only reach the own articles, so a foreign article is reported as missing.
func loadForCaller(ctx context.Context, app *platform.App, state *platform.State, id string) (record, error) {
	stored, err := readRecord(ctx, app, id)
	if errors.Is(err, sql.ErrNoRows) {
		return record{}, platform.Fail(state, platform.CodeNotFound, "the article does not exist")
	}
	if err != nil {
		return record{}, err
	}
	caller := state.Session.User
	if caller.Role == platform.RoleAuthor && stored.AuthorID != caller.ID {
		return record{}, platform.Fail(state, platform.CodeNotFound, "the article does not exist")
	}
	return stored, nil
}

func readRecord(ctx context.Context, app *platform.App, id string) (record, error) {
	row := app.DB.QueryRowContext(ctx, `SELECT `+articleColumns+` FROM articles WHERE id = $1::uuid`, id)
	return scanRecord(row.Scan)
}

func list(ctx context.Context, app *platform.App, input listRequest) (ArticlePage, error) {
	page := ArticlePage{Items: []Article{}, Page: input.Page, PageSize: input.PageSize}
	where := []string{}
	args := []any{}
	add := func(condition string, value any) {
		args = append(args, value)
		where = append(where, fmt.Sprintf(condition, len(args)))
	}
	if input.AuthorID != "" {
		add("a.author_id = $%d::uuid", input.AuthorID)
	}
	if input.Status != "" {
		add("a.status = $%d", input.Status)
	}
	if input.CategoryID != "" {
		add("a.category_id = $%d::uuid", input.CategoryID)
	}
	if input.Tag != "" {
		add("jsonb_exists(a.tags, $%d)", input.Tag)
	}
	if input.Query != "" {
		args = append(args, input.Query)
		position := len(args)
		where = append(where, fmt.Sprintf("(strpos(lower(a.title), lower($%d)) > 0 OR strpos(lower(a.body), lower($%d)) > 0)", position, position))
	}
	clause := ""
	if len(where) > 0 {
		clause = " WHERE " + strings.Join(where, " AND ")
	}
	if err := app.DB.QueryRowContext(ctx, `SELECT count(*)::int FROM articles a`+clause, args...).Scan(&page.Total); err != nil {
		return page, err
	}
	args = append(args, input.PageSize, (input.Page-1)*input.PageSize)
	rows, err := app.DB.QueryContext(ctx,
		`SELECT `+articleColumns+` FROM articles a`+clause+
			fmt.Sprintf(" ORDER BY a.updated_at DESC, a.id ASC LIMIT $%d OFFSET $%d", len(args)-1, len(args)), args...)
	if err != nil {
		return page, err
	}
	defer func() { _ = rows.Close() }()
	for rows.Next() {
		stored, err := scanRecord(rows.Scan)
		if err != nil {
			return page, err
		}
		page.Items = append(page.Items, stored.view())
	}
	return page, rows.Err()
}

func get(ctx context.Context, app *platform.App, input getRequest) (Article, error) {
	stored, err := loadForCaller(ctx, app, input.state, input.ID)
	if err != nil {
		return Article{}, err
	}
	setETag(input.state, stored.Version)
	return stored.view(), nil
}

func create(ctx context.Context, app *platform.App, input createRequest) (Article, error) {
	state := input.state
	now := app.Now()
	stored := record{
		ID: platform.NewID(), Title: input.Title, Slug: input.Slug, Body: input.Body,
		CategoryID: input.CategoryID, Tags: input.tagList(), AuthorID: state.Session.User.ID,
		Status: StatusDraft, Version: 1, CreatedAt: now, UpdatedAt: now,
	}
	if stored.Tags == nil {
		stored.Tags = []string{}
	}
	encodedTags, err := json.Marshal(stored.Tags)
	if err != nil {
		return Article{}, err
	}
	err = platform.InTx(ctx, app.DB, func(tx *sql.Tx) error {
		if _, err := tx.ExecContext(ctx,
			`INSERT INTO articles (id, title, slug, body, category_id, tags, author_id, status, version, created_at, updated_at, published_at)
			 VALUES ($1::uuid, $2, $3, $4, $5::uuid, $6::jsonb, $7::uuid, $8, $9, $10, $11, NULL)`,
			stored.ID, stored.Title, stored.Slug, stored.Body, stored.CategoryID, string(encodedTags),
			stored.AuthorID, stored.Status, stored.Version, stored.CreatedAt, stored.UpdatedAt); err != nil {
			if platform.IsUniqueViolation(err) {
				return platform.Fail(state, platform.CodeSlugConflict, "the slug is already used by another article")
			}
			if platform.IsForeignKeyViolation(err) {
				return platform.Fail(state, platform.CodeNotFound, "the category does not exist")
			}
			return err
		}
		return platform.WriteAudit(ctx, tx, stored.AuthorID, platform.ActionArticleCreate, platform.TargetArticle,
			stored.ID, now, map[string]any{"slug": stored.Slug, "status": stored.Status})
	})
	if err != nil {
		return Article{}, err
	}
	setETag(state, stored.Version)
	return stored.view(), nil
}

func update(ctx context.Context, app *platform.App, input updateRequest) (Article, error) {
	state := input.state
	existing, err := loadForCaller(ctx, app, state, input.ID)
	if err != nil {
		return Article{}, err
	}
	if existing.Status != StatusDraft {
		return Article{}, platform.Fail(state, platform.CodeArticleNotEditable, "only a draft article can be edited")
	}
	encodedTags, err := json.Marshal(input.tagList())
	if err != nil {
		return Article{}, err
	}
	now := app.Now()
	var stored record
	err = platform.InTx(ctx, app.DB, func(tx *sql.Tx) error {
		row := tx.QueryRowContext(ctx,
			`UPDATE articles SET title = $3, slug = $4, body = $5, category_id = $6::uuid, tags = $7::jsonb,
			 version = version + 1, updated_at = $8
			 WHERE id = $1::uuid AND version = $2
			 RETURNING `+articleColumns,
			input.ID, input.Version, input.Title, input.Slug, input.Body, input.CategoryID, string(encodedTags), now)
		updated, err := scanRecord(row.Scan)
		if errors.Is(err, sql.ErrNoRows) {
			current, readErr := readRecordTx(ctx, tx, input.ID)
			if errors.Is(readErr, sql.ErrNoRows) {
				return platform.Fail(state, platform.CodeNotFound, "the article does not exist")
			}
			if readErr != nil {
				return readErr
			}
			_ = current
			return platform.Fail(state, platform.CodeVersionConflict, "the article version changed; reload and retry")
		}
		if err != nil {
			if platform.IsUniqueViolation(err) {
				return platform.Fail(state, platform.CodeSlugConflict, "the slug is already used by another article")
			}
			if platform.IsForeignKeyViolation(err) {
				return platform.Fail(state, platform.CodeNotFound, "the category does not exist")
			}
			return err
		}
		stored = updated
		return platform.WriteAudit(ctx, tx, state.Session.User.ID, platform.ActionArticleUpdate, platform.TargetArticle,
			stored.ID, now, map[string]any{"slug": stored.Slug, "version": stored.Version})
	})
	if err != nil {
		return Article{}, err
	}
	setETag(state, stored.Version)
	return stored.view(), nil
}

func readRecordTx(ctx context.Context, tx *sql.Tx, id string) (record, error) {
	row := tx.QueryRowContext(ctx, `SELECT `+articleColumns+` FROM articles WHERE id = $1::uuid`, id)
	return scanRecord(row.Scan)
}

func remove(ctx context.Context, app *platform.App, input deleteRequest) error {
	state := input.state
	existing, err := loadForCaller(ctx, app, state, input.ID)
	if err != nil {
		return err
	}
	if existing.Status != StatusDraft {
		return platform.Fail(state, platform.CodeArticleNotEditable, "only a draft article can be deleted")
	}
	return platform.InTx(ctx, app.DB, func(tx *sql.Tx) error {
		result, err := tx.ExecContext(ctx, `DELETE FROM articles WHERE id = $1::uuid AND version = $2`, input.ID, input.Version)
		if err != nil {
			return err
		}
		affected, err := result.RowsAffected()
		if err != nil {
			return err
		}
		if affected == 0 {
			return platform.Fail(state, platform.CodeVersionConflict, "the article version changed; reload and retry")
		}
		return platform.WriteAudit(ctx, tx, state.Session.User.ID, platform.ActionArticleDelete, platform.TargetArticle,
			input.ID, app.Now(), map[string]any{"slug": existing.Slug, "version": input.Version})
	})
}

func transition(ctx context.Context, app *platform.App, input transitionRequest) (Article, error) {
	state := input.state
	existing, err := loadForCaller(ctx, app, state, input.ID)
	if err != nil {
		return Article{}, err
	}
	caller := state.Session.User
	moderator := caller.Role == platform.RoleEditor || caller.Role == platform.RoleAdmin
	next, auditAction, publishedAt, err := nextState(state, existing, input.Action, moderator, app.Now())
	if err != nil {
		return Article{}, err
	}
	now := app.Now()
	var stored record
	err = platform.InTx(ctx, app.DB, func(tx *sql.Tx) error {
		row := tx.QueryRowContext(ctx,
			`UPDATE articles SET status = $3, version = version + 1, updated_at = $4,
			 published_at = COALESCE($5, published_at)
			 WHERE id = $1::uuid AND version = $2
			 RETURNING `+articleColumns,
			input.ID, input.Version, next, now, publishedAt)
		updated, scanErr := scanRecord(row.Scan)
		if errors.Is(scanErr, sql.ErrNoRows) {
			return platform.Fail(state, platform.CodeVersionConflict, "the article version changed; reload and retry")
		}
		if scanErr != nil {
			return scanErr
		}
		stored = updated
		return platform.WriteAudit(ctx, tx, caller.ID, auditAction, platform.TargetArticle, stored.ID, now,
			map[string]any{"from": existing.Status, "to": next, "version": stored.Version})
	})
	if err != nil {
		return Article{}, err
	}
	setETag(state, stored.Version)
	return stored.view(), nil
}

// nextState applies the role and state machine before any write.
func nextState(state *platform.State, existing record, action string, moderator bool, now time.Time) (string, string, *time.Time, error) {
	switch action {
	case ActionSubmit:
		if existing.Status != StatusDraft {
			return "", "", nil, platform.Fail(state, platform.CodeInvalidStateTransition, "submit requires a draft article")
		}
		return StatusInReview, platform.ActionArticleSubmit, nil, nil
	case ActionApprove, ActionReject, ActionArchive:
		if !moderator {
			return "", "", nil, platform.Fail(state, platform.CodeForbidden, "only an editor or administrator can review articles")
		}
		switch action {
		case ActionApprove:
			if existing.Status != StatusInReview {
				return "", "", nil, platform.Fail(state, platform.CodeInvalidStateTransition, "approve requires an article in review")
			}
			published := now
			return StatusPublished, platform.ActionArticleApprove, &published, nil
		case ActionReject:
			if existing.Status != StatusInReview {
				return "", "", nil, platform.Fail(state, platform.CodeInvalidStateTransition, "reject requires an article in review")
			}
			return StatusDraft, platform.ActionArticleReject, nil, nil
		default:
			if existing.Status != StatusPublished {
				return "", "", nil, platform.Fail(state, platform.CodeInvalidStateTransition, "archive requires a published article")
			}
			return StatusArchived, platform.ActionArticleArchive, nil, nil
		}
	}
	return "", "", nil, platform.Fail(state, platform.CodeValidation, "action must be submit, approve, reject or archive")
}

func setETag(state *platform.State, version int) {
	state.SetHeader("ETag", `"`+strconv.Itoa(version)+`"`)
}
