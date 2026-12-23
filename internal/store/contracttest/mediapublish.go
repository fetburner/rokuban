package contracttest

import (
	"context"
	"errors"
	"fmt"
	"testing"
	"time"

	"github.com/fetburner/rokuban/internal/chapters"
	"github.com/fetburner/rokuban/internal/store"
)

// serializationGrace は、publish 関数の中で相手の書き手が先へ進まないことを見張る時間である。
const serializationGrace = 300 * time.Millisecond

// runPublishCommitFailure は publish が成功した後に commit が失敗するケースを検査する。
// store はエラーを返し、publish は 1 回だけ呼ばれ、公開した行は残らない。
func runPublishCommitFailure(t *testing.T, newFixture NewMediaFixture) {
	ctx := context.Background()
	lose := func(f MediaFixture, calls *int) func() error {
		return func() error {
			*calls++
			f.LoseTransactionDuringPublish(t)
			return nil
		}
	}

	t.Run("original", func(t *testing.T) {
		f := newFixture(t)
		id := f.NewRecording(t)
		expected := int64(2000)
		f.SetIngestProgress(t, id, 1000, &expected)
		calls := 0
		err := f.Publisher.CommitOriginal(ctx, store.CommitOriginalInput{
			RecordingID: id, RelPath: fmt.Sprintf("sites/%s/%d/commit-failure.m2ts", f.Site, id), SizeBytes: 1,
		}, func(store.EncodePolicyInputs) (store.EncodePolicySnapshot, error) {
			return store.EncodePolicySnapshot{KeepOriginal: "always", EncodeProfiles: []string{}}, nil
		}, lose(f, &calls))
		if err == nil || calls != 1 {
			t.Fatalf("CommitOriginal = %v with %d publish calls; want an error after one publish", err, calls)
		}
		if _, err := f.Serving.GetOriginalMediaAssetForServing(ctx, id); !errors.Is(err, store.ErrNotFound) {
			t.Fatalf("original after commit failure error = %v, want ErrNotFound", err)
		}
		if _, ok := mediaEncodePolicy(t, f, id); ok {
			t.Fatal("encode policy row survived the commit failure")
		}
		if written, gotExpected := mediaIngestProgress(t, f, id); written == nil || *written != 1000 || gotExpected == nil || *gotExpected != expected {
			t.Fatalf("RecordingQuery.Get.IngestWrittenBytes/IngestExpectedBytes after commit failure = (%s, %s), want 1000/%d", ptrText(written), ptrText(gotExpected), expected)
		}
	})
	t.Run("encoded", func(t *testing.T) {
		f := newFixture(t)
		id := f.NewRecording(t)
		f.SetEncodeProfiles(t, id, []string{"h264"})
		attempt := f.BeginEncodeAttempt(t, id, "h264")
		calls := 0
		published, err := f.Publisher.PublishEncoded(ctx, store.EncodedPublishInput{
			RecordingID: id, Profile: "h264", Attempt: attempt,
			Object: reservedObject(t, f.Publisher, encodedPending(id, "h264", fmt.Sprintf("sites/%s/%d/commit-failure.mp4", f.Site, id), 0), nil),
		}, lose(f, &calls))
		if err == nil || published || calls != 1 {
			t.Fatalf("PublishEncoded = (%v, %v) with %d publish calls; want an error after one publish", published, err, calls)
		}
		if _, err := f.Serving.GetEncodedMediaAssetForServing(ctx, id, "h264"); !errors.Is(err, store.ErrNotFound) {
			t.Fatalf("encoded asset after commit failure error = %v, want ErrNotFound", err)
		}
	})
	t.Run("thumbnail", func(t *testing.T) {
		f := newFixture(t)
		id := f.NewRecording(t)
		originalID := f.NewAsset(t, id, "original", nil, fmt.Sprintf("sites/%s/%d/original.m2ts", f.Site, id), "active")
		calls := 0
		published, err := f.Publisher.PublishThumbnail(ctx, store.ThumbnailPublishInput{
			RecordingID: id, InputAssetID: originalID,
			Object: reservedObject(t, f.Publisher, thumbnailPending(id, fmt.Sprintf("thumbnails/%d.jpg", id), 10, 0), nil),
		}, lose(f, &calls))
		if err == nil || published || calls != 1 {
			t.Fatalf("PublishThumbnail = (%v, %v) with %d publish calls; want an error after one publish", published, err, calls)
		}
		if has, err := f.Reconcile.HasActiveThumbnailMediaAsset(ctx, id); err != nil || has {
			t.Fatalf("thumbnail after commit failure = (%v, %v), want (false, nil)", has, err)
		}
	})
	t.Run("seek tiles", func(t *testing.T) {
		f := newFixture(t)
		id := f.NewRecording(t)
		f.NewAsset(t, id, "original", nil, fmt.Sprintf("sites/%s/%d/original.m2ts", f.Site, id), "active")
		calls := 0
		published, err := f.Publisher.PublishSeekTiles(ctx, store.SeekTilesPublishInput{
			RecordingID: id, Object: reservedObject(t, f.Publisher, seekTilesPending(id, fmt.Sprintf("thumbnails/%d_tiles.jpg", id), 0), nil),
		}, lose(f, &calls))
		if err == nil || published || calls != 1 {
			t.Fatalf("PublishSeekTiles = (%v, %v) with %d publish calls; want an error after one publish", published, err, calls)
		}
		if has, err := f.Reconcile.HasActiveSeekTilesMediaAsset(ctx, id); err != nil || has {
			t.Fatalf("seek tiles after commit failure = (%v, %v), want (false, nil)", has, err)
		}
	})
}

