package api_test

import (
	"context"
	"encoding/json"
	"net/http"
	"reflect"
	"sort"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fetburner/rokuban/internal/api"
	"github.com/fetburner/rokuban/internal/db/dbtest"
	"github.com/fetburner/rokuban/internal/testutil"
)

// seedCompactReservations は state・source・skip・series の組み合わせが散らばるように予約を作る。
// 返す値は、作った予約の programId。
func seedCompactReservations(t *testing.T, pool *pgxpool.Pool, ctx context.Context) []int64 {
	t.Helper()
	const base int64 = 1160000117000000
	start := time.Now().UTC().Truncate(time.Second).Add(48 * time.Hour)
	type seed struct {
		title   string
		base    string // reservations.base。空なら NULL（active）、'{}' は rule_id なしの base で detached
		intent  string // program_intents.action。空なら無し
		never   bool   // never_scheduled_events を作る（orphaned）
		inEPG   bool   // EPG に番組があるか（実効シリーズを求められるか）
		offsetH int
	}
	seeds := []seed{
		{title: "アニメ　作品X　第1話", inEPG: true, offsetH: 0},
		{title: "アニメ　作品X　第2話", base: "{}", inEPG: true, offsetH: 1},
		{title: "ドラマ　作品Y　第1話", intent: "record", inEPG: true, offsetH: 2},
		{title: "ドラマ　作品Y　第2話", intent: "skip", inEPG: true, offsetH: 3},
		{title: "EPG 消失番組", offsetH: 4},
		{title: "欠測番組", never: true, offsetH: 5},
	}
	var ids []int64
	for i, s := range seeds {
		id := base + int64(i)
		ids = append(ids, id)
		dbtest.ProgramSnapshot(t, pool, id, func(p *dbtest.ProgramSnapshotParams) {
			p.Title = s.title
			p.NetworkID = 11600
			p.ServiceID = 1160
			p.EventID = int32(i + 1)
			p.ServiceName = "テスト局"
			p.StartAt = start.Add(time.Duration(s.offsetH) * time.Hour)
		})
		if s.base == "" {
			if _, err := pool.Exec(ctx, `INSERT INTO reservations (site, program_id) VALUES ('default', $1)`, id); err != nil {
				t.Fatalf("inserting reservation: %v", err)
			}
		} else if _, err := pool.Exec(ctx, `INSERT INTO reservations (site, program_id, base) VALUES ('default', $1, $2::jsonb)`, id, s.base); err != nil {
			t.Fatalf("inserting reservation: %v", err)
		}
		if s.inEPG {
			insertProgramFixtureForSite(t, pool, ctx, "default", id, 11600, 1160)
			if _, err := pool.Exec(ctx, `UPDATE epg_programs SET name = $1 WHERE site = 'default' AND program_id = $2`, s.title, id); err != nil {
				t.Fatalf("updating EPG title: %v", err)
			}
		}
		if s.intent != "" {
			if _, err := pool.Exec(ctx, `INSERT INTO program_intents (site, program_id, action) VALUES ('default', $1, $2)`, id, s.intent); err != nil {
				t.Fatalf("inserting intent: %v", err)
			}
		}
		if s.never {
			if _, err := pool.Exec(ctx, `
INSERT INTO never_scheduled_events (site, network_id, service_id, event_id, program_start_at)
SELECT site, network_id, service_id, event_id, start_at FROM program_snapshots WHERE site = 'default' AND program_id = $1`, id); err != nil {
				t.Fatalf("inserting never-scheduled event: %v", err)
			}
		}
	}
	// 分類ルールが当たる回は、自動キーと違う実効シリーズになる。
	if _, err := pool.Exec(ctx, `INSERT INTO label_rules (key, value, keyword, priority) VALUES ('series', '分類シリーズ', '作品X', 10)`); err != nil {
		t.Fatalf("inserting series rule: %v", err)
	}
	if _, err := pool.Exec(ctx, `
INSERT INTO program_overrides (site, program_id, overrides) VALUES ('default', $1, '{"priority":7}'::jsonb)`, ids[2]); err != nil {
		t.Fatalf("inserting overrides: %v", err)
	}
	return ids
}

