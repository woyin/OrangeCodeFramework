package platform

import (
	"context"
	"database/sql"
	"encoding/json"
	"time"

	"example.com/orangecode/orangeserve"
)

// Controlled audit actions from the frozen contract.
const (
	ActionArticleCreate  = "article.create"
	ActionArticleUpdate  = "article.update"
	ActionArticleDelete  = "article.delete"
	ActionArticleSubmit  = "article.submit"
	ActionArticleApprove = "article.approve"
	ActionArticleReject  = "article.reject"
	ActionArticleArchive = "article.archive"
	ActionCategoryCreate = "category.create"
	ActionCategoryUpdate = "category.update"
	ActionCategoryDelete = "category.delete"
	ActionUserCreate     = "user.create"
	ActionUserActivate   = "user.activate"
	ActionUserDeactivate = "user.deactivate"
)

// Controlled audit target types.
const (
	TargetArticle  = "article"
	TargetCategory = "category"
	TargetUser     = "user"
)

// WriteAudit appends one audit event inside the mutation's transaction. The
// request identifier comes from the running OrangeServe operation context.
func WriteAudit(ctx context.Context, tx *sql.Tx, actorID, action, targetType, targetID string, at time.Time, details map[string]any) error {
	if details == nil {
		details = map[string]any{}
	}
	encoded, err := json.Marshal(details)
	if err != nil {
		return err
	}
	_, err = tx.ExecContext(ctx,
		`INSERT INTO audit_events (id, actor_id, action, target_type, target_id, occurred_at, request_id, details)
		 VALUES ($1::uuid, $2::uuid, $3, $4, $5::uuid, $6, $7, $8::jsonb)`,
		NewID(), actorID, action, targetType, targetID, at.UTC(), orangeserve.RequestID(ctx), string(encoded))
	return err
}
