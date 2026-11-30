package contracttest

import (
	"context"
	"maps"
	"reflect"
	"slices"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/fetburner/rokuban/internal/store"
)

func runTransferCompletionAndOwnership(t *testing.T, newStore NewStorageTransferStore) {
	f := newStore(t)
	ctx := t.Context()
	fsStores := []string{"edge", "backup", "archive"}
	media := f.WithPolicy("archive", transferOriginalRules, fsStores, "derived")
	recordingID := f.NewRecording(t, "tiered", time.Time{})
	assetID, sourceCopyID := f.NewAsset(t, recordingID, "encoded", "edge", "publish")
	if _, ok, err := media.PrepareMediaAssetTransfer(ctx, assetID, "archive", fsStores, fsStores, fsStores, 10); err != nil || ok {
		t.Fatalf("Prepare to undesired archive = (%t, %v), want false", ok, err)
	}

	transfer, ok, err := media.PrepareMediaAssetTransfer(ctx, assetID, "derived", fsStores, fsStores, fsStores, 10)
	if err != nil || !ok || transfer.MediaAssetID != assetID || transfer.RecordingID != recordingID ||
		transfer.DesiredStore != "derived" || transfer.SourceStore != "edge" || transfer.SourceCopyID != sourceCopyID ||
		transfer.SourceRelPath == "" || transfer.CopyID == 0 || transfer.RelPath == "" ||
		transfer.SizeBytes != 1 || transfer.Kind != "encoded" || transfer.Generation != 0 {
		t.Fatalf("Prepare = (%+v, %t, %v), want a pending transfer from edge to derived", transfer, ok, err)
	}
	again, ok, err := media.PrepareMediaAssetTransfer(ctx, assetID, "derived", fsStores, fsStores, fsStores, 10)
	if err != nil || !ok || again.CopyID != transfer.CopyID || again.RelPath != transfer.RelPath {
		t.Fatalf("repeated Prepare = (%+v, %t, %v), want the existing copy at %q", again, ok, err, transfer.RelPath)
	}
	acquireLive(t, media, transfer.CopyID, uuid.New())
	for _, path := range []string{transfer.RelPath, "publish/subtitle.vtt"} {
		if got, err := media.MarkMediaAssetTransferObjectOwned(ctx, transfer.CopyID, "derived", path); err != nil || got != store.TransferObjectOwned {
			t.Fatalf("MarkMediaAssetTransferObjectOwned(%q) = (%v, %v), want owned", path, got, err)
		}
	}
	if paths, err := media.ListMediaAssetTransferObjectsOwned(ctx, transfer.CopyID, "derived"); err != nil ||
		len(paths) != 2 || !slices.Contains(paths, transfer.RelPath) || !slices.Contains(paths, "publish/subtitle.vtt") {
		t.Fatalf("owned keys = (%q, %v), want main and subtitle", paths, err)
	}
	if err := media.DeleteMediaAssetTransferObjectOwned(ctx, transfer.CopyID, "derived", "publish/subtitle.vtt"); err != nil {
		t.Fatalf("DeleteMediaAssetTransferObjectOwned: %v", err)
	}
	if paths, err := media.ListMediaAssetTransferObjectsOwned(ctx, transfer.CopyID, "derived"); err != nil || !slices.Equal(paths, []string{transfer.RelPath}) {
		t.Fatalf("owned keys after deleting subtitle = (%q, %v), want only main", paths, err)
	}
	sum := []byte("0123456789abcdef0123456789abcdef")
	if recorded, err := media.RecordObservedMediaAssetSHA256(ctx, assetID, 0, sum); err != nil || !recorded {
		t.Fatalf("RecordObservedMediaAssetSHA256 = (%t, %v), want recorded", recorded, err)
	}
	other := []byte("fedcba9876543210fedcba9876543210")
	if active, reason, err := media.CompleteMediaAssetTransfer(ctx, transfer, "derived", other); err != nil || active || reason != "sha_mismatch" {
		t.Fatalf("Complete with wrong digest = (%t, %q, %v), want sha_mismatch", active, reason, err)
	}

	restoreMarker := f.RejectTransferCompletionMarker(t)
	if active, _, err := media.CompleteMediaAssetTransfer(ctx, transfer, "derived", sum); err == nil || active {
		t.Fatalf("Complete with marker write failure = (active=%t, %v), want error and no activation", active, err)
	}
	restoreMarker()
	job := store.MediaAssetCopyDeleteCandidate{CopyID: transfer.CopyID, MediaAssetID: assetID, Store: "derived"}
	if copy, found, err := media.GetMediaAssetCopyForDeletion(ctx, job); err != nil || !found || copy.State != "pending" {
		t.Fatalf("copy after marker failure = (%+v, %t, %v), want pending", copy, found, err)
	}
	if gen, found, err := media.GetMediaAssetTransferProgressWriterGeneration(ctx, transfer.CopyID); err != nil || !found || gen != 1 {
		t.Fatalf("progress after marker failure = (%d, %t, %v), want generation 1", gen, found, err)
	}
	if paths, err := media.ListMediaAssetTransferObjectsOwned(ctx, transfer.CopyID, "derived"); err != nil || !slices.Equal(paths, []string{transfer.RelPath}) {
		t.Fatalf("owned keys after marker failure = (%q, %v), want main", paths, err)
	}

	before := transferDatabaseClock(t, media)
	if active, reason, err := media.CompleteMediaAssetTransfer(ctx, transfer, "derived", sum); err != nil || !active || reason != "activated" {
		t.Fatalf("Complete = (%t, %q, %v), want activated", active, reason, err)
	}
	after := transferDatabaseClock(t, media)
	markers, err := f.LoopMarkers.ReadLoopMarkers(ctx, "storage_transfer")
	at := markers["all"]
	if err != nil || len(markers) != 1 || at.IsZero() || at.Before(before) || at.After(after) {
		t.Fatalf("completion markers = (%v, %v), want all in [%v, %v]", markers, err, before, after)
	}
	if active, reason, err := media.CompleteMediaAssetTransfer(ctx, transfer, "derived", sum); err != nil || !active || reason != "already_active" {
		t.Fatalf("repeated Complete = (%t, %q, %v), want already_active", active, reason, err)
	}
	if _, found, err := media.GetMediaAssetTransferProgressWriterGeneration(ctx, transfer.CopyID); err != nil || found {
		t.Fatalf("progress after completion = (%t, %v), want none", found, err)
	}
	if paths, err := media.ListMediaAssetTransferObjectsOwned(ctx, transfer.CopyID, "derived"); err != nil || len(paths) != 0 {
		t.Fatalf("owned keys after completion = (%q, %v), want none", paths, err)
	}
	if got, err := media.MarkMediaAssetTransferObjectOwned(ctx, transfer.CopyID, "derived", transfer.RelPath); err != nil || got != store.TransferObjectCopyAdvanced {
		t.Fatalf("marking ownership after completion = (%v, %v), want advanced", got, err)
	}

	retiredCopyID, _ := f.NewPendingCopy(t)
	if err := media.DiscardPendingMediaAssetCopy(ctx, retiredCopyID); err != nil {
		t.Fatalf("Discard: %v", err)
	}
	if got, err := media.MarkMediaAssetTransferObjectOwned(ctx, retiredCopyID, "archive", "publish/retired.ts"); err != nil || got != store.TransferObjectCopyRetired {
		t.Fatalf("marking ownership after discard = (%v, %v), want retired", got, err)
	}
}

