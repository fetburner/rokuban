package storagemaint

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fetburner/rokuban/internal/db/dbtest"
	jobqfaketest "github.com/fetburner/rokuban/internal/jobq/jobqfake/testutil"
	"github.com/fetburner/rokuban/internal/jobs"
	"github.com/fetburner/rokuban/internal/store"
	"github.com/fetburner/rokuban/internal/testutil"
)

// queueSubtitleBackfill は assetID の物理コピーを取り込みの queue に積む（migration が既存行にするのと同じ形）。
func queueSubtitleBackfill(t *testing.T, pool *pgxpool.Pool, assetID int64) {
	t.Helper()
	testutil.MustExec(t, pool, "queueing subtitle backfill",
		`INSERT INTO subtitle_sidecar_backfill (media_asset_copy_id) SELECT id FROM media_asset_copies WHERE media_asset_id = $1`, assetID)
}

func subtitleBackfillQueueLen(t *testing.T, pool *pgxpool.Pool) int {
	t.Helper()
	var n int
	testutil.RequireNoError(t, pool.QueryRow(context.Background(), `SELECT count(*) FROM subtitle_sidecar_backfill`).Scan(&n), "counting backfill queue")
	return n
}

// 行の無い .vtt は、同じパスで字幕の行になってから孤児判定にかかる。サイドカーの無い encoded は queue から消えるだけ。
func TestDeleteReconcileWorker_BackfillsExistingSubtitleSidecar(t *testing.T) {
	t.Parallel()
	pool := testutil.SetupDB(t)
	mediaDir := t.TempDir()
	recordingID := dbtest.Recording(t, pool)
	h264, av1 := "h264", "av1"
	withSubtitle := seedEncodedOrThumbnailAsset(t, pool, mediaDir, recordingID, store.AssetKindEncoded, &h264, "subs/program_h264.mp4", []byte("encoded"))
	without := seedEncodedOrThumbnailAsset(t, pool, mediaDir, recordingID, store.AssetKindEncoded, &av1, "subs/program_av1.mp4", []byte("encoded"))
	const subtitleRel = "subs/program_h264.vtt"
	subtitlePath := filepath.Join(mediaDir, filepath.FromSlash(subtitleRel))
	testutil.RequireNoError(t, os.WriteFile(subtitlePath, []byte("WEBVTT\n\n"), 0o644), "writing subtitle sidecar")
	old := time.Now().Add(-30 * 24 * time.Hour)
	testutil.RequireNoError(t, os.Chtimes(subtitlePath, old, old), "chtimes")
	queueSubtitleBackfill(t, pool, withSubtitle)
	queueSubtitleBackfill(t, pool, without)

	w := buildDeleteReconcileWorker(t, pool, mediaDir, func(w *DeleteReconcileWorker) {
		w.Cleanup.OrphanMTimeGrace = 7 * 24 * time.Hour
	})
	testutil.RequireNoError(t, jobqfaketest.RunWorkerOnce(context.Background(), w, jobs.DeleteReconcileArgs{}), "Work()")

	var profile, relPath, state string
	testutil.RequireNoError(t, pool.QueryRow(context.Background(),
		`SELECT a.profile, c.rel_path, c.state FROM media_assets a JOIN media_asset_copies c ON c.media_asset_id = a.id WHERE a.recording_id = $1 AND a.kind = 'subtitle'`,
		recordingID).Scan(&profile, &relPath, &state), "reading the backfilled subtitle")
	if profile != h264 || relPath != subtitleRel || state != "active" {
		t.Errorf("backfilled subtitle = (%q, %q, %q), want (%q, %q, active)", profile, relPath, state, h264, subtitleRel)
	}
	if n := subtitleBackfillQueueLen(t, pool); n != 0 {
		t.Errorf("backfill queue = %d items, want 0", n)
	}
	var orphans int
	testutil.RequireNoError(t, pool.QueryRow(context.Background(), "SELECT count(*) FROM orphan_files WHERE rel_path = $1", subtitleRel).Scan(&orphans), "querying orphan_files")
	if orphans != 0 || !fileExists(subtitlePath) {
		t.Errorf("subtitle orphan rows = %d, file exists = %t; want not an orphan and kept", orphans, fileExists(subtitlePath))
	}
}

