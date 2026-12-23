package mysqlstore

import (
	"context"
	"database/sql"
	"errors"
	"fmt"

	"github.com/fetburner/rokuban/internal/store"
)

// ListSubtitleBackfillItems はこの置き場の、字幕サイドカーを未確認のコピーを返す。
func (s *Media) ListSubtitleBackfillItems(ctx context.Context, afterCopyID int64, limit int32) ([]store.SubtitleBackfillItem, error) {
	items, err := queryRows(ctx, s.db, "subtitle backfill items", `
SELECT c.id, a.recording_id, a.profile, c.rel_path, c.generation, c.state
FROM subtitle_sidecar_backfill q
JOIN media_asset_copies c ON c.id = q.media_asset_copy_id
JOIN media_assets a ON a.id = c.media_asset_id
WHERE c.store = ? AND c.id > ?
  AND NOT EXISTS (SELECT 1 FROM missing_media_assets m WHERE m.media_asset_copy_id = c.id)
ORDER BY c.id
LIMIT ?`, func(rows *sql.Rows) (store.SubtitleBackfillItem, error) {
		var item store.SubtitleBackfillItem
		err := rows.Scan(&item.CopyID, &item.RecordingID, &item.Profile, &item.RelPath, &item.Generation, &item.State)
		return item, err
	}, s.storeName, afterCopyID, limit)
	if err != nil {
		return nil, fmt.Errorf("listing subtitle backfill items: %w", err)
	}
	return items, nil
}

// errBackfillCopyTaken は取り込むコピーを書けず、tx を巻き戻すことを表す。
var errBackfillCopyTaken = fmt.Errorf("backfilled subtitle copy is already taken")

// CompleteSubtitleBackfill は item を queue から消し、subtitle があれば同じ tx で字幕の行を書く。
// コピーを書けないときは字幕の行を書かずに item だけを消す。コピーの無い論理資産があると worker が起動を拒むためである。
func (s *Media) CompleteSubtitleBackfill(ctx context.Context, item store.SubtitleBackfillItem, subtitle *store.BackfilledSubtitle) (bool, error) {
	if subtitle != nil {
		err := runTx(ctx, s.db, func(tx *sql.Tx) error {
			return registerBackfilledSubtitle(ctx, tx, s.storeName, item, *subtitle)
		})
		if err == nil {
			return true, nil
		}
		if !errors.Is(err, errBackfillCopyTaken) {
			return false, fmt.Errorf("backfilling subtitle %q: %w", subtitle.RelPath, err)
		}
	}
	if err := deleteSubtitleBackfillItem(ctx, s.db, item.CopyID); err != nil {
		return false, err
	}
	return false, nil
}

type execer interface {
	ExecContext(ctx context.Context, query string, args ...any) (sql.Result, error)
}

func deleteSubtitleBackfillItem(ctx context.Context, db execer, copyID int64) error {
	if _, err := db.ExecContext(ctx, `DELETE FROM subtitle_sidecar_backfill WHERE media_asset_copy_id = ?`, copyID); err != nil {
		return fmt.Errorf("deleting subtitle backfill item %d: %w", copyID, translateError(err))
	}
	return nil
}

