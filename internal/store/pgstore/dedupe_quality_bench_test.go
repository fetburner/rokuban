package pgstore

import (
	"encoding/json"
	"fmt"
	"math/rand/v2"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fetburner/rokuban/internal/testutil"
)

// dedupeQualityBenchEnv が "1" のときだけ、品質を考慮した重複排除の判定材料を測る。
// 製品の重複排除は抑制元を dedupeSourceQualitySQL で絞っている。このファイルは、
// 絞る前（状態だけで抑制する）と、採らなかった「検査済み良好のみ」を製品の SQL から
// 組み立てて比べる。判定の契約は contracttest の「dedupe skips only on complete history」が
// 常に検査しており、ここは真値と比べた集計・再放送の模擬・費用の測定だけを持つ。
//
//	ROKUBAN_BENCH_DEDUPE_QUALITY=1 go test -count=1 -v -timeout 30m \
//	  ./internal/store/pgstore -run '^TestRulerDedupeQuality_'
//
// 決定表は数秒、再放送の模擬は約 30 秒、費用の測定は約 2 分かかる。
const dedupeQualityBenchEnv = "ROKUBAN_BENCH_DEDUPE_QUALITY"

// dedupeQualityPolicy は、履歴の録画を抑制元に数える条件の候補である。
type dedupeQualityPolicy struct {
	name string
	sql  func(t testing.TB) string
}

// dedupeInspectedPredicate は、現在の内容に一致する検査の完了を要求する（形式は問わない）。
// 採らなかった案で、比較のためだけに製品の SQL へ足す。
const dedupeInspectedPredicate = `
  AND EXISTS (
      SELECT 1
      FROM media_assets a
      JOIN current_inspected_originals c ON c.media_asset_id = a.id
      WHERE a.recording_id = rec.id)`

var dedupeQualityPolicies = []dedupeQualityPolicy{
	{name: "状態のみ（変更前）", sql: func(t testing.TB) string { return replaceDedupeSourceQuality(t, "") }},
	{name: "既知の欠損を除く（現行）", sql: func(testing.TB) string { return evaluateRulerDedupeSQL }},
	{name: "検査済み良好のみ", sql: func(t testing.TB) string {
		return replaceDedupeSourceQuality(t, dedupeSourceQualitySQL+dedupeInspectedPredicate)
	}},
}

// replaceDedupeSourceQuality は、製品の SQL の抑制元の述語を predicate に置き換える。
func replaceDedupeSourceQuality(t testing.TB, predicate string) string {
	t.Helper()
	if strings.Count(evaluateRulerDedupeSQL, dedupeSourceQualitySQL) != 1 {
		t.Fatalf("evaluateRulerDedupeSQL no longer has exactly one dedupeSourceQualitySQL")
	}
	return strings.Replace(evaluateRulerDedupeSQL, dedupeSourceQualitySQL, predicate, 1)
}

// dedupeHistoryState は、次の放送の判定時点での履歴の録画の状態である。
type dedupeHistoryState string

const (
	historyGood          dedupeHistoryState = "完了・コミット・検査済み・欠損0"
	historyDrops         dedupeHistoryState = "完了・コミット・検査で欠損あり"
	historyScrambled     dedupeHistoryState = "完了・コミット・検査で未復号あり"
	historyUninspected   dedupeHistoryState = "完了・コミット・未検査"
	historyStaleInspect  dedupeHistoryState = "完了・コミット・検査が古い"
	historyNonTS         dedupeHistoryState = "完了・コミット・TS 以外の検査済み"
	historyUncommitted   dedupeHistoryState = "完了・原本未コミット"
	historyBroken        dedupeHistoryState = "完了・record 破損あり"
	historyFailed        dedupeHistoryState = "失敗"
	historyCanceled      dedupeHistoryState = "取消"
	historyRecording     dedupeHistoryState = "録画中"
	historyTrashedGood   dedupeHistoryState = "ごみ箱（完了・良好）"
	historyPurgedGood    dedupeHistoryState = "物理削除（完了・良好）"
	historyTrashedBroken dedupeHistoryState = "ごみ箱（完了・record 破損）"
)

// dedupeTruth は、評価用の真値である。製品はこの値を知らない。
type dedupeTruth int

