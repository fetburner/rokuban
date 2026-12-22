package api

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"reflect"
	"slices"
	"testing"
	"time"

	"github.com/fetburner/rokuban/internal/db/dbtest"
	"github.com/fetburner/rokuban/internal/testutil"
)

// recordingTimelineKeys は時間軸の項目が持ちうる JSON のキー。dropSummary は計測済みの行だけ。
var recordingTimelineKeys = []string{"channelType", "dropSummary", "durationMs", "id", "site", "startAt", "status", "title"}

// timelineItemFromRecording は一覧の 1 件から、時間軸が同じ録画について返すべき項目を作る。
func timelineItemFromRecording(r Recording) RecordingTimelineItem {
	return RecordingTimelineItem{
		Id:          r.Id,
		Site:        r.Site,
		ChannelType: RecordingTimelineItemChannelType(r.ChannelType),
		Title:       r.Title,
		StartAt:     r.StartAt,
		DurationMs:  r.DurationMs,
		Status:      RecordingTimelineItemStatus(r.Status),
		DropSummary: r.DropSummary,
	}
}

// getTimelineRaw は時間軸を GET し、項目ごとの JSON のキーを返す（省略の契約を型を通さずに見る）。
func getTimelineRaw(t *testing.T, rawURL string) []map[string]json.RawMessage {
	t.Helper()
	resp, err := http.Get(rawURL)
	if err != nil {
		t.Fatalf("GET %s: %v", rawURL, err)
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET %s: status = %d, want 200", rawURL, resp.StatusCode)
	}
	var out []map[string]json.RawMessage
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		t.Fatalf("decoding GET %s: %v", rawURL, err)
	}
	return out
}

