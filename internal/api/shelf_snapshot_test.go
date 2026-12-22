package api

import (
	"context"
	"net/url"
	"reflect"
	"testing"
	"time"

	"github.com/fetburner/rokuban/internal/store/pgstore"
	"github.com/fetburner/rokuban/internal/testutil"
)

// TestListRecordingShelves_SnapshotServesUnfilteredRequests は、写しを渡した API が、
// 絞り込みの無い棚を写しから返し、写しがまだ無ければ毎回の集計を返すことを確かめる。
// 写しから返す棚は、写しを渡さない API（毎回の集計）と同じでなければならない。
func TestListRecordingShelves_SnapshotServesUnfilteredRequests(t *testing.T) {
	t.Parallel()
	pool := testutil.SetupDB(t)
	snapshots := pgstore.NewShelfSnapshots(pool)
	withSnapshot := NewTestServer(t, pool, func(cfg *RouterConfig) { cfg.ShelfSnapshots = snapshots })
	exact := NewTestServer(t, pool)
	base := time.Now().Truncate(time.Second)

	seedPlayableRecording(t, pool, "アニメ　作品X　第1話", 1, base.Add(-time.Hour))
	seedPlayableRecording(t, pool, "アニメ　作品X　第2話", 2, base)
	seedPlayableRecording(t, pool, "無関係な番組", 3, base.Add(-2*time.Hour))

	// 写しを作る前は、絞り込みの無い要求も毎回集計して答える。
	if got, want := getShelves(t, withSnapshot.URL, nil), getShelves(t, exact.URL, nil); !reflect.DeepEqual(got, want) || len(got) != 2 {
		t.Fatalf("unfiltered shelves before the first rebuild = %+v, want %+v (two shelves)", got, want)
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
