package contracttest

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"testing"

	"github.com/fetburner/rokuban/internal/store"
)

// RunSmallThumbnail は小さいサムネイル（thumb_sm）の公開・候補・配信の契約を実行する。
// 同じ世代の本体（derived_generation）から作った小さい版だけが対応する。本体が作り直されて世代が進むと、
// 古い小さい版は配信されず（本体へ戻す）、候補に戻る。
func RunSmallThumbnail(t *testing.T, newFixture NewMediaFixture) {
	t.Helper()
	t.Run("small thumbnail publication removes its candidate and serves", func(t *testing.T) { runSmallThumbnailPublication(t, newFixture) })
	t.Run("small thumbnail publication refuses a source generation that is not the active body", func(t *testing.T) { runSmallThumbnailSourceMismatch(t, newFixture) })
	t.Run("small thumbnail publication refuses while the same source generation has an active small thumbnail", func(t *testing.T) { runSmallThumbnailSameSource(t, newFixture) })
	t.Run("remade body makes the old small thumbnail a candidate and stops serving it", func(t *testing.T) { runSmallThumbnailRemadeBody(t, newFixture) })
	t.Run("trashed recordings have no small thumbnail candidate or publication", func(t *testing.T) { runSmallThumbnailTrashedCandidate(t, newFixture) })
	t.Run("small thumbnail serving is not found when trashed", func(t *testing.T) { runSmallThumbnailTrashedServing(t, newFixture) })
	t.Run("small thumbnail serving is not found without a row or a readable copy", func(t *testing.T) { runSmallThumbnailServingRows(t, newFixture) })
}

// smallThumbSHA は検査用の 32 バイトの sha256 を返す。値は検査ごとに固定の繰り返しバイトである。
func smallThumbSHA(b byte) []byte {
	return bytes.Repeat([]byte{b}, 32)
}

// publishSmallThumbBody は録画の本体サムネイルを公開する。
// expected が nil なら新規の公開、非 nil なら既存の本体の作り直しとして公開する（世代が進む）。
func publishSmallThumbBody(t *testing.T, f MediaFixture, id, originalID int64, relPath string, sha []byte, generation int64, expected *store.ThumbnailObservation) {
	t.Helper()
	ok, err := f.Publisher.PublishThumbnail(context.Background(), store.ThumbnailPublishInput{
		RecordingID: id, RelPath: relPath, SizeBytes: 10, SeekMs: 51, InputAssetID: originalID,
		DerivedGeneration: generation, SHA256: sha, Expected: expected,
	}, func() error { return nil })
	if err != nil || !ok {
		t.Fatalf("publishing body thumbnail %q = (%v, %v), want (true, nil)", relPath, ok, err)
	}
}

// publishSmallThumb は小さいサムネイルを公開し、publish の呼び出し回数と結果を返す。
// sourceGeneration は縮小元にした本体の世代、generation は小さい版自身の世代である。
func publishSmallThumb(f MediaFixture, id int64, relPath string, sha []byte, sourceGeneration, generation int64) (bool, int, error) {
	calls := 0
	published, err := f.Publisher.PublishSmallThumbnail(context.Background(), store.SmallThumbnailPublishInput{
		RecordingID: id, RelPath: relPath, SizeBytes: 320, DerivedGeneration: generation,
		SHA256: sha, SourceGeneration: sourceGeneration, PendingCopy: false,
	}, func() error { calls++; return nil })
	return published, calls, err
}

// smallThumbCandidate は録画 id が小さいサムネイルの候補に出ていればその行を返す。
func smallThumbCandidate(t *testing.T, f MediaFixture, id int64) (store.SmallThumbnailCandidate, bool) {
	t.Helper()
	rows, err := f.Reconcile.ListMissingSmallThumbnailRecordings(context.Background(), store.MediaReconcilePage{AfterRecordingID: id - 1, RowLimit: 100})
	if err != nil {
		t.Fatalf("ListMissingSmallThumbnailRecordings: %v", err)
	}
	for _, row := range rows {
		if row.RecordingID == id {
			return row, true
		}
	}
	return store.SmallThumbnailCandidate{}, false
}

