package ruler

import (
	"context"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fetburner/rokuban/internal/jobq"
	"github.com/fetburner/rokuban/internal/jobs"
	"github.com/fetburner/rokuban/internal/store"
	"github.com/fetburner/rokuban/internal/store/pgstore/pgstoretest"
	"github.com/fetburner/rokuban/internal/testutil"
)

func TestRunPass_RuleEditDuringPassReevaluates(t *testing.T) {
	pool := testutil.SetupDB(t)
	ctx := context.Background()
	insertRevisionTestPrograms(t, pool, ctx)
	rules := pgstoretest.Rules(pool, []string{store.DefaultSite}...)
	rule, err := rules.Create(ctx, revisionTestRuleInput("P"))
	if err != nil {
		t.Fatalf("creating rule: %v", err)
	}
	r := newRevisionTestRuler(pool)

	changed := false
	beforeRulerWriteTx = func() {
		if changed {
			return
		}
		changed = true
		if _, err := rules.Update(ctx, rule.ID, revisionTestRuleInput("Q")); err != nil {
			t.Fatalf("editing rule during pass: %v", err)
		}
	}
	t.Cleanup(func() { beforeRulerWriteTx = nil })

	if err := r.runPassForSite(ctx, store.DefaultSite); err != nil {
		t.Fatalf("runPassForSite: %v", err)
	}
	assertRevisionTestReservations(t, pool, ctx, 2)
}

func TestRunPass_RuleDeleteDuringPassReevaluates(t *testing.T) {
	pool := testutil.SetupDB(t)
	ctx := context.Background()
	insertRevisionTestPrograms(t, pool, ctx)
	rules := pgstoretest.Rules(pool, []string{store.DefaultSite}...)
	rule, err := rules.Create(ctx, revisionTestRuleInput("P"))
	if err != nil {
		t.Fatalf("creating rule: %v", err)
	}
	r := newRevisionTestRuler(pool)

	deleted := false
	beforeRulerWriteTx = func() {
		if deleted {
			return
		}
		deleted = true
		if _, err := rules.Delete(ctx, rule.ID); err != nil {
			t.Fatalf("deleting rule during pass: %v", err)
		}
	}
	t.Cleanup(func() { beforeRulerWriteTx = nil })

	if err := r.runPassForSite(ctx, store.DefaultSite); err != nil {
		t.Fatalf("runPassForSite: %v", err)
	}
	ids := readRevisionTestReservations(t, pool, ctx)
	if len(ids) != 0 {
		t.Fatalf("reservation program IDs = %v, want none after rule deletion", ids)
	}
}

func TestRunPass_StalePassCannotOverwriteNewerPass(t *testing.T) {
	pool := testutil.SetupDB(t)
	ctx := context.Background()
	insertRevisionTestPrograms(t, pool, ctx)
	rules := pgstoretest.Rules(pool, []string{store.DefaultSite}...)
	rule, err := rules.Create(ctx, revisionTestRuleInput("P"))
	if err != nil {
		t.Fatalf("creating rule: %v", err)
	}
	r := newRevisionTestRuler(pool)
	newerPassRan := false
	beforeRulerWriteTx = func() {
		if newerPassRan {
			return
		}
		newerPassRan = true
		if _, err := rules.Update(ctx, rule.ID, revisionTestRuleInput("Q")); err != nil {
			t.Fatalf("editing rule during old pass: %v", err)
		}
		hook := beforeRulerWriteTx
		beforeRulerWriteTx = nil
		err := r.runPassForSite(ctx, store.DefaultSite)
		beforeRulerWriteTx = hook
		if err != nil {
			t.Fatalf("running newer pass: %v", err)
		}
	}
	t.Cleanup(func() { beforeRulerWriteTx = nil })

	if err := r.runPassForSite(ctx, store.DefaultSite); err != nil {
		t.Fatalf("runPassForSite: %v", err)
	}
	assertRevisionTestReservations(t, pool, ctx, 2)
}

func TestRunPass_InputRevisionMismatchLimit(t *testing.T) {
	pool := testutil.SetupDB(t)
	ctx := context.Background()
	insertRevisionTestPrograms(t, pool, ctx)
	if _, err := pgstoretest.Rules(pool, []string{store.DefaultSite}...).Create(ctx, revisionTestRuleInput("P")); err != nil {
		t.Fatalf("creating rule: %v", err)
	}
	r := newRevisionTestRuler(pool)
	mismatches := 0
	beforeRulerWriteTx = func() {
		mismatches++
		if err := pgstoretest.Reservations(pool).BumpRulerInputRevision(ctx, store.DefaultSite); err != nil {
			t.Fatalf("bumping input revision: %v", err)
		}
	}
	t.Cleanup(func() { beforeRulerWriteTx = nil })

	err := r.runPassForSite(ctx, store.DefaultSite)
	if err == nil {
		t.Fatal("runPassForSite() error = nil, want error after repeated revision changes")
	}
	if mismatches != 3 {
		t.Fatalf("revision mismatches = %d, want 3", mismatches)
	}
	ids := readRevisionTestReservations(t, pool, ctx)
	if len(ids) != 0 {
		t.Fatalf("reservations after failed pass = %v, want none", ids)
	}
}

