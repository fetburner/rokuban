-- +goose Up

-- 分類ルールの勝者の判定（LIKE のエスケープ・正規化・priority DESC, id ASC）を、
-- 表を返す 1 つの SQL 関数に置く。label_rule_winner はこの関数の先頭行の id を返すだけで、
-- 判定の式を持たない。
--
-- 予約一覧は、予約の (site, program_id) で引いた EPG の 1 行に対して、この関数を
-- LATERAL で 1 回だけ呼ぶ。その計画では関数がインライン化され、Function Scan は出ない。
--
-- 内側の OFFSET 0 は、正規化の副問い合わせを外へ引き上げさせないために置く。外すと
-- 正規化の式が label_rules の走査の Filter に入り、ルールの行数ぶん評価される。
-- インライン化と正規化の回数は、どちらも EXPLAIN (VERBOSE) で確かめた。
--
-- epg_program_series のルールの枝にも同じ LIKE があるが、これは trgm 索引に乗せる
-- 絞り込みである。勝者の確定は、label_rule_winner を通してこの関数が行う。
--
-- +goose StatementBegin
CREATE FUNCTION public.label_rule_match(title text)
RETURNS TABLE(id bigint, value_key text)
LANGUAGE sql STABLE
AS $$
  SELECT lr.id, lr.value_key
  FROM public.label_rules lr
  CROSS JOIN LATERAL (
    SELECT public.normalize_search_text(title) AS t OFFSET 0
  ) norm
  WHERE norm.t LIKE ('%' || lr.keyword_key || '%') ESCAPE '\'
  ORDER BY lr.priority DESC, lr.id ASC
  LIMIT 1
$$;
-- +goose StatementEnd

-- label_rule_winner は label_rule_match の先頭行の id を返す。呼び手は、録画の当たり
-- （label_rule_hits）を書くトリガー、全件再評価、番組ハブのビュー（epg_program_series）である。
--
-- +goose StatementBegin
CREATE OR REPLACE FUNCTION public.label_rule_winner(title text) RETURNS bigint
    LANGUAGE sql STABLE
    AS $$
  SELECT m.id FROM public.label_rule_match(title) m
$$;
-- +goose StatementEnd

-- +goose Down

-- +goose StatementBegin
CREATE OR REPLACE FUNCTION public.label_rule_winner(title text) RETURNS bigint
    LANGUAGE sql STABLE
    AS $$
  WITH norm AS MATERIALIZED (
    SELECT public.normalize_search_text(title) AS t
  )
  SELECT lr.id
  FROM public.label_rules lr, norm n
  WHERE n.t LIKE ('%' || lr.keyword_key || '%') ESCAPE '\'
  ORDER BY lr.priority DESC, lr.id ASC
  LIMIT 1
$$;
-- +goose StatementEnd

DROP FUNCTION public.label_rule_match(text);
