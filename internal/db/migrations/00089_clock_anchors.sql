-- +goose Up
-- 放送時刻のアンカーと先頭の映像 PTS を原本の検査で採る（issue #2728）。どちらも原本を
-- 消すと採り直せない生の観測値で、行の存在は「観測した」だけを意味する。採れなかった
-- ことは行にしない。
CREATE TABLE media_asset_clock_anchors (
    media_asset_id      bigint PRIMARY KEY REFERENCES media_assets(id),
    jst_time            timestamptz NOT NULL,
    pcr_base            bigint NOT NULL CHECK (pcr_base >= 0 AND pcr_base < 8589934592),
    elapsed_ms          bigint NOT NULL CHECK (elapsed_ms >= 0),
    pcr_invalid_at_byte bigint CHECK (pcr_invalid_at_byte >= 0)
);

COMMENT ON TABLE media_asset_clock_anchors IS 'MediaAssetClockAnchor は原本の TOT の JST_time と PCR を組にした 1 点の観測値。放送時刻は読むときに jst_time + (位置の elapsed_ms - elapsed_ms) で導出する。';
COMMENT ON COLUMN media_asset_clock_anchors.jst_time IS 'TOT の JST_time を日本標準時（+09:00）として解釈した絶対時刻';
COMMENT ON COLUMN media_asset_clock_anchors.pcr_base IS 'jst_time と組にした PCR base の生の 33 ビット';
COMMENT ON COLUMN media_asset_clock_anchors.elapsed_ms IS '同じ時点の、最初の PCR からの経過時間';
COMMENT ON COLUMN media_asset_clock_anchors.pcr_invalid_at_byte IS 'アンカーの後に PCR の時計が無効になった位置。NULL なら最後まで有効';

CREATE TABLE media_asset_video_starts (
    media_asset_id bigint PRIMARY KEY REFERENCES media_assets(id),
    start_pts      bigint NOT NULL CHECK (start_pts >= 0 AND start_pts < 8589934592)
);

COMMENT ON TABLE media_asset_video_starts IS 'MediaAssetVideoStart は原本で最初に現れた映像 PES の PTS（生の 33 ビット、90kHz）。';

-- 検査の版。TS の検査は版 2 からアンカーと先頭 PTS を採る。古い版の完了は
-- current_inspected_originals に入らないので、原本が残っていれば定期の reconcile が
-- 読み直し、until_encoded の削除は読み直しが済むまで待つ。drop summary が読む
-- current_ts_scanned_originals は版を見ない（原本を消した録画の統計を残す）。
ALTER TABLE media_asset_inspections
    ADD COLUMN inspector_version integer NOT NULL DEFAULT 1 CHECK (inspector_version > 0);
-- 既定値は既存の行を版 1 で埋めるためだけに使う。残すと、版を書かない INSERT（旧バイナリを
-- 含む）が黙って古い版の完了になり、原本を読み直し続けて until_encoded の削除も止まる。
ALTER TABLE media_asset_inspections ALTER COLUMN inspector_version DROP DEFAULT;

-- 'ts' の必要版は store.TSInspectionVersion と一致させる。
CREATE OR REPLACE VIEW current_inspected_originals AS
 SELECT id AS media_asset_id
   FROM media_assets a
  WHERE ((kind = 'original'::text) AND (size_bytes = ( SELECT s.scanned_size_bytes
           FROM media_asset_inspections s
          WHERE ((s.media_asset_id = a.id) AND (s.content_revision = a.content_revision)
            AND (s.inspector_version >= CASE s.inspector WHEN 'ts'::text THEN 2 ELSE 1 END)))));

COMMENT ON VIEW current_inspected_originals IS '現在の内容のリビジョンとサイズに一致し、必要な版の検査の完了を持つ原本を表す。';

-- +goose Down
CREATE OR REPLACE VIEW current_inspected_originals AS
 SELECT id AS media_asset_id
   FROM media_assets a
  WHERE ((kind = 'original'::text) AND (size_bytes = ( SELECT s.scanned_size_bytes
           FROM media_asset_inspections s
          WHERE ((s.media_asset_id = a.id) AND (s.content_revision = a.content_revision)))));
COMMENT ON VIEW current_inspected_originals IS '現在の内容のリビジョンとサイズに一致する検査の完了を持つ原本を表す。inspector を問わない。';
ALTER TABLE media_asset_inspections DROP COLUMN inspector_version;
DROP TABLE media_asset_video_starts;
DROP TABLE media_asset_clock_anchors;
