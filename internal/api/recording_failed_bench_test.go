package api

import (
	"context"
	"fmt"
	"os"
	"slices"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fetburner/rokuban/internal/store"
	"github.com/fetburner/rokuban/internal/store/pgstore"
)

// failedRecordingIndex は、生きている失敗の行だけを日時・ID の降順で持つ部分索引である（移行 00086）。
const failedRecordingIndex = "recordings_failed_program_start_at_id_idx"

// failedRecordingBenchCase は、失敗録画の検索を測る母集団の 1 通りである。
type failedRecordingBenchCase struct {
	name string
	// history は完了・失敗の履歴の件数、interval は履歴の録画の間隔である。
	history  int
	interval time.Duration
	// failEvery 件に 1 件を失敗にする。0 なら履歴に失敗を置かない。
	failEvery int
	// supersede が真なら、失敗 10 件のうち 9 件を置き換え済みにする。
	supersede bool
	// boundary が真なら、窓の下限ちょうどと 1 秒前に生きている失敗を置く。
	boundary bool
	// scansWithout は、部分索引が無いと上限を超えて読むはずの検索（"warning" と "list"）である。
	// seed がその退行を再現できていることを毎回確かめる。
	scansWithout []string
}

// TestRecordingQuery_FailedScanBenchmark は、失敗録画の 2 つの検索が recordings をどれだけ読むかを測り、
// 生きている失敗だけを持つ部分索引で読んでいることを確かめる。
//
//   - 警告: ホームの失敗警告と同じ status=failed・7 日前の下限・上限 20 件
//   - 一覧: 録画一覧の「失敗」の絞り込みと同じ status=failed・下限なし・上限 50 件
//
// 母集団は、履歴の密度（1 分おきと 30 分おき）と、失敗の数（0 件、境界の 2 件だけ、10 件に 1 件、
// 10 件に 1 件のうち 9 割が置き換え済み）の組み合わせで作る。
//
// 返す録画は ID と順序まで照合する。ごみ箱の失敗、置き換え済みの失敗、窓の下限の 1 秒前の失敗を
// 置き、警告には下限ちょうどの失敗が出ることを確かめる。読んだ行数には全件走査の測定用テストと同じ上限を当て、
// 同じ文を部分索引を落としたトランザクションで測って、失敗が少ない母集団では上限を超えることも確かめる
// （docs/api/rest.md「失敗が少ないときも履歴の全体を読まない」）。
//
// 棚のハーネスと同じく ROKUBAN_BENCH_DATABASE_URL を渡したときだけ動き、渡された DB を TRUNCATE する。
func TestRecordingQuery_FailedScanBenchmark(t *testing.T) {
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

	cases := []failedRecordingBenchCase{}
	for _, density := range []struct {
		name     string
		interval time.Duration
	}{
		{name: "dense", interval: time.Minute},
		{name: "sparse", interval: 30 * time.Minute},
	} {
		// 失敗が少ないと、警告は窓の中を、一覧は表の全体を読む。30 分おきの窓は 336 行で、上限を超えない。
		few := []string{"list"}
		if density.interval == time.Minute {
			few = append(few, "warning")
		}
		cases = append(cases,
			failedRecordingBenchCase{name: density.name + "_none", interval: density.interval, scansWithout: few},
			failedRecordingBenchCase{name: density.name + "_boundary_only", interval: density.interval, boundary: true,
				scansWithout: few},
			failedRecordingBenchCase{name: density.name + "_every_10", interval: density.interval, failEvery: 10, boundary: true},
			failedRecordingBenchCase{name: density.name + "_every_10_mostly_superseded", interval: density.interval,
				failEvery: 10, supersede: true, boundary: true, scansWithout: []string{"list"}},
		)
	}

	for _, c := range cases {
		c.history = 73_000
		t.Run(c.name, func(t *testing.T) {
			seed := seedFailedRecordingBenchmark(t, pool, c)
			warningLimit := 20
			paths := []struct {
				name   string
				params ListRecordingsParams
				want   []int64
			}{
				{name: "warning", params: ListRecordingsParams{From: &seed.from, Limit: &warningLimit}, want: seed.warning},
				{name: "list", params: ListRecordingsParams{}, want: seed.list},
			}
			for _, path := range paths {
				status := ListRecordingsParamsStatus("failed")
				path.params.Status = &status
				filter, errMsg := recordingsFilterFromParams(path.params)
				if errMsg != "" {
					t.Fatalf("%s: building the filter: %s", path.name, errMsg)
				}
				recorder.reset()
				rows, err := traced.List(ctx, filter, store.AllRecordingGroups)
				if err != nil {
					t.Fatalf("%s: %v", path.name, err)
				}
				if got := recordingQueryRowIDs(rows); !slices.Equal(got, path.want) {
					t.Fatalf("%s returned recordings %v, want %v", path.name, got, path.want)
				}
				sent := recorder.take()
				if len(sent) != 1 {
					t.Fatalf("%s sent %d statements, want 1", path.name, len(sent))
				}
				indexed := explainRecordingsScan(t, ctx, pool, sent[0].sql, sent[0].args)
				indexed.dbTime = medianDBTime(t, ctx, pool, sent[0].sql, sent[0].args)
				unindexed := explainWithoutIndex(t, ctx, pool, failedRecordingIndex, sent[0].sql, sent[0].args, path.want)
				t.Logf("%s %s: returned %d", c.name, path.name, len(path.want))
				t.Logf("  with %s: %s", failedRecordingIndex, indexed)
				t.Logf("  without %s: %s", failedRecordingIndex, unindexed)

				rowsLimit := int64(filter.Limit*recordingScanRowsPerResult + recordingScanRowsSlack)
				if indexed.rowsRead > rowsLimit {
					t.Errorf("%s read %d rows of recordings for %d failed recordings, want at most %d: "+
						"the failed list reads the history instead of %s",
						path.name, indexed.rowsRead, len(path.want), rowsLimit, failedRecordingIndex)
				}
				if slices.Contains(c.scansWithout, path.name) && unindexed.rowsRead <= rowsLimit {
					t.Errorf("%s without %s read %d rows of recordings, want more than %d: "+
						"the seed no longer reproduces the scan, so this check cannot detect it",
						path.name, failedRecordingIndex, unindexed.rowsRead, rowsLimit)
				}
			}
			var size int64
			if err := pool.QueryRow(ctx, "SELECT pg_relation_size($1::regclass)", failedRecordingIndex).Scan(&size); err != nil {
				t.Fatalf("reading the size of %s (is the database migrated?): %v", failedRecordingIndex, err)
			}
			t.Logf("%s: %d bytes", failedRecordingIndex, size)
			logFailedRecordingUpdateCost(t, ctx, pool)
		})
	}
}

