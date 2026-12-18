package worker

import (
	"time"

	"github.com/fetburner/rokuban/internal/cmdetect"
	"github.com/fetburner/rokuban/internal/config"
	"github.com/fetburner/rokuban/internal/encode"
	"github.com/fetburner/rokuban/internal/ingest"
	"github.com/fetburner/rokuban/internal/inspection"
	"github.com/fetburner/rokuban/internal/jobq"
	"github.com/fetburner/rokuban/internal/jobs"
	"github.com/fetburner/rokuban/internal/mediapublish"
	"github.com/fetburner/rokuban/internal/mirakc"
	"github.com/fetburner/rokuban/internal/objstore"
	"github.com/fetburner/rokuban/internal/reconciler"
	"github.com/fetburner/rokuban/internal/ruler"
	"github.com/fetburner/rokuban/internal/storagemaint"
	"github.com/fetburner/rokuban/internal/store"
	"github.com/fetburner/rokuban/internal/storemarker"
	"github.com/fetburner/rokuban/internal/thumbnail"
	"github.com/fetburner/rokuban/internal/tsscan"
	"github.com/fetburner/rokuban/internal/watcher"
	"github.com/fetburner/rokuban/internal/webhook"
)

// RegistrationConfig は worker registry 全体の組み立てに必要な依存を持つ。
//
// 方針: 1 つのドメインだけが使う依存を足す・変えるときは、同じ種類（設定値か永続化の契約）が
// 2 つ以上あるなら、そのドメインの型（Config・…Stores）に束ねて 1 フィールドで運ぶ。1 つ以下なら
// 束ねても触る箇所が減らないので、ここに平たく置く。
// worker パッケージ内のワーカー（EpgSync・TunerSync など）は対象外とする。ドメインが worker そのものなので、
// 値を運ぶだけの段が無い。
// 原本の検査は、置き場に束ねない選択と束ねた TS 詳細の契約を tsscan.Stores で運ぶ。
type RegistrationConfig struct {
	// Enqueuer は後続ジョブの投入に使う。worker と queue adapter の構築順の循環は
	// jobq.Deferred を渡して切る。
	Enqueuer jobq.Enqueuer

	// EPGSync は EPG 同期の永続化契約。
	EPGSync store.EPGSync
	// RulerInputBumper は EPG 同期の完了時に ruler 入力の版を進める。
	RulerInputBumper store.RulerInputBumper

	// LoopMarkers はループの成功時刻（ruler / record_sweep / 全件パス / 削除 reconcile / EPG 同期 / チューナー同期 / 物理転送）を記録し、監視が読む契約。
	LoopMarkers store.LoopMarkers
	// Breakers は worker がサーキットブレーカーを発動・観測する契約。
	Breakers store.Breakers
	// NeverScheduled は、番組終了後に schedule が観測されなかった事実を記録・削除する契約。
	NeverScheduled store.NeverScheduledEvents
	// ScheduleSync は reconciler が schedule の観測と予約との差分を記録し、読み取る契約。
	ScheduleSync store.ScheduleSync
	// RecordObservations は mirakc の record 観測を永続化する契約。
	RecordObservations store.RecordObservations

	// MirakcClients は `--sites` で束縛された site 名から mirakc クライアントへの
	// map（issue #532。1 プロセスが N site を束縛できるようになったため、
	// 単一の MirakcClient / Site string の対を置き換えた）。mirakc/FS に触る
	// ワーカー（Ingest / EpgSync / TunerSync / ReconcilePass / RecordSweep）は
	// これと自分が処理するジョブの args.Site を jobs.VerifySite で照合してから
	// 実際に使うクライアントを取り出す（issue #139）。
	//
	// 空 map（0 site 束縛の中央プロセス）でも構築時にはエラーにしない ---
	// site 単位のキューを実際に購読していれば、届いたジョブは jobs.VerifySite が
	// 必ず拒む（起動時には validateSiteBinding が
	// この組み合わせ自体を防ぐ）。
	MirakcClients map[string]*mirakc.Client
	// UnscopedCMDetectionStore は CM 検出 worker・reconcile の永続化契約。置き場ごとの worker は
	// StoreWorkerConfig の値を使い、この値は置き場に束ねない reconcile が使う。StoreWorkerConfig.CMDetectionStore と
	// build 内で取り違えないよう、置き場に束ねないことを名前で示す。
	UnscopedCMDetectionStore store.CMDetection
	// TunerStore はチューナー同期の永続化契約。
	TunerStore store.TunerSync
	// CapacityStore はチューナー worker の容量判定読み取り契約。
	CapacityStore store.Capacity
	// LabelRuleReevaluation は分類ルールの全件再評価を永続化する。
	LabelRuleReevaluation store.LabelRuleReevaluation
	// NotificationPruner は MySQL の通知表の掃除。PostgreSQL 構成では nil で、notify_prune を登録しない。
	NotificationPruner store.NotificationPruner
	// UnscopedMediaReconcile は置き場に束ねない reconcile の永続化契約。
	// thumbnail / encode の周期 reconcile が使う値は意図的に未束縛である。StoreWorkerConfig.MediaReconcile と
	// build 内で取り違えないよう、置き場に束ねないことを名前で示す。
	UnscopedMediaReconcile store.MediaReconcile
	// DerivedObjectStoreName は配置方針の派生物の宛先で、削除 reconcile が使う。
	DerivedObjectStoreName string
	StorageObjects         map[string]objstore.Store
	// UnscopedStorageTransfer は置き場に束ねない transfer reconcile の永続化契約。
	// StoreWorkerConfig.DeleteReconcile.StorageTransfer と build 内で取り違えないよう、置き場に束ねないことを名前で示す。
	UnscopedStorageTransfer store.StorageTransfer
	StorageTransferPolicy   config.StorageConfig
	// UnscopedTSScan は置き場に束ねない原本検査 reconcile の永続化契約。
	// StoreWorkerConfig.TSScan と取り違えないよう、束ねないことを名前で示す。
	// 取り違えを実際に検出するのは TestNewWorkersTSScanUsesStoreScopedMedia である。
	UnscopedTSScan tsscan.Stores
	// StoreWorkers は、このプロセスがマウントした置き場ごとの設定で、--stores の順に並ぶ。
	// 先頭は、ingest が規則で置き場を選べなかったときの書き込み先になる（名前順ではない）。
	// 名前の一意性は構成の根（cmd）で storemarker.NewMountSet が保証する。空なら、置き場で修飾した
	// ワーカーは登録されず、その kind のジョブは置き場の不一致で失敗する。
	StoreWorkers []*StoreWorkerConfig
	// OriginalLocator は reconcile が読み取りジョブを積む置き場の選択に使う。置き場に束ねない。
	OriginalLocator store.OriginalLocator
	// IngestStores は ingest が書き込む置き場を規則から選ぶ契約。
	IngestStores    store.IngestStoreChooser
	TransferOverlap time.Duration
	// IngestStorageProbed は起動時に ingest.ProbeIngestStorage が成功したかを示す。
	// false なら IngestWorker が最初の ingest で、目印を照合した後に probe する。
	IngestStorageProbed bool
	ScratchDir          string

	// Encode は構造化エンコードプロファイルと ffmpeg パス（issue #64 / #65）。
	// worker ロール起動時に ValidateTools と encode.ValidateDecoders 済み（不変条件 4）。
	Encode   config.EncodeConfig
	CMDetect config.CMDetectConfig

	// Ingest は ingest の設定値（ingest.stall_timeout）。
	// 既定値の解釈は ingest.Config のコメント参照。
	Ingest ingest.Config

	// EpgRetentionGrace は放送済み番組を刈り取るまでの猶予
	// （config.epg.retention_grace。config.defaults() が既定値 24 時間を埋める）。
	EpgRetentionGrace time.Duration

	// Ruler は ruler の設定値（epg.retention_grace・ruler.max_deletes_per_pass・ruler.retract_grace）。
	// 0 の意味は ruler.PassWorker.Config を参照。
	Ruler ruler.Config
	// RulerStores は ruler の永続化契約（予約の導出・適用と番組検索）。
	RulerStores ruler.Stores

	// ReconcileStartDelayGrace は開始遅延検出器の猶予
	// （reconciler.start_delay_grace）。0 なら reconciler 側の既定値を使う
	// （docs/recording.md §3.3「開始遅延検出器」）。
	ReconcileStartDelayGrace time.Duration

	// RecoveryGrace はジョブエンジン adapter が申告する回復猶予（jobq.Spec.Timeout の契約）。
	// CM ロゴ候補の孤児判定が締切に足す。構成の根が adapter の申告値を渡す。
	RecoveryGrace time.Duration

	// Webhook は録画ライフサイクル通知用クライアント（M3-11）。nil 可。
	// recording.finished/failed は record_sweep 経由の processRecord から、
	// encode.finished/failed は EncodeWorker から、recording.deleted は
	// DeleteReconcileWorker から発火する（issue #73）。
	Webhook *webhook.Client

	// Cleanup は削除 reconcile（M3-8）の猶予・閾値設定。
	Cleanup config.CleanupConfig
}