const (
	truthComplete dedupeTruth = iota // 完全な原本が集まっている
	truthDefect                      // 集まっていない、または欠損がある
	truthUnknown                     // DB の観測からは決められない
)

var dedupeDecisionRows = []struct {
	state dedupeHistoryState
	truth dedupeTruth
}{
	{historyGood, truthComplete},
	{historyDrops, truthDefect},
	{historyScrambled, truthDefect},
	{historyUninspected, truthUnknown},
	{historyStaleInspect, truthUnknown},
	{historyNonTS, truthUnknown},
	{historyUncommitted, truthUnknown},
	{historyBroken, truthDefect},
	{historyFailed, truthDefect},
	{historyCanceled, truthDefect},
	{historyRecording, truthUnknown},
	{historyTrashedGood, truthComplete},
	{historyPurgedGood, truthComplete},
	{historyTrashedBroken, truthDefect},
}

type dedupeQualitySeed struct {
	pool    *pgxpool.Pool
	site    string
	nextEID int32
	nextPID int64
}

func newDedupeQualitySeed(t testing.TB, pool *pgxpool.Pool) *dedupeQualitySeed {
	t.Helper()
	s := &dedupeQualitySeed{pool: pool, site: "dedupe-quality", nextEID: 1, nextPID: 800000000000000}
	testutil.MustExec(t, pool, "seeding service", `
INSERT INTO epg_services (site, network_id, service_id, type, logo_id, remote_control_key_id, name, channel_type, channel, has_logo_data)
VALUES ($1, 32736, 1024, 1, 0, 1, 'dedupe quality', 'GR', '27', false)`, s.site)
	return s
}

func (s *dedupeQualitySeed) rule(t testing.TB, name string) int64 {
	t.Helper()
	var id int64
	if err := s.pool.QueryRow(t.Context(), `
INSERT INTO rules (name, dedupe_enabled, dedupe_threshold) VALUES ($1, true, 0.6) RETURNING id`, name).Scan(&id); err != nil {
		t.Fatalf("seeding rule: %v", err)
	}
	return id
}

// program は判定対象の放送を EPG 射影に置き、番組 ID を返す。
func (s *dedupeQualitySeed) program(t testing.TB, title string, start time.Time) int64 {
	t.Helper()
	s.nextPID++
	s.nextEID++
	testutil.MustExec(t, s.pool, "seeding program", `
INSERT INTO epg_programs (site, program_id, network_id, service_id, event_id, start_at, duration_ms, end_at, name)
VALUES ($1, $2, 32736, 1024, $3, $4, 1800000, $4::timestamptz + interval '30 minutes', $5)`,
		s.site, s.nextPID, s.nextEID, start, title)
	return s.nextPID
}

