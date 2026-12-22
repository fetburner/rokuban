package mysqlstore

import (
	"context"
	"database/sql"
	"fmt"
	"log/slog"
	"strings"
)

// 予約ごとに持つ実効シリーズの勝者（reservation_series_cache）。docs/data/mysql-reservation-series.md
// 「勝者を予約ごとに持つ案」。形は PostgreSQL（internal/db/queries/reservation_series_cache.sql）と同じである。
//
// 持つ表は正本ではない。読み取り（reservationDetailsQuery）は、評価した番組名と分類ルールの世代が今と合う行だけを使い、
// 合わない行と無い行はその場で評価する。書き手は、分類ルールの全件の再評価（全サイト、再評価の tx の中）と、
// ruler のパスのコミットの後（そのサイト）の 2 つである。

// labelRuleGenerationExpr は分類ルールの今の世代である。行が無いのは、まだ一度も規則を変えていない世代 0 である。
const labelRuleGenerationExpr = `COALESCE((SELECT g.generation FROM label_rule_generation g), 0)`

// reservationSeriesCacheBatch は、外れた行を書き直す 1 文に入れる行の数である。
const reservationSeriesCacheBatch = 500

type reservationSeriesCacheRow struct {
	site       string
	programID  int64
	name       string
	generation int64
	ruleID     sql.NullInt64
}

// staleReservationSeriesCacheQuery は、外れた行（行が無い・番組名が違う・世代が違う）の予約について、書き直す値を返す。
// 世代・番組名・勝者を 1 文の一貫性読み取りで読むので、3 つの値は互いに合っており、規則の編集の行ロックも待たない。
// 文の後に規則の編集がコミットしても、書いた行は古い世代を持ち、読むときに外れるだけである。
// EPG に無い予約は返さない（読み取りも評価しない）。名前はバイナリで比べ、全角・半角や大文字・小文字だけの改名も外れにする。
var staleReservationSeriesCacheQuery = `
 SELECT r.site, r.program_id, p.name, ` + labelRuleGenerationExpr + `, ` + epgProgramSeriesWinnerID + `
 FROM reservations r
 JOIN epg_programs p ON p.site = r.site AND p.program_id = r.program_id
 LEFT JOIN reservation_series_cache c ON c.site = r.site AND c.program_id = r.program_id
 WHERE (? IS NULL OR r.site = ?)
   AND (c.site IS NULL
        OR c.name <> p.name COLLATE utf8mb4_0900_bin
        OR c.generation <> ` + labelRuleGenerationExpr + `)
 ORDER BY r.site, r.program_id`

// refreshReservationSeriesCache は、site（nil なら全サイト）の予約の勝者のうち、外れた行を書き直す。
// 行は (site, program_id) の順に書くので、2 つの書き手が同じ行を逆の順で待ち合わない。
// 並行した書き手が先に新しい世代で書いた行は、古い世代で上書きしない。
func refreshReservationSeriesCache(ctx context.Context, db interface {
	rowQuerier
	Execer
}, site *string) error {
	stale, err := queryRows(ctx, db, "stale reservation series winners", staleReservationSeriesCacheQuery,
		func(rows *sql.Rows) (reservationSeriesCacheRow, error) {
			var row reservationSeriesCacheRow
			err := rows.Scan(&row.site, &row.programID, &row.name, &row.generation, &row.ruleID)
			return row, err
		}, site, site)
	if err != nil {
		return err
	}
	for start := 0; start < len(stale); start += reservationSeriesCacheBatch {
		batch := stale[start:min(start+reservationSeriesCacheBatch, len(stale))]
		placeholders := strings.TrimSuffix(strings.Repeat("(?, ?, ?, ?, ?), ", len(batch)), ", ")
		args := make([]any, 0, 5*len(batch))
		for _, row := range batch {
			args = append(args, row.site, row.programID, row.name, row.generation, row.ruleID)
		}
		// 代入は左から順に効くので、世代を最後に書く。name と rule_id の IF は書き換える前の世代と比べる。
		if _, err := db.ExecContext(ctx, `
 INSERT INTO reservation_series_cache (site, program_id, name, generation, rule_id) VALUES `+placeholders+` AS new
 ON DUPLICATE KEY UPDATE
   name = IF(new.generation >= reservation_series_cache.generation, new.name, reservation_series_cache.name),
   rule_id = IF(new.generation >= reservation_series_cache.generation, new.rule_id, reservation_series_cache.rule_id),
   generation = GREATEST(reservation_series_cache.generation, new.generation)
 `, args...); err != nil {
			return fmt.Errorf("writing reservation series winners: %w", err)
		}
	}
	return nil
}

// deleteOrphanReservationSeriesCache は予約が消えた行を消す。読み取りは予約から結合するので残っても読まれないが、溜めない。
// 消す行は一貫性読み取りで選び、主キーで消す。DELETE に予約を結合すると、予約の行を共有ロックで読み、
// ruler のパスの書き込みを再評価のコミットまで止めるからである。
func deleteOrphanReservationSeriesCache(ctx context.Context, db interface {
	rowQuerier
	Execer
}) error {
	type key struct {
		site      string
		programID int64
	}
	orphans, err := queryRows(ctx, db, "reservation series winners without reservations", `
 SELECT c.site, c.program_id FROM reservation_series_cache c
 LEFT JOIN reservations r ON r.site = c.site AND r.program_id = c.program_id
 WHERE r.site IS NULL
 ORDER BY c.site, c.program_id`, func(rows *sql.Rows) (key, error) {
		var k key
		err := rows.Scan(&k.site, &k.programID)
		return k, err
	})
	if err != nil {
		return err
	}
	for _, k := range orphans {
		if _, err := db.ExecContext(ctx, `DELETE FROM reservation_series_cache WHERE site = ? AND program_id = ?`, k.site, k.programID); err != nil {
			return fmt.Errorf("deleting reservation series winner for program %d at %q: %w", k.programID, k.site, err)
		}
	}
	return nil
}

// refreshReservationSeriesCacheAfterPass は、ruler のパスがコミットした後に、そのサイトの外れた行を書き直す。
// 作ったばかりの予約と、EPG の改名で外れた行が対象である。持つ表は正本ではないので、パスの tx に入れず、
// 失敗してもパスを失敗にしない。書けなかった行は読むときにその場で評価され、次の書き直しが追いつく。
func refreshReservationSeriesCacheAfterPass(ctx context.Context, db *sql.DB, site string) {
	if err := refreshReservationSeriesCache(ctx, db, &site); err != nil {
		slog.Warn("refreshing reservation series winners after ruler pass", "site", site, "error", err)
	}
}
