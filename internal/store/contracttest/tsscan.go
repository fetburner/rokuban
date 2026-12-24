package contracttest

import (
	"context"
	"errors"
	"reflect"
	"slices"
	"strconv"
	"sync"
	"testing"
	"time"

	"github.com/fetburner/rokuban/internal/catalogdoc"
	"github.com/fetburner/rokuban/internal/store"
)

// tsInspector は TS adapter が media_asset_inspections.inspector に書くキー。
const tsInspector = "ts"

// TSScanSnapshot は計測結果と、それらが対応する原本サイズを表す。
// ScannedSizeBytes が -1 の場合、計測 marker は無い。
type TSScanSnapshot struct {
	Stats            []store.RecordingDropStat
	Positions        []store.RecordingDropPosition
	ScannedSizeBytes int64
}

// TSScanFixture は TS scan 契約と、その状態を作るための実装別フックをまとめる。
type TSScanFixture struct {
	Store                   store.TSInspection
	Catalog                 store.Catalog
	NewOriginal             func(t *testing.T, sizeBytes int64, trashed bool) (recordingID, assetID int64)
	NewEncodedOnlyRecording func(t *testing.T) (recordingID, assetID int64)
	MarkOriginalMissing     func(t *testing.T, assetID int64)
	SetAssetSize            func(t *testing.T, assetID, sizeBytes int64)
	SetAssetState           func(t *testing.T, assetID int64, state string)
	SetScannedSize          func(t *testing.T, assetID, scannedSizeBytes int64)
	// SetInspection は inspector と内容のリビジョンを指定して検査の完了を書く。
	SetInspection         func(t *testing.T, assetID int64, inspector string, scannedSizeBytes, contentRevision int64)
	SeedSnapshot          func(t *testing.T, assetID int64, snapshot TSScanSnapshot)
	BeginAssetStateChange func(t *testing.T, assetID int64, state string) func()
	WaitForLockWaiter     func(t *testing.T, operation string)
	// InPlace と OtherStoreInPlace は、同じ置き場と別の置き場から既存ファイルを登録する。
	InPlace           InPlaceRegistrar
	OtherStoreInPlace InPlaceRegistrar
	// NewInPlaceOriginalInput は、この fixture の録画を指す原本の in-place 登録の入力を返す。
	NewInPlaceOriginalInput func(t *testing.T, relPath string, sizeBytes int64) store.InPlaceInput
	SetAssetSHA256          func(t *testing.T, assetID int64)
	// SetScanMarker は、内容のリビジョンを指定して計測の印を書く（古いリビジョンの印を再現する）。
	SetScanMarker func(t *testing.T, assetID, scannedSizeBytes, contentRevision int64)
	// Reader はドロップ統計と位置を API と同じ経路で読む。
	Reader store.MediaReader
	// SetInspectionVersion は検査の完了の版を書き換える。
	SetInspectionVersion func(t *testing.T, assetID int64, version int)
}

// NewTSScanStore は TS scan 契約の実装とフィクスチャを作る。
type NewTSScanStore func(t *testing.T) TSScanFixture

// RunTSScan は TS scan の読み取りと原子的な置き換えの契約を実行する。
func RunTSScan(t *testing.T, newStore NewTSScanStore) {
	t.Helper()
	t.Run("reads only active originals missing a current-size scan", func(t *testing.T) {
		runTSScanReads(t, newStore)
	})
	t.Run("replacement rechecks physical presence after reading the source", func(t *testing.T) {
		runTSScanReplacementRequiresPresentOriginal(t, newStore)
	})
	t.Run("replaces statistics and marker together", func(t *testing.T) {
		runTSScanReplacement(t, newStore)
	})
	t.Run("rechecks active state after waiting for the asset lock", func(t *testing.T) {
		runTSScanReplacementAfterStateChange(t, newStore)
	})
	t.Run("does not replace scans for encoded assets", func(t *testing.T) {
		runTSScanReplacementRejectsEncodedAsset(t, newStore)
	})
	t.Run("rolls back statistics and marker after a failed replacement", func(t *testing.T) {
		runTSScanReplacementRollback(t, newStore)
	})
	t.Run("in-place registration of an original discards its scan only when the content changes", func(t *testing.T) {
		runTSScanInPlaceInvalidation(t, newStore)
	})
	t.Run("in-place registration during a scan rejects the stale replacement", func(t *testing.T) {
		runTSScanInPlaceReplacementInFlight(t, newStore)
	})
	t.Run("catalog restore during a scan rejects the stale replacement", func(t *testing.T) {
		runTSScanCatalogRestoreInFlight(t, newStore)
	})
	t.Run("a marker of another content revision is not current", func(t *testing.T) {
		runTSScanStaleRevisionMarkers(t, newStore)
	})
	t.Run("records the inspector key on the completion", func(t *testing.T) {
		runTSScanInspectorKey(t, newStore)
	})
	t.Run("commits the clock anchor and video start and dates drop positions", func(t *testing.T) {
		runTSScanClock(t, newStore)
	})
	t.Run("a completion of an older inspection version is not current", func(t *testing.T) {
		runTSScanOlderVersion(t, newStore)
	})
}

