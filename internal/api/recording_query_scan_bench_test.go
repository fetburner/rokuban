package api

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"regexp"
	"slices"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fetburner/rokuban/internal/store"
	"github.com/fetburner/rokuban/internal/store/pgstore"
)

// recordingScanRowsPerResult は、録画の一覧・単体取得が返す録画 1 件あたりに、1 つの表から読んでよい行数の上限である。
// 返す 1 件ごとに、原本・資産のコピー・計測記録・record_sync などを索引で数行ずつ引くので、正常な計画は
// 表ごとに 1 件あたり数行に収まる（PostgreSQL 16.15 で最大 4 行）。副問い合わせがハッシュ化されると、表の全行
// （この seed では 61,975〜73,000 行）を読む。上限はその間に、件数の 200 件でも 1,000 行の余裕を残して置く。
const recordingScanRowsPerResult = 20

// recordingScanRowsSlack は、返す件数に比例しない固定の読み取りの許容量である。単体取得の 1 件でも
// 索引の先頭の数ページを読むので、件数 × 上限だけでは小さすぎる。
const recordingScanRowsSlack = 1_000

// recordingScanLargeTable 行に満たない表は検査しない。分類ルール（50 行）や視聴済みの印（200 行）のような
// 小さな表は、返す 1 件ごとに Seq Scan するほうが安いとプランナが選ぶので、読んだ行数が件数 × 表の行数になる。
// これは表が大きくなれば索引に切り替わる費用の判断で、全件走査の退行ではない。
const recordingScanLargeTable = 10_000

