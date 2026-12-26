package main

import (
	"bytes"
	"context"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/spf13/cobra"

	"github.com/fetburner/rokuban/internal/config"
	"github.com/fetburner/rokuban/internal/jobq"
	riveradaptertest "github.com/fetburner/rokuban/internal/jobq/riveradapter/testutil"
	"github.com/fetburner/rokuban/internal/store"
	"github.com/fetburner/rokuban/internal/testutil"
)

func newRiverEnqueuer(t *testing.T, pool *pgxpool.Pool) jobq.Enqueuer {
	t.Helper()
	cfg := &config.Config{Worker: config.WorkerConfig{Engine: "river"}}
	enqueuer, closeAdapter, err := newInsertOnlyEnqueuer(t.Context(), cfg, &dbHandle{pg: pool})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { closeJobAdapter(closeAdapter) })
	return enqueuer
}

func requireEnqueuedJob(t *testing.T, ctx context.Context, pool *pgxpool.Pool, job, site string) string {
	t.Helper()
	row := riveradaptertest.RequireRiverKindInserted(t, ctx, pool, strings.ReplaceAll(job, "-", "_"))
	if site != "" {
		args := riveradaptertest.MustDecodeRiverJobArgs[struct {
			Site string `json:"site"`
		}](t, row)
		if args.Site != site {
			t.Errorf("%s site = %q, want %q", job, args.Site, site)
		}
	}
	return row.Queue
}

// rokuban enqueue ruler-pass がジョブを投入すること。
func TestRunEnqueue_InsertsJob(t *testing.T) {
	pool := testutil.SetupDB(t)
	ctx := context.Background()

	var out bytes.Buffer
	if err := runEnqueue(ctx, newRiverEnqueuer(t, pool), "ruler-pass", store.DefaultSite, &out); err != nil {
		t.Fatalf("runEnqueue: %v", err)
	}

	if !strings.Contains(out.String(), "inserted job") {
		t.Errorf("output = %q, want to contain %q", out.String(), "inserted job")
	}

	requireEnqueuedJob(t, ctx, pool, "ruler-pass", store.DefaultSite)
}

// 既に同じサイトのジョブが待機中なら投入せず、終了コード 0 相当（error が nil）
// であること。CronJob が失敗扱いにならないようにするための挙動
// （docs/data.md §2、UniqueOpts による合流）。
//
// 合流の期限を持たない epg-sync で固定する。ruler-pass と reconcile-pass の合流は時刻の枠で
// 区切られるので、2 回の投入が枠の境目をまたぐと両方とも入る。
func TestRunEnqueue_AlreadyPending_SkipsWithoutError(t *testing.T) {
	pool := testutil.SetupDB(t)
	ctx := context.Background()

	var first bytes.Buffer
	if err := runEnqueue(ctx, newRiverEnqueuer(t, pool), "epg-sync", store.DefaultSite, &first); err != nil {
		t.Fatalf("runEnqueue (first): %v", err)
	}

	var second bytes.Buffer
	if err := runEnqueue(ctx, newRiverEnqueuer(t, pool), "epg-sync", store.DefaultSite, &second); err != nil {
		t.Fatalf("runEnqueue (second) returned error, want nil (合流時も終了コード 0): %v", err)
	}
	if !strings.Contains(second.String(), "already pending") {
		t.Errorf("output = %q, want to contain %q", second.String(), "already pending")
	}

	requireEnqueuedJob(t, ctx, pool, "epg-sync", store.DefaultSite)
}

// epg-sync も同様に投入できること（epg_sync と ruler_pass の両方が対応していることの
// 確認）。
func TestRunEnqueue_EpgSync(t *testing.T) {
	pool := testutil.SetupDB(t)
	ctx := context.Background()

	var out bytes.Buffer
	if err := runEnqueue(ctx, newRiverEnqueuer(t, pool), "epg-sync", store.DefaultSite, &out); err != nil {
		t.Fatalf("runEnqueue: %v", err)
	}

	requireEnqueuedJob(t, ctx, pool, "epg-sync", store.DefaultSite)
}

