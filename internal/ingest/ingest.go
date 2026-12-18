package ingest

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"hash"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/fetburner/rokuban/internal/config"
	"github.com/fetburner/rokuban/internal/fsink"
	"github.com/fetburner/rokuban/internal/inspection"
	"github.com/fetburner/rokuban/internal/jobq"
	"github.com/fetburner/rokuban/internal/jobs"
	"github.com/fetburner/rokuban/internal/mediapath"
	"github.com/fetburner/rokuban/internal/metrics"
	"github.com/fetburner/rokuban/internal/mirakc"
	"github.com/fetburner/rokuban/internal/originalformat"
	"github.com/fetburner/rokuban/internal/reservation"
	"github.com/fetburner/rokuban/internal/store"
	"github.com/fetburner/rokuban/internal/storemarker"
)

// errIngestRecordEndedAbnormally は、追従中の record が finished ではなく
// canceled / failed で終わったことを表す sentinel（RecordFollowReader の status hook が wrap し、
// Work が errors.Is で拾う）。
//
// **これを queue の再試行に戻してはならない。** cancel / fail は中身が不採用と
// 確定した終端なので、Work は temp を破棄して再試行を止める。Spec の MaxAttempts
// は既定のまま（25）で、エッジの record は commit 成功時にしか消えないため、
// 取り消した長時間録画が全量再取得を繰り返す形にしてはいけない。
//
// 部分ファイルは資産として commit せず、エッジの record も消さない（purge すると
// content path を共有する後継録画のファイルまで消える）。理由は
// docs/recording/ingest-retry.md §5.3 層 3。
var errIngestRecordEndedAbnormally = errors.New("mirakc record ended abnormally")

// errIngestSHA256Pending は、転送済みの temp を残して SHA-256 の再確認を snooze する内部制御エラー。
var errIngestSHA256Pending = errors.New("ingest content SHA-256 is pending")

// errIngestSliceElapsed は temp と SHA-256 の checkpoint を保存した試行の区切りを表す。
var errIngestSliceElapsed = errors.New("ingest transfer slice elapsed")

const (
	ingestSHA256SnoozeInterval     = 30 * time.Second
	ingestCheckpointLeaseDuration  = 6 * time.Minute
	ingestCheckpointCleanupTimeout = 5 * time.Second
)

// stagedRecording は、書き込みを終えて公開を待つ原本候補である。
// sha256 は temp に書いた内容の SHA-256 で、producer の値と照合済みとは限らない
// （照合を省いた経路と、link 済み再試行で temp を全量読み直した経路がある）。
// relPath は store 相対の canonical キー、fullPath はそれを Mount.Root で解決した絶対パスである。
// tempPath は公開元の writer temp の絶対パスで、canonical とは別のファイルを指す。
type stagedRecording struct {
	recordingID int64
	relPath     string
	tempPath    string
	fullPath    string
	size        int64
	sha256      []byte
}

// writerLease は、commit が store に示す writer の所有者と fencing 世代である。
// 対象の録画は stagedRecording.recordingID が決め、lease 側には持たせない。
type writerLease struct {
	owner      uuid.UUID
	generation int64
}

func ingestCheckpointLeaseTTL() time.Duration { return ingestCheckpointLeaseDuration }

// isIngestSliceDeadline は slice context だけが deadline で終わり、親 context は生きているかを返す。
func isIngestSliceDeadline(err error, sliceCtx, workCtx context.Context) bool {
	return errors.Is(err, context.DeadlineExceeded) && sliceCtx.Err() == context.DeadlineExceeded && workCtx.Err() == nil
}

// ingestTransferSliceDefault は 1 回の Work で Range 再開と転送に使う時間の既定値。
// 4 分の slice と 1 分の後処理予算で Work Timeout を 5 分にし、6 分の rescue 既定より
// 短くする。--once では snooze ごとに Pod が入れ替わるため、運用クラスタで起動時間が
// slice より十分短いことを確認する。
const ingestTransferSliceDefault = 4 * time.Minute

// ingestSHA256BytesPerSecondDefault は finished 後に mirakc が content.sha256 を非同期計算する
// 速度（バイト/秒）の見積もり。待ちの上限は時間ではなくこの速度で固定する ---
// 計算量は録画サイズに比例するので、時間の固定値では大きい録画ほどほぼ必ず
// timeout_skipped になる。報告例の実測は 2.35 GB を約 4 分（約 9.8 MB/s）で、
// 25% の余裕を含めて 7.8 MB/s とする。計測点が 1 件のため設定キーにはしない。
// 地デジ 30 分（約 3.8 GB）で約 8 分、BS 2 時間（約 20 GB）で約 43 分になる
// （この除算の結果であり、実機での待ち時間の測定ではない）。
const ingestSHA256BytesPerSecondDefault int64 = 7_800_000

// ingestFollowPace は録画追従（mirakc.RecordFollowOptions）の待ち時間の上書き。
// 零値なら mirakc 側の既定を使う（本番は零値）。dependencies() は零値をそのまま渡す。
type ingestFollowPace struct {
	pollMin, pollMax time.Duration
	retryDelay       func(attempt int) time.Duration
}

// ingestDependencies は IngestWorker が使う時間予算とファイル操作の束。
type ingestDependencies struct {
	// transferSlice は 1 回の Work で Range 再開と転送に使う時間の上限。
	// 0 以下なら ingestTransferSliceDefault。
	transferSlice time.Duration
	// sha256BytesPerSecond は SHA-256 待ちの上限を決める速度の見積もり。
	// 0 以下なら ingestSHA256BytesPerSecondDefault。
	sha256BytesPerSecond int64
	// followPace は録画追従の待ち時間の上書き（ingestFollowPace）。
	followPace ingestFollowPace
	// openFile は lease で分離された writer temp の fd を fsink.File として返す。
	// テストは Sync / Close を観測し、失敗を注入する。nil なら openIngestFile。
	openFile func(string, *os.File) (fsink.File, error)
	// fileOps は link と親ディレクトリ fsync の操作（ingestFileOperations）。
	fileOps ingestFileOperations
	// beforeFilePublication / afterFilePublication はファイル公開 callback をテストから
	// 止めるためのフック。tx は store の内側に置き、フックへ渡さない。nil なら何もしない。
	beforeFilePublication func() error
	afterFilePublication  func() error
	// afterTempCreate は temp の作成直後（進捗行を書く前）に止まった状態をテストで再現する。
	// nil なら何もしない。
	afterTempCreate func() error
}

// ingestFileOperations は確定プロトコルの OS 操作（link と親ディレクトリ fsync）を、テストから
// 観測し、失敗を注入できるようにする。実装の順序（DB INSERT → link → 親 dir fsync → DB commit →
// temp の unlink）を、ファイルシステムの実体に依存せず検証するためのフックである。nil なら既定の関数。
type ingestFileOperations struct {
	linkFile      func(string, string) error
	syncParentDir func(string) error
}

func defaultIngestFileOperations() ingestFileOperations {
	return ingestFileOperations{linkFile: fsink.PublishLink, syncParentDir: fsink.SyncParentDir}
}

func defaultIngestDependencies() ingestDependencies {
	fileOps := defaultIngestFileOperations()
	return ingestDependencies{
		transferSlice:         ingestTransferSliceDefault,
		sha256BytesPerSecond:  ingestSHA256BytesPerSecondDefault,
		openFile:              openIngestFile,
		fileOps:               fileOps,
		beforeFilePublication: func() error { return nil },
		afterFilePublication:  func() error { return nil },
		afterTempCreate:       func() error { return nil },
	}
}

// openIngestFile は既定の openFile。writer temp の fd をそのまま fsink.File として返す。
func openIngestFile(_ string, file *os.File) (fsink.File, error) { return file, nil }

func (w *IngestWorker) dependencies() ingestDependencies {
	deps := w.deps
	defaults := defaultIngestDependencies()
	if deps.transferSlice <= 0 {
		deps.transferSlice = defaults.transferSlice
	}
	if deps.sha256BytesPerSecond <= 0 {
		deps.sha256BytesPerSecond = defaults.sha256BytesPerSecond
	}
	if deps.openFile == nil {
		deps.openFile = defaults.openFile
	}
	if deps.fileOps.linkFile == nil {
		deps.fileOps.linkFile = defaults.fileOps.linkFile
	}
	if deps.fileOps.syncParentDir == nil {
		deps.fileOps.syncParentDir = defaults.fileOps.syncParentDir
	}
	if deps.beforeFilePublication == nil {
		deps.beforeFilePublication = defaults.beforeFilePublication
	}
	if deps.afterFilePublication == nil {
		deps.afterFilePublication = defaults.afterFilePublication
	}
	if deps.afterTempCreate == nil {
		deps.afterTempCreate = defaults.afterTempCreate
	}
	return deps
}

// ingestSHA256MinWait は小さい録画でも mirakc がハッシュ計算を始める猶予として待つ下限。
const ingestSHA256MinWait = 10 * time.Second

