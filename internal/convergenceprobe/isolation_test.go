package convergenceprobe_test

import (
	"bytes"
	"context"
	"net/http"
	"os"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/fetburner/rokuban/internal/jobq"
	"github.com/fetburner/rokuban/internal/jobq/riveradapter"
	"github.com/fetburner/rokuban/internal/jobs"
)

// 2 つの site（健全側 site と故障させる peerSite）を 1 プロセスで持ち、片方の故障が
// もう片方の予約と取り込みを遅らせるかを測る。
const (
	peerSite = "other"

	// peer 側の番組。故障中に起こして、復旧後の収束を測る。
	peerReserved = 250
	peerRecorded = 260

	isolationTrials = 10

	// 健全側の目標。予約が mirakc に届くまでは平常時 0.1 秒台なので、5 秒で劣化と数える。
	targetReflected = 5 * time.Second
)

const (
	sqlReservedOn = `SELECT EXISTS (SELECT 1 FROM schedule_sync WHERE site = $1 AND program_id = $2 AND state = 'scheduled')`
	sqlIngestedOn = `SELECT EXISTS (
	  SELECT 1 FROM recordings r
	  JOIN media_assets a ON a.recording_id = r.id AND a.kind = 'original'
	  JOIN media_asset_copies c ON c.media_asset_id = a.id AND c.state = 'active'
	  WHERE r.site = $1 AND r.service_id = $2 AND r.event_id = $3)`
)

type healthy struct {
	reflected, reservation, ingest *series
}

func newHealthy(name string) healthy {
	return healthy{
		reflected:   &series{name: name + "/healthy-reservation-mirakc", target: targetReflected},
		reservation: &series{name: name + "/healthy-reservation", target: targetSteadyReservation},
		ingest:      &series{name: name + "/healthy-ingest", target: targetSteady},
	}
}

// trial は健全側で予約と録画の終了を 1 件ずつ起こして測る。
func (h healthy) trial(t *testing.T, s *stack, i int) {
	t.Helper()
	origin := time.Now()
	s.reserve(t, 20+i)
	h.reflected.add(t, s.observeMirakc(t, origin, 20+i))
	h.reservation.add(t, s.observe(t, origin, targetHardKill, sqlReserved, programID(20+i)))
	origin = time.Now()
	s.finishRecord(t, 100+i)
	h.ingest.add(t, s.observe(t, origin, targetHardKill, sqlIngestedOn, site, mockServiceID, 100+i))
	s.verifyOriginal(t, 100+i)
}

func (h healthy) summary(t *testing.T) {
	h.reflected.summary(t)
	h.reservation.summary(t)
	h.ingest.summary(t)
}

// recovery は peer 側の故障を戻してから、故障中に起こした予約と録画が収束するまでを測る。
func recovery(t *testing.T, s *stack, name string, restore func()) {
	t.Helper()
	reservation := &series{name: name + "/peer-recovery-reservation", target: targetRecovered}
	ingest := &series{name: name + "/peer-recovery-ingest", target: targetRecovered}
	origin := time.Now()
	restore()
	var wg sync.WaitGroup
	wg.Go(func() {
		reservation.add(t, s.observe(t, origin, targetHardKill, sqlReservedOn, peerSite, programID(peerReserved)))
	})
	wg.Go(func() {
		ingest.add(t, s.observe(t, origin, targetHardKill, sqlIngestedOn, peerSite, mockServiceID, peerRecorded))
	})
	wg.Wait()
	reservation.summary(t)
	ingest.summary(t)
}

// peerDown は peer の mirakc を cut で切ったまま健全側を測り、restore 後の peer の収束を測る。
func peerDown(t *testing.T, name string, cut func(*testing.T, *stack)) {
	s := newSitedStack(t, name, mockPrograms, "")
	cut(t, s)
	s.putIntent(t, peerSite, peerReserved, "record")
	s.finishRecordOn(t, s.peerMock, peerRecorded)
	h := newHealthy(name)
	for i := range isolationTrials {
		jitter()
		h.trial(t, s, i)
	}
	if s.query(t, sqlReservedOn, peerSite, programID(peerReserved)) ||
		s.query(t, sqlIngestedOn, peerSite, mockServiceID, peerRecorded) {
		t.Fatal("故障中に peer が収束した: 故障が起きていない")
	}
	h.summary(t)
	recovery(t, s, name, func() { s.peer.restore(t) })
}

