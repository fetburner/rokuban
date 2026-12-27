package contracttest

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"slices"
	"testing"
	"time"

	"github.com/fetburner/rokuban/internal/breaker"
	"github.com/fetburner/rokuban/internal/reservation"
	"github.com/fetburner/rokuban/internal/store"
)

// RulerProgram は ruler 契約テストが使う EPG 番組である。
type RulerProgram struct {
	Site      string
	ProgramID int64
	EventID   int32
	Title     string
	StartAt   time.Time
}

// RulerPassFixture は ruler pass と、実装が使う永続状態の仕込み口をまとめる。
type RulerPassFixture struct {
	Pass         store.RulerPass
	Bumper       store.RulerInputBumper
	Reservations store.Reservations
	Breakers     store.Breakers
	NewProgram   func(t *testing.T, title string) RulerProgram
	// NewProgramAt は NewProgram と同じ番組を、指定した site に作る。
	NewProgramAt         func(t *testing.T, site, title string) RulerProgram
	NewRule              func(t *testing.T, name string, dedupeEnabled bool, threshold float32) int64
	NewFinishedRecording func(t *testing.T, ruleID int64, program RulerProgram, title string) int64
	SetRuleOrder         func(t *testing.T, ruleID int64, enabled bool, priority int32)
	CommitOriginal       func(t *testing.T, recordingID int64)
	SetProgramStarts     func(t *testing.T, program RulerProgram, snapshotStart, projectionStart time.Time)
	SetDedupeWindow      func(t *testing.T, ruleID int64, window time.Duration)
	SetRecordingStartAt  func(t *testing.T, recordingID int64, start time.Time)
	FailBreakerTrip      func(t *testing.T, name string)
	// SetRecordingStatus は履歴の録画の status を書き換える。
	SetRecordingStatus func(t *testing.T, recordingID int64, status string)
	// MarkRecordBroken は履歴の録画に recording.record-broken の品質イベントを足す。
	MarkRecordBroken func(t *testing.T, recordingID int64)
	// InspectOriginal は CommitOriginal 済みの原本に、検査の完了と TS の詳細（PID 1 本の drop_stats）を書く。
	InspectOriginal func(t *testing.T, recordingID int64, inspection RulerOriginalInspection)
	// TrashRecording は履歴の録画をごみ箱に入れる。purged なら物理削除済みにもする。
	TrashRecording func(t *testing.T, recordingID int64, purged bool)
	// DeleteOriginalCopies は CommitOriginal 済みの原本のコピーをすべて deleted にする（論理資産の行は残す）。
	// エンコード後の原本削除や物理削除の後の状態である。
	DeleteOriginalCopies func(t *testing.T, recordingID int64)

	// LabelRules と LabelRuleReevaluation は、予約の実効シリーズが分類ルールの編集に追従する契約に使う分類ルールの実装である。
	LabelRules            store.LabelRules
	LabelRuleReevaluation store.LabelRuleReevaluation
	// RenameProgram は EPG の番組名を変える。予約のスナップショットは変えない。
	RenameProgram func(t *testing.T, program RulerProgram, name string)
}

// RulerOriginalInspection は、重複排除の契約テストが原本に書く検査の結果である。
type RulerOriginalInspection struct {
	// Inspector は検査の完了の行の inspector である（例: "ts"）。
	Inspector string
	// Stale なら検査の行の content_revision を原本の現在の版より 1 つ古くする。
	Stale bool
	// SizeMismatch なら検査の行の scanned_size_bytes を原本の現在の大きさより 1 大きくする（版は合わせる）。
	SizeMismatch bool
	// Drops・Errors・Scrambled は drop_stats に書く値である。
	Drops, Errors, Scrambled int64
}

// NewRulerPassStore は ruler pass 契約の実装と fixture を作る。
type NewRulerPassStore func(t *testing.T) RulerPassFixture

// RunRulerPass は予約の適用、削除ガード、breaker、dedupe の契約を実装に対して実行する。
func RunRulerPass(t *testing.T, newStore NewRulerPassStore) {
	t.Helper()
	checkedStore := func(t *testing.T) RulerPassFixture {
		f := newStore(t)
		if f.Pass == nil || f.Bumper == nil || f.Reservations == nil || f.Breakers == nil || f.NewProgram == nil || f.NewRule == nil || f.NewFinishedRecording == nil || f.SetProgramStarts == nil || f.SetDedupeWindow == nil || f.SetRecordingStartAt == nil || f.FailBreakerTrip == nil || f.SetRuleOrder == nil || f.CommitOriginal == nil ||
			f.SetRecordingStatus == nil || f.MarkRecordBroken == nil || f.InspectOriginal == nil || f.TrashRecording == nil || f.DeleteOriginalCopies == nil ||
			f.LabelRules == nil || f.LabelRuleReevaluation == nil || f.RenameProgram == nil {
			t.Fatal("incomplete ruler pass fixture")
		}
		return f
	}
	t.Run("evaluation reads winner order, skip intents and projected candidates", func(t *testing.T) { runRulerEvaluationReads(t, checkedStore) })
	t.Run("original commit fulfills the broadcast event without a reservation", func(t *testing.T) { runRulerFulfilled(t, checkedStore) })
	t.Run("matching input revision commits the pass", func(t *testing.T) { runRulerRevisionMatch(t, checkedStore) })
	t.Run("stale input revision writes nothing", func(t *testing.T) { runRulerRevisionMismatch(t, checkedStore) })
	t.Run("intent writes after the read still commit", func(t *testing.T) { runRulerIntentWriteCommits(t, checkedStore) })
	t.Run("bump advances the input revision by one", func(t *testing.T) { runRulerBump(t, checkedStore) })
	t.Run("delete rechecks investment after the read", func(t *testing.T) { runRulerDeleteRechecksInvestment(t, checkedStore) })
	t.Run("investment cancelled after the read creates no reservation", func(t *testing.T) { runRulerCancelledInvestment(t, checkedStore) })
	t.Run("skip cancelled after the read keeps reservations outside the breaker", func(t *testing.T) { runRulerCancelledSkip(t, checkedStore) })
	t.Run("delete threshold trips breaker and keeps reservations", func(t *testing.T) { runRulerDeleteThreshold(t, checkedStore) })
	t.Run("breaker write failure rolls back the pass", func(t *testing.T) { runRulerBreakerRollback(t, checkedStore) })
	t.Run("upsert reports changed rows only", func(t *testing.T) { runRulerUpsertCounts(t, checkedStore) })
	t.Run("dedupe uses the configured title similarity", func(t *testing.T) { runRulerDedupeSimilarity(t, checkedStore) })
	t.Run("dedupe time window uses the supplied time", func(t *testing.T) { runRulerDedupeWindow(t, checkedStore) })
	t.Run("dedupe skips only on complete history", func(t *testing.T) { runRulerDedupeSourceQuality(t, checkedStore) })
	t.Run("program ID reuse detection uses the supplied time", func(t *testing.T) { runRulerProgramIDReuseTime(t, checkedStore) })
	t.Run("snapshot pruning uses the supplied cutoff", func(t *testing.T) { runRulerSnapshotPruneTime(t, checkedStore) })
	t.Run("snapshot pruning leaves other sites", func(t *testing.T) { runRulerSnapshotPruneSite(t, checkedStore) })
	t.Run("reservation series follow rule and program changes", func(t *testing.T) { runRulerReservationSeriesFollowsChanges(t, checkedStore) })
}

