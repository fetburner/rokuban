-- ストレージ観測の射影（issue #238 M7-5）。
--
-- storage_sync は tuner_sync / epg_services と同じ**使い捨てプロジェクション**で、
-- 真実は常にファイルシステム側にある。ただし tuner_sync とは全量置き換えの
-- 組み立て方が違う: tuner_sync は mirakc への 1 回の HTTP 呼び出しで「今回観測
-- できた全量」が初めて分かる（呼び出しが失敗/空だと全量が不明になるので、
-- クロックスキュー対策の sweep mark 方式で「今回観測した集合の外側だけ消す」
-- 必要があった）。一方 storage_sync の対象集合（'media' と、設定されていれば
-- 'scratch'）は config を読むだけで呼び出し前に確定するので、mark 方式は不要 ---
-- 「今回の対象集合」をそのまま DeleteStorageSyncExcept に渡して単純に差集合を
-- 消せる。対象集合から root が外れたケースだけを掃除する（worker ロールは空の
-- scratch_dir では起動しないので、本番で 'scratch' が外れる経路は今は無い）。

-- name: UpsertStorageSync :exec
INSERT INTO storage_sync (
    store, root, path, total_bytes, used_bytes, available_bytes, observed_at
) VALUES ($1, $2, $3, $4, $5, $6, now())
ON CONFLICT (store, root) DO UPDATE SET
    path            = EXCLUDED.path,
    total_bytes     = EXCLUDED.total_bytes,
    used_bytes      = EXCLUDED.used_bytes,
    available_bytes = EXCLUDED.available_bytes,
    observed_at     = now();

-- 現在の config が要求する root 集合の外側を消す（config 変更で root が減った
-- ときの掃除）。$1 は config だけから決まる root 名の集合で、今回の statfs の
-- 成功/失敗には関わらない --- 統計に失敗した root もこの集合には残ったままなので
-- ここで消えない。statfs 失敗時に古い観測行を残して observed_at だけを陳腐化
-- させる（「最後にいつ観測できたか」が UI から見える鮮度情報になる）のは、
-- この DELETE の後で UpsertStorageSync を呼ばないだけで実現している
-- （storage.go の StorageSyncWorker.Work 参照）。
-- name: DeleteStorageSyncExcept :exec
DELETE FROM storage_sync
WHERE store = sqlc.arg('store') AND NOT (root = ANY(sqlc.arg('roots')::text[]));

-- name: ListStorageSync :many
SELECT * FROM storage_sync WHERE store = $1
ORDER BY root;

-- api ロールの設定には、マウントした FS 置き場が無いことがある。
-- 置き場で絞れないときは、全置き場の行を見せる。
-- name: ListAllStorageSync :many
SELECT * FROM storage_sync ORDER BY store, root;

-- 原本の root を観測した置き場ごとに、観測の後にその置き場へ書いた量と消した量の差を返す
-- （満杯見込みが止まった観測を補う読み取り。store.StorageWritesSinceObservation に規約）。
-- 観測と同じ時刻の行は観測に入っているので数えない。どちらも DB の now() で書いた時刻である。
-- 置き場名が NULL なら全置き場を返す。
-- name: ListStorageWritesSinceObservation :many
SELECT s.store,
       s.observed_at,
       (COALESCE(SUM(a.size_bytes) FILTER (WHERE c.created_at > s.observed_at AND c.state <> 'pending'), 0)
        - COALESCE(SUM(a.size_bytes) FILTER (WHERE c.deleted_at > s.observed_at), 0))::bigint AS net_bytes
FROM storage_sync s
LEFT JOIN media_asset_copies c
    ON c.store = s.store
   AND (c.created_at > s.observed_at OR c.deleted_at > s.observed_at)
LEFT JOIN media_assets a ON a.id = c.media_asset_id
WHERE s.root = 'media'
  AND (sqlc.narg('store_name')::text IS NULL OR s.store = sqlc.narg('store_name'))
GROUP BY s.store, s.observed_at
ORDER BY s.store;