// failedRecordingSeed は、seed のあとに 2 つの検索が返すべき ID（program_start_at, id の降順）と、
// 警告に渡す下限である。
type failedRecordingSeed struct {
	from    time.Time
	warning []int64
	list    []int64
}

// seedFailedRecordingBenchmark は録画の表を空にし、c の母集団を入れる。
//
// 履歴は 2020-01-01 から c.interval おきに始まる完了の録画で、c.failEvery 件に 1 件を失敗にする。
// c.supersede なら、失敗 10 件のうち 9 件を置き換え済みにする。失敗でない行の 100 件に 1 件をごみ箱に入れる。
//
// 「今」は最後の履歴の 1 時間後の時頭で、警告の下限はその 7 日前である。窓の中（下限の 1 時間後）には、
// どの母集団でも、ごみ箱の失敗と置き換え済みの失敗を 1 件ずつ置く。c.boundary なら、さらに下限ちょうどの失敗と
// 下限の 1 秒前の失敗を置く。下限ちょうどは警告に出し、1 秒前は一覧にだけ出る。
//
// TRUNCATE ... CASCADE は外部キーで録画を参照する表をすべて空にする。
func seedFailedRecordingBenchmark(t *testing.T, pool *pgxpool.Pool, c failedRecordingBenchCase) failedRecordingSeed {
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
  timestamptz '2020-01-01 00:00:00+00' + i * $2::interval, 1800000,
  CASE WHEN failed THEN 'failed' ELSE 'finished' END,
  CASE WHEN NOT failed AND i % 100 = 1 THEN now() ELSE NULL END,
  CASE WHEN failed AND $4::bool AND (i / $3::int) % 10 <> 0 THEN now() ELSE NULL END
FROM generate_series(1, $1::int) AS s(i),
     LATERAL (SELECT $3::int > 0 AND i % greatest($3::int, 1) = 0 AS failed) AS f;
`, pgx.QueryExecModeSimpleProtocol, c.history, fmt.Sprintf("%d seconds", int(c.interval.Seconds())), c.failEvery, c.supersede); err != nil {
		t.Fatalf("seeding the failed recording history: %v", err)
	}

	var now time.Time
	if err := pool.QueryRow(ctx,
		`SELECT date_trunc('hour', max(program_start_at) + interval '1 hour') FROM recordings`).Scan(&now); err != nil {
		t.Fatalf("reading the benchmark clock: %v", err)
	}
	from := now.Add(-7 * 24 * time.Hour)

	boundary := `
INSERT INTO recordings (
  source, site, network_id, service_id, event_id, service_name, channel_type, channel,
  title, program_start_at, program_duration_ms, status, deleted_at, superseded_at
)
VALUES
  ('manual', 'default', 32678, 5168, 3000001, 'benchmark', 'GR', '27', 'ごみ箱の失敗',
   $1::timestamptz + interval '1 hour', 1800000, 'failed', now(), NULL),
  ('manual', 'default', 32678, 5168, 3000002, 'benchmark', 'GR', '27', '置き換え済みの失敗',
   $1::timestamptz + interval '1 hour', 1800000, 'failed', NULL, now())`
	if c.boundary {
		boundary += `,
  ('manual', 'default', 32678, 5168, 3000003, 'benchmark', 'GR', '27', '下限ちょうどの失敗',
   $1::timestamptz, 1800000, 'failed', NULL, NULL),
  ('manual', 'default', 32678, 5168, 3000004, 'benchmark', 'GR', '27', '下限の 1 秒前の失敗',
   $1::timestamptz - interval '1 second', 1800000, 'failed', NULL, NULL)`
	}
	if _, err := pool.Exec(ctx, boundary, from); err != nil {
		t.Fatalf("seeding the failed recordings around the window: %v", err)
	}
	if _, err := pool.Exec(ctx, "VACUUM ANALYZE recordings"); err != nil {
		t.Fatalf("vacuum-analyzing recordings: %v", err)
	}

	expect := func(limit int, from *time.Time) []int64 {
		rows, err := pool.Query(ctx, `
SELECT id FROM recordings
WHERE status = 'failed' AND deleted_at IS NULL AND superseded_at IS NULL
  AND ($1::timestamptz IS NULL OR program_start_at >= $1::timestamptz)
ORDER BY program_start_at DESC, id DESC
LIMIT $2`, from, limit)
		if err != nil {
			t.Fatalf("reading the expected recordings: %v", err)
		}
		ids, err := pgx.CollectRows(rows, pgx.RowTo[int64])
		if err != nil {
			t.Fatalf("collecting the expected recordings: %v", err)
		}
		if ids == nil {
			ids = []int64{}
		}
		return ids
	}
	seed := failedRecordingSeed{from: from, warning: expect(20, &from), list: expect(defaultRecordingsLimit, nil)}

	// 境界の行が期待どおりに効いていることを、seed 自身でも確かめる。
	titles := func(ids []int64) []string {
		rows, err := pool.Query(ctx, `SELECT title FROM recordings WHERE id = ANY($1) ORDER BY id`, ids)
		if err != nil {
			t.Fatalf("reading titles: %v", err)
		}
		names, err := pgx.CollectRows(rows, pgx.RowTo[string])
		if err != nil {
			t.Fatalf("collecting titles: %v", err)
		}
		return names
	}
	warningTitles, listTitles := titles(seed.warning), titles(seed.list)
	for _, excluded := range []string{"ごみ箱の失敗", "置き換え済みの失敗"} {
		if slices.Contains(warningTitles, excluded) || slices.Contains(listTitles, excluded) {
			t.Fatalf("%q must not be returned", excluded)
		}
	}
	if slices.Contains(warningTitles, "下限の 1 秒前の失敗") {
		t.Fatalf("the failure 1 second before the lower bound must not be in the warning")
	}
	// 窓の中の失敗が 20 件を超えると、下限ちょうどの失敗は上限で切られる。
	if atLowerBound := slices.Contains(warningTitles, "下限ちょうどの失敗"); atLowerBound != (c.boundary && len(seed.warning) < 20) {
		t.Fatalf("the failure at the lower bound in the warning: %v, want %v", atLowerBound, !atLowerBound)
	}
	return seed
}

func recordingQueryRowIDs(rows []store.RecordingQueryRow) []int64 {
	ids := make([]int64, len(rows))
	for i, row := range rows {
		ids[i] = row.ID
	}
	return ids
}

// logFailedRecordingUpdateCost は、録画の状態の書き換え 200 件ぶんの WAL と時間を、部分索引の有無で 5 回ずつ
// 交互に測って出す。判定には使わない。
//
// 書き換える前の状態は確定させ、VACUUM してから測る。測る書き換えはトランザクションの中で行い、巻き戻す。
// 索引が無い側は、同じトランザクションの中で部分索引を落とす。
//
//   - 録画中 → 失敗: 新しい行が部分索引に入る
//   - 失敗 → 置き換え済み: 新しい行は部分索引に入らない
//   - 失敗の failure_reported だけを書く: 索引の列も述語の列も変わらない
//   - 録画中 → 完了: 部分索引と関係がない
func logFailedRecordingUpdateCost(t *testing.T, ctx context.Context, pool *pgxpool.Pool) {
	t.Helper()
	rows, err := pool.Query(ctx, `
SELECT id FROM recordings
WHERE status = 'finished' AND deleted_at IS NULL AND superseded_at IS NULL
ORDER BY id DESC
LIMIT 200`)
	if err != nil {
		t.Fatalf("choosing the recordings to update: %v", err)
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[int64])
	if err != nil {
		t.Fatalf("collecting the recordings to update: %v", err)
	}
	if len(ids) != 200 {
		t.Fatalf("chose %d recordings to update, want 200", len(ids))
	}
	updates := []struct {
		name   string
		before string
		update string
	}{
		{name: "recording to failed", before: "recording",
			update: `UPDATE recordings SET status = 'failed', updated_at = now() WHERE id = ANY($1)`},
		{name: "failed to superseded", before: "failed",
			update: `UPDATE recordings SET superseded_at = now(), updated_at = now() WHERE id = ANY($1)`},
		{name: "failure_reported on failed", before: "failed",
			update: `UPDATE recordings SET failure_reported = true WHERE id = ANY($1)`},
		{name: "recording to finished", before: "recording",
			update: `UPDATE recordings SET status = 'finished', updated_at = now() WHERE id = ANY($1)`},
	}
	for _, u := range updates {
		if _, err := pool.Exec(ctx,
			`UPDATE recordings SET status = $2, superseded_at = NULL, failure_reported = false WHERE id = ANY($1)`,
			ids, u.before); err != nil {
			t.Fatalf("%s: setting the state before the update: %v", u.name, err)
		}
		if _, err := pool.Exec(ctx, "VACUUM recordings"); err != nil {
			t.Fatalf("vacuuming recordings: %v", err)
		}
		walBytes := map[bool][]int64{}
		durations := map[bool][]time.Duration{}
		for range 5 {
			for _, withIndex := range []bool{true, false} {
				bytes, elapsed := measureRolledBackUpdate(t, ctx, pool, u.update, ids, withIndex)
				walBytes[withIndex] = append(walBytes[withIndex], bytes)
				durations[withIndex] = append(durations[withIndex], elapsed)
			}
		}
		for _, withIndex := range []bool{true, false} {
			slices.Sort(walBytes[withIndex])
			slices.Sort(durations[withIndex])
			wal := walBytes[withIndex][2]
			t.Logf("  update %q x200, %s %v: WAL median %d B (%d B per row), time median %v",
				u.name, failedRecordingIndex, withIndex, wal, wal/200, durations[withIndex][2])
		}
	}
}

// measureRolledBackUpdate は、書き換えを 1 回だけトランザクションの中で行って WAL の量と時間を測り、巻き戻す。
func measureRolledBackUpdate(t *testing.T, ctx context.Context, pool *pgxpool.Pool, update string, ids []int64, withIndex bool) (int64, time.Duration) {
	t.Helper()
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatalf("beginning the update transaction: %v", err)
	}
	defer func() {
		if err := tx.Rollback(ctx); err != nil {
			t.Fatalf("rolling back the update transaction: %v", err)
		}
	}()
	if !withIndex {
		if _, err := tx.Exec(ctx, "DROP INDEX "+failedRecordingIndex); err != nil {
			t.Fatalf("dropping %s: %v", failedRecordingIndex, err)
		}
	}
	var before string
	if err := tx.QueryRow(ctx, "SELECT pg_current_wal_insert_lsn()::text").Scan(&before); err != nil {
		t.Fatalf("reading the WAL position: %v", err)
	}
	start := time.Now()
	tag, err := tx.Exec(ctx, update, ids)
	if err != nil {
		t.Fatalf("updating: %v", err)
	}
	elapsed := time.Since(start)
	if tag.RowsAffected() != int64(len(ids)) {
		t.Fatalf("updated %d rows, want %d", tag.RowsAffected(), len(ids))
	}
	var bytes int64
	if err := tx.QueryRow(ctx, "SELECT pg_wal_lsn_diff(pg_current_wal_insert_lsn(), $1::pg_lsn)::bigint", before).Scan(&bytes); err != nil {
		t.Fatalf("reading the WAL difference: %v", err)
	}
	return bytes, elapsed
}
