package main

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"maps"
	"net/http"
	"os"
	"os/signal"
	"slices"
	"strings"
	"syscall"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/spf13/cobra"
	"golang.org/x/sync/errgroup"

	"github.com/fetburner/rokuban/internal/api"
	"github.com/fetburner/rokuban/internal/config"
	"github.com/fetburner/rokuban/internal/encode"
	"github.com/fetburner/rokuban/internal/ingest"
	"github.com/fetburner/rokuban/internal/jobq"
	"github.com/fetburner/rokuban/internal/jobq/queuecounthttp"
	"github.com/fetburner/rokuban/internal/jobs"
	"github.com/fetburner/rokuban/internal/mediapublish"
	"github.com/fetburner/rokuban/internal/metrics"
	"github.com/fetburner/rokuban/internal/mirakc"
	"github.com/fetburner/rokuban/internal/notifier"
	"github.com/fetburner/rokuban/internal/objstore"
	"github.com/fetburner/rokuban/internal/objstore/cryptstore"
	"github.com/fetburner/rokuban/internal/objstore/fsstore"
	"github.com/fetburner/rokuban/internal/objstore/s3store"
	"github.com/fetburner/rokuban/internal/role"
	"github.com/fetburner/rokuban/internal/ruler"
	"github.com/fetburner/rokuban/internal/store"
	"github.com/fetburner/rokuban/internal/storemarker"
	"github.com/fetburner/rokuban/internal/streamer"
	"github.com/fetburner/rokuban/internal/tsscan"
	"github.com/fetburner/rokuban/internal/watcher"
	"github.com/fetburner/rokuban/internal/webhook"
	"github.com/fetburner/rokuban/internal/worker"
	"github.com/fetburner/rokuban/web"
)

var (
	allRoles = []string{"api", "worker", "watcher", "streamer", "notifier"}
	// シングルトンロールは排他ロックでリーダー選出し、1 プロセスだけが実行する。
	// ruler / reconciler はここに含まれない — シングルトンではなく worker が引く River
	// ジョブ（ruler_pass / reconcile_pass）になったため（docs/data.md §2、
	// docs/overview.md「ロールは『プロセスの形』を表し、『どの仕事をするか』は
	// 表さない」、issue #24 M2-17）。notifier も同じ理由でここに含まれない —
	// 複数レプリカが各自 LISTEN して自分の SSE クライアントに配るだけなので、
	// 1 プロセスに絞る必要がない（docs/data.md §3、issue #24 M2-19）。
	// シングルトンは watcher だけになった。
	singletonRoles = []string{"watcher"}
)

const (
	// httpReadHeaderTimeout はリクエストヘッダーを読み切るまでの上限。Rokuban は
	// nginx 等のリバースプロキシを必須にせず `--all` で単体動作することを要件に
	// しており（docs/api/deployment.md §単一バイナリの自己完結）、前段プロキシの
	// タイムアウトを前提にできない構成で直接 listen しうる。この下限はアプリ
	// 自身が持つ必要がある。無ければヘッダー送信を極端に遅くするクライアントが
	// 接続と goroutine を無期限に握り、多重接続でファイルディスクリプタ／メモリを
	// 枯渇させられる（issue #368）。
	//
	// 10 秒という値は、slow-header 接続を有限時間で切る基準として mirakc
	// クライアント側の responseHeaderTimeout（internal/mirakc/client.go の
	// 30 秒。応答待ちなので許容が広い）より短く取った、という相対関係だけを
	// 根拠にしている。通常のクライアントのヘッダー送信にどれだけ掛かるかは
	// 未計測。ReadHeaderTimeout が実際に slow-header 接続を切ることは
	// TestNewHTTPServer_SlowHeaderConnectionIsClosed で、この値が本番の配線に
	// 載っていることは TestNewProductionHTTPServer_UsesReviewedTimeouts と
	// TestServerSlowHeaderConnectionIsClosed で確認。
	httpReadHeaderTimeout = 10 * time.Second

	// httpIdleTimeout は keep-alive 接続がリクエストとリクエストの間で無期限に
	// 張られたままにならないための上限。net/http の IdleTimeout は「次の
	// リクエストの到着待ち」の間だけ働き、ハンドラが応答を書き続けている間
	// （SSE の hub.Run や HLS のセグメント配信）は対象にならないため、WriteTimeout
	// を一律に設定する場合と異なり長寿命配信を切らない —— この主張は
	// TestNewHTTPServer_LongRunningHandlerNotCutByIdleTimeout で、ハンドラが
	// IdleTimeout を超えて書き続ける間も接続が切られないことを実測して確認して
	// ある。アイドルな keep-alive 接続が期限で切られる側は
	// TestNewHTTPServer_IdleConnectionIsClosedByIdleTimeout で確認。ReadTimeout
	// を設定していないため明示しないと無期限になる。
	httpIdleTimeout = 120 * time.Second

	// httpShutdownTimeout は SIGTERM 後に進行中のリクエストを書き終えるのを待つ
	// 上限（`http.Server.Shutdown`）。
	//
	// **プロセスの停止予算では River の drain と足し合わせる**（重なって進むが、
	// 上界は和になる。shutdownBudget のコメント参照）。`deploy/k8s/manifests_test.go` の
	// TestTerminationBudgetCoversPreStop は同じ 10 という数字をリテラルで持って
	// いる（実装の定数は参照していない --- 参照すると両方を同時に変えたときに
	// 何も主張しなくなるため）。**したがってここを変えてもあのテストは緑のまま**
	// なので、変えるときは向こうのリテラルと api.yaml の猶予も揃える。
	httpShutdownTimeout = 10 * time.Second

	// hardStopGrace は soft stop の猶予が切れて River が work ctx を cancel した
	// あと、**畳み終えるのを待つ**時間。
	//
	// ctx を切られた実行中のジョブが Work から戻り、River の completer が
	// その結果（`available` への差し戻しとエラー行）を書き終えるまでに要する。
	// **所要は測っていない。** プロセス自身が持つもう 1 つの停止予算
	// （httpShutdownTimeout）と同じ大きさに揃えた、という相対関係だけを根拠に
	// している。
	hardStopGrace = 10 * time.Second
)

// shutdownBudget は jobq runner の Stop を待つ上限を返す。**soft stop の猶予より
// 必ず長い。**
//
// 短いと、猶予の内側で完走するはずのジョブを**プロセスが先に抜けることで**
// 打ち切る。しかもその打ち切りは ctx の cancel ですらない（プロセスが終わる
// だけ）ので、行は `running` のまま残り、回収は `JobRescuer`（リーダーだけが
// 動かす保守サービス）に委ねることになる --- ロール分割構成では、常駐 client
// （notifier / watcher の Deployment のどちらか。leader である方）が rescue
// するが、締切は `rescue_stuck_jobs_after` （River 既定 1h）で、その間その行は
// running のまま残る。一方、プロセスが
// 自分でエスカレートして畳めば行は `available` に戻り、次に起きた worker が
// すぐ引き直せる。**「試行を 1 つ潰す」と「回収まで待たされる」の差**である。
//
// **時計が 2 つあるので余裕が要る。** River の escalate は SIGTERM の瞬間から
// 測る（`fetchCtx` が start ctx から派生し、その Done で soft stop タイマーが
// 走り出す）が、この締切は `eg.Wait()` が戻ってから測る。同じ区間を別の原点で
// 測っているので、`soft` ちょうどでは足りない。
//
// **これはプロセス全体の停止予算ではない。** 2 つの停止（HTTP と River の drain）
// は SIGTERM を契機に**重なって**進むので実際の停止はもっと早いことが多いが、
// この締切の原点が `eg.Wait()` の後にある以上、**上界は和**になる。k8s の
// `terminationGracePeriodSeconds` が包むべきはその和のほうである
// （docs/operations.md §5「Deployment 併用時」の足し算）。
func shutdownBudget(softStopTimeout time.Duration) time.Duration {
	return softStopTimeout + hardStopGrace
}

