package riveradapter

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/riverqueue/river"
	"github.com/riverqueue/river/rivertype"

	"github.com/fetburner/rokuban/internal/jobq"
	"github.com/fetburner/rokuban/internal/jobs"
)

// onceWorkFunc は onceGate の middleware を「ジョブ 1 件の Work」として呼べる
// 関数にする。型アサーションはテスト goroutine 側で済ませ、返す関数は別 goroutine
// から呼べるようにしてある（t.Fatalf をテスト goroutine 以外から呼べないため）。
func onceWorkFunc(t *testing.T, g *onceGate) func(func(context.Context) error) error {
	t.Helper()
	mw, ok := g.Middleware().(rivertype.WorkerMiddleware)
	if !ok {
		t.Fatalf("Middleware() = %T, want rivertype.WorkerMiddleware", g.Middleware())
	}
	return func(inner func(context.Context) error) error {
		return mw.Work(context.Background(), &rivertype.JobRow{}, inner)
	}
}

// waitOutcome は Wait を別 goroutine で回し、**有限時間で戻ること**まで見る。
//
// claim 済みの Wait はタイムアウトを持たない（実行中のジョブを打ち切らない）
// 設計なので、「middleware が done を閉じない」類の変異は Wait が戻らない形で
// 現れる。そのまま呼ぶと go test 全体のタイムアウト（45 秒後の panic ダンプ）に
// なり、何が壊れたのか出力から読めない --- ここで打ち切ってテストの失敗として
// 報告する。
func waitOutcome(t *testing.T, g *onceGate, idleTimeout time.Duration, events <-chan struct{}) jobq.OnceOutcome {
	t.Helper()
	out := make(chan jobq.OnceOutcome, 1)
	go func() { out <- g.Wait(context.Background(), idleTimeout, events) }()
	limit := idleTimeout + 5*time.Second
	select {
	case o := <-out:
		return o
	case <-time.After(limit):
		t.Fatalf("Wait が %s 以内に戻らない（1 件消化モードの Job が終了しない形）", limit)
		return jobq.OnceOutcomeCanceled
	}
}

// ジョブ 1 件が Work を抜けたら Wait が job_done を返すこと（1 件消化モードの
// 本線）。idleTimeout を十分長く取ってあるので、job_done はタイマー経由では
// 出ない。
//
// このテストが検出すべき変異: middleware が done を閉じない。実測ではその変異で
// waitOutcome が `Wait が 7s 以内に戻らない` で落ちる（1 件消化モードの Job が
// 終了しない = 判定 2.4 が永久に FAIL する形そのもの）。
func TestOnceGate_WaitReturnsJobDoneAfterOneJob(t *testing.T) {
	t.Parallel()
	g := newOnceGate()
	work := onceWorkFunc(t, g)

	go func() { _ = work(func(context.Context) error { return nil }) }()

	if got := waitOutcome(t, g, 2*time.Second, nil); got != jobq.OnceOutcomeJobDone {
		t.Errorf("Wait() = %v, want %v", got, jobq.OnceOutcomeJobDone)
	}
}

// ジョブを 1 件も claim できないまま待ち時間を使い切ったら idle_timeout を
// 返すこと（KEDA が overshoot して起こした空振りの Job を終わらせる経路）。
//
// このテストが検出すべき変異: タイマー分岐を削る / claim 前でも waitDone へ
// 落とす（Wait が戻らなくなり、テストがタイムアウトで落ちる）。
func TestOnceGate_WaitReturnsIdleTimeoutWhenNothingClaimed(t *testing.T) {
	t.Parallel()
	g := newOnceGate()

	if got := waitOutcome(t, g, 20*time.Millisecond, nil); got != jobq.OnceOutcomeIdleTimeout {
		t.Errorf("Wait() = %v, want %v", got, jobq.OnceOutcomeIdleTimeout)
	}
}

