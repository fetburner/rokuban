package mysqlstore

import (
	"cmp"
	"context"
	"database/sql"
	"fmt"
	"math/rand/v2"
	"os"
	"regexp"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/go-sql-driver/mysql"

	"github.com/fetburner/rokuban/internal/mysqldb"
	"github.com/fetburner/rokuban/internal/mysqltest"
	"github.com/fetburner/rokuban/internal/store"
	"github.com/fetburner/rokuban/internal/store/recordingsql"
)

// recordingIndexBenchEnv を "1" にすると、TestRecordingQuery_MySQLStatusIndexBenchmark が既存の索引と
// 候補の索引で状態別の検索を測る。測定は ROKUBAN_TEST_MYSQL_DSN の MySQL に使い捨ての DB を作って行う。
const recordingIndexBenchEnv = "ROKUBAN_BENCH_MYSQL_INDEX"

// recordingIndexCandidate は、ルールを指定しない状態別の検索のために比べる候補の索引である。
const recordingIndexCandidate = "ALTER TABLE recordings ADD INDEX recordings_status_start_id (status, program_start_at DESC, id DESC)"

// recordingIndexNow は、分布の「今」である。実時刻に依存させず、生成する行と期待 ID を固定する。
var recordingIndexNow = time.Date(2026, 6, 1, 0, 0, 0, 0, time.UTC)

// recordingIndexRules は、分布の録画を割り振るルールの数である。
const recordingIndexRules = 8

// recordingIndexSpec は、状態別の検索を測る録画の分布である。
type recordingIndexSpec struct {
	// history は完了・失敗の履歴の件数である。
	history int
	// failRate は履歴のうち失敗にする割合の平均である。古い履歴ほど失敗にしやすくする。
	failRate float64
	// inProgress は録画中の件数である。
	inProgress int
	// seed は乱数の種である。同じ spec からは同じ行ができる。
	seed uint64
}

// recordingIndexRow は、分布が入れる録画 1 件である。ID は入れた順に 1 から振る。
// rule は 1 からのルールの番号で、0 は手動の録画を表す。
type recordingIndexRow struct {
	id         int64
	start      time.Time
	status     string
	serviceID  int32
	rule       int
	deleted    bool
	superseded bool
}

