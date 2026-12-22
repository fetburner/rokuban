package pgstore

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/fetburner/rokuban/internal/chapters"
	"github.com/fetburner/rokuban/internal/db/sqlcgen"
	"github.com/fetburner/rokuban/internal/serverevent"
	"github.com/fetburner/rokuban/internal/store"
)

var (
	_ store.MediaPublish           = (*Media)(nil)
	_ store.EncodeProgressReporter = (*Media)(nil)
)

// CommitOriginal は原本・進捗の削除・凍結方針を一つの tx で確定する。
// 同じ rel_path の原本が既にあれば ErrConflict を返し、publish は呼ばない。
// 衝突は行の挿入時の一意違反で判定するので、並行する別の ingest とも直列化される。
func (s *Media) CommitOriginal(
	ctx context.Context,
	in store.CommitOriginalInput,
	resolvePolicy store.ResolveEncodePolicy,
	publish func() error,
) error {
	if resolvePolicy == nil {
		return errors.New("resolving encode policy: resolver is nil")
	}
	if publish == nil {
		return errors.New("publishing original: publisher is nil")
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return fmt.Errorf("beginning original media commit: %w", err)
	}
	defer rollback(tx)
	q := sqlcgen.New(tx)
	if in.WriterGeneration > 0 {
		if in.WriterOwner == ([16]byte{}) {
			return store.ErrIngestCheckpointLeaseLost
		}
		if _, err := q.LockLeasedRecordingIngestCheckpoint(ctx, sqlcgen.LockLeasedRecordingIngestCheckpointParams{
			RecordingID: in.RecordingID, Owner: pgtype.UUID{Bytes: in.WriterOwner, Valid: true}, WriterGeneration: in.WriterGeneration,
		}); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return store.ErrIngestCheckpointLeaseLost
			}
			return fmt.Errorf("locking ingest writer lease for recording %d: %w", in.RecordingID, mapDatabaseError(err))
		}
	}

	assetID, err := q.CreateOriginalMediaAsset(ctx, sqlcgen.CreateOriginalMediaAssetParams{
		RecordingID: in.RecordingID,
		SizeBytes:   in.SizeBytes,
		Sha256:      in.SHA256,
	})
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return fmt.Errorf("inserting original media asset: no ingest progress row for recording %d (the original copies its generation from it): %w", in.RecordingID, err)
		}
		return fmt.Errorf("inserting original media asset: %w", mapDatabaseError(err))
	}
	if err := upsertMediaAssetCopy(ctx, q, assetID, s.storeName, in.RelPath, 0); err != nil {
		return fmt.Errorf("recording original media asset copy: %w", err)
	}
	if err := q.DeleteRecordingIngestProgress(ctx, in.RecordingID); err != nil {
		return fmt.Errorf("clearing ingest progress for recording %d: %w", in.RecordingID, err)
	}
	if in.WriterGeneration > 0 {
		if err := q.DeleteRecordingIngestCheckpoint(ctx, in.RecordingID); err != nil {
			return fmt.Errorf("clearing ingest checkpoint for recording %d: %w", in.RecordingID, err)
		}
	}

	recording, err := q.GetRecordingByID(ctx, in.RecordingID)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			err = fmt.Errorf("recording %d: %w", in.RecordingID, store.ErrNotFound)
		}
		return fmt.Errorf("loading recording for encode policy snapshot: %w", err)
	}
	policyInputs := store.EncodePolicyInputs{
		RecordingID: in.RecordingID,
		Source:      recording.Source, Site: recording.Site,
		NetworkID: recording.NetworkID, ServiceID: recording.ServiceID, EventID: recording.EventID,
	}
	reservationRow, err := q.GetReservationEncodePolicyByEvent(ctx, sqlcgen.GetReservationEncodePolicyByEventParams{
		Site: recording.Site, NetworkID: recording.NetworkID,
		ServiceID: recording.ServiceID, EventID: recording.EventID,
	})
	if err == nil {
		policyInputs.Reservation = &store.ReservationPolicyInputs{
			ProgramID:    reservationRow.Reservation.ProgramID,
			Base:         reservationRow.Reservation.Base,
			Overrides:    reservationRow.Overrides,
			IntentAction: reservationRow.IntentAction,
		}
	} else if !errors.Is(err, pgx.ErrNoRows) {
		return fmt.Errorf("loading reservation encode policy for recording %d: %w", in.RecordingID, err)
	}

	policy, err := resolvePolicy(policyInputs)
	if err != nil {
		return fmt.Errorf("resolving encode policy for recording %d: %w", in.RecordingID, err)
	}
	if err := q.FreezeRecordingEncodePolicy(ctx, sqlcgen.FreezeRecordingEncodePolicyParams{
		RecordingID:    in.RecordingID,
		KeepOriginal:   policy.KeepOriginal,
		EncodeProfiles: policy.EncodeProfiles,
		CmDetect:       policy.CMDetect,
	}); err != nil {
		return fmt.Errorf("freezing encode policy for recording %d: %w", in.RecordingID, mapDatabaseError(err))
	}

	if err := publish(); err != nil {
		return fmt.Errorf("publishing original file for recording %d: %w", in.RecordingID, err)
	}
	if err := tx.Commit(ctx); err != nil {
		return fmt.Errorf("committing original media for recording %d: %w", in.RecordingID, mapDatabaseError(err))
	}
	return nil
}

