package store

import (
	"context"
	"encoding/json"
	"fmt"

	"github.com/jackc/pgx/v5"

	"github.com/orangecms/arm-b/backend/internal/domain"
)

func insertAudit(ctx context.Context, tx pgx.Tx, event domain.AuditEvent) error {
	details := event.Details
	if details == nil {
		details = map[string]any{}
	}
	encoded, err := json.Marshal(details)
	if err != nil {
		return fmt.Errorf("store: encode audit details: %w", err)
	}
	_, err = tx.Exec(ctx, `INSERT INTO audit_events (id, actor_id, action, target_type, target_id, timestamp, request_id, details)
		VALUES ($1::uuid, $2::uuid, $3, $4, $5::uuid, $6, $7, $8::jsonb)`,
		event.ID, event.ActorID, event.Action, event.TargetType, event.TargetID, event.Timestamp, event.RequestID, encoded)
	if err != nil {
		return fmt.Errorf("store: insert audit event: %w", err)
	}
	return nil
}

// ListAudit returns one page ordered by timestamp desc, id asc.
func (s *Store) ListAudit(ctx context.Context, page, pageSize int) ([]domain.AuditEvent, int, error) {
	var total int
	if err := s.pool.QueryRow(ctx, `SELECT count(*) FROM audit_events`).Scan(&total); err != nil {
		return nil, 0, err
	}
	rows, err := s.pool.Query(ctx, `SELECT id::text, actor_id::text, action, target_type, target_id::text, timestamp, request_id, details
		FROM audit_events ORDER BY timestamp DESC, id ASC LIMIT $1 OFFSET $2`, pageSize, (page-1)*pageSize)
	if err != nil {
		return nil, 0, err
	}
	defer rows.Close()
	events := make([]domain.AuditEvent, 0, pageSize)
	for rows.Next() {
		var event domain.AuditEvent
		var details []byte
		if err := rows.Scan(&event.ID, &event.ActorID, &event.Action, &event.TargetType, &event.TargetID,
			&event.Timestamp, &event.RequestID, &details); err != nil {
			return nil, 0, err
		}
		event.Details = map[string]any{}
		if len(details) > 0 {
			if err := json.Unmarshal(details, &event.Details); err != nil {
				return nil, 0, fmt.Errorf("store: decode audit details: %w", err)
			}
		}
		events = append(events, event)
	}
	return events, total, rows.Err()
}
