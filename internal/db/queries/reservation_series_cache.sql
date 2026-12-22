-- 予約ごとの実効シリーズの勝者（reservation_series_cache）の書き直し。docs/data/series.md「勝者を事前に計算して持つ案」。
--
-- 書き手は、分類ルールの全件の再評価（全サイト、再評価の tx の中）と、ruler のパスのコミットの後（そのサイト、
-- 単独の文）の 2 つである。どちらも行を (site, program_id) の順に書くので、同じ行を逆の順で待ち合わない。
--
-- 外れた行（行が無い・番組名が違う・世代が違う）だけを書き直す。世代・番組名・勝者は 1 文の
-- スナップショットで読むので、書いた 3 つの値は互いに合っている。文の途中で規則の編集がコミットしても、
-- 書いた行は古い世代を持ち、読むときに外れるだけである。EPG に無い予約の行は書かない（読み取りも評価しない）。

-- name: RefreshReservationSeriesCache :execrows
WITH current_generation AS (
    SELECT COALESCE((SELECT g.generation FROM label_rule_generation g), 0) AS generation
),
stale AS (
    SELECT r.site, r.program_id, e.name
    FROM reservations r
    JOIN epg_programs e ON e.site = r.site AND e.program_id = r.program_id
    LEFT JOIN reservation_series_cache c ON c.site = r.site AND c.program_id = r.program_id
    WHERE (sqlc.narg(site)::text IS NULL OR r.site = sqlc.narg(site)::text)
      AND (c.site IS NULL
           OR c.name <> e.name
           OR c.generation <> (SELECT cg.generation FROM current_generation cg))
)
INSERT INTO reservation_series_cache (site, program_id, name, generation, rule_id)
SELECT s.site, s.program_id, s.name,
       (SELECT cg.generation FROM current_generation cg),
       public.label_rule_winner(s.name)
FROM stale s
ORDER BY s.site, s.program_id
ON CONFLICT (site, program_id) DO UPDATE
    SET name = EXCLUDED.name, generation = EXCLUDED.generation, rule_id = EXCLUDED.rule_id
    -- 並行した書き手が先に新しい世代で書いた行を、古い世代で上書きしない。
    WHERE reservation_series_cache.generation <= EXCLUDED.generation;

-- name: DeleteOrphanReservationSeriesCache :execrows
-- 予約が消えた行を消す。読み取りは予約から結合するので残っても読まれないが、溜めない。
DELETE FROM reservation_series_cache c
WHERE NOT EXISTS (
    SELECT 1 FROM reservations r WHERE r.site = c.site AND r.program_id = c.program_id
);