// ingestSHA256WaitFor は転送済みバイト数 size に対する SHA-256 待ちの上限を返す。
func ingestSHA256WaitFor(size, bytesPerSecond int64) time.Duration {
	if size < 0 {
		size = 0
	}
	seconds := (size + bytesPerSecond - 1) / bytesPerSecond
	return max(time.Duration(seconds)*time.Second, ingestSHA256MinWait)
}

// ingestSHA256WaitDeadline は recording.endTime が有効ならその値を、そうでなければ
// temp の mtime を起点に、size に応じた SHA-256 待ち期限を返す。
func ingestSHA256WaitDeadline(size, bytesPerSecond int64, endTime *mirakc.Milliseconds, tempModTime, now time.Time) time.Time {
	startedAt := tempModTime
	if endTime != nil && !endTime.Time().IsZero() && !endTime.Time().After(now) {
		startedAt = endTime.Time()
	}
	return startedAt.Add(ingestSHA256WaitFor(size, bytesPerSecond))
}

func (w *IngestWorker) sha256WaitDeadline(size int64, endTime *mirakc.Milliseconds, tempModTime, now time.Time) time.Time {
	return ingestSHA256WaitDeadline(size, w.dependencies().sha256BytesPerSecond, endTime, tempModTime, now)
}

// ingestTempFilePath は writer generation 1 の temp パスを返す。
// record_id は通常 mirakc の hex ID だが、念のためファイル名に使えない
// 区切りを含む値が media_dir の外へ出ないようにする。site も map から直接渡るため
// 同じ防御を適用する。
func ingestTempFilePath(dir, site, recordID string) string {
	return ingestTempWriterFilePath(dir, site, recordID, 1)
}

func ingestTempWriterFilePath(dir, site, recordID string, writerGeneration int64) string {
	escape := strings.NewReplacer(
		"%", "%25",
		"-", "%2D",
		"/", "%2F",
		"\\", "%5C",
	)
	return filepath.Join(dir, mediapath.IngestTempFilePrefix+escape.Replace(site)+"-"+escape.Replace(recordID)+"-g"+strconv.FormatInt(writerGeneration, 10))
}

func (w *IngestWorker) openIngestWriterFile(
	ctx context.Context,
	dir, site, recordID string,
	recordingID int64,
	owner uuid.UUID,
	checkpoint store.IngestCheckpoint,
) (store.IngestCheckpoint, string, string, fsink.File, int64, error) {
	deps := w.dependencies()
	for attempt := 0; attempt < 2; attempt++ {
		tempPath := ingestTempWriterFilePath(dir, site, recordID, checkpoint.WriterGeneration)
		if checkpoint.Resumed {
			file, resumed, err := openIngestHandoff(tempPath, checkpoint, deps.openFile)
			if err != nil {
				return checkpoint, "", "", nil, 0, err
			}
			if resumed {
				tempRelPath, relErr := ingestTempRelPath(w.Mount.Root, tempPath)
				if relErr != nil {
					_ = file.Close()
					return checkpoint, "", "", nil, 0, relErr
				}
				return checkpoint, tempPath, tempRelPath, file, checkpoint.Offset, nil
			}
			generation, err := w.Publisher.ResetIngestCheckpoint(ctx, recordingID, owner, checkpoint.WriterGeneration)
			if err != nil {
				return checkpoint, "", "", nil, 0, err
			}
			checkpoint = store.IngestCheckpoint{WriterGeneration: generation}
			continue
		}
		raw, err := os.OpenFile(tempPath, os.O_RDWR|os.O_APPEND|os.O_CREATE|os.O_EXCL, 0o666)
		if errors.Is(err, os.ErrExist) {
			generation, resetErr := w.Publisher.ResetIngestCheckpoint(ctx, recordingID, owner, checkpoint.WriterGeneration)
			if resetErr != nil {
				return checkpoint, "", "", nil, 0, resetErr
			}
			checkpoint = store.IngestCheckpoint{WriterGeneration: generation}
			continue
		}
		if err != nil {
			return checkpoint, "", "", nil, 0, fmt.Errorf("creating ingest temporary file %s: %w", tempPath, err)
		}
		if err := deps.afterTempCreate(); err != nil {
			_ = raw.Close()
			return checkpoint, "", "", nil, 0, fmt.Errorf("after creating ingest temporary file %q: %w", tempPath, err)
		}
		file, err := deps.openFile(tempPath, raw)
		if err != nil {
			_ = raw.Close()
			return checkpoint, "", "", nil, 0, fmt.Errorf("opening ingest temporary file %s: %w", tempPath, err)
		}
		if file != raw {
			_ = raw.Close()
			raw = nil
		}
		tempRelPath, relErr := ingestTempRelPath(w.Mount.Root, tempPath)
		if relErr != nil {
			_ = file.Close()
			if raw != nil {
				_ = raw.Close()
			}
			return checkpoint, "", "", nil, 0, relErr
		}
		return checkpoint, tempPath, tempRelPath, file, 0, nil
	}
	return checkpoint, "", "", nil, 0, fmt.Errorf("could not allocate a unique ingest writer generation for recording %d", recordingID)
}

func openIngestHandoff(tempPath string, checkpoint store.IngestCheckpoint, openFile func(string, *os.File) (fsink.File, error)) (fsink.File, bool, error) {
	raw, err := os.OpenFile(tempPath, os.O_RDWR|os.O_APPEND, 0o666)
	if errors.Is(err, os.ErrNotExist) {
		return nil, false, nil
	}
	if err != nil {
		return nil, false, fmt.Errorf("opening handed-off ingest temporary file %s: %w", tempPath, err)
	}
	info, statErr := raw.Stat()
	pathInfo, pathErr := os.Lstat(tempPath)
	valid := statErr == nil && pathErr == nil && pathInfo.Mode().IsRegular() &&
		os.SameFile(pathInfo, info) && info.Size() == checkpoint.Offset
	if valid {
		valid = fsink.RestoreHash(sha256.New(), checkpoint.HashState) == nil
	}
	if !valid {
		_ = raw.Close()
		return nil, false, nil
	}
	file, err := openFile(tempPath, raw)
	if err != nil {
		_ = raw.Close()
		return nil, false, fmt.Errorf("opening ingest temporary file %s: %w", tempPath, err)
	}
	if file != raw {
		_ = raw.Close()
	}
	return file, true, nil
}

func (w *IngestWorker) saveIngestWriterHandoff(
	ctx context.Context,
	file fsink.File,
	recordingID int64,
	owner uuid.UUID,
	writerGeneration, offset int64,
	hasher hash.Hash,
) error {
	if err := w.Mount.RequireMarker("saving ingest writer handoff"); err != nil {
		return err
	}
	if err := file.Sync(); err != nil {
		return fmt.Errorf("syncing ingest writer before handoff: %w", err)
	}
	return w.saveSyncedIngestWriterHandoff(ctx, file, recordingID, owner, writerGeneration, offset, hasher)
}

func (w *IngestWorker) saveSyncedIngestWriterHandoff(
	ctx context.Context,
	file fsink.File,
	recordingID int64,
	owner uuid.UUID,
	writerGeneration, offset int64,
	hasher hash.Hash,
) error {
	if err := w.Mount.RequireMarker("saving synced ingest writer handoff"); err != nil {
		return err
	}
	if err := file.Close(); err != nil {
		return fmt.Errorf("closing ingest writer before handoff: %w", err)
	}
	state, err := fsink.MarshalHashState(hasher)
	if err != nil {
		return err
	}
	if err := w.Publisher.SaveIngestCheckpoint(ctx, recordingID, owner, writerGeneration, offset, state); err != nil {
		return err
	}
	return nil
}

func ingestTempRelPath(mediaDir, tempPath string) (string, error) {
	relPath, err := filepath.Rel(mediaDir, tempPath)
	if err != nil {
		return "", fmt.Errorf("making ingest temp path relative to media root: %w", err)
	}
	if relPath == "." || filepath.IsAbs(relPath) || relPath == ".." || strings.HasPrefix(relPath, ".."+string(filepath.Separator)) {
		return "", fmt.Errorf("ingest temp path %q is outside media root %q", tempPath, mediaDir)
	}
	return filepath.ToSlash(relPath), nil
}

// Config は ingest worker の設定値（config.yml の ingest.stall_timeout から注入）。
type Config struct {
	// StallTimeout は転送中の無進捗検知タイムアウト（config.ingest.stall_timeout。
	// config.defaults() が既定値 30 秒を埋めるので、ここでは常に config が
	// 渡した値をそのまま使う）。bounded slice / snooze の区切りとは別に、接続断を判定する
	// （docs/recording/ingest-retry.md §5.3「層 1」）。
	StallTimeout time.Duration
}

// Stores は ingest worker が使う永続化の契約。IngestWorker に埋め込み、ingest だけが使う。
type Stores struct {
	// Precheck は ingest が既存メディアを確認する永続化契約。
	Precheck store.IngestPrecheck
	// RecordTarget は ingest が record_sync から転送先を読む契約。
	RecordTarget store.IngestTarget
}