// stopWorkerForShutdown は常駐 worker の停止で runner の Stop に与える締切を
// 決めて呼ぶ。
//
// **締切を固定値にしない**ことがこの関数の全部である。固定だと、
// `--soft-stop-timeout` を長く取った構成（数時間の encode を載せる ScaledJob /
// Deployment）で「River はまだ猶予の内側なのにプロセスだけ先に抜ける」形になり、
// drain が黙って固定値で打ち切られる（shutdownBudget のコメント）。
//
// **RunE の defer から切り出してあるのはテストのため。** 実 DB で測ろうとすると
// 「猶予より長く走るジョブ」が要り、テストの所要が猶予そのものになる
// （TestStopRiverForShutdown_DeadlineFollowsSoftStopTimeout と
// TestServerCmd_SigtermDrainsRunningJob のコメント）。
func stopWorkerForShutdown(stopWorker func(context.Context) error, softStopTimeout time.Duration) {
	stopCtx, cancel := context.WithTimeout(context.Background(), shutdownBudget(softStopTimeout))
	defer cancel()
	// shutdown 中は呼び出し元に返す先がない。タイムアウトを付けている以上
	// 「実行中のジョブが終わらずタイムアウトした」は起こりうるので、
	// 握り潰さずログに残す（issue #58）。
	if err := stopWorker(stopCtx); err != nil {
		slog.Error("stopping job queue adapter", "err", err)
	}
}

// newProductionHTTPServer は本番の HTTP サーバーを構築する。
//
// タイムアウトを引数で受けず定数を自分で選ぶのが要点 —— newHTTPServer は同じ型
// （time.Duration）の引数を 2 つ隣接した位置で受けるため、呼び出し側で入れ替えても
// コンパイルは通り、10 秒と 120 秒が静かに逆になる（slow-header の窓が 12 倍に
// 開く）。呼び出し側に Duration を渡させないことで、その取り違えを表現不可能に
// する（不変条件 10「表現不可能にする方が強い」と同じ考え）。
func newProductionHTTPServer(addr string, handler http.Handler) *http.Server {
	return newHTTPServer(addr, handler, httpReadHeaderTimeout, httpIdleTimeout)
}

// newHTTPServer は Rokuban の HTTP サーバーを共通のタイムアウト設定で構築する。
// **本番の呼び出し側はこれを直接使わず newProductionHTTPServer を使う** ——
// readHeaderTimeout / idleTimeout を引数で受けているのは、テストが同じ配線を
// 数百 ms オーダーの値で通してタイムアウト動作を実測できるようにするため
// （実装の定数をテストが直接参照すると、定数を変えても落ちないテストになる）。
//
// WriteTimeout は意図的に設定しない —— SSE（notifier）・HLS（streamer）は
// レスポンスを長時間書き続けるため、一律の WriteTimeout はこれらを途中で
// 切断してしまう（エンドポイント特性ごとの判断が要る。issue #368「罠」）。
//
// MaxHeaderBytes も設定しない（net/http の既定である DefaultMaxHeaderBytes =
// 1MiB を使う）。1MiB に届くヘッダーを送るクライアントは想定しておらず（実測は
// していない）、slow-header 接続そのものは httpReadHeaderTimeout が有限時間で
// 切るので、ヘッダーサイズ側に別の上限を追加する理由が無いと判断した（issue
// #368「含むもの」2）。
func newHTTPServer(addr string, handler http.Handler, readHeaderTimeout, idleTimeout time.Duration) *http.Server {
	return &http.Server{
		Addr:              addr,
		Handler:           handler,
		ReadHeaderTimeout: readHeaderTimeout,
		IdleTimeout:       idleTimeout,
	}
}

// warnIfAllowedHostsEmpty は server.allowed_hosts が空のまま起動したときに
// WARN ログを出す。
//
// 空は Host ヘッダー検証（DNS rebinding 対策。アプリ内に認証を持たないため、
// これがある構成での唯一の防壁 —— internal/api.AllowedHosts のコメント参照）を
// 丸ごとスキップする「意図した緩和」（LAN 内から IP で直叩きする開発／小規模
// 構成向け）だが、docker-compose の既定構成（.env に `ROKUBAN_ALLOWED_HOSTS` を
// 設定しない）でも同じ形になる。この場合利用者が意識せず、非信頼 LAN や
// ポートフォワード環境で無認証・DNS rebinding 保護なしのサーバーを公開ポートに
// 全開にしてしまう（issue #374）。空でなければ何もしない。
//
// 呼び出しは resolveRoles の後・ロール分岐より前に置く。OpenAPI から生成される
// ルートはロールに関わらず生えるため（このファイル内 LiveEnabled 付近のコメント
// 参照）、Host allowlist はどのロール構成でも防壁として効いている。そのため
// --roles worker や --roles notifier だけのプロセスでも同じ条件で WARN が出る
// のは意図どおり（compose 既定構成に限らず、ロール分割デプロイの全 Pod に対する
// チェックとして機能する）。
//
// 判定（`len(allowedHosts) > 0`）は internal/api.AllowedHosts が検証を丸ごと
// スキップする条件（`internal/api/middleware.go` の `len(normalizedAllowedHosts)
// == 0`）と同じでなければ意味が無い。middleware 側が空要素を除去するなどの変更を
// すると、警告だけが黙って乖離する（「防壁は無いが警告も出ない」構成が作れる）。
// middleware のスキップ条件を触るときはここも合わせる。
func warnIfAllowedHostsEmpty(logger *slog.Logger, allowedHosts []string) {
	if len(allowedHosts) > 0 {
		return
	}
	logger.Warn("server.allowed_hosts is empty: Host header validation (DNS rebinding protection) is disabled; set server.allowed_hosts before exposing this port beyond localhost")
}

