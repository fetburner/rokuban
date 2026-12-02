-- Physical copies remain separate from media_assets so their location and lifecycle
-- can evolve without moving the logical asset's satellite rows.

-- 競合したときは state / deleted_at を書かない。生きた行の state を決めるのは削除エンジンの
-- 遷移だけで、再登録や再公開が deleting を active に戻すと unlink 予定のファイルを公開してしまう。
-- 墓石も (store, rel_path) を予約する。新しいコピーは削除済みのパスを再利用できない
-- （TestMediaAssetCopiesRejectNewRowAtTombstonedPath）。
-- name: UpsertMediaAssetCopy :execrows
INSERT INTO media_asset_copies (media_asset_id, store, rel_path, generation, state, created_at, deleted_at)
VALUES (
    sqlc.arg('media_asset_id'), sqlc.arg('store'), sqlc.arg('rel_path'), sqlc.arg('generation'),
    sqlc.arg('state'), COALESCE(sqlc.narg('created_at')::timestamptz, now()), sqlc.narg('deleted_at')
)
ON CONFLICT (store, rel_path) DO UPDATE SET
    created_at = COALESCE(sqlc.narg('created_at')::timestamptz, media_asset_copies.created_at)
WHERE EXCLUDED.state <> 'deleted'
  AND media_asset_copies.state <> 'deleted'
  AND media_asset_copies.media_asset_id = EXCLUDED.media_asset_id
  AND media_asset_copies.generation = EXCLUDED.generation;

-- The copy row must exist before a transition can start, as enforced by the
-- worker's adoption check and the transition query.
-- name: SetMediaAssetCopyState :execrows
UPDATE media_asset_copies
SET state = sqlc.arg('state'),
    deleted_at = CASE
        WHEN sqlc.arg('state')::text = 'deleted' THEN COALESCE(sqlc.narg('deleted_at')::timestamptz, deleted_at, now())
        ELSE NULL
    END
WHERE id = sqlc.arg('id')
  AND store = sqlc.arg('store_name')
  AND state = sqlc.arg('expected_state');

-- Catalog restore identifies copies by physical path because catalog rows do
-- not expose database copy IDs. Lock the live path owner before transitioning a
-- copy verified missing. Tombstones reserve their path and are checked separately.
-- name: LockMediaAssetCopyByPhysicalPath :one
SELECT copy.id, copy.media_asset_id, copy.generation, copy.state
FROM media_assets asset
JOIN media_asset_copies copy ON copy.media_asset_id = asset.id
WHERE copy.store = sqlc.arg('store')
  AND copy.rel_path = sqlc.arg('rel_path')
  AND copy.state <> 'deleted'
FOR UPDATE OF asset, copy;

-- 墓石の identity 判定。同じ asset・store・世代でも、削除を重ねて別パスに墓石が並ぶことが
-- あるので、rel_paths で原パスと合成パスの 2 つに絞る（catalog restore の判定と同じ 2 つ）。
-- name: CatalogHasDeletedMediaAssetCopy :one
SELECT EXISTS (
    SELECT 1 FROM media_asset_copies copy
    WHERE copy.media_asset_id = sqlc.arg('media_asset_id')
      AND copy.store = sqlc.arg('store')
      AND copy.generation = sqlc.arg('generation')
      AND copy.rel_path = ANY(sqlc.arg('rel_paths')::text[])
      AND copy.state = 'deleted'
);

-- 生きた行が復元されるとき、そのパスに墓石（どの identity でも）があれば置かない。
-- 墓石は (store, rel_path) を予約するので、パスだけで判定する。identity 判定とは別の問い。
-- name: CatalogHasDeletedMediaAssetCopyAtPhysicalPath :one
SELECT EXISTS (
    SELECT 1 FROM media_asset_copies copy
    WHERE copy.store = sqlc.arg('store')
      AND copy.rel_path = sqlc.arg('rel_path')
      AND copy.state = 'deleted'
);

-- 削除遷移の判定は media_asset_copies の state を読む。判定する文より前に対象コピー行を
-- ロックすると、次の文は新しい snapshot で評価され、別の tx が commit した deleted を見る。
-- ロックしない判定は READ COMMITTED の再評価でも古い版を見て、deleted を deleting に戻しうる。
-- 行が無ければ何もロックしない（後続の UPDATE が 0 行になる）。
-- name: LockMediaAssetCopy :one
SELECT copy.media_asset_id, copy.state
FROM media_assets asset
JOIN media_asset_copies copy ON copy.media_asset_id = asset.id
WHERE copy.id = sqlc.arg('copy_id')
  AND copy.store = sqlc.arg('store_name')
FOR UPDATE OF asset, copy;

-- S3 の置き場は、PUT の前に pending のコピー行を commit する。コピー行は論理行を必要とするので、
-- 初回の公開だけは論理行をここで作る。物理パスはコピー行だけが持つ。
-- name: InsertMediaAssetForPendingCopy :one
INSERT INTO media_assets (recording_id, kind, profile, size_bytes, derived_generation, source_sha256)
VALUES (
    sqlc.arg('recording_id'), sqlc.arg('kind'), sqlc.narg('profile'),
    sqlc.arg('size_bytes'), sqlc.arg('derived_generation'), sqlc.narg('source_sha256')
)
ON CONFLICT (recording_id, kind, profile) DO NOTHING
RETURNING id;

