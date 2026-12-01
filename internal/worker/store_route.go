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
	"github.com/fetburner/rokuban/internal/storemarker"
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

// newStoreRoute は MountSet の各 entry に worker を作り、Args の QueueStore で振り分ける。
// Build は置き場スコープの設定だけを受け取る。MountSet が順序と物理 identity の正本であり、
// 別キー・別 mount を指す store 設定から worker は作らない。
func newStoreRoute[T queueStoreArgs](kind string, mounts storemarker.MountSet, stores map[string]*StoreWorkerConfig, build func(*StoreWorkerConfig) jobq.Worker[T]) *storeRoute[T] {
	workers := make(map[string]jobq.Worker[T], len(stores))
	for _, mount := range mounts.Stores() {
		scoped, ok := stores[mount.Name]
		if !ok || scoped == nil || scoped.Mount != mount {
			continue
		}
		workers[mount.Name] = build(scoped)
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

// newIngestRoute は ingest を、マウントした置き場のうち規則に合う置き場の worker へ振り分ける。
// 書き込み先は、マウント集合に含まれる desired store。規則の失敗や未マウント時は
// MountSet の先頭へ fallback する。順序は CLI で指定された優先順であり、名前順ではない。
type ingestRouteConfig struct {
	mounts        storemarker.MountSet
	stores        map[string]*StoreWorkerConfig
	chooser       store.IngestStoreChooser
	storagePolicy config.StorageConfig
}

func newIngestRoute(config ingestRouteConfig, build func(*StoreWorkerConfig) jobq.Worker[jobs.IngestJobArgs]) *storeRoute[jobs.IngestJobArgs] {
	workers := make(map[string]jobq.Worker[jobs.IngestJobArgs], len(config.stores))
	for _, mount := range config.mounts.Stores() {
		scoped, ok := config.stores[mount.Name]
		if !ok || scoped == nil || scoped.Mount != mount {
			continue
		}
		workers[mount.Name] = build(scoped)
	}
	first, hasMount := config.mounts.First()
	return &storeRoute[jobs.IngestJobArgs]{
		kind:    "ingest",
		workers: workers,
		pick: func(ctx context.Context, args jobs.IngestJobArgs) (string, error) {
			if !hasMount {
				return "", fmt.Errorf("no store is mounted")
			}
			if config.chooser != nil && len(config.storagePolicy.Originals) > 0 {
				name, err := chooseIngestStore(ctx, config.chooser, args.Site)
				if err != nil {
					slog.Error("ingest: choosing the original store failed; writing to the first mounted store",
						"site", args.Site, "record_id", args.RecordID, "actual_store", first.Name, "error", err)
					return first.Name, nil
				}
				if _, ok := workers[name]; ok {
					return name, nil
				}
				slog.Warn("ingest: the desired original store is not mounted or was not chosen; writing to the first mounted store",
					"site", args.Site,
					"record_id", args.RecordID,
					"desired_store", name,
					"actual_store", first.Name)
			}
			return first.Name, nil
		},
	}
}
