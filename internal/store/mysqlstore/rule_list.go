package mysqlstore

import (
	"context"
	"database/sql"
	"fmt"

	"github.com/fetburner/rokuban/internal/store"
)

// loadAllRuleChildren は全ての親を読んだ同じ tx から、各子表を 1 文ずつ読む。
// 外部キーで全ての子が同じスナップショットの親に属する。
func loadAllRuleChildren(ctx context.Context, tx *sql.Tx, rules []store.Rule) error {
	byID := make(map[int64]*store.Rule, len(rules))
	for i := range rules {
		r := &rules[i]
		r.TextMatches = []store.RuleTextMatch{}
		r.Services = []store.RuleService{}
		r.ChannelTypes = []string{}
		r.Genres = []int16{}
		r.Times = []store.RuleTimeWindow{}
		r.Sites = []string{}
		byID[r.ID] = r
	}
	if err := appendAllRuleChildren(ctx, tx, byID, "text matches", `
 SELECT rule_id, target, mode, value, case_sensitive, negate FROM rule_text_matches ORDER BY rule_id, seq`,
		func(r *sql.Rows) (int64, store.RuleTextMatch, error) {
			var id int64
			var x store.RuleTextMatch
			err := r.Scan(&id, &x.Target, &x.Mode, &x.Value, &x.CaseSensitive, &x.Negate)
			return id, x, err
		}, func(r *store.Rule, x store.RuleTextMatch) { r.TextMatches = append(r.TextMatches, x) }); err != nil {
		return err
	}
	if err := appendAllRuleChildren(ctx, tx, byID, "services", `
 SELECT rule_id, network_id, service_id FROM rule_services ORDER BY rule_id, network_id, service_id`,
		func(r *sql.Rows) (int64, store.RuleService, error) {
			var id int64
			var x store.RuleService
			err := r.Scan(&id, &x.NetworkID, &x.ServiceID)
			return id, x, err
		}, func(r *store.Rule, x store.RuleService) { r.Services = append(r.Services, x) }); err != nil {
		return err
	}
	if err := appendAllRuleChildren(ctx, tx, byID, "channel types", `
 SELECT rule_id, channel_type FROM rule_channel_types ORDER BY rule_id, channel_type`,
		func(r *sql.Rows) (int64, string, error) {
			var id int64
			var x string
			err := r.Scan(&id, &x)
			return id, x, err
		}, func(r *store.Rule, x string) { r.ChannelTypes = append(r.ChannelTypes, x) }); err != nil {
		return err
	}
	if err := appendAllRuleChildren(ctx, tx, byID, "genres", `
 SELECT rule_id, genre_lv1 FROM rule_genres ORDER BY rule_id, genre_lv1`,
		func(r *sql.Rows) (int64, int16, error) {
			var id int64
			var x int16
			err := r.Scan(&id, &x)
			return id, x, err
		}, func(r *store.Rule, x int16) { r.Genres = append(r.Genres, x) }); err != nil {
		return err
	}
	if err := appendAllRuleChildren(ctx, tx, byID, "time windows", `
 SELECT rule_id, weekdays, start_sec, end_sec FROM rule_times ORDER BY rule_id, seq`,
		func(r *sql.Rows) (int64, store.RuleTimeWindow, error) {
			var id int64
			var x store.RuleTimeWindow
			err := r.Scan(&id, &x.Weekdays, &x.StartSec, &x.EndSec)
			return id, x, err
		}, func(r *store.Rule, x store.RuleTimeWindow) { r.Times = append(r.Times, x) }); err != nil {
		return err
	}
	return appendAllRuleChildren(ctx, tx, byID, "sites", `
 SELECT rule_id, site FROM rule_sites ORDER BY rule_id, site`,
		func(r *sql.Rows) (int64, string, error) {
			var id int64
			var x string
			err := r.Scan(&id, &x)
			return id, x, err
		}, func(r *store.Rule, x string) { r.Sites = append(r.Sites, x) })
}

// appendAllRuleChildren は子表の行をそのまま親へ足し、一時コピーを作らない。
func appendAllRuleChildren[T any](ctx context.Context, tx *sql.Tx, byID map[int64]*store.Rule, label, query string,
	scan func(*sql.Rows) (int64, T, error), add func(*store.Rule, T),
) error {
	rows, err := tx.QueryContext(ctx, query)
	if err != nil {
		return fmt.Errorf("querying all rule %s: %w", label, err)
	}
	defer func() { _ = rows.Close() }()
	for rows.Next() {
		id, child, err := scan(rows)
		if err != nil {
			return fmt.Errorf("scanning all rule %s: %w", label, err)
		}
		add(byID[id], child)
	}
	if err := rows.Err(); err != nil {
		return fmt.Errorf("reading all rule %s: %w", label, err)
	}
	return nil
}
