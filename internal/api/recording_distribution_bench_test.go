package api

import (
	"cmp"
	"context"
	"fmt"
	"maps"
	"math"
	"math/rand/v2"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fetburner/rokuban/internal/store"
	"github.com/fetburner/rokuban/internal/store/pgstore"
	"github.com/fetburner/rokuban/internal/testutil"
)

// recordingDistributionMillion を "1" にすると、TestRecordingQuery_DistributionBenchmark が履歴 100 万件も測る。
const recordingDistributionMillion = "ROKUBAN_BENCH_MILLION"

// recordingDistributionNow は、分布の seed の「今」である。実時刻に依存させず、生成する行と期待 ID を固定する。
var recordingDistributionNow = time.Date(2026, 6, 1, 0, 0, 0, 0, time.UTC)

// recordingDistributionSpec は、状態別の検索を測る録画の分布である。
type recordingDistributionSpec struct {
	// history は完了・失敗の履歴の件数である。
	history int
	// failRate は履歴のうち失敗にする割合の平均である。古い履歴ほど失敗にしやすくする。
	failRate float64
	// inProgress は録画中の件数である。
	inProgress int
	// seed は乱数の種である。同じ spec からは同じ行ができる。
	seed uint64
}

// recordingDistributionRow は、分布の seed が入れる録画 1 件である。ID は入れた順に 1 から振られる。
type recordingDistributionRow struct {
	id         int64
	start      time.Time
	status     string
	serviceID  int32
	deleted    bool
	superseded bool
}

// generateRecordingDistribution は spec の録画を、ID の順（入れる順）に作る。
//
// 履歴は「今」の 1 時間前から過去へ、5〜25 分（平均 15 分）の間隔で並べる。20 件に 1 件は、ひとつ新しい
// 履歴と同じ時刻に別のサービスで始める（同時刻の並びを ID で割る経路を通す）。
// 失敗にする確率は、最も古い履歴で failRate の 1.5 倍、最も新しい履歴で 0.5 倍になるように直線で減らす。
// 平均は failRate になり、失敗は過去に偏る。新しい側を 0 にしないのは、直近 7 日の失敗警告にも
// 失敗率に応じた該当（0 件と上限未満を含む）を作るためである。失敗の 4 件に 1 件は置き換え済み、それ以外の 100 件に 1 件は
// ごみ箱に入れる。
//
// 録画中は「今」の 20 分前から 20 分おきに過去へ inProgress 件を置き、最後に、ごみ箱の録画中を 1 件置く。
//
// 乱数は PCG の Uint64 だけを使い、[0, 1) への写像は自前で行う。Go の版で値が変わらない。
func generateRecordingDistribution(spec recordingDistributionSpec) []recordingDistributionRow {
	source := rand.NewPCG(spec.seed, 0x9e3779b97f4a7c15)
	uniform := func() float64 { return float64(source.Uint64()>>11) / (1 << 53) }

	starts := make([]time.Time, spec.history)
	sameAsNewer := make([]bool, spec.history)
	cursor := recordingDistributionNow.Add(-time.Hour)
	for j := spec.history - 1; j >= 0; j-- {
		if j < spec.history-1 && uniform() < 0.05 {
			sameAsNewer[j] = true
		} else {
			cursor = cursor.Add(-time.Duration(5+int(uniform()*21)) * time.Minute)
		}
		starts[j] = cursor
	}

	rows := make([]recordingDistributionRow, 0, spec.history+spec.inProgress+1)
	for j := range spec.history {
		row := recordingDistributionRow{start: starts[j], status: "finished", serviceID: 5168}
		if sameAsNewer[j] {
			row.serviceID = 5169
		}
		position := 0.0
		if spec.history > 1 {
			position = float64(j) / float64(spec.history-1)
		}
		if uniform() < spec.failRate*(1.5-position) {
			row.status = "failed"
			row.superseded = uniform() < 0.25
		} else {
			row.deleted = uniform() < 0.01
		}
		rows = append(rows, row)
	}
	for i := range spec.inProgress {
		rows = append(rows, recordingDistributionRow{
			start:     recordingDistributionNow.Add(-time.Duration(i+1) * 20 * time.Minute),
			status:    "recording",
			serviceID: 5168,
		})
	}
	rows = append(rows, recordingDistributionRow{
		start: recordingDistributionNow.Add(-10 * time.Minute), status: "recording", serviceID: 5168, deleted: true,
	})
	for i := range rows {
		rows[i].id = int64(i + 1)
	}
	return rows
}