func newServerCmd() *cobra.Command {
	cmd := &cobra.Command{
		Use:   "server",
		Short: "Start the rokuban server",
		RunE:  runServer,
	}

	cmd.Flags().Bool("all", false, "run all roles")
	cmd.Flags().StringSlice("roles", nil, "roles to run (comma-separated: api,worker,watcher,streamer,notifier)")
	cmd.MarkFlagsMutuallyExclusive("all", "roles")
	cmd.MarkFlagsOneRequired("all", "roles")
	// 世代付き録画 HLS は streamer ロールで recording_hls.enabled のとき既定で載る。
	// config は全 Pod で共有するので、載せない Pod はこの argv で外す。
	cmd.Flags().Bool("no-recording-hls", false, "do not mount the generation-scoped recording HLS routes on the streamer role (needs the streamer role)")
	// --sites はプロセスの束縛を表す起動形態フラグで、config キーにしない
	// （resolveSiteBinding のコメント、docs/configuration.md §やらないこと）。
	// 未指定（デフォルト値 nil）と `--sites=`（空スライス）は
	// cmd.Flags().Changed で区別する。
	cmd.Flags().StringSlice(siteFlagName, nil,
		"mirakc sites this process is bound to (comma-separated). "+
			"Omit to bind to the registry's sole entry; pass an empty value to run unbound (central process)")
	// --stores も同じ「起動形態」の軸（resolveStoreBinding）。どの FS 置き場を
	// マウントするかで、worker が引く置き場の物理キューと MountSet が決まる。
	cmd.Flags().StringSlice(storeFlagName, nil,
		"fs stores this process mounts (comma-separated). Omit to mount the sole fs store; "+
			"pass an empty value to mount none")
	// --queues / --once も --sites と同じ「起動形態」の軸（resolveWorkerQueues /
	// onceFlagName のコメント）。--queues は config の worker.queues と
	// 排他で、両方指定は起動エラーになる。
	cmd.Flags().StringSlice(queuesFlagName, nil,
		"queues the worker role pulls (comma-separated logical names). "+
			"Mutually exclusive with worker.queues in the config file")
	cmd.Flags().Bool(onceFlagName, false,
		"exit after working a single job (for KEDA ScaledJob; requires --roles worker, "+
			"exactly one queue and worker.periodic_jobs: false)")
	cmd.Flags().Duration(onceIdleTimeoutFlagName, defaultOnceIdleTimeout,
		"in --once mode, exit successfully if no job is claimed within this duration "+
			"(never applies once a job is running)")
	// --soft-stop-timeout も同じ「起動形態」の軸（softStopTimeoutFlagName の
	// コメント）。対になる k8s の terminationGracePeriodSeconds は
	// shutdownBudget を包む長さにする。
	cmd.Flags().Duration(softStopTimeoutFlagName, defaultSoftStopTimeout,
		"how long a running job may keep going after SIGTERM before its context is cancelled "+
			"(the pod's terminationGracePeriodSeconds must cover this; asynq --once waits for Work to finish)")

	return cmd
}

// verifyStoreMarkersAtStartup は worker ロールのとき、マウントした各置き場の目印を検証し、
// すべて検証できたかを返す。
// 失敗は起動を止めず、ファイルシステムに依存する worker の操作を保留させる。
func verifyStoreMarkersAtStartup(roles []string, roots map[string]string) bool {
	if !slices.Contains(roles, "worker") {
		return true
	}
	ok := true
	for _, name := range sortedKeys(roots) {
		if err := storemarker.VerifyMediaStoreMarker(roots[name], name); err != nil {
			slog.Warn("media store marker could not be verified at startup; filesystem-dependent worker operations will be withheld",
				"store", name, "err", err)
			ok = false
		}
	}
	return ok
}

// sortedKeys は map のキーを昇順で返す。
func sortedKeys(m map[string]string) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	slices.Sort(keys)
	return keys
}

// newStreamerObjectStores は、streamer が配れる派生物の置き場を作る。
// FS はこのプロセスがマウントしたものだけ、遠隔は設定された全置き場を reader として登録する。
func newStreamerObjectStores(ctx context.Context, storage config.StorageConfig, roots map[string]string) (map[string]objstore.Store, error) {
	objects := make(map[string]objstore.Store, len(roots)+len(storage.Stores))
	storeNames := slices.Collect(maps.Keys(storage.Stores))
	slices.Sort(storeNames)
	for _, name := range storeNames {
		configured := storage.Stores[name]
		root := roots[name]
		objectStore, err := newObjectStore(ctx, name, configured, root, true)
		if err != nil {
			return nil, err
		}
		if objectStore != nil {
			if configured.Kind == "s3" && !configured.Crypt && configured.Delivery == "proxy" {
				objectStore, err = objstore.NewProxyDelivery(objectStore)
				if err != nil {
					return nil, fmt.Errorf("creating streamer object store %q: %w", name, err)
				}
			}
			objects[name] = objectStore
		}
	}
	return objects, nil
}

// newObjectStore は置き場の objstore を作る。readOnly は遠隔置き場を reader として作るかを指定する。
// FS の root が空なら (nil, nil) を返し、呼び出し元はその置き場を登録しない。未対応の種類はエラーを返す。
func newObjectStore(ctx context.Context, name string, configured config.StoreConfig, root string, readOnly bool) (objstore.Store, error) {
	switch configured.Kind {
	case "fs":
		if root == "" {
			return nil, nil
		}
		objectStore, err := fsstore.New(root)
		if err != nil {
			return nil, fmt.Errorf("creating filesystem object store %q: %w", name, err)
		}
		return objectStore, nil
	case "s3":
		// S3 は接続せずに作る（資格情報の取得・確認は各操作で行う）。
		cfg := s3store.Config{Endpoint: configured.Endpoint, Region: configured.Region, Bucket: configured.Bucket}
		if configured.Crypt {
			prefix, err := config.CryptEnvPrefix(name)
			if err != nil {
				return nil, err
			}
			password, salt := os.Getenv(prefix+"_PASSWORD"), os.Getenv(prefix+"_SALT")
			if password == "" || salt == "" {
				return nil, fmt.Errorf("encrypted object store %q requires %s_PASSWORD and %s_SALT", name, prefix, prefix)
			}
			inner, err := s3store.NewDeclaredSHA256(ctx, cfg, readOnly)
			if err != nil {
				return nil, fmt.Errorf("creating encrypted S3 object store %q: %w", name, err)
			}
			return cryptstore.New(inner, name, password, salt, readOnly)
		}
		if readOnly {
			objectStore, err := s3store.NewReader(ctx, cfg)
			if err != nil {
				return nil, fmt.Errorf("creating S3 object store reader %q: %w", name, err)
			}
			return objectStore, nil
		}
		objectStore, err := s3store.New(ctx, cfg)
		if err != nil {
			return nil, fmt.Errorf("creating S3 object store %q: %w", name, err)
		}
		return objectStore, nil
	default:
		return nil, fmt.Errorf("creating object store %q: unsupported kind %q", name, configured.Kind)
	}
}

