// Package public owns the anonymous article catalog and its category list.
package public

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"

	"example.com/orangecode/arm-e/internal/platform"
	"example.com/orangecode/orangeserve"
)

// Article is the documented public article view. It carries no private field.
type Article struct {
	Title       string   `json:"title"`
	Slug        string   `json:"slug"`
	Body        string   `json:"body"`
	CategoryID  string   `json:"categoryId"`
	Tags        []string `json:"tags"`
	ID          string   `json:"id"`
	PublishedAt string   `json:"publishedAt"`
}

// ArticlePage is the paginated public article list.
type ArticlePage struct {
	Items    []Article `json:"items"`
	Total    int       `json:"total"`
	Page     int       `json:"page"`
	PageSize int       `json:"pageSize"`
}

// Category is the documented category view.
type Category struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	Slug string `json:"slug"`
}

// CategoryPage is the paginated category list.
type CategoryPage struct {
	Items    []Category `json:"items"`
	Total    int        `json:"total"`
	Page     int        `json:"page"`
	PageSize int        `json:"pageSize"`
}

type listRequest struct {
	Page       int
	PageSize   int
	Query      string
	CategoryID string
	Tag        string
}

type detailRequest struct {
	Slug string
}

type categoryListRequest struct {
	Page     int
	PageSize int
}

// Register installs the probes and the three anonymous read operations.
func Register(registry *orangeserve.Registry, app *platform.App) error {
	if err := RegisterHealth(registry, app); err != nil {
		return err
	}
	if err := orangeserve.Register(registry,
		orangeserve.Route{Method: http.MethodGet, Path: "/api/v1/public/articles", Public: true},
		orangeserve.Operation[listRequest, ArticlePage]{
			ID:   "public.articles.list",
			Bind: bindList,
			Execute: func(ctx context.Context, input listRequest) (ArticlePage, error) {
				return list(ctx, app, input)
			},
		},
	); err != nil {
		return err
	}
	if err := orangeserve.Register(registry,
		orangeserve.Route{Method: http.MethodGet, Path: "/api/v1/public/articles/{slug}", Public: true},
		orangeserve.Operation[detailRequest, Article]{
			ID:   "public.articles.get",
			Bind: bindDetail,
			Execute: func(ctx context.Context, input detailRequest) (Article, error) {
				return detail(ctx, app, input)
			},
		},
	); err != nil {
		return err
	}
	return orangeserve.Register(registry,
		orangeserve.Route{Method: http.MethodGet, Path: "/api/v1/public/categories", Public: true},
		orangeserve.Operation[categoryListRequest, CategoryPage]{
			ID:   "public.categories.list",
			Bind: bindCategoryList,
			Execute: func(ctx context.Context, input categoryListRequest) (CategoryPage, error) {
				return listCategories(ctx, app, input)
			},
		},
	)
}

func bindList(r *http.Request) (listRequest, error) {
	state := platform.StateOf(r.Context())
	page, pageSize, err := platform.Pagination(r.URL.Query())
	if err != nil {
		return listRequest{}, platform.Fail(state, platform.CodeValidation, err.Error())
	}
	values := r.URL.Query()
	request := listRequest{Page: page, PageSize: pageSize, Query: values.Get("q"),
		CategoryID: values.Get("categoryId"), Tag: values.Get("tag")}
	if request.CategoryID != "" && !platform.ValidUUID(request.CategoryID) {
		return listRequest{}, platform.Fail(state, platform.CodeValidation, "categoryId must be a UUID")
	}
	if request.Tag != "" && !platform.ValidTag(request.Tag) {
		return listRequest{}, platform.Fail(state, platform.CodeValidation, "tag must match ^[a-z0-9][a-z0-9-]{0,39}$")
	}
	return request, nil
}

func bindDetail(r *http.Request) (detailRequest, error) {
	state := platform.StateOf(r.Context())
	slug := r.PathValue("slug")
	if slug == "" {
		return detailRequest{}, platform.Fail(state, platform.CodeValidation, "slug is required")
	}
	return detailRequest{Slug: slug}, nil
}

func bindCategoryList(r *http.Request) (categoryListRequest, error) {
	state := platform.StateOf(r.Context())
	page, pageSize, err := platform.Pagination(r.URL.Query())
	if err != nil {
		return categoryListRequest{}, platform.Fail(state, platform.CodeValidation, err.Error())
	}
	return categoryListRequest{Page: page, PageSize: pageSize}, nil
}

