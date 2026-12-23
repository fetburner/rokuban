// Package contracttest は store の契約を実装に対して検査する統合テストを持つ。
package contracttest

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/fetburner/rokuban/internal/chapters"
	"github.com/fetburner/rokuban/internal/store"
)

// MediaFixture はメディア契約の実装と状態を作るフックをまとめる。
type MediaFixture struct {
	Serving   store.MediaServing
	Reconcile store.MediaReconcile
	Precheck  store.IngestPrecheck
	Storage   store.StorageObservation
	Reader    store.MediaReader
	Query     store.RecordingQuery
	Catalog   store.Catalog
	Publisher store.MediaPublish
	// Backfill は tokyo の置き場の、行の無い字幕の取り込みである。
	Backfill    store.SubtitleBackfill
	Progress    store.EncodeProgressReporter
	WriterState store.IngestWriterStateReader

	OpenTransfer     func(name string, policy store.StoragePolicy) store.StorageTransfer
	SetCopyCreatedAt func(t *testing.T, copyID int64, createdAt time.Time)
	// SeedOwnedTransferPath は pending コピーを転送で所有したキーに結び付ける。
	SeedOwnedTransferPath func(t *testing.T, copyID int64, relPath string)
	// WaitForPublishBlocked は別の試行の公開が回収の完了を待っていることを確認する。
	WaitForPublishBlocked func(t *testing.T)
	OpenStore             func(name string) MediaStoreScope
	NewIngestStoreChooser func(policy store.StoragePolicy) store.IngestStoreChooser
	AddCopy               func(t *testing.T, assetID int64, storeName, relPath string) int64
	// ReconcileInStores は、tokyo の置き場に束縛し、与えた方針で動く reconcile の読み手を返す。
	// 置き場の方針（FS の置き場と派生の置き場）で候補の選び方が変わる検査に使う。
	ReconcileInStores func(policy store.StoragePolicy) store.MediaReconcile
	// PublisherInStores は、tokyo の置き場に束縛し、与えた方針で動く公開の書き手を返す。
	PublisherInStores func(policy store.StoragePolicy) store.MediaPublish
	// ServingIn は storeName の置き場に束縛した配信の読み手を返す。storeName が "" なら置き場で絞らない読み手。
	ServingIn func(storeName string) store.MediaServing
	// NewInterleavedReconcile は Reconcile と同じ契約の読み手を返す。その読み手の読み取りは、
	// 最初の SELECT の結果を読み終えた直後に interleave を 1 回だけ同期的に呼んでから、続きを読む。
	// interleave の書き込みは、読み手とは別の接続で行う。
	NewInterleavedReconcile func(t *testing.T, interleave func()) store.MediaReconcile
	// SetCopyState はコピー行の状態だけを書く（active・deleting など。公開や削除の遷移は通さない）。
	SetCopyState         func(t *testing.T, copyID int64, state string)
	SetIngestCheckpoint  func(t *testing.T, recordingID, writerGeneration int64)
	SetIngestDisplayPath func(t *testing.T, recordingID int64, relPath string)
	// Chapters は、公開と直列化する書き手として使う。
	Chapters store.ChapterEdits

	// Site は NewRecording が作る録画の site。
	Site string

	NewRecording              func(t *testing.T) int64
	SetRecordingEncodeTimes   func(t *testing.T, recordingID int64, startedAt, endedAt *time.Time)
	SetRecordingPurged        func(t *testing.T, recordingID int64)
	SetEncodeProfiles         func(t *testing.T, recordingID int64, profiles []string)
	BeginEncodeAttempt        func(t *testing.T, recordingID int64, profile string) int32
	FailEncodeAttempt         func(t *testing.T, recordingID int64, profile string, attemptCount int32)
	SetRecordingDropStats     func(t *testing.T, assetID int64, stats []store.RecordingDropStat)
	SetRecordingDropPositions func(t *testing.T, assetID int64, positions []store.RecordingDropPosition)
	// StartEncodeProgressListener は LISTEN を確立し、通知を store.EncodeProgress として返す関数を返す。
	StartEncodeProgressListener   func(t *testing.T) func() store.EncodeProgress
	SetIngestProgress             func(t *testing.T, recordingID int64, written int64, expected *int64)
	NewInPlaceInput               func(t *testing.T, relPath string) store.InPlaceInput
	NewAsset                      func(t *testing.T, recordingID int64, kind string, profile *string, relPath, state string) int64
	CopyID                        func(t *testing.T, assetID int64) int64
	SetAssetState                 func(t *testing.T, assetID int64, state string)
	SetMediaAssetKeepRanges       func(t *testing.T, assetID int64, keep []chapters.Range)
	SetEncodedAssetRebuildRequest func(t *testing.T, recordingID int64, profile string, keep []chapters.Range)
	// BeginChapterEdit はチャプター編集 worker と同じく録画の行をロックして区間を書く tx を開き、
	// commit する関数を返す。commit までロックを保持する。
	BeginChapterEdit func(t *testing.T, recordingID int64, spans []chapters.Span) (commit func())
	// BeginEncodedRemoval は版の削除と同じく録画の行と方針の行をロックして profile を desired から外す tx を開き、
	// commit する関数を返す。commit までロックを保持する。
	BeginEncodedRemoval func(t *testing.T, recordingID int64, profile string) (commit func())
	// LoseTransactionDuringPublish は publish 関数の中から呼ばれ、store が開いている tx の接続を落とす。
	// 呼んだ後に publish が成功を返すと、publish の成功の後に commit だけが失敗する。
	LoseTransactionDuringPublish func(t *testing.T)
	// SetRecordingRemovalTimes は録画の deleted_at・purged_at・superseded_at を指定した値に書く。
	// nil は NULL にする。
	SetRecordingRemovalTimes func(t *testing.T, recordingID int64, deletedAt, purgedAt, supersededAt *time.Time)
	// DeleteCopy は物理コピーの行を消す。原本のコピーが、検査する置き場以外にだけある状態を作るために使う。
	DeleteCopy func(t *testing.T, copyID int64)
	// AddTombstoneCopy は論理資産に、回収済み（deleted）の物理コピーを指定の世代で作る。
	AddTombstoneCopy func(t *testing.T, assetID int64, storeName, relPath string, generation int64) int64
	// SetCopyMissing は物理コピーを実体無しとして記録する（missing=true）、または記録を消す（false）。
	SetCopyMissing func(t *testing.T, copyID int64, missing bool)
	// ExpireIngestLease は録画の writer lease を DB の時計で過去にする。
	ExpireIngestLease func(t *testing.T, recordingID int64)
	// SetRecordingTrashed は録画をごみ箱に入れる（deleted_at を埋める）。
	SetRecordingTrashed func(t *testing.T, recordingID int64)
	// NewRecordSync は録画に対応する mirakc record の同期行を作る。
	NewRecordSync func(t *testing.T, recordingID int64, site, recordID, status string)
	// SetCMRanges は録画に CM 検出の結果（CM の区間）を書く。
	SetCMRanges func(t *testing.T, recordingID int64, ranges []chapters.Range)
	// SetChapterSpans は録画のチャプターをユーザー所有にし、区間を書く。
	SetChapterSpans func(t *testing.T, recordingID int64, spans []chapters.Span)
	// SetOrphanFirstSeenAgo は孤児候補の first_seen を DB の now() から ago 前へずらす。
	SetOrphanFirstSeenAgo func(t *testing.T, relPath string, ago time.Duration)
	// SetMissingFirstSeenAgo は実体無し候補の first_seen を DB の now() から ago 前へずらす。
	SetMissingFirstSeenAgo func(t *testing.T, copyID int64, ago time.Duration)
	// ReadMediaAsset は論理資産と、fixture の置き場（"tokyo"）にあるそのコピーの状態と世代を読む。
	// 契約の検査が結果を観測するためだけに使い、状態を書かない。
	ReadMediaAsset func(t *testing.T, assetID int64) MediaAssetSnapshot
	// AddActiveCopyAtGeneration は論理資産に、指定の世代で active なコピーを置き場 storeName に作る。
	// 論理資産の現行の世代とは違う世代の生きたコピーを作るために使う。
	AddActiveCopyAtGeneration func(t *testing.T, assetID int64, storeName, relPath string, generation int64) int64
}

// MediaAssetSnapshot は ReadMediaAsset が読んだ、論理資産と fixture の置き場のコピーの状態を表す。
type MediaAssetSnapshot struct {
	// DerivedGeneration は論理資産の derived_generation。
	DerivedGeneration int64
	// CopyStates は fixture の置き場のコピーの state を rel_path ごとに表す。
	CopyStates map[string]string
	// CopyGenerations は fixture の置き場のコピーの generation を rel_path ごとに表す。
	CopyGenerations map[string]int64
	// ActiveCopies は fixture の置き場で state が active のコピーの数。
	ActiveCopies int
	// TotalCopies は fixture の置き場のコピーの行数（削除済みを含む）。
	TotalCopies int
}

// NewMediaFixture は実在の契約実装とフィクスチャを作る。
type NewMediaFixture func(t *testing.T) MediaFixture

// RunMedia は実在のメディア store 実装に対して読み取り・配信・名前空間・監査の契約を実行する。
func RunMedia(t *testing.T, newFixture NewMediaFixture) {
	t.Helper()
	t.Run("recording encode times preserve nullable timestamps", func(t *testing.T) { runRecordingEncodeTimes(t, newFixture) })
	t.Run("encode notify subject includes purged recordings", func(t *testing.T) { runRecordingNotifySubject(t, newFixture) })
	t.Run("ingest precheck recognizes committed originals in every state", func(t *testing.T) { runHasOriginalMediaAsset(t, newFixture) })
	t.Run("live rel_path precheck skips tombstones and counts deleting rows", func(t *testing.T) { runLiveMediaAssetRecordingID(t, newFixture) })
	t.Run("ingest original rel_path reads its own store and prefers active copies", func(t *testing.T) { runIngestOriginalRelPath(t, newFixture) })
	t.Run("media jobs read active inputs through their contract", func(t *testing.T) { runMediaJobInputs(t, newFixture) })
	t.Run("encode planning reads asset and request state through its contract", func(t *testing.T) { runMediaEncodePlanning(t, newFixture) })
	t.Run("encode queue filters desired profiles and attempts", func(t *testing.T) { runEncodeQueue(t, newFixture) })
	t.Run("pending encode set agrees between missing profiles and the queue", func(t *testing.T) { runEncodePendingAgreement(t, newFixture) })
	t.Run("chapter review candidates share one recording-level predicate", func(t *testing.T) { runAwaitingReviewRecordingIDs(t, newFixture) })
	t.Run("drop stats are scoped to the target recording", func(t *testing.T) { runRecordingDropStats(t, newFixture) })
	t.Run("drop positions are scoped to the target recording", func(t *testing.T) { runRecordingDropPositions(t, newFixture) })
	t.Run("encode progress reaches the listener", func(t *testing.T) { runEncodeProgressReport(t, newFixture) })
	t.Run("original routing reads active copies across stores", func(t *testing.T) { runOriginalStoreRouting(t, newFixture) })
	t.Run("original serving requires a visible copy in the requested store", func(t *testing.T) { runOriginalServingInStore(t, newFixture) })
	t.Run("ingest chooses the first rule matching age zero", func(t *testing.T) { runDesiredOriginalStore(t, newFixture) })
	t.Run("ingest writer state is scoped by site and record", func(t *testing.T) { runIngestWriterState(t, newFixture) })
	t.Run("storage observations are scoped by store and root", func(t *testing.T) { runStorageSyncScope(t, newFixture) })
	t.Run("transfer selects present sources for listing and preparation", func(t *testing.T) { runTransferSourcePresence(t, newFixture) })
	t.Run("placement pruning requires a present desired copy", func(t *testing.T) { runPlacementPruningPresence(t, newFixture) })
	t.Run("corrupt derived copy retirement requires a present original", func(t *testing.T) { runCorruptCopyRetirementPresence(t, newFixture) })
	t.Run("orphan paths are scoped by store", func(t *testing.T) { runOrphanStoreScope(t, newFixture) })
	t.Run("active media assets are listed per store", func(t *testing.T) { runActiveMediaAssetsByStore(t, newFixture) })
	t.Run("missing asset candidates are listed and cleared per store", func(t *testing.T) { runMissingAssetCandidatesByStore(t, newFixture) })
	t.Run("serving returns only active assets", func(t *testing.T) { runMediaServingActiveOnly(t, newFixture) })
	t.Run("serving copy selection prefers the first store in name order", func(t *testing.T) { runServingCopySelection(t, newFixture) })
	t.Run("serving covers thumbnails and seek tiles", func(t *testing.T) { runMediaServingDerived(t, newFixture) })
	t.Run("serving excludes trashed originals and encoded", func(t *testing.T) { runServingExcludesTrashed(t, newFixture) })
	t.Run("current cut keep reads ownership and spans from one snapshot", func(t *testing.T) { runCurrentCutKeepSnapshot(t, newFixture) })
	t.Run("encoded publish state reads every field from one snapshot", func(t *testing.T) { runEncodedPublishStateSnapshot(t, newFixture) })
	t.Run("recording playback input shares the committed-original visibility predicate", func(t *testing.T) { runMediaRecordingPlaybackInput(t, newFixture) })
	t.Run("recording removal state reports deleted, purged and superseded times", func(t *testing.T) { runMediaRecordingRemovalState(t, newFixture) })
	t.Run("namespace guard accepts site paths and rejects malformed ones", func(t *testing.T) { runMediaNamespaceMalformed(t, newFixture) })
	t.Run("namespace guard rejects unprefixed originals and encoded files", func(t *testing.T) { runMediaNamespaceUnprefixed(t, newFixture) })
	t.Run("namespace guard leaves thumbnails and seek tiles to their own namespace", func(t *testing.T) { runMediaNamespaceDerived(t, newFixture) })
	t.Run("audit lists every media asset path including reserved namespaces", func(t *testing.T) { runMediaAuditPaths(t, newFixture) })
	t.Run("orphan ageing compares against the database clock", func(t *testing.T) { runMediaOrphanAgeing(t, newFixture) })
	t.Run("missing asset ageing compares against the database clock", func(t *testing.T) { runMediaMissingAgeing(t, newFixture) })
}