// IngestWorker は mirakc からの TS ファイル転送を行う queue worker。
type IngestWorker struct {
	Enqueuer jobq.Enqueuer

	// MirakcClients は site → mirakc クライアントの map（1 プロセスが
	// N site を束縛できるため、この 1 インスタンスが複数 site の ingest_<site>
	// キューを同時に購読しうる）。Work は jobs.VerifySite で args.Site に対応する
	// クライアントを取り出してから使う。
	MirakcClients    map[string]*mirakc.Client
	Publisher        store.MediaPublish
	CMDetectionStore store.CMDetection
	Mount            storemarker.MountedStore
	CMDetect         config.CMDetectConfig

	Config
	Stores

	// deps はこの worker だけのテスト用の差し替えで、複数 worker が障害注入を共有しない。
	// 本番では設定しない。零値のフィールドは dependencies() が既定として扱う（どの既定かは
	// 各フィールドのコメント）。
	deps ingestDependencies

	// probeMu は StorageProbed を守り、ProbeIngestStorage の同時実行を 1 本にする。
	// StorageProbed は ProbeIngestStorage が成功済みかを示す。起動時に目印を確認できず
	// probe を保留したときだけ false で始まる（worker.NewWorkers が Deps から渡す）。
	// sync.Once は最初の失敗を固定してしまうので使わない。
	probeMu       sync.Mutex
	StorageProbed bool

	// ProgressInterval は recording_ingest_progress を書き直す最短間隔。
	// 0 は「未設定」で ingestProgressInterval に解決する
	// （resolveProgressInterval）。テストが転送の途中経過を観測するために
	// 短くできるようにしてあるだけで、運用上は既定のままでよい。
	ProgressInterval time.Duration
}

// ensureStorageProbed は起動時に保留した probe（ProbeIngestStorage と同じ操作列）を、目印の照合が通った後に
// worker の fileOps で 1 回だけ走らせる。
// probe は media_dir/sites を作る書き込みなので、照合より前に呼んではならない。
// 失敗は error で返して次の ingest ジョブに再試行させる。
// 置き場の名前が空の構成は照合しないので、従来どおり起動時の probe だけに任せる。
func (w *IngestWorker) ensureStorageProbed() error {
	if w.Mount.Name == "" {
		return nil
	}
	w.probeMu.Lock()
	defer w.probeMu.Unlock()
	if w.StorageProbed {
		return nil
	}
	if err := probeIngestStorage(w.Mount.Root, w.dependencies().fileOps); err != nil {
		return fmt.Errorf("validating ingest storage: %w", err)
	}
	w.StorageProbed = true
	return nil
}

// resolveProgressInterval は設定された ProgressInterval があればそれを、
// なければ既定の ingestProgressInterval を返す（config キーが無いフィールドの
// 「0 は未設定」規約。ProgressInterval の doc コメント参照）。
func (w *IngestWorker) resolveProgressInterval() time.Duration {
	if w.ProgressInterval == 0 {
		return ingestProgressInterval
	}
	return w.ProgressInterval
}

// Work は ingest ジョブを実行する。ストリーム取得・DB コミット・エッジ削除を行う。
// jobs.IngestJobArgs.Spec().Timeout が 1 試行を 5 分に制限する。4 分の Range 再開 / 転送区切りで
// temp と SHA-256 状態を保存して snooze するため、録画全体の長さでは締切が決まらない。
//
// 戻り値を名前付きにするのは、defer が「この試行の結末」を分類して
// metrics.IngestJobs / IngestDuration へ記録するためである（記録の値域と
// 数えない試行は下の defer のコメントと docs/operations/monitoring.md の §ingest を見る）。
func (w *IngestWorker) Work(ctx context.Context, args jobs.IngestJobArgs) (err error) {
	log := slog.With("site", args.Site, "record_id", args.RecordID)

	started := time.Now()
	result := "failure"
	skipMetrics := false
	defer func() {
		if skipMetrics {
			// 区切りと SHA-256 待ちは同じ job を続ける中間状態。
			return
		}
		// result は success / failure / canceled の 3 値。**この 3 値の外に増やさない**
		// （低カーディナリティが前提。record id や理由は入れない）。
		//
		ctxErr := ctx.Err()
		// 停止による中断は数えず、締切超過は試行失敗として数える。adapter が
		// context.Cause に独自の error を設定した場合も、その cause を運んだ
		// 失敗なら中断として扱う。Work が nil を返した場合は成功として記録する。
		cause := context.Cause(ctx)
		if ctxErr == context.Canceled && (errors.Is(err, context.Canceled) || (cause != nil && errors.Is(err, cause))) {
			return
		}
		if ctxErr == context.DeadlineExceeded {
			result = "failure"
		}
		metrics.IngestDuration.Observe(time.Since(started).Seconds())
		metrics.IngestJobs.WithLabelValues(result).Inc()
	}()

	// mirakc の record ID はインスタンススコープ。他サイトのジョブを別インスタンスへ
	// 投げると別番組をこの recording としてコミットしうるため、DB・mirakc・FS へ
	// アクセスする前に site を照合する。
	client, err := jobs.VerifySite(w.MirakcClients, args.Site, jobs.IngestQueue)
	if err != nil {
		return err
	}
	if err := w.Mount.RequireMarker("starting ingest"); err != nil {
		return err
	}
	if err := w.ensureStorageProbed(); err != nil {
		return err
	}

	recordingID, expectedBytes, err := w.lookupIngestTarget(ctx, args)
	if err != nil {
		return fmt.Errorf("looking up recording_id: %w", err)
	}

	// 冪等性チェック：この recording_id の original media_asset が既にコミット
	// 済みなら転送をやり直さない。エッジ record の削除
	// （handleAlreadyCommittedIngest / enqueueIngestFollowups の DeleteRecord）は
	// 失敗してもログのみで ingest 成功扱いにしている（意図的）ため、mirakc 側に
	// record が残ったまま 5 分後の record_sweep → watcher.processRecord
	// （status=finished）経由で同じ record の ingest ジョブが再投入されうる。
	// pendingJobStates の UniqueOpts は completed を除外するのでこの再投入は
	// 止まらない。ここで止めないと新しい試行がコミット済み canonical file を
	// 置き換えて全量を再ダウンロードし、streamer は不変条件 3
	// （コミット = DB 行）で既にコミット済みの録画に対して欠けたファイルを
	// 配ることになる。
	alreadyCommitted, err := w.hasOriginalMediaAsset(ctx, recordingID)
	if err != nil {
		return fmt.Errorf("checking existing media_asset: %w", err)
	}
	if alreadyCommitted {
		result = "success"
		w.handleAlreadyCommittedIngest(ctx, client, args, recordingID, log)
		return nil
	}
	if err := w.ingestResolvedRecord(ctx, client, args, recordingID, expectedBytes, log, &result); err != nil {
		if errors.Is(err, errIngestSHA256Pending) {
			skipMetrics = true
			return jobq.Snooze(ingestSHA256SnoozeInterval)
		}
		if errors.Is(err, errIngestSliceElapsed) {
			skipMetrics = true
			return jobq.Snooze(0)
		}
		return err
	}
	return nil
}

// resolveCommittableFormat は供給元の MIME から形式を解決し、Rokuban が原本として
// コミットできる形式（originalformat.Committed）だけを返す。
func resolveCommittableFormat(contentType string) (originalformat.Format, error) {
	format, err := originalformat.FromContentType(contentType)
	if err != nil {
		return "", err
	}
	if err := checkCommittable(format); err != nil {
		return "", err
	}
	return format, nil
}

// checkCommittable は format が originalformat.Committed と一致することを確かめる。
// 読む側は形式を DB から読まず Committed を前提にするので、一致しない形式を
// 取り込むと、原本が TS として扱われてしまう。
func checkCommittable(format originalformat.Format) error {
	if format != originalformat.Committed {
		return fmt.Errorf("%w: format %q is not the committed format %q",
			originalformat.ErrUnsupported, format, originalformat.Committed)
	}
	return nil
}