// runRulerReservationSeriesFollowsChanges は、予約の実効シリーズが、番組の改名と分類ルールの追加・編集・削除を
// 次の読み取りに反映することを確かめる（docs/data/series.md「勝者を事前に計算して持つ案」）。
// 実装が勝者を前もって持つかどうかは契約にしない。持つ実装が古い勝者を返すと落ちるよう、変更の直後と、
// 全件の再評価（持つ実装はここで書き直す）の後の両方で読む。勝者が無い予約へのルールの追加と、
// 勝者のルールを消して次点に移る場合も含める。
func runRulerReservationSeriesFollowsChanges(t *testing.T, newStore NewRulerPassStore) {
	f := newStore(t)
	ctx := context.Background()
	createRule := func(value, keyword string, priority int32) store.LabelRule {
		t.Helper()
		rule, err := f.LabelRules.Create(ctx, "series", value, keyword, priority)
		if err != nil {
			t.Fatalf("creating label rule %q: %v", value, err)
		}
		return rule
	}
	reevaluate := func(when string) {
		t.Helper()
		if _, err := f.LabelRuleReevaluation.ReevaluateAll(ctx); err != nil {
			t.Fatalf("ReevaluateAll(%s) = %v", when, err)
		}
	}
	createRule("シリーズA", "作品A", 10)
	createRule("シリーズB", "作品B", 5)
	ruleID := f.NewRule(t, "series follows changes", false, 0)
	matched := f.NewProgram(t, "作品A　第1話")
	unmatched := f.NewProgram(t, "無関係　第1話")
	seedRulerReservation(t, f, matched, ruleID, json.RawMessage(`{"priority":1}`))
	seedRulerReservation(t, f, unmatched, ruleID, json.RawMessage(`{"priority":1}`))

	// series は、変更の直後と全件の再評価の後の両方で want になる。
	requireBoth := func(when string, program RulerProgram, want string) {
		t.Helper()
		requireReservationSeries(t, f.Reservations, when, program, want)
		reevaluate(when)
		requireReservationSeries(t, f.Reservations, when+" and re-evaluation", program, want)
	}
	requireBoth("after the ruler pass", matched, "シリーズA")
	unmatchedSeries := reservationSeries(t, f.Reservations, "before any rule matches", unmatched)
	if unmatchedSeries == nil || *unmatchedSeries == "シリーズC" {
		t.Fatalf("series of the unmatched program = %s, want its own automatic key", seriesText(unmatchedSeries))
	}

	f.RenameProgram(t, matched, "作品B　第1話")
	requireBoth("after the rename", matched, "シリーズB")

	// 勝者の無い予約に、当たるルールを足す。
	createRule("シリーズC", "無関係", 50)
	requireBoth("after adding a rule for a program without a winner", unmatched, "シリーズC")

	// 勝者のルールを消すと、次点のルールに移る。
	ruleD := createRule("シリーズD", "作品B", 20)
	requireBoth("after adding a higher rule", matched, "シリーズD")
	if err := f.LabelRules.Delete(ctx, ruleD.ID); err != nil {
		t.Fatalf("deleting label rule D: %v", err)
	}
	requireBoth("after deleting the winning rule", matched, "シリーズB")

	// ルールの編集で勝者が変わる。
	rules, err := f.LabelRules.List(ctx)
	if err != nil {
		t.Fatalf("listing label rules: %v", err)
	}
	for _, rule := range rules {
		if rule.Value == "シリーズA" {
			if _, err := f.LabelRules.Update(ctx, rule.ID, "シリーズA", "第1話", 60); err != nil {
				t.Fatalf("updating label rule A: %v", err)
			}
		}
	}
	requireBoth("after editing a rule", matched, "シリーズA")
	requireReservationSeries(t, f.Reservations, "after editing a rule", unmatched, "シリーズA")
}

// reservationSeries は予約の実効シリーズを GetReservation で読み、ListReservations も同じ値を返すことを確かめる。
func reservationSeries(t *testing.T, reservations store.Reservations, when string, program RulerProgram) *string {
	t.Helper()
	ctx := context.Background()
	detail, err := reservations.GetReservation(ctx, program.Site, program.ProgramID)
	if err != nil {
		t.Fatalf("GetReservation(%s) = %v", when, err)
	}
	list, err := reservations.ListReservations(ctx)
	if err != nil {
		t.Fatalf("ListReservations(%s) = %v", when, err)
	}
	for _, row := range list {
		if row.Reservation.Site == program.Site && row.Reservation.ProgramID == program.ProgramID {
			if seriesText(row.Series) != seriesText(detail.Series) {
				t.Fatalf("ListReservations(%s) series = %s, GetReservation = %s", when, seriesText(row.Series), seriesText(detail.Series))
			}
			return detail.Series
		}
	}
	t.Fatalf("ListReservations(%s) has no row for program %d", when, program.ProgramID)
	return nil
}

// requireReservationSeries は予約の実効シリーズが want であることを確かめる。
func requireReservationSeries(t *testing.T, reservations store.Reservations, when string, program RulerProgram, want string) {
	t.Helper()
	if got := reservationSeries(t, reservations, when, program); got == nil || *got != want {
		t.Fatalf("series of program %d %s = %s, want %q", program.ProgramID, when, seriesText(got), want)
	}
}

// SeedRulerReservation は、ruler のパスで program の予約を 1 件作る。各 DB のテストが、パスの後の振る舞いを確かめるのに使う。
func SeedRulerReservation(t *testing.T, f RulerPassFixture, program RulerProgram, ruleID int64) {
	t.Helper()
	seedRulerReservation(t, f, program, ruleID, json.RawMessage(`{"priority":1}`))
}

func runRulerDeleteRechecksInvestment(t *testing.T, newStore NewRulerPassStore) {
	f := newStore(t)
	ctx := context.Background()
	program := f.NewProgram(t, "stale intent guard")
	ruleID := f.NewRule(t, "stale intent guard", false, 0)
	seedRulerReservation(t, f, program, ruleID, json.RawMessage(`{"priority":1}`))

	// This read is the old pass's investment snapshot. The user intent commits after it,
	// before the delayed delete reaches ApplyPass.
	if ids, err := f.Pass.ListInvestmentProgramIDs(ctx, program.Site); err != nil || len(ids) != 0 {
		t.Fatalf("ListInvestmentProgramIDs(before intent) = (%v, %v), want no investment", ids, err)
	}
	if err := f.Reservations.PutIntent(ctx, program.Site, program.ProgramID, "record"); err != nil {
		t.Fatalf("PutIntent(after stale read): %v", err)
	}
	result, err := f.Pass.ApplyPass(ctx, program.Site, store.RulerPassPlan{
		InputRevision:     currentRulerInputRevision(t, f.Pass, program.Site),
		DeleteProgramIDs:  []int64{program.ProgramID},
		Now:               time.Now().UTC(),
		MaxDeletesPerPass: 10,
		BreakerName:       breaker.RulerDeletes,
	})
	if err != nil {
		t.Fatalf("ApplyPass(stale delete) = %v", err)
	}
	if result.Deleted != 0 || len(result.ReleasedProgramIDs) != 0 {
		t.Fatalf("ApplyPass(stale delete) result = %+v, want no deletion", result)
	}
	if _, err := f.Reservations.GetReservation(ctx, program.Site, program.ProgramID); err != nil {
		t.Fatalf("GetReservation(after stale delete) = %v, want row preserved", err)
	}
}