// ClearIngestProgress は録画の ingest 進捗行を削除する。行が無くても成功する。
func (s *Media) ClearIngestProgress(ctx context.Context, recordingID int64) error {
	if err := sqlcgen.New(s.pool).DeleteRecordingIngestProgress(ctx, recordingID); err != nil {
		return fmt.Errorf("clearing ingest progress for recording %d: %w", recordingID, err)
	}
	return nil
}

// GetIngestTempState は進捗行の temp パスと世代を返す。行が無ければ nil, nil を返す。
func (s *Media) GetIngestTempState(ctx context.Context, recordingID int64) (*store.IngestTempState, error) {
	row, err := sqlcgen.New(s.pool).GetRecordingIngestTempState(ctx, sqlcgen.GetRecordingIngestTempStateParams{
		RecordingID: recordingID, TempStore: s.storeName,
	})
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, nil
		}
		return nil, fmt.Errorf("getting ingest temp state for recording %d: %w", recordingID, err)
	}
	return &store.IngestTempState{TempRelPath: row.TempRelPath, TempGeneration: row.TempGeneration}, nil
}

// NextIngestTempGeneration は新しい temp ファイルに割り当てる世代を採番する。
func (s *Media) NextIngestTempGeneration(ctx context.Context) (int64, error) {
	generation, err := sqlcgen.New(s.pool).NextIngestTempGeneration(ctx)
	if err != nil {
		return 0, fmt.Errorf("allocating ingest temp generation: %w", err)
	}
	return generation, nil
}

