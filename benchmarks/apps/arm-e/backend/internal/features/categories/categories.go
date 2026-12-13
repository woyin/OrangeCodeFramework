// Package categories owns category read and management.
package categories

import (
	"context"
	"database/sql"
	"net/http"

	"example.com/orangecode/arm-e/internal/platform"
	"example.com/orangecode/orangeserve"
)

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
	Page     int
	PageSize int
}

type writeBody struct {
	Name string `json:"name"`
	Slug string `json:"slug"`
}

type updateRequest struct {
	ID   string
	Name string
	Slug string
}

type deleteRequest struct {
	ID string
}

// Register installs the category operations.
func Register(registry *orangeserve.Registry, app *platform.App) error {
	manager := app.Require(platform.RoleEditor, platform.RoleAdmin)
	if err := orangeserve.Register(registry,
		orangeserve.Route{Method: http.MethodGet, Path: "/api/v1/categories"},
		orangeserve.Operation[listRequest, CategoryPage]{
			ID: "categories.list", Authorize: app.RequireLogin(),
			Bind: bindList,
			Execute: func(ctx context.Context, input listRequest) (CategoryPage, error) {
				return list(ctx, app, input)
			},
		},
	); err != nil {
		return err
	}
	if err := orangeserve.Register(registry,
		orangeserve.Route{Method: http.MethodPost, Path: "/api/v1/categories", SuccessStatus: http.StatusCreated},
		orangeserve.Operation[writeBody, Category]{
			ID: "categories.create", Authorize: manager,
			Bind: bindWrite,
			Execute: func(ctx context.Context, input writeBody) (Category, error) {
				return create(ctx, app, input)
			},
		},
	); err != nil {
		return err
	}
	if err := orangeserve.Register(registry,
		orangeserve.Route{Method: http.MethodPut, Path: "/api/v1/categories/{id}"},
		orangeserve.Operation[updateRequest, Category]{
			ID: "categories.update", Authorize: manager,
			Bind: bindUpdate,
			Execute: func(ctx context.Context, input updateRequest) (Category, error) {
				return update(ctx, app, input)
			},
		},
	); err != nil {
		return err
	}
	return orangeserve.Register(registry,
		orangeserve.Route{Method: http.MethodDelete, Path: "/api/v1/categories/{id}", SuccessStatus: http.StatusNoContent},
		orangeserve.Operation[deleteRequest, struct{}]{
			ID: "categories.delete", Authorize: manager,
			Bind: bindDelete,
			Execute: func(ctx context.Context, input deleteRequest) (struct{}, error) {
				return struct{}{}, remove(ctx, app, input)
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
	return listRequest{Page: page, PageSize: pageSize}, nil
}

func bindWrite(r *http.Request) (writeBody, error) {
	state := platform.StateOf(r.Context())
	body, err := orangeserve.JSONBody[writeBody](r)
	if err != nil {
		return writeBody{}, err
	}
	if err := checkFields(state, body.Name, body.Slug); err != nil {
		return writeBody{}, err
	}
	return body, nil
}

func bindUpdate(r *http.Request) (updateRequest, error) {
	state := platform.StateOf(r.Context())
	id := r.PathValue("id")
	if !platform.ValidUUID(id) {
		return updateRequest{}, platform.Fail(state, platform.CodeValidation, "id must be a UUID")
	}
	body, err := orangeserve.JSONBody[writeBody](r)
	if err != nil {
		return updateRequest{}, err
	}
	if err := checkFields(state, body.Name, body.Slug); err != nil {
		return updateRequest{}, err
	}
	return updateRequest{ID: id, Name: body.Name, Slug: body.Slug}, nil
}

func bindDelete(r *http.Request) (deleteRequest, error) {
	state := platform.StateOf(r.Context())
	id := r.PathValue("id")
	if !platform.ValidUUID(id) {
		return deleteRequest{}, platform.Fail(state, platform.CodeValidation, "id must be a UUID")
	}
	return deleteRequest{ID: id}, nil
}

func checkFields(state *platform.State, name, slug string) error {
	if !platform.ValidText(name, 1, 100) {
		return platform.Fail(state, platform.CodeValidation, "name must hold 1 to 100 characters")
	}
	if !platform.ValidSlug(slug) {
		return platform.Fail(state, platform.CodeValidation, "slug must be a lowercase slug of 1 to 120 characters")
	}
	return nil
}

// list returns categories ordered by name and then id. Both columns use the C
// collation, so the order matches the byte order of the stored values.
func list(ctx context.Context, app *platform.App, input listRequest) (CategoryPage, error) {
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

func create(ctx context.Context, app *platform.App, input writeBody) (Category, error) {
	state := platform.StateOf(ctx)
	category := Category{ID: platform.NewID(), Name: input.Name, Slug: input.Slug}
	err := platform.InTx(ctx, app.DB, func(tx *sql.Tx) error {
		if _, err := tx.ExecContext(ctx,
			`INSERT INTO categories (id, name, slug) VALUES ($1::uuid, $2, $3)`,
			category.ID, category.Name, category.Slug); err != nil {
			if platform.IsUniqueViolation(err) {
				return platform.Fail(state, platform.CodeSlugConflict, "the slug is already used by another category")
			}
			return err
		}
		return platform.WriteAudit(ctx, tx, state.Session.User.ID, platform.ActionCategoryCreate, platform.TargetCategory,
			category.ID, app.Now(), map[string]any{"name": category.Name, "slug": category.Slug})
	})
	if err != nil {
		return Category{}, err
	}
	return category, nil
}

func update(ctx context.Context, app *platform.App, input updateRequest) (Category, error) {
	state := platform.StateOf(ctx)
	category := Category{ID: input.ID, Name: input.Name, Slug: input.Slug}
	err := platform.InTx(ctx, app.DB, func(tx *sql.Tx) error {
		result, err := tx.ExecContext(ctx,
			`UPDATE categories SET name = $2, slug = $3 WHERE id = $1::uuid`, category.ID, category.Name, category.Slug)
		if err != nil {
			if platform.IsUniqueViolation(err) {
				return platform.Fail(state, platform.CodeSlugConflict, "the slug is already used by another category")
			}
			return err
		}
		affected, err := result.RowsAffected()
		if err != nil {
			return err
		}
		if affected == 0 {
			return platform.Fail(state, platform.CodeNotFound, "the category does not exist")
		}
		return platform.WriteAudit(ctx, tx, state.Session.User.ID, platform.ActionCategoryUpdate, platform.TargetCategory,
			category.ID, app.Now(), map[string]any{"name": category.Name, "slug": category.Slug})
	})
	if err != nil {
		return Category{}, err
	}
	return category, nil
}

func remove(ctx context.Context, app *platform.App, input deleteRequest) error {
	state := platform.StateOf(ctx)
	return platform.InTx(ctx, app.DB, func(tx *sql.Tx) error {
		inUse := false
		if err := tx.QueryRowContext(ctx,
			`SELECT EXISTS (SELECT 1 FROM articles WHERE category_id = $1::uuid)`, input.ID).Scan(&inUse); err != nil {
			return err
		}
		if inUse {
			return platform.Fail(state, platform.CodeCategoryInUse, "the category still holds articles")
		}
		result, err := tx.ExecContext(ctx, `DELETE FROM categories WHERE id = $1::uuid`, input.ID)
		if err != nil {
			if platform.IsForeignKeyViolation(err) {
				return platform.Fail(state, platform.CodeCategoryInUse, "the category still holds articles")
			}
			return err
		}
		affected, err := result.RowsAffected()
		if err != nil {
			return err
		}
		if affected == 0 {
			return platform.Fail(state, platform.CodeNotFound, "the category does not exist")
		}
		return platform.WriteAudit(ctx, tx, state.Session.User.ID, platform.ActionCategoryDelete, platform.TargetCategory,
			input.ID, app.Now(), nil)
	})
}
