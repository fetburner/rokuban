package api

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"os"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// TestReservationSeries_PlanAndHTTPBenchmark は予約一覧（GET /api/reservations）の実効シリーズを、
// 変更前の本番の文（予約ごとに epg_program_series を相関サブクエリで引く）と、現在の本番の文
// （sqlc の ListReservationsFull）で測る。ROKUBAN_BENCH_DATABASE_URL の DB を TRUNCATE するので専用 DB を渡す。
//
// 12 点（予約 200 / 500 / 2,000 件 × 予約外 EPG 0 / 134,000 件 × 分類ルール 0 / 50 本）ごとに測る。
//
//   - SQL: 両形を同じ接続で交互に 12 ラウンド回し、7 回目以降の中央値を出す。現在の本番の形は
//     internal/db/sqlcgen/reservations.sql.go の定数を読んで実行する（sqlc が出す文そのもの）。
//     実行は pgx の行を Values で読むまでを含む。両形の系列（予約の順の series）と行数・NULL 数が
//     一致することを判定する。速さは判定しない。
//   - 計画: EXPLAIN (ANALYZE, FORMAT JSON) で epg_programs を読んだ行数（返した行・フィルタと索引の
//     再確認で落とした行の和に、ループ数を掛けたもの）を数える。現在の本番の形は、予約外 EPG を足した点で
//     予約件数以下であることを判定する。ハブ（ListUpcomingProgramsBySeries）は、録画を 1 件作り、
//     その id を引数にして本番の文をそのまま EXPLAIN する。EPG を足した点では、ハブが EPG 全体の 1/10 未満しか
//     読まないことと、1 行以上を返すことを判定する。
//   - HTTP: 本番の GET /api/reservations と、実効シリーズを評価しない GET /api/reservations/schedule を
//     NewTestServer で交互に叩く（gzip を受け付ける）。10 回ずつ捨てた後、120 回ずつ測る。
//     経路ごとに p50 / p95 / p99 / 最大値と、50 ms を超えた件数、件数、伸長後と gzip 後の応答バイト数を出す。
//   - 確保量: 経路ごとに 120 回続けて叩いた前後の runtime.MemStats（TotalAlloc / Mallocs）の差を
//     1 要求あたりに割る。同じプロセスで動くサーバーの処理と、クライアントの本文の読み込み・伸長・
//     配列としての復号を含む。GC の回数は含むが、差分は確保の総量を表す。
//
// 判定は、系列・行数・NULL 数の一致と、計画の読み行数と、ハブが返す行の有無だけである。
// SQL・HTTP・確保量は t.Logf に別の行で出す。
func TestReservationSeries_PlanAndHTTPBenchmark(t *testing.T) {
	t.Parallel()
	benchURL := os.Getenv(shelfBenchmarkDatabaseURL)
	if benchURL == "" {
		t.Skip(shelfBenchmarkDatabaseURL + " not set")
	}
	ctx := context.Background()

	cfg, err := pgxpool.ParseConfig(benchURL)
	if err != nil {
		t.Fatalf("parsing %s: %v", shelfBenchmarkDatabaseURL, err)
	}
	// 棚の測定と同じく、1 本の接続で prepared statement のキャッシュを使う経路で測る。
	cfg.MinConns = 1
	cfg.MaxConns = 1
	cfg.ConnConfig.DefaultQueryExecMode = pgx.QueryExecModeCacheStatement
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		t.Fatalf("connecting benchmark database: %v", err)
	}
	t.Cleanup(pool.Close)
	// HTTP 経路は別の接続プールで動かす（ハンドラが接続を 2 本使っても止まらないように）。
	httpPool, err := pgxpool.New(ctx, benchURL)
	if err != nil {
		t.Fatalf("connecting benchmark database for HTTP: %v", err)
	}
	t.Cleanup(httpPool.Close)

	oldSQL := listReservationsFullBeforeChange
	newSQL := sqlcQueryText(t, "../db/sqlcgen/reservations.sql.go", "listReservationsFull")
	hubSQL := sqlcQueryText(t, "../db/sqlcgen/epg_series.sql.go", "listUpcomingProgramsBySeries")
	recheckSQL := sqlcQueryText(t, "../db/sqlcgen/reservation_series_cache.sql.go", "recheckReservationSeriesCache")

	conn, err := pool.Acquire(ctx)
	if err != nil {
		t.Fatalf("acquiring benchmark connection: %v", err)
	}
	defer conn.Release()

	for _, n := range []int{200, 500, 2_000} {
		for _, unrelated := range []int{0, 134_000} {
			for _, rules := range []int{0, 50} {
				name := fmt.Sprintf("%d reservations / +%d unrelated EPG / %d rules", n, unrelated, rules)
				t.Run(name, func(t *testing.T) {
					recordingID := seedReservationSeriesPoint(t, conn.Conn(), n, unrelated, rules)
					// 予約ごとに持つ勝者を、本番の全件の再評価と同じ文で書く。運用中の一覧は、規則の編集の直後を除いて
					// この状態で読む（docs/data/series.md「世代と書き手」）。
					if _, err := conn.Exec(ctx, recheckSQL); err != nil {
						t.Fatalf("writing the kept reservation series winners: %v", err)
					}
					measureReservationSeriesSQL(t, ctx, conn.Conn(), n, oldSQL, newSQL)
					measureReservationSeriesPlan(t, ctx, conn.Conn(), n, unrelated, rules, recordingID, oldSQL, newSQL, hubSQL)
					measureReservationSeriesHTTP(t, httpPool, n, unrelated, rules)
				})
			}
		}
	}
}