// RunMediaPublish はメディアの公開・準備・回収と in-place 登録の契約を実行する。
func RunMediaPublish(t *testing.T, newFixture NewMediaFixture) {
	t.Helper()
	t.Run("clearing ingest progress is idempotent", func(t *testing.T) { runClearIngestProgress(t, newFixture) })
	runIngestCheckpoint(t, newFixture)
	runIngestCheckpointCalls(t, newFixture)
	runMediaReconcileCalls(t, newFixture)
	t.Run("current cut keep is derived from owned chapters", func(t *testing.T) { runCurrentCutKeep(t, newFixture) })
	t.Run("thumbnail and seek tile candidates require a present original", func(t *testing.T) { runMissingDerivativeCandidates(t, newFixture) })
	t.Run("thumbnail reselection candidates carry typed timeline and inputs", func(t *testing.T) { runMediaThumbnailCandidates(t, newFixture) })
	t.Run("original publication freezes policy and clears progress atomically", func(t *testing.T) { runOriginalPublication(t, newFixture) })
	t.Run("original callback failure rolls back rows", func(t *testing.T) { runOriginalPublicationRollback(t, newFixture) })
	t.Run("encoded publication rechecks attempt and desired profiles", func(t *testing.T) { runEncodedPublicationRechecks(t, newFixture) })
	t.Run("encoded pending copy adopts its matching observed generation", func(t *testing.T) { runEncodedPendingCopyAdoption(t, newFixture) })
	t.Run("encoded pending copy with a different generation skips", func(t *testing.T) { runEncodedPendingCopyDifferentGenerationSkips(t, newFixture) })
	t.Run("encoded publication writes its subtitle in the same transaction", func(t *testing.T) { runEncodedSubtitlePublication(t, newFixture) })
	t.Run("subtitle backfill waits for a concurrent publication", func(t *testing.T) { runSubtitleBackfillDuringPublication(t, newFixture) })
	t.Run("encoded publication rejects a subtitle of another generation", func(t *testing.T) { runEncodedSubtitleGenerationMismatch(t, newFixture) })
	t.Run("encoded callback failure rolls back asset", func(t *testing.T) { runEncodedPublicationRollback(t, newFixture) })
	t.Run("publish rejects an object not built from a reservation", func(t *testing.T) { runPublishRejectsUnbuiltObject(t, newFixture) })
	t.Run("thumbnail and seek tiles publish through one callback", func(t *testing.T) { runDerivedPublication(t, newFixture) })
	t.Run("thumbnail replacement requires a present input", func(t *testing.T) { runThumbnailReplacementPresence(t, newFixture) })
	t.Run("preparation commits one live copy per store and generation", func(t *testing.T) {
		runPendingCopyPreparation(t, newFixture(t))
	})
	t.Run("preparation rejects tombstoned paths", func(t *testing.T) {
		runPendingCopyTombstone(t, newFixture(t))
	})
	t.Run("preparation rejects invalid input before any row", func(t *testing.T) {
		runPendingCopyInvalidInput(t, newFixture)
	})
	t.Run("reclaim lists only old pending derived copies in its store and rechecks eligibility", func(t *testing.T) {
		runPendingCopyReclaim(t, newFixture(t))
	})
	t.Run("reclaim passes only owned transfer paths", func(t *testing.T) {
		runPendingCopyTransferOwnership(t, newFixture(t))
	})
	t.Run("publication cannot activate a copy during reclaim", func(t *testing.T) {
		runPendingCopyPublicationWaits(t, newFixture(t))
	})
	t.Run("thumbnail and seek tile callback failures roll back assets", func(t *testing.T) { runDerivedPublicationRollback(t, newFixture) })
	t.Run("in-place registration is idempotent and reuses its active path", func(t *testing.T) { runInPlacePublication(t, newFixture) })
	t.Run("in-place registration derives both generations from the derived path", func(t *testing.T) { runInPlaceGenerationFromPath(t, newFixture) })
	t.Run("in-place recordings take their series from the title on insert and update", func(t *testing.T) { runInPlaceSeries(t, newFixture) })
	t.Run("in-place registration rejects assets of different recordings", func(t *testing.T) { runInPlaceRecordingConflict(t, newFixture) })
	t.Run("in-place registration rejects a tombstoned path until it is renamed", func(t *testing.T) { runInPlaceTombstone(t, newFixture) })
	t.Run("in-place registration rejects a path of a trashed or purged recording", func(t *testing.T) { runInPlaceRemovedRecording(t, newFixture) })
	t.Run("in-place registration rejects a deleting or pending copy", func(t *testing.T) { runInPlaceCopyState(t, newFixture) })
	t.Run("in-place registration rejects a kind or profile mismatch", func(t *testing.T) { runInPlaceKindProfile(t, newFixture) })
	t.Run("in-place registration rejects an existing asset unless all conditions hold", func(t *testing.T) { runInPlaceAssetConditions(t, newFixture) })
	t.Run("commit failure after publish returns an error and leaves no rows", func(t *testing.T) { runPublishCommitFailure(t, newFixture) })
	t.Run("original publication rejects an occupied rel_path without publishing", func(t *testing.T) { runOriginalRelPathConflict(t, newFixture) })
	t.Run("thumbnail and seek tiles skip trashed recordings and existing assets", func(t *testing.T) { runDerivedPublicationSkips(t, newFixture) })
	t.Run("cut publication serializes with chapter edits", func(t *testing.T) { runEncodedCutSerializesWithChapterEdits(t, newFixture) })
	t.Run("cut publication waits for an open chapter edit and rechecks", func(t *testing.T) { runEncodedCutWaitsForChapterEdit(t, newFixture) })
	t.Run("encoded publication waits for an open removal and rechecks", func(t *testing.T) { runEncodedWaitsForOpenRemoval(t, newFixture) })
}

func runOriginalPublication(t *testing.T, newFixture NewMediaFixture) {
	f := newFixture(t)
	ctx := context.Background()
	id := f.NewRecording(t)
	expected := int64(2000)
	f.SetIngestProgress(t, id, 1000, &expected)
	resolverCalls, publishCalls := 0, 0
	if _, ok := mediaEncodePolicy(t, f, id); ok {
		t.Fatal("encode policy exists before original commit")
	}
	err := f.Publisher.CommitOriginal(ctx, store.CommitOriginalInput{
		RecordingID: id, RelPath: fmt.Sprintf("sites/%s/%d/original.m2ts", f.Site, id), SizeBytes: 1000,
	}, func(in store.EncodePolicyInputs) (store.EncodePolicySnapshot, error) {
		resolverCalls++
		if in.RecordingID != id || in.Site != f.Site || in.Reservation != nil {
			t.Fatalf("policy inputs = %+v; want recording %d/site %q without reservation", in, id, f.Site)
		}
		return store.EncodePolicySnapshot{KeepOriginal: "always", EncodeProfiles: []string{"h264"}, CMDetect: true}, nil
	}, func() error {
		publishCalls++
		// 公開の中からは、まだ commit されていない方針と進捗の消去が見えないこと（同じ tx で行うこと）を見る。
		if written, _ := mediaIngestProgress(t, f, id); written == nil {
			t.Errorf("ingest progress was cleared before the original publication committed; the clear must share its transaction")
		}
		if _, ok := mediaEncodePolicy(t, f, id); ok {
			t.Errorf("encode policy was frozen before the original publication committed; the freeze must share its transaction")
		}
		return nil
	})
	if err != nil {
		t.Fatalf("CommitOriginal: %v", err)
	}
	if resolverCalls != 1 || publishCalls != 1 {
		t.Fatalf("resolver calls = %d, publisher calls = %d; want one each", resolverCalls, publishCalls)
	}
	if _, err := f.Serving.GetOriginalMediaAssetForServing(ctx, id); err != nil {
		t.Fatalf("committed original is not visible: %v", err)
	}
	policy, ok := mediaEncodePolicy(t, f, id)
	if !ok || policy.KeepOriginal != "always" || len(policy.EncodeProfiles) != 1 || policy.EncodeProfiles[0] != "h264" || !policy.CMDetect {
		t.Fatalf("Catalog.Export.RecordingEncodePolicies fields KeepOriginal/EncodeProfiles/CMDetect = (%q, %v, %t), found=%t; want always/[h264]/true",
			policy.KeepOriginal, policy.EncodeProfiles, policy.CMDetect, ok)
	}
	if written, expected := mediaIngestProgress(t, f, id); written != nil || expected != nil {
		t.Fatalf("RecordingQuery.Get.IngestWrittenBytes/IngestExpectedBytes remain after original commit: %s/%s", ptrText(written), ptrText(expected))
	}
}