// generateRecordingIndexRows は spec の録画を、ID の順（入れる順）に作る。
//
// 履歴は「今」の 1 時間前から過去へ、5〜25 分（平均 15 分）の間隔で並べる。20 件に 1 件は、ひとつ新しい
// 履歴と同じ時刻に別のサービスで始める（同時刻の並びを ID で割る経路とページの境界を通す）。
// 失敗にする確率は、最も古い履歴で failRate の 1.5 倍、最も新しい履歴で 0.5 倍になるように直線で減らす。
// 失敗の 4 件に 1 件は置き換え済み、それ以外の 100 件に 1 件はごみ箱に入れる。
// 履歴の 5 件に 4 件はルールの録画にし、ルールは 8 本から一様に選ぶ。
//
// 録画中は「今」の 20 分前から 20 分おきに過去へ inProgress 件を置き、最後に、ごみ箱の録画中を 1 件置く。
//
// 乱数は PCG の Uint64 だけを使い、[0, 1) への写像は自前で行う。Go の版で値が変わらない。
func generateRecordingIndexRows(spec recordingIndexSpec) []recordingIndexRow {
	source := rand.NewPCG(spec.seed, 0x9e3779b97f4a7c15)
	uniform := func() float64 { return float64(source.Uint64()>>11) / (1 << 53) }

	starts := make([]time.Time, spec.history)
	sameAsNewer := make([]bool, spec.history)
	cursor := recordingIndexNow.Add(-time.Hour)
	for j := spec.history - 1; j >= 0; j-- {
		if j < spec.history-1 && uniform() < 0.05 {
			sameAsNewer[j] = true
		} else {
			cursor = cursor.Add(-time.Duration(5+int(uniform()*21)) * time.Minute)
		}
		starts[j] = cursor
	}

	rows := make([]recordingIndexRow, 0, spec.history+spec.inProgress+1)
	for j := range spec.history {
		row := recordingIndexRow{start: starts[j], status: "finished", serviceID: 5168}
		if sameAsNewer[j] {
			row.serviceID = 5169
		}
		if uniform() < 0.8 {
			row.rule = 1 + int(uniform()*recordingIndexRules)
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
		rows = append(rows, recordingIndexRow{
			start:     recordingIndexNow.Add(-time.Duration(i+1) * 20 * time.Minute),
			status:    "recording",
			serviceID: 5168,
			rule:      1 + i%recordingIndexRules,
		})
	}
	rows = append(rows, recordingIndexRow{
		start: recordingIndexNow.Add(-10 * time.Minute), status: "recording", serviceID: 5168, deleted: true,
	})
	for i := range rows {
		rows[i].id = int64(i + 1)
	}
	return rows
}

// recordingIndexFixture は、分布を入れた使い捨ての DB である。
type recordingIndexFixture struct {
	db *sql.DB
	// inline は同じ DB への、引数を文に埋め込むプールである。EXPLAIN ANALYZE を準備済みの文にしない。
	inline *sql.DB
	// ruleIDs は分布のルールの番号（1 から）を rules.id に写す。
	ruleIDs []int64
	rows    []recordingIndexRow
}

// loadRecordingIndexRows は使い捨ての DB を作り、ルールと rows を入れて統計を取り直す。
func loadRecordingIndexRows(t *testing.T, rows []recordingIndexRow) *recordingIndexFixture {
	t.Helper()
	ctx := context.Background()
	db := mysqltest.SetupDB(t)
	f := &recordingIndexFixture{db: db, inline: openInlinePool(t, db), rows: rows}
	for i := range recordingIndexRules {
		id, err := execFixture(t, db, `INSERT INTO rules (name) VALUES (?)`, fmt.Sprintf("索引の測定 %d", i+1)).LastInsertId()
		if err != nil {
			t.Fatalf("reading benchmark rule ID: %v", err)
		}
		f.ruleIDs = append(f.ruleIDs, id)
	}
	withoutLabelRuleInsertTrigger(t, ctx, db, func() {
		insertRecordingIndexRows(t, ctx, db, f.ruleIDs, rows)
	})
	analyzeRecordings(t, db)
	return f
}

// labelRuleInsertTrigger は、録画の INSERT ごとにラベル規則の当たりを作り直すトリガーである。
// 分布の行はラベル規則が無いので当たりを作らない。00025 より前のトリガーは 1 件の INSERT が
// 履歴の件数に比例して遅かったので外して入れていた。今のトリガーは 1 件 0.4 ms 程度だが、
// 測る対象ではないので外したままにする。
const labelRuleInsertTrigger = "recordings_label_rule_sync_insert"

// withoutLabelRuleInsertTrigger は、ラベル規則の INSERT トリガーを外して fn を実行し、同じ定義で付け直す。
// 使い捨ての DB でだけ使う。fn の後は、本番と同じトリガーの揃った DB に戻る。
func withoutLabelRuleInsertTrigger(t *testing.T, ctx context.Context, db *sql.DB, fn func()) {
	t.Helper()
	var name, sqlMode, statement, charset, collation, dbCollation string
	var created sql.NullTime
	if err := db.QueryRowContext(ctx, "SHOW CREATE TRIGGER "+labelRuleInsertTrigger).Scan(
		&name, &sqlMode, &statement, &charset, &collation, &dbCollation, &created); err != nil {
		t.Fatalf("reading the label rule insert trigger: %v", err)
	}
	execFixture(t, db, "DROP TRIGGER "+labelRuleInsertTrigger)
	fn()
	execFixture(t, db, statement)
}

// insertRecordingIndexRows は rows を ID を明示して 500 件ずつ入れる。
func insertRecordingIndexRows(t *testing.T, ctx context.Context, db *sql.DB, ruleIDs []int64, rows []recordingIndexRow) {
	t.Helper()
	removedAt := recordingIndexNow
	for batch := range slices.Chunk(rows, 500) {
		var text strings.Builder
		text.WriteString(`INSERT INTO recordings (id, rule_id, source, site, network_id, service_id, event_id, service_name,
    channel_type, channel, title, program_start_at, program_duration_ms, status, deleted_at, superseded_at) VALUES `)
		args := make([]any, 0, len(batch)*14)
		for i, row := range batch {
			if i > 0 {
				text.WriteString(", ")
			}
			text.WriteString("(?, ?, ?, 'default', 32678, ?, ?, 'benchmark', 'GR', '27', ?, ?, 1800000, ?, ?, ?)")
			var ruleID any
			source := "manual"
			if row.rule > 0 {
				ruleID = ruleIDs[row.rule-1]
				source = "rule"
			}
			var deletedAt, supersededAt any
			if row.deleted {
				deletedAt = removedAt
			}
			if row.superseded {
				supersededAt = removedAt
			}
			args = append(args, row.id, ruleID, source, row.serviceID, int32(row.id),
				fmt.Sprintf("分布 %d", row.id), row.start, row.status, deletedAt, supersededAt)
		}
		if _, err := db.ExecContext(ctx, text.String(), args...); err != nil {
			t.Fatalf("inserting the recording distribution: %v", err)
		}
	}
}

// analyzeRecordings は録画の表の統計を取り直す。
func analyzeRecordings(t *testing.T, db *sql.DB) {
	t.Helper()
	rows, err := db.QueryContext(context.Background(), "ANALYZE TABLE recordings")
	if err != nil {
		t.Fatalf("analyzing recordings: %v", err)
	}
	defer func() { _ = rows.Close() }()
	for rows.Next() {
		var table, op, msgType, msgText string
		if err := rows.Scan(&table, &op, &msgType, &msgText); err != nil {
			t.Fatalf("reading the ANALYZE result: %v", err)
		}
		if msgType == "error" {
			t.Fatalf("analyzing recordings: %s", msgText)
		}
	}
	if err := rows.Err(); err != nil {
		t.Fatalf("reading the ANALYZE result: %v", err)
	}
}

// addRecordingIndexCandidate は候補の索引を足し、統計を取り直す。
func addRecordingIndexCandidate(t *testing.T, db *sql.DB) {
	t.Helper()
	execFixture(t, db, recordingIndexCandidate)
	analyzeRecordings(t, db)
}

// openInlinePool は db と同じ DB に、引数を文に埋め込むプールを開く。接続設定は本番と同じにする。
func openInlinePool(t *testing.T, db *sql.DB) *sql.DB {
	t.Helper()
	var name string
	if err := db.QueryRowContext(context.Background(), "SELECT DATABASE()").Scan(&name); err != nil {
		t.Fatalf("reading the benchmark database name: %v", err)
	}
	base, err := mysql.ParseDSN(mysqltest.TestDSN(t))
	if err != nil {
		t.Fatalf("parsing the MySQL DSN: %v", err)
	}
	base.DBName = name
	cfg, err := mysqldb.PoolConfig(base.FormatDSN())
	if err != nil {
		t.Fatalf("building the inline pool config: %v", err)
	}
	cfg.InterpolateParams = true
	connector, err := mysql.NewConnector(cfg)
	if err != nil {
		t.Fatalf("creating the inline MySQL connector: %v", err)
	}
	pool := sql.OpenDB(connector)
	t.Cleanup(func() { _ = pool.Close() })
	return pool
}

// recordingIndexPath は、分布の上で測る状態別の検索 1 本である。
type recordingIndexPath struct {
	name   string
	status string
	limit  int
	// floor が正なら、開始時刻の下限を「今」の floor 前にする。
	floor time.Duration
	// timeline なら、開始時刻を「今」の 48 時間前から 24 時間後までに絞る（ホームの時間軸の窓）。
	timeline bool
	// rule が正なら、その番号のルールの録画に絞る。
	rule int
	// nextPage なら、同じ検索の先頭ページの末尾をカーソルにして次のページを読む。
	nextPage bool
	groups   store.RecordingGroups
}

// recordingIndexPaths は、録画一覧・ホームの時間軸・ホームの失敗警告の状態別の検索と、
// ルールを指定した検索である。ホームの時間軸は基本情報とドロップの集計だけを読む。
var recordingIndexPaths = []recordingIndexPath{
	{name: "recording_list", status: "recording", limit: 50, groups: store.AllRecordingGroups},
	{name: "recording_timeline", status: "recording", limit: 200, groups: store.RecordingGroupDrop},
	{name: "failed_warning_7d", status: "failed", limit: 20, floor: 7 * 24 * time.Hour, groups: store.AllRecordingGroups},
	{name: "failed_warning_unbounded", status: "failed", limit: 20, groups: store.AllRecordingGroups},
	{name: "finished_first", status: "finished", limit: 50, groups: store.AllRecordingGroups},
	{name: "finished_next", status: "finished", limit: 50, nextPage: true, groups: store.AllRecordingGroups},
	{name: "finished_timeline", status: "finished", limit: 200, timeline: true, groups: store.RecordingGroupDrop},
	{name: "failed_timeline", status: "failed", limit: 200, timeline: true, groups: store.RecordingGroupDrop},
	{name: "finished_rule", status: "finished", limit: 50, rule: 3, groups: store.AllRecordingGroups},
	{name: "failed_rule", status: "failed", limit: 20, rule: 3, groups: store.AllRecordingGroups},
}

// filter は path の絞り込みを作る。ハンドラと同じく降順で、ごみ箱を含めない。
// nextPage の path では、先頭ページの末尾の行を after に渡す。
func (p recordingIndexPath) filter(ruleIDs []int64, after *recordingIndexRow) store.RecordingFilter {
	f := store.RecordingFilter{Status: p.status, Limit: p.limit, SortDesc: true}
	if p.floor > 0 {
		from := recordingIndexNow.Add(-p.floor)
		f.From = &from
	}
	if p.timeline {
		from, to := recordingIndexNow.Add(-48*time.Hour), recordingIndexNow.Add(24*time.Hour)
		f.From, f.To = &from, &to
	}
	if p.rule > 0 {
		f.RuleID = &ruleIDs[p.rule-1]
	}
	if after != nil {
		before, beforeID := after.start, after.id
		f.Before, f.BeforeID = &before, &beforeID
	}
	return f
}

// matching は、rows のうち path の検索に当たる録画を、上限を当てずに返す順に並べる。
// 通常一覧の基底述語（ごみ箱を除く）と状態の一致に加え、失敗だけは置き換え済みを除く。
func (p recordingIndexPath) matching(rows []recordingIndexRow) []recordingIndexRow {
	f := p.filter(make([]int64, recordingIndexRules), nil)
	var matched []recordingIndexRow
	for _, row := range rows {
		if row.deleted || row.status != p.status || (p.status == "failed" && row.superseded) {
			continue
		}
		if p.rule > 0 && row.rule != p.rule {
			continue
		}
		if f.From != nil && row.start.Before(*f.From) {
			continue
		}
		if f.To != nil && !row.start.Before(*f.To) {
			continue
		}
		matched = append(matched, row)
	}
	slices.SortFunc(matched, func(a, b recordingIndexRow) int {
		return cmp.Or(b.start.Compare(a.start), cmp.Compare(b.id, a.id))
	})
	return matched
}

// page は、path の検索が返すべき行と、次のページの検索に渡すカーソルの行を返す。
// nextPage の path では先頭ページの次の上限件を返す。カーソルが無ければ（先頭ページが上限に満たなければ）nil。
func (p recordingIndexPath) page(rows []recordingIndexRow) ([]recordingIndexRow, *recordingIndexRow) {
	matched := p.matching(rows)
	if !p.nextPage {
		return matched[:min(len(matched), p.limit)], nil
	}
	if len(matched) < p.limit {
		return nil, nil
	}
	after := matched[p.limit-1]
	rest := matched[p.limit:]
	return rest[:min(len(rest), p.limit)], &after
}

// expected は、path の検索の絞り込みと返すべき ID を返す。
func (p recordingIndexPath) expected(f *recordingIndexFixture) (store.RecordingFilter, []int64, bool) {
	want, after := p.page(f.rows)
	if p.nextPage && after == nil {
		return store.RecordingFilter{}, nil, false
	}
	ids := make([]int64, len(want))
	for i, row := range want {
		ids[i] = row.id
	}
	return p.filter(f.ruleIDs, after), ids, true
}

// listIDs は、ストアの経路で filter の録画を読み、ID を返す順に並べる。
func listIDs(t *testing.T, ctx context.Context, q *RecordingQueries, filter store.RecordingFilter, groups store.RecordingGroups) []int64 {
	t.Helper()
	rows, err := q.List(ctx, filter, groups)
	if err != nil {
		t.Fatalf("listing recordings: %v", err)
	}
	ids := make([]int64, len(rows))
	for i, row := range rows {
		ids[i] = row.ID
	}
	return ids
}

// checkRecordingIndexPaths は、各 path の検索が期待どおりの ID を同じ順で返すことを確かめる。
func checkRecordingIndexPaths(t *testing.T, f *recordingIndexFixture) {
	t.Helper()
	ctx := context.Background()
	q := NewRecordingQueries(f.db, "")
	for _, path := range recordingIndexPaths {
		filter, want, ok := path.expected(f)
		if !ok {
			continue
		}
		if got := listIDs(t, ctx, q, filter, path.groups); !slices.Equal(got, want) {
			t.Errorf("%s: got IDs %v, want %v", path.name, got, want)
		}
	}
}

// checkRecordingIndexPaging は、状態ごと・ルールの有無ごとに、小さい上限で全ページを読み、
// つないだ結果が上限を当てない検索の結果と同じ順で一致することを確かめる。
// 同時刻の録画がページの境界をまたいでも、重複も欠落も無いことを見る。
func checkRecordingIndexPaging(t *testing.T, f *recordingIndexFixture) {
	t.Helper()
	ctx := context.Background()
	q := NewRecordingQueries(f.db, "")
	const pageSize = 7
	for _, status := range []string{"recording", "finished", "failed"} {
		for _, rule := range []int{0, 3} {
			path := recordingIndexPath{status: status, limit: pageSize, rule: rule}
			var want []int64
			for _, row := range path.matching(f.rows) {
				want = append(want, row.id)
			}
			var got []int64
			var after *recordingIndexRow
			byID := make(map[int64]recordingIndexRow, len(f.rows))
			for _, row := range f.rows {
				byID[row.id] = row
			}
			for page := 0; ; page++ {
				if page > len(want)/pageSize+1 {
					t.Fatalf("status %s rule %d: paging did not stop after %d pages", status, rule, page)
				}
				ids := listIDs(t, ctx, q, path.filter(f.ruleIDs, after), 0)
				got = append(got, ids...)
				if len(ids) < pageSize {
					break
				}
				last := byID[ids[len(ids)-1]]
				after = &last
			}
			if !slices.Equal(got, want) {
				t.Errorf("status %s rule %d: paged IDs %v, want %v", status, rule, got, want)
			}
		}
	}
}

// TestRecordingIndex_SmallSeed は、分布を小さい件数で作り、状態別の検索・ルールを指定した検索・
// 同時刻をまたぐページ送りが、既存の索引と候補の索引の両方で同じ ID を同じ順に返すことを確かめる。
// 測定用の大きい分布と同じ生成関数と検索を使うので、測定の前提が変わればここで落ちる。
func TestRecordingIndex_SmallSeed(t *testing.T) {
	t.Parallel()
	spec := recordingIndexSpec{history: 2_000, failRate: 0.05, inProgress: 3, seed: 2644}
	rows := generateRecordingIndexRows(spec)
	if again := generateRecordingIndexRows(spec); !slices.Equal(rows, again) {
		t.Fatal("the same spec generated different rows")
	}
	if len(rows) != spec.history+spec.inProgress+1 {
		t.Fatalf("generated %d rows, want %d", len(rows), spec.history+spec.inProgress+1)
	}
	sameTimeOnBoundary := false
	for _, status := range []string{"finished", "failed"} {
		matched := recordingIndexPath{status: status}.matching(rows)
		for i := 6; i+1 < len(matched); i += 7 {
			if matched[i].start.Equal(matched[i+1].start) {
				sameTimeOnBoundary = true
			}
		}
	}
	if !sameTimeOnBoundary {
		t.Fatal("no page boundary of 7 splits recordings that start at the same time; the paging check would not cover ties")
	}
	f := loadRecordingIndexRows(t, rows)
	for _, path := range recordingIndexPaths {
		_, want, ok := path.expected(f)
		if !ok || len(want) == 0 {
			t.Fatalf("%s: the small seed has no matching recordings, so the check would pass vacuously", path.name)
		}
	}
	t.Run("existing_indexes", func(t *testing.T) {
		checkRecordingIndexPaths(t, f)
		checkRecordingIndexPaging(t, f)
	})
	addRecordingIndexCandidate(t, f.db)
	t.Run("with_candidate", func(t *testing.T) {
		checkRecordingIndexPaths(t, f)
		checkRecordingIndexPaging(t, f)
	})
}

// recordingIndexPlan は、EXPLAIN ANALYZE の木から読んだ recordings（別名 r）の読み方である。
type recordingIndexPlan struct {
	// access は r を読んだ節（例: "Index scan on r using recordings_program_start_at_id_idx (reverse)"）。
	access string
	// rowsRead は r を読んだ節が返した行数（rows × loops）である。
	rowsRead float64
	// sorted は r の開始時刻で並べ直す節があったかである。
	sorted bool
	// totalMs は木の最上位の節の実時間（ms）である。
	totalMs float64
	tree    string
}

var (
	planAccessLine = regexp.MustCompile(`-> ((?:[A-Za-z ]+)(?:scan|lookup) on r\b(?: using \S+)?(?: \(reverse\))?)`)
	planActual     = regexp.MustCompile(`\(actual time=([0-9.e+-]+)\.\.([0-9.e+-]+) rows=([0-9.e+-]+) loops=([0-9]+)\)`)
)

// explainRecordingIndexPath は path の SQL を EXPLAIN ANALYZE し、r の読み方を返す。
func explainRecordingIndexPath(t *testing.T, ctx context.Context, f *recordingIndexFixture, filter store.RecordingFilter, groups store.RecordingGroups) recordingIndexPlan {
	t.Helper()
	q := &recordingSQL{}
	text, _, err := recordingsql.List(q, filter, groups)
	if err != nil {
		t.Fatalf("building the list SQL: %v", err)
	}
	var tree string
	if err := f.inline.QueryRowContext(ctx, "EXPLAIN ANALYZE "+text, q.args...).Scan(&tree); err != nil {
		t.Fatalf("explaining the list SQL: %v", err)
	}
	plan := recordingIndexPlan{tree: tree}
	for i, line := range strings.Split(tree, "\n") {
		actual := planActual.FindStringSubmatch(line)
		if i == 0 && actual != nil {
			plan.totalMs, _ = strconv.ParseFloat(actual[2], 64)
		}
		if strings.Contains(line, "Sort") && strings.Contains(line, "r.program_start_at") {
			plan.sorted = true
		}
		if m := planAccessLine.FindStringSubmatch(line); m != nil && actual != nil {
			rows, _ := strconv.ParseFloat(actual[3], 64)
			loops, _ := strconv.ParseFloat(actual[4], 64)
			if plan.access != "" {
				plan.access += " + "
			}
			plan.access += strings.TrimSpace(m[1])
			plan.rowsRead += rows * loops
		}
	}
	return plan
}

// timeRecordingIndexPath は、ストアの経路で path の検索を trials 回読み、実時間の中央値と最大を返す。
func timeRecordingIndexPath(t *testing.T, ctx context.Context, f *recordingIndexFixture, filter store.RecordingFilter, groups store.RecordingGroups, trials int) (time.Duration, time.Duration) {
	t.Helper()
	q := NewRecordingQueries(f.db, "")
	samples := make([]time.Duration, trials)
	for i := range samples {
		start := time.Now()
		if _, err := q.List(ctx, filter, groups); err != nil {
			t.Fatalf("listing recordings: %v", err)
		}
		samples[i] = time.Since(start)
	}
	slices.Sort(samples)
	return samples[len(samples)/2], samples[len(samples)-1]
}

// recordingIndexSizes は、録画の表の索引ごとの大きさ（バイト）を返す。ANALYZE の後の統計を読む。
func recordingIndexSizes(t *testing.T, ctx context.Context, db *sql.DB) string {
	t.Helper()
	rows, err := db.QueryContext(ctx, `
SELECT index_name, stat_value * @@innodb_page_size
FROM mysql.innodb_index_stats
WHERE database_name = DATABASE() AND table_name = 'recordings' AND stat_name = 'size'
ORDER BY index_name`)
	if err != nil {
		t.Fatalf("reading index sizes: %v", err)
	}
	defer func() { _ = rows.Close() }()
	var parts []string
	for rows.Next() {
		var name string
		var size int64
		if err := rows.Scan(&name, &size); err != nil {
			t.Fatalf("scanning index sizes: %v", err)
		}
		parts = append(parts, fmt.Sprintf("%s=%dKiB", name, size/1024))
	}
	if err := rows.Err(); err != nil {
		t.Fatalf("reading index sizes: %v", err)
	}
	return strings.Join(parts, " ")
}

// measureRecordingWrites は、録画中の録画を batch 件入れ、完了に変え、消す時間を trials 回測り、
// 各操作の中央値を返す。入れる録画の ID と開始時刻は分布より後にし、分布の行には触れない。
// INSERT はラベル規則のトリガーを外して測る（索引の保守の差を、件数に比例するトリガーの時間に埋もれさせない）。
func measureRecordingWrites(t *testing.T, ctx context.Context, f *recordingIndexFixture, batch, trials int) (insert, update, remove time.Duration) {
	t.Helper()
	base := int64(len(f.rows))
	var inserts, updates, removes []time.Duration
	for trial := range trials {
		rows := make([]recordingIndexRow, batch)
		for i := range rows {
			rows[i] = recordingIndexRow{
				id:        base + int64(trial*batch+i+1),
				start:     recordingIndexNow.Add(time.Duration(trial*batch+i+1) * time.Minute),
				status:    "recording",
				serviceID: 5170,
				rule:      1 + i%recordingIndexRules,
			}
		}
		lo, hi := rows[0].id, rows[len(rows)-1].id
		start := time.Now()
		withoutLabelRuleInsertTrigger(t, ctx, f.db, func() {
			start = time.Now()
			insertRecordingIndexRows(t, ctx, f.db, f.ruleIDs, rows)
			inserts = append(inserts, time.Since(start))
		})
		start = time.Now()
		execFixture(t, f.db, `UPDATE recordings SET status = 'finished' WHERE id BETWEEN ? AND ?`, lo, hi)
		updates = append(updates, time.Since(start))
		// notifications と label_rule_hits は分布の後片付けに要らないので、録画だけを消す。
		start = time.Now()
		execFixture(t, f.db, `DELETE FROM recordings WHERE id BETWEEN ? AND ?`, lo, hi)
		removes = append(removes, time.Since(start))
	}
	median := func(samples []time.Duration) time.Duration {
		slices.Sort(samples)
		return samples[len(samples)/2]
	}
	return median(inserts), median(updates), median(removes)
}

// measureTriggeredInsert は、ラベル規則のトリガーを付けたまま録画を 1 件ずつ入れて消す時間を trials 回測り、
// INSERT の中央値を返す。
func measureTriggeredInsert(t *testing.T, ctx context.Context, f *recordingIndexFixture, trials int) time.Duration {
	t.Helper()
	samples := make([]time.Duration, trials)
	for i := range samples {
		row := recordingIndexRow{
			id:        int64(len(f.rows) + 1_000_000 + i),
			start:     recordingIndexNow.Add(time.Duration(i+1) * time.Hour),
			status:    "recording",
			serviceID: 5171,
		}
		start := time.Now()
		insertRecordingIndexRows(t, ctx, f.db, f.ruleIDs, []recordingIndexRow{row})
		samples[i] = time.Since(start)
		execFixture(t, f.db, `DELETE FROM recordings WHERE id = ?`, row.id)
	}
	slices.Sort(samples)
	return samples[len(samples)/2]
}

// TestRecordingQuery_MySQLStatusIndexBenchmark は、履歴の件数と録画中・失敗の件数を変えた分布で、
// 状態別の検索の読み方・読んだ行数・実時間と、書き込みの時間・索引の大きさを、既存の索引と
// 候補の索引 (status, program_start_at DESC, id DESC) で比べて出力する。
// 判定はせず、各検索が期待どおりの ID を返すことだけを確かめる。
func TestRecordingQuery_MySQLStatusIndexBenchmark(t *testing.T) {
	if os.Getenv(recordingIndexBenchEnv) != "1" {
		t.Skipf("%s is not 1", recordingIndexBenchEnv)
	}
	ctx := context.Background()
	const trials = 9
	specs := []recordingIndexSpec{
		{history: 17_630, failRate: 0, inProgress: 0, seed: 2644},
		{history: 17_630, failRate: 0.0005, inProgress: 4, seed: 2644},
		{history: 73_000, failRate: 0, inProgress: 0, seed: 2644},
		{history: 73_000, failRate: 0.0005, inProgress: 4, seed: 2644},
	}
	for _, spec := range specs {
		name := fmt.Sprintf("history_%d_fail_%g_recording_%d", spec.history, spec.failRate, spec.inProgress)
		t.Run(name, func(t *testing.T) {
			rows := generateRecordingIndexRows(spec)
			start := time.Now()
			f := loadRecordingIndexRows(t, rows)
			loaded := time.Since(start)
			var version string
			var bufferPool int64
			if err := f.db.QueryRowContext(ctx, "SELECT VERSION(), @@innodb_buffer_pool_size").Scan(&version, &bufferPool); err != nil {
				t.Fatalf("reading the server version: %v", err)
			}
			counts := map[string]int{}
			for _, row := range rows {
				if !row.deleted && (row.status != "failed" || !row.superseded) {
					counts[row.status]++
				}
			}
			t.Logf("MySQL %s, buffer pool %d MiB, client %s/%s %d CPU, loaded %d rows in %v; visible recording=%d finished=%d failed=%d",
				version, bufferPool>>20, runtime.GOOS, runtime.GOARCH, runtime.NumCPU(), len(rows), loaded.Round(time.Millisecond),
				counts["recording"], counts["finished"], counts["failed"])
			for _, variant := range []string{"existing", "candidate"} {
				if variant == "candidate" {
					start := time.Now()
					addRecordingIndexCandidate(t, f.db)
					t.Logf("%s: added the candidate index in %v", variant, time.Since(start).Round(time.Millisecond))
				}
				t.Logf("%s: index sizes %s", variant, recordingIndexSizes(t, ctx, f.db))
				q := NewRecordingQueries(f.db, "")
				for _, path := range recordingIndexPaths {
					filter, want, ok := path.expected(f)
					if !ok {
						t.Logf("%s %s: skipped (no next page)", variant, path.name)
						continue
					}
					if got := listIDs(t, ctx, q, filter, path.groups); !slices.Equal(got, want) {
						t.Fatalf("%s %s: got %d IDs, want %d (%v)", variant, path.name, len(got), len(want), want)
					}
					plan := explainRecordingIndexPath(t, ctx, f, filter, path.groups)
					median, maximum := timeRecordingIndexPath(t, ctx, f, filter, path.groups, trials)
					t.Logf("%s %s: results=%d read=%g sort=%t explain=%.3fms median=%v max=%v access=%q",
						variant, path.name, len(want), plan.rowsRead, plan.sorted, plan.totalMs,
						median.Round(10*time.Microsecond), maximum.Round(10*time.Microsecond), plan.access)
					if spec.history == 73_000 && spec.inProgress > 0 {
						t.Logf("%s %s: plan\n%s", variant, path.name, plan.tree)
					}
				}
				insert, update, remove := measureRecordingWrites(t, ctx, f, 1_000, 5)
				t.Logf("%s: writes of 1000 recordings, median of 5: insert=%v (without the label rule trigger) update=%v delete=%v",
					variant, insert.Round(100*time.Microsecond), update.Round(100*time.Microsecond), remove.Round(100*time.Microsecond))
				t.Logf("%s: one insert with the label rule trigger, median of 5: %v",
					variant, measureTriggeredInsert(t, ctx, f, 5).Round(100*time.Microsecond))
			}
		})
	}
}
