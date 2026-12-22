-- 行になっていない字幕サイドカー（encoded の隣の .vtt）の取り込み。queue は subtitle_sidecar_backfill で、
-- migration と catalog の復元が積み、削除 reconcile が空にする。

-- name: ListSubtitleBackfillItems :many
SELECT c.id AS copy_id, a.recording_id, a.profile::text AS profile, c.rel_path, c.generation, c.state
FROM subtitle_sidecar_backfill q
JOIN media_asset_copies c ON c.id = q.media_asset_copy_id
JOIN media_assets a ON a.id = c.media_asset_id
WHERE c.store = sqlc.arg('store_name')
  AND c.id > sqlc.arg('after_copy_id')
ORDER BY c.id
LIMIT sqlc.arg('row_limit');

-- name: DeleteSubtitleBackfillItem :exec
DELETE FROM subtitle_sidecar_backfill WHERE media_asset_copy_id = sqlc.arg('copy_id');

-- 取り込む字幕の論理行を書く。同じ (recording_id, profile) の行があれば、世代は下げない。
-- サイズと sha256 は、より新しい世代を書くときだけ差し替える。
-- name: UpsertBackfilledSubtitleAsset :one
INSERT INTO media_assets (recording_id, kind, profile, size_bytes, derived_generation)
VALUES (sqlc.arg('recording_id'), 'subtitle', sqlc.arg('profile')::text, sqlc.arg('size_bytes'), sqlc.arg('derived_generation'))
ON CONFLICT (recording_id, kind, profile) DO UPDATE SET
    size_bytes = CASE WHEN EXCLUDED.derived_generation > media_assets.derived_generation
                      THEN EXCLUDED.size_bytes ELSE media_assets.size_bytes END,
    sha256 = CASE WHEN EXCLUDED.derived_generation > media_assets.derived_generation
                  THEN NULL ELSE media_assets.sha256 END,
    derived_generation = GREATEST(media_assets.derived_generation, EXCLUDED.derived_generation),
    updated_at = now()
RETURNING id;

-- catalog の復元の後に、字幕の行が無い encoded のコピーを積む。字幕の行を持たない版の catalog から
-- 復元しても、置き場の .vtt を取り込めるようにする。
-- name: EnqueueSubtitleBackfill :exec
INSERT INTO subtitle_sidecar_backfill (media_asset_copy_id)
SELECT c.id
FROM media_asset_copies c
JOIN media_assets a ON a.id = c.media_asset_id
WHERE a.kind = 'encoded'
  AND c.state IN ('active', 'deleting')
  AND NOT EXISTS (
      SELECT 1 FROM media_assets s
      WHERE s.recording_id = a.recording_id AND s.kind = 'subtitle' AND s.profile = a.profile
  )
ON CONFLICT (media_asset_copy_id) DO NOTHING;

-- 取り込む字幕のコピーを active で書く。パスか (資産, 置き場, 世代) が使用済みなら 0 行で、呼び出し側は
-- 論理行の書き込みごと巻き戻す（コピーの無い論理資産を残さない）。
-- name: InsertBackfilledSubtitleCopy :execrows
INSERT INTO media_asset_copies (media_asset_id, store, rel_path, generation, state)
VALUES (sqlc.arg('media_asset_id'), sqlc.arg('store'), sqlc.arg('rel_path'), sqlc.arg('generation'), 'active')
ON CONFLICT DO NOTHING;