// TestRecordingQuery_ScanVolumeBenchmark は、録画の一覧（50 件・200 件）と単体取得が、返す件数に比例しない
// 全件走査を再び持ち込んでいないかを、読んだ行数で検査する（#2541）。
//
// #2539 は SELECT リストの EXISTS に OFFSET 0 を置き、副問い合わせのハッシュ化（返す件数によらず原本と
// record_sync の全行を走査する計画）を止めた。小さなテスト用の DB では、OFFSET 0 を外しても行ごとの実行が
// 選ばれ、通常のテストは落ちない。そこで棚のハーネスの 73,000 行の seed（seedShelfBenchmark）を再利用し、
// 全録画に record_sync を、全原本に計測記録を足した母集団で測る。
//
// 判定の指標は、EXPLAIN (ANALYZE) の走査ノードが読んだ行数を表ごとに足した値である
// （(返した行 + Filter で落とした行 + Recheck で落とした行) × ループ数）。計画の文字列や実時間ではなく
// これを選んだのは、次の理由による。
//
//   - 計画の形は DB の版と統計で変わる。ハッシュ化以外の形で全件を読む退行も、行数なら同じ指標で捕まる
//   - 実時間は機械と負荷で揺れる。読んだ行数は母集団と計画だけで決まる
//   - 上限は表の行数（6 万〜7 万）と正常値（1 件あたり数行）の間に 1 桁以上の余裕がある
//
// 指標が退行を捕まえられることも、毎回ここで確かめる。ストアが送った文から OFFSET 0 をすべて外した
// 変異を同じ方法で測り、上限を超えることを要求する。超えなければ、seed または DB の版が退行を再現
// できていないので、検査そのものが意味を失ったとして落とす。
//
// 実時間は、ストアの経路（pgx・行の Scan を含む）で各 30 回測って t.Logf に出す。判定には使わない。
//
// 棚のハーネスと同じく ROKUBAN_BENCH_DATABASE_URL を渡したときだけ動き、渡された DB を TRUNCATE する。
// 通常の CI では動かない（docs/api/rest.md「SELECT リストの EXISTS に OFFSET 0 を置く」）。
func TestRecordingQuery_ScanVolumeBenchmark(t *testing.T) {
	benchURL := os.Getenv(shelfBenchmarkDatabaseURL)
	if benchURL == "" {
		t.Skip(shelfBenchmarkDatabaseURL + " not set")
	}

	ctx := context.Background()
	cfg, err := pgxpool.ParseConfig(benchURL)
	if err != nil {
		t.Fatalf("parsing %s: %v", shelfBenchmarkDatabaseURL, err)
	}
	cfg.MinConns = 1
	cfg.MaxConns = 1
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		t.Fatalf("connecting benchmark database: %v", err)
	}
	t.Cleanup(pool.Close)

	conn, err := pool.Acquire(ctx)
	if err != nil {
		t.Fatalf("acquiring benchmark connection: %v", err)
	}
	seedShelfBenchmark(t, conn.Conn())
	conn.Release()
	seedRecordingScanBenchmark(t, pool)
	reevaluateAndVacuumShelfBenchmark(t, pool)
	for _, table := range []string{"record_sync", "media_asset_ts_scans"} {
		if _, err := pool.Exec(ctx, "VACUUM ANALYZE "+table); err != nil {
			t.Fatalf("vacuum-analyzing %s: %v", table, err)
		}
	}

	recorder := &recordingQueryRecorder{}
	tracedCfg := pool.Config().Copy()
	tracedCfg.ConnConfig.Tracer = recorder
	tracedPool, err := pgxpool.NewWithConfig(ctx, tracedCfg)
	if err != nil {
		t.Fatalf("connecting traced pool: %v", err)
	}
	t.Cleanup(tracedPool.Close)

	// API と同じく置き場を限定しない。
	traced := pgstore.NewRecordings(tracedPool, "")
	plain := pgstore.NewRecordings(pool, "")
	// 単体取得は、原本・計測記録・record_sync がそろった録画を引く（seed の 1 番は生きている finished の原本）。
	const getID = 1
	// mutantDetected は、OFFSET 0 を外した変異が上限を超えることを要求するか。単体取得は 1 行なので、
	// 変異でもプランナは行ごとの実行を選び、この seed では全件走査を再現しない（PostgreSQL 16.15）。
	cases := []struct {
		name           string
		want           int
		mutantDetected bool
		run            func(*pgstore.Recordings) (int, error)
	}{
		{name: "list 50", want: 50, mutantDetected: true, run: func(s *pgstore.Recordings) (int, error) {
			rows, err := s.List(ctx, store.RecordingFilter{Limit: 50, SortDesc: true})
			return len(rows), err
		}},
		{name: "list 200", want: 200, mutantDetected: true, run: func(s *pgstore.Recordings) (int, error) {
			rows, err := s.List(ctx, store.RecordingFilter{Limit: 200, SortDesc: true})
			return len(rows), err
		}},
		{name: "get", want: 1, run: func(s *pgstore.Recordings) (int, error) {
			_, err := s.Get(ctx, getID)
			return 1, err
		}},
	}

	large := largeRecordingScanTables(t, ctx, pool)
	t.Logf("tables checked (at least %d rows): %s", recordingScanLargeTable, formatRowsRead(large))

	for _, c := range cases {
		t.Run(strings.ReplaceAll(c.name, " ", "_"), func(t *testing.T) {
			recorder.reset()
			got, err := c.run(traced)
			if err != nil {
				t.Fatalf("%s: %v", c.name, err)
			}
			if got != c.want {
				t.Fatalf("%s returned %d recordings, want %d", c.name, got, c.want)
			}
			sent := recorder.take()
			if len(sent) != 1 {
				t.Fatalf("%s sent %d statements, want 1", c.name, len(sent))
			}
			limit := int64(c.want*recordingScanRowsPerResult + recordingScanRowsSlack)

			read := explainRowsRead(t, ctx, pool, sent[0].sql, sent[0].args)
			t.Logf("%s: rows read per table %s (limit %d per large table)", c.name, formatRowsRead(read), limit)
			for table, rows := range read {
				if _, checked := large[table]; checked && rows > limit {
					t.Errorf("%s read %d rows of %s, want at most %d: a subquery no longer runs per returned row",
						c.name, rows, table, limit)
				}
			}

			// 検査が退行を捕まえられることの確認。OFFSET 0 を外した変異は上限を超えなければならない。
			mutant := offsetZero.ReplaceAllString(sent[0].sql, "")
			if mutant == sent[0].sql {
				t.Fatalf("%s: the statement has no OFFSET 0 to remove; update the mutation", c.name)
			}
			mutantRead := explainRowsRead(t, ctx, pool, mutant, sent[0].args)
			t.Logf("%s without OFFSET 0: rows read per table %s", c.name, formatRowsRead(mutantRead))
			if most := maxRowsRead(mutantRead, large); c.mutantDetected && most <= limit {
				t.Errorf("%s without OFFSET 0 read at most %d rows of a large table, want more than %d: "+
					"the seed or the PostgreSQL version no longer reproduces the full scan, so this check cannot detect it",
					c.name, most, limit)
			}

			logRecordingQueryTimings(t, c.name, func() error {
				_, err := c.run(plain)
				return err
			})
		})
	}
}