func runOriginalPublicationRollback(t *testing.T, newFixture NewMediaFixture) {
	f := newFixture(t)
	ctx := context.Background()
	id := f.NewRecording(t)
	expected := int64(2000)
	f.SetIngestProgress(t, id, 1000, &expected)
	wantErr := errors.New("publish failed")
	publishCalls := 0
	err := f.Publisher.CommitOriginal(ctx, store.CommitOriginalInput{
		RecordingID: id, RelPath: fmt.Sprintf("sites/%s/%d/original.m2ts", f.Site, id), SizeBytes: 1,
	}, func(store.EncodePolicyInputs) (store.EncodePolicySnapshot, error) {
		return store.EncodePolicySnapshot{KeepOriginal: "always", EncodeProfiles: []string{}}, nil
	}, func() error { publishCalls++; return wantErr })
	if !errors.Is(err, wantErr) {
		t.Fatalf("CommitOriginal error = %v, want publish failure", err)
	}
	if publishCalls != 1 {
		t.Fatalf("publisher calls = %d, want 1", publishCalls)
	}
	if _, err := f.Serving.GetOriginalMediaAssetForServing(ctx, id); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("original after rollback error = %v, want ErrNotFound", err)
	}
	if _, ok := mediaEncodePolicy(t, f, id); ok {
		t.Fatal("encode policy row survived callback rollback")
	}
	if written, gotExpected := mediaIngestProgress(t, f, id); written == nil || *written != 1000 || gotExpected == nil || *gotExpected != expected {
		t.Fatalf("RecordingQuery.Get.IngestWrittenBytes/IngestExpectedBytes after callback rollback = (%s, %s), want 1000/%d", ptrText(written), ptrText(gotExpected), expected)
	}
}

func runEncodedPublicationRechecks(t *testing.T, newFixture NewMediaFixture) {
	f := newFixture(t)
	ctx := context.Background()
	id := f.NewRecording(t)
	f.SetEncodeProfiles(t, id, []string{"h264"})
	attempt := f.BeginEncodeAttempt(t, id, "h264")
	input := store.EncodedPublishInput{
		RecordingID: id, Profile: "h264", Attempt: attempt + 1,
		Object: reservedObject(t, f.Publisher, encodedPending(id, "h264", fmt.Sprintf("sites/%s/%d/encoded.mp4", f.Site, id), 0), nil),
	}
	publishCalls := 0
	published, err := f.Publisher.PublishEncoded(ctx, input, func() error { publishCalls++; return nil })
	if err != nil || published || publishCalls != 0 {
		t.Fatalf("stale attempt publish = (%v, %v), callback calls %d; want skip without callback", published, err, publishCalls)
	}
	input.Attempt = attempt
	f.SetEncodeProfiles(t, id, nil)
	published, err = f.Publisher.PublishEncoded(ctx, input, func() error { publishCalls++; return nil })
	if err != nil || published || publishCalls != 0 {
		t.Fatalf("removed desired profile publish = (%v, %v), callback calls %d; want skip without callback", published, err, publishCalls)
	}
	// 方針の行が無い録画は、どの profile も desired に無いものとして公開しない。
	noPolicyID := f.NewRecording(t)
	noPolicyInput := input
	noPolicyInput.RecordingID = noPolicyID
	noPolicyInput.Object = reservedObject(t, f.Publisher, encodedPending(noPolicyID, "h264", fmt.Sprintf("sites/%s/%d/encoded.mp4", f.Site, noPolicyID), 0), nil)
	noPolicyInput.Attempt = f.BeginEncodeAttempt(t, noPolicyID, "h264")
	published, err = f.Publisher.PublishEncoded(ctx, noPolicyInput, func() error { publishCalls++; return nil })
	if err != nil || published || publishCalls != 0 {
		t.Fatalf("publish without a policy row = (%v, %v), callback calls %d; want skip without callback", published, err, publishCalls)
	}
	f.SetEncodeProfiles(t, id, []string{"h264"})
	published, err = f.Publisher.PublishEncoded(ctx, input, func() error { publishCalls++; return nil })
	if err != nil || !published || publishCalls != 1 {
		t.Fatalf("current encoded publish = (%v, %v), callback calls %d; want one committed callback", published, err, publishCalls)
	}
	if _, err := f.Serving.GetEncodedMediaAssetForServing(ctx, id, "h264"); err != nil {
		t.Fatalf("published encoded asset is not visible: %v", err)
	}
}

func runEncodedPublicationRollback(t *testing.T, newFixture NewMediaFixture) {
	f := newFixture(t)
	ctx := context.Background()
	id := f.NewRecording(t)
	f.SetEncodeProfiles(t, id, []string{"h264"})
	attempt := f.BeginEncodeAttempt(t, id, "h264")
	wantErr := errors.New("publish failed")
	publishCalls := 0
	published, err := f.Publisher.PublishEncoded(ctx, store.EncodedPublishInput{
		RecordingID: id, Profile: "h264", Attempt: attempt,
		Object: reservedObject(t, f.Publisher, encodedPending(id, "h264", fmt.Sprintf("sites/%s/%d/encoded.mp4", f.Site, id), 0), nil),
	}, func() error { publishCalls++; return wantErr })
	if published || !errors.Is(err, wantErr) || publishCalls != 1 {
		t.Fatalf("encoded publish with callback failure = (%v, %v), callback calls %d; want rollback after one callback", published, err, publishCalls)
	}
	if _, err := f.Serving.GetEncodedMediaAssetForServing(ctx, id, "h264"); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("encoded asset after callback rollback = %v, want ErrNotFound", err)
	}
}

func runDerivedPublication(t *testing.T, newFixture NewMediaFixture) {
	f := newFixture(t)
	ctx := context.Background()
	id := f.NewRecording(t)
	originalID := f.NewAsset(t, id, "original", nil, fmt.Sprintf("sites/%s/%d/original.m2ts", f.Site, id), "active")
	thumbnailCalls := 0
	thumbnailPath := fmt.Sprintf("thumbnails/%d.jpg", id)
	published, err := f.Publisher.PublishThumbnail(ctx, store.ThumbnailPublishInput{
		RecordingID: id, InputAssetID: originalID,
		Object: reservedObject(t, f.Publisher, thumbnailPending(id, thumbnailPath, 10, 0), nil),
	}, func() error { thumbnailCalls++; return nil })
	if err != nil || !published || thumbnailCalls != 1 {
		t.Fatalf("thumbnail publish = (%v, %v), callback calls %d; want one committed callback", published, err, thumbnailCalls)
	}
	if _, err := f.Serving.GetThumbnailMediaAssetForServing(ctx, id); err != nil {
		t.Fatalf("published thumbnail is not visible: %v", err)
	}

	seekCalls := 0
	published, err = f.Publisher.PublishSeekTiles(ctx, store.SeekTilesPublishInput{
		RecordingID: id, Object: reservedObject(t, f.Publisher, seekTilesPending(id, fmt.Sprintf("thumbnails/%d_tiles.jpg", id), 0), nil),
	}, func() error { seekCalls++; return nil })
	if err != nil || !published || seekCalls != 1 {
		t.Fatalf("seek tiles publish = (%v, %v), callback calls %d; want one committed callback", published, err, seekCalls)
	}
	if _, err := f.Serving.GetSeekTilesMediaAssetForServing(ctx, id); err != nil {
		t.Fatalf("published seek tiles are not visible: %v", err)
	}
}

func runDerivedPublicationRollback(t *testing.T, newFixture NewMediaFixture) {
	f := newFixture(t)
	ctx := context.Background()
	id := f.NewRecording(t)
	originalID := f.NewAsset(t, id, "original", nil, fmt.Sprintf("sites/%s/%d/original.m2ts", f.Site, id), "active")
	wantErr := errors.New("publish failed")
	thumbnailCalls := 0
	published, err := f.Publisher.PublishThumbnail(ctx, store.ThumbnailPublishInput{
		RecordingID: id, InputAssetID: originalID,
		Object: reservedObject(t, f.Publisher, thumbnailPending(id, fmt.Sprintf("thumbnails/%d.jpg", id), 10, 0), nil),
	}, func() error { thumbnailCalls++; return wantErr })
	if published || !errors.Is(err, wantErr) || thumbnailCalls != 1 {
		t.Fatalf("thumbnail publish with callback failure = (%v, %v), callback calls %d; want rollback after one callback", published, err, thumbnailCalls)
	}
	if _, err := f.Serving.GetThumbnailMediaAssetForServing(ctx, id); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("thumbnail asset after callback rollback = %v, want ErrNotFound", err)
	}

	seekCalls := 0
	published, err = f.Publisher.PublishSeekTiles(ctx, store.SeekTilesPublishInput{
		RecordingID: id, Object: reservedObject(t, f.Publisher, seekTilesPending(id, fmt.Sprintf("thumbnails/%d_tiles.jpg", id), 0), nil),
	}, func() error { seekCalls++; return wantErr })
	if published || !errors.Is(err, wantErr) || seekCalls != 1 {
		t.Fatalf("seek tiles publish with callback failure = (%v, %v), callback calls %d; want rollback after one callback", published, err, seekCalls)
	}
	if _, err := f.Serving.GetSeekTilesMediaAssetForServing(ctx, id); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("seek tiles asset after callback rollback = %v, want ErrNotFound", err)
	}
}

func runInPlacePublication(t *testing.T, newFixture NewMediaFixture) {
	f := newFixture(t)
	ctx := context.Background()
	input := f.NewInPlaceInput(t, fmt.Sprintf("sites/%s/imported/%d.m2ts", f.Site, time.Now().UnixNano()))
	first, err := f.Publisher.RegisterInPlace(ctx, input)
	if err != nil {
		t.Fatalf("first RegisterInPlace: %v", err)
	}
	second, err := f.Publisher.RegisterInPlace(ctx, input)
	if err != nil {
		t.Fatalf("second RegisterInPlace: %v", err)
	}
	if first.RecordingID != second.RecordingID || len(first.AssetIDs) != 1 || len(second.AssetIDs) != 1 || first.AssetIDs[0] != second.AssetIDs[0] {
		t.Fatalf("idempotent results = %+v then %+v", first, second)
	}

	path := fmt.Sprintf("sites/%s/imported/preferred-%d.m2ts", f.Site, time.Now().UnixNano())
	liveRecording := f.NewRecording(t)
	liveAsset := f.NewAsset(t, liveRecording, "original", nil, path, "active")
	preferred := f.NewInPlaceInput(t, path)
	got, err := f.Publisher.RegisterInPlace(ctx, preferred)
	if err != nil {
		t.Fatalf("RegisterInPlace with an existing active path: %v", err)
	}
	if got.RecordingID != liveRecording || len(got.AssetIDs) != 1 || got.AssetIDs[0] != liveAsset {
		t.Fatalf("in-place result = %+v, want active row recording %d/asset %d", got, liveRecording, liveAsset)
	}
}

func runInPlaceGenerationFromPath(t *testing.T, newFixture NewMediaFixture) {
	tests := []struct {
		name    string
		relPath string
		want    int64
	}{
		{name: "g generation", relPath: "encoded/show.g1.mp4", want: 1},
		{name: "u generation", relPath: "encoded/show.u3.mp4", want: 3},
		{name: "int8 maximum", relPath: "encoded/show.g9223372036854775807.mp4", want: 9223372036854775807},
		{name: "int8 overflow", relPath: "encoded/show.g9223372036854775808.mp4", want: 0},
		{name: "no extension", relPath: "encoded/show.g7", want: 0},
		{name: "empty extension", relPath: "encoded/show.g7.", want: 0},
		{name: "zero generation", relPath: "encoded/show.g0.mp4", want: 0},
		{name: "leading zero", relPath: "encoded/show.g01.mp4", want: 0},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			f := newFixture(t)
			profile := "h264"
			input := f.NewInPlaceInput(t, tc.relPath)
			input.Assets = []store.InPlaceAsset{{
				Kind: store.AssetKindEncoded, Profile: &profile, RelPath: tc.relPath, SizeBytes: 1,
			}}
			result, err := f.Publisher.RegisterInPlace(t.Context(), input)
			if err != nil {
				t.Fatalf("RegisterInPlace(%q): %v", tc.relPath, err)
			}
			if len(result.AssetIDs) != 1 {
				t.Fatalf("asset IDs = %v, want one derived asset", result.AssetIDs)
			}
			snapshot := f.ReadMediaAsset(t, result.AssetIDs[0])
			copyGeneration, ok := snapshot.CopyGenerations[tc.relPath]
			if !ok || snapshot.CopyStates[tc.relPath] != "active" || snapshot.DerivedGeneration != tc.want || copyGeneration != tc.want {
				t.Fatalf("logical/copy generations and state for %q = %d/%d/%q (copy found=%t), want %d/%d/active", tc.relPath, snapshot.DerivedGeneration, copyGeneration, snapshot.CopyStates[tc.relPath], ok, tc.want, tc.want)
			}
		})
	}
}