// recording は履歴の録画を、指定した状態で作る。
func (s *dedupeQualitySeed) recording(t testing.TB, ruleID int64, title string, start time.Time, state dedupeHistoryState) {
	t.Helper()
	ctx := t.Context()
	s.nextEID++
	status := "finished"
	switch state {
	case historyFailed:
		status = "failed"
	case historyCanceled:
		status = "canceled"
	case historyRecording:
		status = "recording"
	}
	events := `[]`
	if state == historyBroken || state == historyTrashedBroken {
		events = `[{"at": "2026-12-01T21:05:00+09:00", "event": "recording.record-broken", "reason": {"type": "resync"}}]`
	}
	var deletedAt, purgedAt *time.Time
	if state == historyTrashedGood || state == historyPurgedGood || state == historyTrashedBroken {
		deletedAt = &start
	}
	if state == historyPurgedGood {
		purgedAt = &start
	}
	var id int64
	if err := s.pool.QueryRow(ctx, `
INSERT INTO recordings (rule_id, source, site, network_id, service_id, event_id, service_name, channel_type, channel,
                        title, program_start_at, program_duration_ms, status, quality_events, deleted_at, purged_at)
VALUES ($1, 'rule', $2, 32736, 1024, $3, 'dedupe quality', 'GR', '27', $4, $5, 1800000, $6, $7::jsonb, $8, $9)
RETURNING id`, ruleID, s.site, s.nextEID, title, start, status, events, deletedAt, purgedAt).Scan(&id); err != nil {
		t.Fatalf("seeding recording: %v", err)
	}
	switch state {
	case historyUncommitted, historyFailed, historyCanceled, historyRecording:
		return
	}
	const size = 188 * 1000
	var assetID int64
	if err := s.pool.QueryRow(ctx, `
INSERT INTO media_assets (recording_id, kind, size_bytes, content_revision) VALUES ($1, 'original', $2, 1) RETURNING id`,
		id, size).Scan(&assetID); err != nil {
		t.Fatalf("seeding original: %v", err)
	}
	switch state {
	case historyUninspected:
		return
	case historyStaleInspect:
		testutil.MustExec(t, s.pool, "seeding stale inspection", `
INSERT INTO media_asset_inspections (media_asset_id, scanned_size_bytes, content_revision, inspector, inspector_version) VALUES ($1, $2, 0, 'ts', 2)`, assetID, size)
		testutil.MustExec(t, s.pool, "seeding stale drops", `
INSERT INTO drop_stats (media_asset_id, pid, packets, drops, errors, scrambled) VALUES ($1, 256, 1000, 0, 0, 0)`, assetID)
		return
	case historyNonTS:
		testutil.MustExec(t, s.pool, "seeding non-TS inspection", `
INSERT INTO media_asset_inspections (media_asset_id, scanned_size_bytes, content_revision, inspector, inspector_version) VALUES ($1, $2, 1, 'mmt', 2)`, assetID, size)
		return
	}
	testutil.MustExec(t, s.pool, "seeding inspection", `
INSERT INTO media_asset_inspections (media_asset_id, scanned_size_bytes, content_revision, inspector, inspector_version) VALUES ($1, $2, 1, 'ts', 2)`, assetID, size)
	drops, scrambled := 0, 0
	switch state {
	case historyDrops:
		drops = 3
	case historyScrambled:
		scrambled = 40
	}
	testutil.MustExec(t, s.pool, "seeding drop stats", `
INSERT INTO drop_stats (media_asset_id, pid, packets, drops, errors, scrambled, pid_type)
VALUES ($1, 256, 1000, $2, 0, $3, 'video'), ($1, 272, 400, 0, 0, 0, 'audio'), ($1, 0, 50, 0, 0, 0, 'pat')`, assetID, drops, scrambled)
}

func (s *dedupeQualitySeed) suppressed(t testing.TB, query string, programID, ruleID int64, now time.Time) bool {
	t.Helper()
	payload, err := json.Marshal([]rulerDedupeInput{{ProgramID: programID, RuleID: ruleID}})
	if err != nil {
		t.Fatal(err)
	}
	rows, err := s.pool.Query(t.Context(), query, s.site, payload, now)
	if err != nil {
		t.Fatalf("evaluating dedupe: %v", err)
	}
	defer rows.Close()
	found := rows.Next()
	rows.Close()
	if err := rows.Err(); err != nil {
		t.Fatalf("reading dedupe: %v", err)
	}
	return found
}

// TestRulerDedupeQuality_DecisionTable は、履歴の状態ごとに各候補が次の放送を
// 抑制するかを、実 DB の SQL で表にする。
func TestRulerDedupeQuality_DecisionTable(t *testing.T) {
	t.Parallel()
	if os.Getenv(dedupeQualityBenchEnv) != "1" {
		t.Skipf("set %s=1 to run", dedupeQualityBenchEnv)
	}
	pool := testutil.SetupDB(t)
	s := newDedupeQualitySeed(t, pool)
	now := time.Date(2026, 12, 20, 12, 0, 0, 0, time.UTC)
	var b strings.Builder
	fmt.Fprintf(&b, "| 履歴の状態 | 真値 |")
	for _, p := range dedupeQualityPolicies {
		fmt.Fprintf(&b, " %s |", p.name)
	}
	b.WriteString("\n")
	type tally struct{ falseSkip, extra, unknownSkip int }
	tallies := make([]tally, len(dedupeQualityPolicies))
	for i, row := range dedupeDecisionRows {
		ruleID := s.rule(t, fmt.Sprintf("decision %d", i))
		title := fmt.Sprintf("判定表の番組 %02d 「同じ回」", i)
		s.recording(t, ruleID, title, now.Add(-72*time.Hour), row.state)
		programID := s.program(t, title, now.Add(24*time.Hour))
		truth := map[dedupeTruth]string{truthComplete: "完全", truthDefect: "不完全", truthUnknown: "不明"}[row.truth]
		fmt.Fprintf(&b, "| %s | %s |", row.state, truth)
		for j, p := range dedupeQualityPolicies {
			skip := s.suppressed(t, p.sql(t), programID, ruleID, now)
			mark := "録る"
			if skip {
				mark = "skip"
			}
			fmt.Fprintf(&b, " %s |", mark)
			switch {
			case skip && row.truth == truthDefect:
				tallies[j].falseSkip++
			case !skip && row.truth == truthComplete:
				tallies[j].extra++
			case skip && row.truth == truthUnknown:
				tallies[j].unknownSkip++
			}
		}
		b.WriteString("\n")
	}
	t.Logf("decision table\n%s", b.String())
	for j, p := range dedupeQualityPolicies {
		t.Logf("%s: 不完全で skip=%d 完全で録る=%d 不明で skip=%d", p.name, tallies[j].falseSkip, tallies[j].extra, tallies[j].unknownSkip)
	}
}

