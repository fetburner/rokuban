-- +goose Up

-- 一覧の行用の、さらに小さいサムネイル（thumb_xs）。thumb_sm と同じく本体のサムネイルを縮小したもので、
-- 同じ録画に 1 行ずつ持つ。kind 以外に kind 依存の列は足さない。
-- 元の本体の世代は thumb_sm と同じ衛星表 media_asset_thumb_sm_sources に持つ。表の主キーは media_asset_id で
-- kind を問わないので、表を分けない（寿命は thumb_xs の行と同じ。不変条件 9 / 12 / 13）。

ALTER TABLE media_assets DROP CONSTRAINT media_assets_kind_check;
ALTER TABLE media_assets ADD CONSTRAINT media_assets_kind_check
    CHECK (kind = ANY (ARRAY['original', 'encoded', 'thumbnail', 'seek_tiles', 'thumb_sm', 'thumb_xs']));

-- +goose Down
ALTER TABLE media_assets DROP CONSTRAINT media_assets_kind_check;
ALTER TABLE media_assets ADD CONSTRAINT media_assets_kind_check
    CHECK (kind = ANY (ARRAY['original', 'encoded', 'thumbnail', 'seek_tiles', 'thumb_sm']));
