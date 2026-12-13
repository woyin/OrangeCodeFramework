package store

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/orangecms/arm-b/backend/internal/domain"
)

const userColumns = `id::text, email, display_name, role, password_hash, active, created_at`

func scanUser(row pgx.Row) (domain.User, error) {
	var user domain.User
	var role string
	err := row.Scan(&user.ID, &user.Email, &user.DisplayName, &role, &user.PasswordHash, &user.Active, &user.CreatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return domain.User{}, ErrNotFound
	}
	if err != nil {
		return domain.User{}, err
	}
	user.Role = domain.Role(role)
	return user, nil
}

// UserByEmail loads an account by case-insensitive email.
func (s *Store) UserByEmail(ctx context.Context, email string) (domain.User, error) {
	return scanUser(s.pool.QueryRow(ctx, `SELECT `+userColumns+` FROM users WHERE lower(email) = lower($1)`, email))
}

// UserByID loads an account by identifier.
func (s *Store) UserByID(ctx context.Context, id string) (domain.User, error) {
	return scanUser(s.pool.QueryRow(ctx, `SELECT `+userColumns+` FROM users WHERE id = $1::uuid`, id))
}

// ListUsers returns one page ordered by createdAt desc, id asc.
func (s *Store) ListUsers(ctx context.Context, page, pageSize int) ([]domain.User, int, error) {
	var total int
	if err := s.pool.QueryRow(ctx, `SELECT count(*) FROM users`).Scan(&total); err != nil {
		return nil, 0, err
	}
	rows, err := s.pool.Query(ctx,
		`SELECT `+userColumns+` FROM users ORDER BY created_at DESC, id ASC LIMIT $1 OFFSET $2`,
		pageSize, (page-1)*pageSize)
	if err != nil {
		return nil, 0, err
	}
	defer rows.Close()
	users := make([]domain.User, 0, pageSize)
	for rows.Next() {
		user, err := scanUser(rows)
		if err != nil {
			return nil, 0, err
		}
		users = append(users, user)
	}
	return users, total, rows.Err()
}

// CreateUserInput describes a new editorial account.
type CreateUserInput struct {
	ID           string
	Email        string
	DisplayName  string
	Role         domain.Role
	PasswordHash string
	ActorID      string
	RequestID    string
}

// CreateUser inserts an account and its audit event atomically.
func (s *Store) CreateUser(ctx context.Context, in CreateUserInput) (domain.User, error) {
	var user domain.User
	err := s.inTx(ctx, func(tx pgx.Tx) error {
		now := s.now()
		user = domain.User{
			ID:           in.ID,
			Email:        in.Email,
			DisplayName:  in.DisplayName,
			Role:         in.Role,
			Active:       true,
			CreatedAt:    now,
			PasswordHash: in.PasswordHash,
		}
		if _, err := tx.Exec(ctx, `INSERT INTO users (id, email, display_name, role, password_hash, active, created_at)
			VALUES ($1::uuid, $2, $3, $4, $5, true, $6)`,
			user.ID, user.Email, user.DisplayName, string(user.Role), user.PasswordHash, user.CreatedAt); err != nil {
			return mapWriteError(err)
		}
		return insertAudit(ctx, tx, domain.AuditEvent{
			ID:         newID(),
			ActorID:    in.ActorID,
			Action:     domain.AuditUserCreate,
			TargetType: domain.TargetUser,
			TargetID:   user.ID,
			Timestamp:  now,
			RequestID:  in.RequestID,
			Details:    map[string]any{"email": user.Email, "role": string(user.Role)},
		})
	})
	if err != nil {
		return domain.User{}, err
	}
	return user, nil
}

// SetUserActive enables or disables an account, protecting the acting admin and
// the last remaining active admin.
func (s *Store) SetUserActive(ctx context.Context, id string, active bool, actorID, requestID string) (domain.User, error) {
	var user domain.User
	err := s.inTx(ctx, func(tx pgx.Tx) error {
		// Different target rows share the last-administrator invariant.
		if !active {
			if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended('cms.active_admins', 0))`); err != nil {
				return err
			}
		}
		loaded, err := scanUser(tx.QueryRow(ctx, `SELECT `+userColumns+` FROM users WHERE id = $1::uuid FOR UPDATE`, id))
		if err != nil {
			return err
		}
		if !active {
			if loaded.ID == actorID {
				return ErrSelfDisable
			}
			if loaded.Role == domain.RoleAdmin {
				var activeAdmins int
				if err := tx.QueryRow(ctx,
					`SELECT count(*) FROM users WHERE role = 'admin' AND active`).Scan(&activeAdmins); err != nil {
					return err
				}
				if activeAdmins <= 1 {
					return ErrLastAdmin
				}
			}
		}
		now := s.now()
		if _, err := tx.Exec(ctx, `UPDATE users SET active = $2 WHERE id = $1::uuid`, loaded.ID, active); err != nil {
			return err
		}
		loaded.Active = active
		if !active {
			if _, err := tx.Exec(ctx, `DELETE FROM sessions WHERE user_id = $1::uuid`, loaded.ID); err != nil {
				return err
			}
		}
		action := domain.AuditUserDeactivate
		if active {
			action = domain.AuditUserActivate
		}
		user = loaded
		return insertAudit(ctx, tx, domain.AuditEvent{
			ID:         newID(),
			ActorID:    actorID,
			Action:     action,
			TargetType: domain.TargetUser,
			TargetID:   loaded.ID,
			Timestamp:  now,
			RequestID:  requestID,
			Details:    map[string]any{"email": loaded.Email},
		})
	})
	if err != nil {
		return domain.User{}, err
	}
	return user, nil
}

var _ = time.Time{}
