package db

import (
	"context"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fetburner/rokuban/internal/db/dbtest"
	"github.com/fetburner/rokuban/internal/db/sqlcgen"
	"github.com/fetburner/rokuban/internal/store"
)

// createEpgProgram は EPG 番組を 1 行作る。series_key は生成列なので渡さない。
func createEpgProgram(t *testing.T, pool *pgxpool.Pool, programID int64, name string) {
	t.Helper()
	start := time.Now()
	if _, err := pool.Exec(context.Background(), `
INSERT INTO epg_programs (site, program_id, network_id, service_id, event_id, start_at, duration_ms, end_at,
                          is_free, name, description)
VALUES ($1, $2, 1, 1, 1, $3, 1000, $4, true, $5, '')`,
		store.DefaultSite, programID, start, start.Add(time.Second), name); err != nil {
		t.Fatalf("creating epg program %q: %v", name, err)
	}
}

// epgSeriesValue は epg_program_series ビューから実効シリーズを読む。
func epgSeriesValue(t *testing.T, pool *pgxpool.Pool, programID int64) string {
	t.Helper()
	var got *string
	if err := pool.QueryRow(context.Background(),
		"SELECT value FROM epg_program_series WHERE site = $1 AND program_id = $2",
		store.DefaultSite, programID).Scan(&got); err != nil {
		t.Fatalf("reading epg_program_series for %d: %v", programID, err)
	}
	if got == nil {
		return "<NULL>"
	}
	return *got
}

// epg_program_series は録画側の recording_series と同じ規則（分類ルールが当たれば
// その値、当たらなければ自動キー）を EPG 側で表す。ハブの「次回」はこの値と
// recording_series の値を等号で比べるので、空間が一致していなければ何も返らない。
func TestEpgProgramSeries_MatchesTheRecordingSideRule(t *testing.T) {
	t.Parallel()
	pool := setupTestDB(t)

	winnerID := createLabelRule(t, pool, "古典", "日本史", 1)
	createLabelRule(t, pool, "NHK高校講座", "日本史", 0)

	createEpgProgram(t, pool, 1, "NHK高校講座　日本史　第1回")
	createEpgProgram(t, pool, 2, "アニメ　作品X　第1話")
	createEpgProgram(t, pool, 3, "【特集】")

	if got := epgSeriesValue(t, pool, 1); got != "古典" {
		t.Errorf("series for a program a rule matches = %q, want the winner's value 古典", got)
	}
	if got := epgSeriesValue(t, pool, 2); got != "作品X" {
		t.Errorf("series for a program no rule matches = %q, want the automatic key 作品X", got)
	}
	if got := epgSeriesValue(t, pool, 3); got != "<NULL>" {
		t.Errorf("series for a title with no automatic key = %q, want NULL", got)
	}

	// 勝者を消すと自動キーへ落ちる（EPG 側は当たりの表を持たないので、次の
	// 問い合わせで即座に変わる）。
	if _, err := sqlcgen.New(pool).DeleteLabelRule(context.Background(), winnerID); err != nil {
		t.Fatalf("deleting the winner: %v", err)
	}
	if got := epgSeriesValue(t, pool, 1); got != "NHK高校講座" {
		t.Errorf("after deleting the winner, series = %q, want the remaining rule's value", got)
	}
}