func runSmallThumbnailPublication(t *testing.T, newFixture NewMediaFixture) {
	f := newFixture(t)
	ctx := context.Background()
	id := f.NewRecording(t)
	original := f.NewAsset(t, id, "original", nil, fmt.Sprintf("sites/%s/%d/original.m2ts", f.Site, id), "active")
	bodyPath := fmt.Sprintf("thumbnails/%d.jpg", id)
	publishSmallThumbBody(t, f, id, original, bodyPath, smallThumbSHA(0x11), 0, nil)

	cand, ok := smallThumbCandidate(t, f, id)
	if !ok || cand.RelPath != bodyPath || cand.SourceGeneration != 0 || cand.Store == "" {
		t.Fatalf("candidate = %+v (found %v), want recording %d with body %q at generation 0 and a store", cand, ok, id, bodyPath)
	}
	smallPath := fmt.Sprintf("thumbnails/%d_sm.jpg", id)
	published, calls, err := publishSmallThumb(f, id, smallPath, smallThumbSHA(0x21), 0, 0)
	if err != nil || !published || calls != 1 {
		t.Fatalf("PublishSmallThumbnail = (%v, %v) with %d publish calls, want (true, nil) and one call", published, err, calls)
	}
	if _, ok := smallThumbCandidate(t, f, id); ok {
		t.Fatalf("recording %d is still a small thumbnail candidate after publication", id)
	}
	asset, err := f.Serving.GetSmallThumbnailMediaAssetForServing(ctx, id)
	if err != nil {
		t.Fatalf("GetSmallThumbnailMediaAssetForServing after publication: %v", err)
	}
	if asset.RelPath != smallPath {
		t.Fatalf("serving rel_path = %q, want %q", asset.RelPath, smallPath)
	}
}

func runSmallThumbnailSourceMismatch(t *testing.T, newFixture NewMediaFixture) {
	f := newFixture(t)
	ctx := context.Background()
	id := f.NewRecording(t)
	original := f.NewAsset(t, id, "original", nil, fmt.Sprintf("sites/%s/%d/original.m2ts", f.Site, id), "active")
	publishSmallThumbBody(t, f, id, original, fmt.Sprintf("thumbnails/%d.jpg", id), smallThumbSHA(0x11), 0, nil)

	// 現行の本体は世代 0。世代 5 を縮小元にした公開は、別のコマとして拒む。
	published, calls, err := publishSmallThumb(f, id, fmt.Sprintf("thumbnails/%d_sm.jpg", id), smallThumbSHA(0x21), 5, 0)
	if err != nil || published || calls != 0 {
		t.Fatalf("PublishSmallThumbnail with a non-active source generation = (%v, %v) with %d publish calls, want (false, nil) and none", published, err, calls)
	}
	if _, err := f.Serving.GetSmallThumbnailMediaAssetForServing(ctx, id); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("serving after a refused source error = %v, want ErrNotFound", err)
	}
	if cand, ok := smallThumbCandidate(t, f, id); !ok || cand.SourceGeneration != 0 {
		t.Fatalf("candidate after a refused source = %+v (found %v), want the active body at generation 0", cand, ok)
	}
}

