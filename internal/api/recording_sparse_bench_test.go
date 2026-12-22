package api

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fetburner/rokuban/internal/store"
	"github.com/fetburner/rokuban/internal/store/pgstore"
)

// TestRecordingQuery_SparseStatusScanBenchmark は、録画中が 0〜数件しかないときに、録画中の一覧（上限 50 件）と
// ホームの時間軸の録画中（上限 200 件）が録画履歴の全体を読んでいないかを、recordings の読んだ行数で測る。
//
// TestRecordingQuery_ScanVolumeBenchmark の母集団は録画中が 3,000 件あり、どの経路も上限まで埋まって止まる。
// 録画中が上限に満たないと、日時の降順の索引を末尾まで辿っても止まらないので、密な母集団では見えない
// 退行がここで見える。履歴は 17,630 件と 73,000 件の 2 通り、録画中は 0・2・4 件の 3 通りで測る。
//
// 返す録画は ID と順序まで照合する。録画中には前日に始まって日をまたぐ回と、ごみ箱に入った回
// （返さない）を含める。読んだ行数の数え方は TestRecordingQuery_ScanVolumeBenchmark と同じで、
// ほかに recordings の走査ノードの Filter で落とした行、ループ数、共有バッファの読み取りブロック数を出す。
//
// 棚のハーネスと同じく ROKUBAN_BENCH_DATABASE_URL を渡したときだけ動き、渡された DB を TRUNCATE する。
// 破棄してよい専用の DB だけを渡す（docs/api/rest.md「録画中が少ないときも履歴の全体を読まない」）。
func TestRecordingQuery_SparseStatusScanBenchmark(t *testing.T) {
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

	recorder := &recordingQueryRecorder{}
	tracedCfg := pool.Config().Copy()
	tracedCfg.ConnConfig.Tracer = recorder
	tracedPool, err := pgxpool.NewWithConfig(ctx, tracedCfg)
	if err != nil {
		t.Fatalf("connecting traced pool: %v", err)
	}
	t.Cleanup(tracedPool.Close)
	traced := pgstore.NewRecordings(tracedPool, "")

	paths := []struct {
		name   string
		limit  int
		groups store.RecordingGroups
	}{
		// 録画一覧の「録画中」の絞り込み（ListRecordings）と、ホームの時間軸の録画中（ListRecordingTimeline）。
		{name: "list", limit: 50, groups: store.AllRecordingGroups},
		{name: "timeline", limit: 200, groups: recordingTimelineGroups},
	}

	for _, history := range []int{17_630, 73_000} {
		for _, recording := range []int{0, 2, 4} {
			t.Run(fmt.Sprintf("history_%d_recording_%d", history, recording), func(t *testing.T) {
				want := seedSparseRecordingBenchmark(t, pool, history, recording)
				var indexBytes int64
				if err := pool.QueryRow(ctx, "SELECT pg_relation_size($1::regclass)", sparseRecordingIndex).Scan(&indexBytes); err != nil {
					t.Fatalf("reading the size of %s (is the database migrated?): %v", sparseRecordingIndex, err)
				}
				t.Logf("%s: %d bytes", sparseRecordingIndex, indexBytes)
				for _, path := range paths {
					status := ListRecordingsParamsStatus("recording")
					limit := path.limit
					// ハンドラと同じ関数で絞り込みを作り、既定値（降順・期間なし）をそろえる。
					filter, errMsg := recordingsFilterFromParams(ListRecordingsParams{Status: &status, Limit: &limit})
					if errMsg != "" {
						t.Fatalf("%s: building the filter: %s", path.name, errMsg)
					}
					recorder.reset()
					rows, err := traced.List(ctx, filter, path.groups)
					if err != nil {
						t.Fatalf("%s: %v", path.name, err)
					}
					got := make([]int64, len(rows))
					for i, row := range rows {
						got[i] = row.ID
					}
					if !slices.Equal(got, want) {
						t.Fatalf("%s returned recordings %v, want %v", path.name, got, want)
					}
					sent := recorder.take()
					if len(sent) != 1 {
						t.Fatalf("%s sent %d statements, want 1", path.name, len(sent))
					}
					scan := explainRecordingsScan(t, ctx, pool, sent[0].sql, sent[0].args)
					t.Logf("%s (history %d, recording %d): %s; DB time median %v", path.name, history, recording, scan,
						medianDBTime(t, ctx, pool, sent[0].sql, sent[0].args))
					rowsLimit := int64(path.limit*recordingScanRowsPerResult + recordingScanRowsSlack)
					if scan.rowsRead > rowsLimit {
						t.Errorf("%s read %d rows of recordings for %d recordings in progress, want at most %d: "+
							"the in-progress list reads the history instead of %s",
							path.name, scan.rowsRead, recording, rowsLimit, sparseRecordingIndex)
					}

					// 検査が退行を捕まえられることの確認。部分索引を落とした計画は上限を超えなければならない。
					// DROP INDEX はトランザクションの中で行い、測ったあと巻き戻す。
					unindexed := explainWithoutIndex(t, ctx, pool, sparseRecordingIndex, sent[0].sql, sent[0].args, want)
					t.Logf("%s (history %d, recording %d) without %s: %s",
						path.name, history, recording, sparseRecordingIndex, unindexed)
					if unindexed.rowsRead <= rowsLimit {
						t.Errorf("%s without %s read %d rows of recordings, want more than %d: "+
							"the seed no longer reproduces the full scan, so this check cannot detect it",
							path.name, sparseRecordingIndex, unindexed.rowsRead, rowsLimit)
					}
				}
			})
		}
	}
}