// runServer は server サブコマンドの本体。
//
// newServerCmd から切り出してあるのは、フラグ登録を本体の直後に置くため
// （RunE の中に本体を直接書くと cmd.Flags() の並びが本体の向こう側になる）。
//
// DB・Redis の close と終了時の drain はこの関数に残す。once 購読は RunOnce が解除する。
// defer は登録した関数を終了時に逆順で実行するため、これらを構築ヘルパーへ
// 移すと pool.Close が River の drain より先に走り、running の Job 行を残す。
// asynq でも Server の停止完了まで Redis クライアントが必要になる。
//
// ロールの指定どおりに購読を開始する。River の notifier 同居 worker は回収と昇格を
// 担う（TestNotifierRunsResidentRescuerClient）。asynq の昇格と回収は購読側 Server が
// 担うため、notifier の運用には worker を併設する必要がない（TestRunOncePromotesDueSnoozedTask /
// TestRunOnceRecoversOrphanedTask）。watcher 同居 worker はどちらの構成でも reconciler を
// 引く役を持つ（起動形は TestWatcherRunsResidentReconcilerClient）。
func runServer(cmd *cobra.Command, _ []string) error {
	roles, err := resolveRoles(cmd)
	if err != nil {
		return err
	}
	noRecordingHLS, err := cmd.Flags().GetBool("no-recording-hls")
	if err != nil {
		return fmt.Errorf("reading --no-recording-hls: %w", err)
	}
	cfg, err := loadConfig(cmd)
	if err != nil {
		return err
	}
	if err := validateRoleStorageConfig(roles, cfg); err != nil {
		return err
	}
	storagePolicy, err := cfg.Storage.BuildStorePolicy()
	if err != nil {
		return fmt.Errorf("building storage policy: %w", err)
	}
	warnIfAllowedHostsEmpty(slog.Default(), cfg.Server.AllowedHosts)

	// 以降の判定（validateSiteBinding / RequiresEncodeTools / adapter の購読）は
	// すべてこの解決済みの queues を見る --- 片方だけが config を直接見ると、
	// argv で絞った Pod が「絞ったつもりで検査だけ全キュー基準」になる
	// （resolveWorkerQueues のコメント参照）。
	queues, err := resolveWorkerQueues(cmd, cfg.Worker.Queues, roles)
	if err != nil {
		return err
	}
	once, onceIdleTimeout, err := resolveOnce(cmd, roles)
	if err != nil {
		return err
	}
	softStopTimeout, err := resolveSoftStopTimeout(cmd, roles)
	if err != nil {
		return err
	}

	bound, err := resolveSiteBinding(cmd, cfg.Registry())
	if err != nil {
		return err
	}
	if err := validateSiteBinding(roles, bound, queues); err != nil {
		return err
	}
	mountSet, err := resolveMountedStores(cmd, cfg, roles, queues, once)
	if err != nil {
		return err
	}
	mounted := mountSet.Names()
	ingestStorageProbed, err := probeIngestStorageAtStartup(roles, queues, mountSet.Roots())
	if err != nil {
		return err
	}

	ctx, stop := installSignalHandler(cmd.Context())
	defer stop()

	pool, err := openDB(ctx, cfg, roles, len(bound), len(mounted))
	if err != nil {
		return err
	}
	// River の drain より後に閉じる。defer の LIFO により、後で登録する
	// River の defer が先に実行される。
	defer pool.Close()

	// 起動時の検査だけに使う。
	mediaStore := pool.MediaUnbound()
	if slices.Contains(roles, "worker") {
		if err := mediaStore.RequireAdoptedStoreRows(ctx); err != nil {
			return fmt.Errorf("validating media store assignment: %w", err)
		}
		// ProbeIngestStorage は media_dir の FS 操作列を DB 接続前に検査する。
		// こちらは DB にしかない rel_path の名前空間を検査する対応する guard で、
		// 前置導入前の行や移行前バックアップから復元した行を worker が読む前に
		// 拒否する。api はファイルシステムに依存しないため、この検査は worker
		// にだけ置く。
		if err := worker.ValidateMediaAssetRelPathNamespace(ctx, mediaStore); err != nil {
			return fmt.Errorf("validating media asset rel_path namespace: %w", err)
		}
	}
	// 全ロールで、待ち受けとジョブの購読より前に拒む（理由は CheckEncodeProfileMeaning のコメント）。
	// DB を読むだけなので、api が mirakc にもファイルシステムにも依存しないことは変わらない。
	if err := encode.CheckEncodeProfileMeaning(ctx, mediaStore, cfg.Encode); err != nil {
		return fmt.Errorf("validating encode profile meaning: %w", err)
	}

	// 汎用 webhook（M3-11）。URL 空なら no-op。worker（record_sweep）と
	// watcher の両方から同じ Client を使う。
	webhookClient := webhook.New(cfg.Webhook)

	var workerAdapter workerQueue
	if slices.Contains(roles, "worker") {
		base, deferred, err := newWorkerDeps(ctx, cfg, storagePolicy, bound, mountSet, queues, pool, webhookClient, ingestStorageProbed)
		if err != nil {
			return err
		}
		// 投入の契約は登録に渡した base.NotificationPruner と同じ値を使う。
		workerCfg := newWorkerClientConfig(cfg, bound, mounted, base.NotificationPruner, queues, once, softStopTimeout)
		adapter, closeAdapter, err := newJobAdapter(ctx, cfg, pool, base, workerCfg)
		if err != nil {
			return err
		}
		defer closeJobAdapter(closeAdapter)
		deferred.Set(adapter)
		workerAdapter = adapter
	}

	var insertOnly jobq.Enqueuer
	// insert-only は、worker の adapter が無いプロセスと、件数の口を出す notifier が持つ。
	// 生成された書き込みルートは全ロールに登録されるので、worker の adapter が無ければロールにかかわらず投入が要る。
	if workerAdapter == nil || slices.Contains(roles, "notifier") {
		enqueuer, closeAdapter, err := newInsertOnlyEnqueuer(ctx, cfg, pool)
		if err != nil {
			return err
		}
		defer closeJobAdapter(closeAdapter)
		insertOnly = enqueuer
	}
	// 件数取得を実装する adapter だけを公開する。River と asynq のどちらも件数を HTTP で出す。
	counter, _ := insertOnly.(jobq.DeliverableCounter)
	// watcher と、全ロールに登録される生成ルートは、worker の adapter があればそれで、無ければ insert-only で積む。
	enqueuer := insertOnly
	if workerAdapter != nil {
		enqueuer = workerAdapter
	}

	slog.Info("starting server", "roles", roles)
	eg, egCtx := errgroup.WithContext(ctx)
	srv, err := buildHTTPServer(egCtx, cfg, storagePolicy, roles, bound, mountSet.Roots(), pool, eg, noRecordingHLS, enqueuer, counter)
	if err != nil {
		return err
	}
	eg.Go(func() error {
		slog.Info("starting http server", "addr", cfg.Server.Listen)
		if httpErr := srv.ListenAndServe(); httpErr != nil && !errors.Is(httpErr, http.ErrServerClosed) {
			return fmt.Errorf("http server: %w", httpErr)
		}
		return nil
	})
	eg.Go(func() error {
		<-egCtx.Done()
		shutdownCtx, shutdownCancel := context.WithTimeout(context.Background(), httpShutdownTimeout)
		defer shutdownCancel()
		return srv.Shutdown(shutdownCtx)
	})

	if workerAdapter != nil {
		defer stopWorkerForShutdown(workerAdapter.Stop, softStopTimeout)
		var startErr error
		if once {
			_, startErr = workerAdapter.RunOnce(egCtx, ctx, onceIdleTimeout, stop)
		} else {
			startErr = workerAdapter.Start(ctx)
		}
		if startErr != nil {
			stop()
			startErr = fmt.Errorf("starting job queue adapter: %w", startErr)
			return errors.Join(startErr, eg.Wait())
		}
	}

	superviseSingletons(egCtx, roles, bound, eg, pool, enqueuer, webhookClient)

	err = eg.Wait()
	stop()
	slog.Info("shutting down")
	return err
}

// validateRoleStorageConfig は worker が起動前に要る storage 設定を検査する。
// 置き場のマウントに関する検査は validateStoreBinding が `--stores` から行う。
// streamer と api は置き場を持たなくても起動できる（site に束縛したライブ専用の streamer や、
// 読み取りが全置き場の active コピーを対象にする api）。
func validateRoleStorageConfig(roles []string, cfg *config.Config) error {
	if slices.Contains(roles, "worker") && cfg.Storage.ScratchDir == "" {
		return fmt.Errorf("validating config: worker role requires non-empty storage.scratch_dir")
	}
	return nil
}