// seedReservationSeriesPoint は 1 点ぶんの予約・EPG・分類ルールを作り直し、録画を 1 件作って
// その id を返す。予約の seed は EPG の行を 1 / 100 欠く（series が NULL になる予約）。
// 録画のタイトルは予約 2 件目の番組名と同じにし、その実効シリーズがハブの値になるようにする。
func seedReservationSeriesPoint(t *testing.T, conn *pgx.Conn, reservations, unrelatedEPG, rules int) int64 {
	t.Helper()
	ctx := context.Background()
	seedReservationBenchmarkRange(t, conn, 1, reservations)
	if unrelatedEPG > 0 {
		seedUnrelatedEPGPrograms(t, conn, unrelatedEPG)
	}
	if _, err := conn.Exec(ctx, "TRUNCATE label_rules RESTART IDENTITY CASCADE"); err != nil {
		t.Fatalf("truncating label_rules: %v", err)
	}
	if rules > 0 {
		if _, err := conn.Exec(ctx, `
INSERT INTO label_rules (key, value, keyword, priority)
SELECT 'series', format('棚%s', i), format('シリーズ%s', lpad((i - 1)::text, 3, '0')), i % 3
FROM generate_series(1, $1::integer) AS s(i);
`, rules); err != nil {
			t.Fatalf("seeding %d label rules: %v", rules, err)
		}
	}
	if _, err := conn.Exec(ctx, "ANALYZE label_rules"); err != nil {
		t.Fatalf("analyzing label_rules: %v", err)
	}
	if _, err := conn.Exec(ctx, "TRUNCATE recordings RESTART IDENTITY CASCADE"); err != nil {
		t.Fatalf("truncating recordings: %v", err)
	}
	var recordingID int64
	if err := conn.QueryRow(ctx, `
INSERT INTO recordings (
  source, site, network_id, service_id, event_id, service_name, channel_type, channel,
  title, program_start_at, program_duration_ms, status, genres
)
VALUES (
  'manual', 'bench', 32678, 5168, 2, 'benchmark', 'GR', '27',
  'シリーズ001 第2回', timestamptz '2026-01-01 00:02:00+00', 1800000, 'finished',
  '[{"lv1": 7, "lv2": 0, "un1": 0, "un2": 0}]'::jsonb
)
RETURNING id
`).Scan(&recordingID); err != nil {
		t.Fatalf("inserting the benchmark recording: %v", err)
	}
	return recordingID
}

