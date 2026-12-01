package api

import (
	"context"
	"io/fs"
	"net/http"

	"github.com/go-chi/chi/v5"
	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/promhttp"

	"github.com/fetburner/rokuban/internal/jobq"
	"github.com/fetburner/rokuban/internal/store"
)

// RouterConfig は NewRouter の設定。
// nil / ゼロ値のフィールドはそのロールを無効にする（テストで部分構成を作れる）。
type RouterConfig struct {
	// AllowedHosts は Host ヘッダーの allowlist。空なら検査しない。
	AllowedHosts []string

	// TrustForwardedHost が true のときだけ `X-Forwarded-Host` を
	// AllowedHosts の検証対象にする（既定 false = 常に `r.Host` を使う）。
	// 信頼できるリバースプロキシが必ず前段に居る構成でのみ true にする
	// （`server.trust_forwarded_host`。docs/configuration.md §server.allowed_hosts、
	// issue #216）。
	TrustForwardedHost bool

	// Ready は DB の応答を確認する関数。nil なら /readyz は 503 を返す。
	// ctx の期限で返る関数を渡すこと。ハンドラは同期で呼ぶので、期限を守らない
	// 関数ではハンドラも返らない。
	Ready func(context.Context) error

	// ChapterStore はチャプター編集の永続化契約。
	ChapterStore store.ChapterEdits
	// TunerReader は tuner_sync の一覧を読む契約。
	TunerReader store.TunerReader
	// CapacityStore は容量判定用の読み取り契約。
	CapacityStore store.Capacity

	// PlaybackStateStore は再生位置と視聴済み印の永続化契約。
	PlaybackStateStore store.PlaybackState

	// RecordingTrashStore は論理削除、復元、即時削除要求の永続化契約。
	RecordingTrashStore store.RecordingTrash
	// RecordingQuery は録画一覧・単体取得・棚の読み取り契約。
	RecordingQuery store.RecordingQuery

	// ReservationStore はユーザー予約入力と予約読み取りの永続化契約。
	ReservationStore store.Reservations

	// RuleStore は録画ルールの読み書き契約。
	RuleStore store.Rules

	// CMStationStore は局単位の CM ロゴ状態と候補解析の永続化契約。
	CMStationStore store.CMStation
	// CMDetectionStore は CM 検出の再試行永続化契約。
	CMDetectionStore store.CMDetection

	// LabelRules は分類ルール管理の永続化契約。
	LabelRules store.LabelRules

	// BreakerAdmin はサーキットブレーカー一覧と手動再開の永続化契約。
	BreakerAdmin store.BreakerAdmin

	// EPGReader は番組表 API とシリーズ照会が読む永続化契約。
	EPGReader store.EPGReader

	// ProgramSearch は番組検索 API が使う永続化契約。
	ProgramSearch store.ProgramSearch
	// Dedupe は容量プレビューが録画重複を評価する永続化契約。
	Dedupe store.RulerDedupe

	// MediaReader はメディア関連 API の読み取り契約。
	MediaReader store.MediaReader
	// EncodePolicyStore は録画のエンコード方針と作り直し要求の契約。
	EncodePolicyStore store.EncodePolicy

	// StorageObservation はストレージ観測 API の読み取り契約。
	StorageObservation store.StorageObservation

	// Sites はこのプロセスが応答してよい mirakc サイト名の一覧
	// （config.mirakcs レジストリが権威）。空なら store.DefaultSite の
	// 1 要素とみなす（テストの部分構成を許す）。api は不変条件 1 によりどの
	// site にも束縛されないため、1 プロセスがレジストリの全 site を処理できる
	// （issue #184 M4-12）。
	Sites []string

	// Enqueuer が非 nil なら、ルール作成/更新/削除のヒント投入に使う。api は
	// jobq の投入契約だけを持ち、ジョブ実行エンジンに依存しない。待機列の要約と
	// 録画一覧の encodeState 絞り込みはドメイン表から導出する
	// （TestGetEncodeQueueSummaryFromDomainState）
	// （不変条件: api は mirakc に問い合わせず ffmpeg も実行しない）。
	// nil はジョブ投入を使わない API テストの部分構成だけで許容する。
	Enqueuer jobq.Enqueuer

	// DistFS が非 nil なら SPA を配信する。
	DistFS fs.FS

	// Mounter が非 nil なら追加のルートを登録する。
	// バイト配信（streamer）・SSE 配信（notifier）を api の外に置いたまま同一
	// プロセスで相乗りさせるための口（不変条件 1）。api ロール単独では常に nil
	// なので、/api/events は生えない（404 になる。M2-19。SPA を配る構成でも
	// HTML 200 に落とさないのは spa.go の spaOrAPINotFound。issue #209）。
	//
	// 複数のロールを同居させたい場合（monolith / --all）は Mounters で束ねる。
	Mounter Mounter

	// MetricsRegistry が非 nil なら /metrics で Prometheus メトリクスを公開する。
	MetricsRegistry *prometheus.Registry

	// EncodeProfileNames は config.encode.profiles の名前一覧。
	// ルール create/update と予約 overrides で encodeProfiles に未知名があれば 400 にする
	// （issue #64）。nil なら名前検証をスキップする（テストの部分構成を許す）。
	// non-nil の空一覧では、渡された名前はすべて未知として扱う。
	EncodeProfileNames []string

	// CutProfileNames は config.encode.profiles のうち `cut: true` の名前一覧。
	// recording_hls.enabled=false での cut だけの選択を 400 で拒否し（cutselect.ValidateCutSelection）、
	// `EncodeJobStatus.state = awaiting_review` の導出にも使う。
	// nil なら cut 選択の検証を省略する（テストの部分構成を許す）。空一覧は cut プロファイル無しを表す。
	CutProfileNames []string

	// LiveProfiles は config.live.profiles の表示用一覧。GET /api/live-profiles に出す
	// （issue #869）。順序は設定順で、ffmpeg のパス・extra_args・品質指定は含めない。
	LiveProfiles []LiveProfileSummary

	// LiveEnabled は config.live.enabled。GET /api/capabilities の live に使う。
	// フロントはライブへの導線（主ナビ・番組行のリンク）を出すかどうかをこの値で決める。
	// cut だけのプロファイル選択を許すかは RecordingHLSEnabled で決める。
	//
	// **この値は「streamer がライブのルートを登録したか」ではなく config の状態**。
	// api は不変条件 1 により streamer にも mirakc にも問い合わせないので、
	// 同じ config ファイルを共有する（docs/configuration.md §スキーマ構造）ことを
	// 根拠に config の値をそのまま公開面に出す。
	//
	// **ロールに関係なく常に渡す。** 生成ルートはロールで絞られない（api ロールを
	// 持たないプロセスでも /api/capabilities は生える）ので、api ロールのときだけ
	// 代入すると同じ config の別プロセスが違う答えを返す（cmd/rokuban/server.go）。
	LiveEnabled bool

	// RecordingHLSEnabled は世代付き録画 HLS URL の公開を有効にする。cut だけの
	// プロファイル選択を許すかにも使う（チャプターの確認は録画 HLS の再生でする）。
	RecordingHLSEnabled bool
	// OriginalLocator は録画の原本のコピーがある置き場を引く契約。nil なら置き場ごとの URL を省略し、
	// CM 検出のヒントを積まない。
	OriginalLocator store.OriginalLocator
	// StorageStoreNames は config.storage.stores に定義された置き場名。
	// 置き場の範囲のブレーカーの再開先を検証する。種類は問わない。
	StorageStoreNames []string

	// CMDetectEnabled は config.cm_detect.enabled。GET /api/capabilities の cmDetect に出し、
	// false のとき encode-policy の cmDetect=true と検出の再試行を 409 にする。
	// LiveEnabled と同じくロールに関係なく config の値を渡す。
	CMDetectEnabled bool
}