// installSignalHandler は SIGINT / SIGTERM を受けるコンテキストを作る。
//
// **1 発目のシグナルで登録を外す。** 外さないと、その間に届く 2 発目は
// signal パッケージのチャネル（バッファ 1・読み手はもう居ない）に落ちて
// 捨てられ、既定動作（プロセス終了）が抑止されたままになる。その間ずっと
// Ctrl-C も `kill -TERM` も効かず、止める手段が SIGKILL だけになる。
//
// **外す契機は「1 発目のシグナル」であって「畳み終えたところ」ではない。**
// 後者にすると、drain を `eg.Wait` より先に回す 1 件消化モード
// （`RunOnce`）では畳み終えるまで外れず、`--soft-stop-timeout` を
// 長く取る構成ほど逃げ道が無くなる（数時間の猶予を勧めている先が
// ScaledJob = 1 件消化モードなので、一番効いてほしい構成で効かなくなる）。
//
// 両モードとも TestServerCmd_SecondSigtermKillsDrainingProcess が固定する。
// `runServer` 側の defer は、シグナルを受けずに終了する経路でも登録を解除する。
func installSignalHandler(parent context.Context) (context.Context, context.CancelFunc) {
	ctx, stop := signal.NotifyContext(parent, syscall.SIGINT, syscall.SIGTERM)
	context.AfterFunc(ctx, stop)
	return ctx, stop
}

// liveProfileSummaries は config のプロファイル定義を公開用の一覧へ写す
// （GET /api/live-profiles）。
//
// **写すのは name と height だけ。** video_codec / crf / qp / preset / extra_args /
// ffmpeg パスは公開面に載せない --- 載せるとフロントがそれを再現する形に育つ
// （`EncodeProfileSummary` と同じ規律。issue #869 の決定コメント）。
//
// **height は 0 なら省略する。** 0 は「スケールしない」の表現で、省略と 0 を
// 潰すと「height が設定されていない」という事実が公開面から消える
// （`json:"height,omitempty"` はポインタでは **nil のときだけ** 省略するので、
// `&0` を詰めれば `"height":0` が出る）。フロントは 0 を「0p」とは表示しない
// （`web/src/lib/live.ts` の `liveProfileLabel` は 0 なら名前だけを返す）ので、
// 表示のためではなく**値の意味を保つため**のガードである。
//
// 順序は config の定義順のまま保つ（先頭が `?profile=` 省略時の既定）。
func liveProfileSummaries(profiles []config.LiveProfile) []api.LiveProfileSummary {
	out := make([]api.LiveProfileSummary, 0, len(profiles))
	for _, p := range profiles {
		summary := api.LiveProfileSummary{Name: p.Name}
		if p.Height > 0 {
			height := p.Height
			summary.Height = &height
		}
		out = append(out, summary)
	}
	return out
}

// validateLiveFFmpeg is shared by live streaming and recording HLS startup.
func validateLiveFFmpeg(ctx context.Context, live config.LiveConfig) error {
	if err := live.ValidateTools(); err != nil {
		return err
	}
	return streamer.ValidateFFmpegDecoders(ctx, live.FFmpeg, live.Captions)
}