// runInPlaceSeries は in-place 登録した録画の series_key と、シリーズ（store の読み取り）が題名から決まることを確かめる。
// 2 回目と 3 回目は同じ放送イベントを登録し直し、UPDATE の経路で題名に追随することを確かめる。
// 3 回目は英数字を含まない題名にし、キーが無いとき NULL になることを確かめる。
func runInPlaceSeries(t *testing.T, newFixture NewMediaFixture) {
	f := newFixture(t)
	ctx := context.Background()
	input := f.NewInPlaceInput(t, fmt.Sprintf("sites/%s/imported/series-%d.m2ts", f.Site, time.Now().UnixNano()))
	input.Recording.Title = "probe series #1"
	first, err := f.Publisher.RegisterInPlace(ctx, input)
	if err != nil {
		t.Fatalf("first RegisterInPlace: %v", err)
	}
	row, err := f.Query.Get(ctx, first.RecordingID, store.AllRecordingGroups)
	if err != nil {
		t.Fatalf("RecordingQuery.Get(%d) after insert: %v", first.RecordingID, err)
	}
	if got := ptrText(row.SeriesKey); got != "probe" {
		t.Errorf("series_key after in-place insert = %s, want %q", got, "probe")
	}
	if got := ptrText(row.Series); got != "probe" {
		t.Errorf("series after in-place insert = %s, want %q", got, "probe")
	}

	input.Recording.Title = "renamed show #2"
	profile := "h264"
	input.Assets = []store.InPlaceAsset{{
		Kind: store.AssetKindEncoded, Profile: &profile,
		RelPath: fmt.Sprintf("sites/%s/imported/renamed-%d.mp4", f.Site, time.Now().UnixNano()), SizeBytes: 1,
	}}
	second, err := f.Publisher.RegisterInPlace(ctx, input)
	if err != nil {
		t.Fatalf("second RegisterInPlace with a new title: %v", err)
	}
	if second.RecordingID != first.RecordingID {
		t.Fatalf("second RecordingID = %d, want the same recording %d", second.RecordingID, first.RecordingID)
	}
	row, err = f.Query.Get(ctx, second.RecordingID, store.AllRecordingGroups)
	if err != nil {
		t.Fatalf("RecordingQuery.Get(%d) after update: %v", second.RecordingID, err)
	}
	if got := ptrText(row.SeriesKey); got != "renamed" {
		t.Errorf("series_key after in-place update = %s, want %q", got, "renamed")
	}
	if got := ptrText(row.Series); got != "renamed" {
		t.Errorf("series after in-place update = %s, want %q", got, "renamed")
	}

	input.Recording.Title = "♪♪♪"
	mobile := "mobile"
	input.Assets = []store.InPlaceAsset{{
		Kind: store.AssetKindEncoded, Profile: &mobile,
		RelPath: fmt.Sprintf("sites/%s/imported/keyless-%d.mp4", f.Site, time.Now().UnixNano()), SizeBytes: 1,
	}}
	third, err := f.Publisher.RegisterInPlace(ctx, input)
	if err != nil {
		t.Fatalf("third RegisterInPlace with a title that has no series key: %v", err)
	}
	if third.RecordingID != first.RecordingID {
		t.Fatalf("third RecordingID = %d, want the same recording %d", third.RecordingID, first.RecordingID)
	}
	row, err = f.Query.Get(ctx, third.RecordingID, store.AllRecordingGroups)
	if err != nil {
		t.Fatalf("RecordingQuery.Get(%d) after keyless update: %v", third.RecordingID, err)
	}
	if row.SeriesKey != nil {
		t.Errorf("series_key after keyless in-place update = %q, want nil", *row.SeriesKey)
	}
	if row.Series != nil {
		t.Errorf("series after keyless in-place update = %q, want nil", *row.Series)
	}
}

// requireConflict は登録が store.ErrConflict で拒否されたことを確かめる。
func requireConflict(t *testing.T, err error) {
	t.Helper()
	if !errors.Is(err, store.ErrConflict) {
		t.Fatalf("RegisterInPlace error = %v, want store.ErrConflict", err)
	}
}

// requireInPlaceRejection は登録が拒否され、文言に fragment が入ることを確かめる。
// 文言の断片は、どの規則が拒否したかの証拠になる。断片を置かないと、別の規則で落ちても通ってしまう。
func requireInPlaceRejection(t *testing.T, err error, fragment string) {
	t.Helper()
	requireConflict(t, err)
	if !strings.Contains(err.Error(), fragment) {
		t.Fatalf("RegisterInPlace error = %q, want it to contain %q", err, fragment)
	}
}

// runInPlaceRecordingConflict は、登録する 2 つのアセットがそれぞれ別の録画の生きた行に当たるとき、登録を拒否することを確かめる。
func runInPlaceRecordingConflict(t *testing.T, newFixture NewMediaFixture) {
	f := newFixture(t)
	ctx := context.Background()
	now := time.Now().UnixNano()
	pathA := fmt.Sprintf("sites/%s/conflict/a-%d.m2ts", f.Site, now)
	pathB := fmt.Sprintf("sites/%s/conflict/b-%d.m2ts", f.Site, now)
	firstA, err := f.Publisher.RegisterInPlace(ctx, f.NewInPlaceInput(t, pathA))
	if err != nil {
		t.Fatalf("registering the first path: %v", err)
	}
	if _, err := f.Publisher.RegisterInPlace(ctx, f.NewInPlaceInput(t, pathB)); err != nil {
		t.Fatalf("registering the second path in another recording: %v", err)
	}
	input := f.NewInPlaceInput(t, pathA)
	input.Assets = append(input.Assets, store.InPlaceAsset{Kind: store.AssetKindOriginal, RelPath: pathB, SizeBytes: 1})
	_, err = f.Publisher.RegisterInPlace(ctx, input)
	requireInPlaceRejection(t, err, "belong to different recordings")
	if got := f.ReadMediaAsset(t, firstA.AssetIDs[0]).CopyStates[pathA]; got != "active" {
		t.Fatalf("copy state at %q after the rejected registration = %q, want active", pathA, got)
	}
}

// runInPlaceTombstone は、墓石だけが残るパスへの登録を墓石として拒否し、改名したパスへの登録は同じ論理資産で通ることを確かめる。
func runInPlaceTombstone(t *testing.T, newFixture NewMediaFixture) {
	f := newFixture(t)
	ctx := context.Background()
	now := time.Now().UnixNano()
	originalPath := fmt.Sprintf("sites/%s/tombstone/original-%d.m2ts", f.Site, now)
	renamedPath := fmt.Sprintf("sites/%s/tombstone/renamed-%d.m2ts", f.Site, now)
	input := f.NewInPlaceInput(t, originalPath)
	first, err := f.Publisher.RegisterInPlace(ctx, input)
	if err != nil {
		t.Fatalf("registering before the tombstone: %v", err)
	}
	assetID := first.AssetIDs[0]
	// 生きた行を消してから、同じ置き場・パスの墓石を作る。一意索引は墓石も覆う。
	f.DeleteCopy(t, f.CopyID(t, assetID))
	f.AddTombstoneCopy(t, assetID, "tokyo", originalPath, 0)

	_, err = f.Publisher.RegisterInPlace(ctx, input)
	requireInPlaceRejection(t, err, "move or rename")
	if !errors.Is(err, store.ErrInPlacePathTombstoned) {
		t.Fatalf("RegisterInPlace over a tombstone error = %v, want store.ErrInPlacePathTombstoned", err)
	}
	if got := f.ReadMediaAsset(t, assetID).CopyStates[originalPath]; got != "deleted" {
		t.Fatalf("tombstone state after the rejection = %q, want deleted", got)
	}

	input.Assets = []store.InPlaceAsset{{Kind: store.AssetKindOriginal, RelPath: renamedPath, SizeBytes: 1}}
	second, err := f.Publisher.RegisterInPlace(ctx, input)
	if err != nil {
		t.Fatalf("RegisterInPlace after renaming the tombstoned path: %v", err)
	}
	if second.AssetIDs[0] != assetID {
		t.Fatalf("renamed path asset = %d, want the existing logical asset %d", second.AssetIDs[0], assetID)
	}
	snap := f.ReadMediaAsset(t, assetID)
	if snap.CopyStates[renamedPath] != "active" || snap.CopyStates[originalPath] != "deleted" {
		t.Fatalf("copy states after the rename = %v, want the renamed path active and the tombstone deleted", snap.CopyStates)
	}
}

// runInPlaceRemovedRecording は、生きた行の録画がごみ箱か消去済みのとき、同じパスの再登録を拒否することを確かめる。
// 規則 3 に届くよう、先に生きた行で登録してから録画を外す。
func runInPlaceRemovedRecording(t *testing.T, newFixture NewMediaFixture) {
	removals := []struct {
		name   string
		remove func(t *testing.T, f MediaFixture, recordingID int64)
	}{
		{"trashed", func(t *testing.T, f MediaFixture, recordingID int64) { f.SetRecordingTrashed(t, recordingID) }},
		{"purged", func(t *testing.T, f MediaFixture, recordingID int64) { f.SetRecordingPurged(t, recordingID) }},
	}
	for _, tc := range removals {
		t.Run(tc.name, func(t *testing.T) {
			f := newFixture(t)
			ctx := context.Background()
			path := fmt.Sprintf("sites/%s/removed/%s-%d.m2ts", f.Site, tc.name, time.Now().UnixNano())
			input := f.NewInPlaceInput(t, path)
			first, err := f.Publisher.RegisterInPlace(ctx, input)
			if err != nil {
				t.Fatalf("registering before the recording was removed: %v", err)
			}
			tc.remove(t, f, first.RecordingID)

			_, err = f.Publisher.RegisterInPlace(ctx, input)
			requireInPlaceRejection(t, err, "belongs to trashed recording")
			if got := f.ReadMediaAsset(t, first.AssetIDs[0]).CopyStates[path]; got != "active" {
				t.Fatalf("copy state at %q after the rejection = %q, want active", path, got)
			}
		})
	}
}

// runInPlaceCopyState は、同じパスに deleting・pending のコピーがあるとき登録を拒否し、そのコピーを変えないことを確かめる。
func runInPlaceCopyState(t *testing.T, newFixture NewMediaFixture) {
	for _, state := range []string{"deleting", "pending"} {
		t.Run(state, func(t *testing.T) {
			f := newFixture(t)
			ctx := context.Background()
			path := fmt.Sprintf("sites/%s/copy-state/%s-%d.m2ts", f.Site, state, time.Now().UnixNano())
			assetID := f.NewAsset(t, f.NewRecording(t), store.AssetKindOriginal, nil, path, state)

			_, err := f.Publisher.RegisterInPlace(ctx, f.NewInPlaceInput(t, path))
			requireInPlaceRejection(t, err, "is "+state+" and will be unlinked")
			if got := f.ReadMediaAsset(t, assetID).CopyStates[path]; got != state {
				t.Fatalf("copy state at %q after the rejection = %q, want %q", path, got, state)
			}
		})
	}
}

