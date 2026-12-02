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
// 同じ本体（sha256）から作った小さい版だけが対応し、本体が作り直されると古い小さい版は候補に戻る。
func RunSmallThumbnail(t *testing.T, newFixture NewMediaFixture) {
	t.Helper()
	t.Run("small thumbnail publication removes its candidate and serves", func(t *testing.T) { runSmallThumbnailPublication(t, newFixture) })
	t.Run("small thumbnail publication refuses a source that is not the active body", func(t *testing.T) { runSmallThumbnailSourceMismatch(t, newFixture) })
	t.Run("small thumbnail publication refuses while the same source has an active small thumbnail", func(t *testing.T) { runSmallThumbnailSameSource(t, newFixture) })
	t.Run("remade body makes the old small thumbnail a candidate again", func(t *testing.T) { runSmallThumbnailRemadeBody(t, newFixture) })
	t.Run("trashed recordings have no small thumbnail candidate or publication", func(t *testing.T) { runSmallThumbnailTrashedCandidate(t, newFixture) })
	t.Run("small thumbnail serving is not found when trashed", func(t *testing.T) { runSmallThumbnailTrashedServing(t, newFixture) })
	t.Run("small thumbnail serving distinguishes no row from unreadable copy", func(t *testing.T) { runSmallThumbnailServingRows(t, newFixture) })
}

// smallThumbSHA は検査用の 32 バイトの sha256 を返す。値は検査ごとに固定の繰り返しバイトである。
func smallThumbSHA(b byte) []byte {
	return bytes.Repeat([]byte{b}, 32)
}