// buildHTTPServer は HTTP ルーターとサーバーを構築する。
//
// HTTP リスナーはロールに関わらず 1 本立てる。ヘルスチェックと /metrics は
// どのロールでも必要で、SPA・SSE・バイト配信・キュー件数は担当ロールに登録する。
//
// **この関数は eg に goroutine を登録するので、登録より後で error を
// 返してはならない。** `runServer` はこの関数がエラーを返すと `eg.Wait()` を
// 呼ばずに return する。登録済みの goroutine は誰にも回収されないまま、
// `defer pool.Close()` が閉じた pool を使い続けることになる。現在の実装は
// error return がすべて `eg.Go` より前にあるのでこの形にはならない。
func buildHTTPServer(egCtx context.Context, cfg *config.Config, storagePolicy store.StoragePolicy, roles []string, bound []config.MirakcSite, roots map[string]string, pool *dbHandle, eg *errgroup.Group, noRecordingHLS bool, enqueuer jobq.Enqueuer, counter jobq.DeliverableCounter) (*http.Server, error) {
	// api と streamer は置き場に束ねない。置き場は URL（原本）か DB の行（派生物）が決める。
	mediaStore := pool.MediaUnbound()
	metricCollectors := newBoundBacklogCollectors(pool, bound)
	metricCollectors = append(metricCollectors, newConfiguredPresyncCollectors(pool, cfg.Registry())...)
	metricCollectors = append(metricCollectors, newConfiguredLoopPassCollectors(pool, cfg.Registry())...)
	metricCollectors = append(metricCollectors, newTransferBacklogCollector(pool, cfg.Storage))
	metricCollectors = append(metricCollectors, newReconcileMarkerCollector(pool, cfg.Storage))
	metricCollectors = append(metricCollectors, newSyncMarkerCollector(pool, cfg.Registry()))
	tunerStore := pool.Tuners()
	analysisStore := pool.CMStations("")
	recordingStore := pool.RecordingWrites()
	// API は storage の配置先を知らない。active なコピーがある全置き場を検索する。
	recordingQuery := pool.RecordingQueries("")
	storageStoreNames := slices.Collect(maps.Keys(cfg.Storage.Stores))
	routerCfg := api.RouterConfig{
		AllowedHosts:       cfg.Server.AllowedHosts,
		TrustForwardedHost: cfg.Server.TrustForwardedHost,
		// pgxpool.Pool.Ping はプールからコネクションを 1 本取るため、プールが飽和している
		// （全コネクションが長いクエリで埋まっている）間は /readyz の期限（api.readyzTimeout）
		// まで待って 503 になりうる（未測定。Acquire が待つことからの帰結）。DB 断と輻輳を
		// この応答で区別することはできない。
		Ready:               pool.Ping,
		ChapterStore:        pool.ChapterEdits(),
		PlaybackStateStore:  pool.Playback(),
		RecordingTrashStore: recordingStore,
		RecordingQuery:      recordingQuery,
		TunerReader:         tunerStore,
		CapacityStore:       tunerStore,
		ReservationStore:    pool.Reservations(),
		RuleStore:           pool.Rules(registryNames(cfg.Registry())),
		CMStationStore:      analysisStore,
		CMDetectionStore:    analysisStore,
		LabelRules:          pool.LabelRules(),
		BreakerAdmin:        pool.Breakers(),
		EPGReader:           pool.EPG(),
		ProgramSearch:       pool.EPG(),
		EncodePolicyStore:   mediaStore,
		Dedupe:              pool.Reservations(),
		MediaReader:         mediaStore,
		StorageObservation:  mediaStore,
		// api は不変条件 1（mirakc にもファイルシステムにも依存しない）により
		// site に束縛されない。bound ではなくレジストリ全体を渡すことで、
		// 1 プロセスがレジストリの全 site を処理できる。
		Sites:           registryNames(cfg.Registry()),
		MetricsRegistry: metrics.NewRegistry(metricCollectors...),
		// GET /api/capabilities に出すオプション機能。フロントはこれを見て
		// ライブへの導線を出すかどうかを決める。
		//
		// **ロールで囲わない。** OpenAPI 生成ルート（HandlerWithOptions）は
		// ロールに関わらず全プロセスに生えるため、api ロールの中だけで
		// 代入すると、同じ config の別プロセス（notifier 単独など）に
		// 聞いたときだけ live:false になる --- config → 公開面の値なのに
		// 答えがプロセスの役割で変わる。Sites / MetricsRegistry を無条件に
		// 渡しているのと同じ理由でここに置く。
		LiveEnabled: cfg.Live.Enabled,
		// CM 検出の有効/無効も config の値をそのまま出す（LiveEnabled と同じ理由でロールで囲わない）。
		CMDetectEnabled: cfg.CMDetect.Enabled,
		// GET /api/live-profiles に出す一覧（issue #869）。順序が既定の根拠に
		// なるので、config の定義順をそのまま保つ。ffmpeg のパス・extra_args・
		// 品質指定は載せない（name と表示用の height だけ）。
		//
		// **ロールで囲わない。** 理由は上の LiveEnabled と同じ ---
		// config → 公開面の値なのに、答えがプロセスの役割で変わってはならない
		// （`TestServerLiveProfiles_RoleIndependent` が api 以外のロールでも回す）。
		//
		// **`live.enabled` で絞らない。** 返すのは定義の写しそのもので、
		// 無効でも profiles が書かれていれば返る（有効かどうかは capabilities）。
		LiveProfiles: liveProfileSummaries(cfg.Live.Profiles),

		// EncodeProfileNames と CutProfileNames もロールで囲わない。LiveProfiles と同じく、
		// config 由来の値と入力検証が応答したプロセスのロールで変わってはならないため
		// （`TestServerEncodeProfiles_RoleIndependent`）。
		EncodeProfileNames:  cfg.Encode.ProfileNames(),
		CutProfileNames:     cfg.Encode.CutProfileNames(),
		RecordingHLSEnabled: cfg.RecordingHLS.Enabled,
		OriginalLocator:     mediaStore,
		StorageStoreNames:   storageStoreNames,
	}

	if slices.Contains(roles, "api") {
		distFS, err := fs.Sub(web.DistFS, "dist")
		if err != nil {
			return nil, fmt.Errorf("embedded dist/ not found: %w", err)
		}
		routerCfg.DistFS = distFS
	}
	// 生成された書き込みルートは全プロセスに登録されるため、commit 後のヒントも全ロールで積めるようにする。
	// config 由来の LiveEnabled と同じく、ロール分岐の中には置かない。
	routerCfg.Enqueuer = enqueuer

	var mounters api.Mounters
	var liveStreamers liveSites
	var recordingHLS *streamer.RecordingHLS
	if slices.Contains(roles, "streamer") {
		objectStores, err := newStreamerObjectStores(egCtx, cfg.Storage, roots)
		if err != nil {
			return nil, err
		}
		readableStores := make([]string, 0, len(objectStores))
		for name := range objectStores {
			readableStores = append(readableStores, name)
		}
		slices.Sort(readableStores)
		streamerMedia := pool.MediaForStreamer(storagePolicy, readableStores)
		mounters = append(mounters, streamer.New(streamerMedia, streamer.Config{
			MediaRoots:    roots,
			AccelLocation: cfg.Storage.AccelLocation,
			ObjectStores:  objectStores,
			// コマの切り出し（/frame）は encode と同じ ffmpeg を使う。ライブを
			// 切った構成でも要るので、live.ffmpeg ではなくここから渡す。
			FFmpeg:  cfg.Encode.FFmpeg,
			FFprobe: cfg.Encode.FFprobe,
		}))
		if cfg.Live.Enabled {
			// live.enabled が true のときだけ ffmpeg の検査（LookPath と、MPEG-2 /
			// 字幕のデコーダ検査）を行う --- 公式イメージ（ffmpeg 無し）で streamer を
			// 起動する構成（録画配信 / サムネイルのみ）を壊さない（不変条件 4）。
			if err := validateLiveFFmpeg(egCtx, cfg.Live); err != nil {
				return nil, err
			}
			liveConfig := convertLiveConfig(cfg.Live)
			liveStreamers = newLiveStreamersBySite(bound, liveConfig)
			mounters = append(mounters, liveStreamers)
		}
		if cfg.RecordingHLS.Enabled && !noRecordingHLS && len(roots) > 1 {
			// 録画 HLS は 1 つのプロセスで 1 つの置き場の入力だけを読む（置き場ごとの Pod の組）。
			return nil, fmt.Errorf("recording HLS serves one store per process but %d stores are mounted (%s); "+
				"mount a single store with --%s or pass --no-recording-hls", len(roots), strings.Join(sortedKeys(roots), ", "), storeFlagName)
		}
		if cfg.RecordingHLS.Enabled && !noRecordingHLS && len(roots) == 1 {
			// 世代付き録画 HLS は streamer ロールの中で独立した manager を持つ。
			hlsStore := sortedKeys(roots)[0]
			// live.enabled=false でも live.profiles を利用するため、ffmpeg の存在確認と
			// MPEG-2 decoder 検査をこの経路でも行う。
			if err := validateLiveFFmpeg(egCtx, cfg.Live); err != nil {
				return nil, err
			}
			recordingHLS, err = streamer.NewRecordingHLS(pool.MediaInStoreWithoutPolicy(hlsStore), streamer.RecordingHLSConfig{
				StoreName:       hlsStore,
				MediaDir:        roots[hlsStore],
				SegmentDir:      cfg.RecordingHLS.SegmentDir,
				FFmpeg:          cfg.Live.FFmpeg,
				FFprobe:         cfg.Live.FFprobe,
				Profiles:        convertLiveConfig(cfg.Live).Profiles,
				HWAccel:         cfg.Live.HWAccel,
				InputExtraArgs:  cfg.Live.InputExtraArgs,
				Captions:        cfg.Live.Captions,
				CacheBytes:      cfg.RecordingHLS.CacheBytes,
				MaxSegmentBytes: config.RecordingHLSMaxSegmentBytes,
				MaxConcurrent:   cfg.RecordingHLS.MaxConcurrent,
				WaitTimeout:     cfg.RecordingHLS.WaitTimeout,
			})
			if err != nil {
				return nil, err
			}
			mounters = append(mounters, recordingHLS)
		}
		// 原本の放送 TS は置き場ごとに変換せず Range で返す。録画 HLS の設定と独立して、
		// streamer がマウントした置き場すべてにルートを載せる。
		tsMounts := make(map[string]streamer.RecordingTSMount, len(roots))
		for name, root := range roots {
			tsMounts[name] = streamer.RecordingTSMount{Media: pool.MediaInStoreWithoutPolicy(name), Root: root}
		}
		mounters = append(mounters, streamer.NewRecordingTS(tsMounts))
	}
	if liveStreamers != nil {
		// idle GC ループ。egCtx が終わったら全セッションを止めて mirakc の
		// 接続を閉じる（チューナー解放。crash-only の唯一の例外の後始末）。
		eg.Go(func() error { return liveStreamers.Run(egCtx) })
	}
	if recordingHLS != nil {
		eg.Go(func() error { return recordingHLS.Run(egCtx) })
	}
	if slices.Contains(roles, "notifier") {
		hub := notifier.NewEventHub()
		source := pool.NotificationSource()
		mounters = append(mounters, hub)
		eg.Go(func() error {
			if err := hub.Run(egCtx, source); err != nil && !errors.Is(err, context.Canceled) {
				return fmt.Errorf("notifier: %w", err)
			}
			return nil
		})
	}
	if len(mounters) > 0 {
		routerCfg.Mounter = mounters
	}
	handler := api.NewRouter(routerCfg)
	if slices.Contains(roles, "notifier") && counter != nil {
		mux := chi.NewRouter()
		mux.Get("/internal/queues/{queue}/deliverable-count", queuecounthttp.NewHandler(counter).ServeHTTP)
		// 件数パスの他メソッドも含め、残りは API ルーターで Host を検証する。
		mux.NotFound(handler.ServeHTTP)
		mux.MethodNotAllowed(handler.ServeHTTP)
		handler = mux
	}
	return newProductionHTTPServer(cfg.Server.Listen, handler), nil
}

