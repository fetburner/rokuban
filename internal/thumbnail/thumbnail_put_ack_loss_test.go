package thumbnail

import (
	"bytes"
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/fetburner/rokuban/internal/db/dbtest"
	"github.com/fetburner/rokuban/internal/jobs"
	"github.com/fetburner/rokuban/internal/objstore"
	"github.com/fetburner/rokuban/internal/objstore/fsstore"
	"github.com/fetburner/rokuban/internal/store"
	"github.com/fetburner/rokuban/internal/store/pgstore/pgstoretest"
	"github.com/fetburner/rokuban/internal/storemarker"
	"github.com/fetburner/rokuban/internal/testutil"
)

type thumbnailPutAckLostStore struct {
	objstore.Store
	key  string
	lost bool
}

func (s *thumbnailPutAckLostStore) Put(ctx context.Context, key string, src io.Reader, size int64, checksum [32]byte, contentType string) error {
	if err := s.Store.Put(ctx, key, src, size, checksum, contentType); err != nil {
		return err
	}
	if key == s.key && !s.lost {
		s.lost = true
		return errors.New("injected response loss after durable Put")
	}
	return nil
}

func TestThumbnailWorkerPutAckLossRetryReclaimsStaleGeneration(t *testing.T) {
	ctx := context.Background()
	pool := testutil.SetupDB(t)
	mediaDir := t.TempDir()
	original := []byte("original recording bytes")
	const originalRelPath = "sites/default/ack-loss-original.ts"
	recordingID := dbtest.Recording(t, pool)
	seedOriginalAsset(t, pool, mediaDir, recordingID, originalRelPath, original)
	originalPath := filepath.Join(mediaDir, filepath.FromSlash(originalRelPath))

	objects, err := fsstore.New(t.TempDir())
	testutil.RequireNoError(t, err, "creating disposable derived fsstore")
	firstKey := thumbnailRelPath(recordingID, 0)
	faults := &thumbnailPutAckLostStore{Store: objects, key: firstKey}
	media := pgstoretest.Media(pool)
	worker := &ThumbnailWorker{
		Media: media, ScratchDir: t.TempDir(), FFmpeg: "ffmpeg", FFprobe: "ffprobe",
		runCmd:        fakeThumbnailTools(t, 100),
		Mount:         storemarker.MountedStore{Name: "", Root: mediaDir},
		DerivedTarget: mustTestDerivedPublishTarget(faults, media),
	}
	job := jobs.ThumbnailJobArgs{RecordingID: recordingID}
	if err := worker.Work(ctx, job); err == nil || !faults.lost {
		t.Fatalf("first ThumbnailWorker.Work = %v, fault fired=%t; want error after durable Put", err, faults.lost)
	}
	_, err = objects.Head(ctx, firstKey)
	testutil.RequireNoError(t, err, "heading object from lost-ack first attempt")
	var firstState string
	testutil.RequireNoError(t, pool.QueryRow(ctx, `SELECT state FROM media_asset_copies WHERE store = $1 AND rel_path = $2`, dbtest.StoreName, firstKey).Scan(&firstState), "reading first attempt copy state")
	if firstState != "pending" {
		t.Fatalf("first attempt copy state = %q, want pending after unacknowledged Put", firstState)
	}
	if _, err := media.GetThumbnailMediaAssetForServing(ctx, recordingID); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("thumbnail after first attempt = %v, want non-servable", err)
	}

	// The actual ThumbnailWorker replans from durable copy history. HEAD sees g0,
	// so the retry uses g1 rather than returning a same-key false,nil no-op.
	if err := worker.Work(ctx, job); err != nil {
		t.Fatalf("retrying ThumbnailWorker.Work: %v", err)
	}
	active, err := media.GetThumbnailMediaAssetForServing(ctx, recordingID)
	testutil.RequireNoError(t, err, "loading active thumbnail after retry")
	secondKey := thumbnailRelPath(recordingID, 1)
	if active.RelPath != secondKey {
		t.Fatalf("active thumbnail path = %q, want retry generation %q", active.RelPath, secondKey)
	}
	secondObject, err := objects.Head(ctx, secondKey)
	testutil.RequireNoError(t, err, "heading retry generation")
	if secondObject.Size != int64(len(tinyJPEG)) {
		t.Fatalf("retry object size = %d, want %d", secondObject.Size, len(tinyJPEG))
	}
	if got, err := os.ReadFile(originalPath); err != nil || !bytes.Equal(got, original) {
		t.Fatalf("original after retry = (%q, %v), want unchanged bytes %q", got, err, original)
	}

	// Time-shift only this disposable pending row, then use the real reclaim API.
	// No sleep is used; reclamation is synchronously verified before checking g1.
	var pendingCopyID int64
	testutil.RequireNoError(t, pool.QueryRow(ctx, `SELECT id FROM media_asset_copies WHERE store = $1 AND rel_path = $2`, dbtest.StoreName, firstKey).Scan(&pendingCopyID), "loading stale pending copy ID")
	testutil.MustExec(t, pool, "aging only the stale pending copy", `UPDATE media_asset_copies SET created_at = now() - interval '30 days' WHERE id = $1`, pendingCopyID)
	reclaimed, err := media.ReclaimPendingMediaAssetCopy(ctx, pendingCopyID, time.Now(), func([]string) error {
		return faults.Delete(ctx, firstKey)
	})
	testutil.RequireNoError(t, err, "reclaiming stale pending generation 0")
	if !reclaimed {
		t.Fatal("aged generation-0 pending copy was not reclaimed")
	}
	if _, err := objects.Head(ctx, firstKey); !errors.Is(err, objstore.ErrNotFound) {
		t.Fatalf("generation-0 object after reclaim = %v, want ErrNotFound", err)
	}
	var reclaimedState string
	testutil.RequireNoError(t, pool.QueryRow(ctx, `SELECT state FROM media_asset_copies WHERE id = $1`, pendingCopyID).Scan(&reclaimedState), "reading reclaimed generation-0 state")
	if reclaimedState != "deleted" {
		t.Fatalf("reclaimed generation-0 state = %q, want deleted", reclaimedState)
	}
	if _, err := objects.Head(ctx, secondKey); err != nil {
		t.Fatalf("active retry generation after stale reclaim = %v", err)
	}
	active, err = media.GetThumbnailMediaAssetForServing(ctx, recordingID)
	if err != nil || active.RelPath != secondKey {
		t.Fatalf("serving thumbnail after stale reclaim = (%+v, %v), want %q", active, err, secondKey)
	}
	if got, err := os.ReadFile(originalPath); err != nil || !bytes.Equal(got, original) {
		t.Fatalf("original after stale reclaim = (%q, %v), want unchanged bytes %q", got, err, original)
	}

	// A normal later run observes the committed thumbnail and safely does no work.
	if err := worker.Work(ctx, job); err != nil {
		t.Fatalf("worker after stale reclaim: %v", err)
	}
	active, err = media.GetThumbnailMediaAssetForServing(ctx, recordingID)
	if err != nil || active.RelPath != secondKey {
		t.Fatalf("serving thumbnail after post-reclaim run = (%+v, %v), want %q", active, err, secondKey)
	}
	t.Logf("thumbnail Put acknowledgement-loss contract: first=%s pending=%s; retry=%s active; reclaim=%s; original-preserved=true", firstKey, firstState, secondKey, reclaimedState)
}
