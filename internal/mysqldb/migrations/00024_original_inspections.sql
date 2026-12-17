-- +goose Up
-- 検査の完了は、形式に依存しない 1 行として media_asset_inspections に記録する。
-- 既存の行は TS の検査なので inspector を 'ts' で埋める。詳細（drop_stats /
-- drop_positions）は TS adapter のままで、この表は完了だけを持つ。
RENAME TABLE media_asset_ts_scans TO media_asset_inspections;
ALTER TABLE media_asset_inspections ADD COLUMN inspector VARCHAR(32) NOT NULL DEFAULT 'ts' AFTER media_asset_id;
ALTER TABLE media_asset_inspections ALTER COLUMN inspector DROP DEFAULT;
ALTER TABLE media_asset_inspections ADD CONSTRAINT media_asset_inspections_inspector_check CHECK (inspector <> '');

-- 検査の完了だけを表す述語。削除可否と候補選択は inspector を問わない。どの形式の
-- inspector も、バイト列が自分の形式だと確かめてからでなければ記録を書かない。
CREATE VIEW current_inspected_originals AS
SELECT a.id AS media_asset_id
FROM media_assets a
WHERE a.kind = 'original' AND a.size_bytes = (
    SELECT s.scanned_size_bytes
    FROM media_asset_inspections s
    WHERE s.media_asset_id = a.id AND s.content_revision = a.content_revision
);

-- drop summary は TS の詳細を表示するので、TS の inspector の記録だけを現在とみなす。
CREATE OR REPLACE VIEW current_ts_scanned_originals AS
SELECT v.media_asset_id
FROM current_inspected_originals v
JOIN media_asset_inspections s ON s.media_asset_id = v.media_asset_id AND s.inspector = 'ts';

-- 旧名の読み手（catalog の文書と既存のクエリ）は TS の詳細だけを読む。
CREATE VIEW media_asset_ts_scans AS
SELECT media_asset_id, scanned_size_bytes, content_revision
FROM media_asset_inspections
WHERE inspector = 'ts';

-- +goose Down
DROP VIEW media_asset_ts_scans;
CREATE OR REPLACE VIEW current_ts_scanned_originals AS
SELECT a.id AS media_asset_id
FROM media_assets a
WHERE a.kind = 'original' AND a.size_bytes = (
    SELECT s.scanned_size_bytes
    FROM media_asset_inspections s
    WHERE s.media_asset_id = a.id AND s.content_revision = a.content_revision
);
DROP VIEW current_inspected_originals;
ALTER TABLE media_asset_inspections DROP CHECK media_asset_inspections_inspector_check;
ALTER TABLE media_asset_inspections DROP COLUMN inspector;
RENAME TABLE media_asset_inspections TO media_asset_ts_scans;