// dedupeOutcomeMix は、録った放送が次の判定時点でどの状態にあるかの分布である。
// 値は合成の仮定であり、実運用の分布ではない。
type dedupeOutcomeMix struct {
	name  string
	parts []struct {
		state  dedupeHistoryState
		weight float64
	}
	// 未検査の録画が実際には完全である確率。
	uninspectedComplete float64
}

func mix(name string, uninspectedComplete float64, parts ...any) dedupeOutcomeMix {
	m := dedupeOutcomeMix{name: name, uninspectedComplete: uninspectedComplete}
	for i := 0; i < len(parts); i += 2 {
		m.parts = append(m.parts, struct {
			state  dedupeHistoryState
			weight float64
		}{parts[i].(dedupeHistoryState), parts[i+1].(float64)})
	}
	return m
}

func (m dedupeOutcomeMix) draw(r *rand.Rand) (dedupeHistoryState, bool) {
	x := r.Float64()
	for _, p := range m.parts {
		if x < p.weight {
			complete := p.state == historyGood
			if p.state == historyUninspected || p.state == historyUncommitted {
				complete = r.Float64() < m.uninspectedComplete
			}
			return p.state, complete
		}
		x -= p.weight
	}
	return historyGood, true
}

// TestRulerDedupeQuality_RebroadcastSimulation は、各シリーズの初回と再放送を時刻順に判定し、
// 録った回の結果を合成の分布から引いて履歴に足す。各候補で完全な原本を得たシリーズ数、
// 録画本数、完全な原本を得た後の余分な録画を数える。
func TestRulerDedupeQuality_RebroadcastSimulation(t *testing.T) {
	t.Parallel()
	if os.Getenv(dedupeQualityBenchEnv) != "1" {
		t.Skipf("set %s=1 to run", dedupeQualityBenchEnv)
	}
	mixes := []dedupeOutcomeMix{
		mix("通常", 0.9,
			historyGood, 0.88, historyDrops, 0.04, historyBroken, 0.01, historyFailed, 0.03,
			historyUncommitted, 0.01, historyUninspected, 0.03),
		mix("受信が弱い局", 0.5,
			historyGood, 0.50, historyDrops, 0.35, historyBroken, 0.03, historyFailed, 0.07,
			historyUncommitted, 0.02, historyUninspected, 0.03),
	}
	const seriesCount = 300
	const airings = 4 // 初回 + 再放送 3 回
	for _, m := range mixes {
		for _, p := range dedupeQualityPolicies {
			pool := testutil.SetupDB(t)
			s := newDedupeQualitySeed(t, pool)
			query := p.sql(t)
			r := rand.New(rand.NewPCG(2669, 1))
			now := time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)
			complete, recorded, extra, lastChanceLoss := 0, 0, 0, 0
			for i := range seriesCount {
				ruleID := s.rule(t, fmt.Sprintf("series %d", i))
				title := fmt.Sprintf("シリーズ %03d 第1話「再放送で同じ回」", i)
				gotComplete := false
				for a := range airings {
					start := now.Add(time.Duration(a*7*24) * time.Hour)
					programID := s.program(t, title, start)
					// 出力の分布を方針間で揃えるため、判定の前に引く。
					state, isComplete := m.draw(r)
					if s.suppressed(t, query, programID, ruleID, start.Add(-time.Hour)) {
						continue
					}
					recorded++
					if gotComplete {
						extra++
					}
					// 判定時点の状態として履歴に置く。録画中・未コミットは次の判定まで続くと仮定する。
					s.recording(t, ruleID, title, start, state)
					if isComplete {
						gotComplete = true
					}
				}
				if gotComplete {
					complete++
				} else {
					lastChanceLoss++
				}
			}
			t.Logf("mix=%s policy=%s series=%d 完全な原本を得た=%d 得られなかった=%d 録画本数=%d 完全な原本の後の録画=%d",
				m.name, p.name, seriesCount, complete, lastChanceLoss, recorded, extra)
		}
	}
}