// seedSparseRecordingBenchmark は録画の表を空にし、history 件の履歴と recording 件の録画中を入れて、
// 録画中の一覧が返すべき ID を降順（program_start_at, id）で返す。
//
// 履歴は 2020-01-01 から 1 分おきの完了で、50 件に 1 件を失敗、100 件に 1 件をごみ箱、
// 100 件に 1 件（ごみ箱とずらす）を置き換え済みにする。録画中は履歴より新しく、先頭の 1 件は前日の
// 23:50 に始まって日をまたぐ。録画中のうしろに、ごみ箱に入った録画中を 1 件と、録画中より新しい
// 失敗を 1 件置く。どちらも録画中の一覧には出ない。
//
// TRUNCATE ... CASCADE は外部キーで録画を参照する表をすべて空にする。
func seedSparseRecordingBenchmark(t *testing.T, pool *pgxpool.Pool, history, recording int) []int64 {
	t.Helper()
	ctx := context.Background()
	if _, err := pool.Exec(ctx, `
TRUNCATE recordings, media_assets, recording_watched, label_rules, label_rule_hits RESTART IDENTITY CASCADE;

INSERT INTO recordings (
  source, site, network_id, service_id, event_id, service_name, channel_type, channel,
  title, program_start_at, program_duration_ms, status, deleted_at, superseded_at
)
SELECT
  'manual', 'default', 32678, 5168, i, 'benchmark', 'GR', '27', format('履歴 第%s回', i),
  timestamptz '2020-01-01 00:00:00+00' + i * interval '1 minute', 1800000,
  CASE WHEN i % 50 = 0 THEN 'failed' ELSE 'finished' END,
  CASE WHEN i % 100 = 1 THEN now() ELSE NULL END,
  CASE WHEN i % 100 = 2 THEN now() ELSE NULL END
FROM generate_series(1, $1::int) AS s(i);

-- 録画中は履歴の最後の 1 分から 1 日あとの、前日 23:50 と当日 00:00 から 1 時間おきに始まる。
INSERT INTO recordings (
  source, site, network_id, service_id, event_id, service_name, channel_type, channel,
  title, program_start_at, program_duration_ms, status
)
SELECT
  'manual', 'default', 32678, 5168, 1000000 + i, 'benchmark', 'GR', '27', format('録画中 %s', i),
  date_trunc('day', timestamptz '2020-01-01 00:00:00+00' + $1::int * interval '1 minute' + interval '2 days')
    + CASE WHEN i = 1 THEN interval '-10 minutes' ELSE (i - 2) * interval '1 hour' END,
  3600000, 'recording'
FROM generate_series(1, $2::int) AS s(i);

INSERT INTO recordings (
  source, site, network_id, service_id, event_id, service_name, channel_type, channel,
  title, program_start_at, program_duration_ms, status, deleted_at
)
VALUES
  ('manual', 'default', 32678, 5168, 2000001, 'benchmark', 'GR', '27', 'ごみ箱の録画中',
   timestamptz '2020-01-01 00:00:00+00' + $1::int * interval '1 minute' + interval '3 days', 1800000, 'recording', now()),
  ('manual', 'default', 32678, 5168, 2000002, 'benchmark', 'GR', '27', '録画中より新しい失敗',
   timestamptz '2020-01-01 00:00:00+00' + $1::int * interval '1 minute' + interval '3 days', 1800000, 'failed', NULL);
`, pgx.QueryExecModeSimpleProtocol, history, recording); err != nil {
		t.Fatalf("seeding the sparse recording benchmark: %v", err)
	}
	if _, err := pool.Exec(ctx, "VACUUM ANALYZE recordings"); err != nil {
		t.Fatalf("vacuum-analyzing recordings: %v", err)
	}
	rows, err := pool.Query(ctx, `
SELECT id FROM recordings
WHERE status = 'recording' AND deleted_at IS NULL
ORDER BY program_start_at DESC, id DESC`)
	if err != nil {
		t.Fatalf("reading the expected recordings: %v", err)
	}
	want, err := pgx.CollectRows(rows, pgx.RowTo[int64])
	if err != nil {
		t.Fatalf("collecting the expected recordings: %v", err)
	}
	if len(want) != recording {
		t.Fatalf("seeded %d recordings in progress, want %d", len(want), recording)
	}
	if want == nil {
		want = []int64{}
	}
	return want
}

