-- 行になっていない字幕サイドカー（encoded の隣の .vtt）の取り込み。queue は subtitle_sidecar_backfill で、
-- migration と catalog の復元が積み、削除 reconcile が空にする。

-- name: ListSubtitleBackfillItems :many
SELECT c.id AS copy_id, a.recording_id, a.profile::text AS profile, c.rel_path, c.generation, c.state
FROM subtitle_sidecar_backfill q
JOIN media_asset_copies c ON c.id = q.media_asset_copy_id
JOIN media_assets a ON a.id = c.media_asset_id
WHERE c.store = sqlc.arg('store_name')
  AND c.id > sqlc.arg('after_copy_id')
  -- 実体が無いと観測されたコピーは後回しにする。調べ終えられない行が、1 パスの持ち時間を使い続けないためである。
  AND NOT EXISTS (SELECT 1 FROM missing_media_assets m WHERE m.media_asset_copy_id = c.id)
ORDER BY c.id
LIMIT sqlc.arg('row_limit');

-- name: DeleteSubtitleBackfillItem :exec
DELETE FROM subtitle_sidecar_backfill WHERE media_asset_copy_id = sqlc.arg('copy_id');

-- 取り込む字幕の論理行を差し替える。取り込む側がより新しい世代か、行の現行世代に active なコピーが無い
-- （公開に至らなかった予約が作った行）場合だけ、取り込む側の世代とサイズにして sha256 を未計測に戻す。
-- 呼び出し側は LockMediaAssetForPendingCopy で行を先にロックする。同じ文で行のロックを待つと、コピー表を
-- 待つ前の snapshot で読み、公開の commit で active になったコピーを見落とすためである。
-- name: AdoptBackfilledSubtitleAsset :exec
UPDATE media_assets a
SET size_bytes = sqlc.arg('size_bytes'), sha256 = NULL,
    derived_generation = sqlc.arg('derived_generation'), updated_at = now()
WHERE a.id = sqlc.arg('media_asset_id')
  AND (
      sqlc.arg('derived_generation')::bigint > a.derived_generation
      OR NOT EXISTS (
          SELECT 1 FROM media_asset_copies c
          WHERE c.media_asset_id = a.id AND c.generation = a.derived_generation AND c.state = 'active'
      )
  );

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