func TestProbeIsolationBaseline(t *testing.T) {
	requireProbe(t)
	t.Parallel()
	s := newSitedStack(t, "iso-baseline", mockPrograms, "")
	h := newHealthy("iso-baseline")
	for i := range isolationTrials {
		jitter()
		h.trial(t, s, i)
	}
	h.summary(t)
}

func TestProbeIsolationPeerRefused(t *testing.T) {
	requireProbe(t)
	t.Parallel()
	peerDown(t, "iso-refused", func(_ *testing.T, s *stack) { s.peer.down() })
}

func TestProbeIsolationPeerHang(t *testing.T) {
	requireProbe(t)
	t.Parallel()
	peerDown(t, "iso-hang", func(t *testing.T, s *stack) { s.peer.hangOn(t, nil) })
}

// TestProbeIsolationPeerBacklog は peer の録画の転送だけを止め、取り込みを滞留させる。
func TestProbeIsolationPeerBacklog(t *testing.T) {
	requireProbe(t)
	t.Parallel()
	const name, backlog = "iso-backlog", 20
	s := newSitedStack(t, name, mockPrograms, "")
	s.peer.hangOn(t, func(r *http.Request) bool {
		return r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/stream")
	})
	s.putIntent(t, peerSite, peerReserved, "record")
	s.finishRecordOn(t, s.peerMock, peerRecorded)
	for i := range backlog {
		s.finishRecordOn(t, s.peerMock, 200+i)
	}
	// 中継の掛け直しで SSE が切れているので、掃き出しで全件を投入する。
	s.cli(t, "enqueue", "record-sweep", "--site", peerSite)
	s.waitFor(t, "peer の取り込みの滞留", func() bool { return s.peer.holding("/stream") >= 2 })
	h := newHealthy(name)
	for i := range isolationTrials {
		jitter()
		h.trial(t, s, i)
	}
	if s.peer.holding("/stream") == 0 {
		t.Error("測定の終わりに peer の取り込みが止まっていない")
	}
	h.summary(t)
	recovery(t, s, name, func() { s.peer.restore(t) })
}

// TestProbeIsolationPeerChurn は peer の意図を書き換え続け、ruler の入力の版を進め続ける。
func TestProbeIsolationPeerChurn(t *testing.T) {
	requireProbe(t)
	t.Parallel()
	const name, writers = "iso-churn", 8
	s := newSitedStack(t, name, mockPrograms, "")
	ctx, stop := context.WithCancel(context.Background())
	var wg sync.WaitGroup
	var writes sync.Map
	for w := range writers {
		wg.Go(func() {
			n := 0
			for ; ctx.Err() == nil; n++ {
				action := "record"
				if (n/20)%2 == 1 {
					action = "skip"
				}
				s.putIntent(t, peerSite, 20+w*20+n%20, action)
			}
			writes.Store(w, n)
		})
	}
	stopChurn := sync.OnceFunc(func() { stop(); wg.Wait() })
	t.Cleanup(stopChurn)
	h := newHealthy(name)
	for i := range isolationTrials {
		jitter()
		h.trial(t, s, i)
	}
	pending := pendingRulerPasses(t, s)
	stopChurn()
	total := 0
	writes.Range(func(_, v any) bool { total += v.(int); return true })
	logged, err := os.ReadFile(s.log.Name())
	if err != nil {
		t.Fatal(err)
	}
	var completed, failed, rerun int
	for line := range bytes.Lines(logged) {
		if !bytes.Contains(line, []byte(`"`+peerSite+`"`)) {
			continue
		}
		if bytes.Contains(line, []byte("ruler: pass complete")) {
			completed++
		}
		if bytes.Contains(line, []byte("inputs changed since the committed plan was read")) {
			rerun++
		}
		if bytes.Contains(line, []byte("ruler: pass failed for site")) {
			failed++
		}
	}
	t.Logf("PROBE-CHURN %s writes=%d completed_passes=%d failed_passes=%d rerun_passes=%d pending_rows=%d", name, total, completed, failed, rerun, pending)
	if pending > 10 {
		t.Errorf("書き換えが続く間に、ruler のキューに %d 件溜まった: 健全側を待たせる", pending)
	}
	if completed == 0 {
		t.Error("書き換えが続く間に、peer の ruler のパスが 1 度も確定していない")
	}
	if rerun == 0 {
		t.Error("書き換えが peer の ruler のパスと 1 度も重なっていない: 故障が起きていない")
	}
	h.summary(t)
	s.putIntent(t, peerSite, peerReserved, "record")
	s.finishRecordOn(t, s.peerMock, peerRecorded)
	recovery(t, s, name, func() {})
}

