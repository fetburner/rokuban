package store_test

import (
	"errors"
	"reflect"
	"testing"

	"github.com/fetburner/rokuban/internal/chapters"
	"github.com/fetburner/rokuban/internal/store"
)

// TestPlanEncodedPublish は旧 worker の公開計画の真理値表を、期待値のリテラルで固定する。
func TestPlanEncodedPublish(t *testing.T) {
	keepA := []chapters.Range{{StartMs: 0, EndMs: 1000}}
	keepB := []chapters.Range{{StartMs: 0, EndMs: 2000}}
	num := func(n int64) *int64 { return &n }
	type observed struct {
		compare bool
		gen     *int64
	}
	noCompare := observed{}
	sawNoRow := observed{compare: true}
	saw := func(n int64) observed { return observed{compare: true, gen: num(n)} }
	asset := func(state string, generation int64, keep []chapters.Range) *store.EncodedAssetObservation {
		return &store.EncodedAssetObservation{Active: state == "active", DerivedGeneration: generation, KeepRanges: keep}
	}
	input := func(cut bool, keep []chapters.Range) store.EncodedPublishInput {
		return store.EncodedPublishInput{Cut: cut, KeepRanges: keep}
	}
	pending := func(cut bool, keep []chapters.Range, generation int64) store.EncodedPublishInput {
		in := input(cut, keep)
		in.Object = store.NewPublishedObject(store.PendingMediaAssetCopy{RelPath: "encoded/pending.mp4", DerivedGeneration: generation}, 1, [32]byte{})
		return in
	}
	// 採用の行は cut の入力と、行の keep（keepB）をずらした状態で作る。cut でない入力だと、active な行は
	// 採用の有無に関係なく EncodedPublishSkipAssetSatisfied で飛ばされ、!active の条件を区別できない。
	// keep をずらすと committed が false になり、採用の有無で結果が Stale と ActiveCutProtected に分かれる。
	adoptionInput := pending(true, keepA, 5)
	adoptionState := store.EncodedPublishState{
		Desired: true, ChapterOwned: true, CurrentCutKeep: keepA, EncodedAsset: asset("inactive", 5, keepB),
	}
	state := func(asset *store.EncodedAssetObservation) store.EncodedPublishState {
		return store.EncodedPublishState{Desired: true, EncodedAsset: asset}
	}
	tests := []struct {
		name     string
		input    store.EncodedPublishInput
		state    store.EncodedPublishState
		previous observed
		want     store.EncodedPublishPlan
	}{
		{"no row, first observation", input(false, nil), state(nil), noCompare, store.EncodedPublishPlan{}},
		{"no row, previous empty", input(false, nil), state(nil), sawNoRow, store.EncodedPublishPlan{}},
		{"matching pending copy after empty observation", adoptionInput, adoptionState, sawNoRow, store.EncodedPublishPlan{ObservedGeneration: num(5)}},
		{"without a reserved object, the new row advanced", func() store.EncodedPublishInput {
			in := adoptionInput
			in.Object = store.PublishedObject{}
			return in
		}(), adoptionState, sawNoRow, store.EncodedPublishPlan{
			ObservedGeneration: num(5), Skip: true, SkipReason: store.EncodedPublishSkipAssetAdvanced,
		}},
		{"existing observation is not replaced by the pending copy", adoptionInput, adoptionState, saw(4), store.EncodedPublishPlan{
			ObservedGeneration: num(5), Skip: true, SkipReason: store.EncodedPublishSkipAssetAdvanced,
		}},
		{"active row is not adopted as the pending copy", adoptionInput, store.EncodedPublishState{
			Desired: true, ChapterOwned: true, CurrentCutKeep: keepA, EncodedAsset: asset("active", 5, keepB),
		}, sawNoRow, store.EncodedPublishPlan{ObservedGeneration: num(5), Replaces: true, Stale: true}},
		{"different generation is not adopted as the pending copy", adoptionInput, store.EncodedPublishState{
			Desired: true, ChapterOwned: true, CurrentCutKeep: keepA, EncodedAsset: asset("inactive", 6, keepB),
		}, sawNoRow, store.EncodedPublishPlan{
			ObservedGeneration: num(6), Skip: true, SkipReason: store.EncodedPublishSkipAssetAdvanced,
		}},
		{"no row, previous had a path", input(false, nil), state(nil), saw(1), store.EncodedPublishPlan{Skip: true, SkipReason: store.EncodedPublishSkipAssetAdvanced}},
		{"no row, previous had a generation 0 row", input(false, nil), state(nil), saw(0), store.EncodedPublishPlan{Skip: true, SkipReason: store.EncodedPublishSkipAssetAdvanced}},
		{"generation 0 row, previous had no row", input(false, nil), state(asset("tombstone", 0, nil)), sawNoRow, store.EncodedPublishPlan{ObservedGeneration: num(0), Skip: true, SkipReason: store.EncodedPublishSkipAssetAdvanced}},
		{"active non-cut", input(false, nil), state(asset("active", 1, nil)), noCompare, store.EncodedPublishPlan{ObservedGeneration: num(1), Skip: true, SkipReason: store.EncodedPublishSkipAssetSatisfied}},
		{"active non-cut, moved", input(false, nil), state(asset("active", 2, nil)), saw(1), store.EncodedPublishPlan{ObservedGeneration: num(2), Skip: true, SkipReason: store.EncodedPublishSkipAssetSatisfied}},
		{"active cut, same keep", input(true, keepA), store.EncodedPublishState{Desired: true, ChapterOwned: true, CurrentCutKeep: keepA, EncodedAsset: asset("active", 1, keepA)}, noCompare, store.EncodedPublishPlan{ObservedGeneration: num(1), Replaces: true, Skip: true, SkipReason: store.EncodedPublishSkipAssetSatisfied}},
		{"active cut rebuild, different keep", func() store.EncodedPublishInput {
			in := input(true, keepB)
			in.HasRebuildRequest = true
			in.RequestedKeep = keepB
			return in
		}(), store.EncodedPublishState{Desired: true, HasRebuildRequest: true, RebuildRequestKeep: keepB, EncodedAsset: asset("active", 1, keepA)}, noCompare, store.EncodedPublishPlan{ObservedGeneration: num(1), Replaces: true}},
		{"active cut ordinary cannot replace", input(true, keepB), store.EncodedPublishState{Desired: true, ChapterOwned: true, CurrentCutKeep: keepB, EncodedAsset: asset("active", 1, keepA)}, noCompare, store.EncodedPublishPlan{ObservedGeneration: num(1), Replaces: true, Skip: true, SkipReason: store.EncodedPublishSkipActiveCutProtected}},
		{"active cut, different keep, moved", input(true, keepB), store.EncodedPublishState{Desired: true, ChapterOwned: true, CurrentCutKeep: keepB, EncodedAsset: asset("active", 2, keepA)}, saw(1), store.EncodedPublishPlan{ObservedGeneration: num(2), Replaces: true, Stale: true}},
		{"active cut, same keep, moved", input(true, keepA), store.EncodedPublishState{Desired: true, ChapterOwned: true, CurrentCutKeep: keepA, EncodedAsset: asset("active", 2, keepA)}, saw(1), store.EncodedPublishPlan{ObservedGeneration: num(2), Replaces: true, Skip: true, SkipReason: store.EncodedPublishSkipAssetSatisfied}},
		{"tombstone, unmoved", input(false, nil), state(asset("tombstone", 1, nil)), saw(1), store.EncodedPublishPlan{ObservedGeneration: num(1)}},
		{"tombstone, moved", input(false, nil), state(asset("tombstone", 2, nil)), saw(1), store.EncodedPublishPlan{ObservedGeneration: num(2), Skip: true, SkipReason: store.EncodedPublishSkipAssetAdvanced}},
		{"deleting cut, moved", input(true, keepA), store.EncodedPublishState{Desired: true, ChapterOwned: true, CurrentCutKeep: keepA, EncodedAsset: asset("deleting", 2, keepA)}, saw(1), store.EncodedPublishPlan{ObservedGeneration: num(2), Skip: true, SkipReason: store.EncodedPublishSkipAssetAdvanced}},
		{"deleting cut, first observation", input(true, keepA), store.EncodedPublishState{Desired: true, ChapterOwned: true, CurrentCutKeep: keepA, EncodedAsset: asset("deleting", 2, keepA)}, noCompare, store.EncodedPublishPlan{ObservedGeneration: num(2)}},
		{"desired profile was removed", input(false, nil), store.EncodedPublishState{EncodedAsset: asset("active", 1, nil)}, noCompare, store.EncodedPublishPlan{ObservedGeneration: num(1), Skip: true, SkipReason: store.EncodedPublishSkipDesiredProfileExcluded}},
		{"rebuild request missing", func() store.EncodedPublishInput {
			in := input(true, keepA)
			in.HasRebuildRequest = true
			in.RequestedKeep = keepA
			return in
		}(), store.EncodedPublishState{Desired: true}, noCompare, store.EncodedPublishPlan{Skip: true, SkipReason: store.EncodedPublishSkipRebuildRequestMissing}},
		{"rebuild request overwritten", func() store.EncodedPublishInput {
			in := input(true, keepA)
			in.HasRebuildRequest = true
			in.RequestedKeep = keepA
			return in
		}(), store.EncodedPublishState{Desired: true, HasRebuildRequest: true, RebuildRequestKeep: keepB}, noCompare, store.EncodedPublishPlan{Skip: true, SkipReason: store.EncodedPublishSkipRebuildRequestOverwritten}},
		{"rebuild request matches, no asset", func() store.EncodedPublishInput {
			in := input(true, keepA)
			in.HasRebuildRequest = true
			in.RequestedKeep = keepA
			return in
		}(), store.EncodedPublishState{Desired: true, HasRebuildRequest: true, RebuildRequestKeep: keepA}, noCompare, store.EncodedPublishPlan{}},
		{"ordinary cut owned and unchanged, no asset", input(true, keepA), store.EncodedPublishState{Desired: true, ChapterOwned: true, CurrentCutKeep: keepA}, noCompare, store.EncodedPublishPlan{}},
		{"ordinary cut lost ownership", input(true, keepA), store.EncodedPublishState{Desired: true, CurrentCutKeep: keepA}, noCompare, store.EncodedPublishPlan{Skip: true, SkipReason: store.EncodedPublishSkipCutOwnershipMissing}},
		{"ordinary cut keep changed", input(true, keepA), store.EncodedPublishState{Desired: true, ChapterOwned: true, CurrentCutKeep: keepB}, noCompare, store.EncodedPublishPlan{Skip: true, SkipReason: store.EncodedPublishSkipCutKeepChanged}},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			in := tt.input
			in.ObservedGeneration = tt.previous.gen
			got := store.PlanEncodedPublish(in, tt.state, tt.previous.compare)
			if !reflect.DeepEqual(got, tt.want) {
				t.Fatalf("PlanEncodedPublish = %+v, want %+v", got, tt.want)
			}
		})
	}
}