// runInPlaceKindProfile は、同じパスの生きた行と kind または profile が違う登録を拒否することを確かめる。
func runInPlaceKindProfile(t *testing.T, newFixture NewMediaFixture) {
	h264 := "h264"
	mobile := "mobile"
	tests := []struct {
		name  string
		asset store.InPlaceAsset
	}{
		{"profile", store.InPlaceAsset{Kind: store.AssetKindEncoded, Profile: &mobile, SizeBytes: 1}},
		{"kind", store.InPlaceAsset{Kind: store.AssetKindOriginal, SizeBytes: 1}},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			f := newFixture(t)
			ctx := context.Background()
			path := fmt.Sprintf("sites/%s/kind-profile/%s-%d.mp4", f.Site, tc.name, time.Now().UnixNano())
			assetID := f.NewAsset(t, f.NewRecording(t), store.AssetKindEncoded, &h264, path, "active")

			asset := tc.asset
			asset.RelPath = path
			input := f.NewInPlaceInput(t, path)
			input.Assets = []store.InPlaceAsset{asset}
			_, err := f.Publisher.RegisterInPlace(ctx, input)
			requireInPlaceRejection(t, err, "published asset")
			if got := f.ReadMediaAsset(t, assetID).CopyStates[path]; got != "active" {
				t.Fatalf("copy state at %q after the rejection = %q, want active", path, got)
			}
		})
	}
}

// runInPlaceAssetConditions は、既存の論理資産に登録を通す条件を 1 つずつ破って拒否されることと、
// 全部を満たすときだけ通ることを確かめる。条件は、この置き場に生きたコピーが無いこと、パスの世代が現行と等しいこと。
// 録画がごみ箱か消去済みのときの upsert の条件は、並行するごみ箱移動への備えで、ここでは検査しない。
func runInPlaceAssetConditions(t *testing.T, newFixture NewMediaFixture) {
	const storeName = "tokyo"
	h264 := "h264"
	encodedAsset := func(relPath string) store.InPlaceAsset {
		return store.InPlaceAsset{Kind: store.AssetKindEncoded, Profile: &h264, RelPath: relPath, SizeBytes: 100}
	}
	// setup は世代 8 の生きたコピーを 1 つ登録し、以降の登録に同じ録画を使うための入力を返す。
	setup := func(t *testing.T) (MediaFixture, store.InPlaceInput, int64) {
		t.Helper()
		f := newFixture(t)
		input := f.NewInPlaceInput(t, "encoded/show.g8.mp4")
		input.Assets = []store.InPlaceAsset{encodedAsset("encoded/show.g8.mp4")}
		first, err := f.Publisher.RegisterInPlace(context.Background(), input)
		if err != nil {
			t.Fatalf("registering generation 8: %v", err)
		}
		return f, input, first.AssetIDs[0]
	}
	// retire は生きたコピーを消し、同じ置き場・パスの墓石に置き換える。
	retire := func(t *testing.T, f MediaFixture, assetID int64, relPath string, generation int64) {
		t.Helper()
		f.DeleteCopy(t, f.CopyID(t, assetID))
		f.AddTombstoneCopy(t, assetID, storeName, relPath, generation)
	}
	register := func(f MediaFixture, input store.InPlaceInput, relPath string) (store.InPlaceResult, error) {
		input.Assets = []store.InPlaceAsset{encodedAsset(relPath)}
		return f.Publisher.RegisterInPlace(context.Background(), input)
	}

	t.Run("live copy in this store", func(t *testing.T) {
		f, input, assetID := setup(t)
		// 世代は現行（8）と等しいが、この置き場に生きたコピーがある。
		_, err := register(f, input, "encoded/other.g8.mp4")
		requireConflict(t, err)
		snap := f.ReadMediaAsset(t, assetID)
		if snap.TotalCopies != 1 || snap.CopyStates["encoded/show.g8.mp4"] != "active" {
			t.Fatalf("copies after the rejection = %+v, want only the original active copy", snap)
		}
	})
	t.Run("live copy of another generation in this store", func(t *testing.T) {
		f, input, assetID := setup(t)
		f.DeleteCopy(t, f.CopyID(t, assetID))
		// 旧世代（7）の生きたコピーがまだこの置き場にある。現行の世代（8）の新しいパスを足すと、同じ置き場に 2 つ目の生きたコピーになる。
		f.AddActiveCopyAtGeneration(t, assetID, storeName, "encoded/show.g7.mp4", 7)
		_, err := register(f, input, "encoded/renamed-show.g8.mp4")
		requireConflict(t, err)
	})
	t.Run("older generation", func(t *testing.T) {
		f, input, assetID := setup(t)
		retire(t, f, assetID, "encoded/show.g8.mp4", 8)
		_, err := register(f, input, "encoded/show.g7.mp4")
		requireConflict(t, err)
		snap := f.ReadMediaAsset(t, assetID)
		if snap.DerivedGeneration != 8 {
			t.Fatalf("logical generation = %d after a rejected older generation, want 8", snap.DerivedGeneration)
		}
		if snap.TotalCopies != 1 {
			t.Fatalf("copy rows after the rejection = %d, want only the tombstone", snap.TotalCopies)
		}
	})
	t.Run("newer generation", func(t *testing.T) {
		f, input, assetID := setup(t)
		retire(t, f, assetID, "encoded/show.g8.mp4", 8)
		_, err := register(f, input, "encoded/show.g9.mp4")
		requireConflict(t, err)
	})
	t.Run("all conditions hold", func(t *testing.T) {
		f, input, assetID := setup(t)
		retire(t, f, assetID, "encoded/show.g8.mp4", 8)
		second, err := register(f, input, "encoded/renamed-show.g8.mp4")
		if err != nil {
			t.Fatalf("registering a renamed file at the current generation: %v", err)
		}
		if second.AssetIDs[0] != assetID {
			t.Fatalf("asset id = %d, want %d", second.AssetIDs[0], assetID)
		}
		// 削除済みの行は残り、生きたコピーが新しく 1 行できる。
		snap := f.ReadMediaAsset(t, assetID)
		if snap.DerivedGeneration != 8 || snap.ActiveCopies != 1 || snap.TotalCopies != 2 {
			t.Fatalf("snapshot = %+v, want generation 8, 1 active copy of 2", snap)
		}
	})
}

func runCurrentCutKeep(t *testing.T, newFixture NewMediaFixture) {
	f := newFixture(t)
	ctx := context.Background()
	id := f.NewRecording(t)
	f.SetCMRanges(t, id, []chapters.Range{{StartMs: 1000, EndMs: 2000}})
	if keep, owned, err := f.Reconcile.GetCurrentCutKeep(ctx, id); err != nil || owned || len(keep) != 0 {
		t.Fatalf("GetCurrentCutKeep(%d) without ownership = (%v, %v, %v), want (nil, false, nil)", id, keep, owned, err)
	}

	f.SetChapterSpans(t, id, []chapters.Span{
		{StartMs: 0, EndMs: 30030, Label: "main"},
		{StartMs: 30030, EndMs: 45045, Label: "CM", Cut: true},
		{StartMs: 45045, EndMs: 60060, Label: "end"},
	})
	want := []chapters.Range{{StartMs: 0, EndMs: 30030}, {StartMs: 45045, EndMs: 60060}}
	keep, owned, err := f.Reconcile.GetCurrentCutKeep(ctx, id)
	if err != nil || !owned || !chapters.SameRanges(keep, want) {
		t.Fatalf("GetCurrentCutKeep(%d) = (%v, %v, %v), want (%v, true, nil)", id, keep, owned, err, want)
	}

	allCutID := f.NewRecording(t)
	f.SetChapterSpans(t, allCutID, []chapters.Span{{StartMs: 0, EndMs: 60060, Label: "CM", Cut: true}})
	keep, owned, err = f.Reconcile.GetCurrentCutKeep(ctx, allCutID)
	if err != nil || !owned || len(keep) != 0 {
		t.Fatalf("GetCurrentCutKeep(%d) for all-cut timeline = (%v, %v, %v), want (nil, true, nil)", allCutID, keep, owned, err)
	}

	f.SetRecordingPurged(t, id)
	if _, _, err := f.Reconcile.GetCurrentCutKeep(ctx, id); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("GetCurrentCutKeep(%d) after purge error = %v, want ErrNotFound", id, err)
	}
}

func runRecordingEncodeTimes(t *testing.T, newFixture NewMediaFixture) {
	f := newFixture(t)
	ctx := context.Background()
	id := f.NewRecording(t)
	times, err := f.Reconcile.GetRecordingEncodeTimes(ctx, id)
	if err != nil || times.StartedAt != nil || times.EndedAt != nil || times.ProgramDurationMs != 60_000 {
		t.Fatalf("GetRecordingEncodeTimes(%d) with NULL timestamps = (%+v, %v), want NULL/NULL/60000", id, times, err)
	}

	startedAt := time.Date(2026, 4, 5, 6, 7, 8, 0, time.UTC)
	endedAt := startedAt.Add(90 * time.Minute)
	f.SetRecordingEncodeTimes(t, id, &startedAt, &endedAt)
	times, err = f.Reconcile.GetRecordingEncodeTimes(ctx, id)
	if err != nil || times.StartedAt == nil || !times.StartedAt.Equal(startedAt) || times.EndedAt == nil || !times.EndedAt.Equal(endedAt) {
		t.Fatalf("GetRecordingEncodeTimes(%d) with timestamps = (%+v, %v), want %s..%s", id, times, err, startedAt, endedAt)
	}

	f.SetRecordingEncodeTimes(t, id, nil, &endedAt)
	times, err = f.Reconcile.GetRecordingEncodeTimes(ctx, id)
	if err != nil || times.StartedAt != nil || times.EndedAt == nil || !times.EndedAt.Equal(endedAt) {
		t.Fatalf("GetRecordingEncodeTimes(%d) with one NULL timestamp = (%+v, %v), want NULL/%s", id, times, err, endedAt)
	}
	f.SetRecordingEncodeTimes(t, id, &startedAt, nil)
	times, err = f.Reconcile.GetRecordingEncodeTimes(ctx, id)
	if err != nil || times.StartedAt == nil || !times.StartedAt.Equal(startedAt) || times.EndedAt != nil {
		t.Fatalf("GetRecordingEncodeTimes(%d) with inverse NULL timestamp = (%+v, %v), want %s/NULL", id, times, err, startedAt)
	}
	if _, err := f.Reconcile.GetRecordingEncodeTimes(ctx, int64(1<<63-1)); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("GetRecordingEncodeTimes for missing recording error = %v, want ErrNotFound", err)
	}
}

func runRecordingNotifySubject(t *testing.T, newFixture NewMediaFixture) {
	f := newFixture(t)
	ctx := context.Background()
	id := f.NewRecording(t)
	f.SetRecordingPurged(t, id)
	subject, err := f.Reconcile.GetRecordingNotifySubject(ctx, id)
	if err != nil || subject.Site != f.Site || subject.Title != "store media contract fixture" {
		t.Fatalf("GetRecordingNotifySubject(%d) after purge = (%+v, %v), want site %q and fixture title", id, subject, err, f.Site)
	}
	if _, err := f.Reconcile.GetRecordingNotifySubject(ctx, int64(1<<63-1)); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("GetRecordingNotifySubject for missing recording error = %v, want ErrNotFound", err)
	}
}

