-- +goose Up

-- 字幕（WebVTT）を media_assets の独立した kind 'subtitle' で表す。これまでは encoded の rel_path から
-- 隣の .vtt を推測していた。profile は元の encoded と同じ値を持つので、encoded と同じく NOT NULL である。
-- derived_generation は元の encoded の derived_generation と同じ値で公開する。世代が一致する encoded が
-- ある字幕だけが現行である。
ALTER TABLE media_assets DROP CONSTRAINT media_assets_kind_check;
ALTER TABLE media_assets ADD CONSTRAINT media_assets_kind_check
    CHECK (kind = ANY (ARRAY['original', 'encoded', 'thumbnail', 'seek_tiles', 'thumb_sm', 'thumb_xs', 'subtitle']));
ALTER TABLE media_assets DROP CONSTRAINT media_assets_check;
ALTER TABLE media_assets ADD CONSTRAINT media_assets_check
    CHECK ((kind = ANY (ARRAY['encoded', 'subtitle'])) = (profile IS NOT NULL));

-- obsolete_subtitle_assets は、元の encoded が無くなった字幕（削除 reconcile が消す）である。
-- encoded が新しい世代で公開されて字幕が付かなかった場合と、encoded のコピーがすべて削除された場合がある。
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
COMMENT ON VIEW obsolete_subtitle_assets IS
    'obsolete_subtitle_assets は、元の encoded が無くなった字幕を表す。encoded がより新しい世代で公開されたか、encoded の未削除のコピーが 1 つも無い。';

-- current_subtitle_assets は、同じ録画・profile の encoded と世代が一致する現行の字幕である。配信と一覧が共有する。
-- コピーが読めるかは読み手が別に確かめる。
CREATE VIEW current_subtitle_assets AS
SELECT s.id, s.recording_id, s.profile
FROM media_assets s
JOIN media_assets e
  ON e.recording_id = s.recording_id AND e.kind = 'encoded' AND e.profile = s.profile
 AND e.derived_generation = s.derived_generation
WHERE s.kind = 'subtitle';
COMMENT ON VIEW current_subtitle_assets IS
    'current_subtitle_assets は、同じ録画・profile の encoded と世代が一致する現行の字幕を表す。';

-- subtitle_sidecar_backfill は、隣の .vtt をまだ調べていない encoded のコピーである。行の存在が「未確認」を表す。
-- 削除 reconcile が置き場を Head し、.vtt があれば字幕の行を作ってから、この行を消す。
CREATE TABLE subtitle_sidecar_backfill (
    media_asset_copy_id bigint PRIMARY KEY REFERENCES media_asset_copies (id) ON DELETE CASCADE
);
INSERT INTO subtitle_sidecar_backfill (media_asset_copy_id)
SELECT c.id
FROM media_asset_copies c
JOIN media_assets a ON a.id = c.media_asset_id
WHERE a.kind = 'encoded' AND c.state IN ('active', 'deleting');

-- +goose Down
DROP TABLE subtitle_sidecar_backfill;
DROP VIEW current_subtitle_assets;
DROP VIEW obsolete_subtitle_assets;
-- 字幕の行は残せないので消す。置き場の .vtt は残るが、巻き戻した版が読むのは encoded の隣にあるものだけで、
-- 転送で別のキーになった字幕は読まれない。
DELETE FROM missing_media_assets WHERE media_asset_copy_id IN (
    SELECT c.id FROM media_asset_copies c JOIN media_assets a ON a.id = c.media_asset_id WHERE a.kind = 'subtitle');
DELETE FROM media_asset_copies WHERE media_asset_id IN (SELECT id FROM media_assets WHERE kind = 'subtitle');
DELETE FROM media_assets WHERE kind = 'subtitle';
ALTER TABLE media_assets DROP CONSTRAINT media_assets_check;
ALTER TABLE media_assets ADD CONSTRAINT media_assets_check CHECK ((kind = 'encoded') = (profile IS NOT NULL));
ALTER TABLE media_assets DROP CONSTRAINT media_assets_kind_check;
ALTER TABLE media_assets ADD CONSTRAINT media_assets_kind_check
    CHECK (kind = ANY (ARRAY['original', 'encoded', 'thumbnail', 'seek_tiles', 'thumb_sm', 'thumb_xs']));