// measureReservationSeriesSQL は両形を交互に回し、結果の一致と中央値を出す。
func measureReservationSeriesSQL(t *testing.T, ctx context.Context, conn *pgx.Conn, n int, oldSQL, newSQL string) {
	t.Helper()
	const rounds, warmup = 12, 6
	var oldSamples, newSamples []time.Duration
	var oldSeries, newSeries []string
	for round := 0; round < rounds; round++ {
		for _, form := range []struct {
			query   string
			samples *[]time.Duration
			series  *[]string
		}{{oldSQL, &oldSamples, &oldSeries}, {newSQL, &newSamples, &newSeries}} {
			started := time.Now()
			series, err := queryReservationSeries(ctx, conn, form.query)
			elapsed := time.Since(started)
			if err != nil {
				t.Fatalf("running a reservation series form: %v", err)
			}
			if round >= warmup {
				*form.samples = append(*form.samples, elapsed)
			}
			if round > 0 && !slices.Equal(series, *form.series) {
				t.Fatalf("a reservation series form changed between rounds")
			}
			*form.series = series
		}
	}
	if !slices.Equal(oldSeries, newSeries) {
		t.Fatalf("series differ between the pre-change form and the current form (%d rows vs %d rows)",
			len(oldSeries), len(newSeries))
	}
	nulls := 0
	for _, v := range newSeries {
		if v == "<null>" {
			nulls++
		}
	}
	if len(newSeries) != n {
		t.Errorf("current form returned %d rows, want %d", len(newSeries), n)
	}
	if want := n / 100; nulls != want {
		t.Errorf("current form returned %d null series, want %d (reservations without an EPG row)", nulls, want)
	}
	t.Logf("[SQL] %d reservations: pre-change %s, current %s (median of rounds %d-%d; rows %d, null series %d)",
		n, median(oldSamples), median(newSamples), warmup+1, rounds, len(newSeries), nulls)
}

// measureReservationSeriesPlan は EPG の読み行数を、変更前の形・現在の形・ハブで数える。
// 予約外 EPG を足した点では、現在の形は予約件数以下、ハブは EPG 全体の 1/10 未満であることを判定する。
// 足さない点は EPG が小さく、計画が Seq Scan を選んでも判定に意味が無いので判定しない。
func measureReservationSeriesPlan(t *testing.T, ctx context.Context, conn *pgx.Conn, n, unrelated, rules int,
	recordingID int64, oldSQL, newSQL, hubSQL string) {
	t.Helper()
	oldReads := explainEPGReads(t, ctx, conn, oldSQL)
	newReads := explainEPGReads(t, ctx, conn, newSQL)
	if unrelated > 0 && newReads > float64(n) {
		t.Errorf("current form read %.0f epg_programs rows, want at most %d (one per reservation)", newReads, n)
	}

	var epgTotal int
	if err := conn.QueryRow(ctx, "SELECT count(*) FROM epg_programs").Scan(&epgTotal); err != nil {
		t.Fatalf("counting epg_programs: %v", err)
	}
	// 録画の実効シリーズは、分類ルールがあればその値、なければ自動キー。
	var recordingSeries *string
	if err := conn.QueryRow(ctx, "SELECT value FROM recording_series WHERE recording_id = $1", recordingID).
		Scan(&recordingSeries); err != nil {
		t.Fatalf("reading the recording's effective series: %v", err)
	}
	wantSeries := "シリーズ001"
	if rules > 0 {
		wantSeries = "棚2"
	}
	if recordingSeries == nil || *recordingSeries != wantSeries {
		t.Errorf("the recording's effective series = %s, want %q (%d rules)", seriesText(recordingSeries), wantSeries, rules)
	}
	hubReads := explainEPGReads(t, ctx, conn, hubSQL, recordingID)
	if unrelated > 0 && hubReads*10 >= float64(epgTotal) {
		t.Errorf("hub read %.0f epg_programs rows for the recording's series %q, want less than a tenth of %d",
			hubReads, seriesText(recordingSeries), epgTotal)
	}
	hubRows := countHubRows(t, ctx, conn, hubSQL, recordingID)
	if unrelated > 0 && hubRows < 1 {
		t.Errorf("hub returned %d rows for the recording's series %q, want at least 1 (the EPG rows are in the future)",
			hubRows, seriesText(recordingSeries))
	}
	t.Logf("[PLAN] %d reservations / %d EPG rows (%d rules): epg_programs rows read: pre-change %.0f, current %.0f; hub (recording series %s) read %.0f, returned %d rows",
		n, epgTotal, rules, oldReads, newReads, seriesText(recordingSeries), hubReads, hubRows)
}