// **ビューの絞り込み式（LIKE）は label_rule_winner の照合より狭くなっては
// ならない。** ビューは trgm 索引を使うために LIKE を join 条件として書き下して
// おり（式を label_rule_winner の中だけに置くと 136,053 行で 1.30 s かかる）、
// これが勝者の照合より狭いと、勝者が居るのに枝から漏れる番組が出る --- 結果が
// 減るだけで例外は出ない。広い側にずれる分には遅くなるだけで結果は変わらない。
//
// 正規化が効く例（全角の番組名に対する半角のキーワード）を入れてあるのは、
// この向きのずれを検出するためである。期待値はリテラルで書く。
func TestEpgProgramSeries_LikeCoversEveryMatchTheWinnerFunctionFinds(t *testing.T) {
	t.Parallel()
	pool := setupTestDB(t)

	createLabelRule(t, pool, "進捗", "100%", 0)
	createLabelRule(t, pool, "アニメ枠", "アニメ_", 0)
	createLabelRule(t, pool, "英字", "ABC", 0)

	cases := []struct {
		programID int64
		name      string
		want      string
	}{
		{1, "特集 100% 達成", "進捗"},
		// % がメタ文字として効くと、当たってはならない番組が当たる。
		{2, "特集 100x 達成", "特集"},
		{3, "アニメ_特別編", "アニメ枠"},
		// _ がメタ文字として効くと、こちらの番組も当たってしまう。
		{4, "アニメX特別編", "アニメX特別編"},
		{5, "アニメ　進捗レポート　第1回", "進捗レポート"},
		// 番組名は全角、キーワードは半角。正規化を通さない照合では当たらない。
		{6, "ＡＢＣ特集", "英字"},
		// キーワード ABC は半角で、番組名は小文字。大文字小文字の畳み込みで当たる。
		{7, "abc特集", "英字"},
	}
	for _, tc := range cases {
		createEpgProgram(t, pool, tc.programID, tc.name)
		if got := epgSeriesValue(t, pool, tc.programID); got != tc.want {
			t.Errorf("series for %q = %q, want %q", tc.name, got, tc.want)
		}
	}

	// 勝者関数と突き合わせる（式のずれを検出するための交差検査）。
	for _, tc := range cases {
		var want *string
		err := pool.QueryRow(context.Background(), `
SELECT COALESCE(lr.value_key, p.series_key)
FROM epg_programs p
LEFT JOIN label_rules lr ON lr.id = public.label_rule_winner(p.name)
WHERE p.site = $1 AND p.program_id = $2`, store.DefaultSite, tc.programID).Scan(&want)
		if err != nil {
			t.Fatalf("reading the winner's value for %q: %v", tc.name, err)
		}
		if want == nil {
			t.Fatalf("the winner's value for %q is NULL", tc.name)
		}
		if got := epgSeriesValue(t, pool, tc.programID); got != *want {
			t.Errorf("epg_program_series for %q = %q, label_rule_winner says %q", tc.name, got, *want)
		}
	}
}

// 予約の単体取得（GetReservationFullBySiteAndProgramID）・予約一覧（ListReservationsFull）・
// 番組ハブのビュー（epg_program_series）は、同じ表の番組で同じ実効シリーズを返す。
// 表の期待値はリテラルで書き、ルールの id は使わない（値で見る）。
//
// 表には、罠の境界を並べる: LIKE の % と _、バックスラッシュ、全角と半角、大文字と小文字、
// 同順位で id の小さい方、包含するキーワード、priority が id に勝つ、どれも当たらない（自動キー）、
// 自動キーも NULL、EPG 行が無い予約。ルールは最初に全部作り、途中で変えない。
func TestReservationSeries_QueryMatchesTheWinnerBoundaries(t *testing.T) {
	t.Parallel()
	pool := setupTestDB(t)
	ctx := context.Background()

	createLabelRule(t, pool, "バックスラッシュ枠", `Q\R`, 0)
	createLabelRule(t, pool, "進捗", "100%", 0)
	createLabelRule(t, pool, "アニメ枠", "アニメ_", 0)
	createLabelRule(t, pool, "英字", "ABC", 0)
	// 同じキーワードは id の小さい方が勝つ。「作品X」は「作品」を包含し、後から作る。
	createLabelRule(t, pool, "作品枠", "作品", 0)
	createLabelRule(t, pool, "作品枠2", "作品", 0)
	createLabelRule(t, pool, "作品X枠", "作品X", 0)
	// priority の高い方は、id が大きくても勝つ。
	createLabelRule(t, pool, "ドラマ枠", "ドラマ", 0)
	createLabelRule(t, pool, "優先枠", "ドラマ", 1)

	cases := []struct {
		programID int64
		name      string
		// want は実効シリーズ。nil は NULL。
		want *string
	}{
		{1, `Q\R特集`, ptr("バックスラッシュ枠")},
		{2, "QR特集", ptr("QR特集")},
		{3, "特集 100% 達成", ptr("進捗")},
		{4, "特集 100x 達成", ptr("特集")},
		{5, "アニメ_特別編", ptr("アニメ枠")},
		{6, "アニメX特別編", ptr("アニメX特別編")},
		{7, "ＡＢＣ特集", ptr("英字")},
		{8, "abc特集", ptr("英字")},
		{9, "作品X第1話", ptr("作品枠")},
		{10, "ドラマ特集", ptr("優先枠")},
		{11, "！！！", nil},
		{12, "無関係な番組", ptr("無関係な番組")},
	}
	// EPG 行の無い予約（スナップショットだけがある）。
	const missingEPG int64 = 13

	for _, tc := range cases {
		dbtest.ProgramSnapshot(t, pool, tc.programID, func(p *dbtest.ProgramSnapshotParams) {
			p.Title = tc.name
		})
		dbtest.ManualReservation(t, pool, tc.programID)
		createEpgProgram(t, pool, tc.programID, tc.name)
	}
	dbtest.ProgramSnapshot(t, pool, missingEPG, func(p *dbtest.ProgramSnapshotParams) {
		p.Title = "作品X第2話"
	})
	dbtest.ManualReservation(t, pool, missingEPG)

	// 別の site に同じ program_id の EPG 行がある。予約の結合は (site, program_id) で限定するので、
	// 一覧の行数は予約の数のままで、別 site の番組名を拾わない。
	if _, err := pool.Exec(ctx, `
INSERT INTO epg_programs (site, program_id, network_id, service_id, event_id, start_at, duration_ms, end_at,
                          is_free, name, description)
VALUES ('osaka', 1, 1, 1, 1, now(), 1000, now() + interval '1 second', true, '別番組', '')`); err != nil {
		t.Fatalf("inserting a same-id EPG row at another site: %v", err)
	}

	q := sqlcgen.New(pool)
	list, err := q.ListReservationsFull(ctx)
	if err != nil {
		t.Fatalf("listing reservations: %v", err)
	}
	listSeries := map[int64]*string{}
	for _, row := range list {
		if row.Reservation.Site == store.DefaultSite {
			listSeries[row.Reservation.ProgramID] = row.Series
		}
	}
	if want := len(cases) + 1; len(list) != want {
		t.Errorf("ListReservationsFull returned %d rows, want %d (one per reservation)", len(list), want)
	}

	for _, tc := range cases {
		checkReservationAndHubSeries(t, pool, q, tc.programID, tc.name, true, listSeries, tc.want)
	}
	checkReservationAndHubSeries(t, pool, q, missingEPG, "（EPG 行なし）", false, listSeries, nil)
}