// runRulerCancelledInvestment は、勝者のルールが無く record 意図か上書きだけで desired だった番組の
// 投資が読み取りの後に消えたら、予約を作らず、既存の行も書き換えないことを確かめる。
func runRulerCancelledInvestment(t *testing.T, newStore NewRulerPassStore) {
	priority := 3
	kinds := []struct {
		name   string
		put    func(f RulerPassFixture, p RulerProgram) error
		cancel func(f RulerPassFixture, p RulerProgram) error
	}{
		{
			name: "record intent",
			put: func(f RulerPassFixture, p RulerProgram) error {
				return f.Reservations.PutIntent(context.Background(), p.Site, p.ProgramID, reservation.IntentRecord)
			},
			cancel: func(f RulerPassFixture, p RulerProgram) error {
				return f.Reservations.DeleteIntent(context.Background(), p.Site, p.ProgramID)
			},
		},
		{
			name: "overrides",
			put: func(f RulerPassFixture, p RulerProgram) error {
				return f.Reservations.PatchOverrides(context.Background(), p.Site, p.ProgramID, reservation.OverridesPatch{Priority: &priority})
			},
			cancel: func(f RulerPassFixture, p RulerProgram) error {
				return f.Reservations.DeleteOverrides(context.Background(), p.Site, p.ProgramID)
			},
		},
	}
	for _, kind := range kinds {
		t.Run(kind.name, func(t *testing.T) {
			f := newStore(t)
			ctx := context.Background()
			ruleID := f.NewRule(t, "cancelled investment", false, 0)
			fresh := f.NewProgram(t, "cancelled before the row exists")
			old := f.NewProgram(t, "cancelled with a row")
			keptFresh := f.NewProgram(t, "still invested without a row")
			keptOld := f.NewProgram(t, "still invested with a row")
			seedRulerReservation(t, f, old, ruleID, json.RawMessage(`{"priority":1}`))
			seedRulerReservation(t, f, keptOld, ruleID, json.RawMessage(`{"priority":1}`))
			programs := []RulerProgram{fresh, old, keptFresh, keptOld}
			plan := store.RulerPassPlan{
				ExistingProgramIDs: []int64{old.ProgramID, keptOld.ProgramID},
				Now:                time.Now().UTC(),
				MaxDeletesPerPass:  10,
				BreakerName:        breaker.RulerDeletes,
			}
			for _, p := range programs {
				if err := kind.put(f, p); err != nil {
					t.Fatalf("investing in program %d: %v", p.ProgramID, err)
				}
				plan.SnapshotProgramIDs = append(plan.SnapshotProgramIDs, p.ProgramID)
				plan.Reservations = append(plan.Reservations, store.RulerReservationInput{ProgramID: p.ProgramID})
			}
			plan.InputRevision = currentRulerInputRevision(t, f.Pass, fresh.Site)
			for _, p := range []RulerProgram{fresh, old} {
				if err := kind.cancel(f, p); err != nil {
					t.Fatalf("cancelling program %d after the read: %v", p.ProgramID, err)
				}
			}

			result, err := f.Pass.ApplyPass(ctx, fresh.Site, plan)
			if err != nil || result.InputRevisionChanged || result.Created != 1 || result.Updated != 1 {
				t.Fatalf("ApplyPass(cancelled after the read) = %+v, %v, want one created and one updated", result, err)
			}
			if _, err := f.Reservations.GetReservation(ctx, fresh.Site, fresh.ProgramID); !errors.Is(err, store.ErrNotFound) {
				t.Errorf("GetReservation(cancelled without a row) = %v, want ErrNotFound", err)
			}
			got, err := f.Reservations.GetReservation(ctx, old.Site, old.ProgramID)
			if err != nil || got.Reservation.RuleID == nil || *got.Reservation.RuleID != ruleID {
				t.Errorf("GetReservation(cancelled with a row) = %+v, %v, want the row left with rule %d", got.Reservation, err, ruleID)
			}
			if _, err := f.Reservations.GetReservation(ctx, keptFresh.Site, keptFresh.ProgramID); err != nil {
				t.Errorf("GetReservation(still invested without a row) = %v, want a row", err)
			}
			got, err = f.Reservations.GetReservation(ctx, keptOld.Site, keptOld.ProgramID)
			if err != nil || got.Reservation.RuleID != nil {
				t.Errorf("GetReservation(still invested with a row) = %+v, %v, want the rule cleared", got.Reservation, err)
			}
		})
	}
}

// runRulerCancelledSkip は、読み取り時の skip 意図で desired から外れた予約が、その後の取り消しで
// 消えず、大量削除ブレーカーの件数にもラッチにも入らないことを確かめる。
func runRulerCancelledSkip(t *testing.T, newStore NewRulerPassStore) {
	for _, latched := range []bool{false, true} {
		t.Run(fmt.Sprintf("latched=%t", latched), func(t *testing.T) {
			f := newStore(t)
			ctx := context.Background()
			ruleID := f.NewRule(t, "cancelled skip", false, 0)
			cancelled := []RulerProgram{f.NewProgram(t, "skip cancelled first"), f.NewProgram(t, "skip cancelled second")}
			skipped := f.NewProgram(t, "still skipped")
			recorded := f.NewProgram(t, "skip turned into record")
			programs := append(slices.Clone(cancelled), skipped, recorded)
			var ids []int64
			for _, p := range programs {
				seedRulerReservation(t, f, p, ruleID, json.RawMessage(`{"priority":1}`))
				if err := f.Reservations.PutIntent(ctx, p.Site, p.ProgramID, reservation.IntentSkip); err != nil {
					t.Fatalf("PutIntent(skip %d) = %v", p.ProgramID, err)
				}
				ids = append(ids, p.ProgramID)
			}
			read := currentRulerInputRevision(t, f.Pass, skipped.Site)
			for _, p := range cancelled {
				if err := f.Reservations.DeleteIntent(ctx, p.Site, p.ProgramID); err != nil {
					t.Fatalf("DeleteIntent(%d after the read) = %v", p.ProgramID, err)
				}
			}
			if err := f.Reservations.PutIntent(ctx, recorded.Site, recorded.ProgramID, reservation.IntentRecord); err != nil {
				t.Fatalf("PutIntent(record after the read) = %v", err)
			}

			result, err := f.Pass.ApplyPass(ctx, skipped.Site, store.RulerPassPlan{
				InputRevision:          read,
				ExistingProgramIDs:     ids,
				DeleteProgramIDs:       ids,
				SkipExcludedProgramIDs: ids,
				Now:                    time.Now().UTC(),
				MaxDeletesPerPass:      1,
				BreakerName:            breaker.RulerDeletes,
				BreakerTripped:         latched,
			})
			if err != nil {
				t.Fatalf("ApplyPass(skip cancelled after the read) = %v", err)
			}
			if result.BreakerTripped || result.BreakerLatched || result.Deleted != 0 || !slices.Equal(result.ReleasedProgramIDs, []int64{skipped.ProgramID}) {
				t.Fatalf("ApplyPass(skip cancelled after the read) = %+v, want only program %d released and the breaker untouched", result, skipped.ProgramID)
			}
			for _, p := range append(slices.Clone(cancelled), recorded) {
				if _, err := f.Reservations.GetReservation(ctx, p.Site, p.ProgramID); err != nil {
					t.Errorf("GetReservation(%d after the pass) = %v, want the row kept", p.ProgramID, err)
				}
			}
		})
	}
}

