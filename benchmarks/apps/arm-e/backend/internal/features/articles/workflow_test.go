package articles

import (
	"net/http"
	"testing"
	"time"

	"example.com/orangecode/arm-e/internal/platform"
)

// TestWorkflowTransitions checks the role and state machine before any write.
func TestWorkflowTransitions(t *testing.T) {
	moment := time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)
	tests := []struct {
		name      string
		action    string
		status    string
		moderator bool
		wantState string
		wantCode  string
	}{
		{"submit draft", ActionSubmit, StatusDraft, false, StatusInReview, ""},
		{"submit in review", ActionSubmit, StatusInReview, false, "", platform.CodeInvalidStateTransition},
		{"submit published", ActionSubmit, StatusPublished, false, "", platform.CodeInvalidStateTransition},
		{"approve without moderator", ActionApprove, StatusInReview, false, "", platform.CodeForbidden},
		{"reject without moderator", ActionReject, StatusInReview, false, "", platform.CodeForbidden},
		{"archive without moderator", ActionArchive, StatusPublished, false, "", platform.CodeForbidden},
		{"approve in review", ActionApprove, StatusInReview, true, StatusPublished, ""},
		{"approve draft", ActionApprove, StatusDraft, true, "", platform.CodeInvalidStateTransition},
		{"reject in review", ActionReject, StatusInReview, true, StatusDraft, ""},
		{"reject published", ActionReject, StatusPublished, true, "", platform.CodeInvalidStateTransition},
		{"archive published", ActionArchive, StatusPublished, true, StatusArchived, ""},
		{"archive draft", ActionArchive, StatusDraft, true, "", platform.CodeInvalidStateTransition},
		{"approve archived", ActionApprove, StatusArchived, true, "", platform.CodeInvalidStateTransition},
		{"archive archived", ActionArchive, StatusArchived, true, "", platform.CodeInvalidStateTransition},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			state := &platform.State{Header: http.Header{}}
			next, auditAction, publishedAt, err := nextState(state, record{Status: test.status}, test.action, test.moderator, moment)
			if test.wantCode != "" {
				if err == nil {
					t.Fatalf("nextState must fail with %s", test.wantCode)
				}
				if state.Code != test.wantCode {
					t.Fatalf("code = %q, want %s", state.Code, test.wantCode)
				}
				return
			}
			if err != nil {
				t.Fatalf("nextState returned %v", err)
			}
			if next != test.wantState {
				t.Fatalf("state = %q, want %q", next, test.wantState)
			}
			if auditAction == "" {
				t.Fatal("an allowed transition needs an audit action")
			}
			if next == StatusPublished && (publishedAt == nil || !publishedAt.Equal(moment)) {
				t.Fatalf("publishing must stamp publishedAt, got %v", publishedAt)
			}
			if next != StatusPublished && publishedAt != nil {
				t.Fatalf("%s must not stamp publishedAt", next)
			}
		})
	}
}

// TestAuditActionsAreControlled keeps the transition actions inside the enum.
func TestAuditActionsAreControlled(t *testing.T) {
	allowed := map[string]bool{
		platform.ActionArticleSubmit: true, platform.ActionArticleApprove: true,
		platform.ActionArticleReject: true, platform.ActionArticleArchive: true,
	}
	for _, action := range []string{ActionSubmit, ActionApprove, ActionReject, ActionArchive} {
		_, auditAction, _, err := nextState(&platform.State{Header: http.Header{}},
			record{Status: StatusDraft}, action, true, time.Now())
		if err != nil && auditAction != "" {
			t.Fatalf("a rejected transition must not name an audit action: %q", auditAction)
		}
		if err == nil && !allowed[auditAction] {
			t.Fatalf("audit action %q is outside the controlled enum", auditAction)
		}
	}
}
