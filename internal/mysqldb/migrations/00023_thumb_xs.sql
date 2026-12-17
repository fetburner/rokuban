-- +goose Up

-- 一覧の行用の、さらに小さいサムネイル（thumb_xs）。Postgres の最終形（internal/db/migrations/00083_thumb_xs.sql）に揃える。
-- 元の本体の世代は thumb_sm と同じ衛星表 media_asset_thumb_sm_sources に持つ。
ALTER TABLE media_assets DROP CHECK media_assets_kind_check;
ALTER TABLE media_assets
    ADD CONSTRAINT media_assets_kind_check CHECK (kind IN ('original', 'encoded', 'thumbnail', 'seek_tiles', 'thumb_sm', 'thumb_xs'));

-- +goose Down
ALTER TABLE media_assets DROP CHECK media_assets_kind_check;
ALTER TABLE media_assets
    ADD CONSTRAINT media_assets_kind_check CHECK (kind IN ('original', 'encoded', 'thumbnail', 'seek_tiles', 'thumb_sm'));
