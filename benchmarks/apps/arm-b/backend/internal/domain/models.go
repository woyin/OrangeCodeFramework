// Package domain holds the CMS entity model and the framework-free rules that
// every layer shares (roles, statuses, workflow transitions, audit enums).
package domain

import "time"

// Role is a CMS user role.
type Role string

// Supported roles.
const (
	RoleAdmin  Role = "admin"
	RoleEditor Role = "editor"
	RoleAuthor Role = "author"
)

// Valid reports whether the role is part of the controlled enum.
func (r Role) Valid() bool { return r == RoleAdmin || r == RoleEditor || r == RoleAuthor }

// CanReview reports whether the role may approve, reject, archive or manage
// categories and users.
func (r Role) CanReview() bool { return r == RoleAdmin || r == RoleEditor }

// ParseRole converts a wire value to a Role.
func ParseRole(raw string) (Role, bool) {
	role := Role(raw)
	return role, role.Valid()
}

// User is an editorial account. PasswordHash never leaves this struct.
type User struct {
	ID           string
	Email        string
	DisplayName  string
	Role         Role
	Active       bool
	CreatedAt    time.Time
	PasswordHash string
}

// Session is a server-stored login session. Only the hash of the opaque token
// is persisted; CSRF is the per-session anti-forgery secret.
type Session struct {
	ID        string
	TokenHash string
	CSRF      string
	UserID    string
	CreatedAt time.Time
	ExpiresAt time.Time
}

// Category groups articles.
type Category struct {
	ID   string
	Name string
	Slug string
}

// Article lifecycle states.
const (
	StatusDraft     = "draft"
	StatusInReview  = "in_review"
	StatusPublished = "published"
	StatusArchived  = "archived"
)

// ValidStatus reports whether the status is part of the controlled enum.
func ValidStatus(status string) bool {
	switch status {
	case StatusDraft, StatusInReview, StatusPublished, StatusArchived:
		return true
	default:
		return false
	}
}

// Article is the console view of an editorial document.
type Article struct {
	ID          string
	Title       string
	Slug        string
	Body        string
	CategoryID  string
	Tags        []string
	AuthorID    string
	Status      string
	Version     int
	CreatedAt   time.Time
	UpdatedAt   time.Time
	PublishedAt *time.Time
}

// Revision is an immutable snapshot of an article version.
type Revision struct {
	ID         string
	ArticleID  string
	Version    int
	Title      string
	Slug       string
	Body       string
	CategoryID string
	Tags       []string
	Status     string
	CreatedAt  time.Time
}

// Workflow actions accepted by POST /articles/{id}/transition.
const (
	ActionSubmit  = "submit"
	ActionApprove = "approve"
	ActionReject  = "reject"
	ActionArchive = "archive"
)

// ValidTransitionAction reports whether the action is part of the controlled enum.
func ValidTransitionAction(action string) bool {
	switch action {
	case ActionSubmit, ActionApprove, ActionReject, ActionArchive:
		return true
	default:
		return false
	}
}

// transitionTargets maps an action and its source status to the target status.
var transitionTargets = map[string]map[string]string{
	ActionSubmit:  {StatusDraft: StatusInReview},
	ActionApprove: {StatusInReview: StatusPublished},
	ActionReject:  {StatusInReview: StatusDraft},
	ActionArchive: {StatusPublished: StatusArchived},
}

// TransitionTarget returns the status an action leads to from the given state.
func TransitionTarget(action, from string) (string, bool) {
	targets, ok := transitionTargets[action]
	if !ok {
		return "", false
	}
	target, ok := targets[from]
	return target, ok
}

// Audit actions and target types (controlled enums).
const (
	AuditArticleCreate  = "article.create"
	AuditArticleUpdate  = "article.update"
	AuditArticleDelete  = "article.delete"
	AuditArticleSubmit  = "article.submit"
	AuditArticleApprove = "article.approve"
	AuditArticleReject  = "article.reject"
	AuditArticleArchive = "article.archive"
	AuditCategoryCreate = "category.create"
	AuditCategoryUpdate = "category.update"
	AuditCategoryDelete = "category.delete"
	AuditUserCreate     = "user.create"
	AuditUserActivate   = "user.activate"
	AuditUserDeactivate = "user.deactivate"

	TargetArticle  = "article"
	TargetCategory = "category"
	TargetUser     = "user"
)

// TransitionAuditAction maps a workflow action to its audit action.
func TransitionAuditAction(action string) (string, bool) {
	switch action {
	case ActionSubmit:
		return AuditArticleSubmit, true
	case ActionApprove:
		return AuditArticleApprove, true
	case ActionReject:
		return AuditArticleReject, true
	case ActionArchive:
		return AuditArticleArchive, true
	default:
		return "", false
	}
}

// AuditEvent is an append-only record of a successful mutation.
type AuditEvent struct {
	ID         string
	ActorID    string
	Action     string
	TargetType string
	TargetID   string
	Timestamp  time.Time
	RequestID  string
	Details    map[string]any
}
