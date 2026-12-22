-- +goose Up

-- 予約一覧の実効シリーズの勝者を、予約ごとに前もって持つ（docs/data/series.md「勝者を事前に計算して持つ案」）。
-- 予約一覧は、予約ごとに分類ルールの勝者をその場で評価していた。勝者を持つと、読み取りが約 4 分の 1 になる。
--
-- 持つ表は正本ではない。読むときは、評価した番組名と分類ルールの世代が今と合う行だけを使い、
-- 合わない行と無い行はその場で評価する。行が消えても、古くなっても、遅くなるだけで値は変わらない。
-- 導出値だけを持ち、予約とは書き手も寿命も違うので、予約の表の列にせず別表にする（不変条件 12 / 13）。

-- 分類ルールの世代。label_rules を変える文ごとに 1 進む。持つ行はこの値を添えて書き、読むときに比べる。
-- 行が無いのは、まだ一度も規則を変えていない世代 0 である。読み手は COALESCE で 0 に読む。
CREATE TABLE label_rule_generation (
    singleton  boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    generation bigint NOT NULL CHECK (generation > 0)
);

-- 予約の (site, program_id) ごとに、評価した EPG の番組名・そのときの世代・勝者のラベル規則（無ければ NULL）を持つ。
-- 行の存在は「この名前とこの世代で評価した」を表し、rule_id の NULL は「勝者が無かった」を表す。
-- 予約への FK は持たない。持つと、ruler のパスが予約の行を握ったまま書くときに、全件の書き直しと
-- 互いの行を待ち合う。予約の無い行は読まれず（読み取りは予約から結合する）、全件の書き直しが消す。
-- rule_id にも FK を持たない。規則を消す文は世代を進めるので、消えた規則を指す行は世代で外れる。
CREATE TABLE reservation_series_cache (
    site       text NOT NULL,
    program_id bigint NOT NULL,
    name       text NOT NULL,
    generation bigint NOT NULL,
    rule_id    bigint,
    PRIMARY KEY (site, program_id)
);

-- label_rules を変える文ごとに世代を進める。書き手（API・catalog の復元・テスト）を問わず効くようトリガーにする。
-- 値だけを変える UPDATE は勝者を変えないが、区別せずに進める。規則の編集はまれで、外れた行は
-- 次の書き直しまでその場で評価されるだけである。
-- +goose StatementBegin
CREATE FUNCTION label_rule_generation_bump() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
    INSERT INTO label_rule_generation (generation) VALUES (1)
    ON CONFLICT (singleton) DO UPDATE SET generation = label_rule_generation.generation + 1;
    RETURN NULL;
END;
$$;
-- +goose StatementEnd

CREATE TRIGGER label_rules_generation_bump
    AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON label_rules
    FOR EACH STATEMENT EXECUTE FUNCTION label_rule_generation_bump();

-- +goose Down
DROP TRIGGER label_rules_generation_bump ON label_rules;
DROP FUNCTION label_rule_generation_bump();
DROP TABLE reservation_series_cache;
DROP TABLE label_rule_generation;
