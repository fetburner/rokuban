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

// TestReservationSeriesCache_Benchmark は、予約一覧の勝者を予約ごとに持つ形（reservation_series_cache、#2719）を、
// 持つ前の形と比べる測定である。ROKUBAN_BENCH_DATABASE_URL の DB を TRUNCATE するので専用 DB を渡す。
//
// 比べる形:
//   - 持つ前: 本番の ListReservationsFull から勝者の行の結合を外し、予約ごとに勝者の関数を呼ぶ形に戻したもの
//   - 本番: sqlc の ListReservationsFull（番組名と世代が合う行は持っている勝者を使い、外れた行だけ関数を呼ぶ）
//
// 本番の形の series が、書き直した直後と、世代が進んだ直後（書き直す前）に、持つ前の形と全行一致することを判定する。
// 時間は t.Logf に出す。書き込みは、全件の書き直し（世代が進んだ後の再評価）と、外れの無い書き直し
// （ruler のパスのたびに走る分）を測る。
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
	var version string
	if err := conn.QueryRow(ctx, `SELECT current_setting('server_version')`).Scan(&version); err != nil {
		t.Fatal(err)
	}
	t.Logf("条件: PostgreSQL %s、予約 2,000 件・EPG %d 件・分類ルール 50 本", version, countRows(t, conn.Conn(), "epg_programs"))

	shipped := sqlcQueryText(t, "../db/sqlcgen/reservations.sql.go", "listReservationsFull")
	before := uncachedSeriesSQL(t, shipped)
	recheck := sqlcQueryText(t, "../db/sqlcgen/reservation_series_cache.sql.go", "recheckReservationSeriesCache")
	refresh := sqlcQueryText(t, "../db/sqlcgen/reservation_series_cache.sql.go", "refreshReservationSeriesCache")

	{
		var ds []time.Duration
		for range 5 {
			if _, err := conn.Exec(ctx, "TRUNCATE reservation_series_cache"); err != nil {
				t.Fatal(err)
			}
			start := time.Now()
			if _, err := conn.Exec(ctx, recheck); err != nil {
				t.Fatalf("rechecking every reservation: %v", err)
			}
			ds = append(ds, time.Since(start))
		}
		t.Logf("書き込み 空から全件を書く: %s", durations(ds))
	}
	{
		var ds []time.Duration
		for range 50 {
			start := time.Now()
			if _, err := conn.Exec(ctx, recheck); err != nil {
				t.Fatalf("rechecking with nothing changed: %v", err)
			}
			ds = append(ds, time.Since(start))
		}
		t.Logf("書き込み 変化の無い全件の計算し直し（全件の再評価の後）: %s", durations(ds))
	}
	{
		var ds []time.Duration
		for range 50 {
			start := time.Now()
			if _, err := conn.Exec(ctx, refresh, "bench"); err != nil {
				t.Fatalf("refreshing with nothing stale: %v", err)
			}
			ds = append(ds, time.Since(start))
		}
		t.Logf("書き込み 外れの無い書き直し（ruler のパスの後）: %s", durations(ds))
	}
	if _, err := conn.Exec(ctx, "ANALYZE reservation_series_cache"); err != nil {
		t.Fatal(err)
	}
	conn.Release()

	want := seriesOf(t, pool, before)
	if got := seriesOf(t, pool, shipped); !slices.Equal(got, want) {
		t.Fatalf("書き直した直後の series が持つ前の形と違う（%d 行中の最初の差 %s）", len(want), firstDiff(got, want))
	}

	forms := []struct{ name, sql string }{{"持つ前", before}, {"本番", shipped}}
	for _, workers := range []int{1, 4, 8} {
		for _, f := range forms {
			t.Logf("読み取り 更新なし %s 並列 %d: %s", f.name, workers, measureParallel(t, pool, f.sql, workers, nil))
		}
	}
	for _, workers := range []int{1, 4, 8} {
		for _, f := range forms {
			t.Logf("読み取り 更新あり %s 並列 %d: %s", f.name, workers, measureParallel(t, pool, f.sql, workers, renameEveryQuarterSecond))
		}
	}
	if _, err := pool.Exec(ctx, `
INSERT INTO label_rule_generation (generation) VALUES (1)
ON CONFLICT (singleton) DO UPDATE SET generation = label_rule_generation.generation + 1`); err != nil {
		t.Fatal(err)
	}
	if got := seriesOf(t, pool, shipped); !slices.Equal(got, seriesOf(t, pool, before)) {
		t.Fatalf("世代が進んだ直後の series が持つ前の形と違う: %s", firstDiff(got, seriesOf(t, pool, before)))
	}
	for _, f := range forms {
		t.Logf("読み取り 世代が進んだ直後 %s 並列 1: %s、勝者の関数の呼び出し %d 回", f.name, measureParallel(t, pool, f.sql, 1, nil), winnerCalls(t, pool, f.sql))
	}
}

// winnerCalls は、sql を 1 回読む間に勝者の関数（label_rule_winner）を呼んだ回数を返す。
func winnerCalls(t *testing.T, pool *pgxpool.Pool, sql string) int64 {
	t.Helper()
	ctx := context.Background()
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if _, err := tx.Exec(ctx, `SET LOCAL track_functions = 'all'`); err != nil {
		t.Fatal(err)
	}
	rows, err := tx.Query(ctx, sql)
	if err != nil {
		t.Fatal(err)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	var calls int64
	if err := tx.QueryRow(ctx, `SELECT COALESCE(pg_stat_get_xact_function_calls('public.label_rule_winner(text)'::regprocedure), 0)`).Scan(&calls); err != nil {
		t.Fatal(err)
	}
	return calls
}

// uncachedSeriesSQL は、本番の文から勝者の行の結合を外し、予約ごとに勝者の関数を呼ぶ持つ前の形を作る。
func uncachedSeriesSQL(t *testing.T, shipped string) string {
	t.Helper()
	cachedJoin := `LEFT JOIN reservation_series_cache c
    ON c.site = r.site AND c.program_id = r.program_id AND c.name = p.name
   AND c.generation = COALESCE((SELECT g.generation FROM label_rule_generation g), 0)`
	cachedValue := `COALESCE(
           (SELECT CAST(lr.value_key AS text) FROM label_rules lr
            WHERE lr.id = CASE WHEN c.site IS NOT NULL THEN c.label_rule_id ELSE public.label_rule_winner(p.name) END),
           p.series_key) AS series`
	if !strings.Contains(shipped, cachedJoin) || !strings.Contains(shipped, cachedValue) {
		t.Fatalf("the shipped query no longer has the kept-winner join and value:\n%s", shipped)
	}
	before := strings.Replace(shipped, cachedJoin, `LEFT JOIN LATERAL public.label_rule_match(p.name) m ON true
LEFT JOIN label_rules lr ON lr.id = m.id`, 1)
	return strings.Replace(before, cachedValue, `COALESCE(CAST(lr.value_key AS text), p.series_key) AS series`, 1)
}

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
