-- +goose Up
-- 検査の完了は、形式に依存しない 1 行として media_asset_inspections に記録する。
-- 既存の行は TS の検査なので inspector を 'ts' で埋める。詳細（drop_stats /
-- drop_positions）は TS adapter のままで、この表は完了だけを持つ。
ALTER TABLE media_asset_ts_scans RENAME TO media_asset_inspections;
ALTER TABLE media_asset_inspections RENAME CONSTRAINT media_asset_ts_scans_pkey TO media_asset_inspections_pkey;
ALTER TABLE media_asset_inspections RENAME CONSTRAINT media_asset_ts_scans_media_asset_id_fkey TO media_asset_inspections_media_asset_id_fkey;
ALTER TABLE media_asset_inspections RENAME CONSTRAINT media_asset_ts_scans_scanned_size_bytes_check TO media_asset_inspections_scanned_size_bytes_check;
ALTER TABLE media_asset_inspections ADD COLUMN inspector text NOT NULL DEFAULT 'ts';
ALTER TABLE media_asset_inspections ALTER COLUMN inspector DROP DEFAULT;
ALTER TABLE media_asset_inspections ADD CONSTRAINT media_asset_inspections_inspector_check CHECK (inspector <> '');

-- 検査の完了だけを表す述語。削除可否と候補選択は inspector を問わない。形式は
-- ingest が供給元の content.type で確定し、inspector は自分の形式として検査できた
-- ときだけ記録を書く。
CREATE VIEW current_inspected_originals AS
 SELECT id AS media_asset_id
   FROM media_assets a
  WHERE ((kind = 'original'::text) AND (size_bytes = ( SELECT s.scanned_size_bytes
           FROM media_asset_inspections s
          WHERE ((s.media_asset_id = a.id) AND (s.content_revision = a.content_revision)))));

-- drop summary は TS の詳細を表示するので、TS の inspector の記録だけを現在とみなす。
CREATE OR REPLACE VIEW current_ts_scanned_originals AS
 SELECT id AS media_asset_id
   FROM media_assets a
  WHERE ((kind = 'original'::text) AND (size_bytes = ( SELECT s.scanned_size_bytes
           FROM media_asset_inspections s
          WHERE ((s.media_asset_id = a.id) AND (s.content_revision = a.content_revision) AND (s.inspector = 'ts'::text)))));

-- 原本の削除は、現在の内容に一致する検査の完了だけを要求する。品質（ドロップ数）は
-- 削除の条件にしない。未対応・失敗・古い結果では行が無いので、削除されない。
-- +goose StatementBegin
CREATE OR REPLACE FUNCTION public.until_encoded_deletable_originals(desired_store text) RETURNS TABLE(asset_id bigint, recording_id bigint)
    LANGUAGE sql STABLE
    AS $$
SELECT a.id, a.recording_id
FROM media_assets a
JOIN recordings r ON r.id = a.recording_id
JOIN recording_processing_policy p ON p.recording_id = r.id
WHERE desired_store IS NOT NULL
  AND a.kind = 'original'
  AND p.keep_original = 'until_encoded'
  AND r.deleted_at IS NULL
  AND cardinality(p.encode_profiles) > 0
  AND NOT EXISTS (
      SELECT 1 FROM unsatisfied_encode_rebuilds q
      WHERE q.recording_id = r.id
  )
  AND EXISTS (
      SELECT 1 FROM current_inspected_originals s
      WHERE s.media_asset_id = a.id
  )
  AND NOT EXISTS (
      SELECT 1 FROM unencoded_desired_profiles u
      WHERE u.recording_id = r.id
  )
  AND NOT EXISTS (
      SELECT 1
      FROM unnest(p.encode_profiles) AS want(profile)
      WHERE NOT EXISTS (
          SELECT 1
          FROM media_assets e
          WHERE e.recording_id = r.id
            AND e.kind = 'encoded'
            AND e.profile = want.profile
            AND EXISTS (
                SELECT 1 FROM active_present_media_asset_copies(e.id, desired_store) copy
            )
      )
  )
  AND EXISTS (
      SELECT 1
      FROM media_assets thumbnail
      WHERE thumbnail.recording_id = r.id
        AND thumbnail.kind = 'thumbnail'
        AND EXISTS (
            SELECT 1 FROM active_present_media_asset_copies(thumbnail.id, desired_store) copy
        )
  )
  AND EXISTS (
      SELECT 1
      FROM media_assets seek_tiles
      WHERE seek_tiles.recording_id = r.id
        AND seek_tiles.kind = 'seek_tiles'
        AND EXISTS (
            SELECT 1 FROM active_present_media_asset_copies(seek_tiles.id, desired_store) copy
        )
  )
  AND (
      NOT p.cm_detect
      OR EXISTS (SELECT 1 FROM recording_cm_detections d WHERE d.recording_id = r.id)
      OR EXISTS (
          SELECT 1 FROM current_cm_attempts ca
          WHERE ca.recording_id = r.id
            AND ca.state = 'failed'
            AND ca.stage IS DISTINCT FROM 'adopt'
      )
  )
