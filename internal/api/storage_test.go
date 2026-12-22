package api_test

import (
	"context"
	"io"
	"net/http"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fetburner/rokuban/internal/api"
	"github.com/fetburner/rokuban/internal/db/dbtest"
	"github.com/fetburner/rokuban/internal/testutil"
)

// insertStorageSyncFixture は storage_sync 行を直接 INSERT する（worker の観測
// ループを経由しない。GET /api/storage は射影を読むだけなので、行の直接投入で
// レスポンス整形だけをテストできる）。
func insertStorageSyncFixture(t *testing.T, pool *pgxpool.Pool, ctx context.Context, root, path string, total, used, available int64) {
	t.Helper()
	if _, err := pool.Exec(ctx, `
INSERT INTO storage_sync (store, root, path, total_bytes, used_bytes, available_bytes)
VALUES ('test-store', $1, $2, $3, $4, $5)`, root, path, total, used, available); err != nil {
		t.Fatalf("inserting storage_sync fixture %q: %v", root, err)
	}
}

// api.StorageRoot は GET /api/storage のレスポンス要素。
// 1. 観測済みの root が一覧に現れ、バイト数と observedAt が読める。
func TestGetStorage_ReturnsObservedRoots(t *testing.T) {
	t.Parallel()
	pool := testutil.SetupDB(t)
	ctx := context.Background()

	srv := api.NewTestServer(t, pool)

	before := time.Now().Add(-time.Second)
	insertStorageSyncFixture(t, pool, ctx, "media", "/mnt/media", 1000, 400, 600)
	insertStorageSyncFixture(t, pool, ctx, "scratch", "/var/tmp/rokuban", 100, 10, 90)

	got := api.GetJSON[[]api.StorageRoot](t, srv.URL+"/api/storage")
	if len(got) != 2 {
		t.Fatalf("len(got) = %d, want 2", len(got))
	}

	byRoot := map[api.StorageRootRoot]api.StorageRoot{}
	for _, r := range got {
		byRoot[r.Root] = r
	}

	media, ok := byRoot["media"]
	if !ok {
		t.Fatal("media root missing from response")
	}
	if media.Path != "/mnt/media" || media.TotalBytes != 1000 || media.UsedBytes != 400 || media.AvailableBytes != 600 {
		t.Errorf("media = %+v, want path=/mnt/media total=1000 used=400 available=600", media)
	}
	if media.ObservedAt.Before(before) {
		t.Errorf("media.ObservedAt = %v, want after %v", media.ObservedAt, before)
	}

	// 観測の後に何も書いていなければ差は 0 で、原本の root にだけ付く。
	if media.WrittenBytesSinceObservedAt == nil || *media.WrittenBytesSinceObservedAt != 0 {
		t.Errorf("media.WrittenBytesSinceObservedAt = %v, want 0", media.WrittenBytesSinceObservedAt)
	}

	scratch, ok := byRoot["scratch"]
	if !ok {
		t.Fatal("scratch root missing from response")
	}
	if scratch.Path != "/var/tmp/rokuban" || scratch.TotalBytes != 100 {
		t.Errorf("scratch = %+v, want path=/var/tmp/rokuban total=100", scratch)
	}
	if scratch.WrittenBytesSinceObservedAt != nil {
		t.Errorf("scratch.WrittenBytesSinceObservedAt = %d, want omitted", *scratch.WrittenBytesSinceObservedAt)
	}
}

// 3. 観測の後に置き場へ書いたコピーの大きさが、原本の root の行に差として付く。
func TestGetStorage_ReportsWritesSinceObservation(t *testing.T) {
	t.Parallel()
	pool := testutil.SetupDB(t)
	ctx := context.Background()
	srv := api.NewTestServer(t, pool)

	insertStorageSyncFixture(t, pool, ctx, "media", "/mnt/media", 1000, 400, 600)
	if _, err := pool.Exec(ctx, `UPDATE storage_sync SET observed_at = now() - interval '2 hours'`); err != nil {
		t.Fatal(err)
	}
	recordingID := dbtest.Recording(t, pool)
	dbtest.MediaAsset(t, pool, recordingID, func(p *dbtest.MediaAssetParams) { p.SizeBytes = 250 })

	got := api.GetJSON[[]api.StorageRoot](t, srv.URL+"/api/storage")
	if len(got) != 1 || got[0].WrittenBytesSinceObservedAt == nil || *got[0].WrittenBytesSinceObservedAt != 250 {
		t.Fatalf("GET /api/storage = %+v, want media with writtenBytesSinceObservedAt 250", got)
	}
}

// 2. 何も観測されていなければ空配列（null ではない）が返る --- worker がまだ
// 1 パスも回っていない、または全 root が observe に失敗し続けている状態。
func TestGetStorage_EmptyWhenNoObservation(t *testing.T) {
	t.Parallel()
	pool := testutil.SetupDB(t)

	srv := api.NewTestServer(t, pool)

	resp, err := http.Get(srv.URL + "/api/storage")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200", resp.StatusCode)
	}

	bodyBytes, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatal(err)
	}
	body := string(bodyBytes)
	if body != "[]\n" && body != "[]" {
		t.Errorf("body = %q, want literal empty array (not null)", body)
	}
}
