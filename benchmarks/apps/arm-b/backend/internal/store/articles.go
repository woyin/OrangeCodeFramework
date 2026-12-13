package store

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/orangecms/arm-b/backend/internal/domain"
)

const articleColumns = `id::text, title, slug, body, category_id::text, tags, author_id::text,
	status, version, created_at, updated_at, published_at`

func scanArticle(row pgx.Row) (domain.Article, error) {
	var article domain.Article
	err := row.Scan(&article.ID, &article.Title, &article.Slug, &article.Body, &article.CategoryID, &article.Tags,
		&article.AuthorID, &article.Status, &article.Version, &article.CreatedAt, &article.UpdatedAt, &article.PublishedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return domain.Article{}, ErrNotFound
	}
	if err != nil {
		return domain.Article{}, err
	}
	if article.Tags == nil {
		article.Tags = []string{}
	}
	return article, nil
}

// ArticleFilter describes a console or public listing query.
type ArticleFilter struct {
	// Public restricts the query to published articles and orders by publishedAt.
	Public bool
	// ViewerRole and ViewerID scope authors to their own articles.
	ViewerRole domain.Role
	ViewerID   string
	Query      string
	Status     string
	CategoryID string
	Tag        string
	Page       int
	PageSize   int
}

// ListArticles returns one page plus the page-independent total.
func (s *Store) ListArticles(ctx context.Context, filter ArticleFilter) ([]domain.Article, int, error) {
	conditions := make([]string, 0, 6)
	args := make([]any, 0, 8)
	bind := func(value any) string {
		args = append(args, value)
		return fmt.Sprintf("$%d", len(args))
	}

	switch {
	case filter.Public:
		conditions = append(conditions, "a.status = 'published'")
	case filter.ViewerRole == domain.RoleAuthor:
		conditions = append(conditions, "a.author_id = "+bind(filter.ViewerID)+"::uuid")
	}
	if filter.Status != "" {
		conditions = append(conditions, "a.status = "+bind(filter.Status))
	}
	if filter.CategoryID != "" {
		conditions = append(conditions, "a.category_id = "+bind(filter.CategoryID)+"::uuid")
	}
	if filter.Tag != "" {
		conditions = append(conditions, "a.tags @> ARRAY["+bind(filter.Tag)+"]::text[]")
	}
	if filter.Query != "" {
		// position() keeps '%' and '_' literal, unlike LIKE.
		conditions = append(conditions,
			"(position("+bind(strings.ToLower(filter.Query))+" in lower(a.title || ' ' || a.body)) > 0)")
	}

	clause := ""
	if len(conditions) > 0 {
		clause = " WHERE " + strings.Join(conditions, " AND ")
	}

	var total int
	if err := s.pool.QueryRow(ctx, "SELECT count(*) FROM articles a"+clause, args...).Scan(&total); err != nil {
		return nil, 0, err
	}

	order := " ORDER BY a.updated_at DESC, a.id ASC"
	if filter.Public {
		order = " ORDER BY a.published_at DESC, a.id ASC"
	}
	limit := bind(filter.PageSize)
	offset := bind((filter.Page - 1) * filter.PageSize)
	rows, err := s.pool.Query(ctx, "SELECT "+articleColumns+" FROM articles a"+clause+order+
		" LIMIT "+limit+" OFFSET "+offset, args...)
	if err != nil {
		return nil, 0, err
	}
	defer rows.Close()
	articles := make([]domain.Article, 0, filter.PageSize)
	for rows.Next() {
		article, err := scanArticle(rows)
		if err != nil {
			return nil, 0, err
		}
		articles = append(articles, article)
	}
	return articles, total, rows.Err()
}

// ArticleByID loads one article.
func (s *Store) ArticleByID(ctx context.Context, id string) (domain.Article, error) {
	return scanArticle(s.pool.QueryRow(ctx, "SELECT "+articleColumns+" FROM articles a WHERE a.id = $1::uuid", id))
}

// ArticleBySlugPublished loads a published article for the anonymous reader.
func (s *Store) ArticleBySlugPublished(ctx context.Context, slug string) (domain.Article, error) {
	return scanArticle(s.pool.QueryRow(ctx,
		"SELECT "+articleColumns+" FROM articles a WHERE a.slug = $1 AND a.status = 'published'", slug))
}