// StoreWorkerConfig は、1 つのマウントに束ねた FS identity と置き場スコープの DB 契約を持つ。
// RegistrationConfig を複製して上書きする形では、置き場スコープの代入漏れでも unscoped 契約が
// 黙って残る。この型ではその状態を表せない。代入漏れで生じた nil は
// TestNewStoreScopedDepsInitializesEveryStoreDependency が検出する。
type StoreWorkerConfig struct {
	Mount storemarker.MountedStore

	// MediaReconcile は、この置き場に束ねた reconcile の永続化契約。
	MediaReconcile store.MediaReconcile
	MediaPublish   store.MediaPublish
	// Encode は encode の永続化契約（試行の記録と進捗の報告）。
	Encode encode.Stores
	// DeleteReconcile は、この置き場の削除 reconcile の永続化契約（派生物の独立削除パスを含む）。
	DeleteReconcile    store.DeleteReconcileStores
	TSScan             tsscan.Stores
	StorageObservation store.StorageObservation
	// CMStationStore は局単位のロゴ状態と候補解析の永続化契約。
	CMStationStore store.CMStation
	// CMDetectionStore は CM 検出 worker の永続化契約。
	CMDetectionStore store.CMDetection
	// Ingest は ingest の永続化契約（既存メディアの確認と record_sync からの転送先の読み取り）。
	Ingest ingest.Stores
	// Catalog は catalog の export と restore を行う契約。
	Catalog store.Catalog

	// DerivedPublish は、この原本マウントから生成した派生物の実際の公開先。
	// 最終配置方針は RegistrationConfig.DerivedObjectStoreName に別に残る。
	DerivedPublish *mediapublish.DerivedPublishTarget
}