// offsetZero は、副問い合わせの末尾に置いた OFFSET 0 を前の空白ごと外すための式である。
var offsetZero = regexp.MustCompile(`\s+OFFSET 0\b`)

// seedRecordingScanBenchmark は、棚の seed に録画の一覧が EXISTS で引く行を足す。
// 全録画に record_sync を 1 行置き（50 件に 1 件は failed）、全原本に現在の内容の計測記録を置く。
// 一覧の EXISTS がハッシュ化されると、この 2 表と原本の全行を読む。
func seedRecordingScanBenchmark(t *testing.T, pool *pgxpool.Pool) {
	t.Helper()
	if _, err := pool.Exec(context.Background(), `
TRUNCATE record_sync, media_asset_ts_scans;

INSERT INTO record_sync (site, record_id, recording_id, program_id, status)
SELECT r.site, 'bench-' || r.id, r.id, r.id,
       CASE WHEN r.id % 50 = 0 THEN 'failed' ELSE 'finished' END
FROM recordings r;

INSERT INTO media_asset_ts_scans (media_asset_id, scanned_size_bytes, content_revision)
SELECT a.id, a.size_bytes, a.content_revision
FROM media_assets a
WHERE a.kind = 'original';
`, pgx.QueryExecModeSimpleProtocol); err != nil {
		t.Fatalf("seeding recording scan benchmark: %v", err)
	}
}

type recordedStatement struct {
	sql  string
	args []any
}

// recordingQueryRecorder は pgx.QueryTracer として、ストアが送った文と引数を記録する。
type recordingQueryRecorder struct {
	mu   sync.Mutex
	sent []recordedStatement
}

func (r *recordingQueryRecorder) TraceQueryStart(ctx context.Context, _ *pgx.Conn, data pgx.TraceQueryStartData) context.Context {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.sent = append(r.sent, recordedStatement{sql: data.SQL, args: slices.Clone(data.Args)})
	return ctx
}

func (*recordingQueryRecorder) TraceQueryEnd(context.Context, *pgx.Conn, pgx.TraceQueryEndData) {}

func (r *recordingQueryRecorder) reset() {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.sent = nil
}

func (r *recordingQueryRecorder) take() []recordedStatement {
	r.mu.Lock()
	defer r.mu.Unlock()
	return slices.Clone(r.sent)
}