// loadRecordingDistribution は録画の表を空にして rows を入れ、VACUUM ANALYZE する。
//
// TRUNCATE ... CASCADE は外部キーで録画を参照する表をすべて空にする。渡すのは破棄してよい DB だけにする。
func loadRecordingDistribution(t *testing.T, pool *pgxpool.Pool, rows []recordingDistributionRow) {
	t.Helper()
	ctx := context.Background()
	if _, err := pool.Exec(ctx,
		"TRUNCATE recordings, media_assets, recording_watched, label_rules, label_rule_hits RESTART IDENTITY CASCADE"); err != nil {
		t.Fatalf("emptying recordings: %v", err)
	}
	removedAt := recordingDistributionNow
	copied, err := pool.CopyFrom(ctx, pgx.Identifier{"recordings"}, []string{
		"source", "site", "network_id", "service_id", "event_id", "service_name", "channel_type", "channel",
		"title", "program_start_at", "program_duration_ms", "status", "deleted_at", "superseded_at",
	}, pgx.CopyFromSlice(len(rows), func(i int) ([]any, error) {
		row := rows[i]
		var deletedAt, supersededAt *time.Time
		if row.deleted {
			deletedAt = &removedAt
		}
		if row.superseded {
			supersededAt = &removedAt
		}
		return []any{
			"manual", "default", int32(32678), row.serviceID, int32(row.id), "benchmark", "GR", "27",
			fmt.Sprintf("分布 %d", row.id), row.start, int64(1800000), row.status, deletedAt, supersededAt,
		}, nil
	}))
	if err != nil {
		t.Fatalf("copying the recording distribution: %v", err)
	}
	if copied != int64(len(rows)) {
		t.Fatalf("copied %d recordings, want %d", copied, len(rows))
	}
	if _, err := pool.Exec(ctx, "VACUUM ANALYZE recordings"); err != nil {
		t.Fatalf("vacuum-analyzing recordings: %v", err)
	}
}

// recordingDistributionPath は、分布の上で測る状態別の検索 1 本である。
type recordingDistributionPath struct {
	name   string
	status string
	limit  int
	// window が正なら、開始時刻の下限を「今」の window 前にする。
	window time.Duration
	groups store.RecordingGroups
}

// recordingDistributionPaths は、録画一覧の録画中・ホームの時間軸の録画中・ホームの失敗警告・
// 録画一覧の失敗・録画一覧の完了である。
var recordingDistributionPaths = []recordingDistributionPath{
	{name: "recording_list", status: "recording", limit: 50, groups: store.AllRecordingGroups},
	{name: "recording_timeline", status: "recording", limit: 200, groups: recordingTimelineGroups},
	{name: "failed_warning", status: "failed", limit: 20, window: 7 * 24 * time.Hour, groups: store.AllRecordingGroups},
	{name: "failed_list", status: "failed", limit: 50, groups: store.AllRecordingGroups},
	{name: "finished_list", status: "finished", limit: 50, groups: store.AllRecordingGroups},
}

// filter は、ハンドラと同じ関数で path の絞り込みを作る。
func (p recordingDistributionPath) filter(t *testing.T) store.RecordingFilter {
	t.Helper()
	status := ListRecordingsParamsStatus(p.status)
	limit := p.limit
	params := ListRecordingsParams{Status: &status, Limit: &limit}
	if p.window > 0 {
		from := recordingDistributionNow.Add(-p.window)
		params.From = &from
	}
	filter, errMsg := recordingsFilterFromParams(params)
	if errMsg != "" {
		t.Fatalf("%s: building the filter: %s", p.name, errMsg)
	}
	return filter
}

// matching は、rows のうち path の検索に当たる録画を、上限を当てずに返す順に並べる。
// 通常一覧の基底述語（ごみ箱を除く）と状態の一致に加え、失敗だけは置き換え済みを除く。
func (p recordingDistributionPath) matching(rows []recordingDistributionRow) []recordingDistributionRow {
	var from time.Time
	if p.window > 0 {
		from = recordingDistributionNow.Add(-p.window)
	}
	var matched []recordingDistributionRow
	for _, row := range rows {
		if row.deleted || row.status != p.status || (p.status == "failed" && row.superseded) {
			continue
		}
		if p.window > 0 && row.start.Before(from) {
			continue
		}
		matched = append(matched, row)
	}
	slices.SortFunc(matched, func(a, b recordingDistributionRow) int {
		return cmp.Or(b.start.Compare(a.start), cmp.Compare(b.id, a.id))
	})
	return matched
}

