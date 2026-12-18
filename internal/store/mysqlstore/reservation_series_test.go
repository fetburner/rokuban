package mysqlstore

import (
	"context"
	"database/sql"
	"fmt"
	"testing"
	"time"

	"github.com/fetburner/rokuban/internal/mysqltest"
	"github.com/fetburner/rokuban/internal/store"
)

// seriesKey は実効シリーズを比べるための、(site, program_id) の組である。
type seriesKey struct {
	site      string
	programID int64
}

// readSeriesValues は query の (site, program_id, value) を読んで写像にする。value が NULL なら nil を入れる。
func readSeriesValues(t *testing.T, ctx context.Context, db *sql.DB, query string) map[seriesKey]*string {
	t.Helper()
	rows, err := db.QueryContext(ctx, query)
	if err != nil {
		t.Fatalf("reading series values: %v", err)
	}
	defer func() { _ = rows.Close() }()
	values := map[seriesKey]*string{}
	for rows.Next() {
		var key seriesKey
		var value sql.NullString
		if err := rows.Scan(&key.site, &key.programID, &value); err != nil {
			t.Fatalf("scanning series value: %v", err)
		}
		if value.Valid {
			values[key] = &value.String
		} else {
			values[key] = nil
		}
	}
	if err := rows.Err(); err != nil {
		t.Fatalf("iterating series values: %v", err)
	}
	return values
}

func formatSeries(value *string) string {
	if value == nil {
		return "NULL"
	}
	return fmt.Sprintf("%q", *value)
}