func runTSScanReads(t *testing.T, newStore NewTSScanStore) {
	f := newStore(t)
	ctx := context.Background()

	currentID, currentAssetID := f.NewOriginal(t, 8, false)
	asset, err := f.Store.GetActiveOriginalForInspection(ctx, currentID)
	if err != nil {
		t.Fatalf("GetActiveOriginalForInspection(unmeasured) error = %v", err)
	}
	if asset.ID != currentAssetID || asset.SizeBytes != 8 {
		t.Fatalf("active original = %+v, want asset %d size 8", asset, currentAssetID)
	}
	f.SetScannedSize(t, currentAssetID, 8)
	if _, err := f.Store.GetActiveOriginalForInspection(ctx, currentID); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("GetActiveOriginalForInspection(current marker) error = %v, want ErrNotFound", err)
	}

	// 選別は inspector を問わない。ある形式の検査が完了した原本を、別の形式の
	// inspector がもう一度読まない。完了は削除の条件でもあるので、詳細の有無ではなく
	// 完了そのもので選別する。
	otherInspectorID, otherInspectorAssetID := f.NewOriginal(t, 13, false)
	f.SetInspection(t, otherInspectorAssetID, "test-second-format", 13, 0)
	if _, err := f.Store.GetActiveOriginalForInspection(ctx, otherInspectorID); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("GetActiveOriginalForInspection(completed by another inspector) error = %v, want ErrNotFound", err)
	}

	staleID, staleAssetID := f.NewOriginal(t, 9, false)
	f.SetScannedSize(t, staleAssetID, 8)
	trashedID, _ := f.NewOriginal(t, 10, true)

	got, err := f.Store.ListMissingInspectionRecordings(ctx, 0, 10)
	if err != nil {
		t.Fatalf("ListMissingInspectionRecordings: %v", err)
	}
	if !slices.Contains(got, staleID) {
		t.Errorf("missing TS scan recordings = %v, want stale recording %d", got, staleID)
	}
	if slices.Contains(got, currentID) {
		t.Errorf("missing TS scan recordings = %v, current-size recording %d should be excluded", got, currentID)
	}
	if slices.Contains(got, trashedID) {
		t.Errorf("missing TS scan recordings = %v, trashed recording %d should be excluded", got, trashedID)
	}
	if slices.Contains(got, otherInspectorID) {
		t.Errorf("missing TS scan recordings = %v, recording %d completed by another inspector should be excluded", got, otherInspectorID)
	}
	document, err := f.Catalog.Export(ctx)
	if err != nil {
		t.Fatalf("Catalog.Export while reading another inspector's completion: %v", err)
	}
	if got := readTSScanSnapshotForAsset(document, otherInspectorAssetID).ScannedSizeBytes; got != -1 {
		t.Errorf("TS detail view for another inspector's completion = %d, want no TS marker", got)
	}

	deletingID, deletingAssetID := f.NewOriginal(t, 11, false)
	f.SetAssetState(t, deletingAssetID, "deleting")
	if _, err := f.Store.GetActiveOriginalForInspection(ctx, deletingID); !errors.Is(err, store.ErrNotFound) {
		t.Errorf("GetActiveOriginalForInspection(deleting original) error = %v, want ErrNotFound", err)
	}

	encodedOnlyID, _ := f.NewEncodedOnlyRecording(t)
	if _, err := f.Store.GetActiveOriginalForInspection(ctx, encodedOnlyID); !errors.Is(err, store.ErrNotFound) {
		t.Errorf("GetActiveOriginalForInspection(encoded-only recording) error = %v, want ErrNotFound", err)
	}

	got, err = f.Store.ListMissingInspectionRecordings(ctx, 0, 20)
	if err != nil {
		t.Fatalf("ListMissingInspectionRecordings after adding excluded assets: %v", err)
	}
	if slices.Contains(got, deletingID) {
		t.Errorf("missing TS scan recordings = %v, deleting original %d should be excluded", got, deletingID)
	}
	if slices.Contains(got, encodedOnlyID) {
		t.Errorf("missing TS scan recordings = %v, encoded-only recording %d should be excluded", got, encodedOnlyID)
	}

	missingID, missingAssetID := f.NewOriginal(t, 12, false)
	f.MarkOriginalMissing(t, missingAssetID)
	if _, err := f.Store.GetActiveOriginalForInspection(ctx, missingID); !errors.Is(err, store.ErrNotFound) {
		t.Errorf("GetActiveOriginalForInspection(missing copy) = %v, want ErrNotFound", err)
	}
	if _, err := f.Store.GetActiveOriginalForInspection(ctx, staleID); err != nil {
		t.Errorf("GetActiveOriginalForInspection(present unmeasured copy) = %v, want found", err)
	}
	got, err = f.Store.ListMissingInspectionRecordings(ctx, 0, 20)
	if err != nil || !slices.Contains(got, staleID) || slices.Contains(got, missingID) {
		t.Errorf("TS scan candidates = %v, %v; want present %d included and missing %d excluded", got, err, staleID, missingID)
	}
}