// PublishEncoded は試行・desired・作り直し要求・cut 区間を再確認して encoded を公開する。
// 版の削除・事後追加と直列化する（cut でない版も）。cut はさらにチャプター編集・作り直し要求とも直列化する。
// cut は録画を先にロックし、試行・desired・要求の順に読む。
// 古い計画なら ErrStalePublishPlan を返す。
//
// 再確認の判定は次のとおりである。
//   - desired に無い profile は公開しない。版を外す tx と直列化して読む。
//   - 作り直し要求に由来するジョブは、押した時点の keep が利用者の確認なので、
//     要求行の keep と一致する限り公開する。チャプターの現在値とは照合しない。
//     押し直しで要求が上書きされていれば公開しない。
//   - 要求に由来しない初回の cut は、エンコード中にチャプターが編集されたら公開しない。
//     編集前の区間で desired を満たすと until_encoded の原本が消え、編集した内容を描けなくなる。
//   - 要求に由来しないジョブは active な cut 版を置き換えない。
func (s *Media) PublishEncoded(ctx context.Context, in store.EncodedPublishInput, publish func() error) (bool, error) {
	if publish == nil {
		return false, errors.New("publishing encoded media: publisher is nil")
	}
	if err := in.Object.Validate(); err != nil {
		return false, fmt.Errorf("publishing encoded media: %w", err)
	}
	if err := in.ValidateSubtitle(); err != nil {
		return false, fmt.Errorf("publishing encoded media: %w", err)
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return false, fmt.Errorf("beginning encoded asset commit: %w", err)
	}
	defer rollback(tx)
	q := sqlcgen.New(tx)

	if in.Cut {
		// cut の公開はごみ箱の録画にも許す。消去済みと行なしだけ公開しない。
		locked, err := lockRecordingState(ctx, q, in.RecordingID)
		if errors.Is(err, store.ErrNotFound) || (err == nil && locked.IsPurged) {
			return false, pendingMediaAssetCopyMissingIfAbsent(ctx, q, s.storeName, in.Object.RelPath())
		}
		if err != nil {
			return false, fmt.Errorf("locking recording %d before encoded publish: %w", in.RecordingID, err)
		}
	}

	attempt, err := q.GetRecordingEncodeAttemptForUpdate(ctx, sqlcgen.GetRecordingEncodeAttemptForUpdateParams{
		RecordingID: in.RecordingID,
		Profile:     in.Profile,
	})
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && (attempt.State != "running" || attempt.AttemptCount != in.Attempt)) {
		return false, pendingMediaAssetCopyMissingIfAbsent(ctx, q, s.storeName, in.Object.RelPath())
	}
	if err != nil {
		return false, fmt.Errorf("loading current encode attempt: %w", err)
	}

	// 判定に要る状態を、上のロック順のまま全部読んでから PlanEncodedPublish を 1 回だけ呼ぶ。
	// 途中で一部の状態だけで判定すると、純関数の分岐順とこの読み順が偶然一致していることに依存する。
	var state store.EncodedPublishState
	desired, err := q.GetRecordingEncodeProfilesForShare(ctx, in.RecordingID)
	if err == nil {
		state.Desired = slices.Contains(desired, in.Profile)
	} else if !errors.Is(err, pgx.ErrNoRows) {
		return false, fmt.Errorf("loading desired encode profiles: %w", err)
	}

	if in.HasRebuildRequest {
		requested, err := q.GetEncodedAssetRebuildRequestForShare(ctx, sqlcgen.GetEncodedAssetRebuildRequestForShareParams{
			RecordingID: in.RecordingID,
			Profile:     in.Profile,
		})
		if err == nil {
			state.HasRebuildRequest = true
			state.RebuildRequestKeep, err = KeepRangesFromMultirange(requested)
			if err != nil {
				return false, fmt.Errorf("decoding rebuild request for recording %d profile %q: %w", in.RecordingID, in.Profile, err)
			}
		} else if !errors.Is(err, pgx.ErrNoRows) {
			return false, fmt.Errorf("loading rebuild request for recording %d profile %q: %w", in.RecordingID, in.Profile, err)
		}
	} else if in.Cut {
		state.CurrentCutKeep, state.ChapterOwned, err = currentCutKeep(ctx, q, in.RecordingID)
		if err != nil {
			return false, fmt.Errorf("rechecking chapter keep before publish for recording %d: %w", in.RecordingID, err)
		}
	}

	row, err := q.GetEncodedMediaAssetForProfile(ctx, sqlcgen.GetEncodedMediaAssetForProfileParams{
		RecordingID: in.RecordingID,
		Profile:     &in.Profile,
	})
	if err == nil {
		observation := store.EncodedAssetObservation{
			ID: row.ID, Active: row.Active, DerivedGeneration: row.DerivedGeneration,
		}
		if in.Cut {
			keep, err := assetKeepRanges(ctx, q, row.ID)
			if err != nil {
				return false, err
			}
			observation.KeepRanges = keep
		}
		state.EncodedAsset = &observation
	} else if !errors.Is(err, pgx.ErrNoRows) {
		return false, fmt.Errorf("loading existing encoded asset: %w", err)
	}

	plan := store.PlanEncodedPublish(in, state, true)
	if plan.Stale {
		return false, stalePublishPlanAfterPendingCopyCheck(ctx, q, s.storeName, in.Object.RelPath())
	}
	if plan.Skip {
		return false, pendingMediaAssetCopyMissingIfAbsent(ctx, q, s.storeName, in.Object.RelPath())
	}

	derivedGeneration := in.Object.DerivedGeneration()
	assetID, err := q.UpsertDerivedMediaAsset(ctx, sqlcgen.UpsertDerivedMediaAssetParams{
		RecordingID:       in.RecordingID,
		Kind:              "encoded",
		Profile:           &in.Profile,
		SizeBytes:         in.Object.SizeBytes(),
		DerivedGeneration: derivedGeneration,
		Sha256:            in.Object.SHA256(),
	})
	if errors.Is(err, pgx.ErrNoRows) {
		// 論理行の世代がこの公開より新しい。計画を立て直す。
		return false, stalePublishPlanAfterPendingCopyCheck(ctx, q, s.storeName, in.Object.RelPath())
	}
	if err != nil {
		return false, fmt.Errorf("upserting encoded media asset: %w", mapDatabaseError(err))
	}
	if err := activatePendingCopy(ctx, q, assetID, s.storeName, in.Object.RelPath(), in.Object.DerivedGeneration()); err != nil {
		if errors.Is(err, store.ErrStalePublishPlan) {
			return false, err
		}
		return false, fmt.Errorf("recording encoded media asset copy: %w", err)
	}
	if in.Subtitle != nil {
		if err := publishSubtitle(ctx, q, s.storeName, in); err != nil {
			return false, err
		}
	}
	if in.Cut {
		ranges, err := KeepRangesParam(in.KeepRanges)
		if err != nil {
			return false, fmt.Errorf("encoding frozen keep ranges: %w", err)
		}
		if err := replaceMediaAssetCuts(ctx, q, assetID, ranges); err != nil {
			return false, err
		}
	}
	if err := publish(); err != nil {
		return false, fmt.Errorf("publishing encoded file for recording %d profile %q: %w", in.RecordingID, in.Profile, err)
	}
	if err := tx.Commit(ctx); err != nil {
		return false, fmt.Errorf("committing encoded asset for recording %d profile %q: %w", in.RecordingID, in.Profile, mapDatabaseError(err))
	}
	return true, nil
}