func runRulerDeleteThreshold(t *testing.T, newStore NewRulerPassStore) {
	f := newStore(t)
	ctx := context.Background()
	ruleID := f.NewRule(t, "delete threshold", false, 0)
	programs := []RulerProgram{f.NewProgram(t, "first stale row"), f.NewProgram(t, "second stale row")}
	ids := make([]int64, len(programs))
	for i, program := range programs {
		ids[i] = program.ProgramID
		seedRulerReservation(t, f, program, ruleID, json.RawMessage(`{"priority":1}`))
	}
	result, err := f.Pass.ApplyPass(ctx, programs[0].Site, store.RulerPassPlan{
		InputRevision:     currentRulerInputRevision(t, f.Pass, programs[0].Site),
		DeleteProgramIDs:  ids,
		Now:               time.Now().UTC(),
		MaxDeletesPerPass: 1,
		BreakerName:       breaker.RulerDeletes,
	})
	if err != nil {
		t.Fatalf("ApplyPass(over threshold) = %v", err)
	}
	if !result.BreakerTripped || result.Deleted != 0 {
		t.Fatalf("ApplyPass(over threshold) = %+v, want breaker trip and no deletion", result)
	}
	if tripped, err := f.Breakers.IsTripped(ctx, programs[0].Site, breaker.RulerDeletes); err != nil || !tripped {
		t.Fatalf("IsTripped(after threshold) = (%t, %v), want true", tripped, err)
	}
	remaining, err := f.Pass.ListReservationProgramIDs(ctx, programs[0].Site)
	if err != nil {
		t.Fatalf("ListReservationProgramIDs(after threshold): %v", err)
	}
	if len(remaining) != len(ids) {
		t.Fatalf("reservations after threshold = %v, want both %v preserved", remaining, ids)
	}
}

func runRulerBreakerRollback(t *testing.T, newStore NewRulerPassStore) {
	f := newStore(t)
	ctx := context.Background()
	ruleID := f.NewRule(t, "breaker rollback", false, 0)
	desired := f.NewProgram(t, "desired row")
	stale := f.NewProgram(t, "stale row")
	snapshotStart := desired.StartAt.Add(-48 * time.Hour)
	projectionStart := desired.StartAt.Add(24 * time.Hour)
	oldBase := json.RawMessage(`{"priority":1}`)
	seedRulerReservation(t, f, desired, ruleID, oldBase)
	seedRulerReservation(t, f, stale, ruleID, oldBase)
	f.SetProgramStarts(t, desired, snapshotStart, projectionStart)
	f.FailBreakerTrip(t, breaker.RulerDeletes)

	newBase := json.RawMessage(`{"priority":2}`)
	_, err := f.Pass.ApplyPass(ctx, desired.Site, store.RulerPassPlan{
		InputRevision:      currentRulerInputRevision(t, f.Pass, desired.Site),
		SnapshotProgramIDs: []int64{desired.ProgramID},
		ExistingProgramIDs: []int64{desired.ProgramID},
		Reservations: []store.RulerReservationInput{{
			ProgramID: desired.ProgramID, RuleID: &ruleID, Base: newBase,
		}},
		DeleteProgramIDs:  []int64{stale.ProgramID},
		Now:               time.Now().UTC(),
		MaxDeletesPerPass: 0,
		BreakerName:       breaker.RulerDeletes,
	})
	if err == nil {
		t.Fatal("ApplyPass(breaker write failure) = nil, want error")
	}
	got, err := f.Reservations.GetReservation(ctx, desired.Site, desired.ProgramID)
	if err != nil {
		t.Fatalf("GetReservation(desired after rollback): %v", err)
	}
	var gotBase map[string]int
	if err := json.Unmarshal(got.Reservation.Base, &gotBase); err != nil {
		t.Fatalf("decoding desired base after rollback: %v", err)
	}
	if gotBase["priority"] != 1 || len(gotBase) != 1 {
		t.Fatalf("desired base after rollback = %s, want %s", got.Reservation.Base, oldBase)
	}
	if !got.Snapshot.StartAt.Equal(snapshotStart) {
		t.Fatalf("GetReservation(desired).Snapshot.StartAt after rollback = %v, want %v", got.Snapshot.StartAt, snapshotStart)
	}
	if _, err := f.Reservations.GetReservation(ctx, stale.Site, stale.ProgramID); err != nil {
		t.Fatalf("GetReservation(stale after rollback) = %v, want row preserved", err)
	}
	if tripped, err := f.Breakers.IsTripped(ctx, desired.Site, breaker.RulerDeletes); err != nil || tripped {
		t.Fatalf("IsTripped(after failed transaction) = (%t, %v), want false", tripped, err)
	}
}

func runRulerUpsertCounts(t *testing.T, newStore NewRulerPassStore) {
	f := newStore(t)
	ctx := context.Background()
	ruleID := f.NewRule(t, "upsert counts", false, 0)
	updated := f.NewProgram(t, "updated")
	unchanged := f.NewProgram(t, "unchanged")
	created := f.NewProgram(t, "created")
	oldBase := json.RawMessage(`{"priority":1}`)
	for _, program := range []RulerProgram{updated, unchanged} {
		seedRulerReservation(t, f, program, ruleID, oldBase)
	}
	newBase := json.RawMessage(`{"priority":2}`)
	result, err := f.Pass.ApplyPass(ctx, updated.Site, store.RulerPassPlan{
		InputRevision:      currentRulerInputRevision(t, f.Pass, updated.Site),
		SnapshotProgramIDs: []int64{updated.ProgramID, unchanged.ProgramID, created.ProgramID},
		ExistingProgramIDs: []int64{updated.ProgramID, unchanged.ProgramID},
		Reservations: []store.RulerReservationInput{
			{ProgramID: updated.ProgramID, RuleID: &ruleID, Base: newBase},
			{ProgramID: unchanged.ProgramID, RuleID: &ruleID, Base: oldBase},
			{ProgramID: created.ProgramID, RuleID: &ruleID, Base: oldBase},
		},
		Now:               time.Now().UTC(),
		MaxDeletesPerPass: 10,
		BreakerName:       breaker.RulerDeletes,
	})
	if err != nil {
		t.Fatalf("ApplyPass(upsert counts) = %v", err)
	}
	if result.Created != 1 || result.Updated != 1 {
		t.Fatalf("ApplyPass(upsert counts) = %+v, want one create and one changed update", result)
	}
}

