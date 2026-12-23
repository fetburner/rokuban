package mysqlstore

import (
	"context"
	"database/sql"
	"fmt"
	"log/slog"
	"strings"
)

// 予約ごとに持つ実効シリーズの勝者（reservation_series_cache）。docs/data/series.md「世代と書き手」。
// 形は PostgreSQL（internal/db/queries/reservation_series_cache.sql）と同じである。
//
// 持つ表は正本ではない。読み取り（reservationDetailsQuery）は、評価した番組名と分類ルールの世代が今と合う行だけを使い、
// 合わない行と無い行はその場で評価する。書き手は、分類ルールの全件の再評価と catalog の復元のコミットの後
// （全サイト、勝者も計算し直す）と、ruler のパスのコミットの後（そのサイト、外れた行だけ）の 2 つである。
// どちらも本体の tx の外で書き、失敗しても本体を失敗にしない。
//
// 外れの条件（行が無い・番組名が違う・世代が違う）は、読み取りが行を使う条件（reservationDetailsQuery の結合）の
// 裏返しである。片方だけ変えると、値は正しいまま書き直しが追いつかず遅くなり、気づきにくいので、一緒に直す。

// labelRuleGenerationExpr は分類ルールの今の世代である。行が無いのは、まだ一度も規則を変えていない世代 0 である。
const labelRuleGenerationExpr = `COALESCE((SELECT g.generation FROM label_rule_generation g), 0)`

// reservationSeriesCacheBatch は、行を書き直す 1 文に入れる行の数である。
const reservationSeriesCacheBatch = 500

type reservationSeriesCacheRow struct {
	site        string
	programID   int64
	name        string
	generation  int64
	labelRuleID sql.NullInt64
}

// reservationSeriesCandidate は、書き直す値と、持っている行が名前と世代で合うか（fresh）とその勝者（kept）である。
type reservationSeriesCandidate struct {
	row   reservationSeriesCacheRow
	fresh bool
	kept  sql.NullInt64
}

// reservationSeriesCandidatesQuery は、予約の番組について書き直す値（今の番組名・世代・勝者）と、持っている行の値を返す。
// 世代・番組名・勝者を 1 文の一貫性読み取りで読むので、3 つの値は互いに合っており、規則の編集の行ロックも待たない。
// 文の後に規則の編集がコミットしても、書いた行は古い世代を持ち、読むときに外れるだけである。
// EPG に無い予約は返さない（読み取りも評価しない）。recheck が偽なら外れた行だけを返し、外れの無い行では
// 勝者の副問い合わせを評価しない。名前はバイナリで比べ、全角・半角や大文字・小文字だけの改名も外れにする。
var reservationSeriesCandidatesQuery = `
 SELECT r.site, r.program_id, p.name, ` + labelRuleGenerationExpr + `, ` + epgProgramSeriesWinnerID + `,
        c.site IS NOT NULL AND c.name = p.name COLLATE utf8mb4_0900_bin AND c.generation = ` + labelRuleGenerationExpr + `,
        c.label_rule_id
 FROM reservations r
 JOIN epg_programs p ON p.site = r.site AND p.program_id = r.program_id
 LEFT JOIN reservation_series_cache c ON c.site = r.site AND c.program_id = r.program_id
 WHERE (? IS NULL OR r.site = ?)
   AND (? OR c.site IS NULL
        OR c.name <> p.name COLLATE utf8mb4_0900_bin
        OR c.generation <> ` + labelRuleGenerationExpr + `)
 ORDER BY r.site, r.program_id`