// runIngestOriginalRelPath は転送前確認が束縛した置き場の原本の rel_path を読むことを検査する。
// 原本が無い、または置き場に無いときは store.ErrNotFound を返す（呼び出し元は置き場に無いと読む）。
// 同じ置き場に複数あるときは active のコピーを選ぶ。
func runIngestOriginalRelPath(t *testing.T, newFixture NewMediaFixture) {
	f := newFixture(t)
	ctx := t.Context()
	if _, err := f.Precheck.GetIngestOriginalRelPath(ctx, f.NewRecording(t)); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("GetIngestOriginalRelPath without an original = %v, want ErrNotFound", err)
	}
	for _, state := range []string{"active", "deleting", "deleted"} {
		recordingID := f.NewRecording(t)
		relPath := "sites/default/ingest-original-" + state + ".m2ts"
		f.NewAsset(t, recordingID, "original", nil, relPath, state)
		got, err := f.Precheck.GetIngestOriginalRelPath(ctx, recordingID)
		if err != nil || got != relPath {
			t.Fatalf("GetIngestOriginalRelPath with a %s original = (%q, %v), want (%q, nil)", state, got, err, relPath)
		}
	}

	// 原本のコピーが束縛していない置き場にだけある。
	elsewhere := f.NewRecording(t)
	elsewhereAsset := f.NewAsset(t, elsewhere, "original", nil, "sites/default/elsewhere-original.m2ts", "active")
	f.AddCopy(t, elsewhereAsset, "takamatsu", "sites/default/elsewhere-original-takamatsu.m2ts")
	f.DeleteCopy(t, f.CopyID(t, elsewhereAsset))
	if got, err := f.Precheck.GetIngestOriginalRelPath(ctx, elsewhere); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("GetIngestOriginalRelPath with the original only in another store = (%q, %v), want ErrNotFound", got, err)
	}

	// 同じ置き場に active と deleted のコピーがあるとき、新しいのは deleted で、active を選ぶ。
	both := f.NewRecording(t)
	activePath := "sites/default/both-active.m2ts"
	bothAsset := f.NewAsset(t, both, "original", nil, activePath, "active")
	f.SetCopyCreatedAt(t, f.CopyID(t, bothAsset), time.Now().Add(-time.Hour))
	f.AddTombstoneCopy(t, bothAsset, "tokyo", "sites/default/both-deleted.m2ts", 0)
	if got, err := f.Precheck.GetIngestOriginalRelPath(ctx, both); err != nil || got != activePath {
		t.Fatalf("GetIngestOriginalRelPath with an older active and a newer deleted copy = (%q, %v), want (%q, nil)", got, err, activePath)
	}
}

func runHasOriginalMediaAsset(t *testing.T, newFixture NewMediaFixture) {
	f := newFixture(t)
	ctx := context.Background()
	id := f.NewRecording(t)
	if has, err := f.Precheck.HasOriginalMediaAsset(ctx, id); err != nil || has {
		t.Fatalf("HasOriginalMediaAsset(%d) without row = (%v, %v), want (false, nil)", id, has, err)
	}
	f.NewAsset(t, id, "thumbnail", nil, fmt.Sprintf("sites/%s/%d/thumbnail.jpg", f.Site, id), "active")
	if has, err := f.Precheck.HasOriginalMediaAsset(ctx, id); err != nil || has {
		t.Fatalf("HasOriginalMediaAsset(%d) with only a thumbnail = (%v, %v), want (false, nil)", id, has, err)
	}
	f.NewAsset(t, id, "original", nil, fmt.Sprintf("sites/%s/%d/original.m2ts", f.Site, id), "deleted")
	if has, err := f.Precheck.HasOriginalMediaAsset(ctx, id); err != nil || !has {
		t.Fatalf("HasOriginalMediaAsset(%d) with deleted row = (%v, %v), want (true, nil)", id, has, err)
	}
}

func runLiveMediaAssetRecordingID(t *testing.T, newFixture NewMediaFixture) {
	f := newFixture(t)
	ctx := context.Background()
	for _, state := range []string{"active", "deleting"} {
		id := f.NewRecording(t)
		relPath := fmt.Sprintf("sites/%s/%d/%s.m2ts", f.Site, id, state)
		f.NewAsset(t, id, "original", nil, relPath, state)
		got, err := f.Precheck.GetLiveMediaAssetRecordingID(ctx, relPath)
		if err != nil || got != id {
			t.Fatalf("GetLiveMediaAssetRecordingID(%q) for %s row = (%d, %v), want (%d, nil)", relPath, state, got, err, id)
		}
	}

	thumbnailID := f.NewRecording(t)
	thumbnailPath := fmt.Sprintf("sites/%s/%d/thumbnail.jpg", f.Site, thumbnailID)
	f.NewAsset(t, thumbnailID, "thumbnail", nil, thumbnailPath, "active")
	if got, err := f.Precheck.GetLiveMediaAssetRecordingID(ctx, thumbnailPath); err != nil || got != thumbnailID {
		t.Fatalf("GetLiveMediaAssetRecordingID(%q) for non-original row = (%d, %v), want (%d, nil)", thumbnailPath, got, err, thumbnailID)
	}

	deletedID := f.NewRecording(t)
	deletedPath := fmt.Sprintf("sites/%s/%d/deleted.m2ts", f.Site, deletedID)
	f.NewAsset(t, deletedID, "original", nil, deletedPath, "deleted")
	if _, err := f.Precheck.GetLiveMediaAssetRecordingID(ctx, deletedPath); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("GetLiveMediaAssetRecordingID(%q) for deleted-only row error = %v, want ErrNotFound", deletedPath, err)
	}
}

func runClearIngestProgress(t *testing.T, newFixture NewMediaFixture) {
	f := newFixture(t)
	ctx := context.Background()
	id := f.NewRecording(t)
	otherID := f.NewRecording(t)
	f.SetIngestProgress(t, id, 100, nil)
	f.SetIngestProgress(t, otherID, 200, nil)
	if written, expected := mediaIngestProgress(t, f, id); written == nil || *written != 100 || expected != nil {
		t.Fatalf("RecordingQuery.Get.IngestWrittenBytes/IngestExpectedBytes before clear = (%s, %s), want 100/nil", ptrText(written), ptrText(expected))
	}
	if err := f.Publisher.ClearIngestProgress(ctx, id); err != nil {
		t.Fatalf("ClearIngestProgress(%d): %v", id, err)
	}
	if written, expected := mediaIngestProgress(t, f, id); written != nil || expected != nil {
		t.Fatalf("RecordingQuery.Get.IngestWrittenBytes/IngestExpectedBytes remain after clear: %s/%s", ptrText(written), ptrText(expected))
	}
	if written, expected := mediaIngestProgress(t, f, otherID); written == nil || *written != 200 || expected != nil {
		t.Fatalf("RecordingQuery.Get.IngestWrittenBytes/IngestExpectedBytes for other recording after clear = (%s, %s), want 200/nil", ptrText(written), ptrText(expected))
	}
	if err := f.Publisher.ClearIngestProgress(ctx, id); err != nil {
		t.Fatalf("ClearIngestProgress(%d) without row: %v", id, err)
	}
}

func runMediaJobInputs(t *testing.T, newFixture NewMediaFixture) {
	f := newFixture(t)
	ctx := context.Background()
	id := f.NewRecording(t)
	if _, err := f.Reconcile.GetActiveOriginalMediaAsset(ctx, id); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("GetActiveOriginalMediaAsset(%d) error = %v, want ErrNotFound", id, err)
	}
	if has, err := f.Reconcile.HasActiveThumbnailMediaAsset(ctx, id); err != nil || has {
		t.Fatalf("HasActiveThumbnailMediaAsset(%d) = (%v, %v), want (false, nil)", id, has, err)
	}

	originalPath := fmt.Sprintf("sites/home/%d/original.m2ts", id)
	originalID := f.NewAsset(t, id, "original", nil, originalPath, "active")
	original, err := f.Reconcile.GetActiveOriginalMediaAsset(ctx, id)
	if err != nil {
		t.Fatalf("GetActiveOriginalMediaAsset(%d): %v", id, err)
	}
	if original.ID != originalID || original.RelPath != originalPath {
		t.Fatalf("active original = %+v, want id %d and path %q", original, originalID, originalPath)
	}

	thumbnailID := f.NewAsset(t, id, "thumbnail", nil, fmt.Sprintf("thumbnails/%d.jpg", id), "active")
	if has, err := f.Reconcile.HasActiveThumbnailMediaAsset(ctx, id); err != nil || !has {
		t.Fatalf("HasActiveThumbnailMediaAsset(%d) = (%v, %v), want (true, nil)", id, has, err)
	}
	f.SetAssetState(t, thumbnailID, "deleted")
	if has, err := f.Reconcile.HasActiveThumbnailMediaAsset(ctx, id); err != nil || has {
		t.Fatalf("HasActiveThumbnailMediaAsset(%d) after deletion = (%v, %v), want (false, nil)", id, has, err)
	}
	if has, err := f.Reconcile.HasActiveSeekTilesMediaAsset(ctx, id); err != nil || has {
		t.Fatalf("HasActiveSeekTilesMediaAsset(%d) = (%v, %v), want (false, nil)", id, has, err)
	}
	seekTilesID := f.NewAsset(t, id, "seek_tiles", nil, fmt.Sprintf("thumbnails/%d_tiles.jpg", id), "active")
	if has, err := f.Reconcile.HasActiveSeekTilesMediaAsset(ctx, id); err != nil || !has {
		t.Fatalf("HasActiveSeekTilesMediaAsset(%d) = (%v, %v), want (true, nil)", id, has, err)
	}
	f.SetAssetState(t, seekTilesID, "deleted")
	if has, err := f.Reconcile.HasActiveSeekTilesMediaAsset(ctx, id); err != nil || has {
		t.Fatalf("HasActiveSeekTilesMediaAsset(%d) after deletion = (%v, %v), want (false, nil)", id, has, err)
	}
	f.SetAssetState(t, originalID, "deleted")
	if _, err := f.Reconcile.GetActiveOriginalMediaAsset(ctx, id); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("GetActiveOriginalMediaAsset(%d) after deletion error = %v, want ErrNotFound", id, err)
	}
}

func runMediaEncodePlanning(t *testing.T, newFixture NewMediaFixture) {
	f := newFixture(t)
	runMediaEncodePlanningContract(t, f)
}

func runMediaServingActiveOnly(t *testing.T, newFixture NewMediaFixture) {
	f := newFixture(t)
	ctx := context.Background()
	for _, state := range []string{"deleting", "deleted"} {
		t.Run("original "+state, func(t *testing.T) {
			id := f.NewRecording(t)
			f.NewAsset(t, id, "original", nil, fmt.Sprintf("sites/home/%d/original.m2ts", id), state)
			if _, err := f.Serving.GetOriginalMediaAssetForServing(ctx, id); !errors.Is(err, store.ErrNotFound) {
				t.Fatalf("GetOriginalMediaAssetForServing(%d) error = %v, want ErrNotFound", id, err)
			}
		})
		t.Run("encoded "+state, func(t *testing.T) {
			id := f.NewRecording(t)
			profile := "h264"
			f.NewAsset(t, id, "encoded", &profile, fmt.Sprintf("sites/home/%d/encoded.mp4", id), state)
			if _, err := f.Serving.GetEncodedMediaAssetForServing(ctx, id, profile); !errors.Is(err, store.ErrNotFound) {
				t.Fatalf("GetEncodedMediaAssetForServing(%d, %q) error = %v, want ErrNotFound", id, profile, err)
			}
		})
	}

	id := f.NewRecording(t)
	path := "sites/home/active.m2ts"
	assetID := f.NewAsset(t, id, "original", nil, path, "active")
	asset, err := f.Serving.GetOriginalMediaAssetForServing(ctx, id)
	if err != nil {
		t.Fatalf("GetOriginalMediaAssetForServing(%d): %v", id, err)
	}
	if asset.ID != assetID || asset.RelPath != path {
		t.Fatalf("served original = %+v, want id %d and path %q", asset, assetID, path)
	}
}