func runSmallThumbnailSameSource(t *testing.T, newFixture NewMediaFixture) {
	f := newFixture(t)
	ctx := context.Background()
	id := f.NewRecording(t)
	original := f.NewAsset(t, id, "original", nil, fmt.Sprintf("sites/%s/%d/original.m2ts", f.Site, id), "active")
	publishSmallThumbBody(t, f, id, original, fmt.Sprintf("thumbnails/%d.jpg", id), smallThumbSHA(0x11), 0, nil)

	firstPath := fmt.Sprintf("thumbnails/%d_sm.jpg", id)
	if published, calls, err := publishSmallThumb(f, id, firstPath, smallThumbSHA(0x21), 0, 0); err != nil || !published || calls != 1 {
		t.Fatalf("first PublishSmallThumbnail = (%v, %v) with %d calls, want (true, nil) and one call", published, err, calls)
	}
	published, calls, err := publishSmallThumb(f, id, fmt.Sprintf("thumbnails/%d_sm_again.jpg", id), smallThumbSHA(0x22), 0, 0)
	if err != nil || published || calls != 0 {
		t.Fatalf("second PublishSmallThumbnail with the same source generation = (%v, %v) with %d calls, want (false, nil) and none", published, err, calls)
	}
	asset, err := f.Serving.GetSmallThumbnailMediaAssetForServing(ctx, id)
	if err != nil || asset.RelPath != firstPath {
		t.Fatalf("serving after a refused duplicate = (%q, %v), want %q", asset.RelPath, err, firstPath)
	}
}

func runSmallThumbnailRemadeBody(t *testing.T, newFixture NewMediaFixture) {
	f := newFixture(t)
	ctx := context.Background()
	id := f.NewRecording(t)
	original := f.NewAsset(t, id, "original", nil, fmt.Sprintf("sites/%s/%d/original.m2ts", f.Site, id), "active")
	bodyPath := fmt.Sprintf("thumbnails/%d.jpg", id)
	publishSmallThumbBody(t, f, id, original, bodyPath, smallThumbSHA(0x11), 0, nil)
	oldSmallPath := fmt.Sprintf("thumbnails/%d_sm.jpg", id)
	if published, calls, err := publishSmallThumb(f, id, oldSmallPath, smallThumbSHA(0x21), 0, 0); err != nil || !published || calls != 1 {
		t.Fatalf("publishing small thumbnail of generation 0 = (%v, %v) with %d calls, want (true, nil) and one call", published, err, calls)
	}

	// 本体を作り直すと世代が 1 に進む。古い小さい版（世代 0 から作った）は配信されず、候補に戻る。
	before, err := f.Serving.GetThumbnailMediaAssetForServing(ctx, id)
	if err != nil {
		t.Fatalf("reading body thumbnail before remake: %v", err)
	}
	seek := int64(51)
	publishSmallThumbBody(t, f, id, original, fmt.Sprintf("thumbnails/%d_next.jpg", id), smallThumbSHA(0x12), 1, &store.ThumbnailObservation{
		ID: before.ID, Store: before.Store, RelPath: bodyPath, SeekMs: &seek,
	})
	cand, ok := smallThumbCandidate(t, f, id)
	if !ok || cand.SourceGeneration != 1 {
		t.Fatalf("candidate after remake = %+v (found %v), want the active body at generation 1", cand, ok)
	}
	if _, err := f.Serving.GetSmallThumbnailMediaAssetForServing(ctx, id); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("serving the old small thumbnail after remake error = %v, want ErrNotFound (fall back to the body)", err)
	}
	// 世代 0 から作った小さい版は、今の本体（世代 1）とは一致しないので公開されない。
	if published, calls, err := publishSmallThumb(f, id, fmt.Sprintf("thumbnails/%d_sm_stale.jpg", id), smallThumbSHA(0x23), 0, 1); err != nil || published || calls != 0 {
		t.Fatalf("publishing against the old source generation = (%v, %v) with %d calls, want (false, nil) and none", published, err, calls)
	}

	newSmallPath := fmt.Sprintf("thumbnails/%d_sm_new.jpg", id)
	if published, calls, err := publishSmallThumb(f, id, newSmallPath, smallThumbSHA(0x22), 1, 1); err != nil || !published || calls != 1 {
		t.Fatalf("publishing small thumbnail of generation 1 = (%v, %v) with %d calls, want (true, nil) and one call", published, err, calls)
	}
	if _, ok := smallThumbCandidate(t, f, id); ok {
		t.Fatalf("recording %d is still a candidate after the new small thumbnail", id)
	}
	served, err := f.Serving.GetSmallThumbnailMediaAssetForServing(ctx, id)
	if err != nil || served.RelPath != newSmallPath {
		t.Fatalf("serving after the new small thumbnail = (%q, %v), want %q", served.RelPath, err, newSmallPath)
	}
}

