-- +goose Up
-- 放送時刻のアンカーと先頭の映像 PTS を原本の検査で採る（issue #2728）。形は
-- PostgreSQL の 00089_clock_anchors と同じである。
-- jst_time は TOT の JST_time を日本標準時として解釈した絶対時刻で、値は UTC で入る。
CREATE TABLE media_asset_clock_anchors (
    media_asset_id BIGINT NOT NULL PRIMARY KEY,
    jst_time DATETIME(6) NOT NULL,
    pcr_base BIGINT NOT NULL CHECK (pcr_base >= 0 AND pcr_base < 8589934592),
    elapsed_ms BIGINT NOT NULL CHECK (elapsed_ms >= 0),
    pcr_invalid_at_byte BIGINT CHECK (pcr_invalid_at_byte >= 0),
    FOREIGN KEY (media_asset_id) REFERENCES media_assets(id)
) ENGINE=InnoDB DEFAULT CHARACTER SET=utf8mb4 COLLATE=utf8mb4_0900_as_cs;

CREATE TABLE media_asset_video_starts (
    media_asset_id BIGINT NOT NULL PRIMARY KEY,
    start_pts BIGINT NOT NULL CHECK (start_pts >= 0 AND start_pts < 8589934592),
    FOREIGN KEY (media_asset_id) REFERENCES media_assets(id)
) ENGINE=InnoDB DEFAULT CHARACTER SET=utf8mb4 COLLATE=utf8mb4_0900_as_cs;

-- 検査の版。古い版の完了は読み直しの対象になり、until_encoded の削除は読み直しを待つ。
ALTER TABLE media_asset_inspections
    ADD COLUMN inspector_version INT NOT NULL DEFAULT 1,
    ADD CONSTRAINT media_asset_inspections_inspector_version_check CHECK (inspector_version > 0);
-- 既定値は既存の行を版 1 で埋めるためだけに使う（理由は PostgreSQL の 00089 と同じ）。
ALTER TABLE media_asset_inspections ALTER COLUMN inspector_version DROP DEFAULT;

-- 'ts' の必要版は store.TSInspectionVersion と一致させる。
CREATE OR REPLACE VIEW current_inspected_originals AS
SELECT a.id AS media_asset_id
FROM media_assets a
WHERE a.kind = 'original' AND a.size_bytes = (
    SELECT s.scanned_size_bytes
    FROM media_asset_inspections s
    WHERE s.media_asset_id = a.id AND s.content_revision = a.content_revision
      AND s.inspector_version >= CASE s.inspector WHEN 'ts' THEN 2 ELSE 1 END
);

-- +goose Down
CREATE OR REPLACE VIEW current_inspected_originals AS
SELECT a.id AS media_asset_id
FROM media_assets a
WHERE a.kind = 'original' AND a.size_bytes = (
    SELECT s.scanned_size_bytes
    FROM media_asset_inspections s
    WHERE s.media_asset_id = a.id AND s.content_revision = a.content_revision
);
ALTER TABLE media_asset_inspections DROP CHECK media_asset_inspections_inspector_version_check;
ALTER TABLE media_asset_inspections DROP COLUMN inspector_version;
DROP TABLE media_asset_video_starts;
DROP TABLE media_asset_clock_anchors;
