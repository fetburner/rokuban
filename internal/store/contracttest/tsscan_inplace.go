package contracttest

import (
	"context"
	"errors"
	"testing"

	"github.com/fetburner/rokuban/internal/store"
)

// InPlaceRegistrar は既存ファイルを指す録画とアセットを登録する store である。
type InPlaceRegistrar interface {
	RegisterInPlace(ctx context.Context, input store.InPlaceInput) (store.InPlaceResult, error)
}

// runTSScanInPlaceInvalidation は、原本の in-place 登録が内容を変えたときだけ計測を捨てることを検査する。
func runTSScanInPlaceInvalidation(t *testing.T, newStore NewTSScanStore) {
	f := newStore(t)
	ctx := context.Background()
	input := f.NewInPlaceOriginalInput(t, "original/first.ts", 188)
	result, err := f.InPlace.RegisterInPlace(ctx, input)
	if err != nil {
		t.Fatal(err)
	}
	id := result.AssetIDs[0]
	source, err := f.Store.GetActiveOriginalForInspection(ctx, result.RecordingID)
	if err != nil {
		t.Fatal(err)
	}
	if applied, err := f.Store.CommitTSInspection(ctx, source, tsInspector, 188, store.TSDetails{}); err != nil || !applied {
		t.Fatalf("initial CommitTSInspection = %v, %v, want applied", applied, err)
	}
	assertCurrentTSScanMarker(t, f, result.RecordingID, 188)
	if _, err := f.InPlace.RegisterInPlace(ctx, input); err != nil {
		t.Fatal(err)
	}
	assertCurrentTSScanMarker(t, f, result.RecordingID, 188) // 同じ active パスの再登録は no-op。
	input.Assets[0].RelPath = "original/blocked.ts"
	if _, err := f.InPlace.RegisterInPlace(ctx, input); !errors.Is(err, store.ErrConflict) {
		t.Fatalf("registration with live copy = %v, want ErrConflict", err)
	}
	assertCurrentTSScanMarker(t, f, result.RecordingID, 188) // 拒否された登録は計測を捨てない。
	f.SetAssetSHA256(t, id)
	assertCurrentTSScanMarker(t, f, result.RecordingID, 188) // 内容のリビジョンとサイズに無い列は計測を捨てない。
	f.SetAssetState(t, id, "deleted")
	input.Assets[0].RelPath = "original/replacement.ts"
	replaced, err := f.InPlace.RegisterInPlace(ctx, input)
	if err != nil {
		t.Fatal(err)
	}
	if replaced.AssetIDs[0] != id {
		t.Fatal("replacement must update the existing logical asset")
	}
	if got := readTSScanSnapshot(t, f, result.RecordingID).ScannedSizeBytes; got != -1 {
		t.Fatalf("scan marker after replacement = %d, want none", got)
	}
}

// runTSScanInPlaceReplacementInFlight は、読み出しの後に in-place 登録で内容が変わった原本への置き換えが書かれないことを検査する。
func runTSScanInPlaceReplacementInFlight(t *testing.T, newStore NewTSScanStore) {
	for _, otherStore := range []bool{false, true} {
		name := "same_store"
		if otherStore {
			name = "other_store"
		}
		t.Run(name, func(t *testing.T) {
			f := newStore(t)
			ctx := context.Background()
			input := f.NewInPlaceOriginalInput(t, "original/first.ts", 188)
			result, err := f.InPlace.RegisterInPlace(ctx, input)
			if err != nil {
				t.Fatal(err)
			}
			source, err := f.Store.GetActiveOriginalForInspection(ctx, result.RecordingID)
			if err != nil {
				t.Fatal(err)
			}
			writer := f.InPlace
			if otherStore {
				writer = f.OtherStoreInPlace
			} else {
				f.SetAssetState(t, source.ID, "deleted")
			}
			input.Assets[0].RelPath = "original/replacement.ts"
			replaced, err := writer.RegisterInPlace(ctx, input)
			if err != nil {
				t.Fatal(err)
			}
			if replaced.AssetIDs[0] != source.ID {
				t.Fatal("replacement did not update original")
			}
			applied, err := f.Store.CommitTSInspection(ctx, source, tsInspector, 188, store.TSDetails{Stats: []store.RecordingDropStat{{Pid: 256, Packets: 1}}})
			if err != nil || applied {
				t.Fatalf("stale CommitTSInspection = %v, %v, want false, nil", applied, err)
			}
			if got := readTSScanSnapshot(t, f, result.RecordingID); len(got.Stats) != 0 || got.ScannedSizeBytes != -1 {
				t.Fatalf("stale scan wrote %d stats and marker %d, want none", len(got.Stats), got.ScannedSizeBytes)
			}
			fresh, err := f.Store.GetActiveOriginalForInspection(ctx, result.RecordingID)
			if err != nil {
				t.Fatal(err)
			}
			if applied, err := f.Store.CommitTSInspection(ctx, fresh, tsInspector, 188, store.TSDetails{}); err != nil || !applied {
				t.Fatalf("fresh CommitTSInspection = %v, %v, want applied", applied, err)
			}
			assertCurrentTSScanMarker(t, f, result.RecordingID, 188)
		})
	}
}