// runOriginalRelPathConflict は、同じ rel_path の active な原本が既にあると ErrConflict を返し、
// publish を呼ばないことを検査する。
func runOriginalRelPathConflict(t *testing.T, newFixture NewMediaFixture) {
	f := newFixture(t)
	ctx := context.Background()
	owner := f.NewRecording(t)
	relPath := fmt.Sprintf("sites/%s/%d/conflict.m2ts", f.Site, owner)
	f.NewAsset(t, owner, "original", nil, relPath, "active")
	id := f.NewRecording(t)
	expected := int64(2000)
	f.SetIngestProgress(t, id, 1000, &expected)
	calls := 0
	err := f.Publisher.CommitOriginal(ctx, store.CommitOriginalInput{
		RecordingID: id, RelPath: relPath, SizeBytes: 1,
	}, func(store.EncodePolicyInputs) (store.EncodePolicySnapshot, error) {
		return store.EncodePolicySnapshot{KeepOriginal: "always", EncodeProfiles: []string{}}, nil
	}, func() error { calls++; return nil })
	if !errors.Is(err, store.ErrConflict) || calls != 0 {
		t.Fatalf("CommitOriginal on an occupied rel_path = %v with %d publish calls; want ErrConflict without publishing", err, calls)
	}
	if _, ok := mediaEncodePolicy(t, f, id); ok {
		t.Fatal("encode policy row was frozen for a rejected original")
	}
	if written, gotExpected := mediaIngestProgress(t, f, id); written == nil || *written != 1000 || gotExpected == nil || *gotExpected != expected {
		t.Fatalf("RecordingQuery.Get.IngestWrittenBytes/IngestExpectedBytes after rejected original = (%s, %s), want 1000/%d", ptrText(written), ptrText(gotExpected), expected)
	}
}