// **実行中のジョブは idleTimeout で打ち切らないこと。** ScaledJob を選んだ理由
// そのもの（「ジョブは完走するまで殺されない」。docs/operations.md §5）なので、
// これが壊れると 1 件消化モードは数時間のエンコードを途中で捨てる形になる。
//
// **発火済みのタイムアウトチャネルを渡して wait を直接呼ぶ。** Wait 経由では
// この分岐を踏めない --- select 評価の時点で実時間のタイマーはまだ発火して
// いないため、started が先に選ばれてタイマー分岐に入らない（実測: 先行チェックを
// 削る変異が Wait 経由のテストでは 3 回連続で通ってしまった）。
//
// 20 回繰り返すのは、タイマー分岐の再確認を削る変異を確実に落とすため ---
// started と timeout の両方が準備できているので select はランダムに選び、
// 1 回だけでは約半分の確率で通ってしまう。
func TestOnceGate_IdleTimeoutDoesNotCutRunningJob(t *testing.T) {
	t.Parallel()
	for i := range 20 {
		g := newOnceGate()
		work := onceWorkFunc(t, g)

		release := make(chan struct{})
		go func() { _ = work(func(context.Context) error { <-release; return nil }) }()

		// ジョブが Work に入った（claim 済みになった）ことを待つ。
		select {
		case <-g.started:
		case <-time.After(5 * time.Second):
			t.Fatalf("iteration %d: ジョブが Work に入らなかった", i)
		}

		// タイムアウトは既に発火済み。
		fired := make(chan time.Time, 1)
		fired <- time.Time{}

		outcome := make(chan jobq.OnceOutcome, 1)
		go func() { outcome <- g.wait(context.Background(), fired, nil) }()

		select {
		case got := <-outcome:
			close(release)
			t.Fatalf("iteration %d: 実行中のジョブがあるのに wait が %v を返した", i, got)
		case <-time.After(10 * time.Millisecond):
		}

		close(release)
		if got := <-outcome; got != jobq.OnceOutcomeJobDone {
			t.Fatalf("iteration %d: wait() = %v, want %v", i, got, jobq.OnceOutcomeJobDone)
		}
	}
}

// **middleware が Work のエラーを握り潰さないこと。** 握り潰すと River は
// 失敗したジョブを completed として確定させ、二度と再試行しない
// （at-least-once が壊れる）。プロセスの終了コードを 0 にするのは
// cmd/rokuban 側の責任であって、ここでエラーを消すことではない。
//
// あわせて、失敗でも「1 件消化した」として Wait が job_done を返すことも見る
// （失敗ジョブで Job が終わらないと、KEDA が起こした Job が居座る）。
func TestOnceGate_MiddlewarePropagatesWorkerError(t *testing.T) {
	t.Parallel()
	g := newOnceGate()
	work := onceWorkFunc(t, g)

	wantErr := errors.New("boom")
	if got := work(func(context.Context) error { return wantErr }); !errors.Is(got, wantErr) {
		t.Errorf("middleware が返したエラー = %v, want %v（握り潰すと River が completed で確定させる）", got, wantErr)
	}

	if got := waitOutcome(t, g, 2*time.Second, nil); got != jobq.OnceOutcomeJobDone {
		t.Errorf("Wait() = %v, want %v（失敗でも 1 件消化として終わること）", got, jobq.OnceOutcomeJobDone)
	}
}