// CreateArticleInput describes a new draft.
type CreateArticleInput struct {
	ID         string
	Title      string
	Slug       string
	Body       string
	CategoryID string
	Tags       []string
	AuthorID   string
	ActorID    string
	RequestID  string
}

// CreateArticle inserts a draft version 1 with its revision and audit event.
func (s *Store) CreateArticle(ctx context.Context, in CreateArticleInput) (domain.Article, error) {
	var article domain.Article
	err := s.inTx(ctx, func(tx pgx.Tx) error {
		if err := categoryExists(ctx, tx, in.CategoryID); err != nil {
			return err
		}
		now := s.now()
		article = domain.Article{
			ID:         in.ID,
			Title:      in.Title,
			Slug:       in.Slug,
			Body:       in.Body,
			CategoryID: in.CategoryID,
			Tags:       in.Tags,
			AuthorID:   in.AuthorID,
			Status:     domain.StatusDraft,
			Version:    1,
			CreatedAt:  now,
			UpdatedAt:  now,
		}
		if _, err := tx.Exec(ctx, `INSERT INTO articles
			(id, title, slug, body, category_id, tags, author_id, status, version, created_at, updated_at, published_at)
			VALUES ($1::uuid, $2, $3, $4, $5::uuid, $6, $7::uuid, $8, $9, $10, $11, $12)`,
			article.ID, article.Title, article.Slug, article.Body, article.CategoryID, article.Tags,
			article.AuthorID, article.Status, article.Version, article.CreatedAt, article.UpdatedAt, article.PublishedAt); err != nil {
			return mapWriteError(err)
		}
		if err := insertRevision(ctx, tx, article); err != nil {
			return err
		}
		return insertAudit(ctx, tx, domain.AuditEvent{
			ID:         newID(),
			ActorID:    in.ActorID,
			Action:     domain.AuditArticleCreate,
			TargetType: domain.TargetArticle,
			TargetID:   article.ID,
			Timestamp:  now,
			RequestID:  in.RequestID,
			Details:    map[string]any{"slug": article.Slug, "status": article.Status, "version": article.Version},
		})
	})
	if err != nil {
		return domain.Article{}, err
	}
	return article, nil
}

// UpdateArticleInput describes a content update guarded by optimistic locking.
type UpdateArticleInput struct {
	ID              string
	ExpectedVersion int
	Title           string
	Slug            string
	Body            string
	CategoryID      string
	Tags            []string
	ActorID         string
	RequestID       string
}

// UpdateArticle applies a draft update. The version predicate runs in SQL so
// only one of two concurrent writers can win.
func (s *Store) UpdateArticle(ctx context.Context, in UpdateArticleInput) (domain.Article, error) {
	var article domain.Article
	err := s.inTx(ctx, func(tx pgx.Tx) error {
		current, err := scanArticle(tx.QueryRow(ctx,
			"SELECT "+articleColumns+" FROM articles a WHERE a.id = $1::uuid FOR UPDATE", in.ID))
		if err != nil {
			return err
		}
		if current.Status != domain.StatusDraft {
			return ErrArticleNotEdited
		}
		if current.Version != in.ExpectedVersion {
			return ErrVersionConflict
		}
		if err := categoryExists(ctx, tx, in.CategoryID); err != nil {
			return err
		}
		now := s.now()
		tag, err := tx.Exec(ctx, `UPDATE articles
			SET title = $3, slug = $4, body = $5, category_id = $6::uuid, tags = $7,
				version = version + 1, updated_at = $8
			WHERE id = $1::uuid AND version = $2`,
			in.ID, in.ExpectedVersion, in.Title, in.Slug, in.Body, in.CategoryID, in.Tags, now)
		if err != nil {
			return mapWriteError(err)
		}
		if tag.RowsAffected() == 0 {
			return ErrVersionConflict
		}
		article = current
		article.Title = in.Title
		article.Slug = in.Slug
		article.Body = in.Body
		article.CategoryID = in.CategoryID
		article.Tags = in.Tags
		article.Version = current.Version + 1
		article.UpdatedAt = now
		if err := insertRevision(ctx, tx, article); err != nil {
			return err
		}
		return insertAudit(ctx, tx, domain.AuditEvent{
			ID:         newID(),
			ActorID:    in.ActorID,
			Action:     domain.AuditArticleUpdate,
			TargetType: domain.TargetArticle,
			TargetID:   article.ID,
			Timestamp:  now,
			RequestID:  in.RequestID,
			Details:    map[string]any{"slug": article.Slug, "version": article.Version},
		})
	})
	if err != nil {
		return domain.Article{}, err
	}
	return article, nil
}