// pendingRulerPasses は、ruler のキューで配送を待っている行を数える。キューは全 site で共有する。
func pendingRulerPasses(t *testing.T, s *stack) int64 {
	t.Helper()
	counter, err := riveradapter.NewInsertOnlyEnqueuer(s.pool, func(jobq.Args) (string, error) { return jobs.RulerQueue, nil })
	if err != nil {
		t.Fatal(err)
	}
	n, err := counter.CountDeliverable(context.Background(), jobs.RulerQueue)
	if err != nil {
		t.Fatal(err)
	}
	return n
}

// TestProbeIsolationPeerRulerStall は peer の ruler パスを版の行ロックで止める。ruler の
// キューは site で分かれていないので、健全側の予約がその後ろに並ぶかを見る。
//
// ロック待ちは statement_timeout で打ち切られる。これは api ロールを含むプロセスだけに
// 掛かるので、ruler だけを別プロセスで動かす配置の代わりに、長い値でも測る。
func TestProbeIsolationPeerRulerStall(t *testing.T) {
	requireProbe(t)
	t.Parallel()
	t.Run("default", func(t *testing.T) { rulerStall(t, "iso-ruler-stall", "", false) })
	t.Run("long-statement-timeout", func(t *testing.T) {
		rulerStall(t, "iso-ruler-stall-long", "  api_statement_timeout: 10m\n", false)
	})
}

// TestProbeIsolationPeerRulerStallEnded は、止めた site に保持猶予を過ぎた番組がある条件で測る。
// 止まったパスはその番組の行ロックを持つので、健全側の GC がそれに触れると待たされる。
func TestProbeIsolationPeerRulerStallEnded(t *testing.T) {
	requireProbe(t)
	t.Parallel()
	t.Run("default", func(t *testing.T) { rulerStall(t, "iso-ruler-stall-ended", "", true) })
	t.Run("long-statement-timeout", func(t *testing.T) {
		rulerStall(t, "iso-ruler-stall-ended-long", "  api_statement_timeout: 10m\n", true)
	})
}

// seedEndedPeerProgram は、peer に保持猶予を過ぎた番組の予約の意図を直接作る。ruler のパスが次に
// GC するまで残る。
func seedEndedPeerProgram(t *testing.T, s *stack, event int) {
	t.Helper()
	start := time.Now().Add(-25 * time.Hour)
	for _, stmt := range []struct {
		sql  string
		args []any
	}{
		{`INSERT INTO epg_programs (site, program_id, network_id, service_id, event_id, start_at, duration_ms, end_at, name)
		  VALUES ($1, $2, $3, $4, $5, $6, 1800000, $7, 'ended')`,
			[]any{peerSite, programID(event), mockNetworkID, mockServiceID, event, start, start.Add(30 * time.Minute)}},
		{`INSERT INTO program_snapshots (site, program_id, title, start_at, duration_ms,
		    network_id, service_id, channel_type, channel, event_id, service_name)
		  SELECT p.site, p.program_id, p.name, p.start_at, p.duration_ms,
		         s.network_id, s.service_id, s.channel_type, s.channel, p.event_id, s.name
		  FROM epg_programs p JOIN epg_services s USING (site, network_id, service_id)
		  WHERE p.site = $1 AND p.program_id = $2`, []any{peerSite, programID(event)}},
		{`INSERT INTO program_intents (site, program_id, action) VALUES ($1, $2, 'record')`,
			[]any{peerSite, programID(event)}},
	} {
		if _, err := s.pool.Exec(context.Background(), stmt.sql, stmt.args...); err != nil {
			t.Fatalf("seeding ended peer program: %v", err)
		}
	}
}