// compactFromLegacy は GET /api/reservations の 1 行から、compact の 1 行を規則どおりに求める。
// series は grouping=series のときだけ引き継ぎ、time では null にする。
func compactFromLegacy(r api.Reservation, withSeries bool) api.ReservationListItem {
	item := api.ReservationListItem{
		Site: r.Site, ProgramId: r.ProgramId, Source: api.ReservationListItemSource(r.Source),
		RuleId: r.RuleId, State: api.ReservationListItemState(r.State), Title: r.Title,
		ServiceName: r.ServiceName, StartAt: r.StartAt, DurationMs: r.DurationMs, Skip: r.Skip,
		DedupMatchRecordingId: r.DedupMatchRecordingId,
	}
	if withSeries {
		item.Series = r.Series
	}
	return item
}

func sortListItems(items []api.ReservationListItem) {
	sort.Slice(items, func(i, j int) bool {
		if items[i].Site != items[j].Site {
			return items[i].Site < items[j].Site
		}
		return items[i].ProgramId < items[j].ProgramId
	})
}

// GET /api/reservations/compact は、GET /api/reservations と同じ予約を、同じ state・source・skip で返す。
// grouping=time は実効シリーズを評価せず常に null、grouping=series は legacy の series と一致する。
func TestReservationsCompact_MatchesLegacyProjection(t *testing.T) {
	t.Parallel()
	pool := testutil.SetupDB(t)
	ctx := context.Background()
	srv := api.NewTestServer(t, pool)
	ids := seedCompactReservations(t, pool, ctx)

	legacy := api.GetJSON[[]api.Reservation](t, srv.URL+"/api/reservations")
	if len(legacy) != len(ids) {
		t.Fatalf("legacy list = %d rows, want %d", len(legacy), len(ids))
	}
	states := map[api.ReservationState]bool{}
	sources := map[api.ReservationSource]bool{}
	skips := map[bool]bool{}
	seriesSeen := false
	for _, r := range legacy {
		states[r.State], sources[r.Source], skips[r.Skip] = true, true, true
		seriesSeen = seriesSeen || r.Series != nil
	}
	if len(states) != 3 || len(sources) != 2 || len(skips) != 2 || !seriesSeen {
		t.Fatalf("fixture covers states=%v sources=%v skips=%v series=%v, want every state, source and skip value and some series", states, sources, skips, seriesSeen)
	}

	for _, tc := range []struct {
		query      string
		withSeries bool
	}{
		{"", false},
		{"?grouping=time", false},
		{"?grouping=series", true},
	} {
		want := make([]api.ReservationListItem, 0, len(legacy))
		for _, r := range legacy {
			want = append(want, compactFromLegacy(r, tc.withSeries))
		}
		got := api.GetJSON[[]api.ReservationListItem](t, srv.URL+"/api/reservations/compact"+tc.query)
		sortListItems(want)
		sortListItems(got)
		if !reflect.DeepEqual(got, want) {
			gotJSON, _ := json.MarshalIndent(got, "", " ")
			wantJSON, _ := json.MarshalIndent(want, "", " ")
			t.Fatalf("compact%s differs from the legacy projection\ngot:  %s\nwant: %s", tc.query, gotJSON, wantJSON)
		}
	}
}

// series は必須かつ nullable なので、grouping=time でも省略せず null で出す。
func TestReservationsCompact_TimeKeepsSeriesFieldNull(t *testing.T) {
	t.Parallel()
	pool := testutil.SetupDB(t)
	ctx := context.Background()
	srv := api.NewTestServer(t, pool)
	ids := seedCompactReservations(t, pool, ctx)

	body := getReservationSeriesBody(t, http.DefaultClient, srv.URL+"/api/reservations/compact?grouping=time")
	for _, id := range ids {
		if got := reservationSeries(t, body, id); got != nil {
			t.Fatalf("grouping=time program %d series = %q, want null", id, *got)
		}
	}
	body = getReservationSeriesBody(t, http.DefaultClient, srv.URL+"/api/reservations/compact?grouping=series")
	assertReservationSeries(t, reservationSeries(t, body, ids[0]), "分類シリーズ")
}

func TestReservationsCompact_RejectsUnknownGrouping(t *testing.T) {
	t.Parallel()
	pool := testutil.SetupDB(t)
	srv := api.NewTestServer(t, pool)
	if got := api.GetStatus(t, srv.URL+"/api/reservations/compact?grouping=day"); got != http.StatusBadRequest {
		t.Fatalf("grouping=day status = %d, want 400", got)
	}
}