// publishSubtitle は encoded の公開と同じ tx で、予約した字幕の pending を active にする。
func publishSubtitle(ctx context.Context, q *sqlcgen.Queries, storeName string, in store.EncodedPublishInput) error {
	object := *in.Subtitle
	assetID, err := q.UpsertDerivedMediaAsset(ctx, sqlcgen.UpsertDerivedMediaAssetParams{
		RecordingID: in.RecordingID, Kind: store.AssetKindSubtitle, Profile: &in.Profile,
		SizeBytes: object.SizeBytes(), DerivedGeneration: object.DerivedGeneration(), Sha256: object.SHA256(),
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return stalePublishPlanAfterPendingCopyCheck(ctx, q, storeName, object.RelPath())
	}
	if err != nil {
		return fmt.Errorf("upserting subtitle media asset: %w", mapDatabaseError(err))
	}
	if err := activatePendingCopy(ctx, q, assetID, storeName, object.RelPath(), object.DerivedGeneration()); err != nil {
		if errors.Is(err, store.ErrStalePublishPlan) {
			return err
		}
		return fmt.Errorf("recording subtitle media asset copy: %w", err)
	}
	return nil
}

func currentCutKeep(ctx context.Context, q *sqlcgen.Queries, recordingID int64) ([]chapters.Range, bool, error) {
	state, err := q.GetRecordingChapterState(ctx, recordingID)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, false, fmt.Errorf("recording %d: %w", recordingID, store.ErrNotFound)
		}
		return nil, false, fmt.Errorf("loading chapter state: %w", err)
	}
	if !state.Owned {
		return nil, false, nil
	}
	raw, err := q.GetRecordingChapterSpansJSON(ctx, recordingID)
	if err != nil {
		return nil, false, fmt.Errorf("loading chapter spans: %w", err)
	}
	var spans []chapters.Span
	if err := json.Unmarshal(raw, &spans); err != nil {
		return nil, false, fmt.Errorf("decoding chapter spans: %w", err)
	}
	return chapters.KeepRanges(chapters.Derive(true, spans, nil, state.ProgramDurationMs)), true, nil
}

// GetCurrentCutKeep は確認済みチャプターから現在の keep 区間を導出する。
func (s *Media) GetCurrentCutKeep(ctx context.Context, recordingID int64) ([]chapters.Range, bool, error) {
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return nil, false, fmt.Errorf("beginning current cut keep read for recording %d: %w", recordingID, err)
	}
	defer rollback(tx)

	keep, owned, err := currentCutKeep(ctx, sqlcgen.New(tx), recordingID)
	if err != nil {
		return nil, false, err
	}
	if err := tx.Commit(ctx); err != nil {
		return nil, false, fmt.Errorf("committing current cut keep read for recording %d: %w", recordingID, err)
	}
	return keep, owned, nil
}

func assetKeepRanges(ctx context.Context, q *sqlcgen.Queries, assetID int64) ([]chapters.Range, error) {
	raw, err := q.GetMediaAssetKeepRangesJSON(ctx, assetID)
	if err != nil {
		return nil, fmt.Errorf("loading frozen cut ranges for media asset %d: %w", assetID, err)
	}
	var ranges []chapters.Range
	if err := json.Unmarshal(raw, &ranges); err != nil {
		return nil, fmt.Errorf("decoding frozen cut ranges for media asset %d: %w", assetID, err)
	}
	return ranges, nil
}

func replaceMediaAssetCuts(ctx context.Context, q *sqlcgen.Queries, assetID int64, ranges KeepRanges) error {
	if err := q.DeleteMediaAssetCuts(ctx, assetID); err != nil {
		return fmt.Errorf("clearing media_asset_cuts: %w", err)
	}
	if err := q.InsertMediaAssetCuts(ctx, sqlcgen.InsertMediaAssetCutsParams{
		MediaAssetID: assetID,
		KeepRanges:   ranges,
	}); err != nil {
		return fmt.Errorf("writing media_asset_cuts: %w", mapDatabaseError(err))
	}
	return nil
}

