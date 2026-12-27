package ruler

import (
	"context"
	"errors"
	"log/slog"
	"sync"
	"time"

	"github.com/fetburner/rokuban/internal/jobq"
	"github.com/fetburner/rokuban/internal/jobs"
	"github.com/fetburner/rokuban/internal/store"
)

// rerunDelay は、評価の間に入力が変わったときに、同じジョブをもう一度走らせるまでの待ち。
// 書き込みが続く間も、この間隔とパスの長さの和ごとに 1 回は予約が確定する。
const rerunDelay = time.Second

// rerunHandoffWindows は、ジョブが自分を走らせ直すのをやめて投入し直すまでの、投入からの時間を
// 合流の期限の倍数で表す。1 倍を過ぎれば自分には合流しない。投入時刻は DB や別プロセスの時計に
// よるので、ずれに 1 倍分の余裕を足す。
const rerunHandoffWindows = 2

// Stores は ruler が予約の導出と適用に使う永続化の契約。PassWorker に埋め込み、ruler だけが使う。
type Stores struct {
	RulerPass     store.RulerPass
	ProgramSearch store.ProgramSearch
}

// PassWorker は ruler の 1 パス評価を実行する queue worker。
//
// 評価ロジックは Ruler（このパッケージ）に置き、永続化は store 契約を使う。ruler は
// mirakc に触れない（不変条件 1）。ジョブの種類・キューの定義は internal/jobs にある。
//
// # site 照合ガード（issue #139）は不要と判断
//
// 他サイトの worker が args.Site の異なる ruler_pass ジョブを掴んでも、触るのは
// この site の DB 行（reservations 等）だけで、mirakc にも FS にも触れない。
// 「A の mirakc に B の id を投げる」形の壊れ方（issue #139 本文）が原理的に
// 起きないので、jobs.VerifySite を呼ばない（「まだ書いていないだけ」ではなく
// 不要と判断した結果）。
type PassWorker struct {
	// Config は ruler の設定値。本番では config.yml の epg.retention_grace・
	// ruler.max_deletes_per_pass・ruler.retract_grace から注入される。
	// RetentionGrace と MaxDeletesPerPass は 0 なら ruler 側の既定値、RetractGrace は 0 で
	// 無効（解釈は New が持つ）。Now は本番では nil のままにする。
	// 番組終了後の GC は docs/recording/ruler.md「番組終了後の GC」、直前 unmatch の猶予は同
	// 「直前 unmatch の猶予」、大量削除の閾値は docs/recording/breaker.md「大量削除サーキットブレーカー」。
	Config Config

	Stores
	Enqueuer       jobq.Enqueuer
	Breakers       store.Breakers
	NeverScheduled store.NeverScheduledEvents
	LoopMarkers    store.LoopMarkers

	// running は、このプロセスで評価中の site を持つ。
	running sync.Map
}

// Work は ruler の 1 パス評価を実行する。対象サイトはジョブ引数の 1 サイトのみ
// （New はサイトのスライスを受け取れるが、ジョブがサイト単位のため
// ここでは常に長さ 1 で渡す）。
//
// 同じプロセスで同じ site を評価している間は、評価せずに後回しにする。worker の並列数は site の
// 数なので、評価が止まった site が使う枠は 1 つで済み、別の site には必ず枠が残る。
//
// 評価の間に入力が変わったら、もう一度評価する（rerun）。その間のヒントはこのジョブに
// 合流して消えていることがあり、評価し直さないと最後の書き込みが次の定期パスまで反映されない。
// 予約を確定したパスでは、RunPass の後の失敗の有無によらず、終わりに版を読み直して判定する。
// 版の読み直しからジョブが完了になるまでの窓は閉じていない。この間の書き込みのヒントは
// このジョブに合流して消えるので、次の定期パスが反映する。
func (w *PassWorker) Work(ctx context.Context, args jobs.RulerPassArgs) error {
	if _, busy := w.running.LoadOrStore(args.Site, struct{}{}); busy {
		slog.Info("ruler pass: the site is already being evaluated; deferring", "site", args.Site)
		return w.rerun(ctx, args)
	}
	defer w.running.Delete(args.Site)

	r := New([]string{args.Site}, w.RulerPass, w.Breakers, w.NeverScheduled, w.LoopMarkers, &w.Config, w.ProgramSearch)
	passErr := r.RunPass(ctx)
	if errors.Is(passErr, errInputChanged) {
		return w.rerun(ctx, args)
	}

	// ruler パスの完了は reconcile_pass 起動契機のヒントの 1 つ（docs/recording.md
	// §3.2「ruler パスの完了」）。base が変われば mirakc に反映すべき差分が増えるため、
	// reconcile を早める。epg_sync 完了時の ruler_pass ヒント（epg.go 参照）と同じ形。
	// トランザクション整合の要求はなく、あくまで定期パスを前倒しするヒントなので、
	// Enqueuer が無い場合は投入せず次の定期パスに委ねる。
	if passErr == nil && w.Enqueuer != nil {
		if _, insertErr := w.Enqueuer.Enqueue(ctx, jobs.ReconcilePassArgs(args)); insertErr != nil {
			slog.Warn("ruler pass: inserting reconcile_pass hint failed", "err", insertErr)
		}
	}

	if planRevision, committed := r.committedRevisions[args.Site]; committed {
		current, err := w.RulerPass.GetRulerInputRevision(ctx, args.Site)
		if err != nil {
			slog.Warn("ruler pass: rereading input revision failed; re-running", "site", args.Site, "err", err)
			return w.rerun(ctx, args)
		}
		if current != planRevision {
			slog.Info("ruler pass: inputs changed since the committed plan was read; re-running", "site", args.Site)
			return w.rerun(ctx, args)
		}
	}
	return passErr
}

// rerun は、もう一度の評価を予約する Work の戻り値を返す。
//
// 投入から間もないジョブは、投入し直しても自分に合流して消えるので、自分を走らせ直す。
// 合流の期限を過ぎたジョブは、投入し直して終わる。投入は新しい行になるか、期限の中で投入された
// 別の行に合流するので、どちらでも評価は残る。走らせ直し続けると、書き込みが続く間は期限ごとの
// ヒントの行が 1 つも終わらずに溜まり、同じキューの別の site を待たせる。評価が止まった site の行も、
// 同じ理由で投入し直して終わらせる。
func (w *PassWorker) rerun(ctx context.Context, args jobs.RulerPassArgs) error {
	enqueuedAt, known := jobq.EnqueuedAt(ctx)
	if w.Enqueuer == nil || !known || time.Since(enqueuedAt) < rerunHandoffWindows*args.Spec().CoalesceWindow {
		return jobq.Snooze(rerunDelay)
	}
	if _, err := w.Enqueuer.Enqueue(ctx, args); err != nil {
		slog.Warn("ruler pass: enqueuing the next pass failed; re-running this job", "site", args.Site, "err", err)
		return jobq.Snooze(rerunDelay)
	}
	return nil
}