func runRulerDedupeSimilarity(t *testing.T, newStore NewRulerPassStore) {
	f := newStore(t)
	ctx := context.Background()
	sameTitle := f.NewProgram(t, "再放送テスト 第1話")
	widthDifference := f.NewProgram(t, "NEWS 123")
	unrelated := f.NewProgram(t, "ニュース天気予報")
	unrelatedHistory := f.NewProgram(t, "別の放送イベント")
	bestTitle := f.NewProgram(t, "alpha bravo charlie")
	partialHistory := f.NewProgram(t, "partial history")
	exactHistory := f.NewProgram(t, "exact history")
	sameRule := f.NewRule(t, "same title", true, 0.5)
	widthRule := f.NewRule(t, "fullwidth and halfwidth", true, 0.9)
	unrelatedRule := f.NewRule(t, "unrelated title", true, 0.5)
	bestRule := f.NewRule(t, "best title", true, 0.5)
	sameRecording := newRulerDedupeSource(t, f, sameRule, unrelated, "再放送テスト 第1話")
	tie := newRulerDedupeSource(t, f, sameRule, widthDifference, "再放送テスト 第1話")
	if tie <= sameRecording {
		t.Fatalf("second recording ID = %d, want greater than %d", tie, sameRecording)
	}
	newRulerDedupeSource(t, f, widthRule, sameTitle, "ＮＥＷＳ １２３")
	newRulerDedupeSource(t, f, unrelatedRule, unrelatedHistory, "完全に別の題名")
	partialRecording := newRulerDedupeSource(t, f, bestRule, partialHistory, "alpha bravo")
	bestRecording := newRulerDedupeSource(t, f, bestRule, exactHistory, "alpha bravo charlie")
	if bestRecording <= partialRecording {
		t.Fatalf("exact recording ID = %d, want greater than partial recording ID %d", bestRecording, partialRecording)
	}

	matches, err := f.Pass.EvaluateDedupe(ctx, sameTitle.Site, []store.RulerDedupeCandidate{
		{ProgramID: sameTitle.ProgramID, RuleID: sameRule},
		{ProgramID: widthDifference.ProgramID, RuleID: widthRule},
		{ProgramID: unrelated.ProgramID, RuleID: unrelatedRule},
		{ProgramID: bestTitle.ProgramID, RuleID: bestRule},
	}, time.Now().UTC())
	if err != nil {
		t.Fatalf("EvaluateDedupe: %v", err)
	}
	want := map[int64]store.RulerDedupeMatch{
		sameTitle.ProgramID: {RecordingID: sameRecording, Similarity: 1},
		bestTitle.ProgramID: {RecordingID: bestRecording, Similarity: 1},
	}
	if !maps.Equal(matches, want) {
		t.Fatalf("EvaluateDedupe matches = %+v, want %+v", matches, want)
	}
}

func runRulerDedupeWindow(t *testing.T, newStore NewRulerPassStore) {
	f := newStore(t)
	ctx := context.Background()
	now := time.Date(2020, time.April, 5, 6, 7, 8, 0, time.UTC)
	inside := f.NewProgram(t, "alpha bravo charlie")
	outside := f.NewProgram(t, "xray yankee zulu")
	ruleID := f.NewRule(t, "dedupe supplied time", true, 0.5)
	f.SetDedupeWindow(t, ruleID, 7*24*time.Hour)
	insideRecording := newRulerDedupeSource(t, f, ruleID, outside, "alpha bravo charlie")
	f.SetRecordingStartAt(t, insideRecording, now.Add(-6*24*time.Hour))
	outOfWindowRecording := newRulerDedupeSource(t, f, ruleID, inside, "xray yankee zulu")
	f.SetRecordingStartAt(t, outOfWindowRecording, now.Add(-8*24*time.Hour))

	matches, err := f.Pass.EvaluateDedupe(ctx, inside.Site, []store.RulerDedupeCandidate{
		{ProgramID: inside.ProgramID, RuleID: ruleID},
		{ProgramID: outside.ProgramID, RuleID: ruleID},
	}, now)
	if err != nil {
		t.Fatalf("EvaluateDedupe(window): %v", err)
	}
	if got := matches[inside.ProgramID].RecordingID; got != insideRecording {
		t.Fatalf("inside-window match = %d, want recording %d", got, insideRecording)
	}
	if _, ok := matches[outside.ProgramID]; ok {
		t.Fatalf("outside-window candidate matched recording %d", outOfWindowRecording)
	}
}

// newRulerDedupeSource は、抑制元になる完了済み録画（原本コミット済み・未検査）を作る。
func newRulerDedupeSource(t *testing.T, f RulerPassFixture, ruleID int64, program RulerProgram, title string) int64 {
	t.Helper()
	id := f.NewFinishedRecording(t, ruleID, program, title)
	f.CommitOriginal(t, id)
	return id
}

