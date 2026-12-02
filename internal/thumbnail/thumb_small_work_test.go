package thumbnail

import (
	"context"
	"fmt"
	"image"
	"image/jpeg"
	"os"
	"path/filepath"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fetburner/rokuban/internal/db/dbtest"
	"github.com/fetburner/rokuban/internal/jobs"
	"github.com/fetburner/rokuban/internal/objstore"
	"github.com/fetburner/rokuban/internal/store"
	"github.com/fetburner/rokuban/internal/store/pgstore/pgstoretest"
	"github.com/fetburner/rokuban/internal/storemarker"
	"github.com/fetburner/rokuban/internal/testutil"
)

// TestSmallThumbnailWorker_PublishesFromSourceThumbnailWithoutOriginal は、原本が無くても本体サムネイルから
// 小さい版を作って公開し、同じ世代での再実行は何もしないことを確かめる。
func TestSmallThumbnailWorker_PublishesFromSourceThumbnailWithoutOriginal(t *testing.T) {
	t.Parallel()
	pool := testutil.SetupDB(t)
	mediaDir := t.TempDir()
	recordingID := dbtest.Recording(t, pool)

	body := fmt.Sprintf("thumbnails/%d.jpg", recordingID)
	seedMediaAsset(t, pool, mediaDir, recordingID, store.AssetKindThumbnail, nil, body, sourceJPEG(t, "1920x1080"))
	generation := thumbnailGeneration(t, pool, recordingID)

	w := newSmallThumbnailWorker(t, pool, mediaDir)
	testutil.RequireNoError(t, w.Work(context.Background(), jobs.SmallThumbnailJobArgs{
		RecordingID: recordingID, Store: dbtest.StoreName, RelPath: body, SourceGeneration: generation,
	}), "SmallThumbnailWorker.Work")

	row, err := pgstoretest.Media(pool).GetSmallThumbnailMediaAssetForServing(context.Background(), recordingID)
	testutil.RequireNoError(t, err, "small thumbnail asset missing")
	if want := fmt.Sprintf("thumbnails/%d_small.jpg", recordingID); row.RelPath != want {
		t.Errorf("rel_path = %q, want %q", row.RelPath, want)
	}
	assertMediaAssetCopy(t, pool, row.ID, row.RelPath)
	img := decodeJPEGFile(t, filepath.Join(mediaDir, row.RelPath))
	if got := img.Bounds().Size(); got.X != 320 || got.Y != 180 {
		t.Errorf("small thumbnail size = %dx%d, want 320x180", got.X, got.Y)
	}

	// 同じ世代での再実行は、新しい世代を作らない（レベルトリガー）。
	testutil.RequireNoError(t, w.Work(context.Background(), jobs.SmallThumbnailJobArgs{
		RecordingID: recordingID, Store: dbtest.StoreName, RelPath: body, SourceGeneration: generation,
	}), "second SmallThumbnailWorker.Work")
	again, err := pgstoretest.Media(pool).GetSmallThumbnailMediaAssetForServing(context.Background(), recordingID)
	testutil.RequireNoError(t, err, "small thumbnail asset after rerun")
	if again.RelPath != row.RelPath {
		t.Errorf("rel_path after rerun = %q, want unchanged %q", again.RelPath, row.RelPath)
	}
}

