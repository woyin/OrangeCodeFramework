package domain

import "testing"

func TestRoleCapabilities(t *testing.T) {
	tests := []struct {
		role      Role
		valid     bool
		canReview bool
	}{
		{RoleAdmin, true, true},
		{RoleEditor, true, true},
		{RoleAuthor, true, false},
		{Role("owner"), false, false},
		{Role(""), false, false},
	}
	for _, test := range tests {
		if got := test.role.Valid(); got != test.valid {
			t.Errorf("%q.Valid() = %v, want %v", test.role, got, test.valid)
		}
		if got := test.role.CanReview(); got != test.canReview {
			t.Errorf("%q.CanReview() = %v, want %v", test.role, got, test.canReview)
		}
	}
}

func TestValidStatus(t *testing.T) {
	for _, status := range []string{StatusDraft, StatusInReview, StatusPublished, StatusArchived} {
		if !ValidStatus(status) {
			t.Errorf("ValidStatus(%q) = false, want true", status)
		}
	}
	for _, status := range []string{"", "deleted", "DRAFT", "published "} {
		if ValidStatus(status) {
			t.Errorf("ValidStatus(%q) = true, want false", status)
		}
	}
}

func TestTransitionTarget(t *testing.T) {
	tests := []struct {
		action string
		from   string
		want   string
		ok     bool
	}{
		{ActionSubmit, StatusDraft, StatusInReview, true},
		{ActionSubmit, StatusInReview, "", false},
		{ActionSubmit, StatusPublished, "", false},
		{ActionSubmit, StatusArchived, "", false},
		{ActionApprove, StatusInReview, StatusPublished, true},
		{ActionApprove, StatusDraft, "", false},
		{ActionApprove, StatusArchived, "", false},
		{ActionReject, StatusInReview, StatusDraft, true},
		{ActionReject, StatusPublished, "", false},
		{ActionArchive, StatusPublished, StatusArchived, true},
		{ActionArchive, StatusArchived, "", false},
		{"publish", StatusDraft, "", false},
	}
	for _, test := range tests {
		got, ok := TransitionTarget(test.action, test.from)
		if ok != test.ok || got != test.want {
			t.Errorf("TransitionTarget(%q, %q) = (%q, %v), want (%q, %v)",
				test.action, test.from, got, ok, test.want, test.ok)
		}
	}
}

func TestTransitionAuditAction(t *testing.T) {
	tests := map[string]string{
		ActionSubmit:  AuditArticleSubmit,
		ActionApprove: AuditArticleApprove,
		ActionReject:  AuditArticleReject,
		ActionArchive: AuditArticleArchive,
	}
	for action, want := range tests {
		got, ok := TransitionAuditAction(action)
		if !ok || got != want {
			t.Errorf("TransitionAuditAction(%q) = (%q, %v), want (%q, true)", action, got, ok, want)
		}
	}
	if _, ok := TransitionAuditAction("unpublish"); ok {
		t.Error("TransitionAuditAction(\"unpublish\") must not be supported")
	}
}

func TestValidTransitionAction(t *testing.T) {
	for _, action := range []string{ActionSubmit, ActionApprove, ActionReject, ActionArchive} {
		if !ValidTransitionAction(action) {
			t.Errorf("ValidTransitionAction(%q) = false, want true", action)
		}
	}
	for _, action := range []string{"", "publish", "Submit"} {
		if ValidTransitionAction(action) {
			t.Errorf("ValidTransitionAction(%q) = true, want false", action)
		}
	}
}

func TestParseRole(t *testing.T) {
	if role, ok := ParseRole("editor"); !ok || role != RoleEditor {
		t.Errorf("ParseRole(\"editor\") = (%q, %v)", role, ok)
	}
	if _, ok := ParseRole("superuser"); ok {
		t.Error("ParseRole(\"superuser\") must fail")
	}
}