// 時間軸は一覧と同じ絞り込み・並びで、同じ録画の同名の項目を同じ値で返す。
// 項目は時間軸が描くものだけで、dropSummary は一覧と同じく計測済みの行にだけ付く。
func TestListRecordingTimeline_MatchesListFields(t *testing.T) {
	t.Parallel()
	pool := testutil.SetupDB(t)
	srv := NewTestServer(t, pool)
	ctx := context.Background()

	base := time.Now().Truncate(time.Second)
	measured := dbtest.Recording(t, pool, func(p *dbtest.RecordingParams) {
		p.Title, p.ProgramStartAt, p.Status, p.EventID = "計測済み", base.Add(-2*time.Hour), "finished", 801
		p.Site, p.ChannelType = "sub", "BS"
	})
	seedIngested(t, pool, measured, 1000, map[int32][4]int64{0x100: {500, 2, 1, 0}, 0x110: {300, 0, 0, 5}})
	unmeasured := dbtest.Recording(t, pool, func(p *dbtest.RecordingParams) {
		p.Title, p.ProgramStartAt, p.Status, p.EventID = "未計測", base.Add(-time.Hour), "finished", 802
	})
	unmeasuredAsset := seedIngested(t, pool, unmeasured, 2000, map[int32][4]int64{0x100: {800, 1, 0, 0}})
	if _, err := pool.Exec(ctx, `DELETE FROM media_asset_inspections WHERE media_asset_id = $1`, unmeasuredAsset); err != nil {
		t.Fatalf("deleting TS scan marker: %v", err)
	}
	dbtest.Recording(t, pool, func(p *dbtest.RecordingParams) {
		p.Title, p.ProgramStartAt, p.Status, p.EventID = "窓より前", base.Add(-30*time.Hour), "finished", 803
	})
	dbtest.Recording(t, pool, func(p *dbtest.RecordingParams) {
		p.Title, p.ProgramStartAt, p.Status, p.EventID = "録画中", base.Add(-10*time.Minute), "recording", 804
	})
	superseded := dbtest.Recording(t, pool, func(p *dbtest.RecordingParams) {
		p.Title, p.ProgramStartAt, p.Status, p.EventID = "置き換え済みの失敗", base.Add(-3*time.Hour), "failed", 805
	})
	if n := dbtest.SupersedeFailedRecording(t, pool, superseded); n != 1 {
		t.Fatalf("SupersedeFailedRecording: rows=%d, want 1", n)
	}
	dbtest.Recording(t, pool, func(p *dbtest.RecordingParams) {
		p.Title, p.ProgramStartAt, p.Status, p.EventID = "生きた失敗", base.Add(-4*time.Hour), "failed", 806
	})

	window := url.Values{
		"from": {base.Add(-24 * time.Hour).UTC().Format(time.RFC3339)},
		"to":   {base.Add(24 * time.Hour).UTC().Format(time.RFC3339)},
	}
	cases := []struct {
		status string
		query  url.Values
		want   []string
	}{
		{"finished", window, []string{"未計測", "計測済み"}},
		{"finished", url.Values{}, []string{"未計測", "計測済み", "窓より前"}},
		{"recording", url.Values{}, []string{"録画中"}},
		{"failed", window, []string{"生きた失敗"}},
	}
	for _, tc := range cases {
		t.Run(fmt.Sprintf("%s?%s", tc.status, tc.query.Encode()), func(t *testing.T) {
			q := url.Values{"status": {tc.status}, "limit": {"200"}}
			for k, v := range tc.query {
				q[k] = v
			}
			list := GetJSON[[]Recording](t, srv.URL+"/api/recordings?"+q.Encode())
			timeline := GetJSON[[]RecordingTimelineItem](t, srv.URL+"/api/recordings/timeline?"+q.Encode())

			titles := make([]string, len(timeline))
			for i, item := range timeline {
				titles[i] = item.Title
			}
			if !slices.Equal(titles, tc.want) {
				t.Fatalf("timeline titles = %q, want %q", titles, tc.want)
			}
			// 件数が違うと、後ろの list[i] で index panic になり失敗の表示が分かりにくくなる
			if len(timeline) != len(list) {
				t.Fatalf("timeline has %d items, list has %d", len(timeline), len(list))
			}
			wantItems := make([]RecordingTimelineItem, len(list))
			for i, r := range list {
				wantItems[i] = timelineItemFromRecording(r)
			}
			if !reflect.DeepEqual(timeline, wantItems) {
				t.Errorf("timeline = %+v,\nwant the same fields as the list %+v", timeline, wantItems)
			}

			for i, raw := range getTimelineRaw(t, srv.URL+"/api/recordings/timeline?"+q.Encode()) {
				for key := range raw {
					if !slices.Contains(recordingTimelineKeys, key) {
						t.Errorf("item %d has key %q outside the timeline item", i, key)
					}
				}
				_, hasDrop := raw["dropSummary"]
				if wantDrop := list[i].DropSummary != nil; hasDrop != wantDrop {
					t.Errorf("item %d (%s): dropSummary present = %v, want %v", i, list[i].Title, hasDrop, wantDrop)
				}
			}
		})
	}

	// 計測済みの行は一覧と同じ集計（PID 横断の合計）を返す。
	timeline := GetJSON[[]RecordingTimelineItem](t, srv.URL+"/api/recordings/timeline?status=finished&"+window.Encode())
	if got := timeline[1]; got.DropSummary == nil || *got.DropSummary != (DropSummary{Packets: 800, Drops: 2, Errors: 1, Scrambled: 5}) {
		t.Errorf("measured dropSummary = %+v", got.DropSummary)
	}
	if got := timeline[1]; got.Site != "sub" || got.ChannelType != RecordingTimelineItemChannelTypeBS {
		t.Errorf("measured site/channelType = %q/%q, want sub/BS", got.Site, got.ChannelType)
	}
}

// 時間軸の引数は一覧と同じ検証を通る。status は必須で、時間軸が描く 3 種だけを受ける。
func TestListRecordingTimeline_RejectsInvalidParams(t *testing.T) {
	t.Parallel()
	pool := testutil.SetupDB(t)
	srv := NewTestServer(t, pool)

	for _, query := range []string{
		"",
		"status=canceled",
		"status=unknown",
		"status=finished&limit=0",
		"status=finished&limit=201",
		"status=finished&from=yesterday",
	} {
		if got := GetStatus(t, srv.URL+"/api/recordings/timeline?"+query); got != http.StatusBadRequest {
			t.Errorf("GET /api/recordings/timeline?%s: status = %d, want 400", query, got)
		}
	}
	for _, query := range []string{"status=finished", "status=finished&limit=200", "status=recording&limit=1"} {
		if got := GetStatus(t, srv.URL+"/api/recordings/timeline?"+query); got != http.StatusOK {
			t.Errorf("GET /api/recordings/timeline?%s: status = %d, want 200", query, got)
		}
	}
}
