package api_test

import (
	"context"
	"net/http"
	"net/url"
	"testing"
	"time"

	"github.com/fetburner/rokuban/internal/api"
	"github.com/fetburner/rokuban/internal/db/dbtest"
	"github.com/fetburner/rokuban/internal/testutil"
)

func TestReservationPages_HTTPContract(t *testing.T) {
	pool := testutil.SetupDB(t)
	ctx := context.Background()
	srv := api.NewTestServer(t, pool)
	start := time.Date(2032, time.June, 4, 9, 0, 0, 0, time.UTC)
	const firstID int64 = 732410000000001
	const secondID int64 = 732410000000002
	const thirdID int64 = 732410000000003
	for _, id := range []int64{firstID, secondID, thirdID} {
		dbtest.ProgramSnapshot(t, pool, id, func(p *dbtest.ProgramSnapshotParams) {
			p.StartAt = start
		})
		if _, err := pool.Exec(ctx, `INSERT INTO reservations (site, program_id) VALUES ('default', $1)`, id); err != nil {
			t.Fatalf("inserting reservation %d: %v", id, err)
		}
	}

	first := api.GetJSON[api.ReservationPage](t, srv.URL+"/api/reservations/pages?limit=1&grouping=time")
	if len(first.Items) != 1 || first.Summary == nil || first.Summary.TotalCount != 3 ||
		len(first.Summary.Members) != 3 || first.Summary.SeriesClassified || first.NextCursor == nil {
		t.Fatalf("first page = %+v, want one item, full unclassified summary, and cursor", first)
	}
	if first.Items[0].ProgramId != firstID || first.Items[0].Series != nil {
		t.Fatalf("first item = %+v, want first program ID at the tied start time and unresolved series", first.Items[0])
	}
	if first.Summary.CapacityWindowStart == nil || first.Summary.CapacityWindowEnd == nil ||
		!first.Summary.CapacityWindowStart.Equal(start) || !first.Summary.CapacityWindowEnd.Equal(start.Add(30*time.Minute)) {
		t.Fatalf("capacity window = %v..%v, want %v..%v", first.Summary.CapacityWindowStart,
			first.Summary.CapacityWindowEnd, start, start.Add(30*time.Minute))
	}

	// The continuation inherits grouping and limit when those query parameters are omitted.
	second := api.GetJSON[api.ReservationPage](t, srv.URL+"/api/reservations/pages?cursor="+url.QueryEscape(*first.NextCursor))
	if len(second.Items) != 1 || second.Items[0].ProgramId != secondID || second.Summary != nil {
		t.Fatalf("second page = %+v, want next item without repeated summary", second)
	}
	conflictURL := srv.URL + "/api/reservations/pages?cursor=" + url.QueryEscape(*first.NextCursor) + "&grouping=series"
	if got := api.GetStatus(t, conflictURL); got != http.StatusBadRequest {
		t.Fatalf("conflicting grouping status = %d, want 400", got)
	}

	if _, err := pool.Exec(ctx, `UPDATE program_snapshots SET title = 'changed after first page' WHERE site = 'default' AND program_id = $1`, thirdID); err != nil {
		t.Fatalf("changing reservation index input: %v", err)
	}
	staleURL := srv.URL + "/api/reservations/pages?cursor=" + url.QueryEscape(*first.NextCursor)
	if got := api.GetStatus(t, staleURL); got != http.StatusConflict {
		t.Fatalf("stale continuation status = %d, want 409", got)
	}

	legacy := api.GetJSON[[]api.Reservation](t, srv.URL+"/api/reservations")
	if len(legacy) != 3 {
		t.Fatalf("legacy GET /api/reservations returned %d rows, want full list of 3", len(legacy))
	}
}