// runRulerDedupeSourceQuality は、履歴の録画の状態ごとに次の放送を抑制するかを固定する。
// 完全な原本を得られなかったと DB が知っている録画（record 破損・原本未コミット・
// 現在の内容に一致する TS の検査で欠損・エラー・未復号あり）は抑制元にしない。
// 未検査・検査が古い・TS 以外の検査は欠損の証拠ではないので抑制元に残す。
func runRulerDedupeSourceQuality(t *testing.T, newStore NewRulerPassStore) {
	f := newStore(t)
	ctx := context.Background()
	good := RulerOriginalInspection{Inspector: "ts"}
	type history struct {
		name       string
		status     string
		commit     bool
		inspection *RulerOriginalInspection
		broken     bool
		trashed    bool
		purged     bool
		// copiesGone なら原本のコピーをすべて deleted にする。
		copiesGone bool
		wantSkip   bool
	}
	inspect := func(i RulerOriginalInspection) *RulerOriginalInspection { return &i }
	rows := []history{
		{name: "完了・コミット・検査済み・欠損0", status: "finished", commit: true, inspection: &good, wantSkip: true},
		{name: "完了・コミット・検査で欠損あり", status: "finished", commit: true, inspection: inspect(RulerOriginalInspection{Inspector: "ts", Drops: 3})},
		{name: "完了・コミット・検査でエラーあり", status: "finished", commit: true, inspection: inspect(RulerOriginalInspection{Inspector: "ts", Errors: 2})},
		{name: "完了・コミット・検査で未復号あり", status: "finished", commit: true, inspection: inspect(RulerOriginalInspection{Inspector: "ts", Scrambled: 40})},
		{name: "完了・コミット・未検査", status: "finished", commit: true, wantSkip: true},
		// 古い検査・TS 以外の検査に欠損の詳細が残っていても、欠損の根拠にしない。
		{name: "完了・コミット・検査が古い", status: "finished", commit: true, inspection: inspect(RulerOriginalInspection{Inspector: "ts", Stale: true, Drops: 3}), wantSkip: true},
		{name: "完了・コミット・TS 以外の検査済み", status: "finished", commit: true, inspection: inspect(RulerOriginalInspection{Inspector: "mmt", Drops: 3}), wantSkip: true},
		{name: "完了・コミット・検査の大きさが今の原本と違う", status: "finished", commit: true, inspection: inspect(RulerOriginalInspection{Inspector: "ts", SizeMismatch: true, Drops: 3}), wantSkip: true},
		// 原本のコピーの状態では絞らない（エンコード後の原本削除でも良品は抑制元のまま）。
		{name: "原本のコピーが deleted（完了・良好）", status: "finished", commit: true, inspection: &good, copiesGone: true, wantSkip: true},
		{name: "原本のコピーが deleted（完了・欠損あり）", status: "finished", commit: true, inspection: inspect(RulerOriginalInspection{Inspector: "ts", Drops: 3}), copiesGone: true},
		{name: "完了・原本未コミット", status: "finished"},
		{name: "完了・record 破損あり", status: "finished", commit: true, inspection: &good, broken: true},
		{name: "失敗", status: "failed", commit: true, inspection: &good},
		{name: "取消", status: "canceled", commit: true, inspection: &good},
		{name: "録画中", status: "recording", commit: true, inspection: &good},
		{name: "ごみ箱（完了・良好）", status: "finished", commit: true, inspection: &good, trashed: true, wantSkip: true},
		{name: "物理削除（完了・良好）", status: "finished", commit: true, inspection: &good, trashed: true, purged: true, wantSkip: true},
		{name: "ごみ箱（完了・record 破損）", status: "finished", commit: true, inspection: &good, broken: true, trashed: true},
	}
	candidates := make([]store.RulerDedupeCandidate, 0, len(rows))
	programs := make([]RulerProgram, 0, len(rows))
	recordings := make([]int64, 0, len(rows))
	for i, row := range rows {
		title := fmt.Sprintf("判定表の番組 %02d 「同じ回」", i)
		next := f.NewProgram(t, title)
		aired := f.NewProgram(t, "放送済みの回 "+title)
		ruleID := f.NewRule(t, "dedupe source "+row.name, true, 0.6)
		id := f.NewFinishedRecording(t, ruleID, aired, title)
		if row.commit {
			f.CommitOriginal(t, id)
		}
		if row.inspection != nil {
			f.InspectOriginal(t, id, *row.inspection)
		}
		if row.broken {
			f.MarkRecordBroken(t, id)
		}
		if row.trashed {
			f.TrashRecording(t, id, row.purged)
		}
		if row.copiesGone {
			f.DeleteOriginalCopies(t, id)
		}
		if row.status != "finished" {
			f.SetRecordingStatus(t, id, row.status)
		}
		candidates = append(candidates, store.RulerDedupeCandidate{ProgramID: next.ProgramID, RuleID: ruleID})
		programs = append(programs, next)
		recordings = append(recordings, id)
	}
	matches, err := f.Pass.EvaluateDedupe(ctx, programs[0].Site, candidates, time.Now().UTC())
	if err != nil {
		t.Fatalf("EvaluateDedupe(source quality): %v", err)
	}
	for i, row := range rows {
		match, skipped := matches[programs[i].ProgramID]
		if skipped != row.wantSkip {
			t.Errorf("%s: skip = %v, want %v", row.name, skipped, row.wantSkip)
			continue
		}
		if skipped && match.RecordingID != recordings[i] {
			t.Errorf("%s: matched recording %d, want %d", row.name, match.RecordingID, recordings[i])
		}
	}
}

func runRulerProgramIDReuseTime(t *testing.T, newStore NewRulerPassStore) {
	f := newStore(t)
	ctx := context.Background()
	program := f.NewProgram(t, "program ID reuse")
	oldStart := time.Date(2020, time.January, 2, 3, 4, 5, 0, time.UTC)
	projectionStart := oldStart.Add(25 * time.Hour)
	f.SetProgramStarts(t, program, oldStart, projectionStart)

	beforeEnd := oldStart.Add(29 * time.Minute)
	rows, err := f.Pass.ListProgramIDReuses(ctx, program.Site, beforeEnd)
	if err != nil {
		t.Fatalf("ListProgramIDReuses(before end): %v", err)
	}
	if len(rows) != 0 {
		t.Fatalf("ListProgramIDReuses(before end) = %+v, want none", rows)
	}
	afterEnd := oldStart.Add(31 * time.Minute)
	rows, err = f.Pass.ListProgramIDReuses(ctx, program.Site, afterEnd)
	if err != nil {
		t.Fatalf("ListProgramIDReuses(after end): %v", err)
	}
	if len(rows) != 1 || rows[0].ProgramID != program.ProgramID || !rows[0].SnapshotStartAt.Equal(oldStart) || !rows[0].ProjectionStartAt.Equal(projectionStart) {
		t.Fatalf("ListProgramIDReuses(after end) = %+v, want program %d from %v to %v", rows, program.ProgramID, oldStart, projectionStart)
	}
}

func runRulerSnapshotPruneTime(t *testing.T, newStore NewRulerPassStore) {
	f := newStore(t)
	ctx := context.Background()
	oldProgram := f.NewProgram(t, "ended snapshot")
	newProgram := f.NewProgram(t, "retained snapshot")
	oldStart := time.Date(2020, time.January, 2, 3, 4, 5, 0, time.UTC)
	newStart := oldStart.Add(48 * time.Hour)
	f.SetProgramStarts(t, oldProgram, oldStart, oldProgram.StartAt)
	f.SetProgramStarts(t, newProgram, newStart, newProgram.StartAt)

	cutoff := oldStart.Add(24 * time.Hour)
	deleted, err := f.Pass.PruneEndedSnapshots(ctx, oldProgram.Site, cutoff)
	if err != nil {
		t.Fatalf("PruneEndedSnapshots(cutoff): %v", err)
	}
	if deleted != 1 {
		t.Fatalf("PruneEndedSnapshots(cutoff) = %d, want one snapshot before supplied cutoff", deleted)
	}
	if again, err := f.Pass.PruneEndedSnapshots(ctx, oldProgram.Site, cutoff); err != nil || again != 0 {
		t.Fatalf("second PruneEndedSnapshots(cutoff) = (%d, %v), want (0, nil): snapshot for program %d remains before supplied cutoff", again, err, oldProgram.ProgramID)
	}
	if later, err := f.Pass.PruneEndedSnapshots(ctx, newProgram.Site, newStart.Add(24*time.Hour)); err != nil || later != 1 {
		t.Fatalf("PruneEndedSnapshots(after new start) = (%d, %v), want (1, nil): snapshot for program %d was pruned by the earlier cutoff", later, err, newProgram.ProgramID)
	}
}

func runRulerSnapshotPruneSite(t *testing.T, newStore NewRulerPassStore) {
	f := newStore(t)
	ctx := context.Background()
	mine := f.NewProgram(t, "ended snapshot")
	other := f.NewProgramAt(t, "contract-ruler-pass-other", "ended snapshot of another site")
	start := time.Date(2020, time.January, 2, 3, 4, 5, 0, time.UTC)
	f.SetProgramStarts(t, mine, start, mine.StartAt)
	f.SetProgramStarts(t, other, start, other.StartAt)

	cutoff := start.Add(24 * time.Hour)
	for _, program := range []RulerProgram{mine, other} {
		deleted, err := f.Pass.PruneEndedSnapshots(ctx, program.Site, cutoff)
		if err != nil || deleted != 1 {
			t.Fatalf("PruneEndedSnapshots(%q) = (%d, %v), want (1, nil): only the snapshot of that site", program.Site, deleted, err)
		}
	}
}

// seriesText は実効シリーズを失敗の文言に出すために、nil を <nil> にして値を引用する。
func seriesText(series *string) string {
	if series == nil {
		return "<nil>"
	}
	return fmt.Sprintf("%q", *series)
}

