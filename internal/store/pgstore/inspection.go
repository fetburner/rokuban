package pgstore

import (
	"context"
	"errors"
	"fmt"

	"github.com/jackc/pgx/v5"

	"github.com/fetburner/rokuban/internal/db/sqlcgen"
	"github.com/fetburner/rokuban/internal/store"
)

const tsScanBatchSize = 500

var _ store.TSInspection = (*Media)(nil)

// GetActiveOriginalForInspection は検査が必要な active 原本を返す。
func (s *Media) GetActiveOriginalForInspection(ctx context.Context, recordingID int64) (store.InspectionSource, error) {
	row, err := sqlcgen.New(s.pool).GetActiveOriginalForInspection(ctx, sqlcgen.GetActiveOriginalForInspectionParams{
		RecordingID: recordingID, StoreName: s.storeName,
	})
	if err != nil {
		return store.InspectionSource{}, mediaQueryError(err, fmt.Sprintf("loading active original for inspection on recording %d", recordingID))
	}
	return store.InspectionSource{MediaAsset: store.MediaAsset{ID: row.ID, Store: s.storeName, RelPath: row.RelPath, SizeBytes: row.SizeBytes}, ContentRevision: row.ContentRevision}, nil
}

// ListMissingInspectionRecordings は現在の検査記録が無い原本をページ単位で返す。
func (s *Media) ListMissingInspectionRecordings(ctx context.Context, afterRecordingID int64, limit int32) ([]int64, error) {
	rows, err := sqlcgen.New(s.pool).ListMissingInspectionRecordings(ctx, sqlcgen.ListMissingInspectionRecordingsParams{
		AfterRecordingID: afterRecordingID,
		RowLimit:         limit,
		StoreName:        mediaStoreNameArg(s.storeName),
	})
	if err != nil {
		return nil, fmt.Errorf("listing missing inspection recordings: %w", err)
	}
	return rows, nil
}

// CommitTSInspection は読んだ内容のリビジョン・サイズが現在も一致する原本の TS 詳細と検査記録を 1 tx で置き換える。
func (s *Media) CommitTSInspection(ctx context.Context, source store.InspectionSource, inspector string, scannedSizeBytes int64, details store.TSDetails) (bool, error) {
	assetID := source.ID
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return false, fmt.Errorf("beginning inspection replacement for media asset %d: %w", assetID, err)
	}
	defer rollback(tx)
	q := sqlcgen.New(tx)

	currentSize, err := q.LockActiveOriginalForInspection(ctx, sqlcgen.LockActiveOriginalForInspectionParams{
		MediaAssetID: assetID, StoreName: s.storeName, ContentRevision: source.ContentRevision,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("checking media asset %d before replacing inspection: %w", assetID, err)
	}
	if currentSize != scannedSizeBytes {
		// 読んでいる間に in-place 登録がファイルを差し替えうる。書かずに成功扱いにする。
		// TestTSScanRejectsInFlightInPlaceReplacement が差し替え前後を検査する。
		return false, nil
	}

	if err := q.DeleteDropStatsForTSScan(ctx, assetID); err != nil {
		return false, fmt.Errorf("deleting drop_stats for media asset %d: %w", assetID, err)
	}
	if err := q.DeleteDropPositionsForTSScan(ctx, assetID); err != nil {
		return false, fmt.Errorf("deleting drop_positions for media asset %d: %w", assetID, err)
	}
	if err := replaceTSScanRows(ctx, q, assetID, details.Stats, details.Positions); err != nil {
		return false, fmt.Errorf("replacing TS detail rows for media asset %d: %w", assetID, mapDatabaseError(err))
	}
	if err := replaceTSClockRows(ctx, q, assetID, details); err != nil {
		return false, fmt.Errorf("replacing clock rows for media asset %d: %w", assetID, mapDatabaseError(err))
	}
	if err := q.UpsertMediaAssetInspection(ctx, sqlcgen.UpsertMediaAssetInspectionParams{
		MediaAssetID: assetID, Inspector: inspector, InspectorVersion: store.TSInspectionVersion, ScannedSizeBytes: scannedSizeBytes,
	}); err != nil {
		return false, fmt.Errorf("upserting inspection marker for media asset %d: %w", assetID, err)
	}
	if err := tx.Commit(ctx); err != nil {
		return false, fmt.Errorf("committing inspection replacement for media asset %d: %w", assetID, mapDatabaseError(err))
	}
	return true, nil
}

