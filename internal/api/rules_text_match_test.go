package api

import (
	"context"
	"errors"
	"testing"

	"github.com/fetburner/rokuban/internal/store"
)

type ruleEnumBoundaryStore struct {
	store.Rules
	writes int
}

func (s *ruleEnumBoundaryStore) Create(context.Context, store.RuleInput) (store.Rule, error) {
	s.writes++
	return store.Rule{}, errors.New("store Create should not be called for invalid text matches")
}

func (s *ruleEnumBoundaryStore) Update(context.Context, int64, store.RuleInput) (store.Rule, error) {
	s.writes++
	return store.Rule{}, errors.New("store Update should not be called for invalid text matches")
}

func TestRuleTextMatchEnumsAtAPI(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name    string
		invalid RuleTextMatch
		want    string
	}{
		{"target", RuleTextMatch{Target: "other", Mode: Keyword, Value: "x"}, `textMatches[1]: unknown target "other"`},
		{"mode", RuleTextMatch{Target: Name, Mode: "glob", Value: "x"}, `textMatches[1]: unknown mode "glob"`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fake := &ruleEnumBoundaryStore{}
			srv := &Server{ruleStore: fake}
			matches := []RuleTextMatch{{Target: Name, Mode: Keyword, Value: "valid"}, tc.invalid}
			in := RuleInput{Name: "rule", TextMatches: &matches}
			// OpenAPI ミドルウェアを介さずにハンドラ境界の拒否を検証する。
			created, err := srv.CreateRule(context.Background(), CreateRuleRequestObject{Body: &in})
			if bad, ok := created.(CreateRule400JSONResponse); err != nil || !ok || bad.Error != tc.want {
				t.Errorf("CreateRule = %#v, %v; want 400 with %q", created, err, tc.want)
			}
			updated, err := srv.UpdateRule(context.Background(), UpdateRuleRequestObject{Id: 1, Body: &in})
			if bad, ok := updated.(UpdateRule400JSONResponse); err != nil || !ok || bad.Error != tc.want {
				t.Errorf("UpdateRule = %#v, %v; want 400 with %q", updated, err, tc.want)
			}
			if fake.writes != 0 {
				t.Errorf("invalid text matches reached store %d times; want no writes", fake.writes)
			}
		})
	}
}