func seedRulerReservation(t *testing.T, f RulerPassFixture, program RulerProgram, ruleID int64, base json.RawMessage) {
	t.Helper()
	_, err := f.Pass.ApplyPass(context.Background(), program.Site, store.RulerPassPlan{
		InputRevision:      currentRulerInputRevision(t, f.Pass, program.Site),
		SnapshotProgramIDs: []int64{program.ProgramID},
		Reservations: []store.RulerReservationInput{{
			ProgramID: program.ProgramID, RuleID: &ruleID, Base: base,
		}},
		Now:               time.Now().UTC(),
		MaxDeletesPerPass: 10,
		BreakerName:       breaker.RulerDeletes,
	})
	if err != nil {
		t.Fatalf("seeding ruler reservation: %v", err)
	}
}

func currentRulerInputRevision(t *testing.T, pass store.RulerPass, site string) int64 {
	t.Helper()
	revision, err := pass.GetRulerInputRevision(context.Background(), site)
	if err != nil {
		t.Fatalf("GetRulerInputRevision(%q): %v", site, err)
	}
	return revision
}

func runRulerRevisionMatch(t *testing.T, newStore NewRulerPassStore) {
	f := newStore(t)
	ctx := context.Background()
	program := f.NewProgram(t, "matching revision")
	ruleID := f.NewRule(t, "matching revision", false, 0)
	if err := f.Bumper.BumpRulerInputRevision(ctx, program.Site); err != nil {
		t.Fatalf("BumpRulerInputRevision: %v", err)
	}
	result, err := f.Pass.ApplyPass(ctx, program.Site, store.RulerPassPlan{
		InputRevision:      currentRulerInputRevision(t, f.Pass, program.Site),
		SnapshotProgramIDs: []int64{program.ProgramID},
		Reservations: []store.RulerReservationInput{{
			ProgramID: program.ProgramID, RuleID: &ruleID, Base: json.RawMessage(`{"priority":1}`),
		}},
		Now:               time.Now().UTC(),
		MaxDeletesPerPass: 10,
		BreakerName:       breaker.RulerDeletes,
	})
	if err != nil || result.InputRevisionChanged || result.Created != 1 {
		t.Fatalf("ApplyPass(matching revision) = %+v, %v, want one created reservation", result, err)
	}
	if _, err := f.Reservations.GetReservation(ctx, program.Site, program.ProgramID); err != nil {
		t.Fatalf("GetReservation(after matching pass) = %v, want committed row", err)
	}
}

// applyEmptyPlan は、revision を読んだ何も書かない計画を適用し、版の照合の結果を返す。
func applyEmptyPlan(t *testing.T, pass store.RulerPass, site string, revision int64) store.RulerPassResult {
	t.Helper()
	result, err := pass.ApplyPass(context.Background(), site, store.RulerPassPlan{
		InputRevision: revision, Now: time.Now().UTC(), MaxDeletesPerPass: 10, BreakerName: breaker.RulerDeletes,
	})
	if err != nil {
		t.Fatalf("ApplyPass(empty plan at revision %d of site %q) = %v", revision, site, err)
	}
	return result
}

// runRulerIntentWriteCommits は、読み取りの後に意図が入っても計画が確定し、その意図の予約が
// 消えないことを確かめる。その後にルールなどの入力が変わると、同じ版の計画は捨てられる。
func runRulerIntentWriteCommits(t *testing.T, newStore NewRulerPassStore) {
	f := newStore(t)
	ctx := context.Background()
	ruleID := f.NewRule(t, "intent after read", false, 0)
	invested := f.NewProgram(t, "gets an intent")
	unmatched := f.NewProgram(t, "stays unmatched")
	created := f.NewProgram(t, "is created")
	seedRulerReservation(t, f, invested, ruleID, json.RawMessage(`{"priority":1}`))
	seedRulerReservation(t, f, unmatched, ruleID, json.RawMessage(`{"priority":1}`))
	read := currentRulerInputRevision(t, f.Pass, invested.Site)
	if err := f.Reservations.PutIntent(ctx, invested.Site, invested.ProgramID, reservation.IntentRecord); err != nil {
		t.Fatalf("PutIntent(after the read) = %v", err)
	}
	plan := store.RulerPassPlan{
		InputRevision:      read,
		SnapshotProgramIDs: []int64{created.ProgramID},
		ExistingProgramIDs: []int64{invested.ProgramID, unmatched.ProgramID},
		Reservations: []store.RulerReservationInput{{
			ProgramID: created.ProgramID, RuleID: &ruleID, Base: json.RawMessage(`{"priority":2}`),
		}},
		DeleteProgramIDs:  []int64{invested.ProgramID, unmatched.ProgramID},
		Now:               time.Now().UTC(),
		MaxDeletesPerPass: 10,
		BreakerName:       breaker.RulerDeletes,
	}
	result, err := f.Pass.ApplyPass(ctx, invested.Site, plan)
	if err != nil || result.InputRevisionChanged || result.Created != 1 || result.Deleted != 1 {
		t.Fatalf("ApplyPass(intent after the read) = %+v, %v, want one created and one deleted", result, err)
	}
	for _, p := range []RulerProgram{created, invested} {
		if _, err := f.Reservations.GetReservation(ctx, p.Site, p.ProgramID); err != nil {
			t.Errorf("GetReservation(%d after the pass) = %v, want a row", p.ProgramID, err)
		}
	}
	if _, err := f.Reservations.GetReservation(ctx, unmatched.Site, unmatched.ProgramID); !errors.Is(err, store.ErrNotFound) {
		t.Errorf("GetReservation(unmatched after the pass) = %v, want ErrNotFound", err)
	}

	if err := f.Bumper.BumpRulerInputRevision(ctx, invested.Site); err != nil {
		t.Fatalf("BumpRulerInputRevision: %v", err)
	}
	if err := f.Reservations.PutIntent(ctx, invested.Site, invested.ProgramID, reservation.IntentSkip); err != nil {
		t.Fatalf("PutIntent(after the bump) = %v", err)
	}
	if result := applyEmptyPlan(t, f.Pass, invested.Site, read); !result.InputRevisionChanged {
		t.Errorf("ApplyPass(read before the bump) = %+v, want InputRevisionChanged even though an intent write came last", result)
	}
	if result := applyEmptyPlan(t, f.Pass, invested.Site, currentRulerInputRevision(t, f.Pass, invested.Site)); result.InputRevisionChanged {
		t.Errorf("ApplyPass(fresh read) = %+v, want it committed", result)
	}
}

