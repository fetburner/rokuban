-- +goose Up

-- 無条件の棚の集計を、作り直せる写しとして持つ。棚の読み取りは、どの置き場にも限定しない
-- 無条件の形だけがこの写しを読み、絞り込みがある形は従来どおり毎回集計する。
-- 写しは導出値だけを持ち、録画の事実とは寿命が違うので独立した表に置く（不変条件 9 / 12 / 13）。
-- 消しても、作り直せば元に戻る。書き手は api ロールの 1 プロセス（recording_shelf_snapshots を
-- 作り直すループ）だけで、API の宛先にはしない。

-- 公開中の版。行が無いのは、まだ一度も作っていない状態である。
CREATE TABLE recording_shelf_snapshot_state (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    version   bigint NOT NULL CHECK (version > 0),
    built_at  timestamptz NOT NULL
);

-- 版ごとの棚。position は無条件の棚クエリが返した並び（件数の降順、値の昇順）である。
CREATE TABLE recording_shelf_snapshots (
    version           bigint NOT NULL,
    position          integer NOT NULL,
    value             text,
    title             text NOT NULL,
    recording_count   bigint NOT NULL,
    playable_count    bigint NOT NULL,
    unwatched_count   bigint NOT NULL,
    latest_start_at   timestamptz NOT NULL,
    representative_id bigint NOT NULL,
    PRIMARY KEY (version, position)
);

-- 棚の値を変えうる書き込みのたびに、作り直しの合図を出す。合図は文ごとに 1 回で、
-- 同じ tx の同じ合図は PostgreSQL がまとめる。行の中身は見ない。
-- 合図はヒントであり、作り直すループは再接続の直後と一定の間隔でも作り直す（不変条件 5）。
-- SSE の通知（rokuban チャネル）とは別のチャネルにし、ブラウザへ流さない。
-- +goose StatementBegin
CREATE FUNCTION recording_shelves_dirty() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
    PERFORM pg_notify('rokuban_shelves', '');
    RETURN NULL;
END;
$$;
-- +goose StatementEnd

-- 母集団（deleted_at / superseded_at）、実効シリーズ（title から作る series_key）、
-- 放送イベント（network_id / service_id / program_start_at）を変える列だけを見る。
CREATE TRIGGER recordings_shelves_dirty
    AFTER INSERT OR DELETE OR UPDATE OF deleted_at, superseded_at, title, program_start_at, network_id, service_id
    ON recordings FOR EACH STATEMENT EXECUTE FUNCTION recording_shelves_dirty();
-- 再生可能の判定は、資産の種類と世代、コピーの状態と世代で決まる。
CREATE TRIGGER media_assets_shelves_dirty
    AFTER INSERT OR DELETE OR UPDATE OF recording_id, kind, derived_generation
    ON media_assets FOR EACH STATEMENT EXECUTE FUNCTION recording_shelves_dirty();
CREATE TRIGGER media_asset_copies_shelves_dirty
    AFTER INSERT OR DELETE OR UPDATE OF media_asset_id, state, generation
    ON media_asset_copies FOR EACH STATEMENT EXECUTE FUNCTION recording_shelves_dirty();
CREATE TRIGGER recording_watched_shelves_dirty
    AFTER INSERT OR DELETE OR UPDATE
    ON recording_watched FOR EACH STATEMENT EXECUTE FUNCTION recording_shelves_dirty();
CREATE TRIGGER label_rule_hits_shelves_dirty
    AFTER INSERT OR DELETE OR UPDATE
    ON label_rule_hits FOR EACH STATEMENT EXECUTE FUNCTION recording_shelves_dirty();
-- 値の正規化結果（value_key）は value から作る生成列である。
CREATE TRIGGER label_rules_shelves_dirty
    AFTER INSERT OR DELETE OR UPDATE OF value
    ON label_rules FOR EACH STATEMENT EXECUTE FUNCTION recording_shelves_dirty();

-- +goose Down
DROP TRIGGER label_rules_shelves_dirty ON label_rules;
DROP TRIGGER label_rule_hits_shelves_dirty ON label_rule_hits;
DROP TRIGGER recording_watched_shelves_dirty ON recording_watched;
DROP TRIGGER media_asset_copies_shelves_dirty ON media_asset_copies;
DROP TRIGGER media_assets_shelves_dirty ON media_assets;
DROP TRIGGER recordings_shelves_dirty ON recordings;
DROP FUNCTION recording_shelves_dirty();
DROP TABLE recording_shelf_snapshots;
DROP TABLE recording_shelf_snapshot_state;