func runMediaServingDerived(t *testing.T, newFixture NewMediaFixture) {
	f := newFixture(t)
	ctx := context.Background()
	kinds := []struct {
		kind string
		path func(id int64) string
		get  func(id int64) (store.MediaAsset, error)
	}{
		{"thumbnail", func(id int64) string { return fmt.Sprintf("thumbnails/%d.jpg", id) },
			func(id int64) (store.MediaAsset, error) { return f.Serving.GetThumbnailMediaAssetForServing(ctx, id) }},
		{"seek_tiles", func(id int64) string { return fmt.Sprintf("thumbnails/%d_tiles.jpg", id) },
			func(id int64) (store.MediaAsset, error) { return f.Serving.GetSeekTilesMediaAssetForServing(ctx, id) }},
	}
	for _, k := range kinds {
		for _, state := range []string{"deleting", "deleted"} {
			t.Run(k.kind+" "+state, func(t *testing.T) {
				id := f.NewRecording(t)
				f.NewAsset(t, id, k.kind, nil, k.path(id), state)
				if _, err := k.get(id); !errors.Is(err, store.ErrNotFound) {
					t.Fatalf("%s %s error = %v, want ErrNotFound", k.kind, state, err)
				}
			})
		}
		t.Run(k.kind+" of a trashed recording", func(t *testing.T) {
			id := f.NewRecording(t)
			f.NewAsset(t, id, k.kind, nil, k.path(id), "active")
			f.SetRecordingTrashed(t, id)
			if _, err := k.get(id); !errors.Is(err, store.ErrNotFound) {
				t.Fatalf("trashed %s error = %v, want ErrNotFound", k.kind, err)
			}
		})
		t.Run(k.kind+" active", func(t *testing.T) {
			id := f.NewRecording(t)
			assetID := f.NewAsset(t, id, k.kind, nil, k.path(id), "active")
			got, err := k.get(id)
			if err != nil {
				t.Fatalf("%s: %v", k.kind, err)
			}
			if got.ID != assetID || got.RelPath != k.path(id) {
				t.Fatalf("%s = %+v, want id %d path %q", k.kind, got, assetID, k.path(id))
			}
		})
	}
}

func runMediaRecordingPlaybackInput(t *testing.T, newFixture NewMediaFixture) {
	f := newFixture(t)
	ctx := context.Background()
	startedAt := time.Date(2026, 10, 25, 3, 4, 5, 0, time.UTC)
	id := f.NewRecording(t)
	f.SetRecordingEncodeTimes(t, id, &startedAt, nil)
	assetID := f.NewAsset(t, id, "original", nil, fmt.Sprintf("sites/%s/%d/original.m2ts", f.Site, id), "active")

	target, err := f.Serving.GetRecordingPlaybackInput(ctx, id)
	if err != nil {
		t.Fatalf("GetRecordingPlaybackInput(%d): %v", id, err)
	}
	if target.Kind != store.RecordingPlaybackInputOriginal || target.ID != assetID || target.IngestGeneration != 0 || target.StartedAt == nil || !target.StartedAt.Equal(startedAt) {
		t.Fatalf("target = %+v, want asset %d, generation 0 and start %s", target, assetID, startedAt)
	}

	if _, err := f.Serving.GetRecordingPlaybackInput(ctx, -1); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("GetRecordingPlaybackInput(missing) error = %v, want ErrNotFound", err)
	}

	missingOriginalID := f.NewRecording(t)
	if _, err := f.Serving.GetRecordingPlaybackInput(ctx, missingOriginalID); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("GetRecordingPlaybackInput(without input) error = %v, want ErrNotFound", err)
	}

	removedAt := time.Date(2026, 10, 25, 3, 4, 5, 0, time.UTC)
	purgedAt := removedAt.Add(time.Hour)
	supersededAt := removedAt.Add(2 * time.Hour)
	for _, tc := range []struct {
		name                              string
		state                             string
		deletedAt, purgedAt, supersededAt *time.Time
	}{
		{name: "inactive original", state: "deleting"},
		{name: "trash", state: "active", deletedAt: &removedAt},
		{name: "purge", state: "active", deletedAt: &removedAt, purgedAt: &purgedAt},
		{name: "supersede", state: "active", supersededAt: &supersededAt},
	} {
		t.Run(tc.name, func(t *testing.T) {
			removedID := f.NewRecording(t)
			f.NewAsset(t, removedID, "original", nil, fmt.Sprintf("sites/%s/%d/original.m2ts", f.Site, removedID), tc.state)
			if tc.deletedAt != nil || tc.purgedAt != nil || tc.supersededAt != nil {
				f.SetRecordingRemovalTimes(t, removedID, tc.deletedAt, tc.purgedAt, tc.supersededAt)
			}
			if _, err := f.Serving.GetRecordingPlaybackInput(ctx, removedID); !errors.Is(err, store.ErrNotFound) {
				t.Fatalf("GetRecordingPlaybackInput(%s) error = %v, want ErrNotFound", tc.name, err)
			}
		})
	}
}

func runMediaRecordingRemovalState(t *testing.T, newFixture NewMediaFixture) {
	f := newFixture(t)
	ctx := context.Background()
	deleted := time.Date(2026, 3, 4, 5, 6, 7, 0, time.UTC)
	purged := deleted.Add(time.Hour)
	superseded := deleted.Add(2 * time.Hour)
	for _, tc := range []struct {
		name                        string
		deleted, purged, superseded *time.Time
	}{
		{"none", nil, nil, nil},
		{"deleted", &deleted, nil, nil},
		{"purged", &deleted, &purged, nil},
		{"superseded", nil, nil, &superseded},
	} {
		id := f.NewRecording(t)
		if tc.deleted != nil || tc.purged != nil || tc.superseded != nil {
			f.SetRecordingRemovalTimes(t, id, tc.deleted, tc.purged, tc.superseded)
		}
		got, err := f.Serving.GetRecordingRemovalState(ctx, id)
		if err != nil {
			t.Fatalf("GetRecordingRemovalState(%s): %v", tc.name, err)
		}
		for _, field := range []struct {
			name      string
			got, want *time.Time
		}{{"DeletedAt", got.DeletedAt, tc.deleted}, {"PurgedAt", got.PurgedAt, tc.purged}, {"SupersededAt", got.SupersededAt, tc.superseded}} {
			if (field.got == nil) != (field.want == nil) || (field.got != nil && !field.got.Equal(*field.want)) {
				t.Errorf("GetRecordingRemovalState(%s).%s = %s, want %s", tc.name, field.name, ptrText(field.got), ptrText(field.want))
			}
		}
	}
	if _, err := f.Serving.GetRecordingRemovalState(ctx, -1); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("GetRecordingRemovalState(missing) error = %v, want ErrNotFound", err)
	}
}

func runMediaNamespaceMalformed(t *testing.T, newFixture NewMediaFixture) {
	f := newFixture(t)
	ctx := context.Background()
	validID := f.NewRecording(t)
	f.NewAsset(t, validID, "original", nil, "sites/home/archive/show.m2ts", "active")
	if violation, err := f.Reconcile.FindInvalidMediaAssetRelPath(ctx); err != nil || violation != nil {
		t.Fatalf("FindInvalidMediaAssetRelPath() = (%+v, %v), want (nil, nil)", violation, err)
	}

	invalidID := f.NewRecording(t)
	assetID := f.NewAsset(t, invalidID, "original", nil, "sites//archive/show.m2ts", "active")
	violation, err := f.Reconcile.FindInvalidMediaAssetRelPath(ctx)
	if err != nil {
		t.Fatalf("FindInvalidMediaAssetRelPath(): %v", err)
	}
	if violation == nil || violation.ID != assetID || violation.RelPath != "sites//archive/show.m2ts" {
		t.Fatalf("violation = %+v, want asset %d with malformed site path", violation, assetID)
	}
	f.SetAssetState(t, assetID, "deleted")
	if violation, err := f.Reconcile.FindInvalidMediaAssetRelPath(ctx); err != nil || violation != nil {
		t.Fatalf("FindInvalidMediaAssetRelPath() after deleting malformed row = (%+v, %v), want (nil, nil)", violation, err)
	}
}

func runMediaNamespaceUnprefixed(t *testing.T, newFixture NewMediaFixture) {
	const unprefixed = "20240101/show.m2ts"
	for _, kind := range []string{"original", "encoded"} {
		t.Run(kind, func(t *testing.T) {
			f := newFixture(t)
			var profile *string
			if kind == "encoded" {
				p := "h264"
				profile = &p
			}
			assetID := f.NewAsset(t, f.NewRecording(t), kind, profile, unprefixed, "active")
			violation, err := f.Reconcile.FindInvalidMediaAssetRelPath(context.Background())
			if err != nil {
				t.Fatalf("FindInvalidMediaAssetRelPath(): %v", err)
			}
			if violation == nil || violation.ID != assetID || violation.Kind != kind || violation.RelPath != unprefixed {
				t.Fatalf("violation = %+v, want %s asset %d at %q", violation, kind, assetID, unprefixed)
			}
		})
	}
}

func runMediaNamespaceDerived(t *testing.T, newFixture NewMediaFixture) {
	f := newFixture(t)
	id := f.NewRecording(t)
	f.NewAsset(t, id, "thumbnail", nil, fmt.Sprintf("thumbnails/%d.jpg", id), "active")
	f.NewAsset(t, id, "seek_tiles", nil, fmt.Sprintf("thumbnails/%d_tiles.jpg", id), "active")
	if violation, err := f.Reconcile.FindInvalidMediaAssetRelPath(context.Background()); err != nil || violation != nil {
		t.Fatalf("FindInvalidMediaAssetRelPath() = (%+v, %v), want (nil, nil) for thumbnails/ paths", violation, err)
	}
}

func runMediaAuditPaths(t *testing.T, newFixture NewMediaFixture) {
	f := newFixture(t)
	ctx := context.Background()
	id := f.NewRecording(t)
	want := []string{
		"sites/home/archive/20240101/show.m2ts",
		fmt.Sprintf("thumbnails/%d.jpg", id),
		fmt.Sprintf("thumbnails/%d_tiles.jpg", id),
	}
	f.NewAsset(t, id, "original", nil, want[0], "deleted")
	f.NewAsset(t, id, "thumbnail", nil, want[1], "active")
	f.NewAsset(t, id, "seek_tiles", nil, want[2], "active")
	paths, err := f.Storage.ListAllMediaAssetRelPaths(ctx)
	if err != nil {
		t.Fatalf("ListAllMediaAssetRelPaths(): %v", err)
	}
	got := map[string]bool{}
	for _, p := range paths {
		got[p] = true
	}
	for _, w := range want {
		if !got[w] {
			t.Errorf("ListAllMediaAssetRelPaths() = %q, want it to include %q", paths, w)
		}
	}
}

// 経過時間は DB の時計で比べる。ただし、ホストと DB が同じ時計を指す 1 台の環境では、ホストの時計で比べる実装を見分けられない。
// その取り違えは mysqlstore の TestMediaAgeingUsesDatabaseClock が DB の時計を固定して検出する。
func runMediaOrphanAgeing(t *testing.T, newFixture NewMediaFixture) {
	f := newFixture(t)
	ctx := context.Background()
	const old, fresh = "sites/home/old.tmp", "sites/home/fresh.tmp"
	for _, p := range []string{old, fresh} {
		if err := f.Storage.UpsertOrphanFile(ctx, p); err != nil {
			t.Fatalf("UpsertOrphanFile(%q): %v", p, err)
		}
	}
	f.SetOrphanFirstSeenAgo(t, old, 2*time.Hour)
	got, err := f.Storage.ListAgedOrphanFiles(ctx, time.Hour)
	if err != nil {
		t.Fatalf("ListAgedOrphanFiles(1h): %v", err)
	}
	if len(got) != 1 || got[0] != old {
		t.Fatalf("ListAgedOrphanFiles(1h) = %q, want only %q", got, old)
	}
	got, err = f.Storage.ListAgedOrphanFiles(ctx, 3*time.Hour)
	if err != nil {
		t.Fatalf("ListAgedOrphanFiles(3h): %v", err)
	}
	if len(got) != 0 {
		t.Fatalf("ListAgedOrphanFiles(3h) = %q, want none", got)
	}
}

