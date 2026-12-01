package api

import (
	"context"
	"reflect"
	"strconv"
	"testing"

	"github.com/fetburner/rokuban/internal/store"
)

// intPtr は optional な height を組み立てるための小さなヘルパ。
func intPtr(v int) *int { return &v }

// TestListLiveProfiles は一覧が config の定義順に name と height を返すことを見る。
//
// **順序そのものが既定の根拠である**（先頭 = `?profile=` 省略時のプロファイル）ので、
// name の集合だけでなく並びまで固定する。height は表示用で、0 は
// 「スケールしない」を表す（値そのものが設定の写しであることも見る）。
func TestListLiveProfiles(t *testing.T) {
	srv := NewTestServer(t, nil, func(c *RouterConfig) {
		c.LiveProfiles = []LiveProfileSummary{
			{Name: "high", Height: intPtr(720)},
			{Name: "low", Height: intPtr(480)},
		}
	})

	body := GetJSON[[]LiveProfileSummary](t, srv.URL+"/api/live-profiles")
	// 並びは設定順（リテラルで書く。実装の定数と比較しない）。
	if len(body) != 2 {
		t.Fatalf("len = %d, want 2: %#v", len(body), body)
	}
	if body[0].Name != "high" || body[1].Name != "low" {
		t.Errorf("names = [%q, %q], want [high, low]", body[0].Name, body[1].Name)
	}
	if body[0].Height == nil || *body[0].Height != 720 {
		t.Errorf("height[0] = %v, want 720", body[0].Height)
	}
	if body[1].Height == nil || *body[1].Height != 480 {
		t.Errorf("height[1] = %v, want 480", body[1].Height)
	}
}

// TestListLiveProfiles_CopiedAtConstruction は RouterConfig.LiveProfiles を
// NewRouter の後で書き換えても、一覧と録画 HLS URL が同じ設定時点の順序と名前を使うことを見る。
// Height はポインタ先の値もコピーし、設定側の書き換えから応答を独立させる。
func TestListLiveProfiles_CopiedAtConstruction(t *testing.T) {
	highHeight, lowHeight := 720, 480
	profiles := []LiveProfileSummary{
		{Name: "high", Height: &highHeight},
		{Name: "low", Height: &lowHeight},
	}
	srv := NewTestServer(t, nil, func(c *RouterConfig) {
		c.LiveProfiles = profiles
		c.RecordingHLSEnabled = true
		c.RecordingQuery = liveProfileRecordingQuery{}
	})

	// NewRouter の後で、元のスライスの名前・順序・Height を書き換える。
	profiles[0].Name = "mutated-high"
	profiles[1].Name = "mutated-low"
	profiles[0], profiles[1] = profiles[1], profiles[0]
	highHeight = 1080

	gotProfiles := GetJSON[[]LiveProfileSummary](t, srv.URL+"/api/live-profiles")
	if len(gotProfiles) != 2 {
		t.Fatalf("live profiles = %+v, want 2 entries", gotProfiles)
	}
	if gotProfiles[0].Name != "high" || gotProfiles[1].Name != "low" {
		t.Errorf("live profile names = [%q, %q], want [high, low]", gotProfiles[0].Name, gotProfiles[1].Name)
	}
	if gotProfiles[0].Height == nil || *gotProfiles[0].Height != 720 {
		t.Errorf("live profile height[0] = %s, want 720", heightText(gotProfiles[0].Height))
	}
	if gotProfiles[1].Height == nil || *gotProfiles[1].Height != 480 {
		t.Errorf("live profile height[1] = %s, want 480", heightText(gotProfiles[1].Height))
	}

	recordings := GetJSON[[]Recording](t, srv.URL+"/api/recordings")
	if len(recordings) != 1 {
		t.Fatalf("recordings = %d, want 1", len(recordings))
	}
	wantPlayback := []RecordingHLSPlayback{
		{Profile: "high", MasterUrl: "/api/media/stores/archive/recordings/42/hls/v9/high/master.m3u8"},
		{Profile: "low", MasterUrl: "/api/media/stores/archive/recordings/42/hls/v9/low/master.m3u8"},
	}
	if !reflect.DeepEqual(recordings[0].HlsPlayback, wantPlayback) {
		t.Errorf("recording hlsPlayback = %#v, want %#v", recordings[0].HlsPlayback, wantPlayback)
	}
}

// heightText は height を失敗メッセージに出す形にする。nil のときは nil と出す。
func heightText(h *int) string {
	if h == nil {
		return "nil"
	}
	return strconv.Itoa(*h)
}

type liveProfileRecordingQuery struct{}

func (liveProfileRecordingQuery) List(_ context.Context, _ store.RecordingFilter) ([]store.RecordingQueryRow, error) {
	generation := int64(9)
	storeName := "archive"
	return []store.RecordingQueryRow{{ID: 42, HLSGeneration: &generation, HLSStore: &storeName}}, nil
}

func (liveProfileRecordingQuery) Get(_ context.Context, _ int64) (store.RecordingQueryRow, error) {
	return store.RecordingQueryRow{}, nil
}

func (liveProfileRecordingQuery) Shelves(_ context.Context, _ store.RecordingFilter) ([]store.RecordingShelf, error) {
	return nil, nil
}

// TestListLiveProfiles_EmptyWhenNotConfigured は未定義（`live.enabled: false` を含む）の
// ときの形を見る。**null ではなく空配列** --- フロントは length で「セレクタを出すか」を
// 決めるので、null は別の分岐を書かせる。
func TestListLiveProfiles_EmptyWhenNotConfigured(t *testing.T) {
	srv := NewTestServer(t, nil)

	body := GetJSON[[]LiveProfileSummary](t, srv.URL+"/api/live-profiles")
	if body == nil {
		t.Fatal("body is null, want empty array")
	}
	if len(body) != 0 {
		t.Errorf("len = %d, want 0", len(body))
	}
}

// TestListLiveProfiles_OmitsHeightWhenUnset は height 未設定（スケールしない）が
// 省略されることを見る。0 を詰めると「未設定」と「0」が公開面で潰れる。
func TestListLiveProfiles_OmitsHeightWhenUnset(t *testing.T) {
	srv := NewTestServer(t, nil, func(c *RouterConfig) {
		c.LiveProfiles = []LiveProfileSummary{{Name: "original"}}
	})

	body := GetJSON[[]LiveProfileSummary](t, srv.URL+"/api/live-profiles")
	if len(body) != 1 {
		t.Fatalf("len = %d, want 1", len(body))
	}
	if body[0].Height != nil {
		t.Errorf("height = %v, want omitted", *body[0].Height)
	}
}