// TestEPGProgramSeriesValueMatchesView は、予約の読み取りが使う式 epgProgramSeriesValue が、
// ビュー epg_program_series と同じ実効シリーズを返すことを確かめる。全角英字の正規化、LIKE の特殊文字、
// priority の大小と同点の id 順、当たりが無いときの series_key、series_key が NULL の番組、
// EPG に無い予約を混ぜる。
func TestEPGProgramSeriesValueMatchesView(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	db := mysqltest.SetupDB(t)
	labelRules := NewLabelRules(db)
	for _, rule := range []struct {
		value, keyword string
		priority       int32
	}{
		{"広い", "シリーズ", 0},
		{"狭い", "シリーズa", 1},
		{"先の同点", "abc", 2},
		{"後の同点", "ＡＢＣ", 2},
		{"百分率", "100%", 0},
		{"下線", "a_b", 0},
		{"感嘆符", "x!y", 0},
	} {
		if _, err := labelRules.Create(ctx, "series", rule.value, rule.keyword, rule.priority); err != nil {
			t.Fatalf("creating label rule %q: %v", rule.keyword, err)
		}
	}

	execFixture(t, db, `
 INSERT INTO epg_services (site, network_id, service_id, type, logo_id, remote_control_key_id, name, channel_type, channel)
 VALUES ('default', ?, ?, 1, 0, 1, 'series test', 'GR', '27')
 `, fixtureNetworkID, fixtureServiceID)
	start := time.Date(2026, 6, 1, 12, 0, 0, 0, time.UTC)
	titles := []string{
		"シリーズＡ 第1回",        // 全角を正規化して「狭い」に当たる（「広い」にも当たるが priority が低い）
		"シリーズB 第2回",        // 「広い」だけに当たる
		"ＡＢＣニュース",          // 同点の 2 本に当たり、id の小さい「先の同点」が勝つ
		"確率は100%です",        // % を文字として当てる
		"確率は1000です",        // % をワイルドカードにすると当たってしまう
		"a_b c",            // _ を文字として当てる
		"axb c",            // _ をワイルドカードにすると当たってしまう
		"x!y",              // エスケープ文字そのものを当てる
		"どれにも当たらない番組",      // series_key に戻る
		"series_key の無い番組", // series_key が NULL
	}
	var programIDs []int64
	for i, title := range titles {
		programID := int64(800000000000000) + int64(i)
		keyValue := seriesKeyValue(title)
		if i == len(titles)-1 {
			keyValue = nil
		}
		at := start.Add(time.Duration(i) * time.Hour)
		execFixture(t, db, `
 INSERT INTO epg_programs (site, program_id, network_id, service_id, event_id, start_at, duration_ms, end_at, name, series_key)
 VALUES ('default', ?, ?, ?, ?, ?, 1800000, ?, ?, ?)
 `, programID, fixtureNetworkID, fixtureServiceID, 60000+i, at, at.Add(30*time.Minute), title, keyValue)
		programIDs = append(programIDs, programID)
	}
	// EPG に無い予約。series は NULL になる。
	programIDs = append(programIDs, int64(800000000000000)+int64(len(titles)))
	for i, programID := range programIDs {
		at := start.Add(time.Duration(i) * time.Hour)
		execFixture(t, db, `
 INSERT INTO program_snapshots (site, program_id, network_id, service_id, event_id, start_at, duration_ms, title, channel_type, channel, service_name)
 VALUES ('default', ?, ?, ?, ?, ?, 1800000, 'series test', 'GR', '27', 'series test')
 `, programID, fixtureNetworkID, fixtureServiceID, 60000+i, at)
		execFixture(t, db, `INSERT INTO reservations (site, program_id) VALUES ('default', ?)`, programID)
	}

	view := readSeriesValues(t, ctx, db, `SELECT site, program_id, value FROM epg_program_series`)
	inline := readSeriesValues(t, ctx, db, `SELECT p.site, p.program_id, `+epgProgramSeriesValue+` FROM epg_programs p`)
	if len(view) != len(titles) || len(inline) != len(titles) {
		t.Fatalf("got %d view rows and %d inline rows, want %d each", len(view), len(inline), len(titles))
	}
	for key, want := range view {
		if got := inline[key]; formatSeries(got) != formatSeries(want) {
			t.Errorf("program %d: inline series %s, view series %s", key.programID, formatSeries(got), formatSeries(want))
		}
	}

	// 式が規則の勝者と series_key への戻りの両方を通っていることを、代表の番組で確かめる。
	for i, want := range map[int]string{0: "狭い", 1: "広い", 2: "先の同点", 3: "百分率", 5: "下線", 7: "感嘆符"} {
		got := view[seriesKey{store.DefaultSite, programIDs[i]}]
		if got == nil || *got != want {
			t.Errorf("program %q: view series %s, want %q", titles[i], formatSeries(got), want)
		}
	}
	for _, i := range []int{4, 6, 8} {
		var want *string
		if key, ok := seriesKeyValue(titles[i]).(string); ok {
			want = &key
		}
		got := view[seriesKey{store.DefaultSite, programIDs[i]}]
		if formatSeries(got) != formatSeries(want) {
			t.Errorf("program %q: view series %s, want its series_key %s", titles[i], formatSeries(got), formatSeries(want))
		}
	}
	if got := view[seriesKey{store.DefaultSite, programIDs[9]}]; got != nil {
		t.Errorf("program without series_key: view series %s, want NULL", formatSeries(got))
	}

	reservations := NewReservations(db)
	details, err := reservations.ListReservations(ctx)
	if err != nil {
		t.Fatalf("listing reservations: %v", err)
	}
	if len(details) != len(programIDs) {
		t.Fatalf("listed %d reservations, want %d", len(details), len(programIDs))
	}
	for _, detail := range details {
		key := seriesKey{detail.Reservation.Site, detail.Reservation.ProgramID}
		want := view[key]
		if formatSeries(detail.Series) != formatSeries(want) {
			t.Errorf("ListReservations program %d: series %s, want %s", key.programID, formatSeries(detail.Series), formatSeries(want))
		}
		got, err := reservations.GetReservation(ctx, key.site, key.programID)
		if err != nil {
			t.Fatalf("reading reservation %d: %v", key.programID, err)
		}
		if formatSeries(got.Series) != formatSeries(want) {
			t.Errorf("GetReservation program %d: series %s, want %s", key.programID, formatSeries(got.Series), formatSeries(want))
		}
	}
}