// 経過時間は DB の時計で比べる。ただし、ホストと DB が同じ時計を指す 1 台の環境では、ホストの時計で比べる実装を見分けられない。
// その取り違えは mysqlstore の TestMediaAgeingUsesDatabaseClock が DB の時計を固定して検出する。
func runMediaMissingAgeing(t *testing.T, newFixture NewMediaFixture) {
	f := newFixture(t)
	ctx := context.Background()
	id := f.NewRecording(t)
	assetID := f.NewAsset(t, id, "original", nil, fmt.Sprintf("sites/home/%d/original.m2ts", id), "active")
	copyID := f.CopyID(t, assetID)
	if err := f.Storage.UpsertMissingMediaAsset(ctx, copyID); err != nil {
		t.Fatalf("UpsertMissingMediaAsset(copy %d): %v", copyID, err)
	}
	f.SetMissingFirstSeenAgo(t, copyID, 2*time.Hour)
	got, err := f.Storage.ListAgedMissingMediaAssets(ctx, time.Hour)
	if err != nil {
		t.Fatalf("ListAgedMissingMediaAssets(1h): %v", err)
	}
	if len(got) != 1 || got[0].ID != copyID || got[0].MediaAssetID != assetID || got[0].RecordingID != id || got[0].Kind != "original" {
		t.Fatalf("ListAgedMissingMediaAssets(1h) = %+v, want copy %d of asset %d", got, copyID, assetID)
	}
	if got, err := f.Storage.ListAgedMissingMediaAssets(ctx, 3*time.Hour); err != nil || len(got) != 0 {
		t.Fatalf("ListAgedMissingMediaAssets(3h) = (%+v, %v), want none", got, err)
	}
	f.SetAssetState(t, assetID, "deleting")
	if got, err := f.Storage.ListAgedMissingMediaAssets(ctx, time.Hour); err != nil || len(got) != 0 {
		t.Fatalf("ListAgedMissingMediaAssets(1h) after the asset left active = (%+v, %v), want none", got, err)
	}
}

func runMediaEncodePlanningContract(t *testing.T, f MediaFixture) {
	t.Helper()
	ctx := context.Background()
	id := f.NewRecording(t)
	profile := "cut"
	f.SetEncodeProfiles(t, id, []string{profile})
	assetID := f.NewAsset(t, id, "encoded", &profile, fmt.Sprintf("sites/home/%d/cut.mp4", id), "deleted")
	asset, err := f.Reconcile.GetEncodedPublishState(ctx, id, profile, true, false)
	if err != nil {
		t.Fatalf("GetEncodedPublishState(%d, %q): %v", id, profile, err)
	}
	if asset.EncodedAsset == nil || asset.EncodedAsset.ID != assetID || asset.EncodedAsset.Active || asset.EncodedAsset.DerivedGeneration != 0 {
		t.Fatalf("encoded asset observation = %+v, want id %d, inactive, generation 0", asset, assetID)
	}
	if len(asset.EncodedAsset.KeepRanges) != 0 {
		t.Fatalf("keep ranges before freezing = %v, want none", asset.EncodedAsset.KeepRanges)
	}
	if missing, err := f.Reconcile.GetEncodedPublishState(ctx, id, "missing-profile", false, false); err != nil || missing.EncodedAsset != nil {
		t.Fatalf("GetEncodedPublishState(unknown profile) = %+v, %v; want no asset", missing, err)
	}

	f.SetAssetState(t, assetID, "active")
	keep := []chapters.Range{{StartMs: 0, EndMs: 1000}, {StartMs: 2000, EndMs: 3000}}
	f.SetMediaAssetKeepRanges(t, assetID, keep)
	frozen, err := f.Reconcile.GetEncodedPublishState(ctx, id, profile, true, false)
	if err != nil {
		t.Fatalf("GetEncodedPublishState(%d, %q) after freezing: %v", id, profile, err)
	}
	if frozen.EncodedAsset == nil || !frozen.EncodedAsset.Active || !chapters.SameRanges(frozen.EncodedAsset.KeepRanges, keep) {
		t.Fatalf("observation after freezing = %+v, want active with keep ranges %v in the same read", frozen, keep)
	}

	withoutRequest, err := f.Reconcile.GetEncodedPublishState(ctx, id, profile, true, false)
	if err != nil {
		t.Fatalf("GetEncodedPublishState without a request: %v", err)
	}
	if !withoutRequest.Desired || withoutRequest.HasRebuildRequest || withoutRequest.EncodedAsset == nil ||
		withoutRequest.EncodedAsset.ID != assetID || !chapters.SameRanges(withoutRequest.EncodedAsset.KeepRanges, keep) {
		t.Fatalf("GetEncodedPublishState before request = %+v, want desired cut asset without request", withoutRequest)
	}
	f.SetEncodedAssetRebuildRequest(t, id, profile, keep)
	withRequest, err := f.Reconcile.GetEncodedPublishState(ctx, id, profile, true, false)
	if err != nil {
		t.Fatalf("GetEncodedPublishState with a request: %v", err)
	}
	if !withRequest.Desired || !withRequest.HasRebuildRequest || !chapters.SameRanges(withRequest.RebuildRequestKeep, keep) ||
		withRequest.EncodedAsset == nil || withRequest.EncodedAsset.ID != assetID {
		t.Fatalf("rebuild request observation = %+v, want desired request keep %v and encoded asset %d", withRequest, keep, assetID)
	}
}

func runMediaThumbnailCandidates(t *testing.T, newFixture NewMediaFixture) {
	f := newFixture(t)
	ctx := context.Background()
	id := f.NewRecording(t)
	originalPath := fmt.Sprintf("sites/home/%d/original.m2ts", id)
	originalID := f.NewAsset(t, id, "original", nil, originalPath, "active")
	f.NewAsset(t, id, "thumbnail", nil, fmt.Sprintf("thumbnails/%d.jpg", id), "active")
	cutProfile, plainProfile := "cut", "h264"
	cutPath := fmt.Sprintf("sites/home/%d/cut.mp4", id)
	plainPath := fmt.Sprintf("sites/home/%d/h264.mp4", id)
	cutID := f.NewAsset(t, id, "encoded", &cutProfile, cutPath, "active")
	plainID := f.NewAsset(t, id, "encoded", &plainProfile, plainPath, "active")
	frozen := []chapters.Range{{StartMs: 0, EndMs: 1000}, {StartMs: 2000, EndMs: 3000}}
	f.SetMediaAssetKeepRanges(t, cutID, frozen)
	cm := []chapters.Range{{StartMs: 1000, EndMs: 2000}, {StartMs: 4000, EndMs: 5000}}
	f.SetCMRanges(t, id, cm)
	spans := []chapters.Span{{StartMs: 0, EndMs: 1500, Label: "main", Cut: false}, {StartMs: 1500, EndMs: 2500, Label: "CM", Cut: true}}
	f.SetChapterSpans(t, id, spans)

	rows, err := f.Reconcile.ListThumbnailReselectCandidates(ctx, store.MediaReconcilePage{AfterRecordingID: id - 1, RowLimit: 1})
	if err != nil {
		t.Fatalf("ListThumbnailReselectCandidates: %v", err)
	}
	if len(rows) != 1 || rows[0].RecordingID != id {
		t.Fatalf("candidates = %+v, want only recording %d", rows, id)
	}
	row := rows[0]
	if !row.Owned || row.OriginalMediaAssetID != originalID || row.OriginalRelPath != originalPath {
		t.Fatalf("candidate = %+v, want owned with original %d at %q", row, originalID, originalPath)
	}
	if !chapters.SameRanges(row.CMRanges, cm) {
		t.Fatalf("CMRanges = %v, want %v", row.CMRanges, cm)
	}
	if len(row.UserSpans) != len(spans) {
		t.Fatalf("UserSpans = %+v, want %+v", row.UserSpans, spans)
	}
	for i := range spans {
		if row.UserSpans[i] != spans[i] {
			t.Fatalf("UserSpans[%d] = %+v, want %+v", i, row.UserSpans[i], spans[i])
		}
	}
	if len(row.EncodedAssets) != 2 {
		t.Fatalf("EncodedAssets = %+v, want cut and h264 ordered by profile", row.EncodedAssets)
	}
	gotCut, gotPlain := row.EncodedAssets[0], row.EncodedAssets[1]
	if gotCut.MediaAssetID != cutID || gotCut.Profile != cutProfile || gotCut.RelPath != cutPath || !gotCut.Cut || !chapters.SameRanges(gotCut.KeepRanges, frozen) {
		t.Fatalf("cut input = %+v, want asset %d %q at %q with frozen %v", gotCut, cutID, cutProfile, cutPath, frozen)
	}
	if gotPlain.MediaAssetID != plainID || gotPlain.Profile != plainProfile || gotPlain.RelPath != plainPath || gotPlain.Cut || len(gotPlain.KeepRanges) != 0 {
		t.Fatalf("uncut input = %+v, want asset %d %q at %q without keep ranges", gotPlain, plainID, plainProfile, plainPath)
	}

	// チャプターを所有せず CM 検出も無い録画は、サムネイルがあっても再選択の候補に入らない。
	unowned := f.NewRecording(t)
	f.NewAsset(t, unowned, "original", nil, fmt.Sprintf("sites/home/%d/unowned.m2ts", unowned), "active")
	f.NewAsset(t, unowned, "thumbnail", nil, fmt.Sprintf("thumbnails/%d.jpg", unowned), "active")
	rows, err = f.Reconcile.ListThumbnailReselectCandidates(ctx, store.MediaReconcilePage{AfterRecordingID: id - 1, RowLimit: 10})
	if err != nil || len(rows) != 1 || rows[0].RecordingID != id {
		t.Fatalf("candidates with an unowned recording = %+v, %v; want only recording %d", rows, err, id)
	}

	// 取得候補の録画は残し、実体無しの原本・encoded だけを入力から外す。
	observeMissingContractCopy(t, f, originalID)
	observeMissingContractCopy(t, f, cutID)
	observeMissingContractCopy(t, f, plainID)
	rows, err = f.Reconcile.ListThumbnailReselectCandidates(ctx, store.MediaReconcilePage{AfterRecordingID: id - 1, RowLimit: 1})
	if err != nil || len(rows) != 1 || rows[0].RecordingID != id {
		t.Fatalf("candidates with missing inputs = %+v, %v; want recording %d", rows, err, id)
	}
	if row := rows[0]; row.OriginalMediaAssetID != 0 || row.OriginalRelPath != "" || len(row.EncodedAssets) != 0 {
		t.Errorf("candidate with missing inputs = %+v, want no usable inputs", row)
	}
}

func mediaEncodePolicy(t *testing.T, f MediaFixture, recordingID int64) (store.EncodePolicySnapshot, bool) {
	t.Helper()
	document, err := f.Catalog.Export(context.Background())
	if err != nil {
		t.Fatalf("Catalog.Export for recording %d encode policy: %v", recordingID, err)
	}
	for _, policy := range document.RecordingEncodePolicies {
		if policy.RecordingID == recordingID {
			return store.EncodePolicySnapshot{
				KeepOriginal:   policy.KeepOriginal,
				EncodeProfiles: append([]string(nil), policy.EncodeProfiles...),
				CMDetect:       policy.CMDetect,
			}, true
		}
	}
	return store.EncodePolicySnapshot{}, false
}

func mediaIngestProgress(t *testing.T, f MediaFixture, recordingID int64) (*int64, *int64) {
	t.Helper()
	row, err := f.Query.Get(context.Background(), recordingID, store.RecordingGroupIngest)
	if err != nil {
		t.Fatalf("RecordingQuery.Get(%d).IngestWrittenBytes/IngestExpectedBytes: %v", recordingID, err)
	}
	return row.IngestWrittenBytes, row.IngestExpectedBytes
}