// refreshReservationSeriesCache は、site（nil なら全サイト）の予約の勝者のうち、外れた行を書き直す。recheck が真なら、
// 勝者を計算し直し、名前と世代が合ったまま勝者が違う行も書き直す。label_rules を書かずに判定そのものが変わったとき
// （keyword_key や search_name の式、epgProgramSeriesWinnerFrom を変えたときなど）は、世代が進まないので、
// 外れの条件だけでは直らないからである。
// 行は (site, program_id) の順に書くので、2 つの書き手が同じ行を逆の順で待ち合わない。
// 並行した書き手が先に新しい世代で書いた行は、古い世代で上書きしない。
func refreshReservationSeriesCache(ctx context.Context, db interface {
	rowQuerier
	Execer
}, site *string, recheck bool) error {
	candidates, err := queryRows(ctx, db, "reservation series winners", reservationSeriesCandidatesQuery,
		func(rows *sql.Rows) (reservationSeriesCandidate, error) {
			var c reservationSeriesCandidate
			var fresh sql.NullBool
			err := rows.Scan(&c.row.site, &c.row.programID, &c.row.name, &c.row.generation, &c.row.labelRuleID, &fresh, &c.kept)
			c.fresh = fresh.Valid && fresh.Bool
			return c, err
		}, site, site, recheck)
	if err != nil {
		return err
	}
	var stale []reservationSeriesCacheRow
	for _, c := range candidates {
		if c.fresh && c.kept == c.row.labelRuleID {
			continue
		}
		stale = append(stale, c.row)
	}
	for start := 0; start < len(stale); start += reservationSeriesCacheBatch {
		batch := stale[start:min(start+reservationSeriesCacheBatch, len(stale))]
		placeholders := strings.TrimSuffix(strings.Repeat("(?, ?, ?, ?, ?), ", len(batch)), ", ")
		args := make([]any, 0, 5*len(batch))
		for _, row := range batch {
			args = append(args, row.site, row.programID, row.name, row.generation, row.labelRuleID)
		}
		// 代入は左から順に効くので、世代を最後に書く。name と label_rule_id の IF は書き換える前の世代と比べる。
		if _, err := db.ExecContext(ctx, `
 INSERT INTO reservation_series_cache (site, program_id, name, generation, label_rule_id) VALUES `+placeholders+` AS new
 ON DUPLICATE KEY UPDATE
   name = IF(new.generation >= reservation_series_cache.generation, new.name, reservation_series_cache.name),
   label_rule_id = IF(new.generation >= reservation_series_cache.generation, new.label_rule_id, reservation_series_cache.label_rule_id),
   generation = GREATEST(reservation_series_cache.generation, new.generation)
 `, args...); err != nil {
			return fmt.Errorf("writing reservation series winners: %w", err)
		}
	}
	return nil
}

// deleteOrphanReservationSeriesCache は予約が消えた行を消す。読み取りは予約から結合するので残っても読まれないが、溜めない。
// 消す行は一貫性読み取りで選び、主キーで消す。DELETE に予約を結合すると、予約の行を共有ロックで読み、
// ruler のパスの書き込みを止めるからである。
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
// 作ったばかりの予約と、EPG の改名で外れた行が対象である。書けなかった行は、読むときにその場で評価され、
// 次の書き直しが追いつく。
func refreshReservationSeriesCacheAfterPass(ctx context.Context, db *sql.DB, site string) {
	if err := refreshReservationSeriesCache(ctx, db, &site, false); err != nil {
		slog.Warn("refreshing reservation series winners after ruler pass", "site", site, "error", err)
	}
}

// recheckReservationSeriesCache は、全件の再評価と catalog の復元がコミットした後に、全サイトの勝者を計算し直して
// 違う行を書き直し、予約の無い行を消す。規則の編集の後と定期の再評価で走るので、世代が進んで外れた行・
// EPG の改名で外れた行・判定そのものが変わってずれた行が、ここで追いつく。
func recheckReservationSeriesCache(ctx context.Context, db *sql.DB) {
	if err := refreshReservationSeriesCache(ctx, db, nil, true); err != nil {
		slog.Warn("rechecking reservation series winners", "error", err)
		return
	}
	if err := deleteOrphanReservationSeriesCache(ctx, db); err != nil {
		slog.Warn("deleting reservation series winners without reservations", "error", err)
	}
}

// lockLabelRuleGeneration は分類ルールの世代を進め、世代の行のロックを取る。label_rules を書く tx の最初に呼び、
// 世代の行のロックを規則の行より先に取る。トリガーは規則の行を書いた後に世代の行を取るので、規則を 1 件ずつ書く
// tx（catalog の復元）と規則を編集する tx が並ぶと、ロックの順が逆になってデッドロックするからである。
// トリガーも同じ文で世代を進めるが、読み手は一致だけを見るので、進む幅は問わない。
func lockLabelRuleGeneration(ctx context.Context, exec Execer) error {
	if _, err := exec.ExecContext(ctx, `
 INSERT INTO label_rule_generation (singleton, generation) VALUES (1, 1)
 ON DUPLICATE KEY UPDATE generation = generation + 1`); err != nil {
		return fmt.Errorf("locking label rule generation: %w", err)
	}
	return nil
}