// expected は、path の検索が返すべき ID を返す順に並べる。0 件と上限未満も正しい期待値である。
func (p recordingDistributionPath) expected(rows []recordingDistributionRow) []int64 {
	matched := p.matching(rows)
	ids := make([]int64, 0, min(len(matched), p.limit))
	for _, row := range matched[:min(len(matched), p.limit)] {
		ids = append(ids, row.id)
	}
	return ids
}

// TestRecordingDistribution_SmallSeed は、分布の seed を小さい件数で作り、生成する件数・同じ種での再現性・
// 状態別の検索が返す ID を固定する。測定用の大きい seed と同じ生成関数を使うので、
// 測定の前提（どの行が何件できるか）が変わればここで落ちる。
func TestRecordingDistribution_SmallSeed(t *testing.T) {
	t.Parallel()
	spec := recordingDistributionSpec{history: 2_000, failRate: 0.01, inProgress: 2, seed: 2645}
	rows := generateRecordingDistribution(spec)
	if again := generateRecordingDistribution(spec); !slices.Equal(rows, again) {
		t.Fatal("the same spec generated different rows")
	}
	if other := generateRecordingDistribution(recordingDistributionSpec{
		history: spec.history, failRate: spec.failRate, inProgress: spec.inProgress, seed: spec.seed + 1,
	}); slices.Equal(rows, other) {
		t.Fatal("a different seed generated the same rows")
	}

	counts := map[string]int{}
	for _, row := range rows {
		key := row.status
		switch {
		case row.deleted:
			key += "_deleted"
		case row.superseded:
			key += "_superseded"
		}
		counts[key]++
	}
	wantCounts := map[string]int{
		"finished": 1967, "finished_deleted": 17, "failed": 10, "failed_superseded": 6,
		"recording": 2, "recording_deleted": 1,
	}
	if !maps.Equal(counts, wantCounts) {
		t.Fatalf("generated %v, want %v", counts, wantCounts)
	}
	if first, last := rows[0].start, rows[spec.history-1].start; !first.Before(last) || !last.Before(recordingDistributionNow) {
		t.Fatalf("history spans %v to %v, want an ascending history before %v", first, last, recordingDistributionNow)
	}

	wantIDs := map[string][]int64{
		"recording_list":     {2001, 2002},
		"recording_timeline": {2001, 2002},
		"failed_warning":     {1618, 1582},
		"failed_list":        {1618, 1582, 1171, 776, 449, 438, 404, 381, 78, 29},
		"finished_list": {2000, 1999, 1998, 1997, 1996, 1995, 1994, 1993, 1992, 1991, 1990, 1989, 1988, 1987,
			1986, 1985, 1984, 1983, 1982, 1981, 1980, 1979, 1978, 1977, 1976, 1975, 1974, 1973, 1972, 1971, 1970,
			1969, 1968, 1967, 1966, 1965, 1964, 1963, 1962, 1961, 1960, 1959, 1958, 1957, 1956, 1955, 1954, 1953,
			1952, 1951},
	}

	// 完了の一覧の先頭 50 件に同時刻の組があり、ID の降順で割る経路を通ることを確かめる。
	finished := recordingDistributionPaths[len(recordingDistributionPaths)-1].matching(rows)[:50]
	ties := 0
	for i := 1; i < len(finished); i++ {
		if finished[i].start.Equal(finished[i-1].start) {
			ties++
		}
	}
	if ties == 0 {
		t.Fatal("the finished list has no recordings starting at the same time")
	}

	pool := testutil.SetupDB(t)
	loadRecordingDistribution(t, pool, rows)
	var loaded int
	if err := pool.QueryRow(context.Background(), "SELECT count(*) FROM recordings").Scan(&loaded); err != nil {
		t.Fatalf("counting recordings: %v", err)
	}
	if loaded != len(rows) {
		t.Fatalf("loaded %d recordings, want %d", loaded, len(rows))
	}
	recordings := pgstore.NewRecordings(pool, "")
	for _, path := range recordingDistributionPaths {
		want := path.expected(rows)
		if !slices.Equal(want, wantIDs[path.name]) {
			t.Errorf("%s: the generator expects %v, want the fixed %v", path.name, want, wantIDs[path.name])
		}
		got, err := recordings.List(context.Background(), path.filter(t), path.groups)
		if err != nil {
			t.Fatalf("%s: %v", path.name, err)
		}
		if ids := recordingQueryRowIDs(got); !slices.Equal(ids, want) {
			t.Errorf("%s returned %v, want %v", path.name, ids, want)
		}
	}
}