// registerBackfilledSubtitle は字幕の行を書いて item を消す。同じ (recording_id, profile) の行があるときは、
// 取り込む側がより新しい世代か、行の現行世代に active なコピーが無い場合だけ、取り込む側の世代とサイズに差し替える
// （pgstore の AdoptBackfilledSubtitleAsset と同じ）。
// 行は FOR UPDATE でロックし、コピーの有無は後の文で読む（接続は READ COMMITTED）。
func registerBackfilledSubtitle(ctx context.Context, tx *sql.Tx, storeName string, item store.SubtitleBackfillItem, subtitle store.BackfilledSubtitle) error {
	now, err := transactionTime(ctx, tx)
	if err != nil {
		return err
	}
	var assetID, current int64
	err = tx.QueryRowContext(ctx, `
SELECT id, derived_generation FROM media_assets
WHERE recording_id = ? AND kind = 'subtitle' AND profile_key = ? FOR UPDATE`, item.RecordingID, item.Profile).Scan(&assetID, &current)
	switch {
	case errors.Is(err, sql.ErrNoRows):
		res, err := tx.ExecContext(ctx, `
INSERT INTO media_assets (recording_id, kind, profile, size_bytes, derived_generation, updated_at)
VALUES (?, 'subtitle', ?, ?, ?, ?)`, item.RecordingID, item.Profile, subtitle.SizeBytes, item.Generation, now)
		if err != nil {
			return fmt.Errorf("inserting subtitle media asset: %w", translateError(err))
		}
		if assetID, err = res.LastInsertId(); err != nil {
			return fmt.Errorf("reading subtitle media asset ID: %w", err)
		}
	case err != nil:
		return fmt.Errorf("locking subtitle media asset: %w", err)
	case item.Generation != current:
		adopt := item.Generation > current
		if !adopt {
			var hasCurrent bool
			if err := tx.QueryRowContext(ctx, `
SELECT EXISTS (SELECT 1 FROM media_asset_copies WHERE media_asset_id = ? AND generation = ? AND state = 'active')`,
				assetID, current).Scan(&hasCurrent); err != nil {
				return fmt.Errorf("checking the current subtitle copy of media asset %d: %w", assetID, err)
			}
			adopt = !hasCurrent
		}
		if !adopt {
			break
		}
		if _, err := tx.ExecContext(ctx, `
UPDATE media_assets SET size_bytes = ?, sha256 = NULL, derived_generation = ?, updated_at = ?
WHERE id = ?`, subtitle.SizeBytes, item.Generation, now, assetID); err != nil {
			return fmt.Errorf("updating subtitle media asset: %w", translateError(err))
		}
	}
	// パスか (資産, 置き場, 世代) が使用済みなら書かない。
	var taken bool
	if err := tx.QueryRowContext(ctx, `
SELECT EXISTS (SELECT 1 FROM media_asset_copies WHERE store = ? AND rel_path_key = UNHEX(SHA2(?, 256)))
    OR EXISTS (SELECT 1 FROM media_asset_copies WHERE media_asset_id = ? AND store = ? AND generation = ? AND state <> 'deleted')`,
		storeName, subtitle.RelPath, assetID, storeName, item.Generation).Scan(&taken); err != nil {
		return fmt.Errorf("checking subtitle copy key %q: %w", subtitle.RelPath, err)
	}
	if taken {
		return errBackfillCopyTaken
	}
	if _, err := tx.ExecContext(ctx, `
INSERT INTO media_asset_copies (media_asset_id, store, rel_path, generation, state, created_at)
VALUES (?, ?, ?, ?, 'active', ?)`, assetID, storeName, subtitle.RelPath, item.Generation, now); err != nil {
		return fmt.Errorf("inserting subtitle media asset copy %q: %w", subtitle.RelPath, translateError(err))
	}
	return deleteSubtitleBackfillItem(ctx, tx, item.CopyID)
}

// enqueueSubtitleBackfill は、字幕の行が無い encoded のコピーを取り込みの queue に積む。
func enqueueSubtitleBackfill(ctx context.Context, tx *sql.Tx) error {
	if _, err := tx.ExecContext(ctx, `
INSERT IGNORE INTO subtitle_sidecar_backfill (media_asset_copy_id)
SELECT c.id
FROM media_asset_copies c
JOIN media_assets a ON a.id = c.media_asset_id
WHERE a.kind = 'encoded'
  AND c.state IN ('active', 'deleting')
  AND NOT EXISTS (
      SELECT 1 FROM media_assets s
      WHERE s.recording_id = a.recording_id AND s.kind = 'subtitle' AND s.profile = a.profile
  )`); err != nil {
		return fmt.Errorf("queueing subtitle backfill: %w", translateError(err))
	}
	return nil
}
