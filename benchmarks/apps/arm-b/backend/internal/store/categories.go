package store

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"

	"github.com/orangecms/arm-b/backend/internal/domain"
)

// ListCategories returns one page ordered by name asc, id asc.
func (s *Store) ListCategories(ctx context.Context, page, pageSize int) ([]domain.Category, int, error) {
	var total int
	if err := s.pool.QueryRow(ctx, `SELECT count(*) FROM categories`).Scan(&total); err != nil {
		return nil, 0, err
	}
	rows, err := s.pool.Query(ctx, `SELECT id::text, name, slug FROM categories
		ORDER BY name COLLATE "C" ASC, id ASC LIMIT $1 OFFSET $2`, pageSize, (page-1)*pageSize)
	if err != nil {
		return nil, 0, err
	}
	defer rows.Close()
	categories := make([]domain.Category, 0, pageSize)
	for rows.Next() {
		var category domain.Category
		if err := rows.Scan(&category.ID, &category.Name, &category.Slug); err != nil {
			return nil, 0, err
		}
		categories = append(categories, category)
	}
	return categories, total, rows.Err()
}

// CategoryByID loads one category.
func (s *Store) CategoryByID(ctx context.Context, id string) (domain.Category, error) {
	var category domain.Category
	err := s.pool.QueryRow(ctx, `SELECT id::text, name, slug FROM categories WHERE id = $1::uuid`, id).
		Scan(&category.ID, &category.Name, &category.Slug)
	if errors.Is(err, pgx.ErrNoRows) {
		return domain.Category{}, ErrNotFound
	}
	return category, err
}

func categoryExists(ctx context.Context, tx pgx.Tx, id string) error {
	var exists bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM categories WHERE id = $1::uuid)`, id).Scan(&exists); err != nil {
		return err
	}
	if !exists {
		return ErrNotFound
	}
	return nil
}

// CreateCategory inserts a category and its audit event atomically.
func (s *Store) CreateCategory(ctx context.Context, category domain.Category, actorID, requestID string) (domain.Category, error) {
	err := s.inTx(ctx, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `INSERT INTO categories (id, name, slug) VALUES ($1::uuid, $2, $3)`,
			category.ID, category.Name, category.Slug); err != nil {
			return mapWriteError(err)
		}
		return insertAudit(ctx, tx, domain.AuditEvent{
			ID:         newID(),
			ActorID:    actorID,
			Action:     domain.AuditCategoryCreate,
			TargetType: domain.TargetCategory,
			TargetID:   category.ID,
			Timestamp:  s.now(),
			RequestID:  requestID,
			Details:    map[string]any{"slug": category.Slug},
		})
	})
	if err != nil {
		return domain.Category{}, err
	}
	return category, nil
}

// UpdateCategory renames a category and records the audit event.
func (s *Store) UpdateCategory(ctx context.Context, category domain.Category, actorID, requestID string) (domain.Category, error) {
	err := s.inTx(ctx, func(tx pgx.Tx) error {
		tag, err := tx.Exec(ctx, `UPDATE categories SET name = $2, slug = $3 WHERE id = $1::uuid`,
			category.ID, category.Name, category.Slug)
		if err != nil {
			return mapWriteError(err)
		}
		if tag.RowsAffected() == 0 {
			return ErrNotFound
		}
		return insertAudit(ctx, tx, domain.AuditEvent{
			ID:         newID(),
			ActorID:    actorID,
			Action:     domain.AuditCategoryUpdate,
			TargetType: domain.TargetCategory,
			TargetID:   category.ID,
			Timestamp:  s.now(),
			RequestID:  requestID,
			Details:    map[string]any{"slug": category.Slug},
		})
	})
	if err != nil {
		return domain.Category{}, err
	}
	return category, nil
}

// DeleteCategory removes an unused category; in-use categories return ErrCategoryInUse.
func (s *Store) DeleteCategory(ctx context.Context, id, actorID, requestID string) error {
	return s.inTx(ctx, func(tx pgx.Tx) error {
		tag, err := tx.Exec(ctx, `DELETE FROM categories WHERE id = $1::uuid`, id)
		if err != nil {
			return mapWriteError(err)
		}
		if tag.RowsAffected() == 0 {
			return ErrNotFound
		}
		return insertAudit(ctx, tx, domain.AuditEvent{
			ID:         newID(),
			ActorID:    actorID,
			Action:     domain.AuditCategoryDelete,
			TargetType: domain.TargetCategory,
			TargetID:   id,
			Timestamp:  s.now(),
			RequestID:  requestID,
			Details:    map[string]any{},
		})
	})
}