//nolint:funlen,gocognit // writer lease, generation handoff, transfer, hash verification, and publication share one cleanup boundary.
func (w *IngestWorker) ingestResolvedRecord(ctx context.Context, client *mirakc.Client, args jobs.IngestJobArgs, recordingID int64, expectedBytes *int64, log *slog.Logger, result *string) error {
	owner := uuid.New()
	checkpoint, acquired, err := w.Publisher.AcquireIngestCheckpoint(ctx, recordingID, owner, ingestCheckpointLeaseTTL())
	if err != nil {
		return fmt.Errorf("acquiring ingest writer lease: %w", err)
	}
	if !acquired {
		return store.ErrIngestCheckpointLeaseHeld
	}
	handedOff := false
	defer func() {
		if !handedOff {
			cleanupCtx, cancel := context.WithTimeout(context.Background(), ingestCheckpointCleanupTimeout)
			defer cancel()
			if err := w.Publisher.ReleaseIngestCheckpoint(cleanupCtx, recordingID, owner); err != nil {
				log.Warn("ingest: releasing writer lease failed", "recording_id", recordingID, "err", err)
			}
		}
	}()

	initialRecord, err := client.GetRecord(ctx, args.RecordID)
	if err != nil {
		return fmt.Errorf("getting mirakc record: %w", err)
	}
	// 原本の形式は供給元の content.type を権威とする。放送種別・拡張子から
	// 推測しない（docs/recording/ingest.md「原本の形式の権威」）。未対応の形式を
	// TS として commit すると、TS 固有の検査記録や再生方式が非 TS の原本に付く。
	// 形式を DB に保存するまでは、読む側が originalformat.Committed を前提にする。
	// そのため Committed 以外の形式は、転送を始めずにジョブを終端して安全に拒否し、
	// エッジの record を残す。第二形式を受け入れるときは、形式を永続化して
	// Committed を差し替える。
	//
	// 判定は rel_path を予約する前の試行でだけ行う。形式は DB に保存しないが、
	// rel_path が予約済みのチェックポイントがあることは、最初の観測で受け入れ済み
	// であることを表す。再開した試行で判定し直すと、checkpoint・temp・進捗行を
	// 残したまま終端し、「取り込み中」のまま止まる。
	if checkpoint.CanonicalRelPath == "" {
		if _, err := resolveCommittableFormat(initialRecord.Content.Type); err != nil {
			log.Error("ingest: refusing to commit an original in an unsupported format",
				"content_type", initialRecord.Content.Type, "err", err)
			return errors.Join(jobq.ErrDiscard, fmt.Errorf("ingest: record %s: %w", args.RecordID, err))
		}
		candidate, err := w.determineRelPath(args, initialRecord)
		if err != nil {
			return fmt.Errorf("determining rel_path: %w", err)
		}
		if _, err := mediapath.Resolve(w.Mount.Root, candidate); err != nil {
			return fmt.Errorf("resolving candidate ingest rel_path: %w", err)
		}
		checkpoint.CanonicalRelPath, err = w.Publisher.ReserveIngestRelPath(ctx, recordingID, owner, candidate)
		if err != nil {
			return fmt.Errorf("reserving ingest rel_path: %w", err)
		}
	}
	relPath := checkpoint.CanonicalRelPath
	fullPath, err := mediapath.Resolve(w.Mount.Root, relPath)
	if err != nil {
		return fmt.Errorf("resolving reserved ingest rel_path: %w", err)
	}

	// 既に同じ rel_path を使う行がある場合は、無駄な転送を始める前に拒む。
	// これは安価なヒントであり、ingest 同士の競合を決着させるものではない。
	// 本当の採用順序は commit 内の未コミット INSERT（unique index の予約）で
	// 保証する。
	if conflictRecordingID, err := w.checkRelPathConflict(ctx, relPath); err != nil {
		return fmt.Errorf("checking rel_path conflict: %w", err)
	} else if conflictRecordingID != 0 {
		return fmt.Errorf("ingest: rel_path %q is already used by another media_asset that has not been deleted (recording_id=%d); refusing to overwrite its file (recording_id=%d)",
			relPath, conflictRecordingID, recordingID)
	}
	if err := w.Mount.RequireMarker("creating ingest directory"); err != nil {
		return err
	}

	if err := os.MkdirAll(filepath.Dir(fullPath), 0o755); err != nil {
		return fmt.Errorf("creating directory %s: %w", filepath.Dir(fullPath), err)
	}

	tempState, err := w.Publisher.GetIngestTempState(ctx, recordingID)
	if err != nil {
		return fmt.Errorf("getting ingest temp state: %w", err)
	}
	tempGeneration := int64(0)
	if tempState == nil {
		tempGeneration, err = w.Publisher.NextIngestTempGeneration(ctx)
		if err != nil {
			return fmt.Errorf("allocating ingest temp generation: %w", err)
		}
	} else {
		tempGeneration = tempState.TempGeneration
	}
	// 前の試行が link まで進んだなら、その temp は canonical と同じ inode である。
	// 最終 handoff が保存されていれば hash を復元して commit だけをやり直す。読み直さない。
	linkedTempPath := ingestTempWriterFilePath(filepath.Dir(fullPath), args.Site, args.RecordID, checkpoint.WriterGeneration)
	if digest, size, ok := linkedIngestFinalHandoff(linkedTempPath, fullPath, checkpoint); ok {
		// Claim が handed_off を落としているので、commit が再び失敗しても残るように保存し直す。
		if err := w.Publisher.SaveIngestFinalHandoff(ctx, recordingID, owner, checkpoint.WriterGeneration, size, checkpoint.HashState); err != nil {
			return fmt.Errorf("saving final ingest handoff for linked retry: %w", err)
		}
		log.Info("ingest: temp is already linked to canonical path with a final handoff, retrying commit only", "bytes", size)
		return w.commitAndFinish(ctx, client, args, stagedRecording{
			recordingID: recordingID,
			relPath:     relPath,
			tempPath:    linkedTempPath,
			fullPath:    fullPath,
			size:        size,
			sha256:      digest,
		}, writerLease{owner: owner, generation: checkpoint.WriterGeneration}, log, result)
	}
	if tempState != nil {
		oldTempPath, resolveErr := mediapath.Resolve(w.Mount.Root, tempState.TempRelPath)
		if resolveErr == nil && fsink.SameFile(oldTempPath, fullPath) {
			// 未解決: 最終 handoff が無い link 済み temp（古い binary が link した場合など）は全量を読んで hash する。
			// 5 分の Work 時限に収まらない大きさでは、この再試行が終わらず、進捗行が link 済みの temp を指したままになる見込み（未測定）。
			// 読み直すとディスク上の破損が producer の値として commit される（保存済み hash を使えない場合の代償）。
			// 転送中の hash 採用の判定（EEXIST 採用）も同じく全量を読む。
			digest, size, hashErr := fsink.HashTransferFile(ctx, oldTempPath)
			if hashErr != nil {
				return fmt.Errorf("hashing ingest temp already linked to canonical path: %w", hashErr)
			}
			log.Info("ingest: temp is already linked to canonical path without a final handoff, retrying commit after full hash", "bytes", size)
			return w.commitAndFinish(ctx, client, args, stagedRecording{
				recordingID: recordingID,
				relPath:     relPath,
				tempPath:    oldTempPath,
				fullPath:    fullPath,
				size:        size,
				sha256:      digest,
			}, writerLease{owner: owner, generation: checkpoint.WriterGeneration}, log, result)
		}
	}
	checkpoint, tempPath, tempRelPath, f, offset, err := w.openIngestWriterFile(
		ctx, filepath.Dir(fullPath), args.Site, args.RecordID, recordingID, owner, checkpoint,
	)
	if err != nil {
		return err
	}
	// writer generation はファイル所有者の fencing 用、tempGeneration は同一の
	// 放送バイト列を指す HLS URL 用であり、writer の作り直しでは後者を進めない。
	// SQL は旧 visible offset に追いつくまで旧 path を保持し、その後 path だけを替える。
	defer func() { _ = f.Close() }()
	removeTemp := false
	defer func() {
		if !removeTemp {
			return
		}
		if markerErr := w.Mount.RequireMarker("discarding ingest temp"); markerErr != nil {
			log.Warn("ingest: skipping temp cleanup because media store marker did not match", "err", markerErr)
			return
		}
		cleanupCtx, cancel := context.WithTimeout(context.Background(), ingestCheckpointCleanupTimeout)
		defer cancel()
		discarded, err := w.Publisher.DiscardIngestCheckpoint(cleanupCtx, recordingID, owner, checkpoint.WriterGeneration)
		if err != nil {
			log.Warn("ingest: discarding terminal writer checkpoint failed", "recording_id", recordingID, "err", err)
			return
		}
		if !discarded {
			return
		}
		if err := fsink.RemoveTemp(tempPath); err != nil {
			log.Warn("ingest: removing discarded temp failed", "path", tempPath, "err", err)
		}
	}()
	hasher := sha256.New()
	if checkpoint.Resumed {
		if err := fsink.RestoreHash(hasher, checkpoint.HashState); err != nil {
			return fmt.Errorf("restoring ingest SHA-256 state: %w", err)
		}
	}
	progress := &ingestProgressReporter{
		publisher: w.Publisher, recordingID: recordingID, owner: owner,
		writerGeneration: checkpoint.WriterGeneration, expectedBytes: expectedBytes,
		tempRelPath: tempRelPath, tempGeneration: tempGeneration,
		interval: w.resolveProgressInterval(), log: log,
	}
	progress.start(ctx, offset)
	preflightSHA256, waiting, err := w.preflightIngestSHA256(ctx, client, args.RecordID, initialRecord, tempPath, f, log)
	if err != nil {
		return err
	}
	if waiting {
		if err := w.saveSyncedIngestWriterHandoff(ctx, f, recordingID, owner, checkpoint.WriterGeneration, offset, hasher); err != nil {
			return err
		}
		handedOff = true
		return errIngestSHA256Pending
	}
	sliceCtx, cancelSlice := context.WithTimeout(ctx, w.dependencies().transferSlice)
	defer cancelSlice()
	sink := fsink.NewHashingWriter(f, hasher)

	// 進捗行は 1 バイト目より前に作る。lease と byte 世代を確認するため、
	// 古い writer は新しい writer の進捗 path を上書きできない。
	// progressWriter は hashingWriter の外側に置き、temp に受理されたバイト数を報告する。
	dst := &progressWriter{
		w:       sink,
		written: offset,
		onWrite: func(written int64) { progress.report(ctx, written) },
	}

	var expectedSHA256 *string
	var observedEndTime *mirakc.Milliseconds
	offset, expectedSHA256, observedEndTime, err = w.transferIngestRecord(sliceCtx, client, args.RecordID, dst, progress, offset)
	if err != nil {
		if isIngestSliceDeadline(err, sliceCtx, ctx) {
			progress.flush(ctx, offset)
			if err := w.saveIngestWriterHandoff(ctx, f, recordingID, owner, checkpoint.WriterGeneration, offset, hasher); err != nil {
				return err
			}
			handedOff = true
			return errIngestSliceElapsed
		}
		if errors.Is(err, errIngestRecordEndedAbnormally) {
			removeTemp = true
			// 再試行に戻さない（errIngestRecordEndedAbnormally の doc コメント
			// 参照）。進捗行は上の removeTemp の cleanup が消す。
			// 取り消し・失敗は「転送が壊れた」ではないので、失敗として数えない。
			// 同じ result="failure" に混ぜると、利用者が止めた録画が失敗率に
			// 積まれて本物の失敗が埋もれる。
			*result = "canceled"
			return errors.Join(jobq.ErrDiscard, err)
		}
		return err
	}
	expectedLen, err := client.HeadRecordStream(ctx, args.RecordID)
	if err != nil {
		return fmt.Errorf("HEAD record stream: %w", err)
	}
	if expectedLen >= 0 && offset != expectedLen {
		removeTemp = true
		return fmt.Errorf("size mismatch: written=%d expected=%d", offset, expectedLen)
	}
	if expectedSHA256 == nil && preflightSHA256 != nil {
		expectedSHA256 = preflightSHA256
	}
	if expectedSHA256 == nil {
		var waiting bool
		expectedSHA256, waiting, err = w.maybeWaitForSHA256(ctx, client, args.RecordID, tempPath, f, expectedLen, offset, observedEndTime, log)
		if err != nil {
			return err
		}
		if waiting {
			progress.flush(ctx, offset)
			if err := w.saveSyncedIngestWriterHandoff(ctx, f, recordingID, owner, checkpoint.WriterGeneration, offset, hasher); err != nil {
				return err
			}
			handedOff = true
			return errIngestSHA256Pending
		}
	}
	sha256Verification := "skipped"
	expectedHash, hashAvailable := normalizeContentSHA256(expectedSHA256)
	if expectedSHA256 == nil {
		sha256Verification = "timeout_skipped"
	} else if !hashAvailable {
		sha256Verification = "invalid_skipped"
		log.Warn("ingest: skipping invalid content sha256", "value", *expectedSHA256)
	}
	if hashAvailable {
		sha256Verification = "verified"
		actualSHA256 := hex.EncodeToString(hasher.Sum(nil))
		if actualSHA256 != expectedHash {
			removeTemp = true
			metrics.IngestHashMismatches.Inc()
			log.Warn("ingest: content sha256 mismatch", "actual", actualSHA256, "expected", expectedHash, "bytes", offset)
			return fmt.Errorf("hash mismatch: actual=%s expected=%s bytes=%d", actualSHA256, expectedHash, offset)
		}
	}

	// Linux では遅延した書き込みエラー（ENOSPC / I/O エラー）は Close() では
	// 上がらず、fsync() でしか報告されない。offset はここまで転送できたバイト数を
	// メモリ上で数えた値であって実際にディスクへ落ちたことの確認ではないので、
	// 上の Content-Length 照合もこの種の失敗を素通りしてしまう。ここで fsync が
	// 失敗したら DB へ登録せず、mirakc の record を保持して再試行させる。途中の fsync は
	// 区切りでだけ行い、各バッファごとの実体化は増やさない。
	progress.flush(ctx, offset)
	syncStarted := time.Now()
	if err := f.Sync(); err != nil {
		return fmt.Errorf("syncing file: %w", err)
	}
	if err := f.Close(); err != nil {
		return fmt.Errorf("closing file: %w", err)
	}

	log.Info("ingest: transfer complete", "bytes", offset,
		"sha256_verification", sha256Verification,
		"fsync_duration", time.Since(syncStarted))

	recordIngestMetrics(offset)

	// link より前に最終 handoff を保存する。commit が link 後に失敗しても、次の試行は
	// temp を読み直さずに hash を復元できる。lease は残す（公開の tx が lease を要る）。
	// handedOff は立てない。立てると defer の Release が走らず、lease が TTL まで残る。
	finalState, err := fsink.MarshalHashState(hasher)
	if err != nil {
		return err
	}
	if err := w.Publisher.SaveIngestFinalHandoff(ctx, recordingID, owner, checkpoint.WriterGeneration, offset, finalState); err != nil {
		return fmt.Errorf("saving final ingest handoff before publication: %w", err)
	}

	return w.commitAndFinish(ctx, client, args, stagedRecording{
		recordingID: recordingID,
		relPath:     relPath,
		tempPath:    tempPath,
		fullPath:    fullPath,
		size:        offset,
		sha256:      hasher.Sum(nil),
	}, writerLease{owner: owner, generation: checkpoint.WriterGeneration}, log, result)
}

