-- +goose Up

-- 一覧・カード用の小さいサムネイル（thumb_sm）。Postgres の最終形（internal/db/migrations/00080_thumb_small.sql）に揃える。
-- kind の CHECK は 00008 で無名に書いたので、MySQL が付ける名前 media_assets_chk_1 を落とす。
ALTER TABLE media_assets DROP CHECK media_assets_chk_1,
    ADD CONSTRAINT media_assets_kind_check CHECK (kind IN ('original', 'encoded', 'thumbnail', 'seek_tiles', 'thumb_sm'));

ALTER TABLE media_assets
    ADD COLUMN source_sha256 BINARY(32) NULL,
    ADD CONSTRAINT media_assets_source_sha256_check CHECK ((kind = 'thumb_sm') = (source_sha256 IS NOT NULL));

-- +goose Down
ALTER TABLE media_assets DROP CHECK media_assets_source_sha256_check, DROP COLUMN source_sha256;
-- 00008 の無名の CHECK（media_assets_chk_1）を同じ名前で戻す。Up がその名前で落とすため、往復で名前が合う。
ALTER TABLE media_assets DROP CHECK media_assets_kind_check,
    ADD CONSTRAINT media_assets_chk_1 CHECK (kind IN ('original', 'encoded', 'thumbnail', 'seek_tiles'));