type transferCompletionStaleState struct {
	fixture       StorageTransferFixture
	recordingID   int64
	assetID       int64
	transfer      store.MediaAssetTransfer
	media         store.StorageTransfer
	wantCopyState string
}

func runTransferCompletionRejectsStaleState(t *testing.T, newStore NewStorageTransferStore, mutate func(*testing.T, *transferCompletionStaleState)) {
	runTransferCompletionRejectsStaleStateForAsset(t, newStore, "original", "archive", mutate)
}

func runTransferCompletionRejectsStaleStateForAsset(
	t *testing.T,
	newStore NewStorageTransferStore,
	assetKind, targetStore string,
	mutate func(*testing.T, *transferCompletionStaleState),
) {
	t.Helper()
	f := newStore(t)
	ctx := t.Context()
	fsStores := []string{"edge", "backup", "archive"}
	media := f.WithPolicy(targetStore, transferOriginalRules, fsStores, "derived")
	recordingID := f.NewRecording(t, "tiered", time.Time{})
	assetID, _ := f.NewAsset(t, recordingID, assetKind, "edge", "completion-stale")
	f.SetAssetSize(t, assetID, 16)
	transfer, ok, err := media.PrepareMediaAssetTransfer(ctx, assetID, targetStore, fsStores, fsStores, fsStores, 10)
	if err != nil || !ok || transfer.SizeBytes != 16 || transfer.Generation != 0 {
		t.Fatalf("PrepareMediaAssetTransfer = (%+v, %t, %v), want a pending transfer of 16 bytes at generation 0", transfer, ok, err)
	}
	firstOwner := uuid.New()
	if progress := acquireLive(t, media, transfer.CopyID, firstOwner); progress.WriterGeneration != 1 {
		t.Fatalf("transfer progress generation = %d, want 1", progress.WriterGeneration)
	}
	hashState := []byte("saved-sha256-state")
	if err := media.SaveMediaAssetTransferProgress(ctx, transfer.CopyID, firstOwner, 1, 5, hashState, nil); err != nil {
		t.Fatalf("saving transfer checkpoint: %v", err)
	}
	resumed := acquireLive(t, media, transfer.CopyID, uuid.New())
	if !resumed.Resumed || resumed.WriterGeneration != 1 || resumed.Offset != 5 || !slices.Equal(resumed.HashState, hashState) {
		t.Fatalf("resumed progress = %+v, want saved generation 1 at offset 5", resumed)
	}
	if got, err := media.MarkMediaAssetTransferObjectOwned(ctx, transfer.CopyID, targetStore, transfer.RelPath); err != nil || got != store.TransferObjectOwned {
		t.Fatalf("MarkMediaAssetTransferObjectOwned = (%v, %v), want owned", got, err)
	}
	f.SeedTransferAttempts(t, transfer.CopyID, 2, "retryable")
	state := transferCompletionStaleState{
		fixture: f, recordingID: recordingID, assetID: assetID,
		transfer: transfer, media: media, wantCopyState: "pending",
	}
	mutate(t, &state)

	before := f.ReadCompletionSnapshot(t, assetID, transfer.CopyID)
	if before.CopyState != state.wantCopyState {
		t.Fatalf("copy state before completion = %q, want %q", before.CopyState, state.wantCopyState)
	}
	if !before.ProgressExists {
		t.Fatal("transfer progress is absent before completion")
	}
	if !slices.Equal(before.OwnedRelPaths, []string{transfer.RelPath}) {
		t.Fatalf("owned paths before completion = %q, want only %q", before.OwnedRelPaths, transfer.RelPath)
	}
	if !before.AttemptExists {
		t.Fatal("transfer attempt is absent before completion")
	}
	if before.AttemptCount != 2 || before.AttemptLastError != "retryable" {
		t.Fatalf("transfer attempt before completion = (%d, %q), want (2, %q)", before.AttemptCount, before.AttemptLastError, "retryable")
	}
	if before.ProgressWriterGeneration != 1 || before.ProgressOffset != 5 || !slices.Equal(before.ProgressHashState, hashState) {
		t.Fatalf("checkpoint before completion = (generation=%d, offset=%d, hash=%q), want (1, 5, %q)",
			before.ProgressWriterGeneration, before.ProgressOffset, before.ProgressHashState, hashState)
	}
	markersBefore, err := f.LoopMarkers.ReadLoopMarkers(ctx, "storage_transfer")
	if err != nil || len(markersBefore) != 0 {
		t.Fatalf("completion markers before completion = (%v, %v), want empty", markersBefore, err)
	}

	sha256 := []byte("0123456789abcdef0123456789abcdef")
	active, outcome, err := state.media.CompleteMediaAssetTransfer(ctx, transfer, targetStore, sha256)
	if err != nil || active || outcome != "stale" {
		t.Fatalf("CompleteMediaAssetTransfer = (%t, %q, %v), want false, stale", active, outcome, err)
	}
	after := f.ReadCompletionSnapshot(t, assetID, transfer.CopyID)
	if !reflect.DeepEqual(after, before) {
		t.Fatalf("completion changed transfer state:\nbefore: %+v\nafter:  %+v", before, after)
	}
	markersAfter, err := f.LoopMarkers.ReadLoopMarkers(ctx, "storage_transfer")
	if err != nil || !maps.Equal(markersAfter, markersBefore) {
		t.Fatalf("completion markers after stale result = (%v, %v), want unchanged %v", markersAfter, err, markersBefore)
	}
}

