-- thumbnail の desired（active original）− observed（active thumbnail）を
-- 埋める候補。全件パスと recording_id を絞った即時パスが同じ述語を使う。
--
-- missing_media_assets に載っている原本は delete_reconcile が実体無しを確認した
-- ものなので、ファイルが戻るまで定期パスからは除外する。マーカーが stale に
-- なった場合は delete_reconcile が消し、次のパスで再び候補になる。
-- 既存のサムネイルは実体の有無を見ず active なら有ると数える（実体無しの派生物を
-- 自動の作り直しの根拠にしない）。
-- name: ListMissingThumbnailRecordings :many
SELECT o.recording_id
FROM media_assets o
JOIN LATERAL active_present_media_asset_copies(o.id, sqlc.narg('original_store')::text) original_copy ON true
JOIN recordings r ON r.id = o.recording_id
WHERE o.recording_id > sqlc.arg('after_recording_id')::bigint
  AND (sqlc.narg('recording_id')::bigint IS NULL OR o.recording_id = sqlc.narg('recording_id')::bigint)
  AND o.kind = 'original'
  AND r.deleted_at IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM media_assets t
    WHERE t.recording_id = o.recording_id
      AND t.kind = 'thumbnail'
      AND EXISTS (
          SELECT 1 FROM active_media_asset_copies(t.id, NULL) copy
          WHERE copy.store = sqlc.arg('derived_store')::text OR copy.store = ANY(sqlc.narg('staging_stores')::text[])
      )
  )
ORDER BY o.recording_id
LIMIT sqlc.arg('row_limit');

-- thumbnail が既にあり、CM 検出またはユーザー所有のチャプターがある録画のうち、
-- CM 判定により位置を選び直す候補窓。SQL は候補を窓に収めるだけで、区間内外の
-- 判定は chapters.Derive を通す Go の thumbnailNeedsReselect に任せる。
-- ThumbnailWorker も after_recording_id = id-1, row_limit = 1 で同じクエリを引き、
-- reconcile が投入しワーカーが skip する往復の入口を 1 本にしている。
-- 入力は active かつ missing_media_assets に無いものだけを返す。cut 版の尺と
-- UnmapMs 用区間は media_asset_cuts.keep_ranges の凍結値から作り、ffprobe は呼ばない。
-- name: ListThumbnailReselectCandidates :many
WITH planning AS (
    SELECT
        r.id AS recording_id,
        (r.deleted_at IS NOT NULL)::boolean AS trashed,
        r.program_duration_ms,
        EXISTS (SELECT 1 FROM recording_cm_detections d WHERE d.recording_id = r.id) AS detected,
        EXISTS (SELECT 1 FROM recording_chapter_ownership o WHERE o.recording_id = r.id) AS owned,
        COALESCE((
            SELECT jsonb_agg(jsonb_build_object('startMs', lower(cr.cm_range), 'endMs', upper(cr.cm_range))
                             ORDER BY lower(cr.cm_range))
            FROM recording_cm_detections d
            CROSS JOIN LATERAL unnest(d.cm_ranges) AS cr(cm_range)
            WHERE d.recording_id = r.id
        ), '[]'::jsonb)::jsonb AS cm_ranges,
        COALESCE((
            SELECT jsonb_agg(jsonb_build_object('startMs', lower(s.span), 'endMs', upper(s.span),
                                                'label', s.label, 'cut', s.cut)
                             ORDER BY lower(s.span))
            FROM recording_chapter_spans s
            WHERE s.recording_id = r.id
        ), '[]'::jsonb)::jsonb AS user_spans,
        COALESCE(original.id, 0)::bigint AS original_media_asset_id,
        COALESCE(original.store, '')::text AS original_store,
        COALESCE(original.rel_path, '')::text AS original_rel_path,
        COALESCE(encoded.assets, '[]'::jsonb)::jsonb AS encoded_assets,
        thumbnail.id AS thumbnail_media_asset_id,
        thumbnail.rel_path AS thumbnail_rel_path,
        thumbnail.store AS thumbnail_store,
        thumbnail.derived_generation AS thumbnail_generation,
        thumbnail.seek_ms
    FROM recordings r
    LEFT JOIN LATERAL (
        SELECT a.id, copy.rel_path, copy.store
        FROM media_assets a
        JOIN LATERAL active_present_media_asset_copies(a.id, sqlc.narg('original_store')::text) copy ON true
        WHERE a.recording_id = r.id
          AND a.kind = 'original'
        LIMIT 1
    ) original ON true
    LEFT JOIN LATERAL (
        SELECT jsonb_agg(
            jsonb_build_object(
                'mediaAssetId', a.id,
                'store', copy.store,
                'profile', a.profile,
                'relPath', copy.rel_path,
                'cut', c.media_asset_id IS NOT NULL,
                'keepRanges', COALESCE(frozen.ranges, '[]'::jsonb)
            ) ORDER BY a.profile
        ) AS assets
        FROM media_assets a
        JOIN LATERAL (
            SELECT present.store, present.rel_path
            FROM active_present_media_asset_copies(a.id, NULL) present
            WHERE present.store = sqlc.arg('derived_store')::text
               OR present.store = ANY(sqlc.narg('encoded_staging_stores')::text[])
            ORDER BY (present.store = sqlc.arg('derived_store')::text), present.store
            LIMIT 1
        ) copy ON true
        LEFT JOIN media_asset_cuts c ON c.media_asset_id = a.id
        LEFT JOIN LATERAL (
            SELECT jsonb_agg(jsonb_build_object('startMs', lower(k), 'endMs', upper(k))
                             ORDER BY lower(k)) AS ranges
            FROM unnest(c.keep_ranges) AS k
        ) frozen ON true
        WHERE a.recording_id = r.id
          AND a.kind = 'encoded'
    ) encoded ON true
    LEFT JOIN LATERAL (
        SELECT a.id, copy.rel_path, copy.store, a.derived_generation, thumbnail_seek.seek_ms
        FROM media_assets a
        JOIN LATERAL preferred_readable_media_asset_copy(
            a.id,
            sqlc.arg('derived_store')::text,
            array_prepend(sqlc.arg('derived_store')::text, sqlc.narg('staging_stores')::text[])
        ) copy ON true
        LEFT JOIN media_asset_thumbnail_seeks thumbnail_seek ON thumbnail_seek.media_asset_id = a.id
        WHERE a.recording_id = r.id
          AND a.kind = 'thumbnail'
        LIMIT 1
    ) thumbnail ON true
    WHERE r.purged_at IS NULL
      AND (sqlc.narg('recording_id')::bigint IS NULL OR r.id = sqlc.narg('recording_id')::bigint)
)
SELECT *
FROM planning
WHERE recording_id > sqlc.arg('after_recording_id')::bigint
  AND NOT trashed
  AND thumbnail_media_asset_id IS NOT NULL
  AND (detected OR owned)