func runTSScanReplacementRejectsEncodedAsset(t *testing.T, newStore NewTSScanStore) {
	f := newStore(t)
	ctx := context.Background()
	_, assetID := f.NewEncodedOnlyRecording(t)
	source := store.InspectionSource{MediaAsset: store.MediaAsset{ID: assetID}}

	applied, err := f.Store.CommitTSInspection(ctx, source, tsInspector, 1, store.TSDetails{Stats: []store.RecordingDropStat{{Pid: 256, Packets: 3, Drops: 1}}, Positions: []store.RecordingDropPosition{{Pid: 256, ByteOffset: 188}}})
	if err != nil {
		t.Fatalf("CommitTSInspection for encoded asset: %v", err)
	}
	if applied {
		t.Fatal("CommitTSInspection for encoded asset = true, want no replacement")
	}
	document, err := f.Catalog.Export(ctx)
	if err != nil {
		t.Fatalf("Catalog.Export after rejected encoded-asset CommitTSInspection: %v", err)
	}
	got := readTSScanSnapshotForAsset(document, assetID)
	if len(got.Stats) != 0 || len(got.Positions) != 0 || got.ScannedSizeBytes != -1 {
		t.Fatalf("Catalog.Export for encoded asset %d after rejected CommitTSInspection: len(DropStats) = %d, len(DropPositions) = %d, ScannedSizeBytes = %d, want 0, 0, -1 (no scan marker)", assetID, len(got.Stats), len(got.Positions), got.ScannedSizeBytes)
	}
}

func runTSScanReplacement(t *testing.T, newStore NewTSScanStore) {
	f := newStore(t)
	ctx := context.Background()
	recordingID, assetID := f.NewOriginal(t, 6, false)
	source, sourceErr := f.Store.GetActiveOriginalForInspection(ctx, recordingID)
	if sourceErr != nil {
		t.Fatal(sourceErr)
	}

	oldStats := []store.RecordingDropStat{{Pid: 700, Packets: 9, Drops: 2, Errors: 1, Scrambled: 3}}
	oldPositions := []store.RecordingDropPosition{{Pid: 700, ByteOffset: 8}}
	f.SeedSnapshot(t, assetID, TSScanSnapshot{Stats: oldStats, Positions: oldPositions, ScannedSizeBytes: 4})

	pidType := "video"
	elapsed := int64(1234)
	wantStats := []store.RecordingDropStat{{Pid: 256, Packets: 3, Drops: 1, PidType: &pidType}}
	wantPositions := []store.RecordingDropPosition{{Pid: 256, ByteOffset: 188, ElapsedMs: &elapsed}}
	applied, err := f.Store.CommitTSInspection(ctx, source, tsInspector, 6, store.TSDetails{Stats: wantStats, Positions: wantPositions})
	if err != nil {
		t.Fatalf("CommitTSInspection: %v", err)
	}
	if !applied {
		t.Fatal("CommitTSInspection() = false, want replacement")
	}
	requireTSScanSnapshot(t, f, recordingID, TSScanSnapshot{Stats: wantStats, Positions: wantPositions})
	assertCurrentTSScanMarker(t, f, recordingID, 6)

	f.SetAssetSize(t, assetID, 7)
	updated, err := f.Store.CommitTSInspection(ctx, source, tsInspector, 6, store.TSDetails{Stats: wantStats, Positions: wantPositions})
	if err != nil {
		t.Fatalf("CommitTSInspection after original size changed: %v", err)
	}
	if updated {
		t.Fatal("CommitTSInspection after original size changed = true, want no replacement")
	}
	requireTSScanSnapshot(t, f, recordingID, TSScanSnapshot{Stats: wantStats, Positions: wantPositions})
	assertStaleTSScanMarker(t, f, recordingID, assetID, 7, 6)
}

