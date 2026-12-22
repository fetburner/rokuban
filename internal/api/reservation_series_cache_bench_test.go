package api

import (
	"context"
	"fmt"
	"os"
	"slices"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// TestReservationSeriesCache_Benchmark は、予約一覧の実効シリーズを事前に計算して持つ案を、
// 今の本番の文と比べる判断用の測定である。製品の表は変えず、測定の DB に仮の表を作る。
// ROKUBAN_BENCH_DATABASE_URL の DB を TRUNCATE するので専用 DB を渡す。
//
// 比べる形:
//   - 現行: sqlc の ListReservationsFull（予約ごとに EPG の 1 行を引き、勝者の関数を 1 回呼ぶ）
//   - 予約の勝者キャッシュ: 予約の (site, program_id) ごとに、番組名と分類ルールの世代を添えて勝者を持つ。
//     名前か世代が合わない行だけ、その場で勝者の関数を呼ぶ
//   - EPG の勝者キャッシュ: 同じ形を EPG の全行について持つ
//
// どの形も、予約の順の series が現行と一致することを判定する。時間は t.Logf に出す。
func TestReservationSeriesCache_Benchmark(t *testing.T) {
	t.Parallel()
	benchURL := os.Getenv(shelfBenchmarkDatabaseURL)
	if benchURL == "" {
		t.Skip(shelfBenchmarkDatabaseURL + " not set")
	}
	ctx := context.Background()
	cfg, err := pgxpool.ParseConfig(benchURL)
	if err != nil {
		t.Fatal(err)
	}
	cfg.MinConns = 8
	cfg.MaxConns = 9
	cfg.ConnConfig.DefaultQueryExecMode = pgx.QueryExecModeCacheStatement
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)

	conn, err := pool.Acquire(ctx)
	if err != nil {
		t.Fatal(err)
	}
	seedReservationSeriesPoint(t, conn.Conn(), 2000, 134000, 50)
	if _, err := conn.Exec(ctx, seriesCacheDDL, pgx.QueryExecModeSimpleProtocol); err != nil {
		t.Fatalf("creating cache tables: %v", err)
	}
	var version string
	if err := conn.QueryRow(ctx, `SELECT current_setting('server_version')`).Scan(&version); err != nil {
		t.Fatal(err)
	}
	t.Logf("条件: PostgreSQL %s、予約 2,000 件・EPG %d 件・分類ルール 50 本", version, countRows(t, conn.Conn(), "epg_programs"))

	current := sqlcQueryText(t, "../db/sqlcgen/reservations.sql.go", "listReservationsFull")
	reservationCache := cachedSeriesSQL(t, current, "bench_reservation_series_cache")
	epgCache := cachedSeriesSQL(t, current, "bench_epg_series_cache")

	// 書き込みの費用: 全件を作り直す時間（ルールの追加・削除・順位の変更で要る）
	for _, c := range []struct{ name, sql string }{
		{"予約の勝者キャッシュを作り直す", rebuildReservationCache},
		{"EPG の勝者キャッシュを作り直す", rebuildEPGCache},
	} {
		var ds []time.Duration
		for range 5 {
			start := time.Now()
			if _, err := conn.Exec(ctx, c.sql, pgx.QueryExecModeSimpleProtocol); err != nil {
				t.Fatalf("%s: %v", c.name, err)
			}
			ds = append(ds, time.Since(start))
		}
		t.Logf("書き込み %s: %s", c.name, durations(ds))
	}
	// 予約 1 件の作成で要る 1 行の評価
	{
		var ds []time.Duration
		for i := range 50 {
			start := time.Now()
			if _, err := conn.Exec(ctx, upsertOneReservationCache, int64(i+1)); err != nil {
				t.Fatal(err)
			}
			ds = append(ds, time.Since(start))
		}
		t.Logf("書き込み 予約 1 件の勝者を書く: %s", durations(ds))
	}
	conn.Release()

	want := seriesOf(t, pool, current)
	for _, f := range []struct{ name, sql string }{{"予約の勝者キャッシュ", reservationCache}, {"EPG の勝者キャッシュ", epgCache}} {
		if got := seriesOf(t, pool, f.sql); !slices.Equal(got, want) {
			t.Fatalf("%s の series が現行と違う（%d 行中の最初の差 %s）", f.name, len(want), firstDiff(got, want))
		}
	}

	forms := []struct{ name, sql string }{{"現行", current}, {"予約の勝者キャッシュ", reservationCache}, {"EPG の勝者キャッシュ", epgCache}}
	for _, workers := range []int{1, 4, 8} {
		for _, f := range forms {
			t.Logf("読み取り 全件が新しい・更新なし %s 並列 %d: %s", f.name, workers, measureParallel(t, pool, f.sql, workers, nil))
		}
	}
	// 更新あり: 250 ms ごとに予約の番組の名前を 1 件変える。キャッシュはその行だけ外れ、その場で評価する。
	for _, workers := range []int{1, 4, 8} {
		for _, f := range forms {
			t.Logf("読み取り 更新あり %s 並列 %d: %s", f.name, workers, measureParallel(t, pool, f.sql, workers, renameEveryQuarterSecond))
		}
	}
	// 分類ルールを変えた直後（世代が進み、作り直す前）: 全行が外れて、その場で評価する
	if _, err := pool.Exec(ctx, `UPDATE bench_label_rule_generation SET generation = generation + 1`); err != nil {
		t.Fatal(err)
	}
	if got := seriesOf(t, pool, reservationCache); !slices.Equal(got, want) {
		t.Fatalf("世代が進んだ後の series が現行と違う: %s", firstDiff(got, want))
	}
	for _, f := range forms {
		t.Logf("読み取り 世代が進んだ直後 %s 並列 1: %s", f.name, measureParallel(t, pool, f.sql, 1, nil))
	}
}