// newWorkerDeps は worker ロール用の worker.RegistrationConfig と、adapter を後から差し込む Enqueuer を組み立てる。
// サイトごとの mirakc クライアントをここで作る。
func newWorkerDeps(ctx context.Context, cfg *config.Config, storagePolicy store.StoragePolicy, bound []config.MirakcSite, mounts storemarker.MountSet, queues []string, pool *dbHandle, webhookClient *webhook.Client, ingestStorageProbed bool) (*worker.RegistrationConfig, *jobq.Deferred, error) {
	// until_encoded の原本の削除判定は storage.derived を使う。
	mediaStore := pool.MediaUnboundWithPolicy(storagePolicy)
	storageObjects := make(map[string]objstore.Store)
	for _, mounted := range mounts.Stores() {
		objects, err := newObjectStore(ctx, mounted.Name, cfg.Storage.Stores[mounted.Name], mounted.Root, false)
		if err != nil {
			return nil, nil, err
		}
		if objects != nil {
			storageObjects[mounted.Name] = objects
		}
	}
	derivedObjects, err := newDerivedObjects(ctx, cfg.Storage, storageObjects)
	if err != nil {
		return nil, nil, err
	}
	if derivedObjects != nil {
		storageObjects[cfg.Storage.Derived] = derivedObjects
	}
	reservationStore := pool.Reservations()
	breakersStore := pool.Breakers()
	neverScheduledStore := pool.NeverScheduled()
	scheduleSyncStore := pool.ScheduleSync()
	if jobs.RequiresEncodeTools(queues) {
		if err := cfg.Encode.ValidateTools(); err != nil {
			return nil, nil, err
		}
		if err := encode.ValidateDecoders(ctx, cfg.Encode); err != nil {
			return nil, nil, err
		}
	}
	if cfg.CMDetect.Enabled && jobs.RequiresCMDetectTools(queues) {
		if err := cfg.CMDetect.ValidateTools(cfg.Encode.FFprobe); err != nil {
			return nil, nil, err
		}
	}

	mirakcClients := make(map[string]*mirakc.Client, len(bound))
	for _, site := range bound {
		mirakcClients[site.Site] = mirakc.NewClient(site.URL, nil)
	}
	// cfg.Ruler.RetractGrace は internal/config.Load が「未設定なら既定 1h」を
	// 埋めた後の値なので、ここでは常に非 nil のはず。nil のまま来た場合
	// （config.Load を経由しない構築）は「未設定」ではなく「無効」に倒す ---
	// ゼロ値の time.Duration がそのまま「猶予なし」になり、
	// ruler.Config.RetractGrace のフィールドコメントが定める後方互換の既定と
	// 一致する。
	var rulerRetractGrace time.Duration
	if cfg.Ruler.RetractGrace != nil {
		rulerRetractGrace = *cfg.Ruler.RetractGrace
	}
	deferred := &jobq.Deferred{}
	tunerStore := pool.Tuners()
	analysisStore := pool.CMStations("")
	recordingStore := pool.RecordingWrites()
	base := &worker.RegistrationConfig{
		Enqueuer:                 deferred,
		EPGSync:                  pool.EPG(),
		RulerInputBumper:         pool.Reservations(),
		MirakcClients:            mirakcClients,
		LoopMarkers:              pool.LoopMarkers(),
		Breakers:                 breakersStore,
		NeverScheduled:           neverScheduledStore,
		ScheduleSync:             scheduleSyncStore,
		RecordObservations:       recordingStore,
		UnscopedCMDetectionStore: analysisStore,
		TunerStore:               tunerStore,
		CapacityStore:            tunerStore,
		LabelRuleReevaluation:    pool.LabelRules(),
		NotificationPruner:       pool.NotificationPruner(),
		UnscopedMediaReconcile:   mediaStore,
		DerivedObjectStoreName:   cfg.Storage.Derived,
		StorageObjects:           storageObjects,
		UnscopedStorageTransfer:  mediaStore,
		StorageTransferPolicy:    cfg.Storage,
		UnscopedTSScan:           tsscan.ReconcileStores{Media: mediaStore},
		OriginalLocator:          mediaStore,
		IngestStores:             mediaStore,
		TransferOverlap:          cfg.Storage.Transfer.Overlap,
		IngestStorageProbed:      ingestStorageProbed,
		ScratchDir:               cfg.Storage.ScratchDir,
		Encode:                   cfg.Encode,
		CMDetect:                 cfg.CMDetect,
		Ingest: ingest.Config{
			RecordingHLSEnabled: cfg.RecordingHLS.Enabled,
			StallTimeout:        cfg.Ingest.StallTimeout,
		},
		EpgRetentionGrace: cfg.Epg.RetentionGrace,
		Ruler: ruler.Config{
			RetentionGrace:    cfg.Epg.RetentionGrace,
			MaxDeletesPerPass: cfg.Ruler.MaxDeletesPerPass,
			RetractGrace:      rulerRetractGrace,
		},
		RulerStores: ruler.Stores{
			RulerPass:     reservationStore,
			ProgramSearch: pool.EPG(),
		},
		ReconcileStartDelayGrace: cfg.Reconciler.StartDelayGrace,
		Webhook:                  webhookClient,
		Cleanup:                  cfg.Cleanup,
	}
	base.StoreWorkers, err = newPerStoreWorkerDeps(pool, cfg, storagePolicy, mounts, storageObjects)
	if err != nil {
		return nil, nil, err
	}
	return base, deferred, nil
}

// newPerStoreWorkerDeps は、サーバーがマウントした FS 置き場ごとに worker.StoreWorkerConfig を作る。
// 返す順は mounts.Stores() の順（`--stores` の順）である。
func newPerStoreWorkerDeps(pool *dbHandle, cfg *config.Config, storagePolicy store.StoragePolicy, mounts storemarker.MountSet, storageObjects map[string]objstore.Store) ([]*worker.StoreWorkerConfig, error) {
	perStore := make([]*worker.StoreWorkerConfig, 0, len(mounts.Stores()))
	for _, mounted := range mounts.Stores() {
		deps, err := newStoreScopedDeps(pool, cfg, storagePolicy, mounted, storageObjects)
		if err != nil {
			return nil, err
		}
		perStore = append(perStore, deps)
	}
	return perStore, nil
}