// checkReservationAndHubSeries は、1 番組の実効シリーズを単体取得・一覧・番組ハブの 3 経路で読み、
// 予約は want と一致し、ハブは EPG 行があるときだけ want と一致する行を持つことを確かめる。
func checkReservationAndHubSeries(t *testing.T, pool *pgxpool.Pool, q *sqlcgen.Queries,
	programID int64, name string, hasEPG bool, listSeries map[int64]*string, want *string) {
	t.Helper()
	row, err := q.GetReservationFullBySiteAndProgramID(context.Background(), sqlcgen.GetReservationFullBySiteAndProgramIDParams{
		Site: store.DefaultSite, ProgramID: programID,
	})
	if err != nil {
		t.Fatalf("reading reservation %d (%q): %v", programID, name, err)
	}
	if got := seriesText(row.Series); got != seriesText(want) {
		t.Errorf("GetReservationFullBySiteAndProgramID %q = %s, want %s", name, got, seriesText(want))
	}
	if got := seriesText(listSeries[programID]); got != seriesText(want) {
		t.Errorf("ListReservationsFull %q = %s, want %s", name, got, seriesText(want))
	}
	hub, found := hubSeriesRow(t, pool, programID)
	if !hasEPG {
		if found {
			t.Errorf("epg_program_series %q has a row without an EPG row, want none", name)
		}
		return
	}
	if !found {
		t.Errorf("epg_program_series %q has no row, want one", name)
		return
	}
	if got := seriesText(hub); got != seriesText(want) {
		t.Errorf("epg_program_series %q = %s, want %s", name, got, seriesText(want))
	}
}

// hubSeriesRow は番組ハブのビューから、既定の site の番組の行を読む。行が無いときは found が false。
func hubSeriesRow(t *testing.T, pool *pgxpool.Pool, programID int64) (value *string, found bool) {
	t.Helper()
	rows, err := pool.Query(context.Background(),
		"SELECT value FROM epg_program_series WHERE site = $1 AND program_id = $2", store.DefaultSite, programID)
	if err != nil {
		t.Fatalf("reading epg_program_series for %d: %v", programID, err)
	}
	defer rows.Close()
	for rows.Next() {
		if found {
			t.Fatalf("epg_program_series has more than one row for %d", programID)
		}
		if err := rows.Scan(&value); err != nil {
			t.Fatalf("scanning epg_program_series for %d: %v", programID, err)
		}
		found = true
	}
	if err := rows.Err(); err != nil {
		t.Fatalf("reading epg_program_series rows for %d: %v", programID, err)
	}
	return value, found
}

// seriesText は実効シリーズを比べる形にする。NULL は空文字ではなく "<NULL>" で表す。
func seriesText(v *string) string {
	if v == nil {
		return "<NULL>"
	}
	return *v
}
