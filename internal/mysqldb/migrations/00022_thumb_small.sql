-- +goose Up

-- 一覧・カード用の小さいサムネイル（thumb_sm）。Postgres の最終形（internal/db/migrations/00080_thumb_small.sql）に揃える。
-- kind の CHECK は 00008 で無名に書いたので、MySQL が付ける名前 media_assets_chk_1 を落とす。
ALTER TABLE media_assets DROP CHECK media_assets_chk_1,
    ADD CONSTRAINT media_assets_kind_check CHECK (kind IN ('original', 'encoded', 'thumbnail', 'seek_tiles', 'thumb_sm'));

-- thumb_sm が作られた元の本体サムネイルの世代。Postgres 側と同じ寿命の衛星表。
CREATE TABLE media_asset_thumb_sm_sources (
    media_asset_id BIGINT NOT NULL,
    source_generation BIGINT NOT NULL CHECK (source_generation >= 0),
    PRIMARY KEY (media_asset_id),
    FOREIGN KEY (media_asset_id) REFERENCES media_assets(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARACTER SET=utf8mb4 COLLATE=utf8mb4_0900_as_cs;

-- +goose Down
DROP TABLE media_asset_thumb_sm_sources;
-- 00008 の無名の CHECK（media_assets_chk_1）を同じ名前で戻す。Up がその名前で落とすため、往復で名前が合う。
ALTER TABLE media_assets DROP CHECK media_assets_kind_check,
    ADD CONSTRAINT media_assets_chk_1 CHECK (kind IN ('original', 'encoded', 'thumbnail', 'seek_tiles'));