func runSmallThumbnailTrashedCandidate(t *testing.T, newFixture NewMediaFixture) {
	f := newFixture(t)
	id := f.NewRecording(t)
	original := f.NewAsset(t, id, "original", nil, fmt.Sprintf("sites/%s/%d/original.m2ts", f.Site, id), "active")
	publishSmallThumbBody(t, f, id, original, fmt.Sprintf("thumbnails/%d.jpg", id), smallThumbSHA(0x11), 0, nil)
	if _, ok := smallThumbCandidate(t, f, id); !ok {
		t.Fatalf("recording %d is not a candidate before trashing", id)
	}
	f.SetRecordingTrashed(t, id)
	if _, ok := smallThumbCandidate(t, f, id); ok {
		t.Fatalf("trashed recording %d is a small thumbnail candidate", id)
	}
	published, calls, err := publishSmallThumb(f, id, fmt.Sprintf("thumbnails/%d_sm.jpg", id), smallThumbSHA(0x21), 0, 0)
	if err != nil || published || calls != 0 {
		t.Fatalf("PublishSmallThumbnail on a trashed recording = (%v, %v) with %d calls, want (false, nil) and none", published, err, calls)
	}
}

func runSmallThumbnailTrashedServing(t *testing.T, newFixture NewMediaFixture) {
	f := newFixture(t)
	ctx := context.Background()
	id := f.NewRecording(t)
	original := f.NewAsset(t, id, "original", nil, fmt.Sprintf("sites/%s/%d/original.m2ts", f.Site, id), "active")
	publishSmallThumbBody(t, f, id, original, fmt.Sprintf("thumbnails/%d.jpg", id), smallThumbSHA(0x11), 0, nil)
	if published, calls, err := publishSmallThumb(f, id, fmt.Sprintf("thumbnails/%d_sm.jpg", id), smallThumbSHA(0x21), 0, 0); err != nil || !published || calls != 1 {
		t.Fatalf("PublishSmallThumbnail before trashing = (%v, %v) with %d calls, want (true, nil) and one call", published, err, calls)
	}
	f.SetRecordingTrashed(t, id)
	if _, err := f.Serving.GetSmallThumbnailMediaAssetForServing(ctx, id); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("serving a trashed recording's small thumbnail error = %v, want ErrNotFound", err)
	}
}

func runSmallThumbnailServingRows(t *testing.T, newFixture NewMediaFixture) {
	f := newFixture(t)
	ctx := context.Background()
	id := f.NewRecording(t)
	original := f.NewAsset(t, id, "original", nil, fmt.Sprintf("sites/%s/%d/original.m2ts", f.Site, id), "active")
	publishSmallThumbBody(t, f, id, original, fmt.Sprintf("thumbnails/%d.jpg", id), smallThumbSHA(0x11), 0, nil)

	if _, err := f.Serving.GetSmallThumbnailMediaAssetForServing(ctx, id); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("serving without a small thumbnail row error = %v, want ErrNotFound", err)
	}

	if published, calls, err := publishSmallThumb(f, id, fmt.Sprintf("thumbnails/%d_sm.jpg", id), smallThumbSHA(0x21), 0, 0); err != nil || !published || calls != 1 {
		t.Fatalf("PublishSmallThumbnail = (%v, %v) with %d calls, want (true, nil) and one call", published, err, calls)
	}
	asset, err := f.Serving.GetSmallThumbnailMediaAssetForServing(ctx, id)
	if err != nil {
		t.Fatalf("serving with a readable copy: %v", err)
	}
	f.SetCopyState(t, f.CopyID(t, asset.ID), "deleting")
	if _, err := f.Serving.GetSmallThumbnailMediaAssetForServing(ctx, id); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("serving with no readable copy error = %v, want ErrNotFound", err)
	}
}
