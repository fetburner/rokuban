-- +goose Up

-- 一覧・カード用の小さいサムネイル（thumb_sm）。本体のサムネイル（thumbnail）と同じ録画に
-- 1 行ずつ持つ。source_sha256 は、この行を作った元の本体サムネイルの SHA-256 である。
-- 本体が作り直されると sha256 が変わるので、一致しない小さい版は同じコマではない。
ALTER TABLE media_assets DROP CONSTRAINT media_assets_kind_check;
ALTER TABLE media_assets ADD CONSTRAINT media_assets_kind_check
    CHECK (kind = ANY (ARRAY['original', 'encoded', 'thumbnail', 'seek_tiles', 'thumb_sm']));

ALTER TABLE media_assets ADD COLUMN source_sha256 bytea;
ALTER TABLE media_assets ADD CONSTRAINT media_assets_source_sha256_check
    CHECK ((kind = 'thumb_sm') = (source_sha256 IS NOT NULL)
           AND (source_sha256 IS NULL OR octet_length(source_sha256) = 32));

-- +goose Down
ALTER TABLE media_assets DROP CONSTRAINT media_assets_source_sha256_check;
ALTER TABLE media_assets DROP COLUMN source_sha256;
ALTER TABLE media_assets DROP CONSTRAINT media_assets_kind_check;
ALTER TABLE media_assets ADD CONSTRAINT media_assets_kind_check
    CHECK (kind = ANY (ARRAY['original', 'encoded', 'thumbnail', 'seek_tiles']));
