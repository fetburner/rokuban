-- 原本の検査記録（どの inspector が、どの内容のリビジョンとサイズで完了したか）を書く。
-- 検査済みの定義は view current_inspected_originals にある。詳細行（drop_stats など）は
-- inspector の adapter が同じ tx で書く。
-- name: UpsertMediaAssetInspection :exec
INSERT INTO media_asset_inspections (media_asset_id, inspector, inspector_version, scanned_size_bytes, content_revision)
SELECT a.id, sqlc.arg('inspector')::text, sqlc.arg('inspector_version')::integer, sqlc.arg('scanned_size_bytes')::bigint, a.content_revision
FROM media_assets a WHERE a.id = sqlc.arg('media_asset_id')
ON CONFLICT (media_asset_id) DO UPDATE
SET inspector = EXCLUDED.inspector, inspector_version = EXCLUDED.inspector_version, scanned_size_bytes = EXCLUDED.scanned_size_bytes, content_revision = EXCLUDED.content_revision;

-- 読み出し前にこの置き場の active な原本コピーのパスと期待サイズを取る。
-- name: GetActiveOriginalForInspection :one
SELECT a.id, c.rel_path, a.size_bytes, a.content_revision
FROM media_assets a
JOIN LATERAL active_present_media_asset_copies(a.id, sqlc.arg('store_name')::text) c ON true
JOIN recordings r ON r.id = a.recording_id
WHERE a.recording_id = sqlc.arg('recording_id')::bigint
  AND a.kind = 'original'
  AND r.deleted_at IS NULL
  AND NOT EXISTS (
    SELECT 1
    FROM current_inspected_originals s
    WHERE s.media_asset_id = a.id
  );

-- 読み出し時の内容のリビジョンが現在も有効か、詳細行の置き換え前に検査する。
-- 長い読み出しの間に in-place 更新や削除があった結果を記録しない。
-- name: LockActiveOriginalForInspection :one
SELECT a.size_bytes
FROM media_assets a
JOIN media_asset_copies c
  ON c.media_asset_id = a.id
 AND c.store = sqlc.arg('store_name')
 AND c.state = 'active'
JOIN recordings r ON r.id = a.recording_id
WHERE a.id = sqlc.arg('media_asset_id')::bigint
  AND a.content_revision = sqlc.arg('content_revision')::bigint
  AND a.kind = 'original'
  AND r.deleted_at IS NULL
  AND NOT EXISTS (
    SELECT 1
    FROM current_inspected_originals s
    WHERE s.media_asset_id = a.id
  )
  -- 行ロックを c に掛けるため LATERAL 関数にせず、同じ述語の関数を EXISTS で引く。
  AND EXISTS (
    SELECT 1 FROM active_present_media_asset_copies(a.id, sqlc.arg('store_name')::text) p
    WHERE p.id = c.id
  )
FOR UPDATE OF a, c;

-- 現在の検査記録が無い active な original を、reconciler が recording_id の
-- keyset pagination で拾う。inspector を問わないのは、別の形式の検査が完了した
-- 原本を再び積まないためである。
-- name: ListMissingInspectionRecordings :many
SELECT DISTINCT a.recording_id
FROM media_assets a
JOIN LATERAL active_present_media_asset_copies(a.id, sqlc.narg('store_name')::text) c ON true
JOIN recordings r ON r.id = a.recording_id
WHERE a.recording_id > sqlc.arg('after_recording_id')::bigint
  AND a.kind = 'original'
  AND r.deleted_at IS NULL
  AND NOT EXISTS (
    SELECT 1
    FROM current_inspected_originals s
    WHERE s.media_asset_id = a.id
  )
ORDER BY a.recording_id
LIMIT sqlc.arg('row_limit');

-- 同じ asset の再計測は置き換える。古い結果を追記で残さない。
-- name: DeleteDropStatsForTSScan :exec
DELETE FROM drop_stats WHERE media_asset_id = sqlc.arg('media_asset_id');

-- name: DeleteDropPositionsForTSScan :exec
DELETE FROM drop_positions WHERE media_asset_id = sqlc.arg('media_asset_id');

-- name: DeleteClockAnchorForTSScan :exec
DELETE FROM media_asset_clock_anchors WHERE media_asset_id = sqlc.arg('media_asset_id');

-- name: InsertClockAnchor :exec
INSERT INTO media_asset_clock_anchors (media_asset_id, jst_time, pcr_base, elapsed_ms, pcr_invalid_at_byte)
VALUES ($1, $2, $3, $4, $5);

-- name: DeleteVideoStartForTSScan :exec
DELETE FROM media_asset_video_starts WHERE media_asset_id = sqlc.arg('media_asset_id');

-- name: InsertVideoStart :exec
INSERT INTO media_asset_video_starts (media_asset_id, start_pts) VALUES ($1, $2);