// linkedIngestFinalHandoff は、link 済みの writer temp について最終 handoff が保存されていれば、
// そこから復元した SHA-256 と size を返す。canonical と同じ inode で、size が保存した offset と一致し、
// hash state が復元できる場合だけ ok になる。ファイルの内容は読まない。
func linkedIngestFinalHandoff(tempPath, fullPath string, checkpoint store.IngestCheckpoint) ([]byte, int64, bool) {
	if !checkpoint.Resumed || !fsink.SameFile(tempPath, fullPath) {
		return nil, 0, false
	}
	info, err := os.Lstat(fullPath)
	if err != nil || !info.Mode().IsRegular() || info.Size() != checkpoint.Offset {
		return nil, 0, false
	}
	hasher := sha256.New()
	if err := fsink.RestoreHash(hasher, checkpoint.HashState); err != nil {
		return nil, 0, false
	}
	return hasher.Sum(nil), checkpoint.Offset, true
}

// commitAndFinish は原本を commit し、成功したら temp を片付けてエッジ record の後続処理を投入する。
//
// link した後の temp は canonical と同じ inode なので、DB commit が失敗した間は消さない。
// 消してよいのは commit 成功後だけで、その unlink は canonical を残したままリンク数を 1 に戻す。
// unlink に失敗しても ingest は成功として扱う（行がコミットされており、残った temp は孤児回収の対象）。
func (w *IngestWorker) commitAndFinish(ctx context.Context, client *mirakc.Client, args jobs.IngestJobArgs, staged stagedRecording, lease writerLease, log *slog.Logger, result *string) error {
	if err := w.commit(ctx, staged, lease); err != nil {
		if errors.Is(err, fsink.ErrForeignDestination) {
			// temp・mirakc の record・media_assets のいずれにも触れずに止まる。運用者の調査対象
			// （docs/runbook/troubleshooting.md）なので、他の失敗と区別できる key を付ける。
			log.Error("ingest: canonical path is occupied by a file that is not this ingest's temp",
				"canonical_conflict", true, "rel_path", staged.relPath, "err", err)
		}
		return fmt.Errorf("committing ingest: %w", err)
	}
	w.removePublishedIngestTemp(staged.tempPath, log)
	w.removeSupersededIngestTempsAfterCommit(filepath.Dir(staged.fullPath), args.Site, args.RecordID, lease.generation, log)

	// エッジ record の削除は失敗しても ingest は成功（コミット済み）。
	*result = "success"

	w.enqueueIngestFollowups(ctx, client, args.RecordID, staged.recordingID, log)

	return nil
}

// removePublishedIngestTemp は commit 済みの temp を消す。失敗はログだけにする。
func (w *IngestWorker) removePublishedIngestTemp(tempPath string, log *slog.Logger) {
	if err := w.Mount.RequireMarker("removing committed ingest temp"); err != nil {
		log.Warn("ingest: skipping committed temp cleanup because media store marker did not match", "err", err)
		return
	}
	if err := fsink.RemoveTemp(tempPath); err != nil {
		log.Warn("ingest: removing committed temp failed", "path", tempPath, "err", err)
	}
}

