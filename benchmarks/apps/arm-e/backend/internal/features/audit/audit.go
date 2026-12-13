// Package audit owns the administrator-only audit trail read.
package audit

import (
	"context"
	"encoding/json"
	"net/http"
	"time"

	"example.com/orangecode/arm-e/internal/platform"
	"example.com/orangecode/orangeserve"
)

// Event is the documented audit event view.
type Event struct {
	ID         string          `json:"id"`
	ActorID    string          `json:"actorId"`
	Action     string          `json:"action"`
	TargetType string          `json:"targetType"`
	TargetID   string          `json:"targetId"`
	Timestamp  string          `json:"timestamp"`
	RequestID  string          `json:"requestId"`
	Details    json.RawMessage `json:"details"`
}

// EventPage is the paginated audit list.
type EventPage struct {
	Items    []Event `json:"items"`
	Total    int     `json:"total"`
	Page     int     `json:"page"`
	PageSize int     `json:"pageSize"`
}

type listRequest struct {
	Page     int
	PageSize int
}

// Register installs the audit list operation.
func Register(registry *orangeserve.Registry, app *platform.App) error {
	return orangeserve.Register(registry,
		orangeserve.Route{Method: http.MethodGet, Path: "/api/v1/audit"},
		orangeserve.Operation[listRequest, EventPage]{
			ID: "audit.list", Authorize: app.Require(platform.RoleAdmin),
			Bind: bindList,
			Execute: func(ctx context.Context, input listRequest) (EventPage, error) {
				return list(ctx, app, input)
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

// list returns audit events ordered by timestamp descending and then id ascending.
func list(ctx context.Context, app *platform.App, input listRequest) (EventPage, error) {
	page := EventPage{Items: []Event{}, Page: input.Page, PageSize: input.PageSize}
	if err := app.DB.QueryRowContext(ctx, `SELECT count(*)::int FROM audit_events`).Scan(&page.Total); err != nil {
		return page, err
	}
	rows, err := app.DB.QueryContext(ctx,
		`SELECT id::text, actor_id::text, action, target_type, target_id::text, occurred_at, request_id, details
		 FROM audit_events ORDER BY occurred_at DESC, id ASC LIMIT $1 OFFSET $2`,
		input.PageSize, (input.Page-1)*input.PageSize)
	if err != nil {
		return page, err
	}
	defer func() { _ = rows.Close() }()
	for rows.Next() {
		event := Event{}
		var occurred time.Time
		var details []byte
		if err := rows.Scan(&event.ID, &event.ActorID, &event.Action, &event.TargetType, &event.TargetID,
			&occurred, &event.RequestID, &details); err != nil {
			return page, err
		}
		event.Timestamp = platform.FormatTime(occurred)
		event.Details = json.RawMessage(details)
		page.Items = append(page.Items, event)
	}
	return page, rows.Err()
}
