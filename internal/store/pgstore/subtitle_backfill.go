package pgstore

import (
	"context"
	"errors"
	"fmt"

	"github.com/jackc/pgx/v5"

	"github.com/fetburner/rokuban/internal/db/sqlcgen"
	"github.com/fetburner/rokuban/internal/store"
)

// ListSubtitleBackfillItems はこの置き場の、字幕サイドカーを未確認のコピーを返す。
func (s *Media) ListSubtitleBackfillItems(ctx context.Context, afterCopyID int64, limit int32) ([]store.SubtitleBackfillItem, error) {
	rows, err := sqlcgen.New(s.pool).ListSubtitleBackfillItems(ctx, sqlcgen.ListSubtitleBackfillItemsParams{
		StoreName: s.storeName, AfterCopyID: afterCopyID, RowLimit: limit,
	})
	if err != nil {
		return nil, fmt.Errorf("listing subtitle backfill items: %w", err)
	}
	items := make([]store.SubtitleBackfillItem, len(rows))
	for i, row := range rows {
		items[i] = store.SubtitleBackfillItem{
			CopyID: row.CopyID, RecordingID: row.RecordingID, Profile: row.Profile,
			RelPath: row.RelPath, Generation: row.Generation, State: row.State,
		}
	}
	return items, nil
}

// CompleteSubtitleBackfill は item を queue から消し、subtitle があれば同じ tx で字幕の行を書く。
func (s *Media) CompleteSubtitleBackfill(ctx context.Context, item store.SubtitleBackfillItem, subtitle *store.BackfilledSubtitle) (bool, error) {
	if subtitle != nil {
		registered, err := s.registerBackfilledSubtitle(ctx, item, *subtitle)
		if err != nil || registered {
			return registered, err
		}
	}
	if err := sqlcgen.New(s.pool).DeleteSubtitleBackfillItem(ctx, item.CopyID); err != nil {
		return false, fmt.Errorf("deleting subtitle backfill item %d: %w", item.CopyID, err)
	}
	return false, nil
}

// registerBackfilledSubtitle は字幕の行を書き、item を消して commit する。コピーを書けないときは
// 何も commit せずに false を返す。コピーの無い論理資産があると worker が起動を拒むためである。
func (s *Media) registerBackfilledSubtitle(ctx context.Context, item store.SubtitleBackfillItem, subtitle store.BackfilledSubtitle) (bool, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return false, fmt.Errorf("beginning subtitle backfill: %w", err)
	}
	defer rollback(tx)
	q := sqlcgen.New(tx)
	assetID, err := lockBackfilledSubtitleAsset(ctx, q, item, subtitle)
	if err != nil {
		return false, err
	}
	// 行のロックを取った後の別の文で判定する。並走した公開の commit をここで見るためである。
	if err := q.AdoptBackfilledSubtitleAsset(ctx, sqlcgen.AdoptBackfilledSubtitleAssetParams{
		MediaAssetID: assetID, SizeBytes: subtitle.SizeBytes, DerivedGeneration: item.Generation,
	}); err != nil {
		return false, fmt.Errorf("updating backfilled subtitle for recording %d profile %q: %w", item.RecordingID, item.Profile, mapDatabaseError(err))
	}
	inserted, err := q.InsertBackfilledSubtitleCopy(ctx, sqlcgen.InsertBackfilledSubtitleCopyParams{
		MediaAssetID: assetID, Store: s.storeName, RelPath: subtitle.RelPath, Generation: item.Generation,
	})
	if err != nil {
		return false, fmt.Errorf("inserting backfilled subtitle copy %q: %w", subtitle.RelPath, mapDatabaseError(err))
	}
	if inserted != 1 {
		return false, nil
	}
	if err := q.DeleteSubtitleBackfillItem(ctx, item.CopyID); err != nil {
		return false, fmt.Errorf("deleting subtitle backfill item %d: %w", item.CopyID, err)
	}
	if err := tx.Commit(ctx); err != nil {
		return false, fmt.Errorf("committing subtitle backfill of %q: %w", subtitle.RelPath, mapDatabaseError(err))
	}
	return true, nil
}

// lockBackfilledSubtitleAsset は字幕の論理行を、無ければ作った上でロックし、その ID を返す。
// PreparePendingMediaAssetCopy と同じ順で、公開と予約に直列化する。
func lockBackfilledSubtitleAsset(ctx context.Context, q *sqlcgen.Queries, item store.SubtitleBackfillItem, subtitle store.BackfilledSubtitle) (int64, error) {
	assetID, err := q.InsertMediaAssetForPendingCopy(ctx, sqlcgen.InsertMediaAssetForPendingCopyParams{
		RecordingID: item.RecordingID, Kind: store.AssetKindSubtitle, Profile: &item.Profile,
		SizeBytes: subtitle.SizeBytes, DerivedGeneration: item.Generation,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		assetID, err = q.GetMediaAssetIDForPendingCopy(ctx, sqlcgen.GetMediaAssetIDForPendingCopyParams{
			RecordingID: item.RecordingID, Kind: store.AssetKindSubtitle, Profile: &item.Profile,
		})
	}
	if err != nil {
		return 0, fmt.Errorf("reserving subtitle media asset for recording %d profile %q: %w", item.RecordingID, item.Profile, mapDatabaseError(err))
	}
	if _, err := q.LockMediaAssetForPendingCopy(ctx, assetID); err != nil {
		return 0, fmt.Errorf("locking subtitle media asset %d: %w", assetID, mapDatabaseError(err))
	}
	return assetID, nil
}