// runDerivedPublicationSkips は thumbnail と seek tiles が、ごみ箱の録画と既に active な行を公開しないことを検査する。
func runDerivedPublicationSkips(t *testing.T, newFixture NewMediaFixture) {
	ctx := context.Background()
	// 公開は世代 1 の新しいキーを予約してから試す。既に active な行は世代 0 の別のキーにある。
	thumbnail := func(t *testing.T, f MediaFixture, id, originalID int64, calls *int) (bool, error) {
		return f.Publisher.PublishThumbnail(ctx, store.ThumbnailPublishInput{
			RecordingID: id, InputAssetID: originalID,
			Object: reservedObject(t, f.Publisher, thumbnailPending(id, fmt.Sprintf("thumbnails/%d.g1.jpg", id), 10, 1), nil),
		}, func() error { *calls++; return nil })
	}
	seekTiles := func(t *testing.T, f MediaFixture, id int64, calls *int) (bool, error) {
		return f.Publisher.PublishSeekTiles(ctx, store.SeekTilesPublishInput{
			RecordingID: id, Object: reservedObject(t, f.Publisher, seekTilesPending(id, fmt.Sprintf("thumbnails/%d_tiles.g1.jpg", id), 1), nil),
		}, func() error { *calls++; return nil })
	}

	t.Run("trashed recording", func(t *testing.T) {
		f := newFixture(t)
		id := f.NewRecording(t)
		originalID := f.NewAsset(t, id, "original", nil, fmt.Sprintf("sites/%s/%d/original.m2ts", f.Site, id), "active")
		f.SetRecordingTrashed(t, id)
		calls := 0
		if published, err := thumbnail(t, f, id, originalID, &calls); err != nil || published || calls != 0 {
			t.Fatalf("PublishThumbnail on a trashed recording = (%v, %v) with %d publish calls; want (false, nil) and none", published, err, calls)
		}
		if published, err := seekTiles(t, f, id, &calls); err != nil || published || calls != 0 {
			t.Fatalf("PublishSeekTiles on a trashed recording = (%v, %v) with %d publish calls; want (false, nil) and none", published, err, calls)
		}
		if has, err := f.Reconcile.HasActiveThumbnailMediaAsset(ctx, id); err != nil || has {
			t.Fatalf("thumbnail of a trashed recording = (%v, %v), want (false, nil)", has, err)
		}
		if has, err := f.Reconcile.HasActiveSeekTilesMediaAsset(ctx, id); err != nil || has {
			t.Fatalf("seek tiles of a trashed recording = (%v, %v), want (false, nil)", has, err)
		}
	})
	t.Run("existing active assets", func(t *testing.T) {
		f := newFixture(t)
		id := f.NewRecording(t)
		originalID := f.NewAsset(t, id, "original", nil, fmt.Sprintf("sites/%s/%d/original.m2ts", f.Site, id), "active")
		f.NewAsset(t, id, "thumbnail", nil, fmt.Sprintf("thumbnails/%d.jpg", id), "active")
		f.NewAsset(t, id, "seek_tiles", nil, fmt.Sprintf("thumbnails/%d_tiles.jpg", id), "active")
		calls := 0
		if published, err := thumbnail(t, f, id, originalID, &calls); err != nil || published || calls != 0 {
			t.Fatalf("PublishThumbnail over an active thumbnail = (%v, %v) with %d publish calls; want (false, nil) and none", published, err, calls)
		}
		if published, err := seekTiles(t, f, id, &calls); err != nil || published || calls != 0 {
			t.Fatalf("PublishSeekTiles over active seek tiles = (%v, %v) with %d publish calls; want (false, nil) and none", published, err, calls)
		}
	})
}

