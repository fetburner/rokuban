package api

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"runtime"
	"slices"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fetburner/rokuban/internal/capacity"
	"github.com/fetburner/rokuban/internal/store"
	"github.com/fetburner/rokuban/internal/store/pgstore"
	"github.com/fetburner/rokuban/internal/store/pgstore/pgstoretest"
	"github.com/fetburner/rokuban/internal/testutil"
)

// TestReservationViewCheck は B 案の試作が全件 API と同じ集合・件数を返すかを、
// 計測と同じ fixture で確かめ、サーバー内の処理ごとの時間と確保量を測る。
func TestReservationViewCheck(t *testing.T) {
	if os.Getenv("ROKUBAN_RESERVATION_VIEW_CHECK") == "" {
		t.Skip("ROKUBAN_RESERVATION_VIEW_CHECK not set")
	}
	pool := testutil.SetupDB(t)
	updateSite, updateProgram := seedReservationPagingBenchmark(t, pool)
	server := NewTestServer(t, pool)
	b := reservationPagingBenchmark{pool: pool, baseURL: server.URL, client: server.Client()}

	getJSON := func(path string, into any) int {
		t.Helper()
		got, err := b.fetch(path)
		if err != nil {
			t.Fatal(err)
		}
		if got.code == http.StatusOK {
			if err := json.Unmarshal(got.body, into); err != nil {
				t.Fatal(err)
			}
		}
		return got.code
	}
	traverse := func(first string) (ReservationView, []Reservation, []ReservationViewGroup, int) {
		t.Helper()
		var head ReservationView
		if code := getJSON(first, &head); code != http.StatusOK {
			t.Fatalf("first page %d", code)
		}
		items, groups, pages := head.Items, head.Groups, 1
		next := head.NextCursor
		for next != nil {
			var page ReservationView
			if code := getJSON("/api/reservations/view?cursor="+url.QueryEscape(*next), &page); code != http.StatusOK {
				t.Fatalf("continuation %d", code)
			}
			if page.Summary != nil {
				t.Fatal("continuation repeated the summary")
			}
			items, groups = append(items, page.Items...), append(groups, page.Groups...)
			next = page.NextCursor
			pages++
		}
		return head, items, groups, pages
	}
	key := func(site string, id int64) string { return fmt.Sprintf("%s:%d", site, id) }

	var legacy []Reservation
	if code := getJSON("/api/reservations", &legacy); code != http.StatusOK {
		t.Fatalf("legacy %d", code)
	}
	var overages []CapacityOverage
	if code := getJSON("/api/capacity/overages?start=2000-01-01T00:00:00Z&end=2100-01-01T00:00:00Z", &overages); code != http.StatusOK {
		t.Fatalf("overages %d", code)
	}
	// 要確認の独立な判定: web の reservationVerdict と同じ優先順を、全件 API と容量 API から線形に求める。
	needsAttention := func(r Reservation) bool {
		if r.State == ReservationStateOrphaned {
			return true
		}
		if r.Skip {
			return false
		}
		end := r.StartAt.Add(time.Duration(r.DurationMs) * time.Millisecond)
		for _, o := range overages {
			if o.Site == r.Site && o.StartAt.Before(end) && o.EndAt.After(r.StartAt) {
				return true
			}
		}
		return false
	}
	var wantAll, wantAttention []string
	for _, r := range legacy {
		wantAll = append(wantAll, key(r.Site, r.ProgramId))
		if needsAttention(r) {
			wantAttention = append(wantAttention, key(r.Site, r.ProgramId))
		}
	}
	slices.Sort(wantAll)
	slices.Sort(wantAttention)
	t.Logf("fixture: reservations=%d attention=%d overages=%d", len(legacy), len(wantAttention), len(overages))
	if len(wantAttention) == 0 || len(wantAttention) == len(wantAll) || len(overages) == 0 {
		t.Fatalf("fixture does not exercise attention: %d of %d, overages %d", len(wantAttention), len(wantAll), len(overages))
	}

	collect := func(items []Reservation) []string {
		var got []string
		seen := map[string]bool{}
		for i, r := range items {
			k := key(r.Site, r.ProgramId)
			if seen[k] {
				t.Fatalf("duplicate %s", k)
			}
			seen[k] = true
			if i > 0 && r.StartAt.Before(items[i-1].StartAt) {
				t.Fatalf("out of order at %d", i)
			}
			got = append(got, k)
		}
		slices.Sort(got)
		return got
	}

	head, items, _, pages := traverse("/api/reservations/view?grouping=time&tz=Asia/Tokyo")
	if !slices.Equal(collect(items), wantAll) {
		t.Fatal("time pages differ from the legacy set")
	}
	var days int64
	for _, d := range head.Summary.Days {
		days += d.Count
	}
	if head.Summary.AllCount != int64(len(wantAll)) || days != int64(len(wantAll)) ||
		head.Summary.Attention.Count != int64(len(wantAttention)) || head.Summary.Attention.Status != Ok {
		t.Fatalf("summary all=%d days=%d attention=%d/%s, want %d/%d",
			head.Summary.AllCount, days, head.Summary.Attention.Count, head.Summary.Attention.Status, len(wantAll), len(wantAttention))
	}
	t.Logf("time: pages=%d days=%d attention=%d", pages, len(head.Summary.Days), head.Summary.Attention.Count)

	_, attentionItems, _, attentionPages := traverse("/api/reservations/view?grouping=time&tz=Asia/Tokyo&only=attention")
	if !slices.Equal(collect(attentionItems), wantAttention) {
		t.Fatal("attention pages differ from the independent attention set")
	}
	t.Logf("attention: pages=%d", attentionPages)

	// シリーズ: 全件 API の series でまとめた件数と一致するか。
	wantGroups := map[string]int64{}
	for _, r := range legacy {
		if r.Series == nil {
			wantGroups[fmt.Sprintf("reservation:%s:%d", r.Site, r.ProgramId)]++
		} else {
			wantGroups["series:"+*r.Series]++
		}
	}
	seriesHead, _, groups, seriesPages := traverse("/api/reservations/view?grouping=series&tz=Asia/Tokyo")
	gotGroups := map[string]int64{}
	for _, g := range groups {
		gotGroups[g.Key] = g.Count
	}
	if len(gotGroups) != len(wantGroups) || *seriesHead.Summary.GroupCount != int64(len(wantGroups)) {
		t.Fatalf("groups %d (summary %d), want %d", len(gotGroups), *seriesHead.Summary.GroupCount, len(wantGroups))
	}
	for k, n := range wantGroups {
		if gotGroups[k] != n {
			t.Fatalf("group %s count %d, want %d", k, gotGroups[k], n)
		}
	}
	var firstSeries ReservationViewGroup
	for _, g := range groups {
		if g.Series != nil {
			firstSeries = g
			break
		}
	}
	_, episodes, _, _ := traverse("/api/reservations/view?grouping=series&tz=Asia/Tokyo&group=" + url.QueryEscape(firstSeries.Key))
	if int64(len(episodes)) != firstSeries.Count {
		t.Fatalf("episodes %d, want %d", len(episodes), firstSeries.Count)
	}
	for _, e := range episodes {
		if e.Series == nil || *e.Series != *firstSeries.Series {
			t.Fatalf("episode %d has series %v", e.ProgramId, e.Series)
		}
	}
	t.Logf("series: pages=%d groups=%d first=%s episodes=%d", seriesPages, len(groups), firstSeries.Key, len(episodes))

	// 予約の時刻が変わったら続きは 409。
	var page ReservationView
	getJSON("/api/reservations/view?grouping=time&tz=Asia/Tokyo", &page)
	if _, err := pool.Exec(t.Context(), `UPDATE program_snapshots SET start_at = start_at + interval '1 millisecond'
WHERE site = $1 AND program_id = $2`, updateSite, updateProgram); err != nil {
		t.Fatal(err)
	}
	got, err := b.fetch("/api/reservations/view?cursor=" + url.QueryEscape(*page.NextCursor))
	if err != nil {
		t.Fatal(err)
	}
	if got.code != http.StatusConflict {
		t.Fatalf("stale continuation %d", got.code)
	}

	measureReservationViewPhases(t, pool)
}