ORDER BY recording_id
LIMIT sqlc.arg('row_limit');


-- seek_tiles の desired（active original）− observed（active seek_tiles）を
-- 定期的に埋めるための候補。poster と同じ形（同じ窓・同じ missing_media_assets の
-- 除外）だが、再開位置は呼び出し側が種類ごとに別に持つ。
-- name: ListMissingSeekTilesRecordings :many
SELECT o.recording_id
FROM media_assets o
JOIN LATERAL active_present_media_asset_copies(o.id, sqlc.narg('original_store')::text) original_copy ON true
JOIN recordings r ON r.id = o.recording_id
WHERE o.recording_id > sqlc.arg('after_recording_id')::bigint
  AND (sqlc.narg('recording_id')::bigint IS NULL OR o.recording_id = sqlc.narg('recording_id')::bigint)
  AND o.kind = 'original'
  AND r.deleted_at IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM media_assets s
    WHERE s.recording_id = o.recording_id
      AND s.kind = 'seek_tiles'
      AND EXISTS (
          SELECT 1 FROM active_media_asset_copies(s.id, NULL) copy
          WHERE copy.store = sqlc.arg('derived_store')::text OR copy.store = ANY(sqlc.narg('staging_stores')::text[])
      )
  )
ORDER BY o.recording_id
LIMIT sqlc.arg('row_limit');

-- 小さい版の thumb_sm と thumb_xs のどちらかが無い（または本体の現行の世代と同じコマでない）録画を返す。
-- 候補は読める本体サムネイルを持つ録画。1 つのジョブが両方を作るので、どちらが欠けても同じ候補になる。
-- 本体のコピーは FS の置き場を優先して 1 件選び、入力の置き場（input_store）と rel_path にする。
-- 投入先（store）は、本体のコピーが FS ならその置き場、そうでなければ原本のコピーがある FS の置き場である。
-- どちらも無い録画は候補にしない（FS の置き場が無い構成では小さいサムネイルを作らない）。
-- source_generation は本体の現行の世代。
-- name: ListMissingSmallThumbnailRecordings :many
SELECT t.recording_id, body.rel_path, t.derived_generation AS source_generation,
       body.store AS input_store,
       CASE WHEN body.store = ANY(sqlc.arg('fs_stores')::text[]) THEN body.store ELSE orig.store END::text AS store
FROM media_assets t
JOIN recordings r ON r.id = t.recording_id
JOIN LATERAL (
    SELECT copy.store, copy.rel_path
    FROM active_media_asset_copies(t.id, NULL) copy
    WHERE copy.store = sqlc.arg('derived_store')::text OR copy.store = ANY(sqlc.narg('staging_stores')::text[])
    ORDER BY (copy.store = ANY(sqlc.arg('fs_stores')::text[])) DESC, copy.store
    LIMIT 1
) body ON true
LEFT JOIN LATERAL (
    SELECT copy.store
    FROM media_assets o
    JOIN LATERAL active_media_asset_copies(o.id, NULL) copy ON true
    WHERE o.recording_id = t.recording_id
      AND o.kind = 'original'
      AND copy.store = ANY(sqlc.arg('fs_stores')::text[])
    ORDER BY copy.store
    LIMIT 1
) orig ON true
WHERE t.recording_id > sqlc.arg('after_recording_id')::bigint
  AND (sqlc.narg('recording_id')::bigint IS NULL OR t.recording_id = sqlc.narg('recording_id')::bigint)
  AND t.kind = 'thumbnail'
  AND r.deleted_at IS NULL
  AND (body.store = ANY(sqlc.arg('fs_stores')::text[]) OR orig.store IS NOT NULL)
  -- 小さい版の kind の一覧。MySQL 版（mysqlstore の ListMissingSmallThumbnailRecordings）の IN の並びと件数（< 2）と揃える。
  AND EXISTS (
    SELECT 1 FROM unnest(ARRAY['thumb_sm', 'thumb_xs']::text[]) want(kind)
    WHERE NOT EXISTS (
      SELECT 1 FROM media_assets s
      JOIN media_asset_thumb_sm_sources src ON src.media_asset_id = s.id
      WHERE s.recording_id = t.recording_id
        AND s.kind = want.kind
        AND src.source_generation = t.derived_generation
        AND EXISTS (
            SELECT 1 FROM active_media_asset_copies(s.id, NULL) copy
            WHERE copy.store = sqlc.arg('derived_store')::text OR copy.store = ANY(sqlc.narg('staging_stores')::text[])
        )
    )
  )
ORDER BY t.recording_id
LIMIT sqlc.arg('row_limit');