// runPublishRejectsUnbuiltObject は、4 つの公開が、予約と成果物から作られていない値（ゼロ値）を
// 公開の tx に入れずに ErrInvalidPublishedObject で拒否し、publish を呼ばないことを検査する。
// 録画・原本・試行・本体サムネイルは公開できる状態に置き、値のほかに拒否の理由を作らない。
func runPublishRejectsUnbuiltObject(t *testing.T, newFixture NewMediaFixture) {
	f := newFixture(t)
	ctx := t.Context()
	id := f.NewRecording(t)
	originalID := f.NewAsset(t, id, "original", nil, fmt.Sprintf("sites/%s/%d/original.m2ts", f.Site, id), "active")
	f.SetEncodeProfiles(t, id, []string{"h264"})
	attempt := f.BeginEncodeAttempt(t, id, "h264")
	body := f.NewAsset(t, id, "thumbnail", nil, fmt.Sprintf("thumbnails/%d.jpg", id), "active")
	bodyGeneration := f.ReadMediaAsset(t, body).DerivedGeneration
	calls := 0
	publish := func() error { calls++; return errors.New("publish must not run for a zero object") }
	for _, tc := range []struct {
		name string
		run  func() (bool, error)
	}{
		{"encoded", func() (bool, error) {
			return f.Publisher.PublishEncoded(ctx, store.EncodedPublishInput{RecordingID: id, Profile: "h264", Attempt: attempt}, publish)
		}},
		{"thumbnail replacement", func() (bool, error) {
			asset, err := f.Serving.GetThumbnailMediaAssetForServing(ctx, id)
			if err != nil {
				return false, err
			}
			return f.Publisher.PublishThumbnail(ctx, store.ThumbnailPublishInput{
				RecordingID: id, InputAssetID: originalID,
				Expected: &store.ThumbnailObservation{ID: asset.ID, Store: asset.Store, RelPath: asset.RelPath, DerivedGeneration: bodyGeneration},
			}, publish)
		}},
		{"seek tiles", func() (bool, error) {
			return f.Publisher.PublishSeekTiles(ctx, store.SeekTilesPublishInput{RecordingID: id}, publish)
		}},
		{"small thumbnail", func() (bool, error) {
			return f.Publisher.PublishSmallThumbnail(ctx, store.SmallThumbnailPublishInput{
				RecordingID: id, Kind: store.AssetKindThumbSmall, SourceGeneration: bodyGeneration,
			}, publish)
		}},
	} {
		published, err := tc.run()
		if published || !errors.Is(err, store.ErrInvalidPublishedObject) || calls != 0 {
			t.Errorf("%s publish with a zero object = (%v, %v) with %d publish calls; want ErrInvalidPublishedObject and none", tc.name, published, err, calls)
		}
	}
}

// newEncodedPendingCopyFixture は、desired な profile h264 と、その実行中のエンコード試行を作る。
func newEncodedPendingCopyFixture(t *testing.T, newFixture NewMediaFixture) (MediaFixture, int64, string, int32) {
	t.Helper()
	f := newFixture(t)
	id := f.NewRecording(t)
	profile := "h264"
	f.SetEncodeProfiles(t, id, []string{profile})
	attempt := f.BeginEncodeAttempt(t, id, profile)
	return f, id, profile, attempt
}

// runEncodedPendingCopyAdoption は、観測時に行が無く、同じ世代の準備が作った論理行だけがあるとき、公開してコピーを active にすることを検査する。
func runEncodedPendingCopyAdoption(t *testing.T, newFixture NewMediaFixture) {
	f, id, profile, attempt := newEncodedPendingCopyFixture(t, newFixture)
	ctx := t.Context()
	generation := int64(5)
	relPath := fmt.Sprintf("sites/%s/%d/encoded/pending.g%d.mp4", f.Site, id, generation)
	primary := f.OpenStore("tokyo")
	object := reservedObject(t, primary.Publisher, encodedPending(id, profile, relPath, generation), nil)

	publishCalls := 0
	published, err := f.Publisher.PublishEncoded(ctx, store.EncodedPublishInput{
		RecordingID: id, Profile: profile, Attempt: attempt, Object: object,
	}, func() error { publishCalls++; return nil })
	if err != nil || !published || publishCalls != 1 {
		t.Fatalf("matching pending encoded publish = (%v, %v), callback calls %d; want one committed callback", published, err, publishCalls)
	}
	asset, err := f.Serving.GetEncodedMediaAssetForServing(ctx, id, profile)
	if err != nil {
		t.Fatalf("published encoded asset is not visible: %v", err)
	}
	snapshot := f.ReadMediaAsset(t, asset.ID)
	if snapshot.DerivedGeneration != generation || snapshot.CopyStates[relPath] != "active" || snapshot.ActiveCopies != 1 {
		t.Fatalf("published pending asset = %+v, want generation %d with one active copy at %q", snapshot, generation, relPath)
	}
}