func runTSScanReplacementAfterStateChange(t *testing.T, newStore NewTSScanStore) {
	f := newStore(t)
	ctx := context.Background()
	recordingID, assetID := f.NewOriginal(t, 6, false)
	source, sourceErr := f.Store.GetActiveOriginalForInspection(ctx, recordingID)
	if sourceErr != nil {
		t.Fatal(sourceErr)
	}
	before := TSScanSnapshot{
		Stats:            []store.RecordingDropStat{{Pid: 700, Packets: 9, Drops: 2, Errors: 1, Scrambled: 3}},
		Positions:        []store.RecordingDropPosition{{Pid: 700, ByteOffset: 8}},
		ScannedSizeBytes: 4,
	}
	f.SeedSnapshot(t, assetID, before)

	finishStateChange := f.BeginAssetStateChange(t, assetID, "deleting")
	var finishOnce sync.Once
	finish := func() { finishOnce.Do(finishStateChange) }
	t.Cleanup(finish)

	type replaceResult struct {
		applied bool
		err     error
	}
	resultCh := make(chan replaceResult, 1)
	go func() {
		applied, err := f.Store.CommitTSInspection(ctx, source, tsInspector, 6, store.TSDetails{Stats: []store.RecordingDropStat{{Pid: 256, Packets: 3, Drops: 1}}, Positions: []store.RecordingDropPosition{{Pid: 256, ByteOffset: 188}}})
		resultCh <- replaceResult{applied: applied, err: err}
	}()
	f.WaitForLockWaiter(t, "CommitTSInspection after asset state changed")
	finish()

	select {
	case result := <-resultCh:
		if result.err != nil {
			t.Fatalf("CommitTSInspection after asset state changed: %v", result.err)
		}
		if result.applied {
			t.Fatal("CommitTSInspection after asset state changed = true, want no replacement")
		}
	case <-time.After(10 * time.Second):
		t.Fatal("CommitTSInspection did not finish after the asset state change committed")
	}
	// ブロッカーが asset を非 active にしたままなので、active へ戻して
	// GetActiveOriginalForInspection が古い印を観測できるようにする。
	f.SetAssetState(t, assetID, "active")
	requireTSScanSnapshot(t, f, recordingID, before)
	assertStaleTSScanMarker(t, f, recordingID, assetID, 6, before.ScannedSizeBytes)
}

func runTSScanReplacementRollback(t *testing.T, newStore NewTSScanStore) {
	f := newStore(t)
	ctx := context.Background()
	recordingID, assetID := f.NewOriginal(t, 6, false)
	source, sourceErr := f.Store.GetActiveOriginalForInspection(ctx, recordingID)
	if sourceErr != nil {
		t.Fatal(sourceErr)
	}

	oldStats := []store.RecordingDropStat{{Pid: 700, Packets: 9, Drops: 2, Errors: 1, Scrambled: 3}}
	oldPositions := []store.RecordingDropPosition{{Pid: 700, ByteOffset: 8}}
	before := TSScanSnapshot{Stats: oldStats, Positions: oldPositions, ScannedSizeBytes: 4}
	f.SeedSnapshot(t, assetID, before)

	pidType := "video"
	elapsed := int64(1234)
	_, err := f.Store.CommitTSInspection(ctx, source, tsInspector, 6, store.TSDetails{Stats: []store.RecordingDropStat{{Pid: 256, Packets: 3, Drops: 1, PidType: &pidType}}, Positions: []store.RecordingDropPosition{
		{Pid: 256, ByteOffset: 188, ElapsedMs: &elapsed},
		{Pid: 256, ByteOffset: 188, ElapsedMs: &elapsed},
	}})
	if err == nil {
		t.Fatal("CommitTSInspection() succeeded with a failing drop_positions insert, want error")
	}
	if !errors.Is(err, store.ErrConflict) {
		t.Fatalf("CommitTSInspection() error = %v, want store.ErrConflict", err)
	}
	requireTSScanSnapshot(t, f, recordingID, before)
	assertStaleTSScanMarker(t, f, recordingID, assetID, 6, before.ScannedSizeBytes)
}