// sparseRecordingIndex は、録画中の行だけを日時・ID の降順で持つ部分索引である（移行 00085）。
const sparseRecordingIndex = "recordings_recording_program_start_at_id_idx"

// rowQuerier は、プールとトランザクションのどちらでも EXPLAIN を送れるようにする。
type rowQuerier interface {
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
}

// explainWithoutIndex は、索引をトランザクションの中で落としてから文を実行・EXPLAIN し、巻き戻す。
// 索引が無い計画でも同じ ID を同じ順に返すことと、索引が無い計画が読む量を確かめ、seed が退行を
// 再現できていることを保証する。
func explainWithoutIndex(t *testing.T, ctx context.Context, pool *pgxpool.Pool, index, sql string, args []any, want []int64) sparseRecordingsScan {
	t.Helper()
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatalf("beginning the transaction without %s: %v", index, err)
	}
	defer func() {
		if err := tx.Rollback(ctx); err != nil {
			t.Fatalf("rolling back the transaction without %s: %v", index, err)
		}
	}()
	if _, err := tx.Exec(ctx, "DROP INDEX "+index); err != nil {
		t.Fatalf("dropping %s: %v", index, err)
	}
	if got := queryRecordingIDs(t, ctx, tx, sql, args); !slices.Equal(got, want) {
		t.Fatalf("without %s the statement returned %v, want %v", index, got, want)
	}
	scan := explainRecordingsScan(t, ctx, tx, sql, args)
	scan.dbTime = medianDBTime(t, ctx, tx, sql, args)
	return scan
}