// dedupeJoinedInspectionPredicate は、検査の行へ JOIN して大きさの一致を結合条件に書いた、前の版の述語である。
// 比較のためだけに残す。PostgreSQL は異なる表の列どうしの等号を独立と見なして行数を少なく見積もり、
// 原本の大きさが録画ごとに違うと二乗の計画になる（docs/storage/retention.md「検査の完了の判定の書き方」）。
const dedupeJoinedInspectionPredicate = `
  AND NOT rec.quality_events @> '[{"event": "recording.record-broken"}]'::jsonb
  AND EXISTS (
      SELECT 1 FROM media_assets a
      WHERE a.recording_id = rec.id AND a.kind = 'original')
  AND NOT EXISTS (
      SELECT 1
      FROM media_assets a
      JOIN media_asset_inspections i
        ON  i.media_asset_id = a.id
        AND i.content_revision = a.content_revision
        AND i.scanned_size_bytes = a.size_bytes
        AND i.inspector = 'ts'
      JOIN drop_stats d ON d.media_asset_id = a.id
      WHERE a.recording_id = rec.id AND a.kind = 'original'
        AND (d.drops > 0 OR d.errors > 0 OR d.scrambled > 0))`

// dedupeCostShape は費用の測定に使うデータの形である。
type dedupeCostShape struct {
	name string
	// sizeSQL は原本の大きさの式（id は media_assets.id ではなく録画の id）。
	sizeSQL string
	// defectEvery は、欠損のある録画の間隔（n 件に 1 件）。
	defectEvery int
}

// dedupeCostShapes は、原本の大きさが一定のデータと、録画ごとに違うデータを並べる。
// 大きさが一定だと、大きさの一致を結合条件に書いた述語の見積もりの誤りが表に出ない。
var dedupeCostShapes = []dedupeCostShape{
	{name: "大きさ一定・欠損 5%", sizeSQL: "188000", defectEvery: 20},
	{name: "大きさばらばら・欠損 5%", sizeSQL: "150000000 + (id * 7919) % 90000000", defectEvery: 20},
	{name: "大きさばらばら・欠損 33%", sizeSQL: "150000000 + (id * 7919) % 90000000", defectEvery: 3},
}

// TestRulerDedupeQuality_Cost は、73,000 録画・50 ルールで各候補の SQL を実行し、
// 実行時間と共有バッファの読みを比べる。データの形は dedupeCostShapes の 3 つ。
func TestRulerDedupeQuality_Cost(t *testing.T) {
	t.Parallel()
	if os.Getenv(dedupeQualityBenchEnv) != "1" {
		t.Skipf("set %s=1 to run", dedupeQualityBenchEnv)
	}
	policies := append(slices.Clone(dedupeQualityPolicies), dedupeQualityPolicy{
		name: "既知の欠損を除く（検査を JOIN した前の版）",
		sql:  func(t testing.TB) string { return replaceDedupeSourceQuality(t, dedupeJoinedInspectionPredicate) },
	})
	for _, shape := range dedupeCostShapes {
		t.Run(shape.name, func(t *testing.T) { measureDedupeCost(t, shape, policies) })
	}
}

