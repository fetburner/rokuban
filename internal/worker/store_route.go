package worker

import (
	"context"
	"fmt"
	"log/slog"
	"sort"

	"github.com/fetburner/rokuban/internal/config"
	"github.com/fetburner/rokuban/internal/jobq"
	"github.com/fetburner/rokuban/internal/jobs"
	"github.com/fetburner/rokuban/internal/metrics"
	"github.com/fetburner/rokuban/internal/store"
)

// storeRoute は、置き場で修飾したキューのジョブを、その置き場に束ねたワーカーへ振り分ける。
//
// 置き場ごとのワーカーは MountedStore と置き場に束ねた store を持つ 1 つの
// 通常のワーカーで、置き場を取り違えて書く余地を持たない。この型は、ジョブが指す置き場を
// このプロセスがマウントしているかを実行時に照合する二次防御でもある（site の jobs.VerifySite と同じ形）。
// 一次防御はキュー選択そのもので、置き場 A のキューを購読しない worker は置き場 B のジョブを
// 取らない。照合に落ちたジョブは失敗にし、メトリクスを出す。
type storeRoute[T jobq.Args] struct {
	kind    string
	workers map[string]jobq.Worker[T]
	// pick はジョブを実行する置き場を返す。投入側が選んだ置き場（QueueStore）か、
	// ingest のように実行時に決める置き場である。
	pick func(ctx context.Context, args T) (string, error)
}

// Work は args の置き場に束ねたワーカーを呼ぶ。マウントしていない置き場なら失敗にする。
func (r *storeRoute[T]) Work(ctx context.Context, args T) error {
	name, err := r.pick(ctx, args)
	if err != nil {
		return fmt.Errorf("%s: choosing the store: %w", r.kind, err)
	}
	w, ok := r.workers[name]
	if !ok {
		metrics.StoreRouteMismatches.WithLabelValues(r.kind, name).Inc()
		return fmt.Errorf("%s: store %q is not among this worker's mounted stores %v, refusing before touching the filesystem",
			r.kind, name, r.mountedNames())
	}
	return w.Work(ctx, args)
}

func (r *storeRoute[T]) mountedNames() []string {
	names := make([]string, 0, len(r.workers))
	for name := range r.workers {
		names = append(names, name)
	}
	sort.Strings(names)
	return names
}

// queueStoreArgs は、投入側が実行する置き場を決める Args（jobs の QueueStore）。
type queueStoreArgs interface {
	jobq.Args
	QueueStore() string
}

// newStoreRoute は --stores の順に並んだ置き場ごとのワーカーを作り、Args の QueueStore で振り分ける。
// build は置き場に束ねた StoreWorkerConfig だけを受け取る。置き場の名前と root は stores の要素が持つので、
// 別の置き場の設定から worker を作る余地はない。
func newStoreRoute[T queueStoreArgs](kind string, stores []*StoreWorkerConfig, build func(*StoreWorkerConfig) jobq.Worker[T]) *storeRoute[T] {
	workers := make(map[string]jobq.Worker[T], len(stores))
	for _, s := range stores {
		workers[s.Mount.Name] = build(s)
	}
	return &storeRoute[T]{
		kind:    kind,
		workers: workers,
		pick:    func(_ context.Context, args T) (string, error) { return args.QueueStore(), nil },
	}
}

// chooseIngestStore は構築済み方針の規則で ingest の置き場を選ぶ。
func chooseIngestStore(ctx context.Context, chooser store.IngestStoreChooser, site string) (string, error) {
	name, err := chooser.DesiredOriginalStoreAtIngest(ctx, site)
	if err != nil {
		return "", fmt.Errorf("evaluating the original store rules: %w", err)
	}
	return name, nil
}

// ingestRouteConfig は ingest の振り分けに使う値を持つ。
type ingestRouteConfig struct {
	stores        []*StoreWorkerConfig
	chooser       store.IngestStoreChooser
	storagePolicy config.StorageConfig
}

// newIngestRoute は ingest を、マウントした置き場のうち規則に合う置き場の worker へ振り分ける。
//
// 書き込み先は、置き場の規則を年齢 0 で評価して一致した置き場のうち、
// このプロセスがマウントしているものである。無ければ、マウントしている
// 置き場のうち `--stores` の順で先頭の置き場に書く。規則の評価が失敗した
// ときも先頭の置き場に書き、Error ログを出す。この書き込み先は
// TestIngestRouteFallsBackToTheFirstMountedStoreWhenTheRulesFail が固定している。
//
// desired との差は転送が埋めるので、原本を失わないよう、置き場を理由に
// ingest が止まる経路は作らない。規則に一致する置き場が無いときと、
// 一致した置き場をマウントしていないときは、desired の置き場と実際に
// 書いた置き場を Warn ログに残す（TestIngestRouteLogsFallbackDestination）。
//
// メトリクスにせずログに残すのは、このログが Work の試行 1 回につき
// 高々 1 回しか出ないからである。転送待ちの積み上がり自体は
// rokuban_storage_transfer_waiting_assets で見える。ここでは、ingest の
// 時点で desired と違う置き場に書いたことを、後から特定できれば足りる。
//
// 最後の規則が無条件であることは、設定検証が強制する
// （TestStoragePolicyValidation）。そのため desired が空になるのは、
// 設定と SQL の評価が食い違ったときだけである。このときも Warn にする。
//
// 規則の評価は SQL の関数が行い、ここには規則の写しを置かない。
// build には振り分け先の置き場に束ねた StoreWorkerConfig を渡す。
func newIngestRoute(config ingestRouteConfig, build func(*StoreWorkerConfig) jobq.Worker[jobs.IngestJobArgs]) *storeRoute[jobs.IngestJobArgs] {
	workers := make(map[string]jobq.Worker[jobs.IngestJobArgs], len(config.stores))
	for _, s := range config.stores {
		workers[s.Mount.Name] = build(s)
	}
	var first string
	if len(config.stores) > 0 {
		first = config.stores[0].Mount.Name
	}
	return &storeRoute[jobs.IngestJobArgs]{
		kind:    "ingest",
		workers: workers,
		pick: func(ctx context.Context, args jobs.IngestJobArgs) (string, error) {
			if len(config.stores) == 0 {
				return "", fmt.Errorf("no store is mounted")
			}
			if config.chooser != nil && len(config.storagePolicy.Originals) > 0 {
				name, err := chooseIngestStore(ctx, config.chooser, args.Site)
				if err != nil {
					// 置き場の選択の失敗で ingest を止めない。転送が後で埋めるので、先頭のマウント済みの置き場に書く。
					slog.Error("ingest: choosing the original store failed; writing to the first mounted store",
						"site", args.Site, "record_id", args.RecordID, "actual_store", first, "error", err)
					return first, nil
				}
				if _, ok := workers[name]; ok {
					return name, nil
				}
				slog.Warn("ingest: the desired original store is not mounted or was not chosen; writing to the first mounted store",
					"site", args.Site,
					"record_id", args.RecordID,
					"desired_store", name,
					"actual_store", first)
			}
			return first, nil
		},
	}
}
