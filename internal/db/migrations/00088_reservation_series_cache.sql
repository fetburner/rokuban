-- +goose Up

-- 予約一覧の実効シリーズの勝者を、予約ごとに前もって持つ（docs/data/series.md「勝者を事前に計算して持つ案」）。
-- 予約一覧は、予約ごとに分類ルールの勝者をその場で評価していた。勝者を持つと、読み取りが約 4 分の 1 になる。
--
-- 持つ表は正本ではない。読むときは、評価した番組名と分類ルールの世代が今と合う行だけを使い、
-- 合わない行と無い行はその場で評価する。行が消えても、番組名か規則が変わって外れても、遅くなるだけで値は変わらない。
-- 例外は、label_rules を書かずに勝者の判定そのものを変えたとき（label_rule_match の本体を替えるマイグレーションなど）で、
-- 名前と世代が合ったまま勝者がずれる。全件の再評価は勝者を計算し直して違う行も書くので、次の再評価で直る。
-- 導出値だけを持ち、予約とは書き手も寿命も違うので、予約の表の列にせず別表にする（不変条件 12 / 13）。

-- 分類ルールの世代。label_rules を変える文ごとに 1 進む。持つ行はこの値を添えて書き、読むときに比べる。
-- 行が無いのは、まだ一度も規則を変えていない世代 0 である。読み手は COALESCE で 0 に読む。
CREATE TABLE label_rule_generation (
    singleton  boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    generation bigint NOT NULL CHECK (generation > 0)
);

-- 予約の (site, program_id) ごとに、評価した EPG の番組名・そのときの世代・勝者のラベル規則（無ければ NULL）を持つ。
-- 行の存在は「この名前とこの世代で評価した」を表し、label_rule_id の NULL は「勝者が無かった」を表す。
-- 列の名前は label_rule_hits と同じにする。予約と結合するので、録画ルールを指す reservations.rule_id と取り違えない。
-- 予約への FK は持たない。持つと、ruler のパスが予約の行を握ったまま書くときに、全件の書き直しと
-- 互いの行を待ち合う。予約の無い行は読まれず（読み取りは予約から結合する）、全件の書き直しが消す。
-- label_rule_id にも FK を持たない。規則を消す文は世代を進めるので、消えた規則を指す行は世代で外れる。
CREATE TABLE reservation_series_cache (
    site       text NOT NULL,
    program_id bigint NOT NULL,
    name       text NOT NULL,
    generation bigint NOT NULL,
    label_rule_id bigint,
    PRIMARY KEY (site, program_id)
);

-- label_rules を変える文ごとに世代を進める。書き手（API・catalog の復元・テスト）を問わず効くようトリガーにする。
-- 値だけを変える UPDATE は勝者を変えないが、区別せずに進める。規則の編集はまれで、外れた行は
-- 次の書き直しまでその場で評価されるだけである。
--
-- 文の前（BEFORE）に進める。世代の行のロックを、規則の行より先に取るためである。文の後に進めると、規則の行を
-- 握ってから世代の行を待つ。catalog の復元は 1 つの tx で規則を 1 件ずつ書くので、世代の行を握ったまま次の規則の
-- 行を待ち、同じ規則を編集する tx とロックの順が逆になってデッドロックする。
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
    BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON label_rules
    FOR EACH STATEMENT EXECUTE FUNCTION label_rule_generation_bump();

-- +goose Down
DROP TRIGGER label_rules_generation_bump ON label_rules;
DROP FUNCTION label_rule_generation_bump();
DROP TABLE reservation_series_cache;
DROP TABLE label_rule_generation;