// TestSmallThumbnailWorker_SkipsStaleSourceGeneration は、入力の世代が現行の本体と違うとき
// （本体が作り直された後の古いジョブ）は小さい版を公開しないことを確かめる。
func TestSmallThumbnailWorker_SkipsStaleSourceGeneration(t *testing.T) {
	t.Parallel()
	pool := testutil.SetupDB(t)
	mediaDir := t.TempDir()
	recordingID := dbtest.Recording(t, pool)

	body := fmt.Sprintf("thumbnails/%d.jpg", recordingID)
	seedMediaAsset(t, pool, mediaDir, recordingID, store.AssetKindThumbnail, nil, body, sourceJPEG(t, "1920x1080"))
	current := thumbnailGeneration(t, pool, recordingID)

	w := newSmallThumbnailWorker(t, pool, mediaDir)
	testutil.RequireNoError(t, w.Work(context.Background(), jobs.SmallThumbnailJobArgs{
		RecordingID: recordingID, Store: dbtest.StoreName, RelPath: body, SourceGeneration: current + 1,
	}), "SmallThumbnailWorker.Work with a stale source generation")

	if _, err := pgstoretest.Media(pool).GetSmallThumbnailMediaAssetForServing(context.Background(), recordingID); err == nil {
		t.Fatal("small thumbnail published from a stale source generation, want none")
	}
}

// TestSmallThumbnailWorker_ReadsSourceFromNamedStore は、縮小元を投入の置き場（Store）の InputObjects から
// 読むことを確かめる。派生の置き場（DerivedTarget）からは読まない。置き場が読めなければ公開しない。
func TestSmallThumbnailWorker_ReadsSourceFromNamedStore(t *testing.T) {
	t.Parallel()
	pool := testutil.SetupDB(t)
	mediaDir := t.TempDir()
	recordingID := dbtest.Recording(t, pool)

	body := fmt.Sprintf("thumbnails/%d.jpg", recordingID)
	seedMediaAsset(t, pool, mediaDir, recordingID, store.AssetKindThumbnail, nil, body, sourceJPEG(t, "1920x1080"))
	generation := thumbnailGeneration(t, pool, recordingID)

	w := newSmallThumbnailWorker(t, pool, mediaDir)
	w.InputObjects = map[string]objstore.Store{} // 本体のコピーの置き場が読めない
	err := w.Work(context.Background(), jobs.SmallThumbnailJobArgs{
		RecordingID: recordingID, Store: dbtest.StoreName, RelPath: body, SourceGeneration: generation,
	})
	if err == nil {
		t.Fatal("Work with an unreadable input store succeeded, want an error")
	}
	if _, err := pgstoretest.Media(pool).GetSmallThumbnailMediaAssetForServing(context.Background(), recordingID); err == nil {
		t.Fatal("small thumbnail published without reading its input store, want none")
	}
}

func newSmallThumbnailWorker(t *testing.T, pool *pgxpool.Pool, mediaDir string) *SmallThumbnailWorker {
	t.Helper()
	objects := testFSObjectStore(mediaDir)
	return &SmallThumbnailWorker{
		Media:         pgstoretest.Media(pool),
		DerivedTarget: mustTestDerivedPublishTarget(objects, pgstoretest.Media(pool)),
		InputObjects:  map[string]objstore.Store{dbtest.StoreName: objects},
		Mount:         storemarker.MountedStore{Name: "", Root: mediaDir},
		ScratchDir:    t.TempDir(),
	}
}

// thumbnailGeneration は録画の本体サムネイルの現行の世代（derived_generation）を返す。
func thumbnailGeneration(t *testing.T, pool *pgxpool.Pool, recordingID int64) int64 {
	t.Helper()
	var generation int64
	testutil.RequireNoError(t, pool.QueryRow(context.Background(),
		`SELECT derived_generation FROM media_assets WHERE recording_id = $1 AND kind = 'thumbnail'`, recordingID,
	).Scan(&generation), "reading thumbnail generation")
	return generation
}

func sourceJPEG(t *testing.T, size string) []byte {
	t.Helper()
	path := smallThumbnailFixture(t, t.TempDir(), size)
	content, err := os.ReadFile(path)
	testutil.RequireNoError(t, err, "reading source JPEG")
	return content
}

func decodeJPEGFile(t *testing.T, path string) image.Image {
	t.Helper()
	f, err := os.Open(path)
	testutil.RequireNoError(t, err, "opening small thumbnail")
	defer func() { _ = f.Close() }()
	img, err := jpeg.Decode(f)
	testutil.RequireNoError(t, err, "decoding small thumbnail")
	return img
}