func (w *IngestWorker) removeSupersededIngestTempsAfterCommit(dir, site, recordID string, writerGeneration int64, log *slog.Logger) {
	if writerGeneration <= 0 {
		return
	}
	if err := w.Mount.RequireMarker("removing superseded ingest temp generations after commit"); err != nil {
		log.Warn("ingest: skipping superseded temp cleanup because media store marker did not match", "err", err)
		return
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		log.Warn("ingest: listing superseded temp generations after commit failed", "path", dir, "err", err)
		return
	}
	for _, entry := range entries {
		entrySite, entryRecordID, generation, ok := mediapath.ParseIngestTempFile(entry.Name())
		if !ok || entrySite != site || entryRecordID != recordID || generation >= writerGeneration {
			continue
		}
		path := filepath.Join(dir, entry.Name())
		if err := fsink.RemoveTemp(path); err != nil {
			log.Warn("ingest: removing superseded temp generation after commit failed", "path", path, "err", err)
		}
	}
}

// preflightIngestSHA256 は完成済み temp が既に揃っている場合、再生前に SHA-256 待ちを判定する。
func (w *IngestWorker) preflightIngestSHA256(ctx context.Context, client *mirakc.Client, recordID string, initialRecord *mirakc.Record, tempPath string, file fsink.File, log *slog.Logger) (*string, bool, error) {
	if initialRecord.Recording.Status != store.RecordingStatusFinished || initialRecord.Content.Sha256 != nil {
		return nil, false, nil
	}
	expectedLen, err := client.HeadRecordStream(ctx, recordID)
	if err != nil {
		return nil, false, fmt.Errorf("HEAD record stream before checking resumed temp: %w", err)
	}
	if expectedLen < 0 {
		return nil, false, nil
	}
	info, err := os.Stat(tempPath)
	if err != nil {
		return nil, false, fmt.Errorf("stat ingest temporary file before checking resumed temp: %w", err)
	}
	if info.Size() != expectedLen {
		return nil, false, nil
	}
	return w.maybeWaitForSHA256(ctx, client, recordID, tempPath, file, expectedLen, info.Size(), initialRecord.Recording.EndTime, log)
}

// maybeWaitForSHA256 は完成済み temp のハッシュ待ち期限を判定する。
// 待つ場合はハッシュ再確認より先に fsync し、同じ job の snooze を返させる。
// handoff の close、DB checkpoint 保存、進捗行の保持は呼び出し元が行う。
func (w *IngestWorker) maybeWaitForSHA256(ctx context.Context, client *mirakc.Client, recordID string, tempPath string, file fsink.File, expectedLen, size int64, observedEndTime *mirakc.Milliseconds, log *slog.Logger) (*string, bool, error) {
	// HEAD の長さが不明なら転送済みを判定できない。content.length は照合の根拠に
	// 使わず、待たずに timeout_skipped で commit する。
	if expectedLen < 0 || size != expectedLen {
		return nil, false, nil
	}
	info, err := os.Stat(tempPath)
	if err != nil {
		return nil, false, fmt.Errorf("stat ingest temporary file before SHA-256 wait: %w", err)
	}
	now := time.Now()
	if !now.Before(w.sha256WaitDeadline(size, observedEndTime, info.ModTime(), now)) {
		return nil, false, nil
	}
	if err := file.Sync(); err != nil {
		return nil, false, fmt.Errorf("syncing ingest temp before SHA-256 wait: %w", err)
	}
	record, err := client.GetRecord(ctx, recordID)
	if err != nil {
		return nil, false, fmt.Errorf("refreshing mirakc record before SHA-256 handoff: %w", err)
	}
	if record.Recording.Status != store.RecordingStatusFinished {
		return nil, false, nil
	}
	if record.Content.Sha256 != nil {
		return record.Content.Sha256, false, nil
	}
	now = time.Now()
	endTime := record.Recording.EndTime
	if endTime == nil {
		endTime = observedEndTime
	}
	deadline := w.sha256WaitDeadline(size, endTime, info.ModTime(), now)
	if !now.Before(deadline) {
		return nil, false, nil
	}
	log.Info("ingest: content sha256 is pending; snoozing until recheck",
		"sha256_verification", "pending",
		"wait", time.Until(deadline),
		"deadline", deadline)
	return nil, true, nil
}

// handleAlreadyCommittedIngest は原本が既にある ingest の残務を処理する。
// 進捗行とエッジ record の削除失敗はログだけにして ingest を成功扱いにする。
//
// 転送は行っていないが、DB からは成功と区別が付かない状態なのでメトリクスも
// 成功として数える（呼び出し元が result="success" を設定する）。ここでの
// 唯一の残り仕事はエッジ record の削除（下記）の再試行であり、それが完了
// すれば ingest の目的（コミット済み・record 削除済み）は満たされている。
func (w *IngestWorker) handleAlreadyCommittedIngest(ctx context.Context, client *mirakc.Client, args jobs.IngestJobArgs, recordingID int64, log *slog.Logger) {
	log.Info("ingest: media_asset already committed, skipping transfer", "recording_id", recordingID)
	// 前回の実行が転送の途中で死に、その後別経路（internal/inplace.Register
	// など）で原本がコミットされた場合、進捗行だけが取り残される。原本行が
	// ある録画の進捗表示は API 側が無視する（原本の有無が真実。不変条件 5）
	// ので害は無いが、掃除できる場所で掃除しておく。
	if err := w.Publisher.ClearIngestProgress(ctx, recordingID); err != nil {
		log.Warn("ingest: failed to clear stale transfer progress", "recording_id", recordingID, "err", err)
	}
	w.removeLinkedTempAfterCommit(ctx, recordingID, args, log)
	// 原本があるなら対象を絞った reconcile をヒントとして投入する。
	enqueueEncodeReconcileHint(ctx, w.Enqueuer, recordingID)
	if _, err := client.DeleteRecord(ctx, args.RecordID, true); err != nil {
		log.Error("ingest: failed to delete edge record (already committed)", "err", err)
	}
}

// removeLinkedTempAfterCommit は、commit 後に残った世代 temp のうち canonical と同じ inode だけを消す。
// 失敗はログだけにする。
func (w *IngestWorker) removeLinkedTempAfterCommit(ctx context.Context, recordingID int64, args jobs.IngestJobArgs, log *slog.Logger) {
	relPath, err := w.Precheck.GetIngestOriginalRelPath(ctx, recordingID)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			log.Debug("ingest: committed original copy is not in this store; skipping temp cleanup", "err", err)
			return
		}
		log.Warn("ingest: could not read canonical path to clean up a committed temp", "err", err)
		return
	}
	fullPath, err := mediapath.Resolve(w.Mount.Root, relPath)
	if err != nil {
		log.Warn("ingest: could not resolve canonical path to clean up a committed temp", "err", err)
		return
	}
	entries, err := os.ReadDir(filepath.Dir(fullPath))
	if err != nil {
		log.Warn("ingest: listing temp generations for committed cleanup failed", "path", filepath.Dir(fullPath), "err", err)
		return
	}
	for _, entry := range entries {
		site, recordID, _, ok := mediapath.ParseIngestTempFile(entry.Name())
		if !ok || site != args.Site || recordID != args.RecordID {
			continue
		}
		tempPath := filepath.Join(filepath.Dir(fullPath), entry.Name())
		if fsink.SameFile(tempPath, fullPath) {
			w.removePublishedIngestTemp(tempPath, log)
		}
	}
}

// transferIngestRecord は mirakc の追従 reader から record 固有の一時ファイルへ転送する。
// initialOffset は DB clean handoff で検証した再開位置である。省略時は新規 temp の
// 0 バイトから Range を始める。
//
// 書き込み先のエラーは mirakc の障害ではないので reader の再試行に入れず、そのまま返す。
func (w *IngestWorker) transferIngestRecord(ctx context.Context, client *mirakc.Client, recordID string, dst io.Writer, progress *ingestProgressReporter, initialOffset ...int64) (int64, *string, *mirakc.Milliseconds, error) {
	deps := w.dependencies()
	offset := int64(0)
	if len(initialOffset) > 0 {
		offset = initialOffset[0]
	}
	var expectedSHA256 *string
	var observedEndTime *mirakc.Milliseconds

	onRecord := func(record *mirakc.Record, currentOffset int64) error {
		status := record.Recording.Status
		if status == store.RecordingStatusCanceled || status == store.RecordingStatusFailed {
			return fmt.Errorf("mirakc record ended with status %q: %w", status, errIngestRecordEndedAbnormally)
		}
		if status != store.RecordingStatusRecording && status != store.RecordingStatusFinished {
			// The shared reader retries unknown statuses. Do not refresh progress
			// from a status it has not accepted.
			return nil
		}
		var expected *int64
		if record.Content.Length != nil {
			length := int64(*record.Content.Length)
			expected = &length
		}
		progress.observeProgress(ctx, currentOffset, expected)
		if status == store.RecordingStatusFinished && record.Content.Sha256 != nil {
			sha256 := *record.Content.Sha256
			expectedSHA256 = &sha256
		}
		if status == store.RecordingStatusFinished && record.Recording.EndTime != nil {
			endTime := *record.Recording.EndTime
			observedEndTime = &endTime
		}
		return nil
	}
	reader := mirakc.NewRecordFollowReader(ctx, client, recordID, offset, nil, mirakc.RecordFollowOptions{
		StallTimeout: w.StallTimeout,
		OnRecord:     onRecord,
		PollMin:      deps.followPace.pollMin,
		PollMax:      deps.followPace.pollMax,
		RetryDelay:   deps.followPace.retryDelay,
		// 正常に終わる Range では flush しない（間引きを無視すると追従中に秒 2 行になる）。
		OnRangeInterrupted: func(currentOffset, _ int64) {
			progress.flush(ctx, currentOffset)
		},
	})
	defer func() { _ = reader.Close() }()

	written, err := io.Copy(dst, reader)
	currentOffset := offset + written
	if err != nil {
		// io.Copy can fail because dst failed. That is a local storage error,
		// not a reason to retry the mirakc request. Keep the accepted byte count so a
		// slice deadline can persist the matching temp offset and hash state.
		return currentOffset, expectedSHA256, observedEndTime, err
	}
	return currentOffset, expectedSHA256, observedEndTime, nil
}