// runEncodedPendingCopyDifferentGenerationSkips は、別の世代の準備が先に論理行を作っていたら、公開を飛ばすことを検査する。
func runEncodedPendingCopyDifferentGenerationSkips(t *testing.T, newFixture NewMediaFixture) {
	f, id, profile, attempt := newEncodedPendingCopyFixture(t, newFixture)
	ctx := t.Context()
	olderGeneration := int64(5)
	preparedGeneration := int64(6)
	olderPath := fmt.Sprintf("sites/%s/%d/encoded/pending.g%d.mp4", f.Site, id, olderGeneration)
	relPath := fmt.Sprintf("sites/%s/%d/encoded/pending.g%d.mp4", f.Site, id, preparedGeneration)
	primary := f.OpenStore("tokyo")
	preparePendingCopy(t, primary, store.PendingMediaAssetCopy{
		RecordingID: id, Kind: store.AssetKindEncoded, Profile: &profile,
		RelPath: olderPath, SizeBytes: 1, DerivedGeneration: olderGeneration,
	})
	requireLiveCopy(t, primary, olderPath, true)
	prepared := encodedPending(id, profile, relPath, preparedGeneration)
	prepared.ReserveNewGeneration = true
	object := reservedObject(t, primary.Publisher, prepared, nil)
	requireLiveCopy(t, primary, olderPath, true)
	requireLiveCopy(t, primary, relPath, true)

	publishCalls := 0
	published, err := f.Publisher.PublishEncoded(ctx, store.EncodedPublishInput{
		RecordingID: id, Profile: profile, Attempt: attempt, Object: object,
	}, func() error { publishCalls++; return nil })
	if err != nil || published || publishCalls != 0 {
		t.Fatalf("different-generation pending encoded publish = (%v, %v), callback calls %d; want a skip without publishing", published, err, publishCalls)
	}
	requireLiveCopy(t, primary, relPath, true)
	if _, err := f.Serving.GetEncodedMediaAssetForServing(ctx, id, profile); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("encoded asset after skipped publication = %v, want ErrNotFound", err)
	}
}