// explainRowsRead は文を EXPLAIN (ANALYZE, FORMAT JSON) し、走査ノードが読んだ行数を表ごとに足して返す。
// ストアと同じく毎回計画させる（QueryExecModeExec）。引数の先頭に実行方式があれば取り除いて付け直す。
func explainRowsRead(t *testing.T, ctx context.Context, pool *pgxpool.Pool, sql string, args []any) map[string]int64 {
	t.Helper()
	params := make([]any, 0, len(args)+1)
	params = append(params, pgx.QueryExecModeExec)
	for _, arg := range args {
		if _, ok := arg.(pgx.QueryExecMode); ok {
			continue
		}
		params = append(params, arg)
	}
	var raw []byte
	if err := pool.QueryRow(ctx, "EXPLAIN (ANALYZE, FORMAT JSON) "+sql, params...).Scan(&raw); err != nil {
		t.Fatalf("EXPLAIN: %v", err)
	}
	var plans []struct {
		Plan map[string]any `json:"Plan"`
	}
	if err := json.Unmarshal(raw, &plans); err != nil {
		t.Fatalf("decoding EXPLAIN: %v", err)
	}
	if len(plans) != 1 {
		t.Fatalf("EXPLAIN returned %d plans, want 1", len(plans))
	}
	read := map[string]int64{}
	var walk func(node map[string]any)
	walk = func(node map[string]any) {
		if relation, ok := node["Relation Name"].(string); ok {
			number := func(key string) float64 {
				value, _ := node[key].(float64)
				return value
			}
			perLoop := number("Actual Rows") + number("Rows Removed by Filter") + number("Rows Removed by Index Recheck")
			read[relation] += int64(perLoop*number("Actual Loops") + 0.5)
		}
		children, _ := node["Plans"].([]any)
		for _, child := range children {
			if child, ok := child.(map[string]any); ok {
				walk(child)
			}
		}
	}
	walk(plans[0].Plan)
	return read
}

// maxRowsRead は、検査する表のうち最も多く読んだ表の行数を返す。
func maxRowsRead(read, large map[string]int64) int64 {
	var most int64
	for table, rows := range read {
		if _, checked := large[table]; checked {
			most = max(most, rows)
		}
	}
	return most
}

// largeRecordingScanTables は、VACUUM ANALYZE 後の推定行数が recordingScanLargeTable 以上の表を返す。
func largeRecordingScanTables(t *testing.T, ctx context.Context, pool *pgxpool.Pool) map[string]int64 {
	t.Helper()
	rows, err := pool.Query(ctx, `
SELECT c.relname, c.reltuples::bigint
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.reltuples >= $1`, recordingScanLargeTable)
	if err != nil {
		t.Fatalf("listing large tables: %v", err)
	}
	large, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (struct {
		name string
		rows int64
	}, error) {
		var table struct {
			name string
			rows int64
		}
		err := row.Scan(&table.name, &table.rows)
		return table, err
	})
	if err != nil {
		t.Fatalf("reading large tables: %v", err)
	}
	out := make(map[string]int64, len(large))
	for _, table := range large {
		out[table.name] = table.rows
	}
	for _, want := range []string{"recordings", "media_assets", "record_sync", "media_asset_ts_scans"} {
		if _, ok := out[want]; !ok {
			t.Fatalf("table %s has fewer than %d rows; the seed no longer covers the tables the list reads", want, recordingScanLargeTable)
		}
	}
	return out
}

func formatRowsRead(read map[string]int64) string {
	tables := make([]string, 0, len(read))
	for table := range read {
		tables = append(tables, table)
	}
	sort.Strings(tables)
	parts := make([]string, len(tables))
	for i, table := range tables {
		parts[i] = fmt.Sprintf("%s=%d", table, read[table])
	}
	return strings.Join(parts, " ")
}

// logRecordingQueryTimings はストアの経路で 5 回温めてから 30 回測り、分布を t.Logf に出す。判定はしない。
func logRecordingQueryTimings(t *testing.T, name string, run func() error) {
	t.Helper()
	for range 5 {
		if err := run(); err != nil {
			t.Fatalf("%s warmup: %v", name, err)
		}
	}
	samples := make([]time.Duration, 30)
	for i := range samples {
		start := time.Now()
		if err := run(); err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		samples[i] = time.Since(start)
	}
	sorted := slices.Clone(samples)
	slices.Sort(sorted)
	over := 0
	for _, sample := range samples {
		if sample > 50*time.Millisecond {
			over++
		}
	}
	t.Logf("%s timings (n=%d): median %v, p95 %v, max %v, over 50ms %d; samples %v",
		name, len(samples), sorted[len(sorted)/2], sorted[len(sorted)*95/100], sorted[len(sorted)-1], over, samples)
}