// ctx 終了（SIGTERM / ノード退避）で Wait が canceled を返すこと。
// claim 前と claim 後の両方向を見る。
func TestOnceGate_WaitReturnsCanceledOnContextDone(t *testing.T) {
	t.Parallel()
	t.Run("claim 前", func(t *testing.T) {
		g := newOnceGate()
		ctx, cancel := context.WithCancel(context.Background())
		cancel()
		if got := g.Wait(ctx, time.Hour, nil); got != jobq.OnceOutcomeCanceled {
			t.Errorf("Wait() = %v, want %v", got, jobq.OnceOutcomeCanceled)
		}
	})

	t.Run("claim 後", func(t *testing.T) {
		g := newOnceGate()
		work := onceWorkFunc(t, g)
		release := make(chan struct{})
		defer close(release)
		go func() { _ = work(func(context.Context) error { <-release; return nil }) }()
		select {
		case <-g.started:
		case <-time.After(5 * time.Second):
			t.Fatal("ジョブが Work に入らなかった")
		}

		ctx, cancel := context.WithCancel(context.Background())
		cancel()
		// 実行中でも ctx 終了なら戻る（drain は呼び出し側の riverClient.Stop が担う）。
		if got := g.Wait(ctx, time.Hour, nil); got != jobq.OnceOutcomeCanceled {
			t.Errorf("Wait() = %v, want %v", got, jobq.OnceOutcomeCanceled)
		}
	})
}