// normalizeContentSHA256 は mirakc の optional な SHA-256 表記を比較用の
// 小文字 hex に正規化する。空文字や非 hex の値は「使えるハッシュなし」として
// 扱う。値が不正な proxy / 旧実装で ingest 全体を永久に塞がないためである。
func normalizeContentSHA256(value *string) (string, bool) {
	if value == nil {
		return "", false
	}
	normalized := strings.ToLower(strings.TrimSpace(*value))
	if len(normalized) != sha256.Size*2 {
		return "", false
	}
	if _, err := hex.DecodeString(normalized); err != nil {
		return "", false
	}
	return normalized, true
}

// recordIngestMetrics は転送結果のバイト数をメトリクスへ記録する。
func recordIngestMetrics(offset int64) {
	metrics.IngestBytes.Add(float64(offset))
}

// enqueueEncodeReconcileHint は指定録画の reconcile を投入する。
// ingest 後の best-effort 投入なので、失敗しても呼び出し元の処理は巻き戻さない。
// 投入に要るのは EncodeReconcileArgs だけで、実行パッケージ encode は要らない（API も自身の操作後に同じ引数を直接積む）。
// そのため ingest に置く（TestIngestWorker_FollowupEnqueueFailuresAreLoggedAndIgnored）。
func enqueueEncodeReconcileHint(ctx context.Context, enqueuer jobq.Enqueuer, recordingID int64) {
	var err error
	if enqueuer == nil {
		err = errors.New("encode: job enqueuer is nil")
	} else {
		_, err = enqueuer.Enqueue(ctx, jobs.EncodeReconcileArgs{RecordingID: recordingID})
	}
	if err != nil {
		slog.Error("encode_reconcile: failed to enqueue targeted pass", "recording_id", recordingID, "err", err)
	}
}

// enqueueCMDetectionIfNeeded は定期投入と同じ候補判定を使い、ingest の直後に検出を投入する。
// storeName は原本を書いた置き場で、検出ジョブの物理キューの置き場になる。
// desired と録画尺をコミット直後に読み直すのは ingest だけである。API の利用者が求めた再試行は RetryDetection の結果を、
// 定期 reconcile は ListMissingDetections の候補を使う。3 経路は同じ jobs.CMDetectJobArgs を作るが、
// 引数の出どころが違うので同じ理由では変わらない。そのため store を読む処理は ingest に置く
// （TestIngestFollowupEnqueuesTSScanAndCMDetectionHints）。
func enqueueCMDetectionIfNeeded(ctx context.Context, detectionStore store.CMDetection, enqueuer jobq.Enqueuer, recordingID int64, storeName string) error {
	desired, err := detectionStore.IsDetectionDesired(ctx, recordingID)
	if err != nil {
		return fmt.Errorf("checking desired CM detection for recording %d: %w", recordingID, err)
	}
	if !desired {
		return nil
	}
	durationMs, err := detectionStore.GetRecordingDuration(ctx, recordingID)
	if err != nil {
		return fmt.Errorf("getting recording %d duration for CM detection: %w", recordingID, err)
	}
	if enqueuer == nil {
		return fmt.Errorf("inserting CM detection for recording %d: %w", recordingID, errors.New("cmdetect: job enqueuer is nil"))
	}
	if _, err := enqueuer.Enqueue(ctx, jobs.CMDetectJobArgs{
		Store:       storeName,
		RecordingID: recordingID, RecordingDurationMs: durationMs,
	}); err != nil {
		return fmt.Errorf("inserting CM detection for recording %d: %w", recordingID, err)
	}
	return nil
}

// enqueueIngestFollowups はコミット済み ingest の encode / thumbnail 対象 reconcile と
// mirakc record の削除を行う。補助処理の失敗はログに記録して本処理を成功扱いにする。
//
// encode 投入は対象録画を絞った reconcile。判定は定期パスと同じ query を使う。
//
// thumbnail 投入も対象録画を絞った reconcile で、poster・再選択・seek_tiles を
// 定期パスと同じ query で判定する。
// 原本の検査もヒント。候補の真実は periodic reconcile が DB から取り直す。
// すべて best-effort で、投入失敗はログに残して ingest の成否には影響させない。
func (w *IngestWorker) enqueueIngestFollowups(ctx context.Context, client *mirakc.Client, recordID string, recordingID int64, log *slog.Logger) {
	enqueueEncodeReconcileHint(ctx, w.Enqueuer, recordingID)
	if enqueueErr := enqueueCMDetectionIfNeeded(ctx, w.CMDetectionStore, w.Enqueuer, recordingID, w.Mount.Name); enqueueErr != nil {
		log.Error("ingest: failed to enqueue CM detection job", "recording_id", recordingID, "err", enqueueErr)
	}
	var thumbErr error
	if w.Enqueuer == nil {
		thumbErr = errors.New("ingest: job enqueuer is nil")
	} else {
		_, thumbErr = w.Enqueuer.Enqueue(ctx, jobs.ThumbnailReconcileArgs{RecordingID: recordingID})
	}
	if thumbErr != nil {
		log.Error("ingest: failed to enqueue thumbnail reconcile", "recording_id", recordingID, "err", thumbErr)
	}
	if enqueueErr := inspection.EnqueueScan(ctx, w.Enqueuer, recordingID, w.Mount.Name); enqueueErr != nil {
		log.Error("ingest: failed to enqueue original inspection", "recording_id", recordingID, "err", enqueueErr)
	}
	if _, err := client.DeleteRecord(ctx, recordID, true); err != nil {
		log.Error("ingest: failed to delete edge record (committed OK)", "err", err)
	}
}

// hasOriginalMediaAsset は recordingID に対する kind='original' の media_asset
// 行が既に存在するかを返す。ingest の冪等性チェックに使う（Work 参照）。
func (w *IngestWorker) hasOriginalMediaAsset(ctx context.Context, recordingID int64) (bool, error) {
	has, err := w.Precheck.HasOriginalMediaAsset(ctx, recordingID)
	if err != nil {
		return false, fmt.Errorf("querying media_assets: %w", err)
	}
	return has, nil
}

// checkRelPathConflict は relPath を既に使っている、まだ削除されていない
// （state <> 'deleted'。'active' に限らず、削除処理中の 'deleting' も含む）
// media_asset があれば、その recording_id を返す（無ければ 0, nil）。これは
// 転送前の安価なヒントであり、同時 ingest の決着ではない。採用の根拠は commit
// 内の media_asset_copies INSERT と全体一意索引である。
//
// canonical 孤児は自動で unlink しない。この関数は転送前の安価なヒントであり、
// ingest 同士の決着は commit の media_asset_copies INSERT と全体一意索引に任せる。
// ここを一意性の最終判定に使わない。
//
// WHERE state <> 'deleted' は live owner の事前確認だけに使う。tombstone はここでは
// 返さないが、commit の全体一意索引が削除済みパスの再利用を拒む
// (TestMediaAssetCopiesRejectNewRowAtTombstonedPath)。'deleting'（delete_reconcile の
// unlink 前後の中間状態）はまだ 'deleted' ではない --- unlink 前・unlink
// 失敗中は実ファイルが残っており、かつ resolveUnqualifiedDeletingAsset が
// ファイルの現存を確認した上でその行を active に戻しうる
// （delete_execute.go）ため、'deleting' の rel_path を ingest が上書きすると
// 「DB は active、実体は別番組」が再生産される。したがって 'deleting' も
// 'active' と同じく衝突として扱う。
func (w *IngestWorker) checkRelPathConflict(ctx context.Context, relPath string) (int64, error) {
	conflictRecordingID, err := w.Precheck.GetLiveMediaAssetRecordingID(ctx, relPath)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			return 0, nil
		}
		return 0, fmt.Errorf("querying media_assets: %w", err)
	}
	return conflictRecordingID, nil
}