// queryRecordingIDs は、録画の一覧の文を実行し、先頭の列（録画の ID）を返された順に集める。
func queryRecordingIDs(t *testing.T, ctx context.Context, tx pgx.Tx, sql string, args []any) []int64 {
	t.Helper()
	rows, err := tx.Query(ctx, sql, args...)
	if err != nil {
		t.Fatalf("running the statement: %v", err)
	}
	ids, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (int64, error) {
		values, err := row.Values()
		if err != nil {
			return 0, err
		}
		id, ok := values[0].(int64)
		if !ok {
			return 0, fmt.Errorf("the first column is %T, want int64", values[0])
		}
		return id, nil
	})
	if err != nil {
		t.Fatalf("collecting the rows: %v", err)
	}
	if ids == nil {
		ids = []int64{}
	}
	return ids
}

// medianDBTime は EXPLAIN (ANALYZE) の計画時間 + 実行時間を 11 回測った中央値を返す。判定には使わない。
func medianDBTime(t *testing.T, ctx context.Context, db rowQuerier, sql string, args []any) time.Duration {
	t.Helper()
	samples := make([]time.Duration, 11)
	for i := range samples {
		samples[i] = explainDBTime(t, ctx, db, sql, args)
	}
	slices.Sort(samples)
	return samples[len(samples)/2]
}

// sparseRecordingsScan は、1 本の文が recordings を読んだ量である。
type sparseRecordingsScan struct {
	rowsRead        int64
	removedByFilter int64
	loops           int64
	hitBlocks       int64
	readBlocks      int64
	nodes           string
	// dbTime は、測った呼び出し側が入れたときだけ出す。
	dbTime time.Duration
}

func (s sparseRecordingsScan) String() string {
	text := fmt.Sprintf("recordings rows read %d, removed by filter %d, loops %d, shared blocks %d (hit %d, read %d); plan %s",
		s.rowsRead, s.removedByFilter, s.loops, s.hitBlocks+s.readBlocks, s.hitBlocks, s.readBlocks, s.nodes)
	if s.dbTime > 0 {
		text += fmt.Sprintf("; DB time median %v", s.dbTime)
	}
	return text
}

// explainRecordingsScan は文を EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) し、recordings の走査ノードを足し合わせる。
// 読んだ行数は explainRowsRead と同じく (返した行 + Filter で落とした行 + Recheck で落とした行) × ループ数で、
// Filter で落とした行もループ数を掛けて足す（EXPLAIN の行数は 1 ループあたりの平均）。ブロック数は全ループの
// 合計として出るのでそのまま足す。走査ノードのブロック数は、索引とヒープの両方を含む。
func explainRecordingsScan(t *testing.T, ctx context.Context, db rowQuerier, sql string, args []any) sparseRecordingsScan {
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
	if err := db.QueryRow(ctx, "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) "+sql, params...).Scan(&raw); err != nil {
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
	return recordingsScanOfPlan(plans[0].Plan)
}

// recordingsScanOfPlan は、EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) の計画の木から recordings の走査ノードを足し合わせる。
func recordingsScanOfPlan(plan map[string]any) sparseRecordingsScan {
	var scan sparseRecordingsScan
	var nodes []string
	var walk func(node map[string]any)
	walk = func(node map[string]any) {
		if relation, _ := node["Relation Name"].(string); relation == "recordings" {
			number := func(key string) float64 {
				value, _ := node[key].(float64)
				return value
			}
			loops := number("Actual Loops")
			removed := number("Rows Removed by Filter") + number("Rows Removed by Index Recheck")
			scan.rowsRead += int64((number("Actual Rows")+removed)*loops + 0.5)
			scan.removedByFilter += int64(number("Rows Removed by Filter")*loops + 0.5)
			scan.loops += int64(loops)
			scan.hitBlocks += int64(number("Shared Hit Blocks"))
			scan.readBlocks += int64(number("Shared Read Blocks"))
			nodeType, _ := node["Node Type"].(string)
			if index, ok := node["Index Name"].(string); ok {
				nodeType += " using " + index
			}
			nodes = append(nodes, nodeType)
		}
		children, _ := node["Plans"].([]any)
		for _, child := range children {
			if child, ok := child.(map[string]any); ok {
				walk(child)
			}
		}
	}
	walk(plan)
	scan.nodes = strings.Join(nodes, ", ")
	return scan
}