// PublishThumbnail は録画とサムネイルの状態を再確認して公開する。
// 同じ録画のごみ箱移動・完全削除と直列化し、ごみ箱か削除済みの録画は公開しない。
// 置き換えは、同じ録画への別のサムネイル公開とも直列化する。
func (s *Media) PublishThumbnail(ctx context.Context, in store.ThumbnailPublishInput, publish func() error) (bool, error) {
	if publish == nil {
		return false, errors.New("publishing thumbnail: publisher is nil")
	}
	if err := in.Object.Validate(); err != nil {
		return false, fmt.Errorf("publishing thumbnail: %w", err)
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return false, fmt.Errorf("beginning thumbnail commit: %w", err)
	}
	defer rollback(tx)
	q := sqlcgen.New(tx)
	locked, err := lockRecordingState(ctx, q, in.RecordingID)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			return false, pendingMediaAssetCopyMissingIfAbsent(ctx, q, s.storeName, in.Object.RelPath())
		}
		return false, err
	}
	if locked.IsTrashed || locked.IsPurged {
		return false, pendingMediaAssetCopyMissingIfAbsent(ctx, q, s.storeName, in.Object.RelPath())
	}

	var assetID int64
	if in.Expected == nil {
		if _, err := q.GetActiveThumbnailMediaAssetID(ctx, sqlcgen.GetActiveThumbnailMediaAssetIDParams{
			RecordingID: in.RecordingID, StoreName: mediaStoreNameArg(s.derivedStoreName()), StagingStores: s.derivedStagingStores(),
		}); err == nil {
			return false, pendingMediaAssetCopyMissingIfAbsent(ctx, q, s.storeName, in.Object.RelPath())
		} else if !errors.Is(err, pgx.ErrNoRows) {
			return false, fmt.Errorf("checking active thumbnail: %w", err)
		}
		original, err := q.GetActiveOriginalMediaAsset(ctx, sqlcgen.GetActiveOriginalMediaAssetParams{
			RecordingID: in.RecordingID, StoreName: mediaStoreNameArg(s.originalStore),
		})
		if errors.Is(err, pgx.ErrNoRows) {
			return false, pendingMediaAssetCopyMissingIfAbsent(ctx, q, s.storeName, in.Object.RelPath())
		}
		if err != nil {
			return false, fmt.Errorf("loading active original: %w", err)
		}
		if original.ID != in.InputAssetID {
			return false, pendingMediaAssetCopyMissingIfAbsent(ctx, q, s.storeName, in.Object.RelPath())
		}
		derivedGeneration := in.Object.DerivedGeneration()
		assetID, err = q.UpsertDerivedMediaAsset(ctx, sqlcgen.UpsertDerivedMediaAssetParams{
			RecordingID: in.RecordingID, Kind: "thumbnail", SizeBytes: in.Object.SizeBytes(),
			DerivedGeneration: derivedGeneration, Sha256: in.Object.SHA256(),
		})
		if err != nil {
			return false, fmt.Errorf("upserting thumbnail media asset: %w", mapStaleDerivedGeneration(err))
		}
	} else {
		observedStore := in.Expected.Store
		if observedStore == "" {
			observedStore = s.storeName
		}
		current, err := q.LockActiveThumbnailMediaAsset(ctx, sqlcgen.LockActiveThumbnailMediaAssetParams{
			RecordingID: in.RecordingID, StoreName: observedStore,
		})
		if errors.Is(err, pgx.ErrNoRows) {
			return false, pendingMediaAssetCopyMissingIfAbsent(ctx, q, s.storeName, in.Object.RelPath())
		}
		if err != nil {
			return false, fmt.Errorf("locking active thumbnail: %w", err)
		}
		if current.ID != in.Expected.ID || current.RelPath != in.Expected.RelPath ||
			current.DerivedGeneration != in.Expected.DerivedGeneration || !sameOptionalInt64(current.SeekMs, in.Expected.SeekMs) {
			return false, pendingMediaAssetCopyMissingIfAbsent(ctx, q, s.storeName, in.Object.RelPath())
		}
		inputStore := in.InputStore
		if inputStore == "" {
			inputStore = s.originalStore
		}
		if inputStore != s.originalStore && inputStore != s.storeName && inputStore != s.derivedStoreName() {
			return false, fmt.Errorf("thumbnail input store %q is outside the original, publishing and desired stores", inputStore)
		}
		active, err := q.IsActiveThumbnailInput(ctx, sqlcgen.IsActiveThumbnailInputParams{
			MediaAssetID: in.InputAssetID, StoreName: inputStore,
		})
		if err != nil {
			return false, fmt.Errorf("checking thumbnail input asset: %w", err)
		}
		if !active {
			return false, pendingMediaAssetCopyMissingIfAbsent(ctx, q, s.storeName, in.Object.RelPath())
		}
		assetID = current.ID
		derivedGeneration := in.Object.DerivedGeneration()
		if _, err := q.UpsertDerivedMediaAsset(ctx, sqlcgen.UpsertDerivedMediaAssetParams{
			RecordingID: in.RecordingID, Kind: "thumbnail", SizeBytes: in.Object.SizeBytes(),
			DerivedGeneration: derivedGeneration, Sha256: in.Object.SHA256(),
		}); err != nil {
			return false, fmt.Errorf("updating thumbnail media asset: %w", mapStaleDerivedGeneration(err))
		}
	}
	if err := activatePendingCopy(ctx, q, assetID, s.storeName, in.Object.RelPath(), in.Object.DerivedGeneration()); err != nil {
		return false, fmt.Errorf("recording thumbnail media asset copy: %w", err)
	}
	if err := q.UpsertMediaAssetThumbnailSeek(ctx, sqlcgen.UpsertMediaAssetThumbnailSeekParams{
		MediaAssetID: assetID, SeekMs: in.SeekMs,
	}); err != nil {
		return false, fmt.Errorf("upserting thumbnail seek position: %w", err)
	}
	if err := publish(); err != nil {
		return false, fmt.Errorf("publishing thumbnail file: %w", err)
	}
	if err := tx.Commit(ctx); err != nil {
		return false, fmt.Errorf("committing thumbnail media asset: %w", mapDatabaseError(err))
	}
	return true, nil
}

func sameOptionalInt64(a, b *int64) bool {
	if a == nil || b == nil {
		return a == nil && b == nil
	}
	return *a == *b
}

