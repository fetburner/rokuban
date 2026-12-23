package api

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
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
// 表ごとに 1 件あたり十数行以内に収まる（PostgreSQL 16.2 の実測で、一覧は 1 件あたり最大 3.5 行、単体取得は最大 11 行）。
// 副問い合わせがハッシュ化されると、表の全行（この seed の変異で 61,975 行以上）を読む。上限はその間に置く。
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
// 全録画に record_sync・CM 検出・チャプターの所有を、全原本に計測記録を、全 encoded に区間の指定を足した
// 母集団で測る。検出できるのは、この seed が 1 万行以上を入れた表（recordingScanLargeTable）への全件走査だけで、
// 行の無い表や 1 万行に満たない表への退行は検出しない。
//
// 一覧のページは、原本のある録画と encoded だけの録画が半分ずつ入るものを選ぶ。原本・encoded の 1 件ごとに引く
// 副問い合わせ（コピーを選ぶ関数、計測記録、区間の指定）は、資産の無い降順の先頭（70,801〜71,000 番）では
// 一度も実行されず、そこに全件の走査が入っても読んだ行数に出ない。EXISTS のハッシュ化は返す行によらず表の
// 全行を読むので、どちらのページでも検出できる。返す行がこれらの経路を通ったことは、wantRead で確かめる。
//
// 判定の指標は、EXPLAIN (ANALYZE) の走査ノードが読んだ行数を表ごとに足した値である
// （(返した行 + Filter で落とした行 + Recheck で落とした行) × ループ数）。計画の文字列や実時間ではなく
// これを選んだのは、次の理由による。
//
//   - 計画の形は DB の版と統計で変わる。ハッシュ化以外の形で全件を読む退行も、行数なら同じ指標で捕まる
//   - 実時間は機械と負荷で揺れる。読んだ行数は母集団と計画だけで決まる
//   - 上限は、正常な計画が読む行数と全件走査が読む行数（61,975 行以上）の間に置ける
//     （PostgreSQL 16.2 の実測で、200 件の上限 5,000 行に対し、正常な計画は最大 700 行）
//
// 指標が退行を捕まえられることも、毎回ここで確かめる。ストアが送った文から OFFSET 0 をすべて外した
// 変異を同じ方法で測り、上限を超えることを要求する。超えなければ、seed または DB の版が退行を再現
// できていないので、検査そのものが意味を失ったとして落とす。
//
// 実時間は、ストアの経路（pgx・行の Scan を含む）で各 30 回測って t.Logf に出す。判定には使わない。
//
// ホームの時間軸の 3 本（#2542）は、ドロップだけの取得グループで読んだ行数を同じ上限で検査し、全グループとの
// DB 時間と実時間を交互に測って t.Logf に出す。同じ 3 本を REST の一覧と時間軸（#2544）で交互に GET し、
// HTTP の実時間と応答の大きさも t.Logf に出す（docs/api/rest.md「ホームの時間軸は名前付きの形で読む」）。
//
// 棚のハーネスと同じく ROKUBAN_BENCH_DATABASE_URL を渡したときだけ動き、渡された DB を TRUNCATE する。
// 通常の CI では動かない（docs/api/rest.md「SELECT リストの EXISTS に OFFSET 0 を置く」）。
func TestRecordingQuery_ScanVolumeBenchmark(t *testing.T) {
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
	for _, table := range []string{"record_sync", "media_asset_inspections", "drop_stats", "recording_cm_detections", "recording_chapter_ownership", "media_asset_cuts"} {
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
	// seed は 1〜60,000 番に原本、60,001〜65,000 番に原本の無い encoded を置く。program_start_at の降順の先頭
	// （70,801〜71,000 番）は資産を持たず、原本・encoded の 1 件ごとに引く副問い合わせが一度も実行されない。
	// そこで一覧は、60,000 番の前後が半分ずつ入るページを、その外側の 1 行を cursor にして取る。
	// cursor を引く SELECT は、実時間の測定やサブテストに入らないよう、ケースのループの前に 1 回だけ実行する。
	const lastOriginalID = 60_000
	listPage := func(limit int) store.RecordingFilter {
		cursorID := int64(lastOriginalID + limit/2 + 1)
		var start time.Time
		if err := pool.QueryRow(ctx, "SELECT program_start_at FROM recordings WHERE id = $1", cursorID).Scan(&start); err != nil {
			t.Fatalf("reading the start time of recording %d: %v", cursorID, err)
		}
		return store.RecordingFilter{Limit: limit, SortDesc: true, Before: &start, BeforeID: &cursorID}
	}
	list50, list200 := listPage(50), listPage(200)
	// 単体取得は、原本・計測記録・record_sync がそろった録画（1 番）と、encoded だけを持つ録画（62,500 番）を引く。
	const getOriginalID, getEncodedID = 1, 62_500
	// wantRead は、そのケースが実際に読まなければならない表である。返す行が seed の行に届かなくなると、
	// 原本・encoded の 1 件ごとに引く副問い合わせが実行されず、そこに全件の走査が入っても検査が空振りする。
	common := []string{"media_assets", "media_asset_copies", "record_sync", "recording_cm_detections", "recording_chapter_ownership"}
	// mutantDetected は、OFFSET 0 を外した変異が上限を超えることを要求するか。単体取得は 1 行なので、
	// 変異でもプランナは行ごとの実行を選び、この seed では全件走査を再現しない（PostgreSQL 16.15）。
	cases := []struct {
		name           string
		want           int
		mutantDetected bool
		wantRead       []string
		run            func(*pgstore.Recordings) (int, error)
	}{
		{name: "list 50", want: 50, mutantDetected: true,
			wantRead: slices.Concat(common, []string{"media_asset_inspections", "media_asset_cuts"}),
			run: func(s *pgstore.Recordings) (int, error) {
				rows, err := s.List(ctx, list50, store.AllRecordingGroups)
				return len(rows), err
			}},
		{name: "list 200", want: 200, mutantDetected: true,
			wantRead: slices.Concat(common, []string{"media_asset_inspections", "media_asset_cuts"}),
			run: func(s *pgstore.Recordings) (int, error) {
				rows, err := s.List(ctx, list200, store.AllRecordingGroups)
				return len(rows), err
			}},
		{name: "get original", want: 1,
			wantRead: slices.Concat(common, []string{"media_asset_inspections"}),
			run: func(s *pgstore.Recordings) (int, error) {
				_, err := s.Get(ctx, getOriginalID, store.AllRecordingGroups)
				return 1, err
			}},
		{name: "get encoded", want: 1,
			wantRead: slices.Concat(common, []string{"media_asset_cuts"}),
			run: func(s *pgstore.Recordings) (int, error) {
				_, err := s.Get(ctx, getEncodedID, store.AllRecordingGroups)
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
			for _, table := range c.wantRead {
				if read[table] == 0 {
					t.Errorf("%s read no rows of %s: the returned rows no longer reach this path, so a full scan there would go unnoticed",
						c.name, table)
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

	runTimelineGroupsBenchmark(t, ctx, pool, recorder, traced, plain, large)
	runTimelineHTTPBenchmark(t, ctx, pool, plain)
}

// benchTimeline はホームの時間軸の 1 本。filter はストアへ渡す絞り込み、query は同じ絞り込みの REST の引数。
type benchTimeline struct {
	name   string
	filter store.RecordingFilter
	query  url.Values
}

// benchTimelines はホームの時間軸の 3 本を、棚の seed で 200 件ずつ返る窓で作る。
//
// 棚の seed は古い録画にだけ原本を置く。完了は原本と drop_stats がそろった 48 時間（2,880 件）を、
// 失敗は失敗が集まる末尾の 48 時間を窓にする。録画中と失敗の窓には原本が無いので、ドロップの集計は
// 空振りする。
func benchTimelines() []benchTimeline {
	finishedFrom := time.Date(2020, 2, 9, 0, 0, 0, 0, time.UTC)
	finishedTo := finishedFrom.Add(48 * time.Hour)
	failedFrom := time.Date(2020, 2, 17, 0, 0, 0, 0, time.UTC)
	failedTo := failedFrom.Add(48 * time.Hour)
	window := func(status string, from, to time.Time) url.Values {
		return url.Values{"status": {status}, "limit": {"200"},
			"from": {from.Format(time.RFC3339)}, "to": {to.Format(time.RFC3339)}}
	}
	return []benchTimeline{
		{name: "timeline recording", filter: store.RecordingFilter{Status: "recording", Limit: 200, SortDesc: true},
			query: url.Values{"status": {"recording"}, "limit": {"200"}}},
		{name: "timeline finished", filter: store.RecordingFilter{
			Status: "finished", From: &finishedFrom, To: &finishedTo, Limit: 200, SortDesc: true},
			query: window("finished", finishedFrom, finishedTo)},
		{name: "timeline failed", filter: store.RecordingFilter{
			Status: "failed", From: &failedFrom, To: &failedTo, Limit: 200, SortDesc: true},
			query: window("failed", failedFrom, failedTo)},
	}
}

// runTimelineGroupsBenchmark は、ホームの時間軸の 3 本をドロップだけと全グループで測る。
func runTimelineGroupsBenchmark(t *testing.T, ctx context.Context, pool *pgxpool.Pool, recorder *recordingQueryRecorder,
	traced, plain *pgstore.Recordings, large map[string]int64) {
	t.Helper()
	// 時間軸（#2542）。ホームの時間軸は録画中・完了・失敗の 3 本を 200 件ずつ引き、基本情報とドロップの集計
	// だけを使う。ドロップだけのグループで読んだ行数が上限に収まることを検査し、全グループとの DB 時間と
	// 実時間を交互に測って t.Logf に出す（時間は判定しない）。
	timelines := benchTimelines()
	for _, c := range timelines {
		t.Run(strings.ReplaceAll(c.name, " ", "_"), func(t *testing.T) {
			statements := map[store.RecordingGroups]recordedStatement{}
			for _, groups := range []store.RecordingGroups{store.RecordingGroupDrop, store.AllRecordingGroups} {
				recorder.reset()
				rows, err := traced.List(ctx, c.filter, groups)
				if err != nil {
					t.Fatalf("%s (%v): %v", c.name, groups, err)
				}
				if len(rows) != c.filter.Limit {
					t.Fatalf("%s (%v) returned %d recordings, want %d", c.name, groups, len(rows), c.filter.Limit)
				}
				sent := recorder.take()
				if len(sent) != 1 {
					t.Fatalf("%s (%v) sent %d statements, want 1", c.name, groups, len(sent))
				}
				statements[groups] = sent[0]
			}
			limit := int64(c.filter.Limit*recordingScanRowsPerResult + recordingScanRowsSlack)
			drop := statements[store.RecordingGroupDrop]
			read := explainRowsRead(t, ctx, pool, drop.sql, drop.args)
			t.Logf("%s (drop): rows read per table %s (limit %d per large table)", c.name, formatRowsRead(read), limit)
			for table, rows := range read {
				if _, checked := large[table]; checked && rows > limit {
					t.Errorf("%s (drop) read %d rows of %s, want at most %d", c.name, rows, table, limit)
				}
			}
			logRecordingGroupsComparison(t, ctx, pool, c.name, func(groups store.RecordingGroups) error {
				_, err := plain.List(ctx, c.filter, groups)
				return err
			}, statements)
		})
	}
}

// logRecordingGroupsComparison は、ドロップだけと全グループを交互に実行して実時間を各 50 回、
// EXPLAIN (ANALYZE) の計画時間 + 実行時間（DB 時間）を各 20 回測り、中央値・最大値・50ms 超の数を t.Logf に出す。
// 交互に測るのは、キャッシュや負荷の揺れを両方に同じだけ載せるためである。判定はしない。
func logRecordingGroupsComparison(t *testing.T, ctx context.Context, pool *pgxpool.Pool, name string,
	run func(store.RecordingGroups) error, statements map[store.RecordingGroups]recordedStatement) {
	t.Helper()
	variants := []store.RecordingGroups{store.RecordingGroupDrop, store.AllRecordingGroups}
	for range 5 {
		for _, groups := range variants {
			if err := run(groups); err != nil {
				t.Fatalf("%s (%v) warmup: %v", name, groups, err)
			}
		}
	}
	wall := map[store.RecordingGroups][]time.Duration{}
	for range 50 {
		for _, groups := range variants {
			start := time.Now()
			if err := run(groups); err != nil {
				t.Fatalf("%s (%v): %v", name, groups, err)
			}
			wall[groups] = append(wall[groups], time.Since(start))
		}
	}
	db := map[store.RecordingGroups][]time.Duration{}
	for range 20 {
		for _, groups := range variants {
			db[groups] = append(db[groups], explainDBTime(t, ctx, pool, statements[groups].sql, statements[groups].args))
		}
	}
	median := func(samples []time.Duration) time.Duration {
		sorted := slices.Clone(samples)
		slices.Sort(sorted)
		return sorted[len(sorted)/2]
	}
	for _, groups := range variants {
		over := 0
		for _, sample := range wall[groups] {
			if sample > 50*time.Millisecond {
				over++
			}
		}
		t.Logf("%s (%v): DB time median %v max %v; wall median %v max %v, over 50ms %d of %d",
			name, groups, median(db[groups]), slices.Max(db[groups]),
			median(wall[groups]), slices.Max(wall[groups]), over, len(wall[groups]))
	}
	t.Logf("%s: drop / all = DB time %.2f, wall %.2f", name,
		float64(median(db[store.RecordingGroupDrop]))/float64(median(db[store.AllRecordingGroups])),
		float64(median(wall[store.RecordingGroupDrop]))/float64(median(wall[store.AllRecordingGroups])))
}

// explainDBTime は文を EXPLAIN (ANALYZE, FORMAT JSON) し、計画時間と実行時間の和を返す。
func explainDBTime(t *testing.T, ctx context.Context, db rowQuerier, sql string, args []any) time.Duration {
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
	if err := db.QueryRow(ctx, "EXPLAIN (ANALYZE, FORMAT JSON) "+sql, params...).Scan(&raw); err != nil {
		t.Fatalf("EXPLAIN: %v", err)
	}
	var plans []struct {
		PlanningTime  float64 `json:"Planning Time"`
		ExecutionTime float64 `json:"Execution Time"`
	}
	if err := json.Unmarshal(raw, &plans); err != nil || len(plans) != 1 {
		t.Fatalf("decoding EXPLAIN: %v (%d plans)", err, len(plans))
	}
	return time.Duration((plans[0].PlanningTime + plans[0].ExecutionTime) * float64(time.Millisecond))
}

// offsetZero は、副問い合わせの末尾に置いた OFFSET 0 を前の空白ごと外すための式である。
var offsetZero = regexp.MustCompile(`\s+OFFSET 0\b`)

// seedRecordingScanBenchmark は、棚の seed に録画の一覧が EXISTS で引く行を足す。
// 全録画に record_sync を 1 行（50 件に 1 件は failed）・CM 検出・チャプターの所有を置き、全原本に現在の内容の
// 計測記録と 4 PID 分の drop_stats（20 件に 1 件はドロップあり）を、全 encoded に区間の指定を置く。
// 一覧の EXISTS がハッシュ化されると、1 万行以上のこれらの表と原本の全行を読む。ここで行を入れない表は空のままで、
// 全件走査に退行しても読む行が増えず検出できない。
//
// 追加する表は seedShelfBenchmark の TRUNCATE ... CASCADE が外部キーを通じて空にするので、ここでは消さない。
func seedRecordingScanBenchmark(t *testing.T, pool *pgxpool.Pool) {
	t.Helper()
	if _, err := pool.Exec(context.Background(), `
INSERT INTO record_sync (site, record_id, recording_id, program_id, status)
SELECT r.site, 'bench-' || r.id, r.id, r.id,
       CASE WHEN r.id % 50 = 0 THEN 'failed' ELSE 'finished' END
FROM recordings r;

INSERT INTO media_asset_inspections (media_asset_id, inspector, scanned_size_bytes, content_revision, inspector_version)
SELECT a.id, 'ts', a.size_bytes, a.content_revision, 2
FROM media_assets a
WHERE a.kind = 'original';

INSERT INTO drop_stats (media_asset_id, pid, packets, drops, errors, scrambled, pid_type)
SELECT a.id, p.pid, 1000000, CASE WHEN a.id % 20 = 0 THEN 3 ELSE 0 END, 0, 0, p.pid_type
FROM media_assets a
CROSS JOIN (VALUES (256, 'video'), (272, 'audio'), (273, 'audio'), (304, 'data')) AS p (pid, pid_type)
WHERE a.kind = 'original';

INSERT INTO recording_cm_detections (recording_id, cm_ranges)
SELECT r.id, int8multirange(int8range(60000, 120000))
FROM recordings r;

INSERT INTO recording_chapter_ownership (recording_id)
SELECT r.id
FROM recordings r;

INSERT INTO media_asset_cuts (media_asset_id, keep_ranges)
SELECT a.id, int8multirange(int8range(0, 60000))
FROM media_assets a
WHERE a.kind = 'encoded';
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
// 毎回計画させる（QueryExecModeExec）ので、測るのは custom plan である。一覧はストアも同じ方式で送る。
// 単体取得はストアでは実行方式を付けず、既定の prepared statement で送るが、ここでは custom plan を測る。
// args に含まれる QueryExecMode は位置によらずすべて外し、先頭に QueryExecModeExec を付け直す。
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
	for _, want := range []string{"recordings", "media_assets", "record_sync", "media_asset_inspections",
		"recording_cm_detections", "recording_chapter_ownership"} {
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

// benchHTTPSample は REST を 1 回 GET した結果。wall は応答本文を読み終えるまでの時間。
type benchHTTPSample struct {
	wall      time.Duration
	gzipBytes int
	rawBytes  int
	items     int
}

// getBenchHTTP は gzip を受け付けると名乗って rawURL を GET し、圧縮されたままの本文を読む。
// 本文は伸長して件数と伸長後のバイト数を数える（ブラウザと同じく gzip を受け取る経路を測る）。
func getBenchHTTP(t *testing.T, client *http.Client, rawURL string) benchHTTPSample {
	t.Helper()
	req, err := http.NewRequest(http.MethodGet, rawURL, nil)
	if err != nil {
		t.Fatalf("building GET %s: %v", rawURL, err)
	}
	req.Header.Set("Accept-Encoding", "gzip")
	start := time.Now()
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("GET %s: %v", rawURL, err)
	}
	body, err := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	wall := time.Since(start)
	if err != nil {
		t.Fatalf("reading GET %s: %v", rawURL, err)
	}
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET %s: status = %d, want 200 (body=%s)", rawURL, resp.StatusCode, body)
	}
	raw := body
	if resp.Header.Get("Content-Encoding") == "gzip" {
		zr, err := gzip.NewReader(bytes.NewReader(body))
		if err != nil {
			t.Fatalf("gunzipping GET %s: %v", rawURL, err)
		}
		if raw, err = io.ReadAll(zr); err != nil {
			t.Fatalf("gunzipping GET %s: %v", rawURL, err)
		}
	}
	var items []json.RawMessage
	if err := json.Unmarshal(raw, &items); err != nil {
		t.Fatalf("decoding GET %s: %v", rawURL, err)
	}
	return benchHTTPSample{wall: wall, gzipBytes: len(body), rawBytes: len(raw), items: len(items)}
}

// runTimelineHTTPBenchmark は、ホームの時間軸の 3 本を REST で測る（#2544）。一覧（GET /api/recordings、全項目）と
// 時間軸（GET /api/recordings/timeline、名前付きの射影）を同じ絞り込みで交互に 50 回ずつ GET し、HTTP の実時間
// （中央値・最大値）、gzip 後と伸長後の応答バイト数を t.Logf に出す。同じ窓でストアの List（全グループと
// ドロップだけ）の実時間も交互に測り、HTTP の実時間との差を Go（行の写像・JSON・圧縮・HTTP）の時間として出す。
// 3 本を順に読む 1 回分（ホームが開くときの要求）の合計も出す。判定はしない。
func runTimelineHTTPBenchmark(t *testing.T, ctx context.Context, pool *pgxpool.Pool, plain *pgstore.Recordings) {
	t.Helper()
	srv := httptest.NewServer(NewRouter(defaultTestRouterConfig(pool)))
	t.Cleanup(srv.Close)
	client := &http.Client{Transport: &http.Transport{DisableCompression: true}}
	t.Cleanup(client.CloseIdleConnections)

	median := func(samples []time.Duration) time.Duration {
		sorted := slices.Clone(samples)
		slices.Sort(sorted)
		return sorted[len(sorted)/2]
	}
	type variant struct {
		name   string
		path   string
		groups store.RecordingGroups
	}
	variants := []variant{
		{name: "list", path: "/api/recordings", groups: store.AllRecordingGroups},
		{name: "timeline", path: "/api/recordings/timeline", groups: store.RecordingGroupDrop},
	}
	totals := map[string][]time.Duration{}
	const rounds = 50
	for _, c := range benchTimelines() {
		t.Run(strings.ReplaceAll(c.name, " ", "_")+"_http", func(t *testing.T) {
			httpWall := map[string][]time.Duration{}
			storeWall := map[string][]time.Duration{}
			last := map[string]benchHTTPSample{}
			measure := func(record bool) {
				for _, v := range variants {
					sample := getBenchHTTP(t, client, srv.URL+v.path+"?"+c.query.Encode())
					if sample.items != c.filter.Limit {
						t.Fatalf("%s %s returned %d items, want %d", c.name, v.name, sample.items, c.filter.Limit)
					}
					start := time.Now()
					if _, err := plain.List(ctx, c.filter, v.groups); err != nil {
						t.Fatalf("%s %s store: %v", c.name, v.name, err)
					}
					if record {
						httpWall[v.name] = append(httpWall[v.name], sample.wall)
						storeWall[v.name] = append(storeWall[v.name], time.Since(start))
						last[v.name] = sample
					}
				}
			}
			for range 5 {
				measure(false)
			}
			for range rounds {
				measure(true)
			}
			for _, v := range variants {
				totals[v.name] = append(totals[v.name], httpWall[v.name]...)
				s := last[v.name]
				t.Logf("%s %s: HTTP wall median %v max %v; store wall median %v; Go+HTTP %v; bytes gzip %d raw %d",
					c.name, v.name, median(httpWall[v.name]), slices.Max(httpWall[v.name]),
					median(storeWall[v.name]), median(httpWall[v.name])-median(storeWall[v.name]), s.gzipBytes, s.rawBytes)
			}
			t.Logf("%s: timeline / list = HTTP wall %.2f, bytes gzip %.2f raw %.2f", c.name,
				float64(median(httpWall["timeline"]))/float64(median(httpWall["list"])),
				float64(last["timeline"].gzipBytes)/float64(last["list"].gzipBytes),
				float64(last["timeline"].rawBytes)/float64(last["list"].rawBytes))
		})
	}
	// 3 本を順に読む 1 回分の実時間。各本の i 回目を足す（同じ周回の 3 本を 1 回のホームとみなす）。
	for _, v := range variants {
		samples := totals[v.name]
		perHome := len(samples) / rounds
		sums := make([]time.Duration, rounds)
		for i, d := range samples {
			sums[i%rounds] += d
		}
		t.Logf("home 200x%d %s: HTTP wall sum median %v max %v", perHome, v.name, median(sums), slices.Max(sums))
	}
}
