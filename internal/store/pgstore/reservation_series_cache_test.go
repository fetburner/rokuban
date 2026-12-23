package pgstore

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fetburner/rokuban/internal/breaker"
	"github.com/fetburner/rokuban/internal/store"
	"github.com/fetburner/rokuban/internal/store/contracttest"
	"github.com/fetburner/rokuban/internal/testutil"
)

// TestReservationSeriesCache は、予約ごとに持つ実効シリーズの勝者（reservation_series_cache）の書き手と読み手を確かめる。
// 返す値が変更に追従することは契約（RunRulerPass の「reservation series follow rule and program changes」）が持ち、
// ここは PostgreSQL の機構だけを見る。
//
//   - ruler のパスが作った予約には、評価した名前と勝者の行ができる
//   - 読み取りは、名前と世代が合う行の勝者を使う（行の勝者だけを書き換えると、読み取りもそれを返す）
//   - 全件の再評価は、名前と世代が合ったまま勝者が違う行も書き直す（label_rules を書かずに判定が変わった場合）
//   - 全件の再評価は、予約の無い行を消す
func TestReservationSeriesCache(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	pool := testutil.SetupDB(t)
	f := newRulerPassFixture(t, pool)
	ruleA, err := f.LabelRules.Create(ctx, "series", "シリーズA", "作品A", 10)
	if err != nil {
		t.Fatalf("creating label rule A: %v", err)
	}
	ruleB, err := f.LabelRules.Create(ctx, "series", "シリーズB", "作品B", 5)
	if err != nil {
		t.Fatalf("creating label rule B: %v", err)
	}
	program := f.NewProgram(t, "作品A　第1話")
	contracttest.SeedRulerReservation(t, f, program, f.NewRule(t, "series cache", false, 0))

	if name, rule, found := readReservationSeriesCache(t, pool, program); !found || name != "作品A　第1話" || rule == nil || *rule != ruleA.ID {
		t.Fatalf("kept winner after the ruler pass = (%q, %v, %v), want (作品A　第1話, %d, true)", name, rule, found, ruleA.ID)
	}

	// 判定そのものが変わって勝者がずれた状態を、行の勝者だけを書き換えて作る。読み取りはこの行を使う。
	testutil.MustExec(t, pool, "rewriting the kept winner", `
UPDATE reservation_series_cache SET label_rule_id = $3 WHERE site = $1 AND program_id = $2`, program.Site, program.ProgramID, ruleB.ID)
	if got := reservationSeriesOf(t, f.Reservations, program); got != "シリーズB" {
		t.Fatalf("series with a rewritten kept winner = %q, want シリーズB (the kept row is not used)", got)
	}
	if _, err := f.LabelRuleReevaluation.ReevaluateAll(ctx); err != nil {
		t.Fatalf("ReevaluateAll() = %v", err)
	}
	if _, rule, _ := readReservationSeriesCache(t, pool, program); rule == nil || *rule != ruleA.ID {
		t.Fatalf("kept winner after re-evaluation = %v, want %d (re-evaluation must recompute the winner)", rule, ruleA.ID)
	}
	if got := reservationSeriesOf(t, f.Reservations, program); got != "シリーズA" {
		t.Fatalf("series after re-evaluation = %q, want シリーズA", got)
	}

	// 予約が消えた行は、全件の再評価が消す。
	result, err := f.Pass.ApplyPass(ctx, program.Site, store.RulerPassPlan{
		InputRevision:     currentRevision(t, f.Pass, program.Site),
		DeleteProgramIDs:  []int64{program.ProgramID},
		Now:               time.Now().UTC(),
		MaxDeletesPerPass: 10,
		BreakerName:       breaker.RulerDeletes,
	})
	if err != nil || result.Deleted != 1 {
		t.Fatalf("ApplyPass(delete) = (%+v, %v), want one deletion", result, err)
	}
	if _, err := f.LabelRuleReevaluation.ReevaluateAll(ctx); err != nil {
		t.Fatalf("ReevaluateAll(after delete) = %v", err)
	}
	if name, rule, found := readReservationSeriesCache(t, pool, program); found {
		t.Fatalf("kept winner after the reservation was deleted = (%q, %v), want no row", name, rule)
	}
}