const seriesCacheDDL = `
DROP TABLE IF EXISTS bench_reservation_series_cache, bench_epg_series_cache, bench_label_rule_generation;
CREATE TABLE bench_label_rule_generation (generation bigint NOT NULL);
INSERT INTO bench_label_rule_generation VALUES (1);
CREATE TABLE bench_reservation_series_cache (
  site text NOT NULL, program_id bigint NOT NULL, name text NOT NULL, generation bigint NOT NULL, rule_id bigint,
  PRIMARY KEY (site, program_id));
CREATE TABLE bench_epg_series_cache (
  site text NOT NULL, program_id bigint NOT NULL, name text NOT NULL, generation bigint NOT NULL, rule_id bigint,
  PRIMARY KEY (site, program_id));
`

const rebuildReservationCache = `
TRUNCATE bench_reservation_series_cache;
INSERT INTO bench_reservation_series_cache (site, program_id, name, generation, rule_id)
SELECT r.site, r.program_id, e.name, (SELECT generation FROM bench_label_rule_generation), public.label_rule_winner(e.name)
FROM reservations r JOIN epg_programs e ON e.site = r.site AND e.program_id = r.program_id;
ANALYZE bench_reservation_series_cache;
`

const rebuildEPGCache = `
TRUNCATE bench_epg_series_cache;
INSERT INTO bench_epg_series_cache (site, program_id, name, generation, rule_id)
SELECT e.site, e.program_id, e.name, (SELECT generation FROM bench_label_rule_generation), public.label_rule_winner(e.name)
FROM epg_programs e;
ANALYZE bench_epg_series_cache;
`

const upsertOneReservationCache = `
INSERT INTO bench_reservation_series_cache (site, program_id, name, generation, rule_id)
SELECT r.site, r.program_id, e.name, (SELECT generation FROM bench_label_rule_generation), public.label_rule_winner(e.name)
FROM (SELECT site, program_id FROM reservations ORDER BY site, program_id OFFSET $1 LIMIT 1) r
JOIN epg_programs e ON e.site = r.site AND e.program_id = r.program_id
ON CONFLICT (site, program_id) DO UPDATE SET name = EXCLUDED.name, generation = EXCLUDED.generation, rule_id = EXCLUDED.rule_id
`

// cachedSeriesSQL は現行の文の勝者の評価を、キャッシュの表を引いて外れた行だけ評価する形に置き換える。
// 外れた行だけ評価させるため、勝者の関数は CASE の枝に置く。LATERAL で引いて「外れたときだけ」の条件を
// 付ける形は、プランナが条件を結合の後ろへ回し、全行で関数を呼んだ（EXPLAIN で確かめた）。
func cachedSeriesSQL(t *testing.T, current, table string) string {
	t.Helper()
	oldJoin := `LEFT JOIN LATERAL public.label_rule_match(p.name) m ON true
LEFT JOIN label_rules lr ON lr.id = m.id`
	if !strings.Contains(current, oldJoin) {
		t.Fatalf("the current query no longer has the winner join:\n%s", current)
	}
	newJoin := fmt.Sprintf(`LEFT JOIN %s c ON c.site = r.site AND c.program_id = r.program_id AND c.name = p.name
    AND c.generation = (SELECT generation FROM bench_label_rule_generation)
LEFT JOIN label_rules lr ON lr.id = CASE WHEN c.site IS NOT NULL THEN c.rule_id ELSE public.label_rule_winner(p.name) END`, table)
	return strings.Replace(current, oldJoin, newJoin, 1)
}