// countHubRows は番組ハブの文を録画 id で実行し、返した行数を数える。
func countHubRows(t *testing.T, ctx context.Context, conn *pgx.Conn, query string, recordingID int64) int {
	t.Helper()
	rows, err := conn.Query(ctx, query, recordingID)
	if err != nil {
		t.Fatalf("running the hub statement: %v", err)
	}
	defer rows.Close()
	n := 0
	for rows.Next() {
		n++
	}
	if err := rows.Err(); err != nil {
		t.Fatalf("reading the hub rows: %v", err)
	}
	return n
}

// explainEPGReads は EXPLAIN (ANALYZE, FORMAT JSON) を実行し、epg_programs を読んだ行数を返す。
// args は query の引数（ハブの録画 id）。
func explainEPGReads(t *testing.T, ctx context.Context, conn *pgx.Conn, query string, args ...any) float64 {
	t.Helper()
	var raw []byte
	if err := conn.QueryRow(ctx, "EXPLAIN (ANALYZE, FORMAT JSON) "+query, args...).Scan(&raw); err != nil {
		t.Fatalf("explaining a statement: %v", err)
	}
	var plans []struct {
		Plan map[string]any `json:"Plan"`
	}
	if err := json.Unmarshal(raw, &plans); err != nil || len(plans) != 1 {
		t.Fatalf("decoding the EXPLAIN JSON: %v", err)
	}
	return epgRowsRead(plans[0].Plan)
}

// epgRowsRead は計画の木から epg_programs の読み行数を数える。走査ノードごとに、返した行・
// フィルタで落とした行・索引の再確認で落とした行を足し、ループ数を掛ける。
func epgRowsRead(node map[string]any) float64 {
	var total float64
	if node["Relation Name"] == "epg_programs" {
		rows := jsonNumber(node["Actual Rows"]) + jsonNumber(node["Rows Removed by Filter"]) +
			jsonNumber(node["Rows Removed by Index Recheck"])
		total += rows * jsonNumber(node["Actual Loops"])
	}
	children, _ := node["Plans"].([]any)
	for _, child := range children {
		if m, ok := child.(map[string]any); ok {
			total += epgRowsRead(m)
		}
	}
	return total
}

func jsonNumber(v any) float64 {
	f, _ := v.(float64)
	return f
}

// seriesText は実効シリーズを表示する。NULL は空文字ではなく "<NULL>" で表す。
func seriesText(v *string) string {
	if v == nil {
		return "<NULL>"
	}
	return *v
}

// measureReservationSeriesHTTP は本番の GET /api/reservations と GET /api/reservations/schedule の応答時間・
// 応答バイト数・確保量を測る。時間は両方を交互に GET して（gzip を受け付ける）、同じ時間帯の揺れを両方に載せる。
// 確保量は経路ごとに続けて GET した区間の差で出す（交互にすると経路ごとに分けられないため）。
func measureReservationSeriesHTTP(t *testing.T, pool *pgxpool.Pool, n, unrelated, rules int) {
	t.Helper()
	srv := NewTestServer(t, pool)
	client := srv.Client()
	// 予約画面の既定のシリーズ表示が読むのは compact の grouping=series である。
	paths := []string{"/api/reservations", "/api/reservations/compact?grouping=series", "/api/reservations/schedule"}
	const discard, requests = 10, 120
	for i := 0; i < discard; i++ {
		for _, path := range paths {
			getBenchHTTP(t, client, srv.URL+path)
		}
	}
	samples := make([][]benchHTTPSample, len(paths))
	for i := 0; i < requests; i++ {
		for j, path := range paths {
			samples[j] = append(samples[j], getBenchHTTP(t, client, srv.URL+path))
		}
	}
	for j, path := range paths {
		durations := make([]time.Duration, 0, requests)
		for _, s := range samples[j] {
			durations = append(durations, s.wall)
		}
		slices.Sort(durations)
		over50 := 0
		for _, d := range durations {
			if d > 50*time.Millisecond {
				over50++
			}
		}
		last := samples[j][len(samples[j])-1]
		t.Logf("[HTTP] %s, %d reservations / +%d unrelated EPG / %d rules: p50 %s, p95 %s, p99 %s, max %s, over 50 ms %d of %d; %d items, %d bytes (%d gzip)",
			path, n, unrelated, rules,
			nearestRank(durations, 0.50), nearestRank(durations, 0.95), nearestRank(durations, 0.99),
			durations[len(durations)-1], over50, requests, last.items, last.rawBytes, last.gzipBytes)
	}
	for _, path := range paths {
		var before, after runtime.MemStats
		runtime.ReadMemStats(&before)
		for i := 0; i < requests; i++ {
			getBenchHTTP(t, client, srv.URL+path)
		}
		runtime.ReadMemStats(&after)
		t.Logf("[ALLOC] %s, %d reservations / +%d unrelated EPG / %d rules: %d bytes/request, %d allocations/request (over %d requests)",
			path, n, unrelated, rules, (after.TotalAlloc-before.TotalAlloc)/requests, (after.Mallocs-before.Mallocs)/requests, requests)
	}
}

