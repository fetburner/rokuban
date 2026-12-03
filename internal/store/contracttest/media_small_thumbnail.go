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
	t.Run("small thumbnail candidate on an FS body copy targets that store", func(t *testing.T) { runSmallThumbnailRoutingFSBody(t, newFixture) })
	t.Run("small thumbnail candidate with an S3 body copy targets the FS original store and reads the body from S3", func(t *testing.T) {
		runSmallThumbnailRoutingS3Body(t, newFixture)
	})
	t.Run("small thumbnail candidate with no FS copy of the body or the original is not listed", func(t *testing.T) {
		runSmallThumbnailRoutingNoFSCopy(t, newFixture)
	})
	t.Run("small thumbnail active only on the S3 derived store is neither a candidate nor published again", func(t *testing.T) {
		runSmallThumbnailPresentOnlyOnDerived(t, newFixture)
	})
}

// smallThumbRoutingPolicy は小さいサムネイルの投入先の検査に使う方針である。FS の置き場は osaka だけで、
// 派生の置き場は S3 の remote である。tokyo は FS でも派生でもない置き場として、無関係のコピーを置く。
func smallThumbRoutingPolicy() store.StoragePolicy {
	return store.NewStoragePolicy(nil, []string{"osaka"}, "remote")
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
	return smallThumbCandidateIn(t, f.ReconcileInStores(smallThumbFixturePolicy()), id)
}

// smallThumbFixturePolicy は、両方の fixture が tokyo に束縛されていることに合わせた方針である。
// tokyo は FS の置き場で、派生の置き場も tokyo なので、候補は tokyo のコピーを投入先と入力にする。
func smallThumbFixturePolicy() store.StoragePolicy {
	return store.NewStoragePolicy(nil, []string{"tokyo"}, "")
}

