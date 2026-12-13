package api

import (
	"net/http"

	"github.com/orangecms/arm-b/backend/internal/httpx"
)

func (s *Server) handleListAudit(w http.ResponseWriter, r *http.Request) {
	caller, ok := s.requireAuth(w, r, false)
	if !ok {
		return
	}
	if !s.requireAdmin(w, r, caller) {
		return
	}
	page, pageSize, err := parsePaging(r.URL.Query())
	if err != nil {
		writeValidation(w, r, err)
		return
	}
	events, total, err := s.store.ListAudit(r.Context(), page, pageSize)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	items := make([]auditJSON, 0, len(events))
	for _, event := range events {
		items = append(items, toAuditJSON(event))
	}
	httpx.WriteJSON(w, http.StatusOK, pageJSON{Items: items, Total: total, Page: page, PageSize: pageSize})
}