// PublishSeekTiles は録画とシークタイルの状態を再確認して公開する。
// 同じ録画のごみ箱移動・完全削除と直列化し、ごみ箱か削除済みの録画は公開しない。
func (s *Media) PublishSeekTiles(ctx context.Context, in store.SeekTilesPublishInput, publish func() error) (bool, error) {
	if publish == nil {
		return false, errors.New("publishing seek tiles: publisher is nil")
	}
	if err := in.Object.Validate(); err != nil {
		return false, fmt.Errorf("publishing seek tiles: %w", err)
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return false, fmt.Errorf("beginning seek tiles commit: %w", err)
	}
	defer rollback(tx)
	q := sqlcgen.New(tx)
	locked, err := lockRecordingState(ctx, q, in.RecordingID)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			return false, pendingMediaAssetCopyMissingIfAbsent(ctx, q, s.storeName, in.Object.RelPath())
		}
		return false, err
	}
	if locked.IsTrashed || locked.IsPurged {
		return false, pendingMediaAssetCopyMissingIfAbsent(ctx, q, s.storeName, in.Object.RelPath())
	}
	if _, err := q.GetActiveSeekTilesMediaAssetID(ctx, sqlcgen.GetActiveSeekTilesMediaAssetIDParams{
		RecordingID: in.RecordingID, StoreName: mediaStoreNameArg(s.derivedStoreName()), StagingStores: s.derivedStagingStores(),
	}); err == nil {
		return false, pendingMediaAssetCopyMissingIfAbsent(ctx, q, s.storeName, in.Object.RelPath())
	} else if !errors.Is(err, pgx.ErrNoRows) {
		return false, fmt.Errorf("checking active seek tiles: %w", err)
	}
	if _, err := q.GetActiveOriginalMediaAsset(ctx, sqlcgen.GetActiveOriginalMediaAssetParams{
		RecordingID: in.RecordingID, StoreName: mediaStoreNameArg(s.originalStore),
	}); errors.Is(err, pgx.ErrNoRows) {
		return false, pendingMediaAssetCopyMissingIfAbsent(ctx, q, s.storeName, in.Object.RelPath())
	} else if err != nil {
		return false, fmt.Errorf("loading active original for seek tiles: %w", err)
	}
	derivedGeneration := in.Object.DerivedGeneration()
	assetID, err := q.UpsertDerivedMediaAsset(ctx, sqlcgen.UpsertDerivedMediaAssetParams{
		RecordingID: in.RecordingID, Kind: "seek_tiles", SizeBytes: in.Object.SizeBytes(),
		DerivedGeneration: derivedGeneration, Sha256: in.Object.SHA256(),
	})
	if err != nil {
		return false, fmt.Errorf("upserting seek tiles media asset: %w", mapStaleDerivedGeneration(err))
	}
	if err := activatePendingCopy(ctx, q, assetID, s.storeName, in.Object.RelPath(), in.Object.DerivedGeneration()); err != nil {
		return false, fmt.Errorf("recording seek tiles media asset copy: %w", err)
	}
	if err := publish(); err != nil {
		return false, fmt.Errorf("publishing seek tiles file: %w", err)
	}
	if err := tx.Commit(ctx); err != nil {
		return false, fmt.Errorf("committing seek tiles media asset: %w", mapDatabaseError(err))
	}
	return true, nil
}

