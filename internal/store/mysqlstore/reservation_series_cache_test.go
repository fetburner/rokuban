package mysqlstore

import (
	"context"
	"database/sql"
	"errors"
	"testing"
	"time"

	"github.com/fetburner/rokuban/internal/breaker"
	"github.com/fetburner/rokuban/internal/mysqltest"
	"github.com/fetburner/rokuban/internal/store"
	"github.com/fetburner/rokuban/internal/store/contracttest"
)

// TestReservationSeriesCache は、予約ごとに持つ実効シリーズの勝者（reservation_series_cache）の書き手と読み手を確かめる。
// 返す値が変更に追従することは契約（RunRulerPass の「reservation series follow rule and program changes」）が持ち、
// ここは MySQL の機構だけを見る。
//
//   - ruler のパスが作った予約には、評価した名前と勝者の行ができる
//   - 読み取りは、名前と世代が合う行の勝者を使う（行の勝者だけを書き換えると、読み取りもそれを返す）
//   - 全件の再評価は、名前と世代が合ったまま勝者が違う行も書き直す（label_rules を書かずに判定が変わった場合）
//   - 全件の再評価は、予約の無い行を消す
//   - 分類ルールの追加・編集・削除は、それぞれ世代を進める（トリガーが 3 本に分かれている）
func TestReservationSeriesCache(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	db := mysqltest.SetupDB(t)
	f := newRulerPassFixture(t, db)

	generation := func() int64 {
		t.Helper()
		var g int64
		if err := db.QueryRowContext(ctx, `SELECT `+labelRuleGenerationExpr).Scan(&g); err != nil {
			t.Fatal(err)
		}
		return g
	}
	requireBumped := func(op string, before int64) {
		t.Helper()
		if after := generation(); after <= before {
			t.Fatalf("label rule generation after %s = %d, want more than %d", op, after, before)
		}
	}

	before := generation()
	ruleA, err := f.LabelRules.Create(ctx, "series", "シリーズA", "作品A", 10)
	if err != nil {
		t.Fatalf("creating label rule A: %v", err)
	}
	requireBumped("Create", before)
	ruleB, err := f.LabelRules.Create(ctx, "series", "シリーズB", "作品B", 5)
	if err != nil {
		t.Fatalf("creating label rule B: %v", err)
	}
	program := f.NewProgram(t, "作品A　第1話")
	contracttest.SeedRulerReservation(t, f, program, f.NewRule(t, "series cache", false, 0))

	if name, rule, found := readReservationSeriesCache(t, db, program); !found || name != "作品A　第1話" || rule == nil || *rule != ruleA.ID {
		t.Fatalf("kept winner after the ruler pass = (%q, %v, %v), want (作品A　第1話, %d, true)", name, rule, found, ruleA.ID)
	}

	// 判定そのものが変わって勝者がずれた状態を、行の勝者だけを書き換えて作る。読み取りはこの行を使う。
	execFixture(t, db, `UPDATE reservation_series_cache SET label_rule_id = ? WHERE site = ? AND program_id = ?`, ruleB.ID, program.Site, program.ProgramID)
	if got := mysqlReservationSeriesOf(t, f.Reservations, program); got != "シリーズB" {
		t.Fatalf("series with a rewritten kept winner = %q, want シリーズB (the kept row is not used)", got)
	}
	if _, err := f.LabelRuleReevaluation.ReevaluateAll(ctx); err != nil {
		t.Fatalf("ReevaluateAll() = %v", err)
	}
	if _, rule, _ := readReservationSeriesCache(t, db, program); rule == nil || *rule != ruleA.ID {
		t.Fatalf("kept winner after re-evaluation = %v, want %d (re-evaluation must recompute the winner)", rule, ruleA.ID)
	}

	before = generation()
	if _, err := f.LabelRules.Update(ctx, ruleB.ID, "シリーズB", "作品B", 6); err != nil {
		t.Fatalf("updating label rule B: %v", err)
	}
	requireBumped("Update", before)
	before = generation()
	if err := f.LabelRules.Delete(ctx, ruleB.ID); err != nil {
		t.Fatalf("deleting label rule B: %v", err)
	}
	requireBumped("Delete", before)
	// Go を通らない書き手も、トリガーで世代を進める。
	for _, write := range []struct{ op, sql string }{
		{"INSERT", "INSERT INTO label_rules (`key`, value, keyword, priority, value_key) VALUES ('series', 'シリーズE', '作品E', 1, 'シリーズe')"},
		{"UPDATE", "UPDATE label_rules SET priority = 2 WHERE keyword = '作品E'"},
		{"DELETE", "DELETE FROM label_rules WHERE keyword = '作品E'"},
	} {
		before = generation()
		execFixture(t, db, write.sql)
		requireBumped("a direct "+write.op, before)
	}

	// 予約が消えた行は、全件の再評価が消す。
	result, err := f.Pass.ApplyPass(ctx, program.Site, store.RulerPassPlan{
		InputRevision:     mysqlCurrentRevision(t, f.Pass, program.Site),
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
	if name, rule, found := readReservationSeriesCache(t, db, program); found {
		t.Fatalf("kept winner after the reservation was deleted = (%q, %v), want no row", name, rule)
	}
}

func readReservationSeriesCache(t *testing.T, db *sql.DB, program contracttest.RulerProgram) (string, *int64, bool) {
	t.Helper()
	var name string
	var labelRuleID sql.NullInt64
	err := db.QueryRowContext(context.Background(), `
 SELECT name, label_rule_id FROM reservation_series_cache WHERE site = ? AND program_id = ?
 `, program.Site, program.ProgramID).Scan(&name, &labelRuleID)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil, false
	}
	if err != nil {
		t.Fatalf("reading the kept winner: %v", err)
	}
	if !labelRuleID.Valid {
		return name, nil, true
	}
	return name, &labelRuleID.Int64, true
}

func mysqlReservationSeriesOf(t *testing.T, reservations store.Reservations, program contracttest.RulerProgram) string {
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

func mysqlCurrentRevision(t *testing.T, pass store.RulerPass, site string) int64 {
	t.Helper()
	revision, err := pass.GetRulerInputRevision(context.Background(), site)
	if err != nil {
		t.Fatal(err)
	}
	return revision
}

// TestReservationSeriesCache_RestoreOrderDoesNotDeadlockWithEdit は、catalog の復元と同じ順（世代の行を取ってから
// 1 つの tx で規則を 1 件ずつ書く）の書き込みと、分類ルールの編集を並べても、デッドロックしないことを確かめる。
// 編集が規則の行を先に取ると、規則の行を握ったまま世代の行を待ち、次にその規則を書く復元とロックの順が逆になる。
func TestReservationSeriesCache_RestoreOrderDoesNotDeadlockWithEdit(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	db := mysqltest.SetupDB(t)
	rules := NewLabelRules(db)
	first, err := rules.Create(ctx, "series", "シリーズ1", "一", 1)
	if err != nil {
		t.Fatal(err)
	}
	second, err := rules.Create(ctx, "series", "シリーズ2", "二", 2)
	if err != nil {
		t.Fatal(err)
	}

	restore, err := db.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = restore.Rollback() }()
	if err := lockLabelRuleGeneration(ctx, restore); err != nil {
		t.Fatal(err)
	}
	if _, err := restore.ExecContext(ctx, `UPDATE label_rules SET priority = 11 WHERE id = ?`, first.ID); err != nil {
		t.Fatalf("restore order: updating the first rule: %v", err)
	}
	editDone := make(chan error, 1)
	go func() {
		_, err := rules.Update(ctx, second.ID, "シリーズ2", "二", 22)
		editDone <- err
	}()
	waitForLabelRuleGenerationLock(t, db)
	if _, err := restore.ExecContext(ctx, `UPDATE label_rules SET priority = 12 WHERE id = ?`, second.ID); err != nil {
		t.Fatalf("restore order: updating the second rule while an edit waits = %v, want no deadlock", err)
	}
	if err := restore.Commit(); err != nil {
		t.Fatalf("committing the restore-order writes: %v", err)
	}
	if err := <-editDone; err != nil {
		t.Fatalf("edit after the restore-order writes = %v, want no deadlock", err)
	}
}

// waitForLabelRuleGenerationLock は、分類ルールの世代の行を待つ文が現れるまで待つ。
func waitForLabelRuleGenerationLock(t *testing.T, db *sql.DB) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	for {
		var waiting bool
		if err := db.QueryRowContext(ctx, `
SELECT EXISTS (
    SELECT 1
    FROM performance_schema.data_lock_waits w
    JOIN performance_schema.data_locks l
      ON l.ENGINE = w.ENGINE AND l.ENGINE_LOCK_ID = w.REQUESTING_ENGINE_LOCK_ID
    WHERE l.OBJECT_SCHEMA = DATABASE() AND l.OBJECT_NAME = 'label_rule_generation'
)`).Scan(&waiting); err != nil {
			t.Fatalf("checking the label rule generation lock wait: %v", err)
		}
		if waiting {
			return
		}
		select {
		case <-ctx.Done():
			t.Fatalf("no statement waits on the label rule generation row: %v", ctx.Err())
		case <-time.After(10 * time.Millisecond):
		}
	}
}
