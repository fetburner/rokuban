package thumbnail

import (
	"bytes"
	"context"
	"crypto/sha256"
	"fmt"
	"image"
	"image/jpeg"
	"os"
	"path/filepath"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fetburner/rokuban/internal/db/dbtest"
	"github.com/fetburner/rokuban/internal/jobs"
	"github.com/fetburner/rokuban/internal/store"
	"github.com/fetburner/rokuban/internal/store/pgstore/pgstoretest"
	"github.com/fetburner/rokuban/internal/storemarker"
	"github.com/fetburner/rokuban/internal/testutil"
)

// TestSmallThumbnailWorker_PublishesFromSourceThumbnail は本体サムネイルから小さい版を作って公開し、
// 同じ本体での再実行は何もしないことを確かめる。
func TestSmallThumbnailWorker_PublishesFromSourceThumbnail(t *testing.T) {
	t.Parallel()
	pool := testutil.SetupDB(t)
	mediaDir := t.TempDir()
	recordingID := dbtest.Recording(t, pool)
	seedOriginalForSeekTiles(t, pool, mediaDir, recordingID, "shows/small.m2ts")

	body := fmt.Sprintf("thumbnails/%d.jpg", recordingID)
	bodyBytes := sourceJPEG(t, "1920x1080")
	seedMediaAsset(t, pool, mediaDir, recordingID, store.AssetKindThumbnail, nil, body, bodyBytes)
	sourceSHA := setThumbnailSHA(t, pool, recordingID, bodyBytes)

	w := newSmallThumbnailWorker(t, pool, mediaDir)
	testutil.RequireNoError(t, w.Work(context.Background(), jobs.SmallThumbnailJobArgs{
		RecordingID: recordingID, RelPath: body, SourceSHA256: sourceSHA,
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
	has, err := pgstoretest.Media(pool).HasActiveSmallThumbnailForSource(context.Background(), recordingID, sourceSHA)
	testutil.RequireNoError(t, err, "HasActiveSmallThumbnailForSource")
	if !has {
		t.Fatalf("HasActiveSmallThumbnailForSource = false after publication, want true")
	}

	// 同じ本体での再実行は、新しい世代を作らない（レベルトリガー）。
	testutil.RequireNoError(t, w.Work(context.Background(), jobs.SmallThumbnailJobArgs{
		RecordingID: recordingID, RelPath: body, SourceSHA256: sourceSHA,
	}), "second SmallThumbnailWorker.Work")
	again, err := pgstoretest.Media(pool).GetSmallThumbnailMediaAssetForServing(context.Background(), recordingID)
	testutil.RequireNoError(t, err, "small thumbnail asset after rerun")
	if again.RelPath != row.RelPath {
		t.Errorf("rel_path after rerun = %q, want unchanged %q", again.RelPath, row.RelPath)
	}
}

// TestSmallThumbnailWorker_SkipsStaleSource は本体が作り直された後に古い入力で実行されたとき、
// 小さい版を公開しないことを確かめる（同じコマでない）。
func TestSmallThumbnailWorker_SkipsStaleSource(t *testing.T) {
	t.Parallel()
	pool := testutil.SetupDB(t)
	mediaDir := t.TempDir()
	recordingID := dbtest.Recording(t, pool)
	seedOriginalForSeekTiles(t, pool, mediaDir, recordingID, "shows/stale.m2ts")

	body := fmt.Sprintf("thumbnails/%d.jpg", recordingID)
	bodyBytes := sourceJPEG(t, "1920x1080")
	seedMediaAsset(t, pool, mediaDir, recordingID, store.AssetKindThumbnail, nil, body, bodyBytes)
	setThumbnailSHA(t, pool, recordingID, bodyBytes)

	// 入力は古い本体（別の SHA-256）。公開の tx が active な本体と一致しないので何も公開しない。
	staleSHA := bytes.Repeat([]byte{0x5a}, 32)
	w := newSmallThumbnailWorker(t, pool, mediaDir)
	testutil.RequireNoError(t, w.Work(context.Background(), jobs.SmallThumbnailJobArgs{
		RecordingID: recordingID, RelPath: body, SourceSHA256: staleSHA,
	}), "SmallThumbnailWorker.Work with stale source")

	if _, err := pgstoretest.Media(pool).GetSmallThumbnailMediaAssetForServing(context.Background(), recordingID); err == nil {
		t.Fatal("small thumbnail published from a stale source, want none")
	}
}

func newSmallThumbnailWorker(t *testing.T, pool *pgxpool.Pool, mediaDir string) *SmallThumbnailWorker {
	t.Helper()
	return &SmallThumbnailWorker{
		Media:         pgstoretest.Media(pool),
		DerivedTarget: mustTestDerivedPublishTarget(testFSObjectStore(mediaDir), pgstoretest.Media(pool)),
		Mount:         storemarker.MountedStore{Name: "", Root: mediaDir},
		ScratchDir:    t.TempDir(),
	}
}

// setThumbnailSHA は本体サムネイル行の SHA-256 を content に合わせて設定し、その値を返す。
func setThumbnailSHA(t *testing.T, pool *pgxpool.Pool, recordingID int64, content []byte) []byte {
	t.Helper()
	sum := sha256.Sum256(content)
	_, err := pool.Exec(context.Background(),
		`UPDATE media_assets SET sha256 = $2 WHERE recording_id = $1 AND kind = 'thumbnail'`, recordingID, sum[:])
	testutil.RequireNoError(t, err, "setting thumbnail sha256")
	return sum[:]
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