// reconcile-pass も投入できること（epg_sync / ruler_pass / reconcile_pass の
// 3 ジョブすべてが rokuban enqueue に対応していることの確認。issue #24 M2-17）。
func TestRunEnqueue_ReconcilePass(t *testing.T) {
	pool := testutil.SetupDB(t)
	ctx := context.Background()

	var out bytes.Buffer
	if err := runEnqueue(ctx, newRiverEnqueuer(t, pool), "reconcile-pass", store.DefaultSite, &out); err != nil {
		t.Fatalf("runEnqueue: %v", err)
	}

	requireEnqueuedJob(t, ctx, pool, "reconcile-pass", store.DefaultSite)
}

// record-sweep も投入できること（watcher の 3 段構えのうち (c) 定期全量突き合わせを
// ジョブに切り出したことの確認。issue #24 M2-18）。
func TestRunEnqueue_RecordSweep(t *testing.T) {
	pool := testutil.SetupDB(t)
	ctx := context.Background()

	var out bytes.Buffer
	if err := runEnqueue(ctx, newRiverEnqueuer(t, pool), "record-sweep", store.DefaultSite, &out); err != nil {
		t.Fatalf("runEnqueue: %v", err)
	}

	requireEnqueuedJob(t, ctx, pool, "record-sweep", store.DefaultSite)
}

// tuner-sync も投入できること（チューナー射影を CronJob から回せることの確認。
// issue #24 M2-10）。
func TestRunEnqueue_TunerSync(t *testing.T) {
	pool := testutil.SetupDB(t)
	ctx := context.Background()

	var out bytes.Buffer
	if err := runEnqueue(ctx, newRiverEnqueuer(t, pool), "tuner-sync", store.DefaultSite, &out); err != nil {
		t.Fatalf("runEnqueue: %v", err)
	}

	requireEnqueuedJob(t, ctx, pool, "tuner-sync", store.DefaultSite)
}

// catalog-export も投入できること（M3-9 / issue #71）。
// site 非依存なので site は空で渡す（issue #200）。
func TestRunEnqueue_CatalogExport(t *testing.T) {
	pool := testutil.SetupDB(t)
	ctx := context.Background()

	var out bytes.Buffer
	if err := runEnqueue(ctx, newRiverEnqueuer(t, pool), "catalog-export", "test-store", &out); err != nil {
		t.Fatalf("runEnqueue: %v", err)
	}
	if !strings.Contains(out.String(), "inserted job") {
		t.Errorf("output = %q, want to contain %q", out.String(), "inserted job")
	}
	if !strings.Contains(out.String(), `for store "test-store"`) || strings.Contains(out.String(), "for site") {
		t.Errorf("output = %q, want a store-scoped job to mention the store and not a site", out.String())
	}

	if queue := requireEnqueuedJob(t, ctx, pool, "catalog-export", ""); queue != "original_test-store" {
		t.Errorf("catalog_export queue = %q, want %q", queue, "original_test-store")
	}
}

// encode-reconcile も投入できること（issue #163）。`worker.periodic_jobs: false`
// の構成ではこの経路（CronJob → enqueue）が定期パスの唯一の契機になるので、
// 投入できること自体が受け入れ条件の一部になる。
func TestRunEnqueue_EncodeReconcile(t *testing.T) {
	pool := testutil.SetupDB(t)
	ctx := context.Background()

	var out bytes.Buffer
	if err := runEnqueue(ctx, newRiverEnqueuer(t, pool), "encode-reconcile", "", &out); err != nil {
		t.Fatalf("runEnqueue: %v", err)
	}
	if !strings.Contains(out.String(), "inserted job") {
		t.Errorf("output = %q, want to contain %q", out.String(), "inserted job")
	}
	if strings.Contains(out.String(), "for site") {
		t.Errorf("output = %q, site-independent job must not mention site", out.String())
	}

	requireEnqueuedJob(t, ctx, pool, "encode-reconcile", "")
}

