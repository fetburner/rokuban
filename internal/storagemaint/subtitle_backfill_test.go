package storagemaint

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"slices"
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

// recordingBackfill は queue を items で返し、結果を書いた item を completed に積む。
type recordingBackfill struct {
	items     []store.SubtitleBackfillItem
	completed []int64
}

func (f *recordingBackfill) ListSubtitleBackfillItems(_ context.Context, afterCopyID int64, _ int32) ([]store.SubtitleBackfillItem, error) {
	var rows []store.SubtitleBackfillItem
	for _, item := range f.items {
		if item.CopyID > afterCopyID {
			rows = append(rows, item)
		}
	}
	return rows, nil
}

func (f *recordingBackfill) CompleteSubtitleBackfill(_ context.Context, item store.SubtitleBackfillItem, subtitle *store.BackfilledSubtitle) (bool, error) {
	f.completed = append(f.completed, item.CopyID)
	return subtitle != nil, nil
}

// 調べている間に置き場が外れたら、「どのキーも無い」という結果を書かない。
func TestBackfillSubtitles_RechecksMountBeforeRecordingTheResult(t *testing.T) {
	t.Parallel()
	copies := &recordingBackfill{items: []store.SubtitleBackfillItem{{CopyID: 1, RelPath: "a.mp4", State: "deleted"}}}
	unmounted := errors.New("unmounted")
	calls := 0
	err := backfillSubtitles(context.Background(), copies, testFilesystemObjectStore(t, t.TempDir()), "fs", func(string) error {
		calls++
		if calls > 1 {
			return unmounted
		}
		return nil
	}, time.Minute)
	if !errors.Is(err, unmounted) || len(copies.completed) != 0 {
		t.Fatalf("backfillSubtitles = %v, completed %v; want the mount error and nothing recorded", err, copies.completed)
	}
}

// 持ち時間を使い切ったパスは、調べた分だけを書いて打ち切る。
func TestBackfillSubtitles_StopsAtTimeBudget(t *testing.T) {
	t.Parallel()
	copies := &recordingBackfill{items: []store.SubtitleBackfillItem{
		{CopyID: 1, RelPath: "a.mp4", State: "deleted"},
		{CopyID: 2, RelPath: "b.mp4", State: "deleted"},
	}}
	err := backfillSubtitles(context.Background(), copies, testFilesystemObjectStore(t, t.TempDir()), "fs", func(string) error { return nil }, 0)
	testutil.RequireNoError(t, err, "backfillSubtitles")
	if !slices.Equal(copies.completed, []int64{1}) {
		t.Fatalf("completed = %v, want only the first item", copies.completed)
	}
}

// 空の .vtt は字幕として登録しない。
func TestDeleteReconcileWorker_SubtitleBackfillSkipsEmptySidecar(t *testing.T) {
	t.Parallel()
	pool := testutil.SetupDB(t)
	mediaDir := t.TempDir()
	recordingID := dbtest.Recording(t, pool)
	profile := "h264"
	assetID := seedEncodedOrThumbnailAsset(t, pool, mediaDir, recordingID, store.AssetKindEncoded, &profile, "subs/empty.mp4", []byte("encoded"))
	testutil.RequireNoError(t, os.WriteFile(filepath.Join(mediaDir, "subs", "empty.vtt"), nil, 0o644), "writing an empty sidecar")
	queueSubtitleBackfill(t, pool, assetID)

	w := buildDeleteReconcileWorker(t, pool, mediaDir)
	testutil.RequireNoError(t, jobqfaketest.RunWorkerOnce(context.Background(), w, jobs.DeleteReconcileArgs{}), "Work()")

	var subtitles int
	testutil.RequireNoError(t, pool.QueryRow(context.Background(), `SELECT count(*) FROM media_assets WHERE kind = 'subtitle'`).Scan(&subtitles), "counting subtitle assets")
	if subtitles != 0 || subtitleBackfillQueueLen(t, pool) != 0 {
		t.Errorf("subtitle assets = %d, queue = %d; want neither", subtitles, subtitleBackfillQueueLen(t, pool))
	}
}

// ブレーカーは版と一緒に消える字幕を数えず、encoded を失った字幕だけを数える。
func TestDeleteCandidateTotalsCountOnlyObsoleteSubtitles(t *testing.T) {
	t.Parallel()
	encoded := store.MediaDeleteAsset{ID: 1, Kind: store.AssetKindEncoded}
	subtitle := store.MediaDeleteAsset{ID: 2, Kind: store.AssetKindSubtitle}
	obsolete := store.MediaDeleteAsset{ID: 3, Kind: store.AssetKindSubtitle}
	rows := []store.MediaDeleteAsset{encoded, subtitle}

	filesystem := deleteCandidateSet{
		trash: rows, removedEncoded: rows, oldGeneration: rows, agedPendingDerived: rows,
		obsoleteSubtitle: []store.MediaDeleteAsset{obsolete},
		placement: []store.MediaAssetCopyDeleteCandidate{
			{CopyID: 4, Kind: store.AssetKindEncoded}, {CopyID: 5, Kind: store.AssetKindSubtitle},
		},
		obsoletePendingTransfer: []store.MediaAssetCopyDeleteCandidate{{CopyID: 6, Kind: store.AssetKindSubtitle}},
	}
	// 原本側は copy ID で数えるので、encoded 1・obsolete 3・placement 4 の 3 件。
	if got := filesystem.total(); got != 3 {
		t.Errorf("filesystem total = %d, want 3", got)
	}
	object := objectDeleteCandidates{
		trash: rows, removedEncoded: rows, oldGeneration: rows, agedPending: rows,
		obsoleteSubtitle: []store.MediaDeleteAsset{obsolete},
	}
	// 独立した置き場は腕ごとの和なので、encoded が 4 腕で 4 件と obsolete の 1 件。
	if got := object.total(); got != 5 {
		t.Errorf("object store total = %d, want 5", got)
	}
}
