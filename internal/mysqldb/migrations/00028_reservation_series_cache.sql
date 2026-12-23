-- +goose Up
-- 予約一覧の実効シリーズの勝者を、予約ごとに前もって持つ（docs/data/mysql-reservation-series.md「勝者を予約ごとに持つ案」）。
-- 形は PostgreSQL の 00088_reservation_series_cache と同じである。持つ表は正本ではなく、読むときは
-- 評価した番組名と分類ルールの世代が今と合う行だけを使い、合わない行と無い行はその場で評価する。

-- 分類ルールの世代。label_rules を変える行ごとに 1 進む。行が無いのは、まだ一度も規則を変えていない世代 0 である。
CREATE TABLE label_rule_generation (
    singleton TINYINT NOT NULL DEFAULT 1 CHECK (singleton = 1),
    generation BIGINT NOT NULL CHECK (generation > 0),
    PRIMARY KEY (singleton)
) ENGINE=InnoDB DEFAULT CHARACTER SET=utf8mb4 COLLATE=utf8mb4_0900_as_cs;

-- 予約の (site, program_id) ごとに、評価した EPG の番組名・そのときの世代・勝者のラベル規則（無ければ NULL）を持つ。
-- 列の名前と、予約と規則への FK を持たない理由は PostgreSQL と同じである。予約の無い行は全件の再評価が消す。
CREATE TABLE reservation_series_cache (
    site VARCHAR(255) NOT NULL,
    program_id BIGINT NOT NULL,
    name LONGTEXT NOT NULL,
    generation BIGINT NOT NULL,
    label_rule_id BIGINT,
    PRIMARY KEY (site, program_id)
) ENGINE=InnoDB DEFAULT CHARACTER SET=utf8mb4 COLLATE=utf8mb4_0900_as_cs;

-- MySQL のトリガーは行ごとにしか書けないので、変えた行の数だけ進む。読み手は一致だけを見るので、進む幅は問わない。
-- 持つ行の書き手は一貫性読み取りで世代と勝者を読むので、この行のロックを待たない。
-- 行のトリガーは規則の行を書いた後に世代の行を取るので、規則を書く Go の経路（分類ルールの CRUD と catalog の復元）は
-- tx の最初に世代を進め、世代の行のロックを規則の行より先に取る（lockLabelRuleGeneration）。順が逆の書き手が並ぶと
-- デッドロックするからである。トリガーは、Go を通らない書き手（手で流す SQL など）のために残す。
-- +goose StatementBegin
CREATE TRIGGER label_rules_generation_bump_insert AFTER INSERT ON label_rules FOR EACH ROW
BEGIN
    INSERT INTO label_rule_generation (singleton, generation) VALUES (1, 1)
    ON DUPLICATE KEY UPDATE generation = generation + 1;
END
-- +goose StatementEnd
-- +goose StatementBegin
CREATE TRIGGER label_rules_generation_bump_update AFTER UPDATE ON label_rules FOR EACH ROW
BEGIN
    INSERT INTO label_rule_generation (singleton, generation) VALUES (1, 1)
    ON DUPLICATE KEY UPDATE generation = generation + 1;
END
-- +goose StatementEnd
-- +goose StatementBegin
CREATE TRIGGER label_rules_generation_bump_delete AFTER DELETE ON label_rules FOR EACH ROW
BEGIN
    INSERT INTO label_rule_generation (singleton, generation) VALUES (1, 1)
    ON DUPLICATE KEY UPDATE generation = generation + 1;
END
-- +goose StatementEnd

-- +goose Down
DROP TRIGGER label_rules_generation_bump_delete;
DROP TRIGGER label_rules_generation_bump_update;
DROP TRIGGER label_rules_generation_bump_insert;
DROP TABLE reservation_series_cache;
DROP TABLE label_rule_generation;
