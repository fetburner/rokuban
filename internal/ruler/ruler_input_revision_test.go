package ruler

import (
	"context"
	"errors"
	"fmt"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fetburner/rokuban/internal/breaker"
	"github.com/fetburner/rokuban/internal/db/dbtest"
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

// markerHook は MarkRulerPasses に割り込む。Work の確定の後・終わりの前にあたる。
type markerHook struct {
	store.LoopMarkers
	mark func() error
}

func (m markerHook) MarkRulerPasses(context.Context, []string) error { return m.mark() }

// passHook は指定した呼び出しだけを差し替える。
type passHook struct {
	store.RulerPass
	prune    func() error
	apply    func() error
	revision func() error
}

func (p passHook) PruneEndedSnapshots(ctx context.Context, site string, before time.Time) (int64, error) {
	if p.prune != nil {
		if err := p.prune(); err != nil {
			return 0, err
		}
	}
	return p.RulerPass.PruneEndedSnapshots(ctx, site, before)
}

func (p passHook) ApplyPass(ctx context.Context, site string, plan store.RulerPassPlan) (store.RulerPassResult, error) {
	if p.apply != nil {
		if err := p.apply(); err != nil {
			return store.RulerPassResult{}, err
		}
	}
	return p.RulerPass.ApplyPass(ctx, site, plan)
}

func (p passHook) GetRulerInputRevision(ctx context.Context, site string) (int64, error) {
	if p.revision != nil {
		if err := p.revision(); err != nil {
			return 0, err
		}
	}
	return p.RulerPass.GetRulerInputRevision(ctx, site)
}

var errInjected = errors.New("injected failure")

// setupRevisionTestRule は 2 番組と、keyword に当たる番組を予約するルールを用意する。
func setupRevisionTestRule(t *testing.T, ctx context.Context, keyword string) *pgxpool.Pool {
	t.Helper()
	pool := testutil.SetupDB(t)
	insertRevisionTestPrograms(t, pool, ctx)
	if _, err := pgstoretest.Rules(pool, []string{store.DefaultSite}...).Create(ctx, revisionTestRuleInput(keyword)); err != nil {
		t.Fatalf("creating rule: %v", err)
	}
	return pool
}

func setRevisionTestHook(t *testing.T, hook func()) {
	t.Helper()
	beforeRulerWriteTx = hook
	t.Cleanup(func() { beforeRulerWriteTx = nil })
}

func requireSnooze(t *testing.T, err error) {
	t.Helper()
	if delay, ok := jobq.SnoozeDelay(err); !ok || delay != time.Second {
		t.Fatalf("Work() = %v, want a 1s snooze", err)
	}
}

// 確定の後の GC や成功時刻の記録が失敗しても、意図が変わっていれば評価し直す。
// 変わっていなければ失敗をそのまま返す。
func TestPassWorker_FailureAfterCommit(t *testing.T) {
	failures := map[string]func(*PassWorker){
		"gc": func(w *PassWorker) {
			w.RulerPass = passHook{RulerPass: w.RulerPass, prune: func() error { return errInjected }}
		},
		"marker": func(w *PassWorker) {
			w.LoopMarkers = markerHook{LoopMarkers: w.LoopMarkers, mark: func() error { return errInjected }}
		},
	}
	for name, inject := range failures {
		for _, changed := range []bool{true, false} {
			t.Run(fmt.Sprintf("%s/changed=%t", name, changed), func(t *testing.T) {
				ctx := context.Background()
				pool := setupRevisionTestRule(t, ctx, "P")
				w := newRevisionTestWorker(pool)
				inject(w)
				if changed {
					setRevisionTestHook(t, func() {
						if err := pgstoretest.Reservations(pool).PutIntent(ctx, store.DefaultSite, 2, "record"); err != nil {
							t.Fatalf("writing intent during pass: %v", err)
						}
					})
				}

				err := w.Work(ctx, jobs.RulerPassArgs{Site: store.DefaultSite})
				if changed {
					requireSnooze(t, err)
				} else if _, snoozed := jobq.SnoozeDelay(err); snoozed || !errors.Is(err, errInjected) {
					t.Fatalf("Work() = %v, want the injected failure", err)
				}
				assertRevisionTestReservations(t, pool, ctx, 1)
			})
		}
	}
}

// 予約の確定の後、Work が終わる前に書かれた意図も、次の Work が反映する。
func TestPassWorker_IntentWriteAfterCommitReruns(t *testing.T) {
	ctx := context.Background()
	pool := setupRevisionTestRule(t, ctx, "P")
	w := newRevisionTestWorker(pool)
	markers := w.LoopMarkers
	w.LoopMarkers = markerHook{LoopMarkers: markers, mark: func() error {
		return pgstoretest.Reservations(pool).PutIntent(ctx, store.DefaultSite, 2, "record")
	}}

	requireSnooze(t, w.Work(ctx, jobs.RulerPassArgs{Site: store.DefaultSite}))
	assertRevisionTestReservations(t, pool, ctx, 1)

	w.LoopMarkers = markers
	if err := w.Work(ctx, jobs.RulerPassArgs{Site: store.DefaultSite}); err != nil {
		t.Fatalf("second Work() = %v, want nil", err)
	}
	if ids := readRevisionTestReservations(t, pool, ctx); len(ids) != 2 {
		t.Fatalf("reservations after the second pass = %v, want both programs", ids)
	}
}

// 版を読み直せなければ、変わっていないと断定せずに評価し直す。
func TestPassWorker_RevisionRereadFailureReruns(t *testing.T) {
	ctx := context.Background()
	pool := setupRevisionTestRule(t, ctx, "P")
	w := newRevisionTestWorker(pool)
	reads := 0
	w.RulerPass = passHook{RulerPass: w.RulerPass, revision: func() error {
		if reads++; reads > 1 {
			return errInjected
		}
		return nil
	}}

	requireSnooze(t, w.Work(ctx, jobs.RulerPassArgs{Site: store.DefaultSite}))
}

// ApplyPass が失敗し続けるときは、意図が書き換わり続けていても失敗を返す。
func TestPassWorker_ApplyFailureUnderIntentWritesFails(t *testing.T) {
	ctx := context.Background()
	pool := setupRevisionTestRule(t, ctx, "P")
	w := newRevisionTestWorker(pool)
	attempts := 0
	w.RulerPass = passHook{RulerPass: w.RulerPass, apply: func() error {
		attempts++
		if err := pgstoretest.Reservations(pool).PutIntent(ctx, store.DefaultSite, 2, "record"); err != nil {
			t.Fatalf("writing intent during pass: %v", err)
		}
		return errInjected
	}}

	err := w.Work(ctx, jobs.RulerPassArgs{Site: store.DefaultSite})
	if _, snoozed := jobq.SnoozeDelay(err); snoozed || !errors.Is(err, errInjected) || errors.Is(err, errInputChanged) {
		t.Fatalf("Work() = %v, want the apply failure", err)
	}
	if attempts != 3 {
		t.Errorf("ApplyPass attempts = %d, want 3", attempts)
	}
}

// 読み取りの後に録画の意図が取り消された番組の予約は作らない。
func TestPassWorker_RecordIntentCancelledDuringPass(t *testing.T) {
	ctx := context.Background()
	pool := setupRevisionTestRule(t, ctx, "P")
	reservations := pgstoretest.Reservations(pool)
	if err := reservations.PutIntent(ctx, store.DefaultSite, 2, "record"); err != nil {
		t.Fatalf("PutIntent: %v", err)
	}
	setRevisionTestHook(t, func() {
		if err := reservations.DeleteIntent(ctx, store.DefaultSite, 2); err != nil {
			t.Fatalf("deleting intent during pass: %v", err)
		}
	})

	requireSnooze(t, newRevisionTestWorker(pool).Work(ctx, jobs.RulerPassArgs{Site: store.DefaultSite}))
	assertRevisionTestReservations(t, pool, ctx, 1)
}

// 読み取りの後に除外が取り消された予約は、上限を超える件数でも消さず、ブレーカーも発動しない。
func TestPassWorker_SkipCancelledDuringPass(t *testing.T) {
	ctx := context.Background()
	pool := setupRevisionTestRule(t, ctx, "program")
	reservations := pgstoretest.Reservations(pool)
	w := newRevisionTestWorker(pool)
	w.Config.MaxDeletesPerPass = 1
	if err := w.Work(ctx, jobs.RulerPassArgs{Site: store.DefaultSite}); err != nil {
		t.Fatalf("first Work() = %v", err)
	}
	for _, id := range []int64{1, 2} {
		if err := reservations.PutIntent(ctx, store.DefaultSite, id, "skip"); err != nil {
			t.Fatalf("PutIntent(skip %d): %v", id, err)
		}
	}
	setRevisionTestHook(t, func() {
		for _, id := range []int64{1, 2} {
			if err := reservations.DeleteIntent(ctx, store.DefaultSite, id); err != nil {
				t.Fatalf("deleting intent during pass: %v", err)
			}
		}
	})

	requireSnooze(t, w.Work(ctx, jobs.RulerPassArgs{Site: store.DefaultSite}))
	if ids := readRevisionTestReservations(t, pool, ctx); len(ids) != 2 {
		t.Fatalf("reservations = %v, want both kept", ids)
	}
	if tripped, err := pgstoretest.Breakers(pool).IsTripped(ctx, store.DefaultSite, breaker.RulerDeletes); err != nil || tripped {
		t.Fatalf("IsTripped() = %t, %v, want false", tripped, err)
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

type recordingEnqueuer struct {
	result jobq.Result
	err    error
	args   []jobq.Args
}

func (e *recordingEnqueuer) Enqueue(_ context.Context, args jobq.Args, _ ...jobq.EnqueueOpt) (jobq.Result, error) {
	if _, ok := args.(jobs.RulerPassArgs); !ok {
		return jobq.Result{}, nil // reconcile_pass のヒント
	}
	e.args = append(e.args, args)
	return e.result, e.err
}

// 合流の期限を過ぎたジョブは、走らせ直さずに投入し直して終わる。走らせ直し続けると、書き込みが
// 続く間は期限ごとのヒントの行が終わらずに溜まり、別の site を待たせる。
func TestPassWorker_RerunHandsOffAfterCoalesceWindow(t *testing.T) {
	pool := testutil.SetupDB(t)
	args := jobs.RulerPassArgs{Site: store.DefaultSite}
	window := args.Spec().CoalesceWindow
	beforeRulerWriteTx = func() {
		if err := pgstoretest.Reservations(pool).BumpRulerInputRevision(context.Background(), store.DefaultSite); err != nil {
			t.Fatalf("bumping input revision: %v", err)
		}
	}
	t.Cleanup(func() { beforeRulerWriteTx = nil })
	young, old := context.Background(), jobq.WithEnqueuedAt(context.Background(), time.Now().Add(-3*window))
	for _, tc := range []struct {
		name     string
		ctx      context.Context
		enqueuer recordingEnqueuer
		enqueued int
		snoozed  bool
	}{
		{"投入時刻が不明なら走らせ直す", young, recordingEnqueuer{}, 0, true},
		{"期限の中なら自分に合流するので走らせ直す", jobq.WithEnqueuedAt(young, time.Now()), recordingEnqueuer{}, 0, true},
		{"期限を過ぎたら新しい行に渡す", old, recordingEnqueuer{}, 1, false},
		{"別の行に合流しても終わる", old, recordingEnqueuer{result: jobq.Result{Coalesced: true}}, 1, false},
		{"投入の失敗では走らせ直す", old, recordingEnqueuer{err: errors.New("enqueue failed")}, 1, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			w := newRevisionTestWorker(pool)
			w.Enqueuer = &tc.enqueuer
			err := w.Work(tc.ctx, args)
			if _, snoozed := jobq.SnoozeDelay(err); snoozed != tc.snoozed || (!snoozed && err != nil) {
				t.Errorf("Work() = %v, want snoozed = %t", err, tc.snoozed)
			}
			if len(tc.enqueuer.args) != tc.enqueued {
				t.Errorf("enqueued ruler_pass = %v, want %d", tc.enqueuer.args, tc.enqueued)
			}
		})
	}
}

// blockingRevision は、指定した site の評価を入力の版の読み取りで止める。
type blockingRevision struct {
	store.RulerPass
	site    string
	entered chan struct{}
	release chan struct{}
}

func (b *blockingRevision) GetRulerInputRevision(ctx context.Context, site string) (int64, error) {
	if site == b.site {
		b.entered <- struct{}{}
		<-b.release
	}
	return b.RulerPass.GetRulerInputRevision(ctx, site)
}

// 評価が止まった site の行は、2 件目から評価せずに枠を返す。別の site の評価は進む。
func TestPassWorker_StalledSiteHoldsOneSlot(t *testing.T) {
	pool := testutil.SetupDB(t)
	w := newRevisionTestWorker(pool)
	blocking := &blockingRevision{RulerPass: w.RulerPass, site: "stalled", entered: make(chan struct{}, 8), release: make(chan struct{})}
	w.RulerPass = blocking
	enqueuer := &recordingEnqueuer{}
	w.Enqueuer = enqueuer
	stalled := jobs.RulerPassArgs{Site: "stalled"}
	first := make(chan error, 1)
	go func() { first <- w.Work(context.Background(), stalled) }()
	<-blocking.entered

	// 止まった site の 2 件目以降が評価に入ると release を待ち続けるので、別の goroutine で待つ。
	work := func(ctx context.Context, args jobs.RulerPassArgs) error {
		t.Helper()
		done := make(chan error, 1)
		go func() { done <- w.Work(ctx, args) }()
		select {
		case err := <-done:
			return err
		case <-time.After(10 * time.Second):
			close(blocking.release)
			t.Fatalf("Work(%q) did not return while another job of the stalled site was running", args.Site)
			return nil
		}
	}
	requireSnooze(t, work(jobq.WithEnqueuedAt(context.Background(), time.Now()), stalled))
	old := jobq.WithEnqueuedAt(context.Background(), time.Now().Add(-3*stalled.Spec().CoalesceWindow))
	if err := work(old, stalled); err != nil || len(enqueuer.args) != 1 {
		t.Errorf("Work() of an old job = %v with %d enqueues, want nil with 1", err, len(enqueuer.args))
	}
	if err := work(context.Background(), jobs.RulerPassArgs{Site: store.DefaultSite}); err != nil {
		t.Errorf("Work() of another site = %v, want nil", err)
	}

	close(blocking.release)
	if err := <-first; err != nil {
		t.Errorf("stalled Work() = %v, want nil after the stall ends", err)
	}
	if err := work(context.Background(), stalled); err != nil {
		t.Errorf("Work() after the stall = %v, want nil", err)
	}
}

// 止まった site が終了済みの番組の行ロックを持っていても、別の site の Work は GC で待たない。
func TestPassWorker_GCDoesNotWaitForStalledSite(t *testing.T) {
	ctx := context.Background()
	pool := testutil.SetupDB(t)
	sites := []string{"stalled", store.DefaultSite}
	for i, site := range sites {
		dbtest.ProgramSnapshot(t, pool, int64(i+1), func(p *dbtest.ProgramSnapshotParams) {
			p.Site = site
			p.StartAt = time.Now().Add(-48 * time.Hour)
		})
	}
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatalf("beginning the stalled transaction: %v", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if _, err := tx.Exec(ctx, `SELECT 1 FROM program_snapshots WHERE site = $1 FOR UPDATE`, "stalled"); err != nil {
		t.Fatalf("locking the stalled site's snapshot: %v", err)
	}

	workCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	if err := newRevisionTestWorker(pool).Work(workCtx, jobs.RulerPassArgs{Site: store.DefaultSite}); err != nil {
		t.Fatalf("Work() of another site = %v, want nil", err)
	}
	for site, want := range map[string]int{"stalled": 1, store.DefaultSite: 0} {
		var n int
		if err := pool.QueryRow(ctx, `SELECT count(*) FROM program_snapshots WHERE site = $1`, site).Scan(&n); err != nil {
			t.Fatalf("counting snapshots of %q: %v", site, err)
		}
		if n != want {
			t.Errorf("snapshots of %q = %d, want %d", site, n, want)
		}
	}
}