// TestPendingMediaAssetCopyValidate は入力検証の条件と境界値を固定する。
func TestPendingMediaAssetCopyValidate(t *testing.T) {
	profile := "h264"
	emptyProfile := ""
	tests := []struct {
		name    string
		input   store.PendingMediaAssetCopy
		wantErr string
	}{
		{name: "thumbnail", input: store.PendingMediaAssetCopy{RecordingID: 1, Kind: store.AssetKindThumbnail, SizeBytes: 0, DerivedGeneration: 0}},
		{name: "encoded with profile", input: store.PendingMediaAssetCopy{RecordingID: 1, Kind: store.AssetKindEncoded, Profile: &profile, SizeBytes: 1, DerivedGeneration: 1}},
		{name: "seek tiles", input: store.PendingMediaAssetCopy{RecordingID: 1, Kind: store.AssetKindSeekTiles, SizeBytes: 1, DerivedGeneration: 1}},
		{name: "non-derived kind", input: store.PendingMediaAssetCopy{RecordingID: 1, Kind: store.AssetKindOriginal}, wantErr: `pending copy kind "original" is not a derived media asset`},
		{name: "unknown kind", input: store.PendingMediaAssetCopy{RecordingID: 1, Kind: "future_kind"}, wantErr: `pending copy kind "future_kind" is not a derived media asset`},
		{name: "recording id is zero", input: store.PendingMediaAssetCopy{Kind: store.AssetKindThumbnail}, wantErr: "pending copy requires a positive recording ID and non-negative size and generation"},
		{name: "recording id is negative", input: store.PendingMediaAssetCopy{RecordingID: -1, Kind: store.AssetKindThumbnail}, wantErr: "pending copy requires a positive recording ID and non-negative size and generation"},
		{name: "size is negative", input: store.PendingMediaAssetCopy{RecordingID: 1, Kind: store.AssetKindThumbnail, SizeBytes: -1}, wantErr: "pending copy requires a positive recording ID and non-negative size and generation"},
		{name: "generation is negative", input: store.PendingMediaAssetCopy{RecordingID: 1, Kind: store.AssetKindThumbnail, DerivedGeneration: -1}, wantErr: "pending copy requires a positive recording ID and non-negative size and generation"},
		{name: "kind validation precedes numeric validation", input: store.PendingMediaAssetCopy{Kind: store.AssetKindOriginal, RecordingID: 0}, wantErr: `pending copy kind "original" is not a derived media asset`},
		{name: "numeric validation precedes profile validation", input: store.PendingMediaAssetCopy{Kind: store.AssetKindEncoded, RecordingID: 0, Profile: &emptyProfile}, wantErr: "pending copy requires a positive recording ID and non-negative size and generation"},
		{name: "encoded profile is missing", input: store.PendingMediaAssetCopy{RecordingID: 1, Kind: store.AssetKindEncoded}, wantErr: "an encoded or subtitle pending copy requires a profile; other derived kinds must not have one"},
		{name: "encoded profile is empty", input: store.PendingMediaAssetCopy{RecordingID: 1, Kind: store.AssetKindEncoded, Profile: &emptyProfile}, wantErr: "an encoded or subtitle pending copy requires a profile; other derived kinds must not have one"},
		{name: "thumbnail must not have profile", input: store.PendingMediaAssetCopy{RecordingID: 1, Kind: store.AssetKindThumbnail, Profile: &profile}, wantErr: "an encoded or subtitle pending copy requires a profile; other derived kinds must not have one"},
		{name: "thumbnail accepts empty profile", input: store.PendingMediaAssetCopy{RecordingID: 1, Kind: store.AssetKindThumbnail, Profile: &emptyProfile}},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			err := tt.input.Validate()
			if tt.wantErr == "" {
				if err != nil {
					t.Fatalf("Validate() = %v, want nil", err)
				}
				return
			}
			if err == nil || err.Error() != tt.wantErr {
				t.Fatalf("Validate() = %v, want %q", err, tt.wantErr)
			}
		})
	}
}

