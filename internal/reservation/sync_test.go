package reservation

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"
)

// TestEvaluateSyncCandidates_FiltersBaseSkip は skip 済み候補にも正しい判定が付くことを確認する。
func TestEvaluateSyncCandidates_FiltersBaseSkip(t *testing.T) {
	rows := []SyncEvaluationRow{
		{
			// M2-6 の重複排除が base.skip = true を立てた想定の行。
			Reservation: SyncReservation{ProgramID: 100, Base: []byte(`{"skip":true}`)},
		},
		{
			// 通常の（skip されていない）予約行。
			Reservation: SyncReservation{ProgramID: 200},
		},
	}

	candidates := EvaluateSyncCandidates(rows)

	if len(candidates) != 2 {
		t.Fatalf("len(candidates) = %d, want 2 (skip フラグ付きの形では両方取得できること)", len(candidates))
	}

	byProgramID := make(map[int64]*SyncCandidateSuccess, len(candidates))
	for _, c := range candidates {
		success, err := c.Success()
		if err != nil {
			t.Fatalf("candidate for program %d has unexpected error: %v", c.Reservation.ProgramID, err)
		}
		byProgramID[c.Reservation.ProgramID] = success
	}

	if !byProgramID[100].Skipped {
		t.Error("program 100 (base.skip=true) should be Skipped=true in the unfiltered candidate list")
	}
	if byProgramID[200].Skipped {
		t.Error("program 200 (no skip) should be Skipped=false")
	}

	// 絞り込み済みリスト: reconciler.listDesired と同じ絞り込み（Skipped を除く）。
	var filtered []SyncCandidate
	for _, c := range candidates {
		success, err := c.Success()
		if err != nil {
			t.Fatalf("candidate for program %d has unexpected error: %v", c.Reservation.ProgramID, err)
		}
		if success.Skipped {
			continue
		}
		filtered = append(filtered, c)
	}
	if len(filtered) != 1 || filtered[0].Reservation.ProgramID != 200 {
		t.Fatalf("filtered candidates = %+v, want only program_id=200 "+
			"(base.skip=true の予約が絞り込み済みリストに混ざってはならない)", filtered)
	}
}

// TestEvaluateSyncCandidates_BrokenJSONReturnsErr は base の jsonb が壊れている
// 行を Skipped: false のまま握りつぶさないこと（不変条件: jsonb の Unmarshal
// 失敗を握りつぶさない）を確認する。呼び出し元がどう扱うか（ログして除外する/
// 全体を失敗させる）はこの関数の責務ではないため、成功値を返さずエラーを伝えるところまでを
// 検証する。
func TestEvaluateSyncCandidates_BrokenJSONReturnsErr(t *testing.T) {
	rows := []SyncEvaluationRow{
		{Reservation: SyncReservation{ProgramID: 300, Base: []byte(`not json`)}},
		{Reservation: SyncReservation{ProgramID: 301}},
		{Reservation: SyncReservation{ProgramID: 302, Base: []byte(`{"skip":true}`)}},
	}

	candidates := EvaluateSyncCandidates(rows)
	if len(candidates) != len(rows) {
		t.Fatalf("len(candidates) = %d, want %d", len(candidates), len(rows))
	}
	failed, err := candidates[0].Success()
	if err == nil {
		t.Fatal("expected an error for broken base jsonb, got nil (malformed options must not become successful zero options)")
	}
	if failed != nil {
		t.Fatalf("failed candidate exposed success data: %+v", failed)
	}
	var syntaxErr *json.SyntaxError
	if !errors.As(err, &syntaxErr) {
		t.Fatalf("error %T %v does not preserve the JSON syntax error", err, err)
	}
	if !strings.Contains(err.Error(), "program 300") {
		t.Fatalf("error %q does not identify the failed row", err)
	}

	normal, err := candidates[1].Success()
	if err != nil || normal == nil || normal.Skipped {
		t.Fatalf("program 301 success = (%+v, %v), want non-skipped success", normal, err)
	}
	skipped, err := candidates[2].Success()
	if err != nil || skipped == nil || !skipped.Skipped {
		t.Fatalf("program 302 success = (%+v, %v), want skipped success", skipped, err)
	}

	zero, err := (SyncCandidate{}).Success()
	if err == nil || zero != nil {
		t.Fatalf("zero candidate Success() = (%+v, %v), want (nil, error)", zero, err)
	}
}