// thumbnail-reconcile も投入できること。site 非依存で、k8s の CronJob から
// `worker.periodic_jobs: false` の構成でも起動できる必要がある。
func TestRunEnqueue_ThumbnailReconcile(t *testing.T) {
	pool := testutil.SetupDB(t)
	ctx := context.Background()

	var out bytes.Buffer
	if err := runEnqueue(ctx, newRiverEnqueuer(t, pool), "thumbnail-reconcile", "", &out); err != nil {
		t.Fatalf("runEnqueue: %v", err)
	}
	if !strings.Contains(out.String(), "inserted job") {
		t.Errorf("output = %q, want to contain %q", out.String(), "inserted job")
	}
	if strings.Contains(out.String(), "for site") {
		t.Errorf("output = %q, site-independent job must not mention site", out.String())
	}

	requireEnqueuedJob(t, ctx, pool, "thumbnail-reconcile", "")
}

func TestRunEnqueue_TSScanReconcile(t *testing.T) {
	pool := testutil.SetupDB(t)
	ctx := context.Background()

	var out bytes.Buffer
	if err := runEnqueue(ctx, newRiverEnqueuer(t, pool), "ts-scan-reconcile", "", &out); err != nil {
		t.Fatalf("runEnqueue: %v", err)
	}
	if !strings.Contains(out.String(), "inserted job") {
		t.Errorf("output = %q, want to contain %q", out.String(), "inserted job")
	}
	if strings.Contains(out.String(), "for site") {
		t.Errorf("output = %q, site-independent job must not mention site", out.String())
	}

	first := requireEnqueuedJob(t, ctx, pool, "ts-scan-reconcile", "")
	if first != "cleanup" {
		t.Errorf("ts_scan_reconcile queue = %q, want literal %q", first, "cleanup")
	}

	var duplicate bytes.Buffer
	if err := runEnqueue(ctx, newRiverEnqueuer(t, pool), "ts-scan-reconcile", "", &duplicate); err != nil {
		t.Fatalf("runEnqueue duplicate: %v", err)
	}
	if !strings.Contains(duplicate.String(), "already pending") {
		t.Errorf("duplicate output = %q, want coalescing", duplicate.String())
	}
}

func TestRunEnqueue_CMDetectReconcile(t *testing.T) {
	pool := testutil.SetupDB(t)
	ctx := context.Background()

	var out bytes.Buffer
	if err := runEnqueue(ctx, newRiverEnqueuer(t, pool), "cm-detect-reconcile", "", &out); err != nil {
		t.Fatalf("runEnqueue: %v", err)
	}
	if !strings.Contains(out.String(), "inserted job") {
		t.Errorf("output = %q, want to contain %q", out.String(), "inserted job")
	}
	if strings.Contains(out.String(), "for site") {
		t.Errorf("output = %q, site-independent job must not mention site", out.String())
	}

	requireEnqueuedJob(t, ctx, pool, "cm-detect-reconcile", "")
}

// storage-sync も投入できること（issue #238 M7-5）。catalog-export と同じく
// site 非依存なので site は空で渡す。
func TestRunEnqueue_StorageSync(t *testing.T) {
	pool := testutil.SetupDB(t)
	ctx := context.Background()

	var out bytes.Buffer
	if err := runEnqueue(ctx, newRiverEnqueuer(t, pool), "storage-sync", "test-store", &out); err != nil {
		t.Fatalf("runEnqueue: %v", err)
	}
	if !strings.Contains(out.String(), "inserted job") {
		t.Errorf("output = %q, want to contain %q", out.String(), "inserted job")
	}
	if strings.Contains(out.String(), "for site") {
		t.Errorf("output = %q, a store-scoped job must not mention site", out.String())
	}

	if queue := requireEnqueuedJob(t, ctx, pool, "storage-sync", ""); queue != "storage_test-store" {
		t.Errorf("storage_sync queue = %q, want %q", queue, "storage_test-store")
	}
}

