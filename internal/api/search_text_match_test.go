package api

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/fetburner/rokuban/internal/rulequery"
	"github.com/fetburner/rokuban/internal/store"
)

type textMatchSearchStore struct {
	store.ProgramSearch
	calls int
	err   error
}

func (s *textMatchSearchStore) ValidateRegex(context.Context, string) error {
	s.calls++
	return nil
}

func (s *textMatchSearchStore) SearchPrograms(_ context.Context, conditions rulequery.Conditions) ([]store.ProgramMatch, error) {
	s.calls++
	if err := rulequery.Validate(conditions); err != nil {
		return nil, err
	}
	return nil, s.err
}

type textMatchCapacityStore struct {
	store.Capacity
}

func (textMatchCapacityStore) PreviewCandidates(context.Context, []store.CapacityProgramRef, *int64) ([]store.CapacityPreviewCandidate, error) {
	return nil, nil
}

func (textMatchCapacityStore) ReadAllSites(context.Context) (store.CapacityInput, error) {
	return store.CapacityInput{}, nil
}

func TestSearchTextMatchHTTPValidation(t *testing.T) {
	t.Parallel()
	const valid = `{"textMatches":[{"target":"name","mode":"keyword","value":"news"}]}`
	cases := []struct {
		name      string
		body      string
		searchErr error
		status    int
		calls     int
		message   string
	}{
		{
			name:    "unknown target before regex validation",
			body:    `{"textMatches":[{"target":"name","mode":"keyword","value":"news"},{"target":"unknown","mode":"regex","value":"news"}]}`,
			status:  http.StatusBadRequest,
			message: `textMatches[1]: unknown target "unknown"`,
		},
		{
			name:    "unknown mode before search",
			body:    `{"textMatches":[{"target":"name","mode":"unknown","value":"news"}]}`,
			status:  http.StatusBadRequest,
			message: `textMatches[0]: unknown mode "unknown"`,
		},
		{name: "valid enum", body: valid, status: http.StatusOK, calls: 1},
		{name: "backend error", body: valid, searchErr: errors.New("store unavailable"), status: http.StatusInternalServerError, calls: 1},
	}
	for _, path := range []string{"/api/programs/search", "/api/capacity/preview"} {
		t.Run(path, func(t *testing.T) {
			for _, tc := range cases {
				t.Run(tc.name, func(t *testing.T) {
					search := &textMatchSearchStore{err: tc.searchErr}
					router := NewRouter(RouterConfig{
						ProgramSearch: search,
						CapacityStore: textMatchCapacityStore{},
						Sites:         []string{"default"},
					})
					req := httptest.NewRequest(http.MethodPost, path, strings.NewReader(tc.body))
					req.Header.Set("Content-Type", "application/json")
					rec := httptest.NewRecorder()
					router.ServeHTTP(rec, req)
					if rec.Code != tc.status {
						t.Errorf("status = %d, want %d (body=%s)", rec.Code, tc.status, rec.Body)
					}
					if search.calls != tc.calls {
						t.Errorf("search backend calls = %d, want %d", search.calls, tc.calls)
					}
					if tc.message != "" {
						var response ErrorResponse
						if err := json.NewDecoder(rec.Body).Decode(&response); err != nil {
							t.Fatal(err)
						}
						if response.Error != tc.message {
							t.Errorf("error = %q, want %q", response.Error, tc.message)
						}
					}
				})
			}
		})
	}
}
