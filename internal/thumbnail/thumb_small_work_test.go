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
	seedMediaAsset(t, pool, mediaDir, recordingID, store.AssetKindThumbnail, nil, body, sourceJPEG(t))
	generation := thumbnailGeneration(t, pool, recordingID)

	w := newSmallThumbnailWorker(t, pool, mediaDir)
	testutil.RequireNoError(t, w.Work(context.Background(), jobs.SmallThumbnailJobArgs{
		RecordingID: recordingID, Store: dbtest.StoreName, InputStore: dbtest.StoreName, RelPath: body, SourceGeneration: generation,
	}), "SmallThumbnailWorker.Work")

	row, err := pgstoretest.Media(pool).GetSmallThumbnailMediaAssetForServing(context.Background(), recordingID, store.AssetKindThumbSmall)
	testutil.RequireNoError(t, err, "small thumbnail asset missing")
	if want := fmt.Sprintf("thumbnails/%d_small.jpg", recordingID); row.RelPath != want {
		t.Errorf("rel_path = %q, want %q", row.RelPath, want)
	}
	assertMediaAssetCopy(t, pool, row.ID, row.RelPath)
	img := decodeJPEGFile(t, filepath.Join(mediaDir, row.RelPath))
	if got := img.Bounds().Size(); got.X != 672 || got.Y != 378 {
		t.Errorf("small thumbnail size = %dx%d, want 672x378", got.X, got.Y)
	}
	// 同じジョブが行専用の版（thumb_xs）も作る。
	xs, err := pgstoretest.Media(pool).GetSmallThumbnailMediaAssetForServing(context.Background(), recordingID, store.AssetKindThumbXSmall)
	testutil.RequireNoError(t, err, "row thumbnail asset missing")
	if want := fmt.Sprintf("thumbnails/%d_xsmall.jpg", recordingID); xs.RelPath != want {
		t.Errorf("row thumbnail rel_path = %q, want %q", xs.RelPath, want)
	}
	assertMediaAssetCopy(t, pool, xs.ID, xs.RelPath)
	if got := decodeJPEGFile(t, filepath.Join(mediaDir, xs.RelPath)).Bounds().Size(); got.X != 192 || got.Y != 108 {
		t.Errorf("row thumbnail size = %dx%d, want 192x108", got.X, got.Y)
	}

	// 同じ世代での再実行は、新しい世代を作らない（レベルトリガー）。
	testutil.RequireNoError(t, w.Work(context.Background(), jobs.SmallThumbnailJobArgs{
		RecordingID: recordingID, Store: dbtest.StoreName, InputStore: dbtest.StoreName, RelPath: body, SourceGeneration: generation,
	}), "second SmallThumbnailWorker.Work")
	again, err := pgstoretest.Media(pool).GetSmallThumbnailMediaAssetForServing(context.Background(), recordingID, store.AssetKindThumbSmall)
	testutil.RequireNoError(t, err, "small thumbnail asset after rerun")
	if again.RelPath != row.RelPath {
		t.Errorf("rel_path after rerun = %q, want unchanged %q", again.RelPath, row.RelPath)
	}
	xsAgain, err := pgstoretest.Media(pool).GetSmallThumbnailMediaAssetForServing(context.Background(), recordingID, store.AssetKindThumbXSmall)
	testutil.RequireNoError(t, err, "row thumbnail asset after rerun")
	if xsAgain.RelPath != xs.RelPath {
		t.Errorf("row thumbnail rel_path after rerun = %q, want unchanged %q", xsAgain.RelPath, xs.RelPath)
	}
}