func rulerStall(t *testing.T, name, dbConfig string, ended bool) {
	const stall = 90 * time.Second
	s := newSitedStack(t, name, mockPrograms, dbConfig)
	s.putIntent(t, peerSite, peerReserved, "record")
	s.waitFor(t, "peer の予約", func() bool { return s.query(t, sqlReservedOn, peerSite, programID(peerReserved)) })
	reflected := &series{name: name + "/healthy-reservation-mirakc", target: targetReflected}
	reservation := &series{name: name + "/healthy-reservation", target: targetSteadyReservation}
	ingest := &series{name: name + "/healthy-ingest", target: targetSteady}
	for i := range 3 {
		jitter()
		ctx := context.Background()
		tx, err := s.pool.Begin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := tx.Exec(ctx, `SELECT revision FROM ruler_input_revisions WHERE site = $1 FOR UPDATE`, peerSite); err != nil {
			t.Fatal(err)
		}
		// 版の行をロックした後に作るので、先に走るパスが GC で消すことはない。
		endedEvent := 90000 + i
		if ended {
			seedEndedPeerProgram(t, s, endedEvent)
		}
		s.cli(t, "enqueue", "ruler-pass", "--site", peerSite)
		s.waitFor(t, "peer の ruler パスの停止", func() bool {
			return s.query(t, `SELECT EXISTS (SELECT 1 FROM pg_stat_activity
			  WHERE datname = current_database() AND wait_event_type = 'Lock')`)
		})
		if ended {
			s.waitFor(t, "終了済みの番組の行ロック", func() bool {
				return s.query(t, `SELECT NOT EXISTS (SELECT 1 FROM program_snapshots
				  WHERE site = $1 AND program_id = $2 FOR UPDATE SKIP LOCKED)`, peerSite, programID(endedEvent))
			})
		}
		release := time.AfterFunc(stall, func() { _ = tx.Rollback(ctx) })
		origin := time.Now()
		s.reserve(t, 20+i)
		var wg sync.WaitGroup
		wg.Go(func() { reflected.add(t, s.observeMirakc(t, origin, 20+i)) })
		wg.Go(func() {
			reservation.add(t, s.observe(t, origin, targetHardKill, sqlReserved, programID(20+i)))
		})
		recorded := time.Now()
		s.finishRecord(t, 100+i)
		ingest.add(t, s.observe(t, recorded, targetHardKill, sqlIngestedOn, site, mockServiceID, 100+i))
		wg.Wait()
		if release.Stop() {
			_ = tx.Rollback(ctx)
		}
		time.Sleep(5 * time.Second)
	}
	reflected.summary(t)
	reservation.summary(t)
	ingest.summary(t)
}

// TestProbeIsolationPeerRulerStallEnqueues は、peer の ruler パスが版の行ロックで止まっている間に
// peer の ruler_pass を合流の期限より長い間隔で投入し続ける。投入が別々の行になると、
// 健全側の予約はその行が全部終わるまで後ろで待つので、それを測る。
func TestProbeIsolationPeerRulerStallEnqueues(t *testing.T) {
	requireProbe(t)
	t.Parallel()
	t.Run("default", func(t *testing.T) { rulerStallEnqueues(t, "iso-ruler-stall-enqueues", "") })
	t.Run("long-statement-timeout", func(t *testing.T) {
		rulerStallEnqueues(t, "iso-ruler-stall-enqueues-long", "  api_statement_timeout: 10m\n")
	})
}