// TestRecordingQuery_DistributionBenchmark は、履歴の件数と失敗率を変えて、状態別の検索が recordings を
// どれだけ読むかを測る。履歴は 17,630・73,000・300,000 件（ROKUBAN_BENCH_MILLION=1 なら 100 万件も）、
// 失敗率は 0%・0.01%・0.1%・1%、録画中は 2 件に固定する。分布は generateRecordingDistribution のとおりで、
// 失敗は過去に偏る。
//
// 退行の指標は、recordings の走査ノードが読んだ行数である。実時間と違って機械と負荷で揺れないので、
// 小さな差でも合否に使える。次の 3 つを確かめる。
//
//   - 上限: どの検索も、返す件数の上限 × recordingScanRowsPerResult + recordingScanRowsSlack 行までしか読まない
//   - 履歴だけを増やした対: 失敗率が同じなら、履歴を増やしても読む行が recordingScanRowsSlack を超えて増えない
//   - 検出感度: 同じ文を索引の走査を禁じたトランザクションで測ると、上限を超える（検査が全件走査を捕まえられる）
//
// 失敗率だけを変えた対は、失敗の検索の読む行が該当数とともにどう動くかとして出す。該当数が上限より多ければ
// 読む行は上限で止まり、少なければ該当数で決まるので、どちらも上の上限に収まる。
//
// 返す録画は ID と順序まで、生成した行から Go で求めた期待値と照合する。DB の時間は計画と実行の和を
// 11 回測り、最小・中央値・9 割点・最大を出す。判定には使わない。
//
// 棚のハーネスと同じく ROKUBAN_BENCH_DATABASE_URL を渡したときだけ動き、渡された DB を TRUNCATE する。
// 破棄してよい専用の DB だけを渡す（docs/api/rest.md「履歴の件数と失敗率を変えても状態別の検索は返す件数で止まる」）。
func TestRecordingQuery_DistributionBenchmark(t *testing.T) {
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

	var version string
	if err := pool.QueryRow(ctx, "SHOW server_version").Scan(&version); err != nil {
		t.Fatalf("reading the server version: %v", err)
	}
	indexes := pool.QueryRow(ctx, `
SELECT string_agg(indexname, ', ' ORDER BY indexname) FROM pg_indexes
WHERE schemaname = 'public' AND tablename = 'recordings'`)
	var indexNames string
	if err := indexes.Scan(&indexNames); err != nil {
		t.Fatalf("listing the indexes of recordings: %v", err)
	}
	t.Logf("PostgreSQL %s; indexes of recordings: %s", version, indexNames)

	histories := []int{17_630, 73_000, 300_000}
	if os.Getenv(recordingDistributionMillion) == "1" {
		histories = append(histories, 1_000_000)
	}
	rates := []float64{0, 0.0001, 0.001, 0.01}

	// read[rate][path] は、直前に測った履歴の件数で読んだ行数である。
	previous := map[float64]map[string]int64{}
	for _, history := range histories {
		for _, rate := range rates {
			spec := recordingDistributionSpec{history: history, failRate: rate, inProgress: 2, seed: 2645}
			t.Run(fmt.Sprintf("history_%d_fail_%g%%", history, rate*100), func(t *testing.T) {
				rows := generateRecordingDistribution(spec)
				loadRecordingDistribution(t, pool, rows)
				var tableBlocks int64
				if err := pool.QueryRow(ctx, "SELECT pg_relation_size('recordings') / current_setting('block_size')::int").
					Scan(&tableBlocks); err != nil {
					t.Fatalf("reading the size of recordings: %v", err)
				}
				t.Logf("history %d, fail rate %g%%: %d recordings, %d heap blocks", history, rate*100, len(rows), tableBlocks)

				read := map[string]int64{}
				for _, path := range recordingDistributionPaths {
					want := path.expected(rows)
					recorder.reset()
					got, err := traced.List(ctx, path.filter(t), path.groups)
					if err != nil {
						t.Fatalf("%s: %v", path.name, err)
					}
					if ids := recordingQueryRowIDs(got); !slices.Equal(ids, want) {
						t.Fatalf("%s returned %v, want %v", path.name, ids, want)
					}
					sent := recorder.take()
					if len(sent) != 1 {
						t.Fatalf("%s sent %d statements, want 1", path.name, len(sent))
					}
					scan := explainRecordingsScan(t, ctx, pool, sent[0].sql, sent[0].args)
					read[path.name] = scan.rowsRead
					t.Logf("%s: %d matching, returned %d; %s; DB time %s", path.name, len(path.matching(rows)), len(want),
						scan, dbTimeDistribution(t, ctx, pool, sent[0].sql, sent[0].args))

					rowsLimit := int64(path.limit*recordingScanRowsPerResult + recordingScanRowsSlack)
					if scan.rowsRead > rowsLimit {
						t.Errorf("%s read %d rows of recordings for %d results, want at most %d",
							path.name, scan.rowsRead, len(want), rowsLimit)
					}
					if before, ok := previous[rate][path.name]; ok && scan.rowsRead > before+recordingScanRowsSlack {
						t.Errorf("%s read %d rows of recordings, %d more than with the smaller history: "+
							"the rows read grow with the history, want at most %d more",
							path.name, scan.rowsRead, scan.rowsRead-before, recordingScanRowsSlack)
					}

					forced := explainWithoutIndexScans(t, ctx, pool, sent[0].sql, sent[0].args, want)
					t.Logf("%s with index scans disabled: %s", path.name, forced)
					if forced.rowsRead <= rowsLimit {
						t.Errorf("%s with index scans disabled read %d rows, want more than %d: "+
							"the seed is too small for the check to detect a full scan", path.name, forced.rowsRead, rowsLimit)
					}
				}
				previous[rate] = read
			})
		}
	}
}