func readTSScanSnapshot(t *testing.T, f TSScanFixture, recordingID int64) TSScanSnapshot {
	t.Helper()
	document, err := f.Catalog.Export(context.Background())
	if err != nil {
		t.Fatalf("Catalog.Export while reading TS scan state: %v", err)
	}
	for _, asset := range document.MediaAssets {
		if asset.RecordingID == recordingID && asset.Kind == store.AssetKindOriginal {
			return readTSScanSnapshotForAsset(document, asset.ID)
		}
	}
	return TSScanSnapshot{ScannedSizeBytes: -1}
}

func readTSScanSnapshotForAsset(document *catalogdoc.Document, assetID int64) TSScanSnapshot {
	got := TSScanSnapshot{ScannedSizeBytes: -1}
	for _, stat := range document.DropStats {
		if stat.MediaAssetID == assetID {
			got.Stats = append(got.Stats, store.RecordingDropStat{
				Pid: stat.Pid, Packets: stat.Packets, Drops: stat.Drops, Errors: stat.Errors,
				Scrambled: stat.Scrambled, PidType: stat.PidType,
			})
		}
	}
	for _, position := range document.DropPositions {
		if position.MediaAssetID == assetID {
			got.Positions = append(got.Positions, store.RecordingDropPosition{
				Pid: position.Pid, ByteOffset: position.ByteOffset, ElapsedMs: position.ElapsedMs,
			})
		}
	}
	for _, scan := range document.MediaAssetTSScans {
		if scan.MediaAssetID == assetID {
			got.ScannedSizeBytes = scan.ScannedSizeBytes
			break
		}
	}
	return got
}

func requireTSScanSnapshot(t *testing.T, f TSScanFixture, recordingID int64, want TSScanSnapshot) {
	t.Helper()
	got := readTSScanSnapshot(t, f, recordingID)
	reportCatalogDiff(t, "Catalog.Export.DropStats for recording "+strconv.FormatInt(recordingID, 10), reflect.ValueOf(got.Stats), reflect.ValueOf(want.Stats))
	reportCatalogDiff(t, "Catalog.Export.DropPositions for recording "+strconv.FormatInt(recordingID, 10), reflect.ValueOf(got.Positions), reflect.ValueOf(want.Positions))
	if t.Failed() {
		t.FailNow()
	}
}

func assertCurrentTSScanMarker(t *testing.T, f TSScanFixture, recordingID, scannedSizeBytes int64) {
	t.Helper()
	if _, err := f.Store.GetActiveOriginalForInspection(context.Background(), recordingID); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("GetActiveOriginalForInspection(%d) after current-size scan = %v, want ErrNotFound", recordingID, err)
	}
	if got := readTSScanSnapshot(t, f, recordingID).ScannedSizeBytes; got != scannedSizeBytes {
		t.Fatalf("Catalog.Export.MediaAssetTSScans scanned size for recording %d = %d, want %d", recordingID, got, scannedSizeBytes)
	}
}

func assertStaleTSScanMarker(t *testing.T, f TSScanFixture, recordingID, assetID, sizeBytes, scannedSizeBytes int64) {
	t.Helper()
	asset, err := f.Store.GetActiveOriginalForInspection(context.Background(), recordingID)
	if err != nil || asset.ID != assetID || asset.SizeBytes != sizeBytes {
		t.Fatalf("GetActiveOriginalForInspection(%d) with stale marker: ID = %d, SizeBytes = %d, err = %v, want ID %d, SizeBytes %d, nil error", recordingID, asset.ID, asset.SizeBytes, err, assetID, sizeBytes)
	}
	if got := readTSScanSnapshot(t, f, recordingID).ScannedSizeBytes; got != scannedSizeBytes {
		t.Fatalf("Catalog.Export.MediaAssetTSScans stale size for recording %d = %d, want %d", recordingID, got, scannedSizeBytes)
	}
}