// publishSmallThumbBody は録画の本体サムネイルを sha 付きで公開する。
// expected が nil なら新規の公開、非 nil なら既存の本体の作り直しとして公開する。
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
func publishSmallThumb(f MediaFixture, id int64, relPath string, sha, source []byte, generation int64) (bool, int, error) {
	calls := 0
	published, err := f.Publisher.PublishSmallThumbnail(context.Background(), store.SmallThumbnailPublishInput{
		RecordingID: id, RelPath: relPath, SizeBytes: 320, DerivedGeneration: generation,
		SHA256: sha, SourceSHA256: source,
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
	body := smallThumbSHA(0x11)
	bodyPath := fmt.Sprintf("thumbnails/%d.jpg", id)
	publishSmallThumbBody(t, f, id, original, bodyPath, body, 0, nil)

	cand, ok := smallThumbCandidate(t, f, id)
	if !ok || cand.RelPath != bodyPath || !bytes.Equal(cand.SourceSHA256, body) {
		t.Fatalf("candidate = %+v (found %v), want recording %d with body %q and sha %x", cand, ok, id, bodyPath, body)
	}
	smallPath := fmt.Sprintf("thumbnails/%d_sm.jpg", id)
	published, calls, err := publishSmallThumb(f, id, smallPath, smallThumbSHA(0x21), body, 0)
	if err != nil || !published || calls != 1 {
		t.Fatalf("PublishSmallThumbnail = (%v, %v) with %d publish calls, want (true, nil) and one call", published, err, calls)
	}
	if _, ok := smallThumbCandidate(t, f, id); ok {
		t.Fatalf("recording %d is still a small thumbnail candidate after publication", id)
	}
	if has, err := f.Serving.HasSmallThumbnailMediaAsset(ctx, id); err != nil || !has {
		t.Fatalf("HasSmallThumbnailMediaAsset after publication = (%v, %v), want (true, nil)", has, err)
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
	body := smallThumbSHA(0x11)
	publishSmallThumbBody(t, f, id, original, fmt.Sprintf("thumbnails/%d.jpg", id), body, 0, nil)

	published, calls, err := publishSmallThumb(f, id, fmt.Sprintf("thumbnails/%d_sm.jpg", id), smallThumbSHA(0x21), smallThumbSHA(0x12), 0)
	if err != nil || published || calls != 0 {
		t.Fatalf("PublishSmallThumbnail with a non-active source = (%v, %v) with %d publish calls, want (false, nil) and none", published, err, calls)
	}
	if has, err := f.Serving.HasSmallThumbnailMediaAsset(ctx, id); err != nil || has {
		t.Fatalf("HasSmallThumbnailMediaAsset after a refused source = (%v, %v), want (false, nil)", has, err)
	}
	if cand, ok := smallThumbCandidate(t, f, id); !ok || !bytes.Equal(cand.SourceSHA256, body) {
		t.Fatalf("candidate after a refused source = %+v (found %v), want the active body sha %x", cand, ok, body)
	}
}

func runSmallThumbnailSameSource(t *testing.T, newFixture NewMediaFixture) {
	f := newFixture(t)
	ctx := context.Background()
	id := f.NewRecording(t)
	original := f.NewAsset(t, id, "original", nil, fmt.Sprintf("sites/%s/%d/original.m2ts", f.Site, id), "active")
	body := smallThumbSHA(0x11)
	publishSmallThumbBody(t, f, id, original, fmt.Sprintf("thumbnails/%d.jpg", id), body, 0, nil)

	firstPath := fmt.Sprintf("thumbnails/%d_sm.jpg", id)
	if published, calls, err := publishSmallThumb(f, id, firstPath, smallThumbSHA(0x21), body, 0); err != nil || !published || calls != 1 {
		t.Fatalf("first PublishSmallThumbnail = (%v, %v) with %d calls, want (true, nil) and one call", published, err, calls)
	}
	published, calls, err := publishSmallThumb(f, id, fmt.Sprintf("thumbnails/%d_sm_again.jpg", id), smallThumbSHA(0x22), body, 0)
	if err != nil || published || calls != 0 {
		t.Fatalf("second PublishSmallThumbnail with the same source = (%v, %v) with %d calls, want (false, nil) and none", published, err, calls)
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
	oldBody := smallThumbSHA(0x11)
	publishSmallThumbBody(t, f, id, original, bodyPath, oldBody, 0, nil)
	oldSmallPath := fmt.Sprintf("thumbnails/%d_sm.jpg", id)
	if published, calls, err := publishSmallThumb(f, id, oldSmallPath, smallThumbSHA(0x21), oldBody, 0); err != nil || !published || calls != 1 {
		t.Fatalf("publishing small thumbnail of the old body = (%v, %v) with %d calls, want (true, nil) and one call", published, err, calls)
	}

	// 本体を作り直す。古い小さい版は残るが、新しい sha の候補として出る。
	asset, err := f.Serving.GetThumbnailMediaAssetForServing(ctx, id)
	if err != nil {
		t.Fatalf("reading body thumbnail before remake: %v", err)
	}
	newBody := smallThumbSHA(0x12)
	seek := int64(51)
	publishSmallThumbBody(t, f, id, original, fmt.Sprintf("thumbnails/%d_next.jpg", id), newBody, 1, &store.ThumbnailObservation{
		ID: asset.ID, Store: asset.Store, RelPath: bodyPath, SeekMs: &seek,
	})
	cand, ok := smallThumbCandidate(t, f, id)
	if !ok || !bytes.Equal(cand.SourceSHA256, newBody) {
		t.Fatalf("candidate after remake = %+v (found %v), want the new body sha %x", cand, ok, newBody)
	}
	if has, err := f.Serving.HasSmallThumbnailMediaAsset(ctx, id); err != nil || !has {
		t.Fatalf("old small thumbnail after remake = (%v, %v), want the old row to remain (true, nil)", has, err)
	}
	// 古い sha の小さい版は、今の本体とは一致しないので公開されない。
	if published, calls, err := publishSmallThumb(f, id, fmt.Sprintf("thumbnails/%d_sm_stale.jpg", id), smallThumbSHA(0x23), oldBody, 1); err != nil || published || calls != 0 {
		t.Fatalf("publishing against the old body sha = (%v, %v) with %d calls, want (false, nil) and none", published, err, calls)
	}

	newSmallPath := fmt.Sprintf("thumbnails/%d_sm_new.jpg", id)
	if published, calls, err := publishSmallThumb(f, id, newSmallPath, smallThumbSHA(0x22), newBody, 1); err != nil || !published || calls != 1 {
		t.Fatalf("publishing small thumbnail of the new body = (%v, %v) with %d calls, want (true, nil) and one call", published, err, calls)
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
	body := smallThumbSHA(0x11)
	publishSmallThumbBody(t, f, id, original, fmt.Sprintf("thumbnails/%d.jpg", id), body, 0, nil)
	if _, ok := smallThumbCandidate(t, f, id); !ok {
		t.Fatalf("recording %d is not a candidate before trashing", id)
	}
	f.SetRecordingTrashed(t, id)
	if _, ok := smallThumbCandidate(t, f, id); ok {
		t.Fatalf("trashed recording %d is a small thumbnail candidate", id)
	}
	published, calls, err := publishSmallThumb(f, id, fmt.Sprintf("thumbnails/%d_sm.jpg", id), smallThumbSHA(0x21), body, 0)
	if err != nil || published || calls != 0 {
		t.Fatalf("PublishSmallThumbnail on a trashed recording = (%v, %v) with %d calls, want (false, nil) and none", published, err, calls)
	}
}

func runSmallThumbnailTrashedServing(t *testing.T, newFixture NewMediaFixture) {
	f := newFixture(t)
	ctx := context.Background()
	id := f.NewRecording(t)
	original := f.NewAsset(t, id, "original", nil, fmt.Sprintf("sites/%s/%d/original.m2ts", f.Site, id), "active")
	body := smallThumbSHA(0x11)
	publishSmallThumbBody(t, f, id, original, fmt.Sprintf("thumbnails/%d.jpg", id), body, 0, nil)
	if published, calls, err := publishSmallThumb(f, id, fmt.Sprintf("thumbnails/%d_sm.jpg", id), smallThumbSHA(0x21), body, 0); err != nil || !published || calls != 1 {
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
	body := smallThumbSHA(0x11)
	publishSmallThumbBody(t, f, id, original, fmt.Sprintf("thumbnails/%d.jpg", id), body, 0, nil)

	if _, err := f.Serving.GetSmallThumbnailMediaAssetForServing(ctx, id); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("serving without a small thumbnail row error = %v, want ErrNotFound", err)
	}
	if has, err := f.Serving.HasSmallThumbnailMediaAsset(ctx, id); err != nil || has {
		t.Fatalf("HasSmallThumbnailMediaAsset without a row = (%v, %v), want (false, nil)", has, err)
	}

	if published, calls, err := publishSmallThumb(f, id, fmt.Sprintf("thumbnails/%d_sm.jpg", id), smallThumbSHA(0x21), body, 0); err != nil || !published || calls != 1 {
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
	if has, err := f.Serving.HasSmallThumbnailMediaAsset(ctx, id); err != nil || !has {
		t.Fatalf("HasSmallThumbnailMediaAsset with no readable copy = (%v, %v), want (true, nil)", has, err)
	}
}
