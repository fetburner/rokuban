package mysqlstore

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"os"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/go-sql-driver/mysql"

	"github.com/fetburner/rokuban/internal/mysqltest"
	"github.com/fetburner/rokuban/internal/store"
)

// reservationSeriesBenchEnv を "1" にすると、TestReservationSeries_MySQLBenchmark が予約の詳細の読み取りを、
// ビュー epg_program_series を通す以前の形と、番組を主キーで引いてから式を当てる今の形で測る。
const reservationSeriesBenchEnv = "ROKUBAN_BENCH_MYSQL_RESERVATION_SERIES"

// 分布は Postgres の測定（internal/api の reservation_series_bench_test.go）と同じ形にする。
const (
	// reservationSeriesBenchReservations は予約の件数である。
	reservationSeriesBenchReservations = 2000
	// reservationSeriesBenchUnrelated は予約と関係の無い EPG の番組の件数である。
	reservationSeriesBenchUnrelated = 134000
	// reservationSeriesBenchRules は規則ありの場合のラベル規則の本数である。
	reservationSeriesBenchRules = 50
	// reservationSeriesBenchCapMs は、以前の形の 1 回に許す時間（ミリ秒）である。
	reservationSeriesBenchCapMs = 60000
)

// reservationSeriesViewQuery は、series をビュー epg_program_series から読む以前の形である。
// 比べるためだけに使い、時間の上限を付ける。
var reservationSeriesViewQuery = strings.Replace(reservationDetailsColumns, "SELECT",
	fmt.Sprintf("SELECT /*+ MAX_EXECUTION_TIME(%d) */", reservationSeriesBenchCapMs), 1) + `
        (SELECT eps.value FROM epg_program_series eps WHERE eps.site = r.site AND eps.program_id = r.program_id)
` + reservationJoins

// loadReservationSeriesBench は予約 2,000 件と EPG 135,980 件を入れる。予約の番組は 100 件に 1 件が EPG に無い。
// 予約の番組名は「シリーズNNN 第i回」で、NNN は 141 通りに回る。
func loadReservationSeriesBench(t *testing.T, ctx context.Context, db *sql.DB) {
	t.Helper()
	for _, serviceID := range []int{fixtureServiceID, fixtureServiceID + 1} {
		execFixture(t, db, `
 INSERT INTO epg_services (site, network_id, service_id, type, logo_id, remote_control_key_id, name, channel_type, channel)
 VALUES ('default', ?, ?, 1, 0, 1, 'series bench', 'GR', '27')
 `, fixtureNetworkID, serviceID)
	}
	start := time.Date(2026, 6, 1, 0, 0, 0, 0, time.UTC)
	type program struct {
		id        int64
		serviceID int
		at        time.Time
		name      string
	}
	var programs []program
	for i := 1; i <= reservationSeriesBenchReservations; i++ {
		if i%100 == 0 {
			continue
		}
		programs = append(programs, program{int64(i), fixtureServiceID, start.Add(time.Duration(i) * 30 * time.Minute),
			fmt.Sprintf("シリーズ%03d 第%d回", (i-1)%141, i)})
	}
	for i := 1; i <= reservationSeriesBenchUnrelated; i++ {
		programs = append(programs, program{int64(1000000 + i), fixtureServiceID + 1, start.Add(time.Duration(i) * 10 * time.Minute),
			fmt.Sprintf("無関係の番組 %d", i)})
	}
	for batch := range slices.Chunk(programs, 1000) {
		var text strings.Builder
		text.WriteString(`INSERT INTO epg_programs (site, program_id, network_id, service_id, event_id, start_at, duration_ms, end_at, name, series_key) VALUES `)
		args := make([]any, 0, len(batch)*8)
		for i, p := range batch {
			if i > 0 {
				text.WriteString(", ")
			}
			text.WriteString("('default', ?, ?, ?, ?, ?, 1800000, ?, ?, ?)")
			args = append(args, p.id, fixtureNetworkID, p.serviceID, int32(p.id%60000), p.at, p.at.Add(30*time.Minute), p.name, seriesKeyValue(p.name))
		}
		if _, err := db.ExecContext(ctx, text.String(), args...); err != nil {
			t.Fatalf("inserting benchmark EPG programs: %v", err)
		}
	}
	ids := make([]int, reservationSeriesBenchReservations)
	for i := range ids {
		ids[i] = i + 1
	}
	for batch := range slices.Chunk(ids, 500) {
		var snapshots, reservations strings.Builder
		snapshots.WriteString(`INSERT INTO program_snapshots (site, program_id, network_id, service_id, event_id, start_at, duration_ms, title, channel_type, channel, service_name) VALUES `)
		reservations.WriteString(`INSERT INTO reservations (site, program_id) VALUES `)
		var snapshotArgs, reservationArgs []any
		for j, i := range batch {
			if j > 0 {
				snapshots.WriteString(", ")
				reservations.WriteString(", ")
			}
			snapshots.WriteString("('default', ?, ?, ?, ?, ?, 1800000, ?, 'GR', '27', 'series bench')")
			reservations.WriteString("('default', ?)")
			at := start.Add(time.Duration(i) * 30 * time.Minute)
			snapshotArgs = append(snapshotArgs, int64(i), fixtureNetworkID, fixtureServiceID, int32(i%60000), at,
				fmt.Sprintf("シリーズ%03d 第%d回", (i-1)%141, i))
			reservationArgs = append(reservationArgs, int64(i))
		}
		if _, err := db.ExecContext(ctx, snapshots.String(), snapshotArgs...); err != nil {
			t.Fatalf("inserting benchmark snapshots: %v", err)
		}
		if _, err := db.ExecContext(ctx, reservations.String(), reservationArgs...); err != nil {
			t.Fatalf("inserting benchmark reservations: %v", err)
		}
	}
	for _, table := range []string{"epg_programs", "program_snapshots", "reservations"} {
		rows, err := db.QueryContext(ctx, "ANALYZE TABLE "+table)
		if err != nil {
			t.Fatalf("analyzing %s: %v", table, err)
		}
		_ = rows.Close()
	}
}