func rulerStallEnqueues(t *testing.T, name, dbConfig string) {
	const (
		stall    = 90 * time.Second
		enqueues = 3
		// ruler_pass の合流の期限（5 秒）より長くする。
		enqueueInterval = 6 * time.Second
		peerPending     = `SELECT count(*) FROM river_job WHERE kind = 'ruler_pass' AND args->>'site' = $1
		  AND state IN ('available', 'pending', 'retryable', 'running', 'scheduled')`
	)
	s := newSitedStack(t, name, mockPrograms, dbConfig)
	reflected := &series{name: name + "/healthy-reservation-mirakc", target: targetReflected}
	reservation := &series{name: name + "/healthy-reservation", target: targetSteadyReservation}
	pending := func() int {
		var n int
		if err := s.pool.QueryRow(context.Background(), peerPending, peerSite).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}
	for i := range 3 {
		s.waitFor(t, "peer の ruler_pass が残っていない", func() bool { return pending() == 0 })
		jitter()
		ctx := context.Background()
		tx, err := s.pool.Begin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := tx.Exec(ctx, `SELECT revision FROM ruler_input_revisions WHERE site = $1 FOR UPDATE`, peerSite); err != nil {
			t.Fatal(err)
		}
		s.cli(t, "enqueue", "ruler-pass", "--site", peerSite)
		s.waitFor(t, "peer の ruler パスの停止", func() bool {
			return s.query(t, `SELECT EXISTS (SELECT 1 FROM pg_stat_activity
			  WHERE datname = current_database() AND wait_event_type = 'Lock')`)
		})
		release := time.AfterFunc(stall, func() { _ = tx.Rollback(ctx) })
		stalled := time.Now()
		// 版の行は意図の保存でも書くので、API の書き込みはロックで待たされる。投入だけを起こす。
		for range enqueues {
			time.Sleep(enqueueInterval)
			s.cli(t, "enqueue", "ruler-pass", "--site", peerSite)
		}
		t.Logf("PROBE %s trial=%d peer_ruler_pass_rows=%d enqueued_until_s=%.3f", name, i+1, pending(), time.Since(stalled).Seconds())
		origin := time.Now()
		s.reserve(t, 20+i)
		var wg sync.WaitGroup
		wg.Go(func() { reflected.add(t, s.observeMirakc(t, origin, 20+i)) })
		wg.Go(func() {
			reservation.add(t, s.observe(t, origin, targetHardKill, sqlReserved, programID(20+i)))
		})
		wg.Wait()
		if release.Stop() {
			_ = tx.Rollback(ctx)
		}
	}
	reflected.summary(t)
	reservation.summary(t)
}

// TestProbeIsolationRestartPeerDown は peer の mirakc が切れたまま再起動し、健全側の収束を測る。
func TestProbeIsolationRestartPeerDown(t *testing.T) {
	requireProbe(t)
	t.Parallel()
	const name = "iso-restart"
	s := newSitedStack(t, name, mockPrograms, "")
	s.peer.down()
	reservation := &series{name: name + "/healthy-reservation", target: targetRecovered}
	ingest := &series{name: name + "/healthy-ingest", target: targetRecovered}
	for i := range trials {
		jitter()
		s.mirakc.down()
		s.reserve(t, 20+i)
		time.Sleep(2 * time.Second)
		s.signal(t, syscall.SIGTERM)
		s.finishRecord(t, 100+i)
		s.mirakc.restore(t)
		origin := time.Now()
		s.start(t)
		var wg sync.WaitGroup
		wg.Go(func() {
			reservation.add(t, s.observe(t, origin, targetHardKill, sqlReserved, programID(20+i)))
		})
		wg.Go(func() {
			ingest.add(t, s.observe(t, origin, targetHardKill, sqlIngestedOn, site, mockServiceID, 100+i))
		})
		wg.Wait()
		s.verifyOriginal(t, 100+i)
		s.waitAPI(t)
	}
	reservation.summary(t)
	ingest.summary(t)
}

// TestProbeIsolationPeerKilledPass は peer の reconcile_pass の実行中に SIGKILL する。
// 強制終了で止まる範囲が、その site に限られるかを見る。
func TestProbeIsolationPeerKilledPass(t *testing.T) {
	requireProbe(t)
	t.Parallel()
	const name = "iso-killed-pass"
	s := newSitedStack(t, name, mockPrograms, "")
	s.peer.hangOn(t, func(r *http.Request) bool {
		return r.Method == http.MethodGet && r.URL.Path == "/api/recording/schedules"
	})
	s.cli(t, "enqueue", "reconcile-pass", "--site", peerSite)
	s.waitFor(t, "peer の reconcile_pass の実行", func() bool {
		return s.peer.holding("/api/recording/schedules") >= 1
	})
	s.putIntent(t, peerSite, peerReserved, "record")
	time.Sleep(time.Second)
	s.signal(t, syscall.SIGKILL)
	s.peer.restore(t)
	peerReservation := &series{name: name + "/peer-reservation", target: targetRecovered}
	origin := time.Now()
	s.start(t)
	s.waitAPI(t)
	h := newHealthy(name)
	var wg sync.WaitGroup
	wg.Go(func() {
		peerReservation.add(t, s.observe(t, origin, 25*time.Minute, sqlReservedOn, peerSite, programID(peerReserved)))
	})
	for i := range trials {
		h.trial(t, s, i)
		jitter()
	}
	wg.Wait()
	h.summary(t)
	peerReservation.summary(t)
}