// seriesOf は文を実行し、予約の順の (site, program_id, series) を返す。
func seriesOf(t *testing.T, pool *pgxpool.Pool, sql string) []string {
	t.Helper()
	rows, err := pool.Query(context.Background(), sql)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		vals, err := rows.Values()
		if err != nil {
			t.Fatal(err)
		}
		fd := rows.FieldDescriptions()
		var site, program, series any
		for i, f := range fd {
			switch f.Name {
			case "site":
				if site == nil {
					site = vals[i]
				}
			case "program_id":
				if program == nil {
					program = vals[i]
				}
			case "series":
				series = vals[i]
			}
		}
		out = append(out, fmt.Sprint(site, "/", program, "/", series))
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	return out
}

func firstDiff(got, want []string) string {
	for i := range min(len(got), len(want)) {
		if got[i] != want[i] {
			return fmt.Sprintf("%d 行目 got=%s want=%s", i, got[i], want[i])
		}
	}
	return fmt.Sprintf("行数 got=%d want=%d", len(got), len(want))
}

// renameEveryQuarterSecond は、予約の番組の名前を 250 ms ごとに 1 件変える。
func renameEveryQuarterSecond(ctx context.Context, pool *pgxpool.Pool) {
	tick := time.NewTicker(250 * time.Millisecond)
	defer tick.Stop()
	for i := 0; ; i++ {
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
			_, _ = pool.Exec(ctx, `
UPDATE epg_programs e SET name = e.name || '＊'
FROM (SELECT site, program_id FROM reservations ORDER BY site, program_id OFFSET $1 LIMIT 1) r
WHERE e.site = r.site AND e.program_id = r.program_id`, int64(i%2000))
		}
	}
}

// measureParallel は workers 本で文を回し、捨てる 8 回の後の 120 標本の分布を返す。
func measureParallel(t *testing.T, pool *pgxpool.Pool, sql string, workers int, background func(context.Context, *pgxpool.Pool)) string {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	var bg sync.WaitGroup
	if background != nil {
		bg.Go(func() { background(ctx, pool) })
	}
	run := func() (time.Duration, error) {
		start := time.Now()
		rows, err := pool.Query(ctx, sql)
		if err != nil {
			return 0, err
		}
		for rows.Next() {
			if _, err := rows.Values(); err != nil {
				rows.Close()
				return 0, err
			}
		}
		rows.Close()
		return time.Since(start), rows.Err()
	}
	for range 8 {
		if _, err := run(); err != nil {
			t.Fatal(err)
		}
	}
	const samples = 120
	var next atomic.Int64
	var mu sync.Mutex
	var ds []time.Duration
	var wg sync.WaitGroup
	for range workers {
		wg.Go(func() {
			for next.Add(1) <= samples {
				d, err := run()
				if err != nil {
					t.Error(err)
					return
				}
				mu.Lock()
				ds = append(ds, d)
				mu.Unlock()
			}
		})
	}
	wg.Wait()
	cancel()
	bg.Wait()
	return durations(ds)
}

// durations は p50 / p95 / p99 / 最大と 50 ms 超の件数を返す。
func durations(ds []time.Duration) string {
	s := slices.Clone(ds)
	sort.Slice(s, func(i, j int) bool { return s[i] < s[j] })
	q := func(p float64) float64 {
		i := int(p*float64(len(s))+0.999999) - 1
		return float64(s[max(i, 0)].Microseconds()) / 1000
	}
	over := 0
	for _, d := range s {
		if d > 50*time.Millisecond {
			over++
		}
	}
	return fmt.Sprintf("p50 %.1f / p95 %.1f / p99 %.1f / 最大 %.1f ms、50 ms 超 %d/%d", q(0.5), q(0.95), q(0.99), q(1), over, len(s))
}

func countRows(t *testing.T, conn *pgx.Conn, table string) int {
	t.Helper()
	var n int
	if err := conn.QueryRow(context.Background(), "SELECT count(*) FROM "+table).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}