// addReservationSeriesBenchRules は Postgres の測定と同じ 50 本の規則を足す。i 本目は「シリーズNNN」（NNN = i-1）に当たる。
func addReservationSeriesBenchRules(t *testing.T, ctx context.Context, db *sql.DB) {
	t.Helper()
	labelRules := NewLabelRules(db)
	for i := 1; i <= reservationSeriesBenchRules; i++ {
		if _, err := labelRules.Create(ctx, "series", fmt.Sprintf("棚%d", i), fmt.Sprintf("シリーズ%03d", i-1), int32(i%3)); err != nil {
			t.Fatalf("creating benchmark label rule %d: %v", i, err)
		}
	}
}

// seriesRead は測る読み取り 1 つである。読んだ予約の (番組 ID → series) を返す。
type seriesRead func(ctx context.Context) (map[int64]string, error)

func seriesOf(details []store.ReservationDetails) map[int64]string {
	out := make(map[int64]string, len(details))
	for _, d := range details {
		out[d.Reservation.ProgramID] = formatSeries(d.Series)
	}
	return out
}

// queryViewSeries は以前の形の文を where を付けて実行する。
func queryViewSeries(ctx context.Context, db *sql.DB, where string, args ...any) (map[int64]string, error) {
	return querySeries(ctx, db, reservationSeriesViewQuery+where, args...)
}