// smallThumbCandidateIn は reconcile の読み手で録画 id の候補を引く。
func smallThumbCandidateIn(t *testing.T, reconcile store.MediaReconcile, id int64) (store.SmallThumbnailCandidate, bool) {
	t.Helper()
	rows, err := reconcile.ListMissingSmallThumbnailRecordings(context.Background(), store.MediaReconcilePage{AfterRecordingID: id - 1, RowLimit: 100})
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

// runSmallThumbnailRoutingFSBody は、本体のコピーが FS の置き場にあれば、その置き場を投入先と入力にすることを確かめる。
func runSmallThumbnailRoutingFSBody(t *testing.T, newFixture NewMediaFixture) {
	f := newFixture(t)
	id := f.NewRecording(t)
	bodyPath := fmt.Sprintf("thumbnails/%d.jpg", id)
	body := f.NewAsset(t, id, "thumbnail", nil, bodyPath, "active")
	f.AddCopy(t, body, "osaka", bodyPath)

	cand, ok := smallThumbCandidateIn(t, f.ReconcileInStores(smallThumbRoutingPolicy()), id)
	if !ok || cand.Store != "osaka" || cand.InputStore != "osaka" || cand.RelPath != bodyPath || cand.SourceGeneration != 0 {
		t.Fatalf("candidate = %+v (found %v), want store and input osaka with body %q at generation 0", cand, ok, bodyPath)
	}
}

// runSmallThumbnailRoutingS3Body は、本体が S3 の派生の置き場だけにあり原本が FS にあるとき、
// 投入先は原本の FS の置き場、入力は本体の S3 の置き場になることを確かめる。
func runSmallThumbnailRoutingS3Body(t *testing.T, newFixture NewMediaFixture) {
	f := newFixture(t)
	id := f.NewRecording(t)
	originalPath := fmt.Sprintf("sites/%s/%d/original.m2ts", f.Site, id)
	original := f.NewAsset(t, id, "original", nil, originalPath, "active")
	f.AddCopy(t, original, "osaka", originalPath)
	bodyPath := fmt.Sprintf("thumbnails/%d.jpg", id)
	body := f.NewAsset(t, id, "thumbnail", nil, bodyPath, "active")
	f.AddCopy(t, body, "remote", bodyPath)

	cand, ok := smallThumbCandidateIn(t, f.ReconcileInStores(smallThumbRoutingPolicy()), id)
	if !ok || cand.Store != "osaka" || cand.InputStore != "remote" || cand.RelPath != bodyPath {
		t.Fatalf("candidate = %+v (found %v), want store osaka, input remote and body %q", cand, ok, bodyPath)
	}
}

// runSmallThumbnailRoutingNoFSCopy は、本体も原本も FS の置き場に無ければ候補にしないことを確かめる。
// 候補にしないことは、ListMissing がエラーにならず、この録画だけ行が出ないことで表す（失敗として数えない）。
func runSmallThumbnailRoutingNoFSCopy(t *testing.T, newFixture NewMediaFixture) {
	f := newFixture(t)
	id := f.NewRecording(t)
	f.NewAsset(t, id, "original", nil, fmt.Sprintf("sites/%s/%d/original.m2ts", f.Site, id), "active")
	bodyPath := fmt.Sprintf("thumbnails/%d.jpg", id)
	body := f.NewAsset(t, id, "thumbnail", nil, bodyPath, "active")
	f.AddCopy(t, body, "remote", bodyPath)

	if cand, ok := smallThumbCandidateIn(t, f.ReconcileInStores(smallThumbRoutingPolicy()), id); ok {
		t.Fatalf("candidate = %+v, want none when neither the body nor the original is on an FS store", cand)
	}
}

// runSmallThumbnailPresentOnlyOnDerived は、同じ世代の小さい版が S3 の派生の置き場にだけ active なら、
// 候補にならず、同じ世代での公開も何もしないことを確かめる。転送の後で FS のコピーが消えても作り直さない。
func runSmallThumbnailPresentOnlyOnDerived(t *testing.T, newFixture NewMediaFixture) {
	f := newFixture(t)
	ctx := context.Background()
	policy := smallThumbRoutingPolicy()
	id := f.NewRecording(t)
	originalPath := fmt.Sprintf("sites/%s/%d/original.m2ts", f.Site, id)
	original := f.NewAsset(t, id, "original", nil, originalPath, "active")
	f.AddCopy(t, original, "osaka", originalPath)
	bodyPath := fmt.Sprintf("thumbnails/%d.jpg", id)
	body := f.NewAsset(t, id, "thumbnail", nil, bodyPath, "active")
	f.AddCopy(t, body, "remote", bodyPath)

	smallPath := fmt.Sprintf("thumbnails/%d_sm.jpg", id)
	publisher := f.PublisherInStores(policy)
	if published, err := publisher.PublishSmallThumbnail(ctx, store.SmallThumbnailPublishInput{
		RecordingID: id, RelPath: smallPath, SizeBytes: 320, DerivedGeneration: 0,
		SHA256: smallThumbSHA(0x21), SourceGeneration: 0, PendingCopy: false,
	}, func() error { return nil }); err != nil || !published {
		t.Fatalf("first PublishSmallThumbnail = (%v, %v), want (true, nil)", published, err)
	}
	// 小さい版を S3 の派生の置き場にだけ active にする（投入先の FS のコピーは転送で消えた状態）。
	row, err := f.Serving.GetSmallThumbnailMediaAssetForServing(ctx, id)
	if err != nil {
		t.Fatalf("serving row after the first publication: %v", err)
	}
	f.DeleteCopy(t, f.CopyID(t, row.ID))
	f.AddCopy(t, row.ID, "remote", smallPath)

	if cand, ok := smallThumbCandidateIn(t, f.ReconcileInStores(policy), id); ok {
		t.Fatalf("candidate = %+v, want none while the same generation is active on the derived store", cand)
	}
	calls := 0
	published, err := publisher.PublishSmallThumbnail(ctx, store.SmallThumbnailPublishInput{
		RecordingID: id, RelPath: fmt.Sprintf("thumbnails/%d_sm_again.jpg", id), SizeBytes: 320, DerivedGeneration: 1,
		SHA256: smallThumbSHA(0x22), SourceGeneration: 0, PendingCopy: false,
	}, func() error { calls++; return nil })
	if err != nil || published || calls != 0 {
		t.Fatalf("PublishSmallThumbnail while active on the derived store = (%v, %v) with %d calls, want (false, nil) and none", published, err, calls)
	}
}