// TestCheckPendingMediaAssetCopyGeneration は、世代の再利用と新規予約を分ける境界を固定する。
func TestCheckPendingMediaAssetCopyGeneration(t *testing.T) {
	tests := []struct {
		name                   string
		derived, max           int64
		reserveNewGeneration   bool
		wantGenerationAdvanced bool
	}{
		{name: "no existing copy", derived: 0, max: -1, reserveNewGeneration: true},
		{name: "same generation can resume", derived: 5, max: 5},
		{name: "same generation cannot be newly reserved", derived: 5, max: 5, reserveNewGeneration: true, wantGenerationAdvanced: true},
		{name: "lower generation is rejected", derived: 4, max: 5, wantGenerationAdvanced: true},
		{name: "lower generation is rejected when reserving", derived: 4, max: 5, reserveNewGeneration: true, wantGenerationAdvanced: true},
		{name: "higher generation can be reserved", derived: 6, max: 5, reserveNewGeneration: true},
		{name: "higher generation is allowed without reserve flag", derived: 6, max: 5},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			err := store.CheckPendingMediaAssetCopyGeneration(tt.derived, tt.max, tt.reserveNewGeneration)
			if got := errors.Is(err, store.ErrGenerationAdvanced); got != tt.wantGenerationAdvanced {
				t.Fatalf("CheckPendingMediaAssetCopyGeneration(%d, %d, %t) = %v, errors.Is(ErrGenerationAdvanced) %t; want %t",
					tt.derived, tt.max, tt.reserveNewGeneration, err, got, tt.wantGenerationAdvanced)
			}
			if !tt.wantGenerationAdvanced && err != nil {
				t.Fatalf("CheckPendingMediaAssetCopyGeneration(%d, %d, %t) = %v, want nil",
					tt.derived, tt.max, tt.reserveNewGeneration, err)
			}
		})
	}
}