// list returns only published articles ordered by publishedAt and then id.
func list(ctx context.Context, app *platform.App, input listRequest) (ArticlePage, error) {
	page := ArticlePage{Items: []Article{}, Page: input.Page, PageSize: input.PageSize}
	where := []string{"a.status = 'published'"}
	args := []any{}
	if input.CategoryID != "" {
		args = append(args, input.CategoryID)
		where = append(where, fmt.Sprintf("a.category_id = $%d::uuid", len(args)))
	}
	if input.Tag != "" {
		args = append(args, input.Tag)
		where = append(where, fmt.Sprintf("jsonb_exists(a.tags, $%d)", len(args)))
	}
	if input.Query != "" {
		args = append(args, input.Query)
		position := len(args)
		where = append(where, fmt.Sprintf("(strpos(lower(a.title), lower($%d)) > 0 OR strpos(lower(a.body), lower($%d)) > 0)", position, position))
	}
	clause := " WHERE " + strings.Join(where, " AND ")
	if err := app.DB.QueryRowContext(ctx, `SELECT count(*)::int FROM articles a`+clause, args...).Scan(&page.Total); err != nil {
		return page, err
	}
	args = append(args, input.PageSize, (input.Page-1)*input.PageSize)
	rows, err := app.DB.QueryContext(ctx,
		`SELECT id::text, title, slug, body, category_id::text, tags, published_at FROM articles a`+clause+
			fmt.Sprintf(" ORDER BY a.published_at DESC, a.id ASC LIMIT $%d OFFSET $%d", len(args)-1, len(args)), args...)
	if err != nil {
		return page, err
	}
	defer func() { _ = rows.Close() }()
	for rows.Next() {
		item, err := scanArticle(rows.Scan)
		if err != nil {
			return page, err
		}
		page.Items = append(page.Items, item)
	}
	return page, rows.Err()
}

func scanArticle(scan func(...any) error) (Article, error) {
	item := Article{}
	var tags []byte
	var publishedAt sql.NullTime
	if err := scan(&item.ID, &item.Title, &item.Slug, &item.Body, &item.CategoryID, &tags, &publishedAt); err != nil {
		return Article{}, err
	}
	if len(tags) > 0 {
		if err := json.Unmarshal(tags, &item.Tags); err != nil {
			return Article{}, err
		}
	}
	if item.Tags == nil {
		item.Tags = []string{}
	}
	item.PublishedAt = platform.FormatTime(publishedAt.Time)
	// Public content is escaped so stored raw HTML can never become markup.
	item.Title = platform.EscapeHTML(item.Title)
	item.Body = platform.EscapeHTML(item.Body)
	return item, nil
}

// detail returns one published article or reports it as missing. Draft,
// in-review and archived articles are never public.
func detail(ctx context.Context, app *platform.App, input detailRequest) (Article, error) {
	state := platform.StateOf(ctx)
	row := app.DB.QueryRowContext(ctx,
		`SELECT id::text, title, slug, body, category_id::text, tags, published_at
		 FROM articles WHERE slug = $1 AND status = 'published'`, input.Slug)
	item, err := scanArticle(row.Scan)
	if errors.Is(err, sql.ErrNoRows) {
		return Article{}, platform.Fail(state, platform.CodeNotFound, "the article does not exist")
	}
	if err != nil {
		return Article{}, err
	}
	return item, nil
}

func listCategories(ctx context.Context, app *platform.App, input categoryListRequest) (CategoryPage, error) {
	page := CategoryPage{Items: []Category{}, Page: input.Page, PageSize: input.PageSize}
	if err := app.DB.QueryRowContext(ctx, `SELECT count(*)::int FROM categories`).Scan(&page.Total); err != nil {
		return page, err
	}
	rows, err := app.DB.QueryContext(ctx,
		`SELECT id::text, name, slug FROM categories ORDER BY name ASC, id ASC LIMIT $1 OFFSET $2`,
		input.PageSize, (input.Page-1)*input.PageSize)
	if err != nil {
		return page, err
	}
	defer func() { _ = rows.Close() }()
	for rows.Next() {
		category := Category{}
		if err := rows.Scan(&category.ID, &category.Name, &category.Slug); err != nil {
			return page, err
		}
		page.Items = append(page.Items, category)
	}
	return page, rows.Err()
}