// delete-reconcile も投入できること。**`worker.periodic_jobs: false`
// （k8s の出荷値）ではこの経路が唯一の投入者**になるので、載っていないと
// ごみ箱・孤児回収のパスが一度も走らない構成ができる。物理処理は置き場に束縛されるので
// store を渡し、mirakc site は指定しない。
func TestRunEnqueue_DeleteReconcile(t *testing.T) {
	pool := testutil.SetupDB(t)
	ctx := context.Background()

	var out bytes.Buffer
	if err := runEnqueue(ctx, newRiverEnqueuer(t, pool), "delete-reconcile", "test-store", &out); err != nil {
		t.Fatalf("runEnqueue: %v", err)
	}
	if !strings.Contains(out.String(), "inserted job") {
		t.Errorf("output = %q, want to contain %q", out.String(), "inserted job")
	}
	if strings.Contains(out.String(), "for site") {
		t.Errorf("output = %q, site-independent job must not mention site", out.String())
	}

	queue := requireEnqueuedJob(t, ctx, pool, "delete-reconcile", "")
	// 置き場で修飾した original キューに乗ること（DeleteReconcileArgs.Spec と置き場）。KEDA の
	// スケーラはキュー名で引くので、ここがずれると CronJob が投入しても誰も起きない。
	if queue != "original_test-store" {
		t.Errorf("delete_reconcile queue = %q, want %q", queue, "original_test-store")
	}
}

// delete-reconcile が待機中なら投入せず exit 0 相当（error が nil）であること。
// **CronJob が唯一の投入者**になる構成では、前の周回のジョブがまだ available の
// まま次の発火が来る形が普通に起きる（worker が 0 にスケールしていると誰も
// 消化しない）。epg-sync と同じ形（UniqueOpts による合流）で固定する。
func TestRunEnqueue_DeleteReconcile_AlreadyPending_SkipsWithoutError(t *testing.T) {
	pool := testutil.SetupDB(t)
	ctx := context.Background()

	var first bytes.Buffer
	if err := runEnqueue(ctx, newRiverEnqueuer(t, pool), "delete-reconcile", "test-store", &first); err != nil {
		t.Fatalf("runEnqueue (1 回目): %v", err)
	}

	var second bytes.Buffer
	if err := runEnqueue(ctx, newRiverEnqueuer(t, pool), "delete-reconcile", "test-store", &second); err != nil {
		t.Fatalf("runEnqueue (2 回目) は合流して nil を返すこと: %v", err)
	}

	if queue := requireEnqueuedJob(t, ctx, pool, "delete-reconcile", ""); queue != "original_test-store" {
		t.Errorf("delete_reconcile queue = %q, want %q", queue, "original_test-store")
	}
}

// 未知のジョブ名はエラーになること。
func TestRunEnqueue_UnknownJob(t *testing.T) {
	pool := testutil.SetupDB(t)
	ctx := context.Background()

	var out bytes.Buffer
	if err := runEnqueue(ctx, newRiverEnqueuer(t, pool), "no-such-job", store.DefaultSite, &out); err == nil {
		t.Fatal("unknown job のとき error を期待したが nil だった")
	}
}

func newEnqueueJobScopeTestCmd(t *testing.T) *cobra.Command {
	t.Helper()
	cmd := &cobra.Command{Use: "test"}
	cmd.Flags().String("site", "", "")
	cmd.Flags().String("store", "", "")
	return cmd
}