func measureDedupeCost(t *testing.T, shape dedupeCostShape, policies []dedupeQualityPolicy) {
	pool := testutil.SetupDB(t)
	ctx := t.Context()
	s := newDedupeQualitySeed(t, pool)
	const rules = 50
	const recordings = 73000
	const candidates = 300
	ruleIDs := make([]int64, rules)
	for i := range rules {
		ruleIDs[i] = s.rule(t, fmt.Sprintf("cost %d", i))
	}
	// 録画は 50 ルールに均等に割り当てる。原本・検査・PID 12 本の drop_stats を持つ。
	testutil.MustExec(t, pool, "seeding recordings", `
INSERT INTO recordings (rule_id, source, site, network_id, service_id, event_id, service_name, channel_type, channel,
                        title, program_start_at, program_duration_ms, status)
SELECT r.ids[1 + (g % $2)], 'rule', $1, 32736, 1024, 100000 + g, 'dedupe quality', 'GR', '27',
       'コスト測定シリーズ' || (g % $2) || ' 第' || (g / $2) || '話「サブタイトル' || g || '」',
       timestamptz '2022-01-01' + g * interval '30 minutes', 1800000,
       CASE WHEN g % 25 = 0 THEN 'failed' ELSE 'finished' END
FROM generate_series(1, $3::int) AS g, (SELECT $4::bigint[] AS ids) r`, s.site, rules, recordings, ruleIDs)
	testutil.MustExec(t, pool, "seeding originals", `
INSERT INTO media_assets (recording_id, kind, size_bytes, content_revision)
SELECT id, 'original', `+shape.sizeSQL+`, 1 FROM recordings WHERE site = $1 AND status = 'finished'`, s.site)
	testutil.MustExec(t, pool, "seeding inspections", `
INSERT INTO media_asset_inspections (media_asset_id, scanned_size_bytes, content_revision, inspector, inspector_version)
SELECT id, size_bytes, content_revision, 'ts', 2 FROM media_assets WHERE kind = 'original'`)
	testutil.MustExec(t, pool, "seeding drop stats", `
INSERT INTO drop_stats (media_asset_id, pid, packets, drops, errors, scrambled)
SELECT a.id, pid, 100000, CASE WHEN a.id % $1 = 0 AND pid = 256 THEN 3 ELSE 0 END, 0, 0
FROM media_assets a, generate_series(256, 267) AS pid WHERE a.kind = 'original'`, shape.defectEvery)
	testutil.MustExec(t, pool, "analyze", `ANALYZE`)
	// 候補は各ルールの最新回と同じタイトルの再放送。
	input := make([]rulerDedupeInput, 0, candidates)
	now := time.Date(2026, 12, 20, 12, 0, 0, 0, time.UTC)
	for i := range candidates {
		rule := i % rules
		g := recordings - rules + rule + 1
		title := fmt.Sprintf("コスト測定シリーズ%d 第%d話「サブタイトル%d」", g%rules, g/rules, g)
		programID := s.program(t, title, now.Add(time.Duration(24+i)*time.Hour))
		input = append(input, rulerDedupeInput{ProgramID: programID, RuleID: ruleIDs[g%rules]})
	}
	payload, err := json.Marshal(input)
	if err != nil {
		t.Fatal(err)
	}
	conn, err := pool.Acquire(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Release()
	for _, workers := range []int{0, 2} {
		if _, err := conn.Exec(ctx, fmt.Sprintf("SET max_parallel_workers_per_gather = %d", workers)); err != nil {
			t.Fatal(err)
		}
		for _, p := range policies {
			query := p.sql(t)
			var matches int
			if err := conn.QueryRow(ctx, `SELECT count(*) FROM (`+query+`) q`, s.site, payload, now).Scan(&matches); err != nil {
				t.Fatalf("counting %s: %v", p.name, err)
			}
			var times []float64
			var hits int64
			for range 5 {
				var plan []map[string]any
				if err := conn.QueryRow(ctx, `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) `+query, s.site, payload, now).Scan(&plan); err != nil {
					t.Fatalf("explaining %s: %v", p.name, err)
				}
				times = append(times, plan[0]["Execution Time"].(float64))
				hits = int64(plan[0]["Plan"].(map[string]any)["Shared Hit Blocks"].(float64))
			}
			slices.Sort(times)
			t.Logf("shape=%s parallel_workers=%d policy=%s matches=%d median=%.1fms min=%.1fms max=%.1fms shared_hit=%d",
				shape.name, workers, p.name, matches, times[len(times)/2], times[0], times[len(times)-1], hits)
		}
	}
}