// lookupIngestTarget は record_sync から転送先の recording_id と、進捗の分母に
// 使う content_length を 1 回のクエリで読む。
//
// content_length は watcher が mirakc record から観測した値（record.content.length）
// で、mirakc が返さなければ nil。分母をここから取るのは、転送中に使える唯一の
// 材料だから --- HEAD の Content-Length は転送完了後の照合（層 3）にしか取って
// おらず、ファイル stat は api ロールが読めない（不変条件 1）。nil のときは
// 進捗をバイト数だけで出し、% は出さない。
func (w *IngestWorker) lookupIngestTarget(ctx context.Context, args jobs.IngestJobArgs) (recordingID int64, expectedBytes *int64, err error) {
	row, err := w.RecordTarget.GetRecordSyncIngestTarget(ctx, args.Site, args.RecordID)
	if err != nil {
		return 0, nil, fmt.Errorf("querying record_sync: %w", err)
	}
	if row.RecordingID == nil {
		return 0, nil, fmt.Errorf("record_sync (%s, %s) has no recording_id", args.Site, args.RecordID)
	}
	return *row.RecordingID, row.ContentLength, nil
}

// determineRelPath はmirakc recordのファイル名を使い、原本の候補rel_pathを作る。
// ユーザーの contentPath ではなく、recording ごとの entropy 付きディレクトリを使う。
func (w *IngestWorker) determineRelPath(args jobs.IngestJobArgs, record *mirakc.Record) (string, error) {
	base := filepath.Base(record.Content.Path)
	if base == "." || base == ".." || base == string(os.PathSeparator) {
		return "", fmt.Errorf("mirakc record %s has no usable content filename", args.RecordID)
	}
	relPath := filepath.Join(uuid.NewString(), base)
	relPath, err := mediapath.SiteRelPath(args.Site, relPath)
	if err != nil {
		return "", fmt.Errorf("building site rel_path for mirakc record %s: %w", args.RecordID, err)
	}
	return relPath, nil
}

// commit は原本の公開プロトコルを 1 回実行する。
//
// store の 1 transaction が論理資産とコピーの行を作って (store, rel_path) を一意に予約し、
// callback で link と親ディレクトリ fsync を行ってから commit する。DB 接続が失われても
// goroutine のファイル操作は続きうるため、link は宛先を置き換えない。
// 進捗行は原本の行と同じ tx で消す。コミット = DB 行なので、原本の行が生まれる瞬間に進捗行が消え、
// 「原本があるのに取り込み中」という中間状態が読み手から見えない。
//
// 公開は fsink.PublishLink で、宛先を置き換えない。宛先に別のファイルがあるとき、
// size と SHA-256 が staged と一致すれば既存の canonical を採用して先へ進み、
// 一致しなければ fsink.ErrForeignDestination で止まる。止まったとき tx は rollback され、
// temp も canonical も変わらない。link 後の fsync / DB commit が失敗した場合も
// canonical file は消さず、temp も残す（呼び出し側が commit 成功後にだけ unlink する）。
// 次の試行は temp と canonical が同じ inode であることを見て、転送せずにこの関数だけをやり直す。
// link 前の失敗では、中身の不一致や record の cancel / fail と確定した場合だけ呼び出し側が
// staged.tempPath を消し、それ以外は次の試行へ残す。
//
// lease がゼロ値（generation が 0 以下か owner が uuid.Nil）なら、ファイルにも DB にも触らずにエラーを返す。
// store は generation 0 のとき lease を照合しないので、ここで止めないと fencing が効かない。
func (w *IngestWorker) commit(ctx context.Context, staged stagedRecording, lease writerLease) error {
	if lease.generation <= 0 || lease.owner == uuid.Nil {
		return fmt.Errorf("recording %d has no writer lease (owner %s, generation %d)", staged.recordingID, lease.owner, lease.generation)
	}
	deps := w.dependencies()
	if err := w.Mount.RequireMarker("publishing original"); err != nil {
		return err
	}
	return w.Publisher.CommitOriginal(ctx, store.CommitOriginalInput{
		RecordingID:      staged.recordingID,
		RelPath:          staged.relPath,
		SizeBytes:        staged.size,
		SHA256:           staged.sha256,
		WriterOwner:      lease.owner,
		WriterGeneration: lease.generation,
	}, w.resolveEncodePolicy, func() error {
		if err := deps.beforeFilePublication(); err != nil {
			return fmt.Errorf("preparing canonical file publication: %w", err)
		}
		if err := deps.fileOps.linkFile(staged.tempPath, staged.fullPath); err != nil {
			if !errors.Is(err, fsink.ErrForeignDestination) {
				return fmt.Errorf("linking ingest temporary file into canonical path: %w", err)
			}
			_, _, matches, checkErr := fsink.VerifyExistingFileSHA256(ctx, staged.fullPath, staged.size, staged.sha256)
			if checkErr != nil {
				return errors.Join(err, fmt.Errorf("checking existing canonical file: %w", checkErr))
			}
			if !matches {
				return fmt.Errorf("canonical path contains different bytes: %w", err)
			}
		}
		if err := deps.fileOps.syncParentDir(staged.fullPath); err != nil {
			return fmt.Errorf("syncing canonical parent directory: %w", err)
		}
		if err := deps.afterFilePublication(); err != nil {
			return fmt.Errorf("finishing canonical file publication: %w", err)
		}
		return nil
	})
}

// resolveEncodePolicy は store が読み取った予約・上書き・意図から、この録画の凍結方針を導出する純粋関数である。
// DB の読み取りと凍結の保存は CommitOriginal の tx が担い、この関数は DB に触れない。
// 方針の行は原本の行と同じ tx で書かれるので、ここで返す値が CHECK に反すると原本ごとロールバックして録画が消える。
// 書く前に、反する組み合わせを安全側へ倒す。
// 凍結する瞬間・予約を放送イベントキーで引く理由・解決に失敗しても凍結する理由・
// source 別のログレベル・クランプの判断は docs/storage/retention.md §6 にある。
func (w *IngestWorker) resolveEncodePolicy(in store.EncodePolicyInputs) (store.EncodePolicySnapshot, error) {
	recordingID := in.RecordingID
	keepOriginal := reservation.KeepOriginalAlways
	encodeProfiles := []string{}
	if in.Reservation == nil {
		// 予約が引けなくても凍結自体はスキップせず、既定値（'always' / 空）で凍結する。
		// 行の存在が「凍結済み」を意味するので、何も書かないと後続の reconcile が「未凍結」と誤認し、
		// 事後追加も「行が既にある」ことを前提にできなくなる。
		// source='rule' は予約があったのに引けなくなった場合、source='manual' は意図があったことを示す
		// snapshot なので Warn にする。source='unattributed' は予約も意図も特定できない録画で、
		// 予約が最初から無い日常的なケースなので Info に落とす。どの source でも黙って戻らない。
		// 判別できないことを、ログの欠落で埋め合わせない。
		logArgs := []any{
			"recording_id", recordingID,
			"site", in.Site,
			"network_id", in.NetworkID,
			"service_id", in.ServiceID,
			"event_id", in.EventID,
		}
		if in.Source == reservation.SourceUnattributed {
			slog.Info("encode policy: reservation not found via broadcast event key; freezing defaults", logArgs...)
		} else {
			slog.Warn("encode policy: reservation not found via broadcast event key; freezing defaults", logArgs...)
		}
	} else {
		eff, err := reservation.EffectiveOptions(in.Reservation.Base, in.Reservation.Overrides, in.Reservation.IntentAction)
		if err != nil {
			return store.EncodePolicySnapshot{}, fmt.Errorf("computing effective options for program %d: %w", in.Reservation.ProgramID, err)
		}
		if eff.KeepOriginal != nil {
			keepOriginal = *eff.KeepOriginal
		}
		if eff.EncodeProfiles != nil {
			encodeProfiles = *eff.EncodeProfiles
		}
	}

	// 入力検証を経ずに保存された JSON には不明な保持値がありうる。
	// 不明な保持値と、マージ後に desired が空になった until_encoded は、
	// 原本のコミットを CHECK 違反で失敗させず、原本を残す方へ倒す。
	switch keepOriginal {
	case reservation.KeepOriginalAlways:
	case reservation.KeepOriginalUntilEncoded:
		if len(encodeProfiles) == 0 {
			keepOriginal = reservation.KeepOriginalAlways
		}
	default:
		slog.Warn("encode policy: unknown keepOriginal; freezing as always",
			"recording_id", recordingID, "keep_original", keepOriginal)
		keepOriginal = reservation.KeepOriginalAlways
	}
	return store.EncodePolicySnapshot{
		KeepOriginal:   keepOriginal,
		EncodeProfiles: encodeProfiles,
		CMDetect:       w.CMDetect.Enabled,
	}, nil
}