// Mounter はルーターへ追加のルートを登録する。
// バイト配信（streamer）・SSE 配信（notifier）のように、OpenAPI 生成ルートの
// 外側にエンドポイントを持つロールを api と同一プロセスに同居させるための
// 口（不変条件 1）。api 自身はこのインタフェースの実装を持たない —
// mirakc にもファイルシステムにも依存しない純粋なリクエスト/レスポンス層に
// 留めるため（M2-19）。
type Mounter interface {
	Mount(chi.Router)
}

// Mounters は複数の Mounter を 1 つの Mounter にまとめる。
//
// RouterConfig.Mounter は 1 つしか受け取れないが、monolith（--all）では
// streamer と notifier の両方を同一プロセス・同一リスナーに同居させたい。
// スライスにして Mount で順に呼ぶだけの薄いアダプタにすることで、
// RouterConfig の型もフィールド数も増やさずに済む —
// 単一の Mounter しか要らない既存の呼び出し（テスト・単一ロール構成）は
// 一切変更が要らない。複数を束ねたいときだけ Mounters{a, b} を渡す。
type Mounters []Mounter

// Mount は束ねたすべての Mounter を登録順に呼ぶ。
func (ms Mounters) Mount(r chi.Router) {
	for _, m := range ms {
		m.Mount(r)
	}
}

