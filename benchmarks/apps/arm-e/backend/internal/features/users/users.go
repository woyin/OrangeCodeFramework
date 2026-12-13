// Package users owns administrative user read, create and activation.
package users

import (
	"context"
	"database/sql"
	"errors"
	"net/http"

	"example.com/orangecode/arm-e/internal/platform"
	"example.com/orangecode/orangeserve"
)

// UserPage is the paginated user list.
type UserPage struct {
	Items    []platform.UserView `json:"items"`
	Total    int                 `json:"total"`
	Page     int                 `json:"page"`
	PageSize int                 `json:"pageSize"`
}

type listRequest struct {
	Page     int
	PageSize int
}

type createBody struct {
	Email       string `json:"email"`
	DisplayName string `json:"displayName"`
	Role        string `json:"role"`
	Secret      string `json:"password"`
}

type activeBody struct {
	Active *bool `json:"active"`
}

type activeRequest struct {
	ID     string
	Active bool
}

// Register installs the three administrator user operations.
func Register(registry *orangeserve.Registry, app *platform.App) error {
	admin := app.Require(platform.RoleAdmin)
	if err := orangeserve.Register(registry,
		orangeserve.Route{Method: http.MethodGet, Path: "/api/v1/users"},
		orangeserve.Operation[listRequest, UserPage]{
			ID: "users.list", Authorize: admin,
			Bind: bindList,
			Execute: func(ctx context.Context, input listRequest) (UserPage, error) {
				return list(ctx, app, input)
			},
		},
	); err != nil {
		return err
	}
	if err := orangeserve.Register(registry,
		orangeserve.Route{Method: http.MethodPost, Path: "/api/v1/users", SuccessStatus: http.StatusCreated},
		orangeserve.Operation[createBody, platform.UserView]{
			ID: "users.create", Authorize: admin,
			Bind: bindCreate,
			Execute: func(ctx context.Context, input createBody) (platform.UserView, error) {
				return create(ctx, app, input)
			},
		},
	); err != nil {
		return err
	}
	return orangeserve.Register(registry,
		orangeserve.Route{Method: http.MethodPatch, Path: "/api/v1/users/{id}"},
		orangeserve.Operation[activeRequest, platform.UserView]{
			ID: "users.active", Authorize: admin,
			Bind: bindActive,
			Execute: func(ctx context.Context, input activeRequest) (platform.UserView, error) {
				return setActive(ctx, app, input)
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

// bindCreate parses and validates the account body before any write.
func bindCreate(r *http.Request) (createBody, error) {
	state := platform.StateOf(r.Context())
	input, err := orangeserve.JSONBody[createBody](r)
	if err != nil {
		return createBody{}, err
	}
	input.Email = platform.NormalizeEmail(input.Email)
	if !platform.ValidEmail(input.Email) {
		return createBody{}, platform.Fail(state, platform.CodeValidation, "email must be a valid address")
	}
	if !platform.ValidText(input.DisplayName, 1, 100) {
		return createBody{}, platform.Fail(state, platform.CodeValidation, "displayName must hold 1 to 100 characters")
	}
	if !platform.ValidRole(input.Role) {
		return createBody{}, platform.Fail(state, platform.CodeValidation, "role must be admin, editor or author")
	}
	if !platform.ValidText(input.Secret, 12, 256) {
		return createBody{}, platform.Fail(state, platform.CodeValidation, "the credential must hold 12 to 256 characters")
	}
	return input, nil
}

func bindActive(r *http.Request) (activeRequest, error) {
	state := platform.StateOf(r.Context())
	id := r.PathValue("id")
	if !platform.ValidUUID(id) {
		return activeRequest{}, platform.Fail(state, platform.CodeValidation, "id must be a UUID")
	}
	body, err := orangeserve.JSONBody[activeBody](r)
	if err != nil {
		return activeRequest{}, err
	}
	if body.Active == nil {
		return activeRequest{}, platform.Fail(state, platform.CodeValidation, "active is required")
	}
	return activeRequest{ID: id, Active: *body.Active}, nil
}

func list(ctx context.Context, app *platform.App, input listRequest) (UserPage, error) {
	page := UserPage{Items: []platform.UserView{}, Page: input.Page, PageSize: input.PageSize}
	if err := app.DB.QueryRowContext(ctx, `SELECT count(*)::int FROM users`).Scan(&page.Total); err != nil {
		return page, err
	}
	rows, err := app.DB.QueryContext(ctx,
		`SELECT id::text, email, display_name, role, active, created_at FROM users
		 ORDER BY created_at DESC, id ASC LIMIT $1 OFFSET $2`,
		input.PageSize, (input.Page-1)*input.PageSize)
	if err != nil {
		return page, err
	}
	defer func() { _ = rows.Close() }()
	for rows.Next() {
		user := platform.User{}
		if err := rows.Scan(&user.ID, &user.Email, &user.DisplayName, &user.Role, &user.Active, &user.CreatedAt); err != nil {
			return page, err
		}
		page.Items = append(page.Items, user.View())
	}
	return page, rows.Err()
}

func create(ctx context.Context, app *platform.App, input createBody) (platform.UserView, error) {
	state := platform.StateOf(ctx)
	hash, err := platform.HashPassword(app.Config.Argon, input.Secret)
	if err != nil {
		return platform.UserView{}, err
	}
	user := platform.User{ID: platform.NewID(), Email: input.Email, DisplayName: input.DisplayName,
		Role: input.Role, Active: true, CreatedAt: app.Now()}
	err = platform.InTx(ctx, app.DB, func(tx *sql.Tx) error {
		if _, err := tx.ExecContext(ctx,
			`INSERT INTO users (id, email, display_name, role, password_hash, active, created_at)
			 VALUES ($1::uuid, $2, $3, $4, $5, true, $6)`,
			user.ID, user.Email, user.DisplayName, user.Role, hash, user.CreatedAt); err != nil {
			if platform.IsUniqueViolation(err) {
				return platform.Fail(state, platform.CodeEmailConflict, "the email is already registered")
			}
			return err
		}
		return platform.WriteAudit(ctx, tx, state.Session.User.ID, platform.ActionUserCreate, platform.TargetUser, user.ID,
			user.CreatedAt, map[string]any{"email": user.Email, "role": user.Role})
	})
	if err != nil {
		return platform.UserView{}, err
	}
	return user.View(), nil
}

func setActive(ctx context.Context, app *platform.App, input activeRequest) (platform.UserView, error) {
	state := platform.StateOf(ctx)
	caller := state.Session.User
	if input.ID == caller.ID && !input.Active {
		return platform.UserView{}, platform.Fail(state, platform.CodeSelfDisableForbidden, "an administrator cannot disable the own account")
	}
	user := platform.User{}
	err := platform.InTx(ctx, app.DB, func(tx *sql.Tx) error {
		// Different target rows share the last-administrator invariant.
		if !input.Active {
			if _, err := tx.ExecContext(ctx, `SELECT pg_advisory_xact_lock(hashtextextended('cms.active_admins', 0))`); err != nil {
				return err
			}
		}
		err := tx.QueryRowContext(ctx,
			`SELECT id::text, email, display_name, role, active, created_at FROM users WHERE id = $1::uuid FOR UPDATE`, input.ID).
			Scan(&user.ID, &user.Email, &user.DisplayName, &user.Role, &user.Active, &user.CreatedAt)
		if errors.Is(err, sql.ErrNoRows) {
			return platform.Fail(state, platform.CodeNotFound, "the user does not exist")
		}
		if err != nil {
			return err
		}
		if user.Role == platform.RoleAdmin && user.Active && !input.Active {
			remaining := 0
			if err := tx.QueryRowContext(ctx,
				`SELECT count(*)::int FROM users WHERE role = 'admin' AND active AND id <> $1::uuid`, user.ID).Scan(&remaining); err != nil {
				return err
			}
			if remaining == 0 {
				return platform.Fail(state, platform.CodeLastAdminForbidden, "the last active administrator cannot be disabled")
			}
		}
		if _, err := tx.ExecContext(ctx, `UPDATE users SET active = $2 WHERE id = $1::uuid`, user.ID, input.Active); err != nil {
			return err
		}
		if !input.Active {
			if err := platform.RevokeUserSessions(ctx, tx, user.ID); err != nil {
				return err
			}
		}
		action := platform.ActionUserActivate
		if !input.Active {
			action = platform.ActionUserDeactivate
		}
		if err := platform.WriteAudit(ctx, tx, caller.ID, action, platform.TargetUser, user.ID, app.Now(),
			map[string]any{"email": user.Email, "active": input.Active}); err != nil {
			return err
		}
		user.Active = input.Active
		return nil
	})
	if err != nil {
		return platform.UserView{}, err
	}
	return user.View(), nil
}