// RegisterInPlace は既存ファイルを指す録画とアセットの行を一つの tx で登録する。
// rel_path が最も強い identity なので、再利用可能な行があれば既存の recording_id を使う。
// パスの行の検査は store.PlanInPlaceRegistration が行う。
// 既存の論理資産は、この置き場に生きたコピーが無く、パスの世代が現行の世代と等しいときだけ、
// UpsertInPlaceMediaAsset の 1 文が書き換える。この文が 0 行を返したら ErrConflict に写す。
func (s *Media) RegisterInPlace(ctx context.Context, in store.InPlaceInput) (store.InPlaceResult, error) {
	if len(in.Assets) == 0 {
		return store.InPlaceResult{}, errors.New("in-place registration requires at least one asset")
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return store.InPlaceResult{}, fmt.Errorf("beginning in-place registration: %w", err)
	}
	defer rollback(tx)
	q := sqlcgen.New(tx)
	observed := make([]*store.InPlaceCopyObservation, len(in.Assets))
	for i, asset := range in.Assets {
		row, err := q.GetInPlaceAssetByRelPath(ctx, sqlcgen.GetInPlaceAssetByRelPathParams{
			RelPath: asset.RelPath, StoreName: s.storeName,
		})
		if errors.Is(err, pgx.ErrNoRows) {
			continue
		}
		if err != nil {
			return store.InPlaceResult{}, fmt.Errorf("looking up in-place asset %q: %w", asset.RelPath, err)
		}
		observed[i] = &store.InPlaceCopyObservation{
			AssetID: row.ID, RecordingID: row.RecordingID, Kind: row.Kind, Profile: row.Profile,
			CopyState: row.State, RecordingRemoved: row.RecordingTrashed,
		}
	}
	plan, err := store.PlanInPlaceRegistration(s.storeName, in.Assets, observed)
	if err != nil {
		return store.InPlaceResult{}, err
	}

	recordingID := plan.RecordingID
	r := in.Recording
	if recordingID == 0 {
		recordingID, err = q.UpsertInPlaceRecording(ctx, sqlcgen.UpsertInPlaceRecordingParams{
			Source: r.Source, Site: r.Site, NetworkID: r.NetworkID, ServiceID: r.ServiceID, EventID: r.EventID,
			ServiceName: r.ServiceName, ChannelType: r.ChannelType, Channel: r.Channel, Title: r.Title,
			ProgramStartAt: r.ProgramStartAt, ProgramDurationMs: r.ProgramDurationMs, Status: r.Status,
			StartedAt: r.StartedAt, EndedAt: r.EndedAt,
		})
		if err != nil {
			return store.InPlaceResult{}, fmt.Errorf("upserting in-place recording: %w", mapDatabaseError(err))
		}
	}

	result := store.InPlaceResult{RecordingID: recordingID, AssetIDs: make([]int64, len(in.Assets))}
	for i, asset := range in.Assets {
		if reused := plan.ReusedAssetIDs[i]; reused != 0 {
			result.AssetIDs[i] = reused
			continue
		}
		publishedAsset, err := q.UpsertInPlaceMediaAsset(ctx, sqlcgen.UpsertInPlaceMediaAssetParams{
			RecordingID: recordingID, Kind: asset.Kind, Profile: asset.Profile, RelPath: asset.RelPath,
			SizeBytes: asset.SizeBytes, StoreName: s.storeName,
		})
		if err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				err = errors.Join(store.ErrConflict, err)
			}
			return store.InPlaceResult{}, fmt.Errorf("upserting in-place asset %q: %w", asset.RelPath, mapDatabaseError(err))
		}
		result.AssetIDs[i] = publishedAsset.ID
		if err := upsertMediaAssetCopy(ctx, q, publishedAsset.ID, s.storeName, asset.RelPath, publishedAsset.Generation); err != nil {
			return store.InPlaceResult{}, fmt.Errorf("recording in-place media asset copy %q: %w", asset.RelPath, err)
		}
	}
	if err := tx.Commit(ctx); err != nil {
		return store.InPlaceResult{}, fmt.Errorf("committing in-place registration: %w", mapDatabaseError(err))
	}
	return result, nil
}

// UpsertIngestProgress は転送中の進捗を tx なしで記録する。失敗は呼び出し側が警告にとどめる。
func (s *Media) UpsertIngestProgress(ctx context.Context, progress store.IngestProgress) error {
	if err := sqlcgen.New(s.pool).UpsertRecordingIngestProgress(ctx, sqlcgen.UpsertRecordingIngestProgressParams{
		RecordingID: progress.RecordingID, WrittenBytes: progress.WrittenBytes, ExpectedBytes: progress.ExpectedBytes,
		TempRelPath: progress.TempRelPath, TempGeneration: progress.TempGeneration,
		TempStore: s.storeName,
	}); err != nil {
		return fmt.Errorf("upserting ingest progress for recording %d: %w", progress.RecordingID, err)
	}
	return nil
}

// mapStaleDerivedGeneration は UpsertDerivedMediaAsset の 0 行（論理行の世代がこの公開より新しい）を
// ErrConflict に写す。thumbnail / seek_tiles の worker には ErrStalePublishPlan の再計画が無く、
// ジョブの失敗として再試行され、次の試行が新しい世代を採番し直す。
func mapStaleDerivedGeneration(err error) error {
	if errors.Is(err, pgx.ErrNoRows) {
		return fmt.Errorf("media asset already holds a newer derived generation: %w", errors.Join(store.ErrConflict, err))
	}
	return mapDatabaseError(err)
}

func upsertMediaAssetCopy(
	ctx context.Context,
	q *sqlcgen.Queries,
	assetID int64,
	storeName, relPath string,
	generation int64,
) error {
	return upsertMediaAssetCopyState(ctx, q, assetID, storeName, relPath, generation, "active")
}

func upsertMediaAssetCopyState(
	ctx context.Context,
	q *sqlcgen.Queries,
	assetID int64,
	storeName, relPath string,
	generation int64,
	state string,
) error {
	updated, err := q.UpsertMediaAssetCopy(ctx, sqlcgen.UpsertMediaAssetCopyParams{
		MediaAssetID: assetID,
		Store:        storeName,
		RelPath:      relPath,
		Generation:   generation,
		State:        state,
	})
	if err != nil {
		// 同じ置き場・同じ世代の生きたコピーを 2 つ作る登録は一意索引が拒否する。
		return mapDatabaseError(err)
	}
	if updated != 1 {
		// 0 行は、生きたコピーが別の論理資産か別の世代として同じ置き場・パスを使っていること。
		// 論理資産の行にはパスの一意索引が無いので、占有はここで初めて分かる。
		return fmt.Errorf("upserting media asset copy for asset %d store %q path %q generation %d affected %d rows: %w", assetID, storeName, relPath, generation, updated, store.ErrConflict)
	}
	return nil
}