type ingestWorkerConfig struct {
	storageProbed bool
	enqueuer      jobq.Enqueuer
	clients       map[string]*mirakc.Client
	cmDetect      config.CMDetectConfig
	encode        config.EncodeConfig
	settings      ingest.Config
}

type deleteReconcileWorkerConfig struct {
	breakers               store.Breakers
	derivedObjects         objstore.Store
	derivedObjectStoreName string
	storageObjects         map[string]objstore.Store
	transferOverlap        time.Duration
	cleanup                config.CleanupConfig
	webhook                *webhook.Client
	markers                store.LoopMarkers
}

// NewWorkers は全 kind のワーカーを登録した jobq.Registry を返す。
// 購読キューは client 設定で絞るため、ここでは登録を減らさない。
// k8s の常駐 client も `ruler` queue だけを購読しながら全 kind を登録する。
// ここは中立な jobq.Register だけを呼ぶ。River の登録（型引数つきの builder）は
// internal/worker/riverbind が、この registry に対して後から預ける。
// River 以外の adapter は中立な jobq.Registry をそのまま使える。
func NewWorkers(deps *RegistrationConfig) *jobq.Registry {
	workers := jobq.NewRegistry()
	registerStoreRoutedWorkers(workers, deps)
	jobq.Register(workers, newIngestRoute(ingestRouteConfig{
		stores:  deps.StoreWorkers,
		chooser: deps.IngestStores, storagePolicy: deps.StorageTransferPolicy,
	}, func(s *StoreWorkerConfig) jobq.Worker[jobs.IngestJobArgs] {
		return newIngestWorker(ingestWorkerConfig{
			storageProbed: deps.IngestStorageProbed,
			enqueuer:      deps.Enqueuer, clients: deps.MirakcClients,
			cmDetect: deps.CMDetect, encode: deps.Encode, settings: deps.Ingest,
		}, s)
	}))
	jobq.Register(workers, &encode.EncodeReconcileWorker{
		Enqueuer: deps.Enqueuer,
		Media:    deps.UnscopedMediaReconcile,
		// 転送待ちが backlog_limit に達した置き場への encode 投入を止める（背圧）。
		Transfers:     deps.UnscopedStorageTransfer,
		StoragePolicy: deps.StorageTransferPolicy,
		// desired の絞り込みにプロファイル名だけを使う（EncodeWorker と同じ
		// 設定を読む。EncodeReconcileArgs.Spec のコメント参照）。
		Profiles: deps.Encode,
		Markers:  deps.LoopMarkers,
	})
	jobq.Register(workers, &EpgSyncWorker{
		Enqueuer:       deps.Enqueuer,
		MirakcClients:  deps.MirakcClients,
		Store:          deps.EPGSync,
		RulerInput:     deps.RulerInputBumper,
		Markers:        deps.LoopMarkers,
		RetentionGrace: deps.EpgRetentionGrace,
	})
	jobq.Register(workers, &TunerSyncWorker{
		MirakcClients: deps.MirakcClients,
		TunerStore:    deps.TunerStore,
		CapacityStore: deps.CapacityStore,
		Markers:       deps.LoopMarkers,
	})
	jobq.Register(workers, &ruler.PassWorker{
		Config:         deps.Ruler,
		Stores:         deps.RulerStores,
		Enqueuer:       deps.Enqueuer,
		Breakers:       deps.Breakers,
		NeverScheduled: deps.NeverScheduled,
		LoopMarkers:    deps.LoopMarkers,
	})
	jobq.Register(workers, &LabelRuleReconcileWorker{Store: deps.LabelRuleReevaluation})
	if deps.NotificationPruner != nil {
		jobq.Register(workers, &NotifyPruneWorker{Store: deps.NotificationPruner})
	}
	jobq.Register(workers, &reconciler.PassWorker{
		MirakcClients:   deps.MirakcClients,
		ScheduleSync:    deps.ScheduleSync,
		Breakers:        deps.Breakers,
		NeverScheduled:  deps.NeverScheduled,
		LoopMarkers:     deps.LoopMarkers,
		StartDelayGrace: deps.ReconcileStartDelayGrace,
	})
	jobq.Register(workers, &watcher.SweepWorker{
		Enqueuer:           deps.Enqueuer,
		MirakcClients:      deps.MirakcClients,
		RecordObservations: deps.RecordObservations,
		LoopMarkers:        deps.LoopMarkers,
		Webhook:            deps.Webhook,
	})
	jobq.Register(workers, &thumbnail.ThumbnailReconcileWorker{
		Enqueuer: deps.Enqueuer,
		Media:    deps.UnscopedMediaReconcile,
		Markers:  deps.LoopMarkers,
	})
	jobq.Register(workers, &cmdetect.CMDetectReconcileWorker{
		Enqueuer:       deps.Enqueuer,
		Locator:        deps.OriginalLocator,
		DetectionStore: deps.UnscopedCMDetectionStore,
		RecoveryGrace:  deps.RecoveryGrace,
	})
	jobq.Register(workers, &storagemaint.StorageTransferReconcileWorker{
		Enqueuer: deps.Enqueuer,
		Storage:  deps.UnscopedStorageTransfer,
		Config:   deps.StorageTransferPolicy,
	})
	roots := make(map[string]string, len(deps.StoreWorkers))
	for _, s := range deps.StoreWorkers {
		roots[s.Mount.Name] = s.Mount.Root
	}
	jobq.Register(workers, &storagemaint.StorageTransferWorker{
		Storage:      deps.UnscopedStorageTransfer,
		Config:       deps.StorageTransferPolicy,
		Roots:        roots,
		ObjectStores: deps.StorageObjects,
		ScratchDir:   deps.ScratchDir,
	})
	jobq.Register(workers, &inspection.ReconcileWorker{Catalog: deps.UnscopedTSScan.Media, Enqueuer: deps.Enqueuer, Locator: deps.OriginalLocator, Markers: deps.LoopMarkers})
	return workers
}