// explainWithoutIndexScans は、索引の走査を禁じたトランザクションで文を実行・EXPLAIN し、巻き戻す。
// 全件走査に戻した計画でも同じ ID を返すことと、そのとき読む量を確かめる。
func explainWithoutIndexScans(t *testing.T, ctx context.Context, pool *pgxpool.Pool, sql string, args []any, want []int64) sparseRecordingsScan {
	t.Helper()
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatalf("beginning the transaction without index scans: %v", err)
	}
	defer func() {
		if err := tx.Rollback(ctx); err != nil {
			t.Fatalf("rolling back the transaction without index scans: %v", err)
		}
	}()
	if _, err := tx.Exec(ctx,
		"SET LOCAL enable_indexscan = off; SET LOCAL enable_indexonlyscan = off; SET LOCAL enable_bitmapscan = off",
		pgx.QueryExecModeSimpleProtocol); err != nil {
		t.Fatalf("disabling index scans: %v", err)
	}
	if got := queryRecordingIDs(t, ctx, tx, sql, args); !slices.Equal(got, want) {
		t.Fatalf("without index scans the statement returned %v, want %v", got, want)
	}
	scan := explainRecordingsScan(t, ctx, tx, sql, args)
	if strings.Contains(scan.nodes, "Index") {
		// 主キーで 1 件を引く副問い合わせは、索引を禁じても索引で読むことがある。走査量はその分だけ増える。
		t.Logf("index scans remained with index scans disabled: %s", scan.nodes)
	}
	return scan
}

// dbTimeDistribution は、EXPLAIN (ANALYZE) の計画時間 + 実行時間を 11 回測り、最小・中央値・9 割点・最大を返す。
func dbTimeDistribution(t *testing.T, ctx context.Context, db rowQuerier, sql string, args []any) string {
	t.Helper()
	samples := make([]time.Duration, 11)
	for i := range samples {
		samples[i] = explainDBTime(t, ctx, db, sql, args)
	}
	slices.Sort(samples)
	p90 := samples[int(math.Ceil(0.9*float64(len(samples))))-1]
	return fmt.Sprintf("min %v, median %v, p90 %v, max %v",
		samples[0].Round(time.Microsecond), samples[len(samples)/2].Round(time.Microsecond),
		p90.Round(time.Microsecond), samples[len(samples)-1].Round(time.Microsecond))
}
