-- 予約ごとの実効シリーズの勝者（reservation_series_cache）の書き直し。docs/data/series.md「世代と書き手」。
--
-- 書き手は、分類ルールの全件の再評価のコミットの後（全サイト、RecheckReservationSeriesCache）と、ruler のパスの
-- コミットの後（そのサイト、RefreshReservationSeriesCache）の 2 つである。どちらも本体の tx の外の単独の文で、
-- 行を (site, program_id) の順に書くので、同じ行を逆の順で待ち合わない。
--
-- 世代・番組名・勝者は 1 文のスナップショットで読むので、書いた 3 つの値は互いに合っている。文の途中で規則の
-- 編集がコミットしても、書いた行は古い世代を持ち、読むときに外れるだけである。並行した書き手が先に新しい世代で
-- 書いた行は、古い世代で上書きしない。EPG に無い予約の行は書かない（読み取りも評価しない）。
--
-- 「外れた行」の条件（行が無い・番組名が違う・世代が違う）は、読み取りが行を使う条件の裏返しである。読み取りは
-- ListReservationsFull と GetReservationFullBySiteAndProgramID（reservations.sql）にある。片方だけ変えると、
-- 値は正しいまま書き直しが追いつかず遅くなり、気づきにくいので、3 つを一緒に直す。

-- name: RefreshReservationSeriesCache :execrows
-- 外れた行だけを書き直す。ruler のパスのたびに走るので、外れの無い行では勝者の関数を呼ばない。
WITH current_generation AS (
    SELECT COALESCE((SELECT g.generation FROM label_rule_generation g), 0) AS generation
),
stale AS (
    SELECT r.site, r.program_id, e.name
    FROM reservations r
    JOIN epg_programs e ON e.site = r.site AND e.program_id = r.program_id
    LEFT JOIN reservation_series_cache c ON c.site = r.site AND c.program_id = r.program_id
    WHERE r.site = sqlc.arg(site)::text
      AND (c.site IS NULL
           OR c.name <> e.name
           OR c.generation <> (SELECT cg.generation FROM current_generation cg))
)
INSERT INTO reservation_series_cache (site, program_id, name, generation, label_rule_id)
SELECT s.site, s.program_id, s.name,
       (SELECT cg.generation FROM current_generation cg),
       public.label_rule_winner(s.name)
FROM stale s
ORDER BY s.site, s.program_id
ON CONFLICT (site, program_id) DO UPDATE
    SET name = EXCLUDED.name, generation = EXCLUDED.generation, label_rule_id = EXCLUDED.label_rule_id
    WHERE reservation_series_cache.generation <= EXCLUDED.generation;

-- name: RecheckReservationSeriesCache :execrows
-- 全サイトの予約の勝者を計算し直し、外れた行に加えて、名前と世代が合ったまま勝者が違う行も書き直す。
-- label_rules を書かずに勝者の判定そのものが変わったとき（label_rule_match の本体を替えるマイグレーションなど）は、
-- 世代が進まないので、外れの条件だけでは直らない。全件の再評価（規則の編集の後と定期）から呼ぶ。
WITH current_generation AS (
    SELECT COALESCE((SELECT g.generation FROM label_rule_generation g), 0) AS generation
),
winners AS MATERIALIZED (
    SELECT r.site, r.program_id, e.name, public.label_rule_winner(e.name) AS label_rule_id
    FROM reservations r
    JOIN epg_programs e ON e.site = r.site AND e.program_id = r.program_id
)
INSERT INTO reservation_series_cache (site, program_id, name, generation, label_rule_id)
SELECT w.site, w.program_id, w.name, (SELECT cg.generation FROM current_generation cg), w.label_rule_id
FROM winners w
LEFT JOIN reservation_series_cache c ON c.site = w.site AND c.program_id = w.program_id
WHERE c.site IS NULL
   OR c.name <> w.name
   OR c.generation <> (SELECT cg.generation FROM current_generation cg)
   OR c.label_rule_id IS DISTINCT FROM w.label_rule_id
ORDER BY w.site, w.program_id
ON CONFLICT (site, program_id) DO UPDATE
    SET name = EXCLUDED.name, generation = EXCLUDED.generation, label_rule_id = EXCLUDED.label_rule_id
    WHERE reservation_series_cache.generation <= EXCLUDED.generation;

-- name: DeleteOrphanReservationSeriesCache :execrows
-- 予約が消えた行を消す。読み取りは予約から結合するので残っても読まれないが、溜めない。
DELETE FROM reservation_series_cache c
WHERE NOT EXISTS (
    SELECT 1 FROM reservations r WHERE r.site = c.site AND r.program_id = c.program_id
);