// runEncodedCutSerializesWithChapterEdits は、cut 版の公開が同じ録画のチャプター編集と直列化することを検査する。
// publish 関数の中で編集を始め、公開の tx が終わるまで編集が先へ進まないことを見る。
func runEncodedCutSerializesWithChapterEdits(t *testing.T, newFixture NewMediaFixture) {
	f := newFixture(t)
	ctx := context.Background()
	id := f.NewRecording(t)
	spans := []chapters.Span{{StartMs: 0, EndMs: 10_000, Cut: true}}
	f.SetChapterSpans(t, id, spans)
	keep := chapters.KeepRanges(chapters.Derive(true, spans, nil, 60_000))
	f.SetEncodeProfiles(t, id, []string{"cut"})
	attempt := f.BeginEncodeAttempt(t, id, "cut")
	snapshot, err := f.Chapters.Read(ctx, id)
	if err != nil {
		t.Fatalf("reading chapters: %v", err)
	}

	edit := make(chan error, 1)
	editFinishedInPublish := false
	published, err := f.Publisher.PublishEncoded(ctx, store.EncodedPublishInput{
		RecordingID: id, Profile: "cut", Attempt: attempt, Cut: true, KeepRanges: keep,
		Object: reservedObject(t, f.Publisher, encodedPending(id, "cut", fmt.Sprintf("sites/%s/%d/cut.mp4", f.Site, id), 0), nil),
	}, func() error {
		go func() {
			edit <- f.Chapters.Replace(ctx, id, snapshot.Version, []chapters.Span{{StartMs: 0, EndMs: 20_000, Cut: true}}, false)
		}()
		select {
		case <-edit:
			editFinishedInPublish = true
		case <-time.After(serializationGrace):
		}
		return nil
	})
	if err != nil || !published {
		t.Fatalf("PublishEncoded(cut) = (%v, %v), want published", published, err)
	}
	if editFinishedInPublish {
		t.Fatal("chapter edit finished while the cut publication was in progress, want it to wait")
	}
	select {
	case err := <-edit:
		if err != nil {
			t.Fatalf("chapter edit after the publication = %v, want success", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("chapter edit did not finish after the publication committed")
	}
}

// runEncodedWaitsForOpenRemoval は、版の削除が方針の行を持っている間は encoded の公開が待ち、
// 削除が commit された後の desired で再確認して公開しないことを検査する。
func runEncodedWaitsForOpenRemoval(t *testing.T, newFixture NewMediaFixture) {
	f := newFixture(t)
	ctx := context.Background()
	id := f.NewRecording(t)
	f.SetEncodeProfiles(t, id, []string{"h264", "mobile"})
	attempt := f.BeginEncodeAttempt(t, id, "mobile")

	// 予約は版の削除が始まる前に済ませる。worker も ffmpeg の前に予約している。
	object := reservedObject(t, f.Publisher, encodedPending(id, "mobile", fmt.Sprintf("sites/%s/%d/mobile.mp4", f.Site, id), 0), nil)
	commit := f.BeginEncodedRemoval(t, id, "mobile")
	type result struct {
		published bool
		err       error
	}
	done := make(chan result, 1)
	publishCalls := 0
	go func() {
		published, err := f.Publisher.PublishEncoded(ctx, store.EncodedPublishInput{
			RecordingID: id, Profile: "mobile", Attempt: attempt, Object: object,
		}, func() error { publishCalls++; return nil })
		done <- result{published, err}
	}()
	select {
	case r := <-done:
		commit()
		t.Fatalf("PublishEncoded returned (%v, %v) while a removal held the policy, want it to wait", r.published, r.err)
	case <-time.After(serializationGrace):
	}
	commit()
	select {
	case r := <-done:
		if r.err != nil || r.published || publishCalls != 0 {
			t.Fatalf("PublishEncoded after the removal = (%v, %v) with %d publish calls; want (false, nil) and none", r.published, r.err, publishCalls)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("PublishEncoded did not finish after the removal committed")
	}
}

// runEncodedCutWaitsForChapterEdit は、チャプター編集が録画の行を持っている間は cut 版の公開が待ち、
// 編集が commit された後の区間で再確認して公開しないことを検査する。
func runEncodedCutWaitsForChapterEdit(t *testing.T, newFixture NewMediaFixture) {
	f := newFixture(t)
	ctx := context.Background()
	id := f.NewRecording(t)
	spans := []chapters.Span{{StartMs: 0, EndMs: 10_000, Cut: true}}
	f.SetChapterSpans(t, id, spans)
	keep := chapters.KeepRanges(chapters.Derive(true, spans, nil, 60_000))
	f.SetEncodeProfiles(t, id, []string{"cut"})
	attempt := f.BeginEncodeAttempt(t, id, "cut")

	// 予約はチャプター編集が始まる前に済ませる。worker も ffmpeg の前に予約している。
	object := reservedObject(t, f.Publisher, encodedPending(id, "cut", fmt.Sprintf("sites/%s/%d/cut.mp4", f.Site, id), 0), nil)
	commit := f.BeginChapterEdit(t, id, []chapters.Span{{StartMs: 0, EndMs: 20_000, Cut: true}})
	type result struct {
		published bool
		err       error
	}
	done := make(chan result, 1)
	publishCalls := 0
	go func() {
		published, err := f.Publisher.PublishEncoded(ctx, store.EncodedPublishInput{
			RecordingID: id, Profile: "cut", Attempt: attempt, Cut: true, KeepRanges: keep, Object: object,
		}, func() error { publishCalls++; return nil })
		done <- result{published, err}
	}()
	select {
	case r := <-done:
		commit()
		t.Fatalf("PublishEncoded(cut) returned (%v, %v) while a chapter edit held the recording, want it to wait", r.published, r.err)
	case <-time.After(serializationGrace):
	}
	commit()
	select {
	case r := <-done:
		if r.err != nil || r.published || publishCalls != 0 {
			t.Fatalf("PublishEncoded(cut) after the edit = (%v, %v) with %d publish calls; want (false, nil) and none", r.published, r.err, publishCalls)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("PublishEncoded(cut) did not finish after the chapter edit committed")
	}
	// 再判定は編集後の区間を読む。同じ試行を編集後の keep で出し直すと、今度は公開される。
	// 再判定を外す、または編集前の区間を読む実装は、ここで公開されず落ちる。
	edited := chapters.KeepRanges(chapters.Derive(true, []chapters.Span{{StartMs: 0, EndMs: 20_000, Cut: true}}, nil, 60_000))
	publishCalls = 0
	again, againErr := f.Publisher.PublishEncoded(ctx, store.EncodedPublishInput{
		RecordingID: id, Profile: "cut", Attempt: attempt, Cut: true, KeepRanges: edited, Object: object,
	}, func() error { publishCalls++; return nil })
	if againErr != nil || !again || publishCalls != 1 {
		t.Fatalf("PublishEncoded(cut) with the edited keep = (%v, %v) with %d publish calls; want published once", again, againErr, publishCalls)
	}
}

func runThumbnailReplacementPresence(t *testing.T, newFixture NewMediaFixture) {
	f := newFixture(t)
	ctx := t.Context()
	id := f.NewRecording(t)
	original := f.NewAsset(t, id, "original", nil, "originals/source.ts", "active")
	first := store.ThumbnailPublishInput{RecordingID: id, InputAssetID: original, SeekMs: 51,
		Object: reservedObject(t, f.Publisher, thumbnailPending(id, "thumbnails/first.jpg", 1, 0), nil)}
	if ok, err := f.Publisher.PublishThumbnail(ctx, first, func() error { return nil }); err != nil || !ok {
		t.Fatalf("publishing first thumbnail: applied=%v, err=%v", ok, err)
	}
	asset, err := f.Serving.GetThumbnailMediaAssetForServing(ctx, id)
	if err != nil {
		t.Fatalf("reading thumbnail before replacement: %v", err)
	}
	seek := int64(51)
	next := store.ThumbnailPublishInput{
		RecordingID: id, InputAssetID: original,
		Object:   reservedObject(t, f.Publisher, thumbnailPending(id, "thumbnails/next.jpg", 1, 1), nil),
		Expected: &store.ThumbnailObservation{ID: asset.ID, Store: asset.Store, RelPath: "thumbnails/first.jpg", SeekMs: &seek},
	}
	f.SetCopyMissing(t, f.CopyID(t, original), true)
	calls := 0
	publish := func() error { calls++; return nil }
	if ok, err := f.Publisher.PublishThumbnail(ctx, next, publish); err != nil || ok || calls != 0 {
		t.Fatalf("replacement with missing input = %v, %v; calls %d, want false, nil and no callback", ok, err, calls)
	}
	f.SetCopyMissing(t, f.CopyID(t, original), false)
	if ok, err := f.Publisher.PublishThumbnail(ctx, next, publish); err != nil || !ok || calls != 1 {
		t.Fatalf("replacement after input is found = %v, %v; calls %d, want true, nil and one callback", ok, err, calls)
	}
}

// subtitlePending は、契約テストが予約する字幕の pending のコピー行を作る。
func subtitlePending(recordingID int64, profile, relPath string, generation int64) store.PendingMediaAssetCopy {
	pending := encodedPending(recordingID, profile, relPath, generation)
	pending.Kind = store.AssetKindSubtitle
	return pending
}

// runEncodedSubtitlePublication は、encoded と字幕を 1 回の公開で書き、字幕が配信できることを検査する。
func runEncodedSubtitlePublication(t *testing.T, newFixture NewMediaFixture) {
	f, id, profile, attempt := newEncodedPendingCopyFixture(t, newFixture)
	ctx := t.Context()
	generation := int64(5)
	primary := f.OpenStore("tokyo")
	video := fmt.Sprintf("sites/%s/%d/encoded/captioned.g%d.mp4", f.Site, id, generation)
	captions := fmt.Sprintf("sites/%s/%d/encoded/captioned.g%d.vtt", f.Site, id, generation)
	object := reservedObject(t, primary.Publisher, encodedPending(id, profile, video, generation), nil)
	subtitle := reservedObject(t, primary.Publisher, subtitlePending(id, profile, captions, generation), nil)

	published, err := f.Publisher.PublishEncoded(ctx, store.EncodedPublishInput{
		RecordingID: id, Profile: profile, Attempt: attempt, Object: object, Subtitle: &subtitle,
	}, func() error { return nil })
	if err != nil || !published {
		t.Fatalf("PublishEncoded with a subtitle = (%t, %v), want published", published, err)
	}
	served, err := f.Serving.GetSubtitleMediaAssetForServing(ctx, id, profile)
	if err != nil || served.RelPath != captions {
		t.Fatalf("served subtitle = %+v, %v; want %q", served, err, captions)
	}
	if _, err := f.Serving.GetSubtitleMediaAssetForServing(ctx, id, "other"); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("subtitle of another profile = %v, want ErrNotFound", err)
	}
}

// runEncodedSubtitleGenerationMismatch は、encoded と世代の違う字幕を公開の tx に入れないことを検査する。
func runEncodedSubtitleGenerationMismatch(t *testing.T, newFixture NewMediaFixture) {
	f, id, profile, attempt := newEncodedPendingCopyFixture(t, newFixture)
	ctx := t.Context()
	primary := f.OpenStore("tokyo")
	object := reservedObject(t, primary.Publisher, encodedPending(id, profile, fmt.Sprintf("sites/%s/%d/encoded/mismatch.g5.mp4", f.Site, id), 5), nil)
	subtitle := reservedObject(t, primary.Publisher, subtitlePending(id, profile, fmt.Sprintf("sites/%s/%d/encoded/mismatch.g4.vtt", f.Site, id), 4), nil)

	calls := 0
	published, err := f.Publisher.PublishEncoded(ctx, store.EncodedPublishInput{
		RecordingID: id, Profile: profile, Attempt: attempt, Object: object, Subtitle: &subtitle,
	}, func() error { calls++; return nil })
	if published || !errors.Is(err, store.ErrInvalidPublishedObject) || calls != 0 {
		t.Fatalf("PublishEncoded with an older subtitle = (%t, %v) with %d publish calls; want ErrInvalidPublishedObject and none", published, err, calls)
	}
}

// runSubtitleBackfillDuringPublication は、字幕の公開が commit する前に始まった取り込みが公開の終了を待ち、
// 公開した字幕を古い世代に戻さないことを検査する。
func runSubtitleBackfillDuringPublication(t *testing.T, newFixture NewMediaFixture) {
	f, id, profile, attempt := newEncodedPendingCopyFixture(t, newFixture)
	ctx := t.Context()
	generation := int64(1)
	primary := f.OpenStore("tokyo")
	video := fmt.Sprintf("sites/%s/%d/encoded/raced.g%d.mp4", f.Site, id, generation)
	captions := fmt.Sprintf("sites/%s/%d/encoded/raced.g%d.vtt", f.Site, id, generation)
	object := reservedObject(t, primary.Publisher, encodedPending(id, profile, video, generation), nil)
	subtitle := reservedObject(t, primary.Publisher, subtitlePending(id, profile, captions, generation), nil)

	// 置き換わる前の版の隣の .vtt を見つけた取り込み。queue の行は判定に関係しないので CopyID は使わない。
	item := store.SubtitleBackfillItem{RecordingID: id, Profile: profile, Generation: 0, State: "active"}
	found := &store.BackfilledSubtitle{RelPath: fmt.Sprintf("sites/%s/%d/encoded/raced.vtt", f.Site, id), SizeBytes: 8}
	backfill := make(chan error, 1)
	finishedInPublish := false
	published, err := f.Publisher.PublishEncoded(ctx, store.EncodedPublishInput{
		RecordingID: id, Profile: profile, Attempt: attempt, Object: object, Subtitle: &subtitle,
	}, func() error {
		go func() {
			_, err := f.Backfill.CompleteSubtitleBackfill(ctx, item, found)
			backfill <- err
		}()
		select {
		case err := <-backfill:
			finishedInPublish = true
			backfill <- err
		case <-time.After(serializationGrace):
		}
		return nil
	})
	if err != nil || !published {
		t.Fatalf("PublishEncoded = (%t, %v), want published", published, err)
	}
	if finishedInPublish {
		t.Fatal("subtitle backfill finished while the publication was in progress, want it to wait")
	}
	select {
	case err := <-backfill:
		if err != nil {
			t.Fatalf("subtitle backfill after the publication = %v, want success", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("subtitle backfill did not finish after the publication committed")
	}
	served, err := f.Serving.GetSubtitleMediaAssetForServing(ctx, id, profile)
	if err != nil || served.RelPath != captions {
		t.Fatalf("served subtitle = %+v, %v; want the published %q", served, err, captions)
	}
}