// 本体も字幕も見えないときは、字幕が無いとは決めずに queue に残す。
func TestDeleteReconcileWorker_SubtitleBackfillKeepsItemWhenEncodedIsMissing(t *testing.T) {
	t.Parallel()
	pool := testutil.SetupDB(t)
	mediaDir := t.TempDir()
	recordingID := dbtest.Recording(t, pool)
	profile := "h264"
	assetID := seedEncodedOrThumbnailAsset(t, pool, mediaDir, recordingID, store.AssetKindEncoded, &profile, "subs/gone.mp4", []byte("encoded"))
	testutil.RequireNoError(t, os.Remove(filepath.Join(mediaDir, "subs", "gone.mp4")), "removing encoded file")
	queueSubtitleBackfill(t, pool, assetID)

	w := buildDeleteReconcileWorker(t, pool, mediaDir)
	testutil.RequireNoError(t, jobqfaketest.RunWorkerOnce(context.Background(), w, jobs.DeleteReconcileArgs{}), "Work()")

	if n := subtitleBackfillQueueLen(t, pool); n != 1 {
		t.Errorf("backfill queue = %d items, want the item kept", n)
	}
}

// 世代が進んだ encoded の古い字幕と、encoded の無くなった字幕は、行を根拠に消す。
func TestDeleteReconcileWorker_DeletesObsoleteSubtitle(t *testing.T) {
	t.Parallel()
	pool := testutil.SetupDB(t)
	mediaDir := t.TempDir()
	recordingID := dbtest.Recording(t, pool)
	h264, av1, keep := "h264", "av1", "keep"
	encoded := seedEncodedOrThumbnailAsset(t, pool, mediaDir, recordingID, store.AssetKindEncoded, &h264, "subs/newer.mp4", []byte("encoded"))
	stale := seedEncodedOrThumbnailAsset(t, pool, mediaDir, recordingID, store.AssetKindSubtitle, &h264, "subs/older.vtt", []byte("WEBVTT\n\n"))
	alone := seedEncodedOrThumbnailAsset(t, pool, mediaDir, recordingID, store.AssetKindSubtitle, &av1, "subs/alone.vtt", []byte("WEBVTT\n\n"))
	seedEncodedOrThumbnailAsset(t, pool, mediaDir, recordingID, store.AssetKindEncoded, &keep, "subs/keep.mp4", []byte("encoded"))
	current := seedEncodedOrThumbnailAsset(t, pool, mediaDir, recordingID, store.AssetKindSubtitle, &keep, "subs/keep.vtt", []byte("WEBVTT\n\n"))
	removed := seedEncodedOrThumbnailAsset(t, pool, mediaDir, recordingID, store.AssetKindEncoded, &av1, "subs/alone.mp4", []byte("encoded"))
	testutil.MustExec(t, pool, "deleting the encoded copy", `UPDATE media_asset_copies SET state = 'deleted', deleted_at = now() WHERE media_asset_id = $1`, removed)
	testutil.MustExec(t, pool, "advancing the encoded generation", `UPDATE media_assets SET derived_generation = derived_generation + 1 WHERE id = $1`, encoded)
	testutil.MustExec(t, pool, "advancing the encoded copy generation", `UPDATE media_asset_copies SET generation = generation + 1 WHERE media_asset_id = $1`, encoded)

	w := buildDeleteReconcileWorker(t, pool, mediaDir)
	testutil.RequireNoError(t, jobqfaketest.RunWorkerOnce(context.Background(), w, jobs.DeleteReconcileArgs{}), "Work()")

	for name, tc := range map[string]struct {
		asset int64
		path  string
		state string
	}{
		"older generation": {stale, "subs/older.vtt", "deleted"},
		"no encoded":       {alone, "subs/alone.vtt", "deleted"},
		"current":          {current, "subs/keep.vtt", "active"},
	} {
		if got := singleCopyState(t, pool, tc.asset); got != tc.state {
			t.Errorf("%s: copy state = %q, want %q", name, got, tc.state)
		}
		_, err := os.Stat(filepath.Join(mediaDir, filepath.FromSlash(tc.path)))
		if gone := errors.Is(err, os.ErrNotExist); gone != (tc.state == "deleted") {
			t.Errorf("%s: file gone = %t (%v), want %t", name, gone, err, tc.state == "deleted")
		}
	}
}
