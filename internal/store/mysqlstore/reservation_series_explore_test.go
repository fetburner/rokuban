package mysqlstore

import (
	"context"
	"database/sql"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/fetburner/rokuban/internal/mysqltest"
	"github.com/fetburner/rokuban/internal/store"
)

// 一時的な探索。PR に入れない。
func TestReservationSeriesExplore_MySQL(t *testing.T) {
	if os.Getenv(reservationSeriesBenchEnv) != "1" {
		t.Skip()
	}
	ctx := context.Background()
	db := mysqltest.SetupDB(t)
	loadReservationSeriesBench(t, ctx, db)
	addReservationSeriesBenchRules(t, ctx, db)
	reservations := NewReservations(db)

	query := func(q string) seriesRead {
		return func(ctx context.Context) (map[int64]string, error) {
			rows, err := db.QueryContext(ctx, q)
			if err != nil {
				return nil, err
			}
			defer func() { _ = rows.Close() }()
			var details []store.ReservationDetails
			for rows.Next() {
				d, err := scanReservationDetails(rows)
				if err != nil {
					return nil, err
				}
				details = append(details, d)
			}
			return seriesOf(details), rows.Err()
		}
	}
	cteValue := func(table string) string {
		return `COALESCE((
           SELECT k.value_key FROM ` + table + ` k
           WHERE p.search_name COLLATE utf8mb4_0900_bin LIKE k.pattern ESCAPE '!'
           ORDER BY k.priority DESC, k.id
           LIMIT 1
       ), p.series_key) COLLATE utf8mb4_0900_bin`
	}
	cte := `WITH label_rule_patterns AS (SELECT lr.value_key, CONCAT('%', lr.keyword_key, '%') COLLATE utf8mb4_0900_bin AS pattern, lr.priority, lr.id FROM label_rules lr)`
	series := func(value string) string {
		return `(SELECT ` + value + ` FROM epg_programs p WHERE p.site = r.site AND p.program_id = r.program_id)`
	}
	variant := func(prefix, value, hint string) string {
		cols := reservationDetailsColumns
		if hint != "" {
			cols = strings.Replace(cols, "SELECT", "SELECT "+hint, 1)
		}
		return prefix + cols + "\n        " + series(value) + "\n" + reservationJoins + ` ORDER BY r.site, s.start_at`
	}
	// 規則の鍵を 1 回だけ求める一時表。
	setupTemp := func() {
		if _, err := db.ExecContext(ctx, `CREATE TABLE tmp_patterns AS SELECT lr.value_key, CONCAT('%', lr.keyword_key, '%') COLLATE utf8mb4_0900_bin AS pattern, lr.priority, lr.id FROM label_rules lr`); err != nil {
			t.Fatalf("temp: %v", err)
		}
	}
	setupTemp()

	cases := []struct {
		name string
		read seriesRead
	}{
		{"今の形", func(ctx context.Context) (map[int64]string, error) {
			d, err := reservations.ListReservations(ctx)
			return seriesOf(d), err
		}},
		{"分類なし", func(ctx context.Context) (map[int64]string, error) {
			d, err := reservations.ListReservationsWithoutSeries(ctx)
			return seriesOf(d), err
		}},
		{"CTE", query(variant(cte, cteValue("label_rule_patterns"), ""))},
		{"CTE+NO_MERGE", query(variant(cte, cteValue("label_rule_patterns"), "/*+ NO_MERGE(label_rule_patterns) */"))},
		{"実表（鍵を求め済み）", query(variant("", cteValue("tmp_patterns"), ""))},
	}
	var want map[int64]string
	for round := 0; round < 2; round++ {
		for _, c := range cases {
			low, median, got, _ := measureSeriesRead(t, ctx, c.read, 5)
			t.Logf("%s: 最小 %s 中央値 %s（%d 件）", c.name, formatMs(low), formatMs(median), len(got))
			if c.name == "今の形" {
				want = got
			} else if c.name != "分類なし" {
				for id, w := range want {
					if got[id] != w {
						t.Fatalf("%s: 番組 %d の series %s、今の形 %s", c.name, id, got[id], w)
					}
				}
			}
		}
	}
	explain := func(name, q string) {
		var plan string
		start := time.Now()
		if err := db.QueryRowContext(ctx, "EXPLAIN ANALYZE "+q).Scan(&plan); err != nil {
			t.Logf("EXPLAIN %s: %v", name, err)
			return
		}
		t.Logf("EXPLAIN ANALYZE %s（%s）:\n%s", name, time.Since(start).Round(time.Millisecond), plan)
	}
	explain("今の形", reservationDetailsQuery+` ORDER BY r.site, s.start_at`)
	explain("CTE", variant(cte, cteValue("label_rule_patterns"), ""))
	explain("CTE+NO_MERGE", variant(cte, cteValue("label_rule_patterns"), "/*+ NO_MERGE(label_rule_patterns) */"))
	_ = sql.ErrNoRows
}