// ReportEncodeProgress は encode-progress 通知を PostgreSQL NOTIFY で送る。
func (s *Media) ReportEncodeProgress(ctx context.Context, progress store.EncodeProgress) error {
	payload, err := json.Marshal(serverevent.EncodeProgressEvent{
		Type:        serverevent.EncodeProgressEventType,
		RecordingID: progress.RecordingID,
		Profile:     progress.Profile,
		Progress:    progress.Progress,
	})
	if err != nil {
		return fmt.Errorf("encoding encode progress for recording %d profile %q: %w", progress.RecordingID, progress.Profile, err)
	}
	if err := sqlcgen.New(s.pool).NotifyTopic(ctx, string(payload)); err != nil {
		return fmt.Errorf("notifying encode progress for recording %d profile %q: %w", progress.RecordingID, progress.Profile, err)
	}
	return nil
}

// PublishSmallThumbnail は録画・本体サムネイル・小さい版（in.Kind）の状態を再確認し、ファイルの SHA-256 とともに公開する。
// 本体が active でその世代が入力と一致するときだけ公開する。同じ本体の同じ kind の小さい版が active なら公開しない。
func (s *Media) PublishSmallThumbnail(ctx context.Context, in store.SmallThumbnailPublishInput, publish func() error) (bool, error) {
	if publish == nil {
		return false, errors.New("publishing small thumbnail: publisher is nil")
	}
	if err := in.Object.Validate(); err != nil {
		return false, fmt.Errorf("publishing small thumbnail: %w", err)
	}
	if !store.IsSmallThumbnailKind(in.Kind) {
		return false, fmt.Errorf("publishing small thumbnail: kind %q is not a small thumbnail", in.Kind)
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return false, fmt.Errorf("beginning small thumbnail commit: %w", err)
	}
	defer rollback(tx)
	q := sqlcgen.New(tx)
	locked, err := lockRecordingState(ctx, q, in.RecordingID)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			return false, pendingMediaAssetCopyMissingIfAbsent(ctx, q, s.storeName, in.Object.RelPath())
		}
		return false, err
	}
	if locked.IsTrashed || locked.IsPurged {
		return false, pendingMediaAssetCopyMissingIfAbsent(ctx, q, s.storeName, in.Object.RelPath())
	}
	thumbGeneration, err := q.GetActiveThumbnailGeneration(ctx, sqlcgen.GetActiveThumbnailGenerationParams{
		RecordingID: in.RecordingID, StoreName: mediaStoreNameArg(s.derivedStoreName()), StagingStores: s.derivedStagingStores(),
	})
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && thumbGeneration != in.SourceGeneration) {
		// 本体が無い、または作り直されて入力と違う世代（別のコマ）。
		return false, pendingMediaAssetCopyMissingIfAbsent(ctx, q, s.storeName, in.Object.RelPath())
	} else if err != nil {
		return false, fmt.Errorf("loading active thumbnail generation for small thumbnail: %w", err)
	}
	has, err := q.HasActiveSmallThumbnailForSource(ctx, sqlcgen.HasActiveSmallThumbnailForSourceParams{
		RecordingID: in.RecordingID, SourceGeneration: in.SourceGeneration, Kind: in.Kind,
		DerivedStore: s.derivedStoreName(), StagingStores: s.derivedStagingStores(),
	})
	if err != nil {
		return false, fmt.Errorf("checking active small thumbnail: %w", err)
	}
	if has {
		return false, pendingMediaAssetCopyMissingIfAbsent(ctx, q, s.storeName, in.Object.RelPath())
	}
	assetID, err := q.UpsertSmallThumbnailMediaAsset(ctx, sqlcgen.UpsertSmallThumbnailMediaAssetParams{
		RecordingID: in.RecordingID, Kind: in.Kind, SizeBytes: in.Object.SizeBytes(), DerivedGeneration: in.Object.DerivedGeneration(),
		Sha256: in.Object.SHA256(),
	})
	if err != nil {
		return false, fmt.Errorf("upserting small thumbnail media asset: %w", mapStaleDerivedGeneration(err))
	}
	if err := q.UpsertSmallThumbnailSource(ctx, sqlcgen.UpsertSmallThumbnailSourceParams{
		MediaAssetID: assetID, SourceGeneration: in.SourceGeneration,
	}); err != nil {
		return false, fmt.Errorf("recording small thumbnail source generation: %w", err)
	}
	if err := activatePendingCopy(ctx, q, assetID, s.storeName, in.Object.RelPath(), in.Object.DerivedGeneration()); err != nil {
		return false, fmt.Errorf("recording small thumbnail media asset copy: %w", err)
	}
	if err := publish(); err != nil {
		return false, fmt.Errorf("publishing small thumbnail file: %w", err)
	}
	if err := tx.Commit(ctx); err != nil {
		return false, fmt.Errorf("committing small thumbnail media asset: %w", mapDatabaseError(err))
	}
	return true, nil
}