// DeleteArticleInput describes a draft deletion guarded by optimistic locking.
type DeleteArticleInput struct {
	ID              string
	ExpectedVersion int
	ActorID         string
	RequestID       string
}

// DeleteArticle removes a draft; the audit trail survives the deletion.
func (s *Store) DeleteArticle(ctx context.Context, in DeleteArticleInput) error {
	return s.inTx(ctx, func(tx pgx.Tx) error {
		current, err := scanArticle(tx.QueryRow(ctx,
			"SELECT "+articleColumns+" FROM articles a WHERE a.id = $1::uuid FOR UPDATE", in.ID))
		if err != nil {
			return err
		}
		if current.Status != domain.StatusDraft {
			return ErrArticleNotEdited
		}
		if current.Version != in.ExpectedVersion {
			return ErrVersionConflict
		}
		if _, err := tx.Exec(ctx, `DELETE FROM articles WHERE id = $1::uuid AND version = $2`,
			in.ID, in.ExpectedVersion); err != nil {
			return err
		}
		return insertAudit(ctx, tx, domain.AuditEvent{
			ID:         newID(),
			ActorID:    in.ActorID,
			Action:     domain.AuditArticleDelete,
			TargetType: domain.TargetArticle,
			TargetID:   in.ID,
			Timestamp:  s.now(),
			RequestID:  in.RequestID,
			Details:    map[string]any{"slug": current.Slug, "version": current.Version},
		})
	})
}

// TransitionInput describes a workflow action guarded by optimistic locking.
type TransitionInput struct {
	ID              string
	ExpectedVersion int
	Action          string
	ActorID         string
	RequestID       string
}

// TransitionArticle applies a workflow action inside one transaction.
func (s *Store) TransitionArticle(ctx context.Context, in TransitionInput) (domain.Article, error) {
	var article domain.Article
	err := s.inTx(ctx, func(tx pgx.Tx) error {
		current, err := scanArticle(tx.QueryRow(ctx,
			"SELECT "+articleColumns+" FROM articles a WHERE a.id = $1::uuid FOR UPDATE", in.ID))
		if err != nil {
			return err
		}
		if current.Version != in.ExpectedVersion {
			return ErrVersionConflict
		}
		target, ok := domain.TransitionTarget(in.Action, current.Status)
		if !ok {
			return ErrInvalidState
		}
		auditAction, ok := domain.TransitionAuditAction(in.Action)
		if !ok {
			return ErrInvalidState
		}
		now := s.now()
		var publishedAt *time.Time
		if target == domain.StatusPublished {
			publishedAt = &now
		} else {
			publishedAt = current.PublishedAt
		}
		tag, err := tx.Exec(ctx, `UPDATE articles
			SET status = $3, version = version + 1, updated_at = $4, published_at = $5
			WHERE id = $1::uuid AND version = $2`,
			in.ID, in.ExpectedVersion, target, now, publishedAt)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			return ErrVersionConflict
		}
		article = current
		article.Status = target
		article.Version = current.Version + 1
		article.UpdatedAt = now
		article.PublishedAt = publishedAt
		if err := insertRevision(ctx, tx, article); err != nil {
			return err
		}
		return insertAudit(ctx, tx, domain.AuditEvent{
			ID:         newID(),
			ActorID:    in.ActorID,
			Action:     auditAction,
			TargetType: domain.TargetArticle,
			TargetID:   article.ID,
			Timestamp:  now,
			RequestID:  in.RequestID,
			Details:    map[string]any{"from": current.Status, "to": target, "version": article.Version},
		})
	})
	if err != nil {
		return domain.Article{}, err
	}
	return article, nil
}

func insertRevision(ctx context.Context, tx pgx.Tx, article domain.Article) error {
	_, err := tx.Exec(ctx, `INSERT INTO article_revisions
		(id, article_id, version, title, slug, body, category_id, tags, status, created_at)
		VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, $7::uuid, $8, $9, $10)
		ON CONFLICT (article_id, version) DO NOTHING`,
		newID(), article.ID, article.Version, article.Title, article.Slug, article.Body,
		article.CategoryID, article.Tags, article.Status, article.UpdatedAt)
	if err != nil {
		return fmt.Errorf("store: insert revision: %w", err)
	}
	return nil
}