// newDerivedObjects は storage.derived の置き場の objstore を作る。
// FS は mounted から引き、遠隔は newObjectStore で作る。派生物の置き場が FS のときは、このプロセスがマウントしている場合（mounted にある場合）だけ返し、していなければ nil を返す。
// FS をマウントしていなければ、その FS に公開する仕事には objstore が渡らない。
// 遠隔の置き場は転送・読み取り・削除に使い、生成物の公開先は置き場ごとに決める。
func newDerivedObjects(ctx context.Context, storage config.StorageConfig, mounted map[string]objstore.Store) (objstore.Store, error) {
	derived, ok := storage.Stores[storage.Derived]
	if !ok {
		return nil, nil
	}
	if derived.Kind == "fs" {
		return mounted[storage.Derived], nil
	}
	return newObjectStore(ctx, storage.Derived, derived, "", false)
}

// newStoreScopedDeps は、置き場 name に束ねた worker.StoreWorkerConfig を新しく組み立てる。
// 置き場で修飾するキューのワーカーと ingest がこの値を使う。
func newStoreScopedDeps(pool *dbHandle, cfg *config.Config, storagePolicy store.StoragePolicy, mounted storemarker.MountedStore, storageObjects map[string]objstore.Store) (*worker.StoreWorkerConfig, error) {
	name := mounted.Name
	mediaStore := pool.MediaInStore(name, storagePolicy)
	analysisStore := pool.CMStations(name)
	recordingStore := pool.RecordingWrites()
	scoped := &worker.StoreWorkerConfig{
		Mount:          mounted,
		MediaReconcile: mediaStore,
		MediaPublish:   mediaStore,
		Encode: encode.Stores{
			Attempts: mediaStore,
			Progress: mediaStore,
		},
		DeleteReconcile: store.DeleteReconcileStores{
			MediaDelete:         mediaStore,
			MediaPendingReclaim: mediaStore,
			StorageTransfer:     mediaStore,
			RecordingPurge:      recordingStore,
		},
		TSScan:             tsscan.ScanStores{Media: mediaStore},
		StorageObservation: mediaStore,
		CMStationStore:     analysisStore,
		CMDetectionStore:   analysisStore,
		Ingest: ingest.Stores{
			Precheck:     mediaStore,
			RecordTarget: recordingStore,
		},
		Catalog: pool.Catalog(registryNames(cfg.Registry()), name),
	}
	derivedName := cfg.Storage.Derived
	derived, configured := cfg.Storage.Stores[derivedName]
	if configured {
		publishName := derivedName
		if !derived.IsFilesystem() {
			publishName = name
		}
		if objects := storageObjects[publishName]; objects != nil {
			target, err := mediapublish.NewDerivedPublishTarget(publishName, objects, pool.MediaForDerivedStore(publishName, name, storagePolicy))
			if err != nil {
				return nil, fmt.Errorf("configuring derived media publish target for input store %q and output store %q: %w", name, publishName, err)
			}
			scoped.DerivedPublish = target
		}
	}

	// この置き場が派生物の置き場と同じ FS なら、既存の削除・監査の経路を共有する。
	// 遠隔の独立パスは名前順で最初の FS 置き場だけに載せ、複数の original キューから同じ置き場を
	// 繰り返し走査・削除しない。FS の派生物の置き場を別の置き場の worker が mount している
	// ときは、その FS 全体を objstore のパスで掃かないよう、このパスを作らない。
	fsNames := cfg.Storage.FSStoreNames()
	if storageObjects[derivedName] != nil && derivedName != name &&
		!derived.IsFilesystem() && len(fsNames) > 0 && name == fsNames[0] {
		derivedMedia := pool.MediaForDerivedStore(derivedName, name, storagePolicy)
		derivedDeleteStores, err := store.NewDerivedObjectDeleteStores(derivedMedia, derivedMedia, derivedMedia)
		if err != nil {
			return nil, fmt.Errorf("configuring derived object delete stores for %q: %w", name, err)
		}
		scoped.DeleteReconcile.DerivedObjectDeleteStores = derivedDeleteStores
	}
	return scoped, nil
}

// superviseSingletons はシングルトンロールをサイトごとの監督 goroutine に登録する。
// 各サイトに独立した mirakc クライアントと advisory lock を割り当てる。
func superviseSingletons(egCtx context.Context, roles []string, bound []config.MirakcSite, eg *errgroup.Group, pool *dbHandle, enqueuer jobq.Enqueuer, webhookClient *webhook.Client) {
	for _, roleName := range roles {
		if !slices.Contains(singletonRoles, roleName) {
			continue
		}
		for _, site := range bound {
			site := site
			eg.Go(func() error {
				mc := mirakc.NewClient(site.URL, nil)
				w := watcher.New(site.Site, mc, pool.RecordingWrites(), pool.LoopMarkers(), enqueuer, webhookClient)
				return role.RunSingletonWith(egCtx, pool.Locker(), watcherLockName(site.Site), w.Run, nil)
			})
		}
	}
}

func resolveRoles(cmd *cobra.Command) ([]string, error) {
	all, err := cmd.Flags().GetBool("all")
	if err != nil {
		return nil, err
	}
	var resolved []string
	if all {
		resolved = allRoles
	} else {
		roles, err := cmd.Flags().GetStringSlice("roles")
		if err != nil {
			return nil, err
		}
		// 同じ名前の重複は 1 つに畳む（`--sites tokyo,tokyo` /
		// `--queues ingest,ingest` と揃える）。畳まないと
		// `--roles worker,worker --once` が「ちょうど worker 1 つ」の検査に
		// 引っかかり、「requires exactly the worker role, got [worker, worker]」
		// という紛らわしいエラーになる。
		//
		// プール上限（db.maxConnsForRoles）は元から uniqueRoles で畳んでいるので、
		// そちらは以前も二重計上していない。
		deduped := make([]string, 0, len(roles))
		seen := make(map[string]bool, len(roles))
		for _, r := range roles {
			if !slices.Contains(allRoles, r) {
				return nil, fmt.Errorf("unknown role: %q (valid: %s)", r, strings.Join(allRoles, ", "))
			}
			if seen[r] {
				continue
			}
			seen[r] = true
			deduped = append(deduped, r)
		}
		resolved = deduped
	}
	if cmd.Flags().Lookup("no-recording-hls") != nil {
		noRecordingHLS, err := cmd.Flags().GetBool("no-recording-hls")
		if err != nil {
			return nil, fmt.Errorf("reading --no-recording-hls: %w", err)
		}
		if noRecordingHLS && !slices.Contains(resolved, "streamer") {
			return nil, fmt.Errorf("--no-recording-hls requires the streamer role")
		}
	}
	return resolved, nil
}

// watcherLockName は watcher ロールのリーダー選出のロック名（role.RunSingletonWith
// の第 3 引数）を site で修飾した名前を返す（issue #185 M4-13「含むもの」8）。
//
// site を含めないと、多サイト構成で 2 つの watcher プロセスが同じロックを
// 取り合い、負けた側の mirakc の SSE を誰も購読しなくなる（issue #183 本文）。
// validateSiteBinding が watcher ロールを常にちょうど 1 サイト束縛に限定して
// いるので、呼び出し側で site が空文字列になることはない。
func watcherLockName(site string) string {
	return "watcher:" + site
}