// newIngestWorker は ingest 固有のプロセス設定と置き場に束ねた StoreWorkerConfig から worker を組み立てる。
func newIngestWorker(config ingestWorkerConfig, s *StoreWorkerConfig) *ingest.IngestWorker {
	return &ingest.IngestWorker{
		StorageProbed:    config.storageProbed,
		Enqueuer:         config.enqueuer,
		MirakcClients:    config.clients,
		Publisher:        s.MediaPublish,
		CMDetectionStore: s.CMDetectionStore,
		Mount:            s.Mount,
		CMDetect:         config.cmDetect,
		Config:           config.settings,
		Stores:           s.Ingest,
	}
}

// registerStoreRoutedWorkers は、原本のある置き場に束ねて動くワーカーを登録する。ジョブの置き場を
// マウントしていないプロセスでは、どれもファイルに触れる前に失敗する（newStoreRoute）。
func registerStoreRoutedWorkers(workers *jobq.Registry, deps *RegistrationConfig) {
	deleteConfig := deleteReconcileWorkerConfig{
		breakers:               deps.Breakers,
		derivedObjects:         deps.StorageObjects[deps.DerivedObjectStoreName],
		derivedObjectStoreName: deps.DerivedObjectStoreName,
		storageObjects:         deps.StorageObjects,
		transferOverlap:        deps.TransferOverlap,
		cleanup:                deps.Cleanup,
		webhook:                deps.Webhook,
		markers:                deps.LoopMarkers,
	}
	jobq.Register[jobs.EncodeJobArgs](workers, newStoreRoute("encode", deps.StoreWorkers, func(s *StoreWorkerConfig) jobq.Worker[jobs.EncodeJobArgs] {
		return &encode.EncodeWorker{
			Stores:        s.Encode,
			Media:         s.MediaReconcile,
			Publisher:     s.MediaPublish,
			DerivedTarget: s.DerivedPublish,
			Mount:         s.Mount,
			ScratchDir:    deps.ScratchDir,
			FFmpeg:        deps.Encode.FFmpeg,
			FFprobe:       deps.Encode.FFprobe,
			Profiles:      deps.Encode,
			Webhook:       deps.Webhook,
		}
	}))
	jobq.Register[jobs.CatalogExportArgs](workers, newStoreRoute("catalog_export", deps.StoreWorkers, func(s *StoreWorkerConfig) jobq.Worker[jobs.CatalogExportArgs] {
		return &CatalogExportWorker{
			Store:          s.Catalog,
			MediaDir:       s.Mount.Root,
			MediaStoreName: s.Mount.Name,
		}
	}))
	jobq.Register[jobs.ThumbnailJobArgs](workers, newStoreRoute("thumbnail", deps.StoreWorkers, func(s *StoreWorkerConfig) jobq.Worker[jobs.ThumbnailJobArgs] {
		return &thumbnail.ThumbnailWorker{
			Media:         s.MediaReconcile,
			DerivedTarget: s.DerivedPublish,
			Mount:         s.Mount,
			InputObjects:  deps.StorageObjects,
			ScratchDir:    deps.ScratchDir,
			FFmpeg:        deps.Encode.FFmpeg,
			FFprobe:       deps.Encode.FFprobe,
		}
	}))
	jobq.Register[jobs.SeekTilesJobArgs](workers, newStoreRoute("seek_tiles", deps.StoreWorkers, func(s *StoreWorkerConfig) jobq.Worker[jobs.SeekTilesJobArgs] {
		return &thumbnail.SeekTilesWorker{
			Media:         s.MediaReconcile,
			DerivedTarget: s.DerivedPublish,
			Mount:         s.Mount,
			ScratchDir:    deps.ScratchDir,
			FFmpeg:        deps.Encode.FFmpeg,
			FFprobe:       deps.Encode.FFprobe,
		}
	}))
	jobq.Register[jobs.SmallThumbnailJobArgs](workers, newStoreRoute("thumb_small", deps.StoreWorkers, func(s *StoreWorkerConfig) jobq.Worker[jobs.SmallThumbnailJobArgs] {
		return &thumbnail.SmallThumbnailWorker{
			Media:         s.MediaReconcile,
			DerivedTarget: s.DerivedPublish,
			InputObjects:  deps.StorageObjects,
			Mount:         s.Mount,
			ScratchDir:    deps.ScratchDir,
			FFmpeg:        deps.Encode.FFmpeg,
		}
	}))
	jobq.Register[jobs.CMDetectJobArgs](workers, newStoreRoute("cm_detect", deps.StoreWorkers, func(s *StoreWorkerConfig) jobq.Worker[jobs.CMDetectJobArgs] {
		return &cmdetect.CMDetectWorker{
			Enqueuer:       deps.Enqueuer,
			DetectionStore: s.CMDetectionStore,
			MediaDir:       s.Mount.Root,
			StoreName:      s.Mount.Name,
			ScratchDir:     deps.ScratchDir,
			CMDetect:       deps.CMDetect,
			FFprobe:        deps.Encode.FFprobe,
		}
	}))
	jobq.Register[jobs.CMLogoCandidateJobArgs](workers, newStoreRoute("cm_logo_candidate", deps.StoreWorkers, func(s *StoreWorkerConfig) jobq.Worker[jobs.CMLogoCandidateJobArgs] {
		return &cmdetect.CMLogoCandidateWorker{
			Store:      s.CMStationStore,
			MediaDir:   s.Mount.Root,
			ScratchDir: deps.ScratchDir,
			CMDetect:   deps.CMDetect,
			FFprobe:    deps.Encode.FFprobe,
		}
	}))
	jobq.Register[jobs.DeleteReconcileArgs](workers, newStoreRoute("delete_reconcile", deps.StoreWorkers, func(s *StoreWorkerConfig) jobq.Worker[jobs.DeleteReconcileArgs] {
		return newDeleteReconcileWorker(deleteConfig, s)
	}))
	jobq.Register[jobs.StorageSyncArgs](workers, newStoreRoute("storage_sync", deps.StoreWorkers, func(s *StoreWorkerConfig) jobq.Worker[jobs.StorageSyncArgs] {
		return &StorageSyncWorker{
			Storage:    s.StorageObservation,
			MediaDir:   s.Mount.Root,
			ScratchDir: deps.ScratchDir,
		}
	}))
	jobq.Register[inspection.ScanArgs](workers, newStoreRoute("ts_scan", deps.StoreWorkers, func(s *StoreWorkerConfig) jobq.Worker[inspection.ScanArgs] {
		return &inspection.ScanWorker[tsscan.Details]{
			Catalog:   s.TSScan.Media,
			Inspector: tsscan.Inspector{},
			Committer: tsscan.Committer{Media: s.TSScan.Media},
			MediaDir:  s.Mount.Root,
		}
	}))
}

// newDeleteReconcileWorker は削除設定と置き場に束ねた StoreWorkerConfig から worker を組み立てる。
func newDeleteReconcileWorker(config deleteReconcileWorkerConfig, scoped *StoreWorkerConfig) *storagemaint.DeleteReconcileWorker {
	return &storagemaint.DeleteReconcileWorker{
		DeleteReconcileStores:      scoped.DeleteReconcile,
		Breakers:                   config.breakers,
		Storage:                    scoped.StorageObservation,
		Mount:                      scoped.Mount,
		DerivedObjects:             config.derivedObjects,
		FilesystemDerivedPublisher: scoped.DerivedPublish != nil && scoped.DerivedPublish.StoreName() == scoped.Mount.Name,
		DerivedObjectStoreName:     config.derivedObjectStoreName,
		StorageObjects:             config.storageObjects,
		TransferOverlap:            config.transferOverlap,
		Cleanup:                    config.cleanup,
		Webhook:                    config.webhook,
		Markers:                    config.markers,
	}
}