func runRulerRevisionMismatch(t *testing.T, newStore NewRulerPassStore) {
	f := newStore(t)
	ctx := context.Background()
	ruleID := f.NewRule(t, "stale revision", false, 0)
	existing := f.NewProgram(t, "existing row")
	created := f.NewProgram(t, "would be created")
	seedRulerReservation(t, f, existing, ruleID, json.RawMessage(`{"priority":1}`))
	stale := currentRulerInputRevision(t, f.Pass, existing.Site)
	if err := f.Bumper.BumpRulerInputRevision(ctx, existing.Site); err != nil {
		t.Fatalf("BumpRulerInputRevision: %v", err)
	}
	snapshotStart := time.Date(2020, time.January, 2, 3, 4, 5, 0, time.UTC)
	projectionStart := snapshotStart.Add(25 * time.Hour)
	f.SetProgramStarts(t, created, snapshotStart, projectionStart)
	result, err := f.Pass.ApplyPass(ctx, existing.Site, store.RulerPassPlan{
		InputRevision:      stale,
		SnapshotProgramIDs: []int64{created.ProgramID},
		ExistingProgramIDs: []int64{existing.ProgramID},
		Reservations: []store.RulerReservationInput{{
			ProgramID: created.ProgramID, RuleID: &ruleID, Base: json.RawMessage(`{"priority":2}`),
		}},
		DeleteProgramIDs:  []int64{existing.ProgramID},
		Now:               time.Now().UTC(),
		MaxDeletesPerPass: 0,
		BreakerName:       breaker.RulerDeletes,
	})
	if err != nil || !result.InputRevisionChanged {
		t.Fatalf("ApplyPass(stale revision) = %+v, %v, want InputRevisionChanged", result, err)
	}
	if _, err := f.Reservations.GetReservation(ctx, created.Site, created.ProgramID); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("GetReservation(created by stale pass) = %v, want ErrNotFound", err)
	}
	if _, err := f.Reservations.GetReservation(ctx, existing.Site, existing.ProgramID); err != nil {
		t.Fatalf("GetReservation(existing after stale pass) = %v, want row preserved", err)
	}
	// スナップショットは射影と開始がずれているので、再利用の候補として SnapshotStartAt が読める。
	// 古い pass がスナップショットを upsert していたら、SnapshotStartAt は射影の開始へ変わる。
	rows, err := f.Pass.ListProgramIDReuses(ctx, created.Site, snapshotStart.Add(31*time.Minute))
	if err != nil {
		t.Fatalf("ListProgramIDReuses(after stale pass): %v", err)
	}
	if len(rows) != 1 || rows[0].ProgramID != created.ProgramID || !rows[0].SnapshotStartAt.Equal(snapshotStart) {
		got := make([]string, 0, len(rows))
		for _, row := range rows {
			got = append(got, fmt.Sprintf("{ProgramID:%d SnapshotStartAt:%s}", row.ProgramID, row.SnapshotStartAt.UTC().Format(time.RFC3339Nano)))
		}
		t.Fatalf("ListProgramIDReuses(after stale pass) = %d rows %v, want 1 row {ProgramID:%d SnapshotStartAt:%s} (snapshot unchanged)",
			len(rows), got, created.ProgramID, snapshotStart.UTC().Format(time.RFC3339Nano))
	}
	if tripped, err := f.Breakers.IsTripped(ctx, existing.Site, breaker.RulerDeletes); err != nil || tripped {
		t.Fatalf("IsTripped(after stale pass) = (%t, %v), want false", tripped, err)
	}
}

func runRulerBump(t *testing.T, newStore NewRulerPassStore) {
	f := newStore(t)
	ctx := context.Background()
	program := f.NewProgram(t, "bump")
	before := currentRulerInputRevision(t, f.Pass, program.Site)
	if err := f.Bumper.BumpRulerInputRevision(ctx, program.Site); err != nil {
		t.Fatalf("BumpRulerInputRevision: %v", err)
	}
	if got := currentRulerInputRevision(t, f.Pass, program.Site) - before; got != 1 {
		t.Fatalf("revision delta after one bump = %d, want 1", got)
	}
}

func runRulerEvaluationReads(t *testing.T, newStore NewRulerPassStore) {
	f := newStore(t)
	ctx := context.Background()
	low := f.NewRule(t, "low", false, 0)
	high := f.NewRule(t, "high", true, 0.5)
	tie := f.NewRule(t, "tie", false, 0)
	disabled := f.NewRule(t, "disabled", false, 0)
	f.SetRuleOrder(t, low, true, 1)
	f.SetRuleOrder(t, high, true, 5)
	f.SetRuleOrder(t, tie, true, 5)
	f.SetRuleOrder(t, disabled, false, 10)
	rules, err := f.Pass.ListEnabled(ctx)
	if err != nil || !slices.Equal(ruleIDs(rules), []int64{high, tie, low}) {
		t.Fatalf("ListEnabled() = (%v, %v), want rule IDs [%d %d %d]", rules, err, high, tie, low)
	}
	if !rules[0].DedupeEnabled || rules[0].Priority != 5 || rules[0].KeepOriginal != "always" {
		t.Fatalf("winning rule options = %+v", rules[0])
	}
	skipped := f.NewProgram(t, "skipped")
	other := f.NewProgram(t, "not a delete candidate")
	if err := f.Reservations.PutIntent(ctx, skipped.Site, skipped.ProgramID, "skip"); err != nil {
		t.Fatal(err)
	}
	intents, err := f.Pass.ListProgramIntents(ctx, skipped.Site)
	if err != nil || len(intents) != 1 || intents[0].ProgramID != skipped.ProgramID || intents[0].Action != "skip" {
		t.Fatalf("ListProgramIntents() = (%v, %v), want skip intent for %d", intents, err, skipped.ProgramID)
	}
	if intents, err := f.Pass.ListProgramIntents(ctx, "another-site"); err != nil || len(intents) != 0 {
		t.Fatalf("ListProgramIntents(other site) = (%v, %v), want empty", intents, err)
	}
	ids, err := f.Pass.ListProjectedProgramIDs(ctx, other.Site, []int64{skipped.ProgramID, -1})
	if err != nil || !slices.Equal(ids, []int64{skipped.ProgramID}) {
		t.Fatalf("ListProjectedProgramIDs() = (%v, %v), want [%d]", ids, err, skipped.ProgramID)
	}
	for _, ids := range [][]int64{nil, {skipped.ProgramID}} {
		if got, err := f.Pass.ListProjectedProgramIDs(ctx, "another-site", ids); err != nil || len(got) != 0 {
			t.Fatalf("ListProjectedProgramIDs(other site, %v) = (%v, %v), want empty", ids, got, err)
		}
	}
}

func runRulerFulfilled(t *testing.T, newStore NewRulerPassStore) {
	f := newStore(t)
	ctx := context.Background()
	program := f.NewProgram(t, "fulfilled event")
	rule := f.NewRule(t, "fulfilled event", false, 0)
	recording := f.NewFinishedRecording(t, rule, program, program.Title)
	if ids, err := f.Pass.ListFulfilledProgramIDs(ctx, program.Site); err != nil || len(ids) != 0 {
		t.Fatalf("ListFulfilledProgramIDs(before original commit) = (%v, %v), want empty", ids, err)
	}
	f.CommitOriginal(t, recording)
	if ids, err := f.Pass.ListFulfilledProgramIDs(ctx, program.Site); err != nil || !slices.Equal(ids, []int64{program.ProgramID}) {
		t.Fatalf("ListFulfilledProgramIDs(after original commit) = (%v, %v), want [%d]", ids, err, program.ProgramID)
	}
	if ids, err := f.Pass.ListFulfilledProgramIDs(ctx, "another-site"); err != nil || len(ids) != 0 {
		t.Fatalf("ListFulfilledProgramIDs(other site) = (%v, %v), want empty", ids, err)
	}
}