// nearestRank は整列済みの標本から、最近順位法で p 分位を返す。
func nearestRank(sorted []time.Duration, p float64) time.Duration {
	idx := int(math.Ceil(p*float64(len(sorted)))) - 1
	return sorted[max(idx, 0)]
}

// sqlcQueryText は sqlc が生成した定数 name の SQL 本文を返す（先頭の "-- name:" 行は除く）。
// 測る文を生成物から読むので、ハーネスに写しを持たない。
func sqlcQueryText(t *testing.T, path, name string) string {
	t.Helper()
	src, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("reading %s: %v", path, err)
	}
	marker := "const " + name + " = `"
	start := strings.Index(string(src), marker)
	if start < 0 {
		t.Fatalf("%s has no constant %s", path, name)
	}
	body := string(src)[start+len(marker):]
	end := strings.Index(body, "`")
	if end < 0 {
		t.Fatalf("%s: constant %s is not terminated", path, name)
	}
	text := body[:end]
	if strings.HasPrefix(text, "-- name:") {
		if i := strings.Index(text, "\n"); i >= 0 {
			text = text[i+1:]
		}
	}
	return text
}

func seedReservationBenchmarkRange(t *testing.T, conn *pgx.Conn, first, last int) {
	t.Helper()
	ctx := context.Background()
	if first == 1 {
		if _, err := conn.Exec(ctx, `
TRUNCATE reservations, program_snapshots, epg_programs RESTART IDENTITY CASCADE;
`, pgx.QueryExecModeSimpleProtocol); err != nil {
			t.Fatalf("truncating reservation benchmark tables: %v", err)
		}
	}
	if _, err := conn.Exec(ctx, `
INSERT INTO program_snapshots (
  site, program_id, title, start_at, duration_ms, network_id, service_id,
  channel_type, channel, event_id, service_name
)
SELECT
  'bench', i, format('シリーズ%s 第%s回', lpad(((i - 1) % 141)::text, 3, '0'), i),
  timestamptz '2026-01-01 00:00:00+00' + i * interval '1 minute', 1800000,
  32678, 5168, 'GR', '27', i, 'benchmark'
FROM generate_series($1::integer, $2::integer) AS s(i);
`, first, last); err != nil {
		t.Fatalf("seeding program snapshots %d..%d: %v", first, last, err)
	}

	if _, err := conn.Exec(ctx, `
INSERT INTO epg_programs (
  site, program_id, network_id, service_id, event_id, start_at, duration_ms,
  end_at, is_free, name
)
SELECT
  'bench', i, 32678, 5168, i,
  timestamptz '2026-01-01 00:00:00+00' + i * interval '1 minute', 1800000,
  timestamptz '2026-01-01 00:00:00+00' + i * interval '1 minute' + interval '30 minutes',
  true, format('シリーズ%s 第%s回', lpad(((i - 1) % 141)::text, 3, '0'), i)
FROM generate_series($1::integer, $2::integer) AS s(i)
WHERE i % 100 <> 0;
`, first, last); err != nil {
		t.Fatalf("seeding EPG programs %d..%d: %v", first, last, err)
	}

	if _, err := conn.Exec(ctx, `
INSERT INTO reservations (site, program_id)
SELECT 'bench', i FROM generate_series($1::integer, $2::integer) AS s(i);
	`, first, last); err != nil {
		t.Fatalf("seeding reservation benchmark rows %d..%d: %v", first, last, err)
	}
	if _, err := conn.Exec(ctx, "ANALYZE reservations, program_snapshots, epg_programs"); err != nil {
		t.Fatalf("analyzing reservation benchmark tables: %v", err)
	}
}