// resolveEnqueueJobScope が site 束縛・置き場ごと・範囲なしのジョブを正しく分岐すること（issue #200）。
func TestResolveEnqueueJobScope(t *testing.T) {
	cfg := workerSpecTestConfig(t) // 2 サイト（tokyo, takamatsu）と FS 置き場 1 つ（test-store）
	twoStores := *cfg
	twoStores.Storage.Stores = map[string]config.StoreConfig{"tokyo": {Kind: "fs"}, "takamatsu": {Kind: "fs"}}

	tests := []struct {
		name    string
		cfg     *config.Config
		job     string
		flags   map[string]string
		want    string
		wantErr string
	}{
		{name: "scope-less job without flags", cfg: cfg, job: "encode-reconcile", want: ""},
		{name: "scope-less job rejects --site", cfg: cfg, job: "encode-reconcile", flags: map[string]string{"site": "tokyo"}, wantErr: "does not take --site"},
		{name: "scope-less job rejects an empty --site= too", cfg: cfg, job: "encode-reconcile", flags: map[string]string{"site": ""}, wantErr: "does not take --site"},
		{name: "scope-less job rejects --store", cfg: cfg, job: "encode-reconcile", flags: map[string]string{"store": "test-store"}, wantErr: "does not take --store"},
		{name: "site-bound job needs --site under two sites", cfg: cfg, job: "ruler-pass", wantErr: "--site is required"},
		{name: "site-bound job with --site", cfg: cfg, job: "epg-sync", flags: map[string]string{"site": "takamatsu"}, want: "takamatsu"},
		{name: "site-bound job rejects --store", cfg: cfg, job: "epg-sync", flags: map[string]string{"site": "tokyo", "store": "test-store"}, wantErr: "does not take --store"},
		{name: "store job defaults to the only fs store", cfg: cfg, job: "delete-reconcile", want: "test-store"},
		{name: "store job rejects --site", cfg: cfg, job: "delete-reconcile", flags: map[string]string{"site": "tokyo"}, wantErr: "does not take --site"},
		{name: "store job needs --store under two fs stores", cfg: &twoStores, job: "catalog-export", wantErr: "--store is required"},
		{name: "store job with --store", cfg: &twoStores, job: "catalog-export", flags: map[string]string{"store": "takamatsu"}, want: "takamatsu"},
		{name: "store job rejects an s3 or unknown store", cfg: &twoStores, job: "storage-sync", flags: map[string]string{"store": "nowhere"}, wantErr: "not an fs store"},
		{name: "unknown job", cfg: cfg, job: "no-such-job", wantErr: "unknown job"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			cmd := newEnqueueJobScopeTestCmd(t)
			for k, v := range tt.flags {
				if err := cmd.Flags().Set(k, v); err != nil {
					t.Fatalf("Set(%s): %v", k, err)
				}
			}
			got, err := resolveEnqueueJobScope(cmd, tt.job, tt.cfg)
			if tt.wantErr != "" {
				if err == nil || !strings.Contains(err.Error(), tt.wantErr) {
					t.Fatalf("error = %v, want containing %q", err, tt.wantErr)
				}
				return
			}
			if err != nil || got != tt.want {
				t.Fatalf("scope = %q, %v; want %q", got, err, tt.want)
			}
		})
	}
}

// enqueueJobs の分類が一貫していること。次にジョブを足す人が分類を書き忘れる経路にならないよう、
// 現状の契約をリテラルで固定する（issue #200）。置き場ごとのジョブは、置き場で修飾するキューに載るもの。
func TestEnqueueJobs_ScopeClassification(t *testing.T) {
	for _, tc := range []struct {
		name                        string
		requiresSite, requiresStore bool
		want                        string
	}{
		{"scope-less", false, false, "cm-detect-reconcile,encode-reconcile,label-rule-reconcile,storage-transfer-reconcile,thumbnail-reconcile,ts-scan-reconcile"},
		{"site-bound", true, false, "epg-sync,reconcile-pass,record-sweep,ruler-pass,tuner-sync"},
		{"store-bound", false, true, "catalog-export,delete-reconcile,storage-sync"},
	} {
		if got := strings.Join(sortedJobNamesByScope(tc.requiresSite, tc.requiresStore), ","); got != tc.want {
			t.Errorf("%s jobs = %s, want %s", tc.name, got, tc.want)
		}
	}
	if got := len(sortedJobNamesByScope(true, true)); got != 0 {
		t.Errorf("%d jobs require both a site and a store, want none", got)
	}
}