// ListRevisions returns the revision history of one article, newest first.
func (s *Store) ListRevisions(ctx context.Context, articleID string, page, pageSize int) ([]domain.Revision, int, error) {
	var total int
	if err := s.pool.QueryRow(ctx, `SELECT count(*) FROM article_revisions WHERE article_id = $1::uuid`,
		articleID).Scan(&total); err != nil {
		return nil, 0, err
	}
	rows, err := s.pool.Query(ctx, `SELECT id::text, article_id::text, version, title, slug, body, category_id::text,
		tags, status, created_at FROM article_revisions WHERE article_id = $1::uuid
		ORDER BY version DESC, id ASC LIMIT $2 OFFSET $3`, articleID, pageSize, (page-1)*pageSize)
	if err != nil {
		return nil, 0, err
	}
	defer rows.Close()
	revisions := make([]domain.Revision, 0, pageSize)
	for rows.Next() {
		var revision domain.Revision
		if err := rows.Scan(&revision.ID, &revision.ArticleID, &revision.Version, &revision.Title, &revision.Slug,
			&revision.Body, &revision.CategoryID, &revision.Tags, &revision.Status, &revision.CreatedAt); err != nil {
			return nil, 0, err
		}
		if revision.Tags == nil {
			revision.Tags = []string{}
		}
		revisions = append(revisions, revision)
	}
	return revisions, total, rows.Err()
}

// RestoreRevisionInput describes a restore of an earlier revision.
type RestoreRevisionInput struct {
	ID              string
	RevisionVersion int
	ExpectedVersion int
	ActorID         string
	RequestID       string
}

// RestoreRevision rewrites a draft from an earlier snapshot as a new version.
func (s *Store) RestoreRevision(ctx context.Context, in RestoreRevisionInput) (domain.Article, error) {
	var article domain.Article
	err := s.inTx(ctx, func(tx pgx.Tx) error {
		current, err := scanArticle(tx.QueryRow(ctx,
			"SELECT "+articleColumns+" FROM articles a WHERE a.id = $1::uuid FOR UPDATE", in.ID))
		if err != nil {
			return err
		}
		if current.Status != domain.StatusDraft {
			return ErrArticleNotEdited
		}
		if current.Version != in.ExpectedVersion {
			return ErrVersionConflict
		}
		var revision domain.Revision
		err = tx.QueryRow(ctx, `SELECT id::text, article_id::text, version, title, slug, body, category_id::text,
			tags, status, created_at FROM article_revisions WHERE article_id = $1::uuid AND version = $2`,
			in.ID, in.RevisionVersion).Scan(&revision.ID, &revision.ArticleID, &revision.Version, &revision.Title,
			&revision.Slug, &revision.Body, &revision.CategoryID, &revision.Tags, &revision.Status, &revision.CreatedAt)
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrNotFound
		}
		if err != nil {
			return err
		}
		if revision.Tags == nil {
			revision.Tags = []string{}
		}
		if err := categoryExists(ctx, tx, revision.CategoryID); err != nil {
			return err
		}
		now := s.now()
		tag, err := tx.Exec(ctx, `UPDATE articles
			SET title = $3, slug = $4, body = $5, category_id = $6::uuid, tags = $7,
				version = version + 1, updated_at = $8
			WHERE id = $1::uuid AND version = $2`,
			in.ID, in.ExpectedVersion, revision.Title, revision.Slug, revision.Body, revision.CategoryID,
			revision.Tags, now)
		if err != nil {
			return mapWriteError(err)
		}
		if tag.RowsAffected() == 0 {
			return ErrVersionConflict
		}
		article = current
		article.Title = revision.Title
		article.Slug = revision.Slug
		article.Body = revision.Body
		article.CategoryID = revision.CategoryID
		article.Tags = revision.Tags
		article.Version = current.Version + 1
		article.UpdatedAt = now
		if err := insertRevision(ctx, tx, article); err != nil {
			return err
		}
		return insertAudit(ctx, tx, domain.AuditEvent{
			ID:         newID(),
			ActorID:    in.ActorID,
			Action:     domain.AuditArticleUpdate,
			TargetType: domain.TargetArticle,
			TargetID:   article.ID,
			Timestamp:  now,
			RequestID:  in.RequestID,
			Details:    map[string]any{"restoredFromVersion": revision.Version, "version": article.Version},
		})
	})
	if err != nil {
		return domain.Article{}, err
	}
	return article, nil
}