// **worker に入らずに終わったジョブでも Wait が戻ること。** River の executor は
// 未登録 kind のジョブを WorkUnit == nil で早期 return し、その時点では
// WorkerMiddleware のチェーンをまだ組み立てていない（subscribeOnceEvents の
// コメント）。middleware だけを見ていると、Job は「1 件も claim していない」と
// 誤認して idleTimeout の間そのキューを掴み続け、試行回数を潰す。
//
// このテストが検出すべき変異: wait から events の case を削る（Wait が
// idleTimeout まで戻らず、waitOutcome が打ち切って落ちる）。
func TestOnceGate_TerminalEventEndsWaitWithoutMiddleware(t *testing.T) {
	t.Parallel()
	g := newOnceGate()
	events := make(chan struct{}, 1)
	events <- struct{}{}

	out := make(chan jobq.OnceOutcome, 1)
	go func() { out <- g.Wait(context.Background(), 30*time.Second, events) }()
	select {
	case got := <-out:
		if got != jobq.OnceOutcomeJobUnhandled {
			t.Errorf("Wait() = %v, want %v", got, jobq.OnceOutcomeJobUnhandled)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("Wait が戻らない（未登録 kind のジョブで Job が終わらない形）")
	}
}

// **middleware を通ったジョブを job_unhandled と誤報しないこと。** 終了イベントは
// worked なジョブでも飛ぶので、events の case で started を見直さないと
// 「掴んで失敗させただけ」と読める出力になる（運用側が版ずれを疑い始める）。
//
// 20 回繰り返すのは、その再確認を削る変異を落とすため --- done / started /
// events の 3 つが同時に準備できており、select はランダムに選ぶ。
func TestOnceGate_WorkedJobIsNotReportedAsUnhandled(t *testing.T) {
	t.Parallel()
	for i := range 20 {
		g := newOnceGate()
		work := onceWorkFunc(t, g)
		if err := work(func(context.Context) error { return nil }); err != nil {
			t.Fatalf("iteration %d: work: %v", i, err)
		}

		// worked なジョブの終了イベント（River は completed でもイベントを出す）。
		events := make(chan struct{}, 1)
		events <- struct{}{}

		if got := waitOutcome(t, g, 30*time.Second, events); got != jobq.OnceOutcomeJobDone {
			t.Fatalf("iteration %d: Wait() = %v, want %v", i, got, jobq.OnceOutcomeJobDone)
		}
	}
}

// **購読が閉じたことを「ジョブが終わった」と読まないこと。** 閉じたチャネルは
// 永久に受信可能なので、読み替えると購読が閉じただけで Job が終了し、しかも
// outcome が job_unhandled にでっち上がる（`unsubscribe` の呼び出し位置を
// 1 行ずらすだけでこの形になり、サーバー側のテスト 3 本のうち 2 本は緑のままだった）。
//
// 閉じたチャネル + 短い idleTimeout なら idle_timeout が正解。
func TestOnceGate_ClosedEventChannelIsNotAJob(t *testing.T) {
	t.Parallel()
	g := newOnceGate()
	events := make(chan struct{})
	close(events)

	if got := waitOutcome(t, g, 50*time.Millisecond, events); got != jobq.OnceOutcomeIdleTimeout {
		t.Errorf("Wait() = %v, want %v（購読が閉じたことをジョブとして数えている）", got, jobq.OnceOutcomeIdleTimeout)
	}
}

// **実行中のジョブがあるときに購読が閉じても、完走を待つこと。** `waitDone` にも
// 同じガードが要る --- 閉じたチャネルは永久に受信可能なので、`wait` 側だけを
// 直すと「実行中なのに job_done」を報告する（打ち切りは呼び出し側の graceful
// stop が防ぐが、ログの outcome がでっち上げになる）。
//
// 20 回繰り返すのは、`waitDone` のガードだけを外す変異を落とすため ---
// `wait` の入口では `started` と閉じた `events` の両方が準備できており、
// select が `events` を選んだ場合は `wait` 側のガードが先に効いて
// `waitDone` に nil が渡る（そのとき変異は見えない）。
func TestOnceGate_ClosedEventChannelDoesNotEndARunningJob(t *testing.T) {
	t.Parallel()
	for i := range 20 {
		g := newOnceGate()
		work := onceWorkFunc(t, g)
		events := make(chan struct{})
		close(events)

		release := make(chan struct{})
		go func() { _ = work(func(context.Context) error { <-release; return nil }) }()
		select {
		case <-g.started:
		case <-time.After(5 * time.Second):
			close(release)
			t.Fatalf("iteration %d: ジョブが Work に入らなかった", i)
		}

		outcome := make(chan jobq.OnceOutcome, 1)
		go func() { outcome <- g.Wait(context.Background(), time.Hour, events) }()
		select {
		case got := <-outcome:
			close(release)
			t.Fatalf("iteration %d: 実行中のジョブがあるのに Wait が %v を返した（購読の close をジョブとして数えている）", i, got)
		case <-time.After(20 * time.Millisecond):
		}

		close(release)
		if got := <-outcome; got != jobq.OnceOutcomeJobDone {
			t.Fatalf("iteration %d: Wait() = %v, want %v", i, got, jobq.OnceOutcomeJobDone)
		}
	}
}

// 購読が閉じても、その後 middleware から観測できるジョブでは job_done を返すこと
// （第 2 の観測点を失っただけで、第 1 の観測点は生きている）。
func TestOnceGate_ClosedEventChannelStillObservesMiddleware(t *testing.T) {
	t.Parallel()
	g := newOnceGate()
	work := onceWorkFunc(t, g)
	events := make(chan struct{})
	close(events)

	go func() { _ = work(func(context.Context) error { return nil }) }()

	if got := waitOutcome(t, g, 2*time.Second, events); got != jobq.OnceOutcomeJobDone {
		t.Errorf("Wait() = %v, want %v", got, jobq.OnceOutcomeJobDone)
	}
}

// 購読はしているが何も起きない場合、従来どおり idle timeout で戻ること
// （events の case が「常に戻る」に化けていないことの反対方向）。
func TestOnceGate_EmptyEventChannelStillTimesOut(t *testing.T) {
	t.Parallel()
	g := newOnceGate()
	events := make(chan struct{})
	if got := waitOutcome(t, g, 20*time.Millisecond, events); got != jobq.OnceOutcomeIdleTimeout {
		t.Errorf("Wait() = %v, want %v", got, jobq.OnceOutcomeIdleTimeout)
	}
}

// 1 件消化モードでは、そのキューの MaxWorkers が config の concurrency に
// 関わらず 1 になること（KEDA 側が「1 Job = 1 アイテム」で数を合わせている）。
// middleware が 1 本入ることもここで見る（入らないと終了の契機が無い）。
func TestBuildRiverConfig_OnceModeForcesSingleWorker(t *testing.T) {
	t.Parallel()
	riverCfg, err := buildConfig(river.NewWorkers(), testQueueFor, Config{
		Spec:   siteSpec(4, "tokyo"),
		Queues: []string{jobs.IngestQueue},
		Once:   true,
	})
	if err != nil {
		t.Fatalf("buildConfig: %v", err)
	}
	qc, ok := riverCfg.Queues["ingest_tokyo"]
	if !ok {
		t.Fatalf("Queues = %v, want to contain ingest_tokyo", riverCfg.Queues)
	}
	if qc.MaxWorkers != 1 {
		t.Errorf("ingest_tokyo MaxWorkers = %d, want 1 (once モードは同時 claim を 1 件に抑える)", qc.MaxWorkers)
	}
	if len(riverCfg.Middleware) != 1 {
		t.Errorf("Middleware = %d 件, want 1 (onceGate の middleware が終了の契機)", len(riverCfg.Middleware))
	}
}

// 反対方向: 1 件消化モードでなければ concurrency はそのまま効き、middleware も
// 入らないこと（once モードの強制が常時 1 に潰していないことの確認）。
func TestBuildRiverConfig_WithoutOnceMode_KeepsConcurrency(t *testing.T) {
	t.Parallel()
	riverCfg, err := buildConfig(river.NewWorkers(), testQueueFor, Config{
		Spec:   siteSpec(4, "tokyo"),
		Queues: []string{jobs.IngestQueue},
	})
	if err != nil {
		t.Fatalf("buildConfig: %v", err)
	}
	if got := riverCfg.Queues["ingest_tokyo"].MaxWorkers; got != 4 {
		t.Errorf("ingest_tokyo MaxWorkers = %d, want 4", got)
	}
	if len(riverCfg.Middleware) != 0 {
		t.Errorf("Middleware = %d 件, want 0", len(riverCfg.Middleware))
	}
}

// 1 件消化モードはちょうど 1 キューを要求すること。ScaledJob はキュー単位に
// 作る（docs/operations.md §5）ので複数キューに対応する定義が無く、River の
// MaxWorkers はキュー単位なので複数キューでは「同時 claim は 1 件」も
// 成立しない。**既定（空 = 全キュー）も弾く**のが要点 --- 弾かないと
// `--queues` を書き忘れた ScaledJob が全キューを引く。
func TestBuildRiverConfig_OnceModeRejectsNonSingleQueue(t *testing.T) {
	t.Parallel()
	for _, tt := range []struct {
		name   string
		queues []string
	}{
		{"空（= 全キュー）", nil},
		{"2 キュー", []string{jobs.IngestQueue, jobs.EncodeQueue}},
	} {
		t.Run(tt.name, func(t *testing.T) {
			_, err := buildConfig(river.NewWorkers(), testQueueFor, Config{
				Spec:   siteSpec(1, "tokyo"),
				Queues: tt.queues,
				Once:   true,
			})
			if err == nil {
				t.Fatal("error を期待したが nil だった")
			}
			if !strings.Contains(err.Error(), "exactly one queue") {
				t.Errorf("err = %v, want to mention \"exactly one queue\"", err)
			}
		})
	}
}

// TestBuildRiverConfig_OnceModeRejectsMultiSitePhysicalExpansion は、論理キューが 1 つ
// （TestBuildRiverConfig_OnceModeRejectsNonSingleQueue の検査を通る）でも、
// それが site 単位のキューかつ束縛 site が
// 2 サイト以上なら、subscribe 側の展開（buildConfig の物理キュー化）で
// 物理キューが 2 つになる。KEDA ScaledJob は site 単位（かつキュー単位）に
// 作るので、`--once --queues ingest --sites tokyo,takamatsu` は「同時 claim は
// 1 件」の前提を壊す --- 起動エラーにしなければならない。
func TestBuildRiverConfig_OnceModeRejectsMultiSitePhysicalExpansion(t *testing.T) {
	t.Parallel()
	_, err := buildConfig(river.NewWorkers(), testQueueFor, Config{
		Spec:   siteSpec(1, "tokyo", "takamatsu"),
		Queues: []string{jobs.IngestQueue},
		Once:   true,
	})
	if err == nil {
		t.Fatal("error を期待したが nil だった")
	}
	if !strings.Contains(err.Error(), "physical queue") {
		t.Errorf("err = %v, want to mention \"physical queue\"", err)
	}
}

// 1 件消化モードで worker.periodic_jobs が true なら起動エラーになること。
// 1 件で終わる Job がリーダーになると、定期投入の間隔が KEDA のスケール挙動
// （Job の起動回数）で決まってしまう。
func TestBuildRiverConfig_OnceModeRejectsPeriodicJobs(t *testing.T) {
	t.Parallel()
	_, err := buildConfig(river.NewWorkers(), testQueueFor, Config{
		Spec:                 siteSpec(1, "tokyo"),
		Queues:               []string{jobs.IngestQueue},
		SchedulePeriodicJobs: true,
		Once:                 true,
	})
	if err == nil {
		t.Fatal("error を期待したが nil だった")
	}
	if !strings.Contains(err.Error(), "periodic_jobs") {
		t.Errorf("err = %v, want to mention worker.periodic_jobs", err)
	}
}

// config の worker.queues は重複を畳まずに届く。同じ名前を重ねても 1 キューとして
// 数え、--once が起動する（重複なしでも同じ）。2 キューは引き続き拒む。
func TestBuildRiverConfig_OnceModeFoldsDuplicateQueueNames(t *testing.T) {
	t.Parallel()
	for _, queues := range [][]string{{jobs.RulerQueue}, {jobs.RulerQueue, jobs.RulerQueue}} {
		riverCfg, err := buildConfig(river.NewWorkers(), testQueueFor, Config{
			Spec: siteSpec(1, "tokyo"), Queues: queues, Once: true,
		})
		if err != nil {
			t.Fatalf("queues %v: %v", queues, err)
		}
		if len(riverCfg.Queues) != 1 {
			t.Errorf("queues %v: River queues = %d, want 1", queues, len(riverCfg.Queues))
		}
	}
}

// **1 件消化モードの停止は「River を graceful に止めてからプロセスを畳む」順序で
// あること。** 逆順にすると、掴んでいたジョブが完走に使える時間が
// `--soft-stop-timeout` の猶予まで縮む（プロセスの畳み = signal ctx の cancel が
// soft stop を開始させるため）。数時間のエンコードを打ち切らないことが ScaledJob
// を選んだ理由そのものなので、猶予を消費せずに完走できる順序を選ぶ。
//
// **順序の理由は SoftStopTimeout の導入で変わった（危険度が下がった）。**
// かつては work ctx が start ctx を継いでいたため、逆順は即座のハードストップ
// だった。テストの主張（順序と ctx 未 cancel）は変えていない。
//
// **この順序は振る舞いのテストでは守れない** --- 実行中のジョブが
// 残る窓は実測 0/25 で踏めなかったので、順序を入れ替えても
// TestServerCmd_OnceMode* は緑のままになる。だからここで直接固定する。
//
// あわせて、stopRiver に渡る ctx が cancel 済みでないことも見る。cancel 済みの
// ctx を渡すと River の Stop は即座に戻り（ctx.Err()）、実行中を待たない。
func TestFinishOnce(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithCancel(context.Background())
	// 呼び出し側の ctx が既に終わっていても、graceful stop は待てなければならない。
	cancel()

	var order []string
	var riverCtxAlive bool
	stopRiver := func(stopCtx context.Context) error {
		order = append(order, "river")
		riverCtxAlive = stopCtx.Err() == nil
		return nil
	}
	cancelProcess := func() { order = append(order, "process") }

	finishOnce(ctx, stopRiver, cancelProcess)

	if strings.Join(order, ",") != "river,process" {
		t.Errorf("停止の順序 = %v, want [river process]", order)
	}
	if !riverCtxAlive {
		t.Error("stopRiver に cancel 済みの ctx が渡っている（Stop が実行中を待たずに戻る）")
	}
}