-- name: GetMediaAssetIDForPendingCopy :one
SELECT id FROM media_assets
WHERE recording_id = sqlc.arg('recording_id')
  AND kind = sqlc.arg('kind')
  AND profile IS NOT DISTINCT FROM sqlc.narg('profile')::text;

-- name: LockMediaAssetForPendingCopy :one
SELECT id FROM media_assets
WHERE id = sqlc.arg('media_asset_id')
FOR UPDATE;

-- 回収済みの世代も数える。回収した key の世代を別の出力へ割り当て直さないためである。
-- name: GetMaxMediaAssetCopyGeneration :one
SELECT COALESCE(MAX(generation), -1)::bigint AS max_generation
FROM media_asset_copies
WHERE media_asset_id = sqlc.arg('media_asset_id');

-- 同じ key の行が既にあれば何もしない。呼び出し側が GetMediaAssetCopyByPath で、同じ論理資産・
-- 同じ世代の pending かを確かめる。
-- name: InsertPendingMediaAssetCopy :execrows
INSERT INTO media_asset_copies (media_asset_id, store, rel_path, generation, state)
VALUES (sqlc.arg('media_asset_id'), sqlc.arg('store'), sqlc.arg('rel_path'), sqlc.arg('generation'), 'pending')
ON CONFLICT (store, rel_path) DO NOTHING;

-- name: GetMediaAssetCopyByPath :one
SELECT id, media_asset_id, generation, state
FROM media_asset_copies
WHERE store = sqlc.arg('store') AND rel_path = sqlc.arg('rel_path') AND state <> 'deleted';

-- pending を active にする。generation は書き換えない。created_at は公開の時刻に更新する。
-- 旧世代を消す overlap の起点は、現行世代の最初のコピー行の created_at なので、
-- 予約した時刻のままだと encode の所要時間の分だけ猶予が短くなる。
-- name: ActivatePendingMediaAssetCopy :execrows
UPDATE media_asset_copies
SET state = 'active', created_at = now(), deleted_at = NULL
WHERE media_asset_id = sqlc.arg('media_asset_id')
  AND store = sqlc.arg('store')
  AND rel_path = sqlc.arg('rel_path')
  AND generation = sqlc.arg('generation')
  AND state = 'pending';

-- 公開されないまま猶予を過ぎた派生物 pending。予約の時刻で数える。
-- name: ListAgedPendingMediaAssetCopies :many
SELECT copy.id AS copy_id, asset.id AS media_asset_id, asset.recording_id,
       copy.rel_path, asset.size_bytes, asset.kind, copy.generation
FROM media_asset_copies copy
JOIN media_assets asset ON asset.id = copy.media_asset_id
WHERE copy.store = sqlc.arg('store_name')
  AND copy.state = 'pending'
  AND asset.kind <> 'original'
  AND copy.created_at < sqlc.arg('created_before')::timestamptz
ORDER BY copy.id
LIMIT sqlc.arg('row_limit');

-- 回収する pending 行を、公開の activate と直列化するためにロックする。
-- 公開が先に active にしていれば 0 行になり、回収は何も消さない。
-- name: LockAgedPendingMediaAssetCopy :one
SELECT copy.media_asset_id
FROM media_asset_copies copy
JOIN media_assets asset ON asset.id = copy.media_asset_id
WHERE copy.id = sqlc.arg('copy_id')
  AND copy.store = sqlc.arg('store_name')
  AND copy.state = 'pending'
  AND copy.created_at < sqlc.arg('created_before')::timestamptz
FOR UPDATE OF asset, copy;

-- 生成は未使用の世代を予約する。別コピーと世代を共有する予約は、
-- 進捗を残す前に止まった転送も含め、所有記録の無いキーを保護する。
-- name: PendingMediaAssetCopyHasTransferEvidence :one
SELECT (EXISTS (
    SELECT 1
    FROM media_asset_copies c
    JOIN media_asset_copies sibling
      ON sibling.media_asset_id = c.media_asset_id AND sibling.generation = c.generation AND sibling.id <> c.id
    WHERE c.id = sqlc.arg('copy_id')
) OR EXISTS (
    SELECT 1 FROM media_asset_copy_transfer_progress WHERE copy_id = sqlc.arg('copy_id')
) OR EXISTS (
    SELECT 1 FROM media_asset_transfer_attempts WHERE copy_id = sqlc.arg('copy_id')
) OR EXISTS (
    SELECT 1 FROM media_asset_transfer_objects WHERE copy_id = sqlc.arg('copy_id')
))::boolean AS has_evidence;

-- name: MarkPendingMediaAssetCopyDeleted :execrows
UPDATE media_asset_copies
SET state = 'deleted', deleted_at = COALESCE(deleted_at, now())
WHERE id = sqlc.arg('copy_id')
  AND store = sqlc.arg('store_name')
  AND state = 'pending';

-- name: StoreHasMediaAssetCopies :one
SELECT EXISTS (SELECT 1 FROM media_asset_copies WHERE store = sqlc.arg('store'));

-- A worker must not start while any migrated row still lacks its physical store.
-- name: CountUnassignedStorageRows :one
SELECT
    (SELECT count(*) FROM media_assets a WHERE NOT EXISTS (
        SELECT 1 FROM media_asset_copies c WHERE c.media_asset_id = a.id
    ))
  + (SELECT count(*) FROM circuit_breakers WHERE scope = '' AND name = 'delete_reconcile') AS count;