// TestSmallThumbnailWorker_PublishesOnlyTheMissingVariant は、thumb_sm だけがある録画（行専用の版を足す前に
// 作られた録画）では、thumb_sm を作り直さず thumb_xs だけを足すことを確かめる。
func TestSmallThumbnailWorker_PublishesOnlyTheMissingVariant(t *testing.T) {
	t.Parallel()
	pool := testutil.SetupDB(t)
	mediaDir := t.TempDir()
	recordingID := dbtest.Recording(t, pool)

	body := fmt.Sprintf("thumbnails/%d.jpg", recordingID)
	seedMediaAsset(t, pool, mediaDir, recordingID, store.AssetKindThumbnail, nil, body, sourceJPEG(t))
	generation := thumbnailGeneration(t, pool, recordingID)
	args := jobs.SmallThumbnailJobArgs{
		RecordingID: recordingID, Store: dbtest.StoreName, InputStore: dbtest.StoreName, RelPath: body, SourceGeneration: generation,
	}

	// thumb_sm だけを作った状態を用意する。
	w := newSmallThumbnailWorker(t, pool, mediaDir)
	w.variants = smallThumbnailVariants[:1]
	testutil.RequireNoError(t, w.Work(context.Background(), args), "SmallThumbnailWorker.Work for thumb_sm only")
	w.variants = nil
	before, err := pgstoretest.Media(pool).GetSmallThumbnailMediaAssetForServing(context.Background(), recordingID, store.AssetKindThumbSmall)
	testutil.RequireNoError(t, err, "thumb_sm asset missing")
	if _, err := pgstoretest.Media(pool).GetSmallThumbnailMediaAssetForServing(context.Background(), recordingID, store.AssetKindThumbXSmall); err == nil {
		t.Fatal("thumb_xs published while only thumb_sm was requested")
	}

	testutil.RequireNoError(t, w.Work(context.Background(), args), "SmallThumbnailWorker.Work for the missing variant")
	after, err := pgstoretest.Media(pool).GetSmallThumbnailMediaAssetForServing(context.Background(), recordingID, store.AssetKindThumbSmall)
	testutil.RequireNoError(t, err, "thumb_sm asset after the second run")
	if after.ID != before.ID || after.RelPath != before.RelPath {
		t.Errorf("thumb_sm after the second run = (%d, %q), want unchanged (%d, %q)", after.ID, after.RelPath, before.ID, before.RelPath)
	}
	if _, err := pgstoretest.Media(pool).GetSmallThumbnailMediaAssetForServing(context.Background(), recordingID, store.AssetKindThumbXSmall); err != nil {
		t.Fatalf("thumb_xs not published for a recording that only had thumb_sm: %v", err)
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
	seedMediaAsset(t, pool, mediaDir, recordingID, store.AssetKindThumbnail, nil, body, sourceJPEG(t))
	current := thumbnailGeneration(t, pool, recordingID)

	w := newSmallThumbnailWorker(t, pool, mediaDir)
	testutil.RequireNoError(t, w.Work(context.Background(), jobs.SmallThumbnailJobArgs{
		RecordingID: recordingID, Store: dbtest.StoreName, InputStore: dbtest.StoreName, RelPath: body, SourceGeneration: current + 1,
	}), "SmallThumbnailWorker.Work with a stale source generation")

	if _, err := pgstoretest.Media(pool).GetSmallThumbnailMediaAssetForServing(context.Background(), recordingID, store.AssetKindThumbSmall); err == nil {
		t.Fatal("small thumbnail published from a stale source generation, want none")
	}
}

// TestSmallThumbnailWorker_ReadsInputFromInputStoreNotTarget は、縮小元を入力の置き場（InputStore）の
// InputObjects から読み、投入先（Store）の名前では読まないことを確かめる。本体が S3 にあり原本が FS にある
// 構成で、投入先の FS の置き場から S3 の本体を読むための経路である。投入先の名前が InputObjects に無くても公開できる。
func TestSmallThumbnailWorker_ReadsInputFromInputStoreNotTarget(t *testing.T) {
	t.Parallel()
	pool := testutil.SetupDB(t)
	mediaDir := t.TempDir()
	recordingID := dbtest.Recording(t, pool)

	body := fmt.Sprintf("thumbnails/%d.jpg", recordingID)
	seedMediaAsset(t, pool, mediaDir, recordingID, store.AssetKindThumbnail, nil, body, sourceJPEG(t))
	generation := thumbnailGeneration(t, pool, recordingID)

	w := newSmallThumbnailWorker(t, pool, mediaDir)
	w.InputObjects = map[string]objstore.Store{"remote": testFSObjectStore(mediaDir)} // 投入先の名前は読めない
	testutil.RequireNoError(t, w.Work(context.Background(), jobs.SmallThumbnailJobArgs{
		RecordingID: recordingID, Store: dbtest.StoreName, InputStore: "remote", RelPath: body, SourceGeneration: generation,
	}), "SmallThumbnailWorker.Work reading from the input store")
	if _, err := pgstoretest.Media(pool).GetSmallThumbnailMediaAssetForServing(context.Background(), recordingID, store.AssetKindThumbSmall); err != nil {
		t.Fatalf("small thumbnail not published from the input store: %v", err)
	}
}

// TestSmallThumbnailWorker_FailsWhenInputStoreIsUnreadable は、入力の置き場が読めなければ公開しないことを確かめる。
func TestSmallThumbnailWorker_FailsWhenInputStoreIsUnreadable(t *testing.T) {
	t.Parallel()
	pool := testutil.SetupDB(t)
	mediaDir := t.TempDir()
	recordingID := dbtest.Recording(t, pool)

	body := fmt.Sprintf("thumbnails/%d.jpg", recordingID)
	seedMediaAsset(t, pool, mediaDir, recordingID, store.AssetKindThumbnail, nil, body, sourceJPEG(t))
	generation := thumbnailGeneration(t, pool, recordingID)

	w := newSmallThumbnailWorker(t, pool, mediaDir)
	w.InputObjects = map[string]objstore.Store{} // 入力の置き場が読めない
	err := w.Work(context.Background(), jobs.SmallThumbnailJobArgs{
		RecordingID: recordingID, Store: dbtest.StoreName, InputStore: "remote", RelPath: body, SourceGeneration: generation,
	})
	if err == nil {
		t.Fatal("Work with an unreadable input store succeeded, want an error")
	}
	if _, err := pgstoretest.Media(pool).GetSmallThumbnailMediaAssetForServing(context.Background(), recordingID, store.AssetKindThumbSmall); err == nil {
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

// sourceJPEG は縮小元にする 1920×1080 の JPEG を返す。
func sourceJPEG(t *testing.T) []byte {
	t.Helper()
	path := smallThumbnailFixture(t, t.TempDir(), "1920x1080")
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