func runTSScanReplacementRequiresPresentOriginal(t *testing.T, newStore NewTSScanStore) {
	f := newStore(t)
	ctx := t.Context()
	for _, missing := range []bool{false, true} {
		id, assetID := f.NewOriginal(t, 8, false)
		source, err := f.Store.GetActiveOriginalForInspection(ctx, id)
		if err != nil {
			t.Fatalf("getting TS scan source: %v", err)
		}
		if missing {
			f.MarkOriginalMissing(t, assetID)
		}
		applied, err := f.Store.CommitTSInspection(ctx, source, tsInspector, 8, store.TSDetails{})
		if err != nil || applied == missing {
			t.Errorf("CommitTSInspection after missing=%v: %v, %v; want applied=%v, nil", missing, applied, err, !missing)
		}
	}
}

// runTSScanInspectorKey は、完了の行が adapter の渡した inspector キーを持ち、
// TS の詳細を表示する側がそのキーで絞ることを検査する。
func runTSScanInspectorKey(t *testing.T, newStore NewTSScanStore) {
	f := newStore(t)
	ctx := context.Background()
	recordingID, assetID := f.NewOriginal(t, 6, false)
	source, err := f.Store.GetActiveOriginalForInspection(ctx, recordingID)
	if err != nil {
		t.Fatal(err)
	}
	applied, err := f.Store.CommitTSInspection(ctx, source, "test-second-format", 6, store.TSDetails{})
	if err != nil || !applied {
		t.Fatalf("CommitTSInspection with another inspector = %v, %v, want applied", applied, err)
	}
	if _, err := f.Store.GetActiveOriginalForInspection(ctx, recordingID); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("GetActiveOriginalForInspection after another inspector completed = %v, want ErrNotFound", err)
	}
	document, err := f.Catalog.Export(ctx)
	if err != nil {
		t.Fatalf("Catalog.Export: %v", err)
	}
	if got := readTSScanSnapshotForAsset(document, assetID).ScannedSizeBytes; got != -1 {
		t.Fatalf("Catalog.Export.MediaAssetTSScans for another inspector = %d, want no TS marker", got)
	}
}

func clockRows(t *testing.T, f TSScanFixture, assetID int64) ([]catalogdoc.MediaAssetClockAnchor, []catalogdoc.MediaAssetVideoStart) {
	t.Helper()
	document, err := f.Catalog.Export(context.Background())
	if err != nil {
		t.Fatalf("Catalog.Export: %v", err)
	}
	var anchors []catalogdoc.MediaAssetClockAnchor
	for _, a := range document.MediaAssetClockAnchors {
		if a.MediaAssetID == assetID {
			anchors = append(anchors, a)
		}
	}
	var starts []catalogdoc.MediaAssetVideoStart
	for _, v := range document.MediaAssetVideoStarts {
		if v.MediaAssetID == assetID {
			starts = append(starts, v)
		}
	}
	return anchors, starts
}