func runTransferCompletionRejectsTrashedRecording(t *testing.T, newStore NewStorageTransferStore) {
	runTransferCompletionRejectsStaleState(t, newStore, func(t *testing.T, state *transferCompletionStaleState) {
		state.fixture.TrashRecording(t, state.recordingID)
	})
}

func runTransferCompletionRejectsChangedDesiredStore(t *testing.T, newStore NewStorageTransferStore) {
	runTransferCompletionRejectsStaleState(t, newStore, func(_ *testing.T, state *transferCompletionStaleState) {
		state.media = state.fixture.WithPolicy("archive", []store.OriginalStoreRule{{Site: "tiered", Store: "backup"}}, []string{"edge", "backup", "archive"}, "derived")
	})
}

func runTransferCompletionRejectsRetiredCopy(t *testing.T, newStore NewStorageTransferStore) {
	runTransferCompletionRejectsStaleState(t, newStore, func(t *testing.T, state *transferCompletionStaleState) {
		// 退役だけを先に確定し、完了処理が触れてはいけない進捗と所有記録を残す。
		commit := state.fixture.BeginCopyRetirement(t, state.transfer.CopyID)
		commit()
		state.wantCopyState = "deleted"
	})
}

func runTransferCompletionRejectsChangedAssetGeneration(t *testing.T, newStore NewStorageTransferStore) {
	runTransferCompletionRejectsStaleStateForAsset(t, newStore, "encoded", "derived", func(t *testing.T, state *transferCompletionStaleState) {
		// コピーと論理資産は同じ世代にそろえ、開始時の世代との比較だけが不一致になるようにする。
		generation := state.transfer.Generation + 1
		state.fixture.SetAssetGeneration(t, state.assetID, generation)
		state.fixture.SetCopyGeneration(t, state.transfer.CopyID, generation)
	})
}