// measureReservationViewPhases はサーバー内の段階ごとに時間と Go の確保量を測る（GOMAXPROCS は呼び出し側で固定）。
func measureReservationViewPhases(t *testing.T, p *pgxpool.Pool) {
	t.Helper()
	ctx := t.Context()
	reservations := pgstore.NewReservations(p)
	capacityStore := pgstoretest.Tuners(p)
	handler := &Server{reservationStore: reservations, capacityStore: capacityStore}
	loc, err := time.LoadLocation("Asia/Tokyo")
	if err != nil {
		t.Fatal(err)
	}
	const runs, warmup = 40, 8
	measure := func(name string, f func()) {
		var samples []time.Duration
		var before, after runtime.MemStats
		for i := range runs + warmup {
			if i == warmup {
				runtime.GC()
				runtime.ReadMemStats(&before)
			}
			start := time.Now()
			f()
			if i >= warmup {
				samples = append(samples, time.Since(start))
			}
		}
		runtime.ReadMemStats(&after)
		slices.Sort(samples)
		t.Logf("[phase] %-34s p50=%8s max=%8s bytes/op=%9d allocs/op=%6d", name, samples[len(samples)/2].Round(time.Microsecond),
			samples[len(samples)-1].Round(time.Microsecond), (after.TotalAlloc-before.TotalAlloc)/runs, (after.Mallocs-before.Mallocs)/runs)
	}
	var overages []capacity.Overage
	measure("capacity.LoadAllSites", func() {
		overages, err = capacity.LoadAllSites(ctx, capacityStore)
		if err != nil {
			t.Fatal(err)
		}
	})
	for _, grouping := range []store.ReservationPageGrouping{store.ReservationPageGroupingTime, store.ReservationPageGroupingSeries} {
		params := reservationViewParams{Grouping: string(grouping), TZ: "Asia/Tokyo", Limit: 200}
		var members []store.ReservationPageMember
		measure("index read ("+string(grouping)+")", func() {
			members, _, err = reservations.ReadReservationView(ctx, grouping, func([]store.ReservationPageMember) ([]store.ReservationPageKey, error) {
				return nil, nil
			})
			if err != nil {
				t.Fatal(err)
			}
		})
		var result viewResult
		measure("aggregate in Go ("+string(grouping)+")", func() {
			result = computeReservationView(members, overages, true, params, loc, 0, true)
		})
		measure("revision hash only", func() { _ = reservationViewRevision(members, overages, true) })
		if grouping == store.ReservationPageGroupingTime {
			measure("index + details by 200 keys", func() {
				_, _, err = reservations.ReadReservationView(ctx, grouping, func([]store.ReservationPageMember) ([]store.ReservationPageKey, error) {
					return result.pageKeys, nil
				})
				if err != nil {
					t.Fatal(err)
				}
			})
		}
		mode := ListReservationViewParamsGrouping(grouping)
		tz := "Asia/Tokyo"
		answer, err := handler.ListReservationView(ctx, ListReservationViewRequestObject{Params: ListReservationViewParams{Grouping: &mode, Tz: &tz}})
		if err != nil {
			t.Fatal(err)
		}
		measure("JSON encode first page ("+string(grouping)+")", func() {
			if err := answer.VisitListReservationViewResponse(httptest.NewRecorder()); err != nil {
				t.Fatal(err)
			}
		})
	}
}