// TestReservationSeriesCache_RestoreOrderDoesNotDeadlockWithEdit は、catalog の復元と同じ順（1 つの tx で規則を
// 1 件ずつ書く）の書き込みと、分類ルールの編集を並べても、世代のトリガーでデッドロックしないことを確かめる。
// 世代を文の後に進めると、復元は世代の行を握ったまま次の規則の行を待ち、その規則を編集する tx は規則の行を
// 握ったまま世代の行を待つ。
func TestReservationSeriesCache_RestoreOrderDoesNotDeadlockWithEdit(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	pool := testutil.SetupDB(t)
	rules := NewLabelRules(pool)
	first, err := rules.Create(ctx, "series", "シリーズ1", "一", 1)
	if err != nil {
		t.Fatal(err)
	}
	second, err := rules.Create(ctx, "series", "シリーズ2", "二", 2)
	if err != nil {
		t.Fatal(err)
	}

	restore, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer rollback(restore)
	if _, err := restore.Exec(ctx, `UPDATE label_rules SET priority = 11 WHERE id = $1`, first.ID); err != nil {
		t.Fatalf("restore order: updating the first rule: %v", err)
	}
	edit, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer rollback(edit)
	editDone := make(chan error, 1)
	go func() {
		// 編集は世代の行を待つ（復元が握っている）。規則の行は取っていないので、復元を止めない。
		_, err := edit.Exec(ctx, `UPDATE label_rules SET priority = 22 WHERE id = $1`, second.ID)
		editDone <- err
	}()
	waitForLockWaiters(t, pool, 1)
	restoreCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	if _, err := restore.Exec(restoreCtx, `UPDATE label_rules SET priority = 12 WHERE id = $1`, second.ID); err != nil {
		t.Fatalf("restore order: updating the second rule while an edit waits = %v, want no deadlock", err)
	}
	if err := restore.Commit(ctx); err != nil {
		t.Fatalf("committing the restore-order writes: %v", err)
	}
	if err := <-editDone; err != nil {
		t.Fatalf("edit after the restore-order writes = %v, want no deadlock", err)
	}
	if err := edit.Commit(ctx); err != nil {
		t.Fatal(err)
	}
}

// waitForLockWaiters は、ロックを待つ接続が n 本になるまで待つ。
func waitForLockWaiters(t *testing.T, pool *pgxpool.Pool, n int) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		var waiting int
		if err := pool.QueryRow(context.Background(), `
SELECT count(*) FROM pg_stat_activity
WHERE datname = current_database() AND wait_event_type = 'Lock'`).Scan(&waiting); err != nil {
			t.Fatal(err)
		}
		if waiting >= n {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("no connection started waiting for a lock")
}

func readReservationSeriesCache(t *testing.T, pool *pgxpool.Pool, program contracttest.RulerProgram) (string, *int64, bool) {
	t.Helper()
	var name string
	var labelRuleID *int64
	err := pool.QueryRow(context.Background(), `
SELECT name, label_rule_id FROM reservation_series_cache WHERE site = $1 AND program_id = $2`, program.Site, program.ProgramID).Scan(&name, &labelRuleID)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", nil, false
	}
	if err != nil {
		t.Fatalf("reading the kept winner: %v", err)
	}
	return name, labelRuleID, true
}

func reservationSeriesOf(t *testing.T, reservations store.Reservations, program contracttest.RulerProgram) string {
	t.Helper()
	detail, err := reservations.GetReservation(context.Background(), program.Site, program.ProgramID)
	if err != nil {
		t.Fatalf("GetReservation() = %v", err)
	}
	if detail.Series == nil {
		return "<nil>"
	}
	return *detail.Series
}

func currentRevision(t *testing.T, pass store.RulerPass, site string) int64 {
	t.Helper()
	revision, err := pass.GetRulerInputRevision(context.Background(), site)
	if err != nil {
		t.Fatal(err)
	}
	return revision
}