func replaceTSScanRows(ctx context.Context, q *sqlcgen.Queries, assetID int64, stats []store.RecordingDropStat, positions []store.RecordingDropPosition) error {
	statRows := make([]sqlcgen.InsertDropStatParams, 0, len(stats))
	for _, stat := range stats {
		statRows = append(statRows, sqlcgen.InsertDropStatParams{
			MediaAssetID: assetID,
			Pid:          stat.Pid,
			Packets:      stat.Packets,
			Drops:        stat.Drops,
			Errors:       stat.Errors,
			Scrambled:    stat.Scrambled,
			PidType:      stat.PidType,
		})
	}
	for start := 0; start < len(statRows); start += tsScanBatchSize {
		if err := execTSScanBatch(q.InsertDropStat(ctx, statRows[start:min(start+tsScanBatchSize, len(statRows))])); err != nil {
			return fmt.Errorf("inserting drop_stats batch: %w", err)
		}
	}

	positionRows := make([]sqlcgen.InsertDropPositionParams, 0, len(positions))
	for _, position := range positions {
		positionRows = append(positionRows, sqlcgen.InsertDropPositionParams{
			MediaAssetID: assetID,
			ByteOffset:   position.ByteOffset,
			Pid:          position.Pid,
			ElapsedMs:    position.ElapsedMs,
		})
	}
	for start := 0; start < len(positionRows); start += tsScanBatchSize {
		if err := execTSScanBatch(q.InsertDropPosition(ctx, positionRows[start:min(start+tsScanBatchSize, len(positionRows))])); err != nil {
			return fmt.Errorf("inserting drop_positions batch: %w", err)
		}
	}
	return nil
}

// replaceTSClockRows はアンカーと先頭 PTS を置き換える。今回観測しなかった値の行は
// 残さない。
func replaceTSClockRows(ctx context.Context, q *sqlcgen.Queries, assetID int64, details store.TSDetails) error {
	if err := q.DeleteClockAnchorForTSScan(ctx, assetID); err != nil {
		return fmt.Errorf("deleting clock anchor: %w", err)
	}
	if a := details.ClockAnchor; a != nil {
		if err := q.InsertClockAnchor(ctx, sqlcgen.InsertClockAnchorParams{
			MediaAssetID: assetID, JstTime: a.JSTTime, PcrBase: a.PCRBase,
			ElapsedMs: a.ElapsedMs, PcrInvalidAtByte: a.PCRInvalidAtByte,
		}); err != nil {
			return fmt.Errorf("inserting clock anchor: %w", err)
		}
	}
	if err := q.DeleteVideoStartForTSScan(ctx, assetID); err != nil {
		return fmt.Errorf("deleting video start: %w", err)
	}
	if details.VideoStartPTS != nil {
		if err := q.InsertVideoStart(ctx, sqlcgen.InsertVideoStartParams{
			MediaAssetID: assetID, StartPts: *details.VideoStartPTS,
		}); err != nil {
			return fmt.Errorf("inserting video start: %w", err)
		}
	}
	return nil
}

type tsScanBatchResults interface {
	Exec(func(int, error))
	Close() error
}

func execTSScanBatch(batch tsScanBatchResults) error {
	var firstErr error
	batch.Exec(func(i int, err error) {
		if err != nil && firstErr == nil {
			firstErr = fmt.Errorf("batch item %d: %w", i, err)
		}
	})
	if err := batch.Close(); err != nil && firstErr == nil {
		firstErr = fmt.Errorf("closing batch: %w", err)
	}
	return firstErr
}
