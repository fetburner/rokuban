package api

import (
	"context"
	"fmt"
	"net/http"
	"reflect"
	"testing"
	"time"

	"github.com/fetburner/rokuban/internal/db/dbtest"
	"github.com/fetburner/rokuban/internal/originalformat"
	"github.com/fetburner/rokuban/internal/store"
	"github.com/fetburner/rokuban/internal/testutil"
)

// TestRecordingsPlaybackURL は、録画の再生入力（原本か ingest temp）を指す media.playbackUrl を
// API が返すこと、取り消し・失敗・削除の行では返さないことを固定する。
// 壊し方: recordingPlaybackInput の HasAbnormallyEndedRecord の判定を外すと、canceled / failed の行が落ちる。
func TestRecordingsPlaybackURL(t *testing.T) {
	t.Parallel()
	pool := testutil.SetupDB(t)
	srv := NewTestServer(t, pool)
	for _, tc := range []struct {
		name, asset, status, removal string
		generation                   *int64
		progress                     bool
		recordSync                   string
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
		// 進捗行は worker の後始末が失敗すると残る。取り消し・失敗の録画は入力として指さない。
		{name: "canceled record with leftover temp", progress: true, recordSync: "canceled"},
		{name: "failed record with leftover temp", progress: true, recordSync: "failed"},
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
			if tc.recordSync != "" {
				seedRecordSync(t, pool, id, fmt.Sprintf("rec-%d-%s", id, tc.recordSync), tc.recordSync, nil)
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
			var wantPlaybackURL *string
			if tc.playable {
				value := fmt.Sprintf("/api/media/stores/%s/recordings/%d/ts/v%d", dbtest.StoreName, id, tc.wantGen)
				wantPlaybackURL = &value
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
				if !reflect.DeepEqual(detail.Media.PlaybackUrl, wantPlaybackURL) {
					t.Errorf("detail media.playbackUrl=%#v, want %#v", detail.Media.PlaybackUrl, wantPlaybackURL)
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
					if !reflect.DeepEqual(rec.Media.PlaybackUrl, wantPlaybackURL) {
						t.Errorf("list media.playbackUrl=%#v, want %#v", rec.Media.PlaybackUrl, wantPlaybackURL)
					}
				}
			}
			if found == hidden {
				t.Errorf("list contains recording=%t, hidden=%t", found, hidden)
			}
		})
	}
}

// TestRecordingPlaybackURLFollowsFormatPlayback は、再生入力の形式がブラウザの放送 TS 再生に
// 対応しないとき playbackUrl を返さないことを固定する。web は playbackUrl があれば TS の
// プレイヤーを作るので、未対応の形式で URL を返すと TS として demux させてしまう。
// 壊し方: recordingPlaybackURL の Playback の判定を外すと、第二形式の行で URL が返って落ちる。
func TestRecordingPlaybackURLFollowsFormatPlayback(t *testing.T) {
	t.Parallel()
	storeName := "local"
	generation := int64(37)
	row := store.RecordingQueryRow{
		RecordingBase:   store.RecordingBase{ID: 42},
		RecordingMedia:  &store.RecordingMedia{PlaybackStore: &storeName, PlaybackGeneration: &generation},
		RecordingIngest: &store.RecordingIngest{},
	}

	got := recordingPlaybackURL(row, originalformat.Committed)
	want := "/api/media/stores/local/recordings/42/ts/v37"
	if got == nil || *got != want {
		t.Fatalf("committed format playbackUrl=%v, want %q", got, want)
	}
	for _, format := range []originalformat.Format{"", "x-rokuban-test-second"} {
		if got := recordingPlaybackURL(row, format); got != nil {
			t.Errorf("format %q playbackUrl=%q, want nil", format, *got)
		}
	}
}

// 字幕の URL は、同じ世代の字幕の行がある版だけに付く。
func TestRecordingSubtitlesURLOnlyWithSubtitleAsset(t *testing.T) {
	t.Parallel()
	pool := testutil.SetupDB(t)
	srv := NewTestServer(t, pool)
	id := dbtest.Recording(t, pool)
	seedIngested(t, pool, id, 123, nil)
	for _, asset := range []struct{ kind, profile string }{
		{store.AssetKindEncoded, "captioned"},
		{store.AssetKindSubtitle, "captioned"},
		{store.AssetKindEncoded, "plain"},
	} {
		dbtest.MediaAsset(t, pool, id, func(p *dbtest.MediaAssetParams) {
			p.Kind, p.Profile = asset.kind, &asset.profile
		})
	}

	detail := GetJSON[Recording](t, fmt.Sprintf("%s/api/recordings/%d", srv.URL, id))
	got := map[string]bool{}
	for _, version := range detail.Media.Encoded {
		got[version.Profile] = version.SubtitlesUrl != nil
	}
	if want := map[string]bool{"captioned": true, "plain": false}; !reflect.DeepEqual(got, want) {
		t.Errorf("profiles with subtitlesUrl = %v, want %v", got, want)
	}
}