func runTransferCompletionRejectsChangedAssetSize(t *testing.T, newStore NewStorageTransferStore) {
	runTransferCompletionRejectsStaleState(t, newStore, func(t *testing.T, state *transferCompletionStaleState) {
		state.fixture.SetAssetSize(t, state.assetID, 32)
	})
}

func runTransferCompletionRejectsUntilEncodedOriginal(t *testing.T, newStore NewStorageTransferStore) {
	runTransferCompletionRejectsStaleState(t, newStore, func(t *testing.T, state *transferCompletionStaleState) {
		state.fixture.MakeUntilEncodedDeletable(t, state.recordingID, state.assetID, "derived")
	})
}

func runTransferCompletionRejectsChangedCopyGeneration(t *testing.T, newStore NewStorageTransferStore) {
	runTransferCompletionRejectsStaleStateForAsset(t, newStore, "encoded", "derived", func(t *testing.T, state *transferCompletionStaleState) {
		state.fixture.SetCopyGeneration(t, state.transfer.CopyID, state.transfer.Generation+1)
	})
}

// コピーを pending でなくす transaction と並行に完了すると、退役を待ってから判定し、stale を返す。
// 待たずに古い状態で判定すると、コピーを更新できないまま activated を返し、印を進めてしまう。
func runTransferCompletionWaitsForConcurrentCopyRetirement(t *testing.T, newStore NewStorageTransferStore) {
	f := newStore(t)
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	fsStores := []string{"edge", "backup", "archive"}
	media := f.WithPolicy("derived", transferOriginalRules, fsStores, "derived")
	recordingID := f.NewRecording(t, "tiered", time.Time{})
	assetID, _ := f.NewAsset(t, recordingID, "encoded", "edge", "completion-retire")
	transfer, ok, err := media.PrepareMediaAssetTransfer(ctx, assetID, "derived", fsStores, fsStores, fsStores, 10)
	if err != nil || !ok {
		t.Fatalf("PrepareMediaAssetTransfer = (%+v, %t, %v), want a pending transfer", transfer, ok, err)
	}
	if progress := acquireLive(t, media, transfer.CopyID, uuid.New()); progress.WriterGeneration != 1 {
		t.Fatalf("transfer progress generation = %d, want 1", progress.WriterGeneration)
	}

	commit := f.BeginCopyRetirement(t, transfer.CopyID)
	done := make(chan struct{})
	var active bool
	var reason string
	go func() {
		defer close(done)
		active, reason, err = media.CompleteMediaAssetTransfer(ctx, transfer, "derived", []byte("0123456789abcdef0123456789abcdef"))
	}()
	f.WaitForBlockedTransfers(t, 1, done)
	commit()
	select {
	case <-done:
		if err != nil || active || reason != "stale" {
			t.Fatalf("CompleteMediaAssetTransfer on a copy retired concurrently = (%t, %q, %v), want false, stale", active, reason, err)
		}
	case <-ctx.Done():
		t.Fatal("CompleteMediaAssetTransfer did not finish after retirement committed")
	}
	if markers, err := f.LoopMarkers.ReadLoopMarkers(ctx, "storage_transfer"); err != nil || len(markers) != 0 {
		t.Fatalf("storage_transfer markers after stale completion = (%v, %v), want empty", markers, err)
	}
}

