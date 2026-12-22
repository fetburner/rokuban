-- +goose Up

-- 字幕の kind 'subtitle' と、その削除・取り込みに使う view と表。Postgres の最終形
-- （internal/db/migrations/00087_subtitle_assets.sql）に揃える。
-- (kind = 'encoded') = (profile IS NOT NULL) の CHECK は 00008 で無名に書いたので、MySQL が付けた名前
-- media_assets_chk_2 を落とす。
ALTER TABLE media_assets DROP CHECK media_assets_kind_check,
    DROP CHECK media_assets_chk_2,
    ADD CONSTRAINT media_assets_kind_check CHECK (kind IN ('original', 'encoded', 'thumbnail', 'seek_tiles', 'thumb_sm', 'thumb_xs', 'subtitle')),
    ADD CONSTRAINT media_assets_profile_check CHECK ((kind IN ('encoded', 'subtitle')) = (profile IS NOT NULL));

CREATE VIEW obsolete_subtitle_assets AS
SELECT s.id AS asset_id, s.recording_id
FROM media_assets s
JOIN media_assets e
  ON e.recording_id = s.recording_id AND e.kind = 'encoded' AND e.profile = s.profile
WHERE s.kind = 'subtitle'
  AND (
      e.derived_generation > s.derived_generation
      OR NOT EXISTS (
          SELECT 1 FROM media_asset_copies c
          WHERE c.media_asset_id = e.id AND c.state <> 'deleted'
      )
  );

-- current_subtitle_assets は、同じ録画・profile の encoded と世代が一致する現行の字幕である。配信と一覧が共有する。
-- コピーが読めるかは読み手が別に確かめる。
CREATE VIEW current_subtitle_assets AS
SELECT s.id, s.recording_id, s.profile
FROM media_assets s
JOIN media_assets e
  ON e.recording_id = s.recording_id AND e.kind = 'encoded' AND e.profile = s.profile
 AND e.derived_generation = s.derived_generation
WHERE s.kind = 'subtitle';

CREATE TABLE subtitle_sidecar_backfill (
    media_asset_copy_id BIGINT NOT NULL,
    PRIMARY KEY (media_asset_copy_id),
    FOREIGN KEY (media_asset_copy_id) REFERENCES media_asset_copies(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARACTER SET=utf8mb4 COLLATE=utf8mb4_0900_as_cs;

INSERT INTO subtitle_sidecar_backfill (media_asset_copy_id)
SELECT c.id
FROM media_asset_copies c
JOIN media_assets a ON a.id = c.media_asset_id
WHERE a.kind = 'encoded' AND c.state IN ('active', 'deleting');

-- +goose Down
DROP TABLE subtitle_sidecar_backfill;
DROP VIEW current_subtitle_assets;
DROP VIEW obsolete_subtitle_assets;
DELETE FROM missing_media_assets WHERE media_asset_copy_id IN (
    SELECT c.id FROM media_asset_copies c JOIN media_assets a ON a.id = c.media_asset_id WHERE a.kind = 'subtitle');
DELETE FROM media_asset_copies WHERE media_asset_id IN (SELECT id FROM media_assets WHERE kind = 'subtitle');
DELETE FROM media_assets WHERE kind = 'subtitle';
ALTER TABLE media_assets DROP CHECK media_assets_profile_check,
    DROP CHECK media_assets_kind_check,
    ADD CONSTRAINT media_assets_chk_2 CHECK ((kind = 'encoded') = (profile IS NOT NULL)),
    ADD CONSTRAINT media_assets_kind_check CHECK (kind IN ('original', 'encoded', 'thumbnail', 'seek_tiles', 'thumb_sm', 'thumb_xs'));