// runTSScanCatalogRestoreInFlight は、読み出しの後に catalog の復元で内容のリビジョンが進んだ原本への置き換えが書かれないことを検査する。
func runTSScanCatalogRestoreInFlight(t *testing.T, newStore NewTSScanStore) {
	f := newStore(t)
	ctx := context.Background()
	recordingID, _ := f.NewOriginal(t, 6, false)
	source, err := f.Store.GetActiveOriginalForInspection(ctx, recordingID)
	if err != nil {
		t.Fatal(err)
	}
	document, err := f.Catalog.Export(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.Catalog.Restore(ctx, document, store.RestoreOptions{}); err != nil {
		t.Fatal(err)
	}
	applied, err := f.Store.CommitTSInspection(ctx, source, tsInspector, 6, store.TSDetails{Stats: []store.RecordingDropStat{{Pid: 256, Packets: 1}}})
	if err != nil || applied {
		t.Fatalf("CommitTSInspection after catalog restore = %v, %v, want false, nil", applied, err)
	}
	if got := readTSScanSnapshot(t, f, recordingID); len(got.Stats) != 0 || got.ScannedSizeBytes != -1 {
		t.Fatalf("scan after catalog restore wrote %d stats and marker %d, want none", len(got.Stats), got.ScannedSizeBytes)
	}
	fresh, err := f.Store.GetActiveOriginalForInspection(ctx, recordingID)
	if err != nil {
		t.Fatal(err)
	}
	if applied, err := f.Store.CommitTSInspection(ctx, fresh, tsInspector, 6, store.TSDetails{}); err != nil || !applied {
		t.Fatalf("fresh CommitTSInspection after catalog restore = %v, %v, want applied", applied, err)
	}
}

// runTSScanStaleRevisionMarkers は、内容のリビジョンが現在と違う印を計測済みとみなさないことを検査する。
// 同じ古いサイズの印は Export に出さず、現在のリビジョンの印は古いサイズでも出す。
func runTSScanStaleRevisionMarkers(t *testing.T, newStore NewTSScanStore) {
	f := newStore(t)
	ctx := context.Background()
	input := f.NewInPlaceOriginalInput(t, "original/first.ts", 188)
	result, err := f.InPlace.RegisterInPlace(ctx, input)
	if err != nil {
		t.Fatal(err)
	}
	id := result.AssetIDs[0]
	oldSource, err := f.Store.GetActiveOriginalForInspection(ctx, result.RecordingID)
	if err != nil {
		t.Fatal(err)
	}
	// 内容を差し替えてリビジョンを進める。差し替えは印を消すので、古いリビジョンの印は後から書く。
	f.SetAssetState(t, id, "deleted")
	input.Assets[0].RelPath = "original/replacement.ts"
	if _, err := f.InPlace.RegisterInPlace(ctx, input); err != nil {
		t.Fatal(err)
	}
	current, err := f.Store.GetActiveOriginalForInspection(ctx, result.RecordingID)
	if err != nil {
		t.Fatal(err)
	}
	if current.ContentRevision == oldSource.ContentRevision {
		t.Fatal("in-place replacement did not advance the content revision")
	}

	f.SetScanMarker(t, id, 188, oldSource.ContentRevision)
	if got := readTSScanSnapshot(t, f, result.RecordingID).ScannedSizeBytes; got != -1 {
		t.Fatalf("Catalog.Export.MediaAssetTSScans with a marker of an old revision and matching size = %d, want none", got)
	}
	if asset, err := f.Store.GetActiveOriginalForInspection(ctx, result.RecordingID); err != nil || asset.ID != id {
		t.Fatalf("GetActiveOriginalForInspection with a marker of an old revision = %+v, %v, want asset %d", asset, err, id)
	}

	f.SetScanMarker(t, id, 187, current.ContentRevision)
	if got := readTSScanSnapshot(t, f, result.RecordingID).ScannedSizeBytes; got != 187 {
		t.Fatalf("Catalog.Export.MediaAssetTSScans with a current-revision marker of a stale size = %d, want 187", got)
	}
	if asset, err := f.Store.GetActiveOriginalForInspection(ctx, result.RecordingID); err != nil || asset.ID != id {
		t.Fatalf("GetActiveOriginalForInspection with a current-revision marker of a stale size = %+v, %v, want asset %d", asset, err, id)
	}
}