// runOwnedKeysCompareByBytes は、見た目が同じで UTF-8 のバイトが違う key を別々に所有することを確かめる。
// MySQL の rel_path は接続の照合順序で比べると同じ扱いになりうるので、比較はバイト単位（SHA-256）で行う。
func runOwnedKeysCompareByBytes(t *testing.T, newStore NewStorageTransferStore) {
	f := newStore(t)
	ctx := t.Context()
	copyID, _ := f.NewPendingCopy(t)
	acquireLive(t, f.Store, copyID, uuid.New())
	composed := "publish/caf\u00e9.vtt"
	decomposed := "publish/cafe\u0301.vtt"
	for _, path := range []string{composed, decomposed} {
		if got, err := f.Store.MarkMediaAssetTransferObjectOwned(ctx, copyID, "archive", path); err != nil || got != store.TransferObjectOwned {
			t.Fatalf("MarkMediaAssetTransferObjectOwned(%q) = (%v, %v), want owned", path, got, err)
		}
	}
	paths, err := f.Store.ListMediaAssetTransferObjectsOwned(ctx, copyID, "archive")
	if err != nil || len(paths) != 2 {
		t.Fatalf("owned keys = (%q, %v), want both spellings", paths, err)
	}
	// 削除も同じバイト比較で行う。composed を消しても decomposed の記録は残る。
	if err := f.Store.DeleteMediaAssetTransferObjectOwned(ctx, copyID, "archive", composed); err != nil {
		t.Fatalf("DeleteMediaAssetTransferObjectOwned(%q): %v", composed, err)
	}
	paths, err = f.Store.ListMediaAssetTransferObjectsOwned(ctx, copyID, "archive")
	if err != nil || !slices.Equal(paths, []string{decomposed}) {
		t.Fatalf("owned keys after deleting composed = (%q, %v), want only decomposed", paths, err)
	}
}