$$;
-- +goose StatementEnd

COMMENT ON VIEW public.current_inspected_originals IS '現在の内容のリビジョンとサイズに一致する検査の完了を持つ原本を表す。inspector を問わない。';

-- +goose Down
-- 旧スキーマは TS の検査しか持てないので、他の inspector の行は捨てる（再検査で戻る）。
DELETE FROM media_asset_inspections WHERE inspector <> 'ts';
CREATE OR REPLACE VIEW current_ts_scanned_originals AS
 SELECT id AS media_asset_id
   FROM media_assets a
  WHERE ((kind = 'original'::text) AND (size_bytes = ( SELECT s.scanned_size_bytes
           FROM media_asset_inspections s
          WHERE ((s.media_asset_id = a.id) AND (s.content_revision = a.content_revision)))));
DROP VIEW current_inspected_originals;

-- +goose StatementBegin
CREATE OR REPLACE FUNCTION public.until_encoded_deletable_originals(desired_store text) RETURNS TABLE(asset_id bigint, recording_id bigint)
    LANGUAGE sql STABLE
    AS $$
SELECT a.id, a.recording_id
FROM media_assets a
JOIN recordings r ON r.id = a.recording_id
JOIN recording_processing_policy p ON p.recording_id = r.id
WHERE desired_store IS NOT NULL
  AND a.kind = 'original'
  AND p.keep_original = 'until_encoded'
  AND r.deleted_at IS NULL
  AND cardinality(p.encode_profiles) > 0
  AND NOT EXISTS (
      SELECT 1 FROM unsatisfied_encode_rebuilds q
      WHERE q.recording_id = r.id
  )
  AND EXISTS (
      SELECT 1 FROM current_ts_scanned_originals s
      WHERE s.media_asset_id = a.id
  )
  AND NOT EXISTS (
      SELECT 1 FROM unencoded_desired_profiles u
      WHERE u.recording_id = r.id
  )
  AND NOT EXISTS (
      SELECT 1
      FROM unnest(p.encode_profiles) AS want(profile)
      WHERE NOT EXISTS (
          SELECT 1
          FROM media_assets e
          WHERE e.recording_id = r.id
            AND e.kind = 'encoded'
            AND e.profile = want.profile
            AND EXISTS (
                SELECT 1 FROM active_present_media_asset_copies(e.id, desired_store) copy
            )
      )
  )
  AND EXISTS (
      SELECT 1
      FROM media_assets thumbnail
      WHERE thumbnail.recording_id = r.id
        AND thumbnail.kind = 'thumbnail'
        AND EXISTS (
            SELECT 1 FROM active_present_media_asset_copies(thumbnail.id, desired_store) copy
        )
  )
  AND EXISTS (
      SELECT 1
      FROM media_assets seek_tiles
      WHERE seek_tiles.recording_id = r.id
        AND seek_tiles.kind = 'seek_tiles'
        AND EXISTS (
            SELECT 1 FROM active_present_media_asset_copies(seek_tiles.id, desired_store) copy
        )
  )
  AND (
      NOT p.cm_detect
      OR EXISTS (SELECT 1 FROM recording_cm_detections d WHERE d.recording_id = r.id)
      OR EXISTS (
          SELECT 1 FROM current_cm_attempts ca
          WHERE ca.recording_id = r.id
            AND ca.state = 'failed'
            AND ca.stage IS DISTINCT FROM 'adopt'
      )
  )
$$;
-- +goose StatementEnd

ALTER TABLE media_asset_inspections DROP CONSTRAINT media_asset_inspections_inspector_check;
ALTER TABLE media_asset_inspections DROP COLUMN inspector;
ALTER TABLE media_asset_inspections RENAME CONSTRAINT media_asset_inspections_pkey TO media_asset_ts_scans_pkey;
ALTER TABLE media_asset_inspections RENAME CONSTRAINT media_asset_inspections_media_asset_id_fkey TO media_asset_ts_scans_media_asset_id_fkey;
ALTER TABLE media_asset_inspections RENAME CONSTRAINT media_asset_inspections_scanned_size_bytes_check TO media_asset_ts_scans_scanned_size_bytes_check;
ALTER TABLE media_asset_inspections RENAME TO media_asset_ts_scans;
