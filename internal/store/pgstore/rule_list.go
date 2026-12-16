package pgstore

import (
	"context"
	"fmt"

	"github.com/fetburner/rokuban/internal/db/sqlcgen"
	"github.com/fetburner/rokuban/internal/rulequery"
	"github.com/fetburner/rokuban/internal/store"
)

// loadAllRuleChildren は全ての親を読んだ同じ tx から、各子表を 1 文ずつ読む。
// 外部キーで全ての子が byID の親に属する。複数の子表を JOIN して組を膨らませない。
func loadAllRuleChildren(ctx context.Context, q *sqlcgen.Queries, byID map[int64]*store.Rule) error {
	rows0, err := q.ListAllRuleTextMatches(ctx)
	if err != nil {
		return fmt.Errorf("listing all rule text matches: %w", err)
	}
	for _, x := range rows0 {
		r := byID[x.RuleID]
		r.TextMatches = append(r.TextMatches, store.RuleTextMatch{Target: rulequery.MatchTarget(x.Target), Mode: rulequery.MatchMode(x.Mode), Value: x.Value, CaseSensitive: x.CaseSensitive, Negate: x.Negate})
	}
	rows1, err := q.ListAllRuleServices(ctx)
	if err != nil {
		return fmt.Errorf("listing all rule services: %w", err)
	}
	for _, x := range rows1 {
		r := byID[x.RuleID]
		r.Services = append(r.Services, store.RuleService{NetworkID: x.NetworkID, ServiceID: x.ServiceID})
	}
	rows2, err := q.ListAllRuleChannelTypes(ctx)
	if err != nil {
		return fmt.Errorf("listing all rule channel types: %w", err)
	}
	for _, x := range rows2 {
		r := byID[x.RuleID]
		r.ChannelTypes = append(r.ChannelTypes, x.ChannelType)
	}
	rows3, err := q.ListAllRuleGenres(ctx)
	if err != nil {
		return fmt.Errorf("listing all rule genres: %w", err)
	}
	for _, x := range rows3 {
		r := byID[x.RuleID]
		r.Genres = append(r.Genres, x.GenreLv1)
	}
	rows4, err := q.ListAllRuleTimes(ctx)
	if err != nil {
		return fmt.Errorf("listing all rule time windows: %w", err)
	}
	for _, x := range rows4 {
		r := byID[x.RuleID]
		r.Times = append(r.Times, store.RuleTimeWindow{Weekdays: x.Weekdays, StartSec: x.StartSec, EndSec: x.EndSec})
	}
	rows5, err := q.ListAllRuleSites(ctx)
	if err != nil {
		return fmt.Errorf("listing all rule sites: %w", err)
	}
	for _, x := range rows5 {
		r := byID[x.RuleID]
		r.Sites = append(r.Sites, x.Site)
	}
	return nil
}