// NewRouter は API エンドポイントと SPA 配信を統合した http.Handler を返す。
func NewRouter(cfg RouterConfig) http.Handler {
	r := chi.NewRouter()

	r.Use(recoverPanic)
	r.Use(AllowedHosts(cfg.AllowedHosts, cfg.TrustForwardedHost))

	// SSE (/api/events) やバイト配信は OpenAPI に載せない（生成クライアントは
	// JSON を前提にする）ため、生成ハンドラを通さず Mounter 経由で直接登録する。
	// 仕様は docs/api.md 側に置く。
	if cfg.Mounter != nil {
		cfg.Mounter.Mount(r)
	}

	// /metrics は Prometheus の text exposition format で、OpenAPI の対象外。
	// /api/ の下に置かないのは慣習（scrape 設定やリバースプロキシの除外を書きやすい）。
	if cfg.MetricsRegistry != nil {
		r.Handle("/metrics", promhttp.HandlerFor(cfg.MetricsRegistry, promhttp.HandlerOpts{
			// scrape 中のコレクタのエラーはログに出し、500 にはしない。
			// 一部のメトリクスが取れなくても残りは配る。
			ErrorHandling: promhttp.ContinueOnError,
		}))
	}

	handler := NewServer(cfg.Ready, cfg.ChapterStore, cfg.CMStationStore, cfg.CMDetectionStore, cfg.PlaybackStateStore, cfg.RecordingTrashStore, cfg.RecordingQuery,
		cfg.TunerReader, cfg.CapacityStore, cfg.ReservationStore, cfg.RuleStore, cfg.LabelRules, cfg.BreakerAdmin, cfg.EPGReader, cfg.ProgramSearch,
		cfg.EncodePolicyStore, cfg.Dedupe, cfg.MediaReader, cfg.StorageObservation, cfg.Enqueuer, ServerSettings{
			Sites:              cfg.Sites,
			EncodeProfileNames: cfg.EncodeProfileNames,
			CutProfileNames:    cfg.CutProfileNames,
			LiveProfiles:       cfg.LiveProfiles,
			Capabilities:       Capabilities{Live: cfg.LiveEnabled, CmDetect: cfg.CMDetectEnabled},
		})
	handler.originalLocator = cfg.OriginalLocator
	handler.storageStores = make(map[string]struct{}, len(cfg.StorageStoreNames))
	for _, name := range cfg.StorageStoreNames {
		handler.storageStores[name] = struct{}{}
	}
	handler.recordingPlayback = recordingPlaybackConfig{enabled: cfg.RecordingHLSEnabled, profiles: cfg.LiveProfiles}
	strict := NewStrictHandlerWithOptions(handler, nil, StrictHTTPServerOptions{
		RequestErrorHandlerFunc: writeRequestError,
	})
	r.Group(func(api chi.Router) {
		api.Use(limitJSONBody)
		HandlerWithOptions(strict, ChiServerOptions{
			BaseRouter: api,
			// 生成ハンドラのパラメータ束縛が失敗したとき（`?limit=abc` のように
			// 型が合わない、必須パラメータが無い）の応答。**既定は http.Error
			// なので text/plain になる** --- ハンドラ側の 400 はすべて
			// ErrorResponse（`{"error": ...}`）なのに、束縛失敗だけ形が違うと
			// フロントの apiErrorMessage が本文を読めず「不明なエラー」に落ちる。
			// 400 の本文を捨てない規約（docs/api/rest.md）は束縛層にも及ぶ。
			ErrorHandlerFunc: writeBindError,
		})
	})

	// API の未マッチは SPA の有無に関わらず JSON 404 にする。SPA を配らない
	// ロールでは、API 以外の未マッチだけ chi の既定と同じ通常の 404 に戻す。
	notFoundFallback := http.NotFoundHandler()
	if cfg.DistFS != nil {
		notFoundFallback = NewSPAHandler(cfg.DistFS)
	}
	r.NotFound(spaOrAPINotFound(notFoundFallback))

	return r
}