// querySeries は予約の詳細を返す文を実行し、読んだ予約の (番組 ID → series) を返す。
func querySeries(ctx context.Context, db *sql.DB, query string, args ...any) (map[int64]string, error) {
	rows, err := db.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	var details []store.ReservationDetails
	for rows.Next() {
		detail, err := scanReservationDetails(rows)
		if err != nil {
			return nil, err
		}
		details = append(details, detail)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return seriesOf(details), nil
}

// measureSeriesRead は read を trials 回実行し、最小と中央値と最後の結果を返す。上限で打ち切られたら timedOut を返す。
func measureSeriesRead(t *testing.T, ctx context.Context, read seriesRead, trials int) (low, median time.Duration, last map[int64]string, timedOut bool) {
	t.Helper()
	samples := make([]time.Duration, 0, trials)
	for range trials {
		start := time.Now()
		got, err := read(ctx)
		elapsed := time.Since(start)
		var mysqlErr *mysql.MySQLError
		if errors.As(err, &mysqlErr) && mysqlErr.Number == 3024 {
			return elapsed, elapsed, nil, true
		}
		if err != nil {
			t.Fatalf("reading reservations: %v", err)
		}
		samples = append(samples, elapsed)
		last = got
	}
	slices.Sort(samples)
	return samples[0], samples[len(samples)/2], last, false
}

func formatMs(d time.Duration) string {
	return fmt.Sprintf("%.2f ms", float64(d.Microseconds())/1000)
}

// TestReservationSeries_MySQLBenchmark は予約の詳細の読み取りを測る。分類なし（ListReservationsWithoutSeries）を
// 対照に、一覧（ListReservations）と 1 件（GetReservation）を、以前の形と今の形で比べる。規則 0 本と 50 本で測る。
// 以前の形が上限の 60 秒までに終わったときは、今の形と同じ series を返すことも確かめる。
func TestReservationSeries_MySQLBenchmark(t *testing.T) {
	if os.Getenv(reservationSeriesBenchEnv) != "1" {
		t.Skipf("%s=1 のときだけ測る", reservationSeriesBenchEnv)
	}
	ctx := context.Background()
	db := mysqltest.SetupDB(t)
	loadStart := time.Now()
	loadReservationSeriesBench(t, ctx, db)
	t.Logf("投入: 予約 %d 件、EPG %d 件（%s）", reservationSeriesBenchReservations,
		reservationSeriesBenchReservations-reservationSeriesBenchReservations/100+reservationSeriesBenchUnrelated, time.Since(loadStart).Round(time.Millisecond))
	reservations := NewReservations(db)
	const getProgram = int64(1234)

	for _, rules := range []int{0, reservationSeriesBenchRules} {
		if rules > 0 {
			addReservationSeriesBenchRules(t, ctx, db)
		}
		cases := []struct {
			name   string
			read   seriesRead
			trials int
		}{
			{"一覧・分類なし", func(ctx context.Context) (map[int64]string, error) {
				d, err := reservations.ListReservationsWithoutSeries(ctx)
				return seriesOf(d), err
			}, 5},
			{"一覧・今の形", func(ctx context.Context) (map[int64]string, error) {
				d, err := reservations.ListReservations(ctx)
				return seriesOf(d), err
			}, 5},
			{"一覧・以前の形", func(ctx context.Context) (map[int64]string, error) {
				return queryViewSeries(ctx, db, ` ORDER BY r.site, s.start_at`)
			}, 1},
			{"1 件・今の形", func(ctx context.Context) (map[int64]string, error) {
				d, err := reservations.GetReservation(ctx, store.DefaultSite, getProgram)
				return seriesOf([]store.ReservationDetails{d}), err
			}, 9},
			{"1 件・以前の形", func(ctx context.Context) (map[int64]string, error) {
				return queryViewSeries(ctx, db, ` WHERE r.site = ? AND r.program_id = ?`, store.DefaultSite, getProgram)
			}, 1},
		}
		results := map[string]map[int64]string{}
		for _, c := range cases {
			low, median, got, timedOut := measureSeriesRead(t, ctx, c.read, c.trials)
			if timedOut {
				t.Logf("規則 %d 本 %s: %d 秒で打ち切り", rules, c.name, reservationSeriesBenchCapMs/1000)
				continue
			}
			t.Logf("規則 %d 本 %s: 最小 %s、中央値 %s（%d 回、%d 件）", rules, c.name, formatMs(low), formatMs(median), c.trials, len(got))
			results[c.name] = got
		}
		for _, pair := range [][2]string{{"一覧・以前の形", "一覧・今の形"}, {"1 件・以前の形", "1 件・今の形"}} {
			before, ok := results[pair[0]]
			if !ok {
				continue
			}
			after := results[pair[1]]
			if len(before) != len(after) {
				t.Fatalf("規則 %d 本: %s は %d 件、%s は %d 件", rules, pair[0], len(before), pair[1], len(after))
			}
			for id, want := range before {
				if after[id] != want {
					t.Fatalf("規則 %d 本 番組 %d: %s の series %s、%s の series %s", rules, id, pair[0], want, pair[1], after[id])
				}
			}
		}
		if rules > 0 {
			hit := 0
			for _, series := range results["一覧・今の形"] {
				if strings.HasPrefix(series, `"棚`) {
					hit++
				}
			}
			t.Logf("規則 %d 本: 規則に当たった予約 %d 件", rules, hit)
		}
	}
}

// keywordKeyStorageSQL は migration 00026 の Up（STORED にする）と Down（VIRTUAL に戻す）の ALTER を返す。
func keywordKeyStorageSQL(t *testing.T) (stored, virtual string) {
	t.Helper()
	text, err := os.ReadFile("../../mysqldb/migrations/00026_label_rule_keyword_key_stored.sql")
	if err != nil {
		t.Fatalf("reading migration 00026: %v", err)
	}
	up, down, ok := strings.Cut(string(text), "-- +goose Down")
	if !ok {
		t.Fatal("migration 00026 has no Down section")
	}
	statement := func(section, suffix string) string {
		var body []string
		for line := range strings.Lines(section) {
			if strings.HasPrefix(strings.TrimSpace(line), "--") {
				continue
			}
			body = append(body, line)
		}
		text := strings.TrimSpace(strings.Join(body, ""))
		if !strings.HasPrefix(text, "ALTER TABLE") {
			t.Fatalf("migration 00026 section does not start with ALTER TABLE: %.40q", text)
		}
		text = strings.TrimSuffix(text, ";")
		if !strings.HasSuffix(text, suffix) {
			t.Fatalf("migration 00026 statement does not end with %q", suffix)
		}
		return text
	}
	return statement(up, "STORED AFTER value_key"), statement(down, "VIRTUAL AFTER value_key")
}

// TestLabelRuleKeywordStorage_MySQLBenchmark は、label_rules.keyword_key を STORED（migration 00026 の後）と
// VIRTUAL（その前）で、規則 50 本のときの予約の一覧・1 件の読み取りを交互に測る。両方の series が同じことも確かめる。
func TestLabelRuleKeywordStorage_MySQLBenchmark(t *testing.T) {
	if os.Getenv(reservationSeriesBenchEnv) != "1" {
		t.Skipf("%s=1 のときだけ測る", reservationSeriesBenchEnv)
	}
	ctx := context.Background()
	db := mysqltest.SetupDB(t)
	loadReservationSeriesBench(t, ctx, db)
	addReservationSeriesBenchRules(t, ctx, db)
	reservations := NewReservations(db)
	stored, virtual := keywordKeyStorageSQL(t)
	const getProgram = int64(1234)
	list := func(ctx context.Context) (map[int64]string, error) {
		d, err := reservations.ListReservations(ctx)
		return seriesOf(d), err
	}
	get := func(ctx context.Context) (map[int64]string, error) {
		d, err := reservations.GetReservation(ctx, store.DefaultSite, getProgram)
		return seriesOf([]store.ReservationDetails{d}), err
	}
	// 基準は 1 回目（STORED）の結果である。以後の回はすべてこれと比べる。
	var baseList, baseGet map[int64]string
	// 移行後の STORED から始め、VIRTUAL、STORED、VIRTUAL の順に替えて、実行機の揺れを両方に乗せる。
	for round, form := range []string{"STORED", "VIRTUAL", "STORED", "VIRTUAL"} {
		if round > 0 {
			statement := stored
			if form == "VIRTUAL" {
				statement = virtual
			}
			if _, err := db.ExecContext(ctx, statement); err != nil {
				t.Fatalf("switching keyword_key to %s: %v", form, err)
			}
		}
		_, listMedian, listGot, listTimedOut := measureSeriesRead(t, ctx, list, 5)
		if listTimedOut {
			t.Fatalf("%d 回目 %s: 一覧が %d 秒で打ち切られた", round+1, form, reservationSeriesBenchCapMs/1000)
		}
		_, getMedian, getGot, getTimedOut := measureSeriesRead(t, ctx, get, 9)
		if getTimedOut {
			t.Fatalf("%d 回目 %s: 1 件が %d 秒で打ち切られた", round+1, form, reservationSeriesBenchCapMs/1000)
		}
		t.Logf("%d 回目 %s: 一覧 %d 件 中央値 %s、1 件 中央値 %s", round+1, form, len(listGot), formatMs(listMedian), formatMs(getMedian))
		if round == 0 {
			baseList, baseGet = listGot, getGot
			continue
		}
		requireSameSeries(t, fmt.Sprintf("%d 回目 %s の一覧", round+1, form), baseList, listGot)
		requireSameSeries(t, fmt.Sprintf("%d 回目 %s の 1 件", round+1, form), baseGet, getGot)
	}
}

// requireSameSeries は got の series が基準 base と、件数も各値も同じことを確かめる。
func requireSameSeries(t *testing.T, name string, base, got map[int64]string) {
	t.Helper()
	if len(base) != len(got) {
		t.Fatalf("%s: 基準は %d 件、結果は %d 件", name, len(base), len(got))
	}
	for id, want := range base {
		if got[id] != want {
			t.Fatalf("%s 番組 %d: 基準の series %s、結果の series %s", name, id, want, got[id])
		}
	}
}

// reservationSeriesCacheCapMs は、勝者キャッシュの測定で読み取り 1 回に許す時間（ミリ秒）である。
// サーバー側で打ち切るので、上限を超えた文が測定の後まで残らない。
const reservationSeriesCacheCapMs = 10000

// 勝者キャッシュの測定の標本数と、標本の前に捨てる回数である。PostgreSQL の測定（#2699）と同じにする。
const (
	seriesCacheSamples = 120
	seriesCacheWarmup  = 8
)

// seriesCacheDDL は、予約ごとの勝者キャッシュの仮の表と分類ルールの世代を、測定の DB にだけ作る。
// キャッシュは予約の (site, program_id) ごとに、評価した番組名・世代・勝者のラベル規則（無ければ NULL）を持つ。
var seriesCacheDDL = []string{
	`DROP TABLE IF EXISTS bench_reservation_series_cache, bench_label_rule_generation`,
	`CREATE TABLE bench_label_rule_generation (generation BIGINT NOT NULL)
 ENGINE=InnoDB DEFAULT CHARACTER SET=utf8mb4 COLLATE=utf8mb4_0900_as_cs`,
	`INSERT INTO bench_label_rule_generation VALUES (1)`,
	`CREATE TABLE bench_reservation_series_cache (
    site VARCHAR(255) NOT NULL,
    program_id BIGINT NOT NULL,
    name LONGTEXT NOT NULL,
    generation BIGINT NOT NULL,
    rule_id BIGINT,
    PRIMARY KEY (site, program_id)
) ENGINE=InnoDB DEFAULT CHARACTER SET=utf8mb4 COLLATE=utf8mb4_0900_as_cs`,
}

// seriesCacheMatch は、キャッシュの行を使う条件のうちどれを付けるかである。測る形は両方を付ける。
// 片方を省いた形は、一致の判定がその条件の欠けで落ちることを確かめるためだけに使う。
type seriesCacheMatch struct {
	name, generation bool
}

var seriesCacheFullMatch = seriesCacheMatch{name: true, generation: true}

// on は、別名 epg の EPG の番組に対してキャッシュ c の行を使う条件を返す。名前はバイナリで比べ、
// 全角・半角や大文字・小文字だけの改名も外れにする。
func (m seriesCacheMatch) on(epg string) string {
	var cond string
	if m.name {
		cond += ` AND c.name = ` + epg + `.name COLLATE utf8mb4_0900_bin`
	}
	if m.generation {
		cond += ` AND c.generation = (SELECT generation FROM bench_label_rule_generation)`
	}
	return cond
}

// seriesCacheCurrentSubquery は今の形（reservationDetailsQuery）の series の副問い合わせである。
const seriesCacheCurrentSubquery = `(SELECT ` + epgProgramSeriesValue + ` FROM epg_programs p WHERE p.site = r.site AND p.program_id = r.program_id)`

// withSeriesCacheCap は文の先頭の SELECT にサーバー側の時間の上限を付ける。
func withSeriesCacheCap(query string) string {
	return strings.Replace(query, "SELECT", fmt.Sprintf("SELECT /*+ MAX_EXECUTION_TIME(%d) */", reservationSeriesCacheCapMs), 1)
}

// currentSeriesCacheQuery は今の形の一覧（ListReservations の文）に時間の上限を付けたものである。
func currentSeriesCacheQuery() string {
	return withSeriesCacheCap(reservationDetailsQuery) + ` ORDER BY r.site, s.start_at`
}

// requireSeriesCacheBase は、reservationDetailsQuery が series 列より前の射影・今の形の副問い合わせ・結合の
// 順でできていることを確かめる。持つ形はこの 3 つから組むので、今の形が変わったら測定を直す。
func requireSeriesCacheBase(t *testing.T) {
	t.Helper()
	if !strings.HasPrefix(reservationDetailsQuery, reservationDetailsColumns) || !strings.HasSuffix(reservationDetailsQuery, reservationJoins) ||
		!strings.Contains(reservationDetailsQuery, seriesCacheCurrentSubquery) {
		t.Fatalf("reservationDetailsQuery is no longer columns + epgProgramSeriesValue subquery + joins:\n%s", reservationDetailsQuery)
	}
}

// cachedSeriesQuery は予約ごとに持つ形の一覧である。形は PostgreSQL の測定（#2699）と同じく、外側の結合で
// 予約の番組を EPG から主キーで引き、その番組のキャッシュの行を主キーで引く。行が条件に合えば勝者のラベル規則を
// 主キーで読み、合わない行と無い行は CASE の枝で今の形の副問い合わせ（番組を主キーで 1 件引いてから
// epgProgramSeriesValue を当てる）を実行する。外れた行だけで規則を走査する。
func cachedSeriesQuery(t *testing.T, match seriesCacheMatch) string {
	t.Helper()
	requireSeriesCacheBase(t)
	return withSeriesCacheCap(reservationDetailsColumns+`
        CASE WHEN c.site IS NOT NULL THEN COALESCE(lr.value_key, e.series_key) COLLATE utf8mb4_0900_bin
             ELSE `+seriesCacheCurrentSubquery+`
        END
`+reservationJoins+` LEFT JOIN epg_programs e ON e.site = r.site AND e.program_id = r.program_id
 LEFT JOIN bench_reservation_series_cache c ON c.site = e.site AND c.program_id = e.program_id`+match.on("e")+`
 LEFT JOIN label_rules lr ON lr.id = c.rule_id
`) + ` ORDER BY r.site, s.start_at`
}

// nestedCachedSeriesQuery は、キャッシュを今の形の副問い合わせの中で引く形である。結合を足さずに今の形の
// 副問い合わせだけを置き換えるが、外れの評価が 1 行も無くても cachedSeriesQuery より遅かったので、比べるために測る。
func nestedCachedSeriesQuery(t *testing.T, match seriesCacheMatch) string {
	t.Helper()
	requireSeriesCacheBase(t)
	nested := `(SELECT CASE WHEN c.site IS NOT NULL
             THEN COALESCE((SELECT lr.value_key FROM label_rules lr WHERE lr.id = c.rule_id), p.series_key) COLLATE utf8mb4_0900_bin
             ELSE ` + epgProgramSeriesValue + `
             END
         FROM epg_programs p
         LEFT JOIN bench_reservation_series_cache c ON c.site = p.site AND c.program_id = p.program_id` + match.on("p") + `
         WHERE p.site = r.site AND p.program_id = r.program_id)`
	return withSeriesCacheCap(strings.Replace(reservationDetailsQuery, seriesCacheCurrentSubquery, nested, 1)) + ` ORDER BY r.site, s.start_at`
}

// seriesWinnerIDExpr は、別名 p の EPG 番組の勝者のラベル規則の id を求める式を、epgProgramSeriesValue から作る。
// 式を写し替えるとビューとずれるので、同じ定数の勝者の副問い合わせの射影だけを id に替える。
func seriesWinnerIDExpr(t *testing.T) string {
	t.Helper()
	inner, ok := strings.CutPrefix(epgProgramSeriesValue, "COALESCE(")
	if !ok {
		t.Fatalf("epgProgramSeriesValue no longer starts with COALESCE(:\n%s", epgProgramSeriesValue)
	}
	inner, _, ok = strings.Cut(inner, ", p.series_key)")
	if !ok || strings.Count(inner, "SELECT lr.value_key") != 1 {
		t.Fatalf("epgProgramSeriesValue no longer has one winner subquery before p.series_key:\n%s", epgProgramSeriesValue)
	}
	return strings.Replace(inner, "SELECT lr.value_key", "SELECT lr.id", 1)
}

// seriesCacheRowsQuery は、予約のキーで EPG の番組を引き、キャッシュの 1 行（site, program_id, name, 世代, 勝者）を
// 返す SELECT である。where で予約を絞る。
func seriesCacheRowsQuery(winner, where string) string {
	return `SELECT r.site, r.program_id, p.name, (SELECT generation FROM bench_label_rule_generation) AS generation, ` + winner + ` AS rule_id
 FROM reservations r
 JOIN epg_programs p ON p.site = r.site AND p.program_id = r.program_id` + where
}

// rebuildSeriesCache はキャッシュを全件作り直す。分類ルールの追加・削除・順位の変更の後に要る費用である。
func rebuildSeriesCache(ctx context.Context, db *sql.DB, winner string) error {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	if _, err := tx.ExecContext(ctx, `DELETE FROM bench_reservation_series_cache`); err != nil {
		return fmt.Errorf("clearing the cache: %w", err)
	}
	if _, err := tx.ExecContext(ctx, `INSERT INTO bench_reservation_series_cache (site, program_id, name, generation, rule_id) `+
		seriesCacheRowsQuery(winner, "")); err != nil {
		return fmt.Errorf("filling the cache: %w", err)
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	rows, err := db.QueryContext(ctx, `ANALYZE TABLE bench_reservation_series_cache`)
	if err != nil {
		return fmt.Errorf("analyzing the cache: %w", err)
	}
	return rows.Close()
}

// upsertSeriesCacheRow は予約 1 件の勝者を書く。予約の作成で要る費用である。
func upsertSeriesCacheRow(ctx context.Context, db *sql.DB, winner string, programID int64) error {
	_, err := db.ExecContext(ctx, `INSERT INTO bench_reservation_series_cache (site, program_id, name, generation, rule_id)
 SELECT * FROM (`+seriesCacheRowsQuery(winner, ` WHERE r.site = ? AND r.program_id = ?`)+`) AS w
 ON DUPLICATE KEY UPDATE name = w.name, generation = w.generation, rule_id = w.rule_id`, store.DefaultSite, programID)
	return err
}

// renameReservedProgramEveryQuarterSecond は、ctx が終わるまで 250 ms ごとに予約の番組の名前を 1 件変える。
// 名前の末尾に全角の「＊」を足すので勝者は変わらず、キャッシュはその行だけ外れる。文は ctx で打ち切らず、
// 実行中の改名を終えてから戻る。
func renameReservedProgramEveryQuarterSecond(ctx context.Context, db *sql.DB, renamed *atomic.Int64, errs chan<- error) {
	tick := time.NewTicker(250 * time.Millisecond)
	defer tick.Stop()
	for i := 0; ; i++ {
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
			_, err := db.ExecContext(context.Background(), `
 UPDATE epg_programs e
 JOIN (SELECT site, program_id FROM reservations ORDER BY site, program_id LIMIT ?, 1) r
   ON e.site = r.site AND e.program_id = r.program_id
 SET e.name = CONCAT(e.name, '＊')`, i%reservationSeriesBenchReservations)
			if err != nil {
				select {
				case errs <- err:
				default:
				}
				return
			}
			renamed.Add(1)
		}
	}
}

// measureSeriesCacheRead は workers 本で文を回し、捨てる 8 回の後の 120 標本を返す。rename が true なら、
// 測る間 250 ms ごとに予約の番組を 1 件改名する。
func measureSeriesCacheRead(t *testing.T, db *sql.DB, query string, workers int, rename bool) (samples []time.Duration, renamed int64) {
	t.Helper()
	ctx := context.Background()
	for range seriesCacheWarmup {
		if _, err := querySeries(ctx, db, query); err != nil {
			t.Fatalf("warming up: %v", err)
		}
	}
	bgCtx, stop := context.WithCancel(ctx)
	var bg sync.WaitGroup
	var renames atomic.Int64
	renameErrs := make(chan error, 1)
	if rename {
		bg.Go(func() { renameReservedProgramEveryQuarterSecond(bgCtx, db, &renames, renameErrs) })
	}
	var next atomic.Int64
	var mu sync.Mutex
	var readErr error
	var wg sync.WaitGroup
	for range workers {
		wg.Go(func() {
			for next.Add(1) <= seriesCacheSamples {
				start := time.Now()
				_, err := querySeries(ctx, db, query)
				elapsed := time.Since(start)
				mu.Lock()
				if err != nil {
					readErr = errors.Join(readErr, err)
				} else {
					samples = append(samples, elapsed)
				}
				mu.Unlock()
				if err != nil {
					return
				}
			}
		})
	}
	wg.Wait()
	stop()
	bg.Wait()
	if readErr != nil {
		t.Fatalf("reading reservations: %v", readErr)
	}
	select {
	case err := <-renameErrs:
		t.Fatalf("renaming a reserved program: %v", err)
	default:
	}
	requireNoRunningStatements(t, db)
	return samples, renames.Load()
}

// requireNoRunningStatements は、測定の DB で実行中の文が自分の問い合わせの他に残っていないことを確かめる。
// 残っていれば、その試行は他の文と CPU を分け合ったので採否に使えない（#2562）。
func requireNoRunningStatements(t *testing.T, db *sql.DB) {
	t.Helper()
	rows, err := db.QueryContext(context.Background(), `
 SELECT ID, TIME, COALESCE(INFO, '') FROM performance_schema.processlist
 WHERE DB = DATABASE() AND COMMAND = 'Query' AND ID <> CONNECTION_ID()`)
	if err != nil {
		t.Fatalf("reading the process list: %v", err)
	}
	defer func() { _ = rows.Close() }()
	var running []string
	for rows.Next() {
		var id, seconds int64
		var info string
		if err := rows.Scan(&id, &seconds, &info); err != nil {
			t.Fatalf("scanning the process list: %v", err)
		}
		running = append(running, fmt.Sprintf("%d（%d 秒）%.80q", id, seconds, info))
	}
	if err := rows.Err(); err != nil {
		t.Fatalf("iterating the process list: %v", err)
	}
	if len(running) > 0 {
		t.Fatalf("測定の後に実行中の文が残っている: %s", strings.Join(running, "、"))
	}
}

// seriesCacheDistribution は p50 / p95 / p99 / 最大と 50 ms 超の件数を返す。
func seriesCacheDistribution(samples []time.Duration) string {
	s := slices.Clone(samples)
	slices.Sort(s)
	q := func(p float64) time.Duration {
		i := int(p*float64(len(s))+0.999999) - 1
		return s[max(i, 0)]
	}
	over := 0
	for _, d := range s {
		if d > 50*time.Millisecond {
			over++
		}
	}
	return fmt.Sprintf("p50 %s / p95 %s / p99 %s / 最大 %s、50 ms 超 %d/%d",
		formatMs(q(0.5)), formatMs(q(0.95)), formatMs(q(0.99)), formatMs(q(1)), over, len(s))
}

// timeSeriesCacheWrite は write を n 回実行し、中央値と最大を返す。
func timeSeriesCacheWrite(t *testing.T, name string, n int, write func(i int) error) string {
	t.Helper()
	samples := make([]time.Duration, 0, n)
	for i := range n {
		start := time.Now()
		if err := write(i); err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		samples = append(samples, time.Since(start))
	}
	slices.Sort(samples)
	return fmt.Sprintf("中央値 %s / 最大 %s（%d 回）", formatMs(samples[len(samples)/2]), formatMs(samples[len(samples)-1]), n)
}

// requireDifferentSeries は、キャッシュの条件を 1 つ省いた形が今の形とずれることを確かめる。ずれなければ、
// 一致の判定がその条件の欠けを見分けられないので、判定として使えない。
func requireDifferentSeries(t *testing.T, name string, base, got map[int64]string) int {
	t.Helper()
	differ := 0
	for id, want := range base {
		if got[id] != want {
			differ++
		}
	}
	if differ == 0 {
		t.Fatalf("%s: 今の形と全行が一致した。一致の判定がこの欠けを見分けられない", name)
	}
	return differ
}

// seriesCacheHandlerReads は 1 つの接続で文を 1 回実行し、その間の行の読み取りの数を返す。rndNext は表を順に
// 読んだ行の数で、ラベル規則を走査すると評価 1 回につき規則の本数だけ増える。key は索引で引いた回数である。
func seriesCacheHandlerReads(t *testing.T, db *sql.DB, query string) (rndNext, key int64) {
	t.Helper()
	ctx := context.Background()
	conn, err := db.Conn(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conn.Close() }()
	if _, err := conn.ExecContext(ctx, `FLUSH STATUS`); err != nil {
		t.Fatalf("resetting session status: %v", err)
	}
	rows, err := conn.QueryContext(ctx, query)
	if err != nil {
		t.Fatalf("reading reservations: %v", err)
	}
	for rows.Next() {
	}
	if err := errors.Join(rows.Err(), rows.Close()); err != nil {
		t.Fatalf("reading reservations: %v", err)
	}
	err = conn.QueryRowContext(ctx, `
 SELECT SUM(IF(VARIABLE_NAME = 'Handler_read_rnd_next', VARIABLE_VALUE, 0)),
        SUM(IF(VARIABLE_NAME = 'Handler_read_key', VARIABLE_VALUE, 0))
 FROM performance_schema.session_status`).Scan(&rndNext, &key)
	if err != nil {
		t.Fatalf("reading session status: %v", err)
	}
	return rndNext, key
}

// logSeriesCacheExplain は文の EXPLAIN ANALYZE を出す。EPG・キャッシュ・ラベル規則を主キーで 1 行ずつ引くことを見る。
func logSeriesCacheExplain(t *testing.T, db *sql.DB, label, query string) {
	t.Helper()
	var plan string
	if err := db.QueryRowContext(context.Background(), `EXPLAIN ANALYZE FORMAT=TREE `+query).Scan(&plan); err != nil {
		t.Fatalf("explaining %s: %v", label, err)
	}
	t.Logf("EXPLAIN ANALYZE %s:\n%s", label, plan)
}

// TestReservationSeriesCache_MySQLBenchmark は、予約一覧の実効シリーズを予約ごとに前もって計算して持つ案を、
// 今の形（ListReservations の reservationDetailsQuery）と比べる判断用の測定である（#2704）。製品の表と文は
// 変えず、測定の DB に仮の表を作る。形は PostgreSQL の測定（internal/api の TestReservationSeriesCache_Benchmark）と
// 同じで、名前か世代が合わない行と無い行だけその場で評価する。
//
// 2 つの形は同じ DB で、今の形・持つ形・持つ形・今の形の順に交互に測り、実行機の揺れを両方に乗せる。
// 作り直した直後・予約の番組を改名した直後・分類ルールを変えて世代を進めた直後・作り直した後に、2 つの形の
// series が全行一致することを判定する。改名と世代の後には、名前か世代の条件を省いた形が今の形とずれることも
// 判定し、一致の判定がキャッシュの外れの見落としで落ちることを確かめる。
func TestReservationSeriesCache_MySQLBenchmark(t *testing.T) {
	if os.Getenv(reservationSeriesBenchEnv) != "1" {
		t.Skipf("%s=1 のときだけ測る", reservationSeriesBenchEnv)
	}
	ctx := context.Background()
	db := mysqltest.SetupDB(t)
	db.SetMaxOpenConns(9)
	db.SetMaxIdleConns(9)
	loadReservationSeriesBench(t, ctx, db)
	addReservationSeriesBenchRules(t, ctx, db)
	for _, statement := range seriesCacheDDL {
		if _, err := db.ExecContext(ctx, statement); err != nil {
			t.Fatalf("creating the cache tables: %v", err)
		}
	}
	var version string
	if err := db.QueryRowContext(ctx, `SELECT VERSION()`).Scan(&version); err != nil {
		t.Fatal(err)
	}
	t.Logf("条件: MySQL %s、予約 %d 件・EPG %d 件・分類ルール %d 本、各 %d 標本（捨てる %d 回の後）", version,
		reservationSeriesBenchReservations, reservationSeriesBenchReservations-reservationSeriesBenchReservations/100+reservationSeriesBenchUnrelated,
		reservationSeriesBenchRules, seriesCacheSamples, seriesCacheWarmup)

	winner := seriesWinnerIDExpr(t)
	current := currentSeriesCacheQuery()
	cached := cachedSeriesQuery(t, seriesCacheFullMatch)
	nested := nestedCachedSeriesQuery(t, seriesCacheFullMatch)
	ignoringName := cachedSeriesQuery(t, seriesCacheMatch{generation: true})
	ignoringGeneration := cachedSeriesQuery(t, seriesCacheMatch{name: true})
	read := func(name, query string) map[int64]string {
		t.Helper()
		got, err := querySeries(ctx, db, query)
		if err != nil {
			t.Fatalf("reading %s: %v", name, err)
		}
		return got
	}
	// 測る今の形が ListReservations と同じ文であることを、結果で確かめる。
	listed, err := NewReservations(db).ListReservations(ctx)
	if err != nil {
		t.Fatal(err)
	}
	requireSameSeries(t, "時間の上限を付けた今の形", seriesOf(listed), read("今の形", current))

	t.Logf("書き込み 作り直し: %s", timeSeriesCacheWrite(t, "rebuilding the cache", 5, func(int) error {
		return rebuildSeriesCache(ctx, db, winner)
	}))
	t.Logf("書き込み 予約 1 件の勝者: %s", timeSeriesCacheWrite(t, "writing one cache row", 50, func(i int) error {
		return upsertSeriesCacheRow(ctx, db, winner, int64(i+1))
	}))

	// 判定 1: 作り直した直後。
	if err := rebuildSeriesCache(ctx, db, winner); err != nil {
		t.Fatal(err)
	}
	var cacheRows, ruleHits int
	if err := db.QueryRowContext(ctx, `SELECT COUNT(*), COUNT(rule_id) FROM bench_reservation_series_cache`).Scan(&cacheRows, &ruleHits); err != nil {
		t.Fatal(err)
	}
	want := read("今の形", current)
	requireSameSeries(t, "作り直した直後の持つ形", want, read("持つ形", cached))
	requireSameSeries(t, "作り直した直後の副問い合わせの中で引く形", want, read("副問い合わせの中で引く形", nested))
	t.Logf("判定 作り直した直後: %d 行一致（キャッシュ %d 行、うち規則に当たる %d 行）", len(want), cacheRows, ruleHits)
	logSeriesCacheExplain(t, db, "持つ形・作り直した直後", cached)
	// 外れの無い持つ形は、ラベル規則を走査しない。表を順に読む行は、今の形の 1/10 未満になる。
	currentScan, currentKey := seriesCacheHandlerReads(t, db, current)
	cachedScan, cachedKey := seriesCacheHandlerReads(t, db, cached)
	t.Logf("行の読み取り 作り直した直後: 今の形は順に %d 行・索引 %d 回、持つ形は順に %d 行・索引 %d 回", currentScan, currentKey, cachedScan, cachedKey)
	if cachedScan*10 >= currentScan {
		t.Fatalf("作り直した直後の持つ形が、表を順に %d 行読んだ（今の形は %d 行）。外れの無い行でも規則を走査している", cachedScan, currentScan)
	}

	forms := map[string]string{"今の形": current, "持つ形": cached, "副問い合わせの中で引く形": nested}
	// 持つ形の 2 つの書き方を、外れの無い状態で比べる。
	for round, form := range []string{"持つ形", "副問い合わせの中で引く形", "副問い合わせの中で引く形", "持つ形"} {
		samples, _ := measureSeriesCacheRead(t, db, forms[form], 1, false)
		t.Logf("読み取り 書き方の比較 並列 1 %s %d 回目: %s", form, round/2+1, seriesCacheDistribution(samples))
	}
	for _, rename := range []bool{false, true} {
		condition := "更新なし"
		if rename {
			condition = "更新あり"
		}
		for _, workers := range []int{1, 4, 8} {
			for round, form := range []string{"今の形", "持つ形", "持つ形", "今の形"} {
				samples, renamed := measureSeriesCacheRead(t, db, forms[form], workers, rename)
				suffix := ""
				if rename {
					suffix = fmt.Sprintf("（改名 %d 件）", renamed)
				}
				t.Logf("読み取り %s 並列 %d %s %d 回目: %s%s", condition, workers, form, round/2+1, seriesCacheDistribution(samples), suffix)
			}
		}
	}
	// 改名で外れた行も、その場の評価で今の形と同じ値になる。
	requireSameSeries(t, "改名の後の持つ形", read("今の形", current), read("持つ形", cached))

	// 判定 2: 予約の番組を、勝者が変わる名前に改名した直後。名前の条件を省くと、古い勝者を返してずれる。
	if err := rebuildSeriesCache(ctx, db, winner); err != nil {
		t.Fatal(err)
	}
	const renamedProgram = int64(2)
	execFixture(t, db, `UPDATE epg_programs SET name = 'シリーズ049 第2回' WHERE site = ? AND program_id = ?`, store.DefaultSite, renamedProgram)
	want = read("今の形", current)
	requireSameSeries(t, "勝者が変わる改名の直後の持つ形", want, read("持つ形", cached))
	differ := requireDifferentSeries(t, "名前を見ない持つ形", want, read("名前を見ない形", ignoringName))
	t.Logf("判定 勝者が変わる改名の直後: %d 行一致、名前を見ない形は %d 行ずれる（番組 %d が %s）", len(want), differ, renamedProgram, want[renamedProgram])

	// 判定 3: 分類ルールを変えて世代を進めた直後（作り直す前）。全行が外れて、その場で評価する。
	// 1 本目の規則の値を「第1」を含む番組名へ向け、優先度を最も高くする。予約の勝者のおよそ半分が変わる。
	rules, err := NewLabelRules(db).List(ctx)
	if err != nil {
		t.Fatal(err)
	}
	first := slices.MinFunc(rules, func(a, b store.LabelRule) int { return int(a.ID - b.ID) })
	if _, err := NewLabelRules(db).Update(ctx, first.ID, first.Value, "第1", 3); err != nil {
		t.Fatal(err)
	}
	execFixture(t, db, `UPDATE bench_label_rule_generation SET generation = generation + 1`)
	want = read("今の形", current)
	requireSameSeries(t, "世代が進んだ直後の持つ形", want, read("持つ形", cached))
	differ = requireDifferentSeries(t, "世代を見ない持つ形", want, read("世代を見ない形", ignoringGeneration))
	t.Logf("判定 世代が進んだ直後: %d 行一致、世代を見ない形は %d 行ずれる", len(want), differ)
	staleScan, staleKey := seriesCacheHandlerReads(t, db, cached)
	t.Logf("行の読み取り 世代が進んだ直後: 持つ形は順に %d 行・索引 %d 回", staleScan, staleKey)
	for round, form := range []string{"今の形", "持つ形", "持つ形", "今の形"} {
		samples, _ := measureSeriesCacheRead(t, db, forms[form], 1, false)
		t.Logf("読み取り 世代が進んだ直後 並列 1 %s %d 回目: %s", form, round/2+1, seriesCacheDistribution(samples))
	}

	// 判定 4: 変えたルールで作り直した後。
	if err := rebuildSeriesCache(ctx, db, winner); err != nil {
		t.Fatal(err)
	}
	requireSameSeries(t, "ルールを変えて作り直した後の持つ形", want, read("持つ形", cached))
	t.Logf("判定 ルールを変えて作り直した後: %d 行一致", len(want))
}