// 評価のたびに意図が書き換わっても予約は確定し、少し後にもう一度評価する。
func TestPassWorker_IntentWritesDuringPassCommitAndRerun(t *testing.T) {
	pool := testutil.SetupDB(t)
	ctx := context.Background()
	insertRevisionTestPrograms(t, pool, ctx)
	if _, err := pgstoretest.Rules(pool, []string{store.DefaultSite}...).Create(ctx, revisionTestRuleInput("P")); err != nil {
		t.Fatalf("creating rule: %v", err)
	}
	w := newRevisionTestWorker(pool)
	evaluations := 0
	beforeRulerWriteTx = func() {
		evaluations++
		if err := pgstoretest.Reservations(pool).PutIntent(ctx, store.DefaultSite, 2, "record"); err != nil {
			t.Fatalf("writing intent during pass: %v", err)
		}
	}
	t.Cleanup(func() { beforeRulerWriteTx = nil })

	err := w.Work(ctx, jobs.RulerPassArgs{Site: store.DefaultSite})
	if delay, ok := jobq.SnoozeDelay(err); !ok || delay != time.Second {
		t.Fatalf("Work() = %v, want a 1s snooze after an intent write during the pass", err)
	}
	if evaluations != 1 {
		t.Errorf("evaluations = %d, want 1 (the plan is committed, not retried)", evaluations)
	}
	assertRevisionTestReservations(t, pool, ctx, 1)

	beforeRulerWriteTx = nil
	if err := w.Work(ctx, jobs.RulerPassArgs{Site: store.DefaultSite}); err != nil {
		t.Fatalf("second Work() = %v, want nil once the inputs stop changing", err)
	}
	if ids := readRevisionTestReservations(t, pool, ctx); len(ids) != 2 {
		t.Fatalf("reservations after the second pass = %v, want both programs", ids)
	}
}

// ルールなどの入力が変わり続けて諦めたパスも、次の定期パスを待たずに評価し直す。
func TestPassWorker_InputRevisionMismatchLimitReruns(t *testing.T) {
	pool := testutil.SetupDB(t)
	ctx := context.Background()
	w := newRevisionTestWorker(pool)
	beforeRulerWriteTx = func() {
		if err := pgstoretest.Reservations(pool).BumpRulerInputRevision(ctx, store.DefaultSite); err != nil {
			t.Fatalf("bumping input revision: %v", err)
		}
	}
	t.Cleanup(func() { beforeRulerWriteTx = nil })

	err := w.Work(ctx, jobs.RulerPassArgs{Site: store.DefaultSite})
	if delay, ok := jobq.SnoozeDelay(err); !ok || delay != time.Second {
		t.Fatalf("Work() = %v, want a 1s snooze after giving up", err)
	}
}

func newRevisionTestWorker(pool *pgxpool.Pool) *PassWorker {
	reservations := pgstoretest.Reservations(pool)
	return &PassWorker{
		Stores:         Stores{RulerPass: reservations, ProgramSearch: pgstoretest.EPG(pool)},
		Breakers:       pgstoretest.Breakers(pool),
		NeverScheduled: pgstoretest.NeverScheduledEvents(pool),
		LoopMarkers:    reservations,
	}
}

func revisionTestRuleInput(keyword string) store.RuleInput {
	return store.RuleInput{
		Name:  "revision test",
		Sites: []string{store.DefaultSite},
		TextMatches: []store.RuleTextMatch{{
			Target: "name", Mode: "keyword", Value: keyword, CaseSensitive: true,
		}},
	}
}

func insertRevisionTestPrograms(t *testing.T, pool *pgxpool.Pool, ctx context.Context) {
	t.Helper()
	if _, err := pool.Exec(ctx, `
INSERT INTO epg_services (site, network_id, service_id, type, logo_id, remote_control_key_id, name, channel_type, channel, has_logo_data)
VALUES ($1, 32736, 1024, 1, 0, 1, 'テスト局', 'GR', '27', false)
ON CONFLICT (site, network_id, service_id) DO NOTHING`, store.DefaultSite); err != nil {
		t.Fatalf("inserting service fixture: %v", err)
	}
	startAt := time.Now().Add(24 * time.Hour)
	for _, program := range []struct {
		id    int64
		name  string
		event int32
	}{{1, "P program", 1}, {2, "Q program", 2}} {
		if _, err := pool.Exec(ctx, `
INSERT INTO epg_programs (
  site, program_id, network_id, service_id, event_id,
  start_at, duration_ms, end_at, is_free, name, description
) VALUES ($1, $2, 32736, 1024, $3, $4::timestamptz, 1800000, $4::timestamptz + interval '30 minutes', true, $5, '')`,
			store.DefaultSite, program.id, program.event, startAt, program.name); err != nil {
			t.Fatalf("inserting program %d fixture: %v", program.id, err)
		}
	}
}

func newRevisionTestRuler(pool *pgxpool.Pool) *Ruler {
	passes := pgstoretest.Reservations(pool)
	return New([]string{store.DefaultSite}, passes, pgstoretest.Breakers(pool), nil, nil, nil, pgstoretest.EPG(pool))
}

func assertRevisionTestReservations(t *testing.T, pool *pgxpool.Pool, ctx context.Context, want int64) {
	t.Helper()
	ids := readRevisionTestReservations(t, pool, ctx)
	if len(ids) != 1 || ids[0] != want {
		t.Fatalf("reservation program IDs = %v, want [%d]", ids, want)
	}
}

func readRevisionTestReservations(t *testing.T, pool *pgxpool.Pool, ctx context.Context) []int64 {
	t.Helper()
	rows, err := pool.Query(ctx, `SELECT program_id FROM reservations WHERE site = $1 ORDER BY program_id`, store.DefaultSite)
	if err != nil {
		t.Fatalf("querying reservations: %v", err)
	}
	defer rows.Close()
	var ids []int64
	for rows.Next() {
		var id int64
		if err := rows.Scan(&id); err != nil {
			t.Fatalf("scanning reservation: %v", err)
		}
		ids = append(ids, id)
	}
	if err := rows.Err(); err != nil {
		t.Fatalf("reading reservations: %v", err)
	}
	return ids
}