// TestPublishedObject は、公開の値がキーと世代を予約から、サイズと SHA-256 を成果物から取り、
// ゼロ値と空のキー・正でないサイズを拒むことを固定する。
func TestPublishedObject(t *testing.T) {
	sum := [32]byte{1, 2, 3}
	object := store.NewPublishedObject(store.PendingMediaAssetCopy{
		RecordingID: 7, Kind: store.AssetKindThumbnail, RelPath: "thumbnails/7.g3.jpg", SizeBytes: 99, DerivedGeneration: 3,
	}, 42, sum)
	if object.RelPath() != "thumbnails/7.g3.jpg" || object.DerivedGeneration() != 3 || object.SizeBytes() != 42 {
		t.Fatalf("object = (%q, %d, %d), want the reserved key and generation and the uploaded size 42",
			object.RelPath(), object.DerivedGeneration(), object.SizeBytes())
	}
	got := object.SHA256()
	if len(got) != 32 || got[0] != 1 || got[1] != 2 || got[2] != 3 {
		t.Fatalf("SHA256() = %x, want the uploaded checksum", got)
	}
	got[0] = 0xff
	if again := object.SHA256(); again[0] != 1 {
		t.Fatalf("SHA256() shares its storage with the caller: got %x after writing to an earlier result", again)
	}
	if err := object.Validate(); err != nil {
		t.Fatalf("Validate() = %v, want nil", err)
	}
	for name, invalid := range map[string]store.PublishedObject{
		"zero value": {},
		"empty key":  store.NewPublishedObject(store.PendingMediaAssetCopy{DerivedGeneration: 1}, 42, sum),
		"empty file": store.NewPublishedObject(store.PendingMediaAssetCopy{RelPath: "thumbnails/7.jpg"}, 0, sum),
	} {
		if err := invalid.Validate(); !errors.Is(err, store.ErrInvalidPublishedObject) {
			t.Errorf("%s: Validate() = %v, want ErrInvalidPublishedObject", name, err)
		}
	}
}
