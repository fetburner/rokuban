package api

import (
	"context"
	"fmt"
	"net/http"
	"testing"
	"time"

	"github.com/fetburner/rokuban/internal/db/dbtest"
	"github.com/fetburner/rokuban/internal/testutil"
)

// TestRecordingsHLSPlayback は media.playbackUrl が入力（原本か temp）と世代から決まり、
// 入力が無いときだけ nil になることを見る。hlsPlayback は録画 HLS を廃止したので常に空。
func TestRecordingsHLSPlayback(t *testing.T) {
	pool := testutil.SetupDB(t)
	srv := NewTestServer(t, pool, func(c *RouterConfig) {})
	for _, tc := range []struct {
		name, asset, status, removal string
		generation                   *int64
		progress                     bool
		wantGen                      int64
		playable                     bool
	}{
		{name: "legacy original", asset: "active", playable: true},
		{name: "recording with committed original", status: "recording", asset: "active", generation: new(int64(37)), wantGen: 37, playable: true},
		{name: "original generation", asset: "active", generation: new(int64(37)), wantGen: 37, playable: true},
		{name: "original wins over temp", asset: "active", generation: new(int64(37)), progress: true, wantGen: 37, playable: true},
		{name: "legacy original wins over temp", asset: "active", progress: true, playable: true},
		{name: "recording temp", status: "recording", progress: true, wantGen: 91, playable: true},
		{name: "finished temp", progress: true, wantGen: 91, playable: true},
		{name: "before ingest", status: "recording"},
		{name: "encoded only", asset: "encoded"},
		{name: "deleting original", asset: "deleting"},
		{name: "deleted original", asset: "deleted"},
		{name: "inactive original with temp", asset: "deleting", progress: true, wantGen: 91, playable: true},
		{name: "trash original", asset: "active", removal: "deleted_at"},
		{name: "trash temp", progress: true, removal: "deleted_at"},
		{name: "purged", asset: "active", progress: true, removal: "purged_at"},
		{name: "superseded", asset: "active", progress: true, removal: "superseded_at"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			id := dbtest.Recording(t, pool, func(p *dbtest.RecordingParams) {
				if tc.status != "" {
					p.Status = tc.status
				}
			})
			if tc.asset == "encoded" {
				dbtest.MediaAsset(t, pool, id, func(p *dbtest.MediaAssetParams) { p.Kind = "encoded"; p.Profile = new("hd") })
			} else if tc.asset != "" {
				asset := seedIngested(t, pool, id, 123, nil)
				dbtest.SetMediaAssetState(t, pool, asset, tc.asset)
				if _, err := pool.Exec(context.Background(), `UPDATE media_assets SET ingest_generation=$2 WHERE id=$1`, asset, tc.generation); err != nil {
					t.Fatal(err)
				}
			}
			if tc.progress {
				seedIngestProgress(t, pool, id, 123, nil, time.Now())
				if _, err := pool.Exec(context.Background(), `UPDATE recording_ingest_progress SET temp_generation=91, temp_store='test-store' WHERE recording_id=$1`, id); err != nil {
					t.Fatal(err)
				}
			}
			if tc.removal == "purged_at" {
				if _, err := pool.Exec(context.Background(), `UPDATE recordings SET deleted_at=now() WHERE id=$1`, id); err != nil {
					t.Fatal(err)
				}
			}
			if tc.removal != "" {
				if _, err := pool.Exec(context.Background(), `UPDATE recordings SET `+tc.removal+`=now() WHERE id=$1`, id); err != nil {
					t.Fatal(err)
				}
			}
			hidden := tc.removal == "purged_at"
			var detail Recording
			detailURL := fmt.Sprintf("%s/api/recordings/%d", srv.URL, id)
			if hidden {
				if status := GetStatus(t, detailURL); status != http.StatusNotFound {
					t.Fatalf("detail status=%d, want 404", status)
				}
			} else {
				detail = GetJSON[Recording](t, detailURL)
				if len(detail.HlsPlayback) != 0 {
					t.Errorf("detail hlsPlayback=%#v, want none", detail.HlsPlayback)
				}
				wantPlayback := ""
				if tc.playable {
					wantPlayback = fmt.Sprintf("/api/media/stores/%s/recordings/%d/ts/v%d", dbtest.StoreName, id, tc.wantGen)
				}
				got := ""
				if detail.Media.PlaybackUrl != nil {
					got = *detail.Media.PlaybackUrl
				}
				if got != wantPlayback {
					t.Errorf("detail media.playbackUrl=%q, want %q", got, wantPlayback)
				}
			}
			var list []Recording
			listURL := srv.URL + "/api/recordings"
			if tc.removal == "deleted_at" || tc.removal == "purged_at" {
				listURL += "?trash=true"
			}
			list = GetJSON[[]Recording](t, listURL)
			found := false
			for _, rec := range list {
				if rec.Id == id {
					found = true
					if len(rec.HlsPlayback) != 0 {
						t.Errorf("list hlsPlayback=%#v, want none", rec.HlsPlayback)
					}
				}
			}
			if found == hidden {
				t.Errorf("list contains recording=%t, hidden=%t", found, hidden)
			}
		})
	}
}
