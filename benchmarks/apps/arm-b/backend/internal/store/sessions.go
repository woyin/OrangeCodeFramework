package store

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"

	"github.com/orangecms/arm-b/backend/internal/domain"
)

// CreateSession stores an opaque session. Only the token hash is persisted.
func (s *Store) CreateSession(ctx context.Context, session domain.Session) error {
	_, err := s.pool.Exec(ctx, `INSERT INTO sessions (id, token_hash, csrf_token, user_id, created_at, expires_at)
		VALUES ($1::uuid, $2, $3, $4::uuid, $5, $6)`,
		session.ID, session.TokenHash, session.CSRF, session.UserID, session.CreatedAt, session.ExpiresAt)
	return err
}

// SessionByTokenHash resolves a live session for an active user.
func (s *Store) SessionByTokenHash(ctx context.Context, tokenHash string) (domain.Session, domain.User, error) {
	var session domain.Session
	var user domain.User
	var role string
	err := s.pool.QueryRow(ctx, `SELECT s.id::text, s.csrf_token, s.user_id::text, s.created_at, s.expires_at,
			u.id::text, u.email, u.display_name, u.role, u.active, u.created_at
		FROM sessions s JOIN users u ON u.id = s.user_id
		WHERE s.token_hash = $1 AND s.expires_at > now() AND u.active`, tokenHash).
		Scan(&session.ID, &session.CSRF, &session.UserID, &session.CreatedAt, &session.ExpiresAt,
			&user.ID, &user.Email, &user.DisplayName, &role, &user.Active, &user.CreatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return domain.Session{}, domain.User{}, ErrSessionNotFound
	}
	if err != nil {
		return domain.Session{}, domain.User{}, err
	}
	session.TokenHash = tokenHash
	user.Role = domain.Role(role)
	return session, user, nil
}

// RevokeSession deletes one session (logout).
func (s *Store) RevokeSession(ctx context.Context, tokenHash string) error {
	_, err := s.pool.Exec(ctx, `DELETE FROM sessions WHERE token_hash = $1`, tokenHash)
	return err
}

// RevokeUserSessions deletes every session of a user.
func (s *Store) RevokeUserSessions(ctx context.Context, userID string) error {
	_, err := s.pool.Exec(ctx, `DELETE FROM sessions WHERE user_id = $1::uuid`, userID)
	return err
}
