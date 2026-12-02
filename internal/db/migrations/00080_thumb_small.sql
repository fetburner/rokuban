-- +goose Up

-- 一覧・カード用の小さいサムネイル（thumb_sm）。本体のサムネイル（thumbnail）と同じ録画に
-- 1 行ずつ持つ。kind 以外に kind 依存の列は足さない（media_assets は kind を問わない形を保つ）。

ALTER TABLE media_assets DROP CONSTRAINT media_assets_kind_check;
ALTER TABLE media_assets ADD CONSTRAINT media_assets_kind_check
    CHECK (kind = ANY (ARRAY['original', 'encoded', 'thumbnail', 'seek_tiles', 'thumb_sm']));

-- thumb_sm が、どの世代の本体サムネイル（derived_generation）から作られたかという事実。
-- 本体は作り直すたびに新しい世代を予約するので、世代が一致するかで同じコマかを判定する。
-- thumb_sm の行と寿命が同じなので media_asset_id を主キーにした衛星表に置く（不変条件 9 / 12 / 13）。
-- 行が無い thumb_sm は配信しない（本体へ戻す）。catalog の復元は本体の行だけを戻すので、
-- 復元後は本体と同じコマの行が無くなり、次の reconcile が作り直す。
CREATE TABLE media_asset_thumb_sm_sources (
    media_asset_id    bigint PRIMARY KEY REFERENCES media_assets (id) ON DELETE CASCADE,
    source_generation bigint NOT NULL CHECK (source_generation >= 0)
);

-- +goose Down
DROP TABLE media_asset_thumb_sm_sources;
ALTER TABLE media_assets DROP CONSTRAINT media_assets_kind_check;
ALTER TABLE media_assets ADD CONSTRAINT media_assets_kind_check
    CHECK (kind = ANY (ARRAY['original', 'encoded', 'thumbnail', 'seek_tiles']));