func TestReservationPages_InvalidLimitAndMalformedCursor(t *testing.T) {
	pool := testutil.SetupDB(t)
	srv := api.NewTestServer(t, pool)
	for _, tc := range []struct {
		path string
		want int
	}{
		{path: "/api/reservations/pages?limit=201", want: http.StatusBadRequest},
		{path: "/api/reservations/pages?cursor=not-a-cursor", want: http.StatusBadRequest},
	} {
		if got := api.GetStatus(t, srv.URL+tc.path); got != tc.want {
			t.Errorf("GET %s status = %d, want %d", tc.path, got, tc.want)
		}
	}
}

func TestReservationPages_TimeGroupingOmitsSeriesClassification(t *testing.T) {
	pool := testutil.SetupDB(t)
	ctx := context.Background()
	srv := api.NewTestServer(t, pool)
	const programID int64 = 732410000000010
	const secondProgramID int64 = 732410000000011
	dbtest.ProgramSnapshot(t, pool, programID, func(p *dbtest.ProgramSnapshotParams) {
		p.Title = "アニメ　作品X　第1話"
		p.StartAt = time.Now().UTC().Add(24 * time.Hour)
	})
	dbtest.ProgramSnapshot(t, pool, secondProgramID, func(p *dbtest.ProgramSnapshotParams) {
		p.Title = "アニメ　作品X　第2話"
		p.StartAt = time.Now().UTC().Add(25 * time.Hour)
	})
	insertProgramFixture(t, pool, ctx, programID, 32736, 1024)
	insertProgramFixture(t, pool, ctx, secondProgramID, 32736, 1024)
	if _, err := pool.Exec(ctx, `UPDATE epg_programs SET name = $1 WHERE site = 'default' AND program_id = $2`,
		"アニメ　作品X　第1話", programID); err != nil {
		t.Fatalf("updating EPG program title: %v", err)
	}
	if _, err := pool.Exec(ctx, `UPDATE epg_programs SET name = $1 WHERE site = 'default' AND program_id = $2`,
		"アニメ　作品X　第2話", secondProgramID); err != nil {
		t.Fatalf("updating second EPG program title: %v", err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO reservations (site, program_id) VALUES ('default', $1), ('default', $2)`, programID, secondProgramID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO label_rules (key, value, keyword, priority) VALUES ('series', $1, $2, 1)`, "grouped", "作品X"); err != nil {
		t.Fatalf("creating series rule: %v", err)
	}
	timePage := api.GetJSON[api.ReservationPage](t, srv.URL+"/api/reservations/pages?grouping=time&limit=1")
	if timePage.Summary == nil || timePage.Summary.SeriesClassified || timePage.Items[0].Series != nil || timePage.Summary.Members[0].Series != nil {
		t.Fatalf("time grouping unexpectedly classified series: %+v", timePage)
	}
	seriesURL := srv.URL + "/api/reservations/pages?grouping=series&limit=1"
	series := api.GetJSON[api.ReservationPage](t, seriesURL)
	if series.Summary == nil || !series.Summary.SeriesClassified || len(series.Items) != 1 || series.NextCursor == nil ||
		series.Items[0].Series == nil || *series.Items[0].Series != "grouped" ||
		series.Summary.Members[0].Series == nil || *series.Summary.Members[0].Series != "grouped" {
		t.Fatalf("series grouping = %+v, want classified details and summary with a continuation", series)
	}
	if _, err := pool.Exec(ctx, `UPDATE label_rules SET value = 'renamed' WHERE keyword = '作品X'`); err != nil {
		t.Fatalf("changing series rule result: %v", err)
	}
	staleURL := seriesURL + "&cursor=" + url.QueryEscape(*series.NextCursor)
	if got := api.GetStatus(t, staleURL); got != http.StatusConflict {
		t.Fatalf("series continuation after rule change status = %d, want 409", got)
	}
	freshSeries := api.GetJSON[api.ReservationPage](t, srv.URL+"/api/reservations/pages?grouping=series")
	if freshSeries.Summary == nil || len(freshSeries.Items) != 2 {
		t.Fatalf("fresh series page = %+v, want both rows", freshSeries)
	}
	for _, member := range freshSeries.Summary.Members {
		if member.Series == nil || *member.Series != "renamed" {
			t.Fatalf("fresh series member = %+v, want re-evaluated series", member)
		}
	}
}

func TestReservationPages_MutationsRejectOldCursorAndFreshPagesMatchLegacy(t *testing.T) {
	for _, mutation := range []string{"add", "delete", "move"} {
		t.Run(mutation, func(t *testing.T) {
			pool := testutil.SetupDB(t)
			ctx := context.Background()
			srv := api.NewTestServer(t, pool)
			base := time.Date(2032, time.June, 4, 9, 0, 0, 0, time.UTC)
			ids := []int64{732410000000021, 732410000000022, 732410000000023}
			for i, id := range ids {
				dbtest.ProgramSnapshot(t, pool, id, func(p *dbtest.ProgramSnapshotParams) {
					p.StartAt = base.Add(time.Duration(i+1) * time.Hour)
				})
				if _, err := pool.Exec(ctx, `INSERT INTO reservations (site, program_id) VALUES ('default', $1)`, id); err != nil {
					t.Fatalf("seeding reservation %d: %v", id, err)
				}
			}
			first := api.GetJSON[api.ReservationPage](t, srv.URL+"/api/reservations/pages?grouping=time&limit=2")
			if first.NextCursor == nil {
				t.Fatal("first page has no continuation")
			}

			switch mutation {
			case "add":
				newID := int64(732410000000024)
				dbtest.ProgramSnapshot(t, pool, newID, func(p *dbtest.ProgramSnapshotParams) {
					p.StartAt = base
				})
				if _, err := pool.Exec(ctx, `INSERT INTO reservations (site, program_id) VALUES ('default', $1)`, newID); err != nil {
					t.Fatalf("adding reservation: %v", err)
				}
			case "delete":
				if _, err := pool.Exec(ctx, `DELETE FROM reservations WHERE site = 'default' AND program_id = $1`, ids[2]); err != nil {
					t.Fatalf("deleting reservation: %v", err)
				}
			case "move":
				if _, err := pool.Exec(ctx, `UPDATE program_snapshots SET start_at = $1, updated_at = now() WHERE site = 'default' AND program_id = $2`, base, ids[2]); err != nil {
					t.Fatalf("moving reservation: %v", err)
				}
			}

			staleURL := srv.URL + "/api/reservations/pages?cursor=" + url.QueryEscape(*first.NextCursor)
			if got := api.GetStatus(t, staleURL); got != http.StatusConflict {
				t.Fatalf("old cursor status after %s = %d, want 409", mutation, got)
			}

			var pagedIDs []int64
			cursor := ""
			for {
				path := srv.URL + "/api/reservations/pages?grouping=time&limit=2"
				if cursor != "" {
					path += "&cursor=" + url.QueryEscape(cursor)
				}
				page := api.GetJSON[api.ReservationPage](t, path)
				for _, item := range page.Items {
					pagedIDs = append(pagedIDs, item.ProgramId)
				}
				if page.NextCursor == nil {
					break
				}
				cursor = *page.NextCursor
			}
			legacy := api.GetJSON[[]api.Reservation](t, srv.URL+"/api/reservations")
			if len(pagedIDs) != len(legacy) {
				t.Fatalf("fresh paged IDs = %v, legacy rows = %d", pagedIDs, len(legacy))
			}
			for i := range legacy {
				if pagedIDs[i] != legacy[i].ProgramId {
					t.Fatalf("fresh paged order = %v, legacy order = %v", pagedIDs, reservationIDs(legacy))
				}
			}
		})
	}
}

func reservationIDs(rows []api.Reservation) []int64 {
	ids := make([]int64, 0, len(rows))
	for _, row := range rows {
		ids = append(ids, row.ProgramId)
	}
	return ids
}
