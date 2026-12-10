package articles

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestListHandler(t *testing.T) {
	for _, test := range []struct {
		name string
		list List
		want int
	}{
		{"fixture", Fixture, http.StatusOK},
		{"unavailable", func(context.Context) ([]Article, error) { return nil, errors.New("storage unavailable") }, http.StatusServiceUnavailable},
	} {
		t.Run(test.name, func(t *testing.T) {
			recorder := httptest.NewRecorder()
			ListHandler(test.list).ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/api/articles", nil))
			if recorder.Code != test.want {
				t.Errorf("status = %d, want %d", recorder.Code, test.want)
			}
		})
	}
}
