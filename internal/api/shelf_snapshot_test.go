package api

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"reflect"
	"testing"
	"time"

	"github.com/fetburner/rokuban/internal/store/pgstore"
	"github.com/fetburner/rokuban/internal/testutil"
)

// TestListRecordingShelves_SnapshotServesUnfilteredRequests は、写しを渡した API が、
// 絞り込みの無い棚を写しから返し、写しがまだ無ければ 503 と Retry-After を返すことを確かめる。
// 写しから返す棚は、写しを渡さない API（毎回の集計）と同じでなければならない。
func TestListRecordingShelves_SnapshotServesUnfilteredRequests(t *testing.T) {
	pool := testutil.SetupDB(t)
	snapshots := pgstore.NewShelfSnapshots(pool)
	withSnapshot := NewTestServer(t, pool, func(cfg *RouterConfig) { cfg.ShelfSnapshots = snapshots })
	exact := NewTestServer(t, pool)
	base := time.Now().Truncate(time.Second)

	seedPlayableRecording(t, pool, "アニメ　作品X　第1話", 1, base.Add(-time.Hour))
	seedPlayableRecording(t, pool, "アニメ　作品X　第2話", 2, base)
	seedPlayableRecording(t, pool, "無関係な番組", 3, base.Add(-2*time.Hour))

	resp, err := http.Get(withSnapshot.URL + "/api/recording-shelves")
	if err != nil {
		t.Fatalf("GET before the first rebuild: %v", err)
	}
	var body ErrorResponse
	decodeErr := json.NewDecoder(resp.Body).Decode(&body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("status before the first rebuild = %d, want 503", resp.StatusCode)
	}
	if got := resp.Header.Get("Retry-After"); got == "" {
		t.Errorf("Retry-After is missing on 503")
	}
	if decodeErr != nil || body.Error == "" {
		t.Errorf("503 body = %+v (%v), want an ErrorResponse", body, decodeErr)
	}

	// 絞り込みのある要求は写しを読まないので、写しが無くても答える。
	filtered := url.Values{"q": {"作品X"}}
	if got, want := getShelves(t, withSnapshot.URL, filtered), getShelves(t, exact.URL, filtered); !reflect.DeepEqual(got, want) || len(got) != 1 {
		t.Fatalf("filtered shelves with snapshot = %+v, want %+v (one shelf)", got, want)
	}

	if err := snapshots.RebuildShelves(context.Background()); err != nil {
		t.Fatalf("RebuildShelves: %v", err)
	}
	got, want := getShelves(t, withSnapshot.URL, nil), getShelves(t, exact.URL, nil)
	if len(want) != 2 || !reflect.DeepEqual(got, want) {
		t.Fatalf("unfiltered shelves from snapshot = %+v, want %+v (two shelves)", got, want)
	}

	// 写しは作り直すまで古いまま返る（数秒遅れてよい、という契約）。
	seedPlayableRecording(t, pool, "アニメ　作品X　第3話", 4, base.Add(time.Hour))
	if got := getShelves(t, withSnapshot.URL, nil); !reflect.DeepEqual(got, want) {
		t.Fatalf("snapshot moved before a rebuild: %+v, want %+v", got, want)
	}
	if err := snapshots.RebuildShelves(context.Background()); err != nil {
		t.Fatalf("RebuildShelves: %v", err)
	}
	got, want = getShelves(t, withSnapshot.URL, nil), getShelves(t, exact.URL, nil)
	if !reflect.DeepEqual(got, want) || want[0].Count != 3 {
		t.Fatalf("rebuilt shelves = %+v, want %+v (作品X with three recordings)", got, want)
	}
}