func runTSScanClock(t *testing.T, newStore NewTSScanStore) {
	f := newStore(t)
	ctx := context.Background()
	recordingID, assetID := f.NewOriginal(t, 188, false)
	commit := func(details store.TSDetails) {
		t.Helper()
		source, err := f.Store.GetActiveOriginalForInspection(ctx, recordingID)
		if err != nil {
			t.Fatalf("GetActiveOriginalForInspection: %v", err)
		}
		if applied, err := f.Store.CommitTSInspection(ctx, source, tsInspector, 188, details); err != nil || !applied {
			t.Fatalf("CommitTSInspection = %v, %v, want applied", applied, err)
		}
	}
	jstTime := time.Date(2026, time.December, 23, 12, 3, 15, 0, time.UTC)
	invalidAt, elapsed, pts := int64(188), int64(12_500), int64(1<<33-1)
	details := store.TSDetails{
		Stats: []store.RecordingDropStat{{Pid: 256, Packets: 3, Drops: 2}},
		Positions: []store.RecordingDropPosition{
			{Pid: 256, ByteOffset: 0, ElapsedMs: &elapsed},
			{Pid: 256, ByteOffset: 188},
		},
		ClockAnchor: &store.ClockAnchor{
			JSTTime: jstTime, PCRBase: 1<<33 - 2, ElapsedMs: 2_000, PCRInvalidAtByte: &invalidAt,
		},
		VideoStartPTS: &pts,
	}
	commit(details)

	anchors, starts := clockRows(t, f, assetID)
	wantAnchor := catalogdoc.MediaAssetClockAnchor{
		MediaAssetID: assetID, JSTTime: jstTime, PCRBase: 1<<33 - 2, ElapsedMs: 2_000, PCRInvalidAtByte: &invalidAt,
	}
	if len(anchors) != 1 || !reflect.DeepEqual(anchors[0], wantAnchor) {
		t.Fatalf("clock anchors = %+v, want %+v", anchors, wantAnchor)
	}
	if len(starts) != 1 || starts[0].StartPTS != pts {
		t.Fatalf("video starts = %+v, want PTS %d", starts, pts)
	}
	positions, err := f.Reader.ListRecordingDropPositions(ctx, recordingID)
	if err != nil {
		t.Fatalf("ListRecordingDropPositions: %v", err)
	}
	wantAt := jstTime.Add(10_500 * time.Millisecond)
	if len(positions) != 2 || positions[0].BroadcastAt == nil || !positions[0].BroadcastAt.Equal(wantAt) || positions[1].BroadcastAt != nil {
		t.Fatalf("positions = %+v, want broadcast time %s on the first only", positions, wantAt)
	}

	// 内容が入れ替わった後は、古いアンカーで放送時刻を出さない。
	f.SetScanMarker(t, assetID, 188, 7)
	positions, err = f.Reader.ListRecordingDropPositions(ctx, recordingID)
	if err != nil {
		t.Fatalf("ListRecordingDropPositions after content change: %v", err)
	}
	for _, p := range positions {
		if p.BroadcastAt != nil {
			t.Fatalf("position %+v has a broadcast time from a stale anchor", p)
		}
	}

	// 読み直しで観測できなかった値の行は残さない。
	f.SetScanMarker(t, assetID, 188, 0)
	f.SetInspectionVersion(t, assetID, store.TSInspectionVersion-1)
	commit(store.TSDetails{Stats: details.Stats, Positions: details.Positions})
	if anchors, starts := clockRows(t, f, assetID); len(anchors) != 0 || len(starts) != 0 {
		t.Fatalf("after a replacement without them: anchors = %+v, starts = %+v, want none", anchors, starts)
	}
}

// 版の古い完了は読み直しの対象になる。一方、ドロップ統計の表示には残る（原本を
// 消した録画は読み直せない）。
func runTSScanOlderVersion(t *testing.T, newStore NewTSScanStore) {
	f := newStore(t)
	ctx := context.Background()
	recordingID, assetID := f.NewOriginal(t, 188, false)
	source, err := f.Store.GetActiveOriginalForInspection(ctx, recordingID)
	if err != nil {
		t.Fatalf("GetActiveOriginalForInspection: %v", err)
	}
	stats := []store.RecordingDropStat{{Pid: 256, Packets: 3, Drops: 1}}
	if applied, err := f.Store.CommitTSInspection(ctx, source, tsInspector, 188, store.TSDetails{Stats: stats}); err != nil || !applied {
		t.Fatalf("CommitTSInspection = %v, %v, want applied", applied, err)
	}
	if _, err := f.Store.GetActiveOriginalForInspection(ctx, recordingID); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("after commit: err = %v, want ErrNotFound (the commit writes the current version)", err)
	}

	f.SetInspectionVersion(t, assetID, store.TSInspectionVersion-1)
	candidates, err := f.Store.ListMissingInspectionRecordings(ctx, 0, 10)
	if err != nil {
		t.Fatalf("ListMissingInspectionRecordings: %v", err)
	}
	if !slices.Contains(candidates, recordingID) {
		t.Fatalf("candidates = %v, want recording %d with an older inspection", candidates, recordingID)
	}
	f.SetAssetState(t, assetID, "deleted")
	got, err := f.Reader.ListRecordingDropStats(ctx, recordingID)
	if err != nil {
		t.Fatalf("ListRecordingDropStats: %v", err)
	}
	if !reflect.DeepEqual(got, stats) {
		t.Fatalf("drop stats of a deleted original with an older inspection = %+v, want %+v", got, stats)
	}
}