// seedUnrelatedEPGPrograms は予約に載らない EPG 行を足す。番組名は予約側と同じ 141 系列に散らす。
// 開始時刻は未来に置く。ハブの文は start_at > now() の番組だけを返すので、過去の番組しか無いと、
// 候補が 0 件の計画を選べる。そうなるとハブが読む行数の判定は空虚になり、1 式のビューでも通った。
func seedUnrelatedEPGPrograms(t *testing.T, conn *pgx.Conn, n int) {
	t.Helper()
	ctx := context.Background()
	if _, err := conn.Exec(ctx, `
INSERT INTO epg_programs (
  site, program_id, network_id, service_id, event_id, start_at, duration_ms,
  end_at, is_free, name
)
SELECT
  'bench', 1000000 + i, 32678, 5169, i,
  now() + interval '1 day' + i * interval '1 minute', 1800000,
  now() + interval '1 day' + i * interval '1 minute' + interval '30 minutes',
  true, format('シリーズ%s 第%s回', lpad(((i - 1) % 141)::text, 3, '0'), i)
FROM generate_series(1, $1::integer) AS s(i);
`, n); err != nil {
		t.Fatalf("seeding %d unrelated EPG programs: %v", n, err)
	}
	if _, err := conn.Exec(ctx, "ANALYZE epg_programs"); err != nil {
		t.Fatalf("analyzing epg_programs: %v", err)
	}
}

func queryReservationSeries(ctx context.Context, conn *pgx.Conn, query string) ([]string, error) {
	rows, err := conn.Query(ctx, query)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var series []string
	for rows.Next() {
		values, err := rows.Values()
		if err != nil {
			return nil, err
		}
		if len(values) != 24 {
			return nil, fmt.Errorf("returned %d columns, want 24", len(values))
		}
		if values[23] == nil {
			series = append(series, "<null>")
		} else {
			series = append(series, fmt.Sprint(values[23]))
		}
	}
	return series, rows.Err()
}

// listReservationsFullBeforeChange は、分類ルールの勝者の変更より前の ListReservationsFull の SQL 本文である。
// 実効シリーズは予約ごとに epg_program_series を相関サブクエリで引く。sqlc が生成した定数を、
// 変更前の版からそのまま写す。
const listReservationsFullBeforeChange = `SELECT r.site, r.program_id, r.rule_id, r.base, r.created_at, r.updated_at, r.dedup_match_recording_id, r.dedup_similarity, s.site, s.program_id, s.title, s.start_at, s.duration_ms, s.network_id, s.service_id, s.channel_type, s.channel, s.updated_at, s.event_id, s.service_name, i.action AS intent_action, o.overrides AS overrides,
       (EXISTS (
           SELECT 1 FROM never_scheduled_events nse
           WHERE nse.site = r.site
             AND nse.network_id = s.network_id
             AND nse.service_id = s.service_id
             AND nse.event_id = s.event_id
             AND nse.program_start_at = s.start_at
       ) AND NOT EXISTS (
           SELECT 1 FROM recordings rec
           WHERE rec.site = r.site
             AND rec.network_id = s.network_id
             AND rec.service_id = s.service_id
             AND rec.event_id = s.event_id
       ))::boolean AS never_recorded,
       -- LEFT JOIN にしない（EPG 全行の評価になる）。docs/data/series.md §予約一覧の実効シリーズは相関サブクエリで引く
       (SELECT eps.value FROM epg_program_series eps WHERE eps.site = r.site AND eps.program_id = r.program_id) AS series
FROM reservations r
JOIN program_snapshots s ON s.site = r.site AND s.program_id = r.program_id
LEFT JOIN program_intents i ON i.site = r.site AND i.program_id = r.program_id
LEFT JOIN program_overrides o ON o.site = r.site AND o.program_id = r.program_id
ORDER BY r.site, s.start_at
`
