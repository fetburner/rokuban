package api_test

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"reflect"
	"slices"
	"sort"
	"testing"

	"github.com/fetburner/rokuban/internal/api"
	"github.com/fetburner/rokuban/internal/store"
	"github.com/fetburner/rokuban/internal/store/pgstore/pgstoretest"
	"github.com/fetburner/rokuban/internal/testutil"
)

// scheduleFromLegacy は GET /api/reservations の 1 行から、schedule の 1 行を規則どおりに求める。
func scheduleFromLegacy(r api.Reservation) api.ReservationScheduleItem {
	return api.ReservationScheduleItem{
		Site: r.Site, ProgramId: r.ProgramId, Source: api.ReservationScheduleItemSource(r.Source),
		RuleId: r.RuleId, State: api.ReservationScheduleItemState(r.State), Title: r.Title,
		ServiceName: r.ServiceName, ChannelType: api.ReservationScheduleItemChannelType(r.ChannelType),
		StartAt: r.StartAt, DurationMs: r.DurationMs, Skip: r.Skip,
		DedupMatchRecordingId: r.DedupMatchRecordingId,
	}
}

func sortScheduleItems(items []api.ReservationScheduleItem) {
	sort.Slice(items, func(i, j int) bool {
		if items[i].Site != items[j].Site {
			return items[i].Site < items[j].Site
		}
		return items[i].ProgramId < items[j].ProgramId
	})
}

// seriesFreeReservations は実効シリーズを評価する読み取りを呼んだら失敗させる。
// schedule が分類ルールと EPG を読まない経路を通ることを、値の一致とは別に確かめる。
type seriesFreeReservations struct {
	store.Reservations
	t *testing.T
}

func (s seriesFreeReservations) ListReservations(context.Context) ([]store.ReservationDetails, error) {
	s.t.Error("GET /api/reservations/schedule evaluated effective series (called ListReservations)")
	return nil, errors.New("effective series must not be evaluated")
}

// GET /api/reservations/schedule は、GET /api/reservations と同じ予約を、同じ state・source・skip・
// channelType で返す。実効シリーズを評価する読み取りは呼ばない。
func TestReservationSchedule_MatchesLegacyProjection(t *testing.T) {
	pool := testutil.SetupDB(t)
	ctx := context.Background()
	legacySrv := api.NewTestServer(t, pool)
	scheduleSrv := api.NewTestServer(t, pool, func(c *api.RouterConfig) {
		c.ReservationStore = seriesFreeReservations{Reservations: pgstoretest.Reservations(pool), t: t}
	})
	ids := seedCompactReservations(t, pool, ctx)

	legacy := api.GetJSON[[]api.Reservation](t, legacySrv.URL+"/api/reservations")
	if len(legacy) != len(ids) {
		t.Fatalf("legacy list = %d rows, want %d", len(legacy), len(ids))
	}
	states := map[api.ReservationState]bool{}
	sources := map[api.ReservationSource]bool{}
	skips := map[bool]bool{}
	ruleIDs := map[bool]bool{}
	for _, r := range legacy {
		states[r.State], sources[r.Source], skips[r.Skip], ruleIDs[r.RuleId != nil] = true, true, true, true
	}
	if len(states) != 3 || len(sources) != 2 || len(skips) != 2 {
		t.Fatalf("fixture covers states=%v sources=%v skips=%v, want every state, source and skip value", states, sources, skips)
	}

	want := make([]api.ReservationScheduleItem, 0, len(legacy))
	for _, r := range legacy {
		want = append(want, scheduleFromLegacy(r))
	}
	got := api.GetJSON[[]api.ReservationScheduleItem](t, scheduleSrv.URL+"/api/reservations/schedule")
	sortScheduleItems(want)
	sortScheduleItems(got)
	if !reflect.DeepEqual(got, want) {
		gotJSON, _ := json.MarshalIndent(got, "", " ")
		wantJSON, _ := json.MarshalIndent(want, "", " ")
		t.Fatalf("schedule differs from the legacy projection\ngot:  %s\nwant: %s", gotJSON, wantJSON)
	}
}

// schedule は実効シリーズや上書きを null で埋めず、項目ごと持たない。
// 空の予約一覧も null ではなく空の配列で返す。
func TestReservationSchedule_OmitsSeriesAndDetailFields(t *testing.T) {
	pool := testutil.SetupDB(t)
	ctx := context.Background()
	srv := api.NewTestServer(t, pool)

	if body := getScheduleBody(t, srv.URL+"/api/reservations/schedule"); string(body) != "[]\n" && string(body) != "[]" {
		t.Fatalf("empty schedule body = %q, want []", body)
	}

	seedCompactReservations(t, pool, ctx)
	var rows []map[string]json.RawMessage
	if err := json.Unmarshal(getScheduleBody(t, srv.URL+"/api/reservations/schedule"), &rows); err != nil {
		t.Fatalf("decoding schedule: %v", err)
	}
	allowed := []string{"site", "programId", "source", "ruleId", "state", "title", "serviceName", "channelType", "startAt", "durationMs", "skip", "dedupMatchRecordingId"}
	for _, row := range rows {
		for key := range row {
			if !slices.Contains(allowed, key) {
				t.Errorf("schedule row has key %q, want only %v", key, allowed)
			}
		}
	}
}

func getScheduleBody(t *testing.T, url string) []byte {
	t.Helper()
	resp, err := http.Get(url)
	if err != nil {
		t.Fatalf("GET %s: %v", url, err)
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET %s status = %d, want 200", url, resp.StatusCode)
	}
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("reading %s: %v", url, err)
	}
	return body
}
