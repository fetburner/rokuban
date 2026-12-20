package storagemaint

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	promtestutil "github.com/prometheus/client_golang/prometheus/testutil"

	"github.com/fetburner/rokuban/internal/db/dbtest"
	"github.com/fetburner/rokuban/internal/jobq"
	"github.com/fetburner/rokuban/internal/jobs"
	"github.com/fetburner/rokuban/internal/mediapath"
	"github.com/fetburner/rokuban/internal/metrics"
	"github.com/fetburner/rokuban/internal/objstore"
	"github.com/fetburner/rokuban/internal/objstore/fsstore"
	"github.com/fetburner/rokuban/internal/store"
	"github.com/fetburner/rokuban/internal/store/pgstore"
	"github.com/fetburner/rokuban/internal/testutil"
)

// fakeResumableStore は fsstore を埋め込み、テストが GetFrom・CompleteUpload・AbortUpload の挙動だけを変えられるようにする。
// 埋め込みで Store / Reader / RangeReader / Resumable を全部委譲するので、worker は本物と同じ経路を通る。
type fakeResumableStore struct {
	*fsstore.Store
	getOffsets                   []int64          // GetFrom が呼ばれた offset の列
	waitAtSize                   int64            // 非ゼロなら、そのサイズまで読んだ次の Read を ctx 終了まで待たせる（TestStorageTransferWorkerRestartsAfterSourceLengthMismatch）。
	waitForChecksumUntilSliceEnd bool             // ContinueUpload の checksum mismatch を slice 終了まで保留する（同テストで使用）。
	checksumReachedSliceEnd      bool             // checksum mismatch と slice 終了が重なったことを表す（同テストで確認）。
	beforeGetFrom                func()           // GetFrom の最初に呼ぶ。テストが読みの途中で論理資産の世代を変えるのに使う。
	completeErr                  []error          // CompleteUpload が先頭から返す。nil の要素は本物の完了。尽きたら本物。
	continueErr                  []error          // ContinueUpload が成功した後に返すエラー。送信済み progress の保存を検査する。
	continueFailAfter            int64            // 非ゼロなら ContinueUpload の source をこの byte 数読んだ後に continueErr を返す。
	abortResult                  []fakeAbort      // AbortUpload が先頭から返す。尽きたら本物。
	abortCalls                   int              // AbortUpload が呼ばれた回数
	beforeAbort                  func()           // AbortUpload の最初に呼ぶ。テストが掃除の途中で締切を切るのに使う。
	afterComplete                func()           // CompleteUpload が本物で成功した後に呼ぶ。別の試行が同じコピーを先に完了した状態を作るのに使う。
	afterPut                     func(key string) // Put が本物で成功した後に key で呼ぶ。
	// lastAbortDeadline は直近の AbortUpload に渡された ctx の締切（無ければ零値）。
	lastAbortDeadline time.Time
}

type fakeAbort struct {
	gone bool
	err  error
}

func (s *fakeResumableStore) GetFrom(ctx context.Context, key string, offset int64) (io.ReadCloser, error) {
	s.getOffsets = append(s.getOffsets, offset)
	if s.beforeGetFrom != nil {
		s.beforeGetFrom()
	}
	r, err := s.Store.GetFrom(ctx, key, offset)
	if err != nil || s.waitAtSize == 0 || offset >= s.waitAtSize {
		return r, err
	}
	remaining := s.waitAtSize - offset
	return &waitAfterBytesReader{ctx: ctx, reader: r, remaining: remaining, clear: func() { s.waitAtSize = 0 }}, nil
}

type waitAfterBytesReader struct {
	ctx       context.Context
	reader    io.ReadCloser
	remaining int64
	clear     func()
}

func (r *waitAfterBytesReader) Read(p []byte) (int, error) {
	if r.remaining == 0 {
		<-r.ctx.Done()
		return 0, r.ctx.Err()
	}
	if int64(len(p)) > r.remaining {
		p = p[:r.remaining]
	}
	n, err := r.reader.Read(p)
	r.remaining -= int64(n)
	if r.remaining == 0 {
		r.clear()
	}
	return n, err
}

func (r *waitAfterBytesReader) Close() error { return r.reader.Close() }

func (s *fakeResumableStore) ContinueUpload(ctx context.Context, state []byte, src io.Reader) ([]byte, int64, error) {
	var injected error
	if len(s.continueErr) > 0 {
		injected = s.continueErr[0]
		s.continueErr = s.continueErr[1:]
		if s.continueFailAfter > 0 {
			src = &failAfterBytesReader{reader: src, remaining: s.continueFailAfter, err: injected}
		}
	}
	state, offset, err := s.Store.ContinueUpload(ctx, state, src)
	if err == nil && injected != nil {
		err = injected
	}
	if s.waitForChecksumUntilSliceEnd && errors.Is(err, objstore.ErrChecksumMismatch) {
		s.checksumReachedSliceEnd = true
		<-ctx.Done()
	}
	return state, offset, err
}

type failAfterBytesReader struct {
	reader    io.Reader
	remaining int64
	err       error
}

func (r *failAfterBytesReader) Read(p []byte) (int, error) {
	if r.remaining == 0 {
		return 0, r.err
	}
	if int64(len(p)) > r.remaining {
		p = p[:r.remaining]
	}
	n, err := r.reader.Read(p)
	r.remaining -= int64(n)
	return n, err
}

func (s *fakeResumableStore) CompleteUpload(ctx context.Context, state []byte) error {
	if len(s.completeErr) > 0 {
		err := s.completeErr[0]
		s.completeErr = s.completeErr[1:]
		if err != nil {
			return err
		}
	}
	if err := s.Store.CompleteUpload(ctx, state); err != nil {
		return err
	}
	if s.afterComplete != nil {
		s.afterComplete()
	}
	return nil
}

func (s *fakeResumableStore) Put(ctx context.Context, key string, src io.Reader, size int64, sha256 [32]byte, contentType string) error {
	if err := s.Store.Put(ctx, key, src, size, sha256, contentType); err != nil {
		return err
	}
	if s.afterPut != nil {
		s.afterPut(key)
	}
	return nil
}

func (s *fakeResumableStore) AbortUpload(ctx context.Context, state []byte) (bool, error) {
	s.abortCalls++
	s.lastAbortDeadline, _ = ctx.Deadline()
	if s.beforeAbort != nil {
		s.beforeAbort()
	}
	if len(s.abortResult) > 0 {
		r := s.abortResult[0]
		s.abortResult = s.abortResult[1:]
		return r.gone, r.err
	}
	return s.Store.AbortUpload(ctx, state)
}

// derivedResumeFixture は、slice ごとに止まる派生物の転送を 1 件用意する。
// 帯域制限 64KiB/s と 150ms の slice で、300 KB の本体が 10 回ほどの slice に分かれる。
type derivedResumeFixture struct {
	pool    *pgxpool.Pool
	roots   map[string]string
	objects map[string]objstore.Store
	worker  StorageTransferWorker
	args    jobs.StorageTransferArgs
	assetID int64
	relPath string
	content []byte
}

func newDerivedResumeFixture(t *testing.T) derivedResumeFixture {
	t.Helper()
	return newDerivedResumeFixtureWithSHA(t, true)
}

// newDerivedResumeFixtureWithSHA は、論理資産の SHA-256 を knownSHA に応じて記録するか、未計測のまま残す。
func newDerivedResumeFixtureWithSHA(t *testing.T, knownSHA bool) derivedResumeFixture {
	t.Helper()
	pool := testutil.SetupDB(t)
	roots := transferTestRoots(t, "test-store", "archive")
	recordingID := dbtest.Recording(t, pool)
	profile := "web"
	relPath := "sites/default/transfer/resumed.mp4"
	content := bytes.Repeat([]byte("derived-resume-"), 20000)
	assetID := seedEncodedOrThumbnailAsset(t, pool, roots["test-store"], recordingID, store.AssetKindEncoded, &profile, relPath, content)
	if knownSHA {
		sum := sha256.Sum256(content)
		testutil.MustExec(t, pool, "setting logical checksum", "UPDATE media_assets SET sha256 = $1 WHERE id = $2", sum[:], assetID)
	}
	cfg := transferTestConfig("archive", "archive", "test-store")
	cfg.Transfer.Bandwidth = map[string]string{"test-store": "64KiBps"}
	fingerprint, err := cfg.PolicyFingerprint()
	testutil.RequireNoError(t, err, "cfg.PolicyFingerprint")
	restore := storageTransferSlice
	storageTransferSlice = 150 * time.Millisecond
	t.Cleanup(func() { storageTransferSlice = restore })
	objects := make(map[string]objstore.Store, len(roots))
	for name, root := range roots {
		fs, err := fsstore.New(root)
		if err != nil {
			t.Fatalf("creating %s test object store: %v", name, err)
		}
		objects[name] = &fakeResumableStore{Store: fs}
	}
	return derivedResumeFixture{
		pool: pool, roots: roots, objects: objects,
		worker: StorageTransferWorker{
			Storage: pgstore.NewMediaInStore(pool, "test-store", mustStoragePolicy(t, cfg)), Config: cfg, Roots: roots,
			ObjectStores: objects, ScratchDir: t.TempDir(),
		},
		args:    jobs.StorageTransferArgs{MediaAssetID: assetID, Store: "archive", PolicyFingerprint: fingerprint},
		assetID: assetID, relPath: relPath, content: content,
	}
}

func (f derivedResumeFixture) work(t *testing.T) error {
	t.Helper()
	return f.worker.Work(context.Background(), f.args)
}

func (f derivedResumeFixture) source(t *testing.T) *fakeResumableStore {
	t.Helper()
	return f.objects["test-store"].(*fakeResumableStore)
}

func (f derivedResumeFixture) target(t *testing.T) *fakeResumableStore {
	t.Helper()
	return f.objects["archive"].(*fakeResumableStore)
}

func (f derivedResumeFixture) copyID(t *testing.T) int64 {
	t.Helper()
	return transferTestCopyID(t, f.pool, f.assetID, "archive")
}

func (f derivedResumeFixture) copyState(t *testing.T) string {
	t.Helper()
	var state string
	testutil.RequireNoError(t, f.pool.QueryRow(context.Background(), `SELECT state FROM media_asset_copies WHERE media_asset_id = $1 AND store = 'archive'`, f.assetID).Scan(&state), "reading archive copy state")
	return state
}

// stagingFiles は宛先の directory にある、置き場の staging（生成物の一時ファイル）の名前を返す。
func (f derivedResumeFixture) stagingFiles(t *testing.T) []string {
	t.Helper()
	entries, err := os.ReadDir(filepath.Dir(filepath.Join(f.roots["archive"], filepath.FromSlash(f.relPath))))
	testutil.RequireNoError(t, err, "listing destination directory")
	var names []string
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), mediapath.GeneratedAssetTempFilePrefix) {
			names = append(names, e.Name())
		}
	}
	return names
}

func (f derivedResumeFixture) abandonedCount(t *testing.T) int {
	t.Helper()
	var n int
	testutil.RequireNoError(t, f.pool.QueryRow(context.Background(), `SELECT count(*) FROM media_asset_transfer_abandoned_uploads WHERE store = 'archive'`).Scan(&n), "counting abandoned uploads")
	return n
}

func (f derivedResumeFixture) attemptCount(t *testing.T) int {
	t.Helper()
	var n int
	testutil.RequireNoError(t, f.pool.QueryRow(context.Background(), `SELECT COALESCE((SELECT attempt_count FROM media_asset_transfer_attempts WHERE copy_id = $1), 0)`, f.copyID(t)).Scan(&n), "counting transfer attempts")
	return n
}

// expireLease は、前の試行が保存せずに抜けた（lease だけが切れた）状態にする。期限は DB の now() で比べる。
func (f derivedResumeFixture) expireLease(t *testing.T) {
	t.Helper()
	testutil.MustExec(t, f.pool, "expiring transfer lease", `
UPDATE media_asset_copy_transfer_progress SET handed_off = false, lease_expires_at = now() - interval '1 minute'
WHERE copy_id = $1`, f.copyID(t))
}

// driveToEnd は Work を繰り返し、コピーが active になるまで進める。途中の snooze は slice の期限だけを許す。
func (f derivedResumeFixture) driveToEnd(t *testing.T) {
	t.Helper()
	for range 300 {
		err := f.work(t)
		if err == nil {
			if state := f.copyState(t); state != "active" {
				t.Fatalf("Work finished without error but the archive copy is %q", state)
			}
			return
		}
		requireSliceSnooze(t, err, "driving the transfer to the end")
	}
	t.Fatal("transfer did not finish in 300 Work calls")
}

// assertPublished は、宛先が論理資産と同じ内容で、コピーが active であることを確かめる。
func (f derivedResumeFixture) assertPublished(t *testing.T) {
	t.Helper()
	relPath := transferTestCopyRelPath(t, f.pool, f.assetID, "archive")
	got, err := os.ReadFile(filepath.Join(f.roots["archive"], filepath.FromSlash(relPath)))
	if err != nil || !bytes.Equal(got, f.content) {
		t.Fatalf("destination = %d bytes, %v; want the %d source bytes", len(got), err, len(f.content))
	}
	if state := f.copyState(t); state != "active" {
		t.Fatalf("archive copy state = %q, want active", state)
	}
}

// requireSliceSnooze は、err が slice の期限による snooze（遅延 0）であることを確かめる。
func requireSliceSnooze(t *testing.T, err error, what string) {
	t.Helper()
	delay, ok := jobq.SnoozeDelay(err)
	if !ok || delay != 0 {
		t.Fatalf("%s: Work returned %v; want a slice snooze with delay 0", what, err)
	}
}

// withoutSliceDeadline は、fixture が縮めた slice の期限を、テストの間には来ない長さ（1 分）にする。
// 送信の失敗で止まる経路を見るテストは、失敗を返した後に slice の期限が過ぎると slice の snooze（0 秒）になる。
// 混んだ実行機でも結果が実時間に左右されないよう、そうしたテストはこれを呼ぶ（#2663）。
// slice の期限で止まる経路は TestStorageTransferWorkerResumesDerivedUploadAcrossSlices が見る。
func withoutSliceDeadline(t *testing.T) {
	t.Helper()
	restore := storageTransferSlice
	storageTransferSlice = time.Minute
	t.Cleanup(func() { storageTransferSlice = restore })
}

// TestStorageTransferWorkerResumesDerivedUploadAcrossSlices は、SHA-256 が既知の派生物が slice の期限で止まるたびに
// 進捗と送信状態を保存し、次の Work が保存された offset から転送元を読み直して完了することを確かめる。
func TestStorageTransferWorkerResumesDerivedUploadAcrossSlices(t *testing.T) {
	f := newDerivedResumeFixture(t)
	snoozes := 0
	for range 300 {
		err := f.work(t)
		if err == nil {
			break
		}
		requireSliceSnooze(t, err, "slice")
		snoozes++
		var handedOff bool
		var offset int64
		var uploadStore *string
		var uploadState []byte
		if err := f.pool.QueryRow(context.Background(), `
SELECT handed_off, offset_bytes, upload_store, upload_state FROM media_asset_copy_transfer_progress WHERE copy_id = $1`, f.copyID(t)).Scan(&handedOff, &offset, &uploadStore, &uploadState); err != nil {
			t.Fatalf("reading saved progress after a slice: %v", err)
		}
		// slice がサイズ境界で終わると offset == size で保存される（TestStorageTransferWorkerRestartsAfterSourceLengthMismatch がその状態を作る）。
		if !handedOff || offset <= 0 || offset > int64(len(f.content)) || uploadStore == nil || *uploadStore != "archive" || len(uploadState) == 0 {
			t.Fatalf("saved progress after slice %d = handed_off %t offset %d upload store %v upload state %d bytes; want a handed-off upload with 0 < offset <= %d",
				snoozes, handedOff, offset, uploadStore, len(uploadState), len(f.content))
		}
	}
	if snoozes < 2 {
		t.Fatalf("transfer finished after %d snoozes; want the slice limit to split it", snoozes)
	}
	f.assertPublished(t)
	// 最後の Work を含め、Work ごとに転送元を 1 回開く。2 回目以降は先頭から読み直さない。
	offsets := f.source(t).getOffsets
	if len(offsets) != snoozes+1 {
		t.Fatalf("source opened %d times for %d snoozes, want one open per Work: %v", len(offsets), snoozes, offsets)
	}
	if offsets[0] != 0 {
		t.Fatalf("first source read offset = %d, want 0", offsets[0])
	}
	for _, off := range offsets[1:] {
		if off == 0 {
			t.Fatalf("a resumed slice re-read the source from 0: %v", offsets)
		}
	}
}

// TestStorageTransferWorkerRestartsDerivedUploadAfterUncleanHandoff は、保存せずに lease だけが切れた試行の後は
// 新しいアップロードから送り直し、古い送信状態を掃除待ちに移して、次の Work の掃除で staging と行を消すことを確かめる。
func TestStorageTransferWorkerRestartsDerivedUploadAfterUncleanHandoff(t *testing.T) {
	f := newDerivedResumeFixture(t)
	requireSliceSnooze(t, f.work(t), "first slice")
	before := f.stagingFiles(t)
	if len(before) != 1 {
		t.Fatalf("staging files after the first slice = %v, want exactly one", before)
	}
	f.expireLease(t)

	mark := len(f.source(t).getOffsets)
	requireSliceSnooze(t, f.work(t), "attempt after the lease expired")
	if offsets := f.source(t).getOffsets[mark:]; len(offsets) == 0 || offsets[0] != 0 {
		t.Fatalf("attempt after an unclean handoff read the source from %v; want a fresh upload from 0", offsets)
	}
	if n := f.abandonedCount(t); n != 1 {
		t.Fatalf("abandoned uploads after the new attempt started = %d, want the old upload alone (1)", n)
	}
	if !slices.Contains(f.stagingFiles(t), before[0]) {
		t.Fatalf("the old staging %q was removed before the cleanup ran", before[0])
	}

	// 次の Work は掃除を先に行うので、古い staging と掃除待ちの行が消える。
	requireSliceSnooze(t, f.work(t), "next attempt, which runs the cleanup")
	if slices.Contains(f.stagingFiles(t), before[0]) {
		t.Fatalf("the old staging %q survived the cleanup", before[0])
	}
	if n := f.abandonedCount(t); n != 0 {
		t.Fatalf("abandoned uploads after the cleanup = %d, want 0", n)
	}
	f.driveToEnd(t)
	f.assertPublished(t)
}

// TestStorageTransferWorkerRestartsDerivedUploadWhenCompleteIsInvalid は、完了が ErrUploadInvalid（S3 の InvalidPart 相当）を
// 返したら、その試行は失敗として数え、次の試行は新しいアップロードから送り直すことを確かめる。
func TestStorageTransferWorkerRestartsDerivedUploadWhenCompleteIsInvalid(t *testing.T) {
	f := newDerivedResumeFixture(t)
	f.target(t).completeErr = []error{objstore.ErrUploadInvalid}
	failures := 0
	checkAbandoned := false
	for range 300 {
		err := f.work(t)
		if checkAbandoned {
			checkAbandoned = false
			// 失敗の次の試行は新しいアップロードを始め、失敗した送信状態は掃除待ちに移っている。
			if n := f.abandonedCount(t); n != 1 {
				t.Fatalf("abandoned uploads after the attempt that follows the failure = %d, want 1", n)
			}
		}
		if err != nil {
			requireSliceSnooze(t, err, "slice")
			continue
		}
		if f.copyState(t) == "active" {
			break
		}
		failures++
		if failures > 1 {
			t.Fatalf("completion failed %d times; want only the injected ErrUploadInvalid", failures)
		}
		if n := f.attemptCount(t); n != 1 {
			t.Fatalf("transfer attempts after the invalid completion = %d, want 1", n)
		}
		checkAbandoned = true
	}
	if failures != 1 {
		t.Fatalf("invalid completions = %d, want 1", failures)
	}
	f.assertPublished(t)
}

// TestStorageTransferWorkerDoesNotCountStoreUnavailableFailures は置き場の一時的な受け付け拒否を 10 回、資格情報失敗を 1 回受けても
// 試行を数えず、各失敗後に保存した offset から次の Work が送信を続けることを確かめる。
func TestStorageTransferWorkerDoesNotCountStoreUnavailableFailures(t *testing.T) {
	f := newDerivedResumeFixture(t)
	withoutSliceDeadline(t)
	temporarilyUnavailableBefore := promtestutil.ToFloat64(metrics.StorageTransferDeferredFailures.WithLabelValues("temporarily_unavailable"))
	credentialsBefore := promtestutil.ToFloat64(metrics.StorageTransferDeferredFailures.WithLabelValues("credentials"))
	// 部分送信で失敗させ、次の Work が進んだ offset から続ける経路を通す。
	f.worker.Config.Transfer.Bandwidth = nil
	f.target(t).continueFailAfter = 10 * 1024
	for range 10 {
		f.target(t).continueErr = append(f.target(t).continueErr, errors.Join(objstore.ErrTemporarilyUnavailable, errors.New("S3 SlowDown")))
	}
	f.target(t).continueErr = append(f.target(t).continueErr, errors.Join(objstore.ErrCredentials, errors.New("expired credentials")))
	for attempt := 0; attempt < 11; attempt++ {
		err := f.work(t)
		delay, ok := jobq.SnoozeDelay(err)
		if !ok || delay != 5*time.Minute {
			t.Fatalf("Work after an uncounted store failure = %v, want a 5 minute snooze", err)
		}
		wantTemporarilyUnavailable := float64(attempt + 1)
		wantCredentials := float64(0)
		if attempt == 10 {
			wantTemporarilyUnavailable = 10
			wantCredentials = 1
		}
		if got := promtestutil.ToFloat64(metrics.StorageTransferDeferredFailures.WithLabelValues("temporarily_unavailable")) - temporarilyUnavailableBefore; got != wantTemporarilyUnavailable {
			t.Fatalf("temporarily_unavailable deferred failures after uncounted failure %d = %v, want %v", attempt+1, got, wantTemporarilyUnavailable)
		}
		if got := promtestutil.ToFloat64(metrics.StorageTransferDeferredFailures.WithLabelValues("credentials")) - credentialsBefore; got != wantCredentials {
			t.Fatalf("credentials deferred failures after uncounted failure %d = %v, want %v", attempt+1, got, wantCredentials)
		}
		if n := f.attemptCount(t); n != 0 {
			t.Fatalf("transfer attempts after uncounted failure %d = %d, want 0", attempt+1, n)
		}
		var handedOff bool
		var offset int64
		testutil.RequireNoError(t, f.pool.QueryRow(context.Background(), `
SELECT handed_off, offset_bytes FROM media_asset_copy_transfer_progress WHERE copy_id = $1`, f.copyID(t)).Scan(&handedOff, &offset), "reading handed-off progress")
		wantOffset := int64(attempt+1) * f.target(t).continueFailAfter
		if !handedOff || offset != wantOffset {
			t.Fatalf("saved progress after uncounted failure = handed_off %t offset %d, want true and %d", handedOff, offset, wantOffset)
		}
	}
	if offsets := f.source(t).getOffsets; len(offsets) != 11 || offsets[0] != 0 {
		t.Fatalf("source offsets across 11 rejected uploads = %v, want 11 reads starting at 0", offsets)
	} else {
		for i, offset := range offsets[1:] {
			wantOffset := int64(i+1) * f.target(t).continueFailAfter
			if offset != wantOffset {
				t.Fatalf("source offset on resumed Work %d = %d, want %d", i+2, offset, wantOffset)
			}
		}
	}
	// 試行回数が 0 の資産は、上限 10 による exhaustion の対象にならず転送候補のままである。
	if state := f.copyState(t); state != "pending" {
		t.Fatalf("copy state after 11 uncounted failures = %q, want pending", state)
	}
	candidates, _, err := f.worker.Storage.CountMediaAssetTransferCandidates(context.Background(), 10)
	if err != nil || candidates != 1 {
		t.Fatalf("transfer candidates after 11 uncounted failures = %d, %v; want 1", candidates, err)
	}
	if err := f.work(t); err != nil {
		t.Fatalf("final Work after the store recovered: %v", err)
	}
	f.assertPublished(t)
}

// TestStorageTransferWorkerCountsUnclassifiedStoreFailures は一時受け付け拒否に分類されない送信失敗が従来どおり
// 1 回の試行として記録されることを確かめる。
func TestStorageTransferWorkerCountsUnclassifiedStoreFailures(t *testing.T) {
	f := newDerivedResumeFixture(t)
	withoutSliceDeadline(t)
	temporarilyUnavailableBefore := promtestutil.ToFloat64(metrics.StorageTransferDeferredFailures.WithLabelValues("temporarily_unavailable"))
	credentialsBefore := promtestutil.ToFloat64(metrics.StorageTransferDeferredFailures.WithLabelValues("credentials"))
	f.worker.Config.Transfer.Bandwidth = nil
	f.target(t).continueErr = []error{errors.New("unexpected S3 failure")}
	err := f.work(t)
	if err != nil {
		t.Fatalf("Work after unclassified failure = %v, want the recorded copy failure to return normally", err)
	}
	if n := f.attemptCount(t); n != 1 {
		t.Fatalf("transfer attempts after unclassified failure = %d, want 1", n)
	}
	if got := promtestutil.ToFloat64(metrics.StorageTransferDeferredFailures.WithLabelValues("temporarily_unavailable")) - temporarilyUnavailableBefore; got != 0 {
		t.Fatalf("temporarily_unavailable deferred failures after counted failure = %v, want 0", got)
	}
	if got := promtestutil.ToFloat64(metrics.StorageTransferDeferredFailures.WithLabelValues("credentials")) - credentialsBefore; got != 0 {
		t.Fatalf("credentials deferred failures after counted failure = %v, want 0", got)
	}
}

// TestStorageTransferWorkerKeepsAbandonedUploadUntilStoreReportsGone は、掃除の Abort が「まだ残っている」を返す間は
// 掃除待ちの行を残し、Abort がエラーでも転送ジョブは失敗にしないこと、gone と答えて初めて行を消すことを確かめる。
func TestStorageTransferWorkerKeepsAbandonedUploadUntilStoreReportsGone(t *testing.T) {
	f := newDerivedResumeFixture(t)
	requireSliceSnooze(t, f.work(t), "first slice")
	first := f.stagingFiles(t)
	if len(first) != 1 {
		t.Fatalf("staging files after the first slice = %v, want exactly one", first)
	}
	f.expireLease(t)
	requireSliceSnooze(t, f.work(t), "attempt that abandons the first upload")
	if n := f.abandonedCount(t); n != 1 {
		t.Fatalf("abandoned uploads = %d, want the first upload (1)", n)
	}
	if got := f.stagingFiles(t); len(got) != 2 || !slices.Contains(got, first[0]) {
		t.Fatalf("staging files = %v, want the abandoned upload %q and the current one", got, first[0])
	}
	// Abort の 1 回目は「まだ残っている」、2 回目はエラー、3 回目以降は本物（gone）。
	f.target(t).abortResult = []fakeAbort{{gone: false}, {err: errors.New("store unavailable")}}

	requireSliceSnooze(t, f.work(t), "cleanup reports the upload still present")
	if n := f.abandonedCount(t); n != 1 {
		t.Fatalf("abandoned uploads after a not-gone answer = %d, want the row kept (1)", n)
	}
	requireSliceSnooze(t, f.work(t), "cleanup fails with an error; the transfer job must not fail")
	if n := f.abandonedCount(t); n != 1 {
		t.Fatalf("abandoned uploads after an Abort error = %d, want the row kept (1)", n)
	}
	requireSliceSnooze(t, f.work(t), "cleanup reports gone")
	if n := f.abandonedCount(t); n != 0 {
		t.Fatalf("abandoned uploads after gone = %d, want 0", n)
	}
	if slices.Contains(f.stagingFiles(t), first[0]) {
		t.Fatalf("the abandoned staging %q survived the gone answer", first[0])
	}
	f.driveToEnd(t)
	f.assertPublished(t)
}

// TestStorageTransferWorkerCleanupStopsWhenItRunsOutOfTime は、掃除の途中で締切が切れたら残りの掃除待ちの行に触れず、
// 掃除の Abort には専用の締切が掛かっていて、転送は次の Work で最後まで進むことを確かめる。
func TestStorageTransferWorkerCleanupStopsWhenItRunsOutOfTime(t *testing.T) {
	f := newDerivedResumeFixture(t)
	requireSliceSnooze(t, f.work(t), "first slice")
	// 掃除待ちの行を 2 件作る。各 Work は先頭で掃除をするので、1 件目は次の Work の掃除で「まだ残っている」と答えさせる。
	f.target(t).abortResult = []fakeAbort{{gone: false}}
	for range 2 {
		f.expireLease(t)
		requireSliceSnooze(t, f.work(t), "attempt that abandons the previous upload")
	}
	if n := f.abandonedCount(t); n != 2 {
		t.Fatalf("abandoned uploads = %d, want 2 before the cleanup", n)
	}

	// 1 件目の Abort の途中で締切を切る。Abort は「まだ残っている」を返すので、行は消えない。
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	target := f.target(t)
	target.abortResult = []fakeAbort{{gone: false}}
	target.beforeAbort = cancel
	target.abortCalls = 0
	f.worker.abortAbandonedUploads(ctx, "archive")

	if target.abortCalls != 1 {
		t.Fatalf("AbortUpload calls after the deadline ran out = %d, want 1 (the rest must wait for the next Work)", target.abortCalls)
	}
	if n := f.abandonedCount(t); n != 2 {
		t.Fatalf("abandoned uploads = %d, want both rows kept (2)", n)
	}
	// 掃除の Abort には締切が掛かる（Work の締切を食わないための上限）。
	if left := time.Until(target.lastAbortDeadline); target.lastAbortDeadline.IsZero() || left <= 0 || left > abandonedUploadCleanupTimeout {
		t.Fatalf("cleanup Abort deadline = %v (%v from now), want a deadline within %v", target.lastAbortDeadline, left, abandonedUploadCleanupTimeout)
	}

	// 転送は止まらず、次の Work で掃除を終えて完了する。
	f.driveToEnd(t)
	f.assertPublished(t)
	// 掃除は Work の先頭で行う。完了した後の Work でも残りが片付くことを確かめる。
	if err := f.work(t); err != nil {
		t.Fatalf("Work after the transfer finished = %v, want nil", err)
	}
	if n := f.abandonedCount(t); n != 0 {
		t.Fatalf("abandoned uploads after the next Work = %d, want 0", n)
	}
}

// uploadStateOf は copyID の進捗行に保存された送信状態を返す。行が無いか未保存なら nil。
func uploadStateOf(t *testing.T, f derivedResumeFixture) []byte {
	t.Helper()
	var state []byte
	if err := f.pool.QueryRow(context.Background(), `SELECT upload_state FROM media_asset_copy_transfer_progress WHERE copy_id = $1`, f.copyID(t)).Scan(&state); err != nil && !errors.Is(err, pgx.ErrNoRows) {
		t.Fatalf("reading saved upload state: %v", err)
	}
	return state
}

// TestStorageTransferWorkerRestartsAfterSourceLengthMismatch は、転送元が宣言より長くなって送信が ErrChecksumMismatch になったとき、
// ずれた転送元のバイトを含む送信状態を保存せず、次の試行が新しいアップロード（新しい staging）から始まることを確かめる。
// 送った slice の区切りで止まる場合は、保存された状態から続くこと（TestStorageTransferWorkerResumesDerivedUploadAcrossSlices）と対になる。
// サイズ境界での slice 終了と、不一致の検出と slice 終了の重なりを決定的に作る。
func TestStorageTransferWorkerRestartsAfterSourceLengthMismatch(t *testing.T) {
	f := newDerivedResumeFixture(t)
	requireSliceSnooze(t, f.work(t), "first slice")
	firstStaging := f.stagingFiles(t)
	if len(firstStaging) != 1 {
		t.Fatalf("staging files after the first slice = %v, want exactly one", firstStaging)
	}

	// 宣言より 1 バイト長い転送元にする。送信は宣言の長さを超えたところで ErrChecksumMismatch になる。
	sourcePath := filepath.Join(f.roots["test-store"], filepath.FromSlash(f.relPath))
	testutil.RequireNoError(t, os.WriteFile(sourcePath, append(bytes.Clone(f.content), '!'), 0o644), "lengthening the source")
	// 決定的に slice をサイズ境界で止める。期待サイズ分を読んだ直後の次の Read を
	// slice ctx の終了まで待たせ、追加バイトの検査より先に進捗が保存される経路を作る。
	f.source(t).waitAtSize = int64(len(f.content))
	f.target(t).waitForChecksumUntilSliceEnd = true
	var prev []byte
	var err error
	for range 300 {
		prev = uploadStateOf(t, f)
		err = f.work(t)
		if f.target(t).checksumReachedSliceEnd {
			if _, snooze := jobq.SnoozeDelay(err); snooze {
				t.Fatal("Work snoozed after ContinueUpload reported ErrChecksumMismatch at the slice deadline")
			}
		}
		if _, snooze := jobq.SnoozeDelay(err); !snooze {
			break
		}
	}
	if !f.target(t).checksumReachedSliceEnd {
		t.Fatal("failed to create the overlap between source mismatch detection and slice end")
	}
	if err != nil {
		t.Fatalf("mismatched attempt = %v, want nil after recording the failure", err)
	}
	if n, last := transferAttemptCount(t, f.pool, f.copyID(t)); n != 1 || !strings.Contains(last, "derived source mismatch") {
		t.Fatalf("recorded failure = (%d, %q), want one derived source mismatch", n, last)
	}
	if after := uploadStateOf(t, f); !bytes.Equal(after, prev) {
		t.Fatal("the mismatched attempt saved its upload state; want the last clean state kept")
	}
	if row, ok := readProgressRow(t, f.pool, f.copyID(t)); ok && row.handedOff {
		t.Fatal("the mismatched attempt left the progress handed off; want the lease released without a save")
	}

	// 転送元を正しい長さに戻す。次の試行は保存された状態から続かず、新しいアップロードを始める。
	testutil.RequireNoError(t, os.WriteFile(sourcePath, f.content, 0o644), "restoring the source")
	requireSliceSnooze(t, f.work(t), "next attempt")
	if after := uploadStateOf(t, f); bytes.Equal(after, prev) {
		t.Fatal("the next attempt continued the previous upload state; want a new upload")
	}
	if n := f.abandonedCount(t); n != 1 {
		t.Fatalf("abandoned uploads after the next attempt = %d, want the previous upload (1)", n)
	}
	if got := f.stagingFiles(t); len(got) != 2 || !slices.Contains(got, firstStaging[0]) {
		t.Fatalf("staging files = %v, want the previous upload %q and the new one", got, firstStaging[0])
	}
	f.driveToEnd(t)
	f.assertPublished(t)
}

// markFailStore は StorageTransfer を包み、fail に当たる relPath の所有記録だけをエラーにする。
type markFailStore struct {
	store.StorageTransfer
	fail func(relPath string) bool
}

func (s markFailStore) MarkMediaAssetTransferObjectOwned(ctx context.Context, copyID int64, storeName, relPath string) (store.TransferObjectOwnership, error) {
	if s.fail(relPath) {
		return 0, errors.New("injected ownership record failure")
	}
	return s.StorageTransfer.MarkMediaAssetTransferObjectOwned(ctx, copyID, storeName, relPath)
}

// driveToDone は Work を繰り返し、slice の snooze を越えて Work が nil を返すまで進める。コピーの状態は見ない。
func (f derivedResumeFixture) driveToDone(t *testing.T) {
	t.Helper()
	for range 300 {
		err := f.work(t)
		if err == nil {
			return
		}
		requireSliceSnooze(t, err, "driving the transfer to the end")
	}
	t.Fatal("transfer did not finish in 300 Work calls")
}

// copyRelPath は、宛先コピーの rel_path（今回のアップロードのキー）を返す。
func (f derivedResumeFixture) copyRelPath(t *testing.T) string {
	t.Helper()
	var relPath string
	testutil.RequireNoError(t, f.pool.QueryRow(context.Background(), `SELECT rel_path FROM media_asset_copies WHERE id = $1`, f.copyID(t)).Scan(&relPath), "reading copy rel_path")
	return relPath
}

// subtitleRelPath は、宛先コピーの字幕 sidecar の key を返す。
func (f derivedResumeFixture) subtitleRelPath(t *testing.T) string {
	t.Helper()
	sub, err := mediapath.SubtitleSibling(f.copyRelPath(t))
	testutil.RequireNoError(t, err, "mediapath.SubtitleSibling")
	return sub
}

// writeSourceSubtitle は、転送元の本体の隣に字幕 sidecar を置く。
func (f derivedResumeFixture) writeSourceSubtitle(t *testing.T, captions []byte) {
	t.Helper()
	sub, err := mediapath.SubtitleSibling(f.relPath)
	testutil.RequireNoError(t, err, "mediapath.SubtitleSibling")
	testutil.RequireNoError(t, os.WriteFile(filepath.Join(f.roots["test-store"], filepath.FromSlash(sub)), captions, 0o644), "writing source subtitle")
}

// TestStorageTransferWorkerKeepsDerivedMainWhenAnotherAttemptActivatedCopy は、遅れて再開した試行が
// 所有記録の時点でコピーが別の試行に active にされていたら、公開済みの本体のキーを消さないことを確かめる。
func TestStorageTransferWorkerKeepsDerivedMainWhenAnotherAttemptActivatedCopy(t *testing.T) {
	f := newDerivedResumeFixture(t)
	f.target(t).afterComplete = func() {
		if _, err := f.pool.Exec(context.Background(), `UPDATE media_asset_copies SET state = 'active' WHERE id = $1`, f.copyID(t)); err != nil {
			t.Errorf("activating copy as another attempt: %v", err)
		}
	}
	f.driveToDone(t)
	got, err := os.ReadFile(filepath.Join(f.roots["archive"], filepath.FromSlash(f.copyRelPath(t))))
	if err != nil || !bytes.Equal(got, f.content) {
		t.Fatalf("destination = %d bytes, %v; want the %d published bytes kept", len(got), err, len(f.content))
	}
	if state := f.copyState(t); state != "active" {
		t.Fatalf("archive copy state = %q, want active", state)
	}
}

// TestStorageTransferWorkerRemovesDerivedMainWhenCopyRetiredBeforeOwnership は、所有記録の時点でコピーが
// deleted なら、遅れて再開した試行が今回公開した本体のキーを消すことを確かめる（上の試験の逆方向）。
func TestStorageTransferWorkerRemovesDerivedMainWhenCopyRetiredBeforeOwnership(t *testing.T) {
	f := newDerivedResumeFixture(t)
	f.target(t).afterComplete = func() {
		if _, err := f.pool.Exec(context.Background(), `UPDATE media_asset_copies SET state = 'deleted', deleted_at = now() WHERE id = $1`, f.copyID(t)); err != nil {
			t.Errorf("retiring copy: %v", err)
		}
	}
	f.driveToDone(t)
	if _, err := os.Stat(filepath.Join(f.roots["archive"], filepath.FromSlash(f.copyRelPath(t)))); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("destination stat after the retired copy = %v, want removed", err)
	}
}

// TestStorageTransferWorkerKeepsDerivedMainWhenOwnershipRecordFails は、所有記録の書き込みがエラーでも本体のキーを消さず、
// 次の試行が同じ内容の本体を採用して、コピーを active にすることを確かめる。
func TestStorageTransferWorkerKeepsDerivedMainWhenOwnershipRecordFails(t *testing.T) {
	f := newDerivedResumeFixture(t)
	stub := markFailStore{StorageTransfer: f.worker.Storage, fail: func(relPath string) bool {
		return relPath == f.copyRelPath(t)
	}}
	f.worker.Storage = stub
	f.driveToDone(t)
	got, err := os.ReadFile(filepath.Join(f.roots["archive"], filepath.FromSlash(f.copyRelPath(t))))
	if err != nil || !bytes.Equal(got, f.content) {
		t.Fatalf("destination = %d bytes, %v; want the %d published bytes kept after the ownership failure", len(got), err, len(f.content))
	}
	f.worker.Storage = stub.StorageTransfer
	f.driveToEnd(t)
	f.assertPublished(t)
}

// TestStorageTransferWorkerKeepsDerivedSubtitleWhenAnotherAttemptActivatedCopy は、字幕 sidecar の所有記録の時点で
// コピーが別の試行に active にされていたら、公開済みの字幕を消さないことを確かめる。
func TestStorageTransferWorkerKeepsDerivedSubtitleWhenAnotherAttemptActivatedCopy(t *testing.T) {
	f := newDerivedResumeFixture(t)
	captions := []byte("WEBVTT\n\nderived captions\n")
	f.writeSourceSubtitle(t, captions)
	f.target(t).afterPut = func(key string) {
		if !strings.HasSuffix(key, ".vtt") {
			return
		}
		if _, err := f.pool.Exec(context.Background(), `UPDATE media_asset_copies SET state = 'active' WHERE id = $1`, f.copyID(t)); err != nil {
			t.Errorf("activating copy as another attempt: %v", err)
		}
	}
	f.driveToDone(t)
	got, err := os.ReadFile(filepath.Join(f.roots["archive"], filepath.FromSlash(f.subtitleRelPath(t))))
	if err != nil || !bytes.Equal(got, captions) {
		t.Fatalf("destination subtitle = %q, %v; want the published captions kept", got, err)
	}
	if state := f.copyState(t); state != "active" {
		t.Fatalf("archive copy state = %q, want active", state)
	}
}

// TestStorageTransferWorkerRemovesDerivedSubtitleWhenCopyRetiredBeforeOwnership は、字幕 sidecar の所有記録の時点で
// コピーが deleted なら、今回公開した字幕を消すことを確かめる（上の試験の逆方向）。
func TestStorageTransferWorkerRemovesDerivedSubtitleWhenCopyRetiredBeforeOwnership(t *testing.T) {
	f := newDerivedResumeFixture(t)
	f.writeSourceSubtitle(t, []byte("WEBVTT\n\nderived captions\n"))
	f.target(t).afterPut = func(key string) {
		if !strings.HasSuffix(key, ".vtt") {
			return
		}
		if _, err := f.pool.Exec(context.Background(), `UPDATE media_asset_copies SET state = 'deleted', deleted_at = now() WHERE id = $1`, f.copyID(t)); err != nil {
			t.Errorf("retiring copy: %v", err)
		}
	}
	f.driveToDone(t)
	if _, err := os.Stat(filepath.Join(f.roots["archive"], filepath.FromSlash(f.subtitleRelPath(t)))); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("destination subtitle stat after the retired copy = %v, want removed", err)
	}
}

// TestStorageTransferWorkerKeepsDerivedSubtitleWhenOwnershipRecordFails は、字幕 sidecar の所有記録の書き込みが
// エラーでも字幕を消さず、次の試行が同じ内容の字幕を採用して、コピーを active にすることを確かめる。
func TestStorageTransferWorkerKeepsDerivedSubtitleWhenOwnershipRecordFails(t *testing.T) {
	f := newDerivedResumeFixture(t)
	captions := []byte("WEBVTT\n\nderived captions\n")
	f.writeSourceSubtitle(t, captions)
	stub := markFailStore{StorageTransfer: f.worker.Storage, fail: func(relPath string) bool {
		return relPath == f.subtitleRelPath(t)
	}}
	f.worker.Storage = stub
	f.driveToDone(t)
	got, err := os.ReadFile(filepath.Join(f.roots["archive"], filepath.FromSlash(f.subtitleRelPath(t))))
	if err != nil || !bytes.Equal(got, captions) {
		t.Fatalf("destination subtitle = %q, %v; want the captions kept after the ownership failure", got, err)
	}
	f.worker.Storage = stub.StorageTransfer
	f.driveToEnd(t)
	f.assertPublished(t)
	got, err = os.ReadFile(filepath.Join(f.roots["archive"], filepath.FromSlash(f.subtitleRelPath(t))))
	if err != nil || !bytes.Equal(got, captions) {
		t.Fatalf("destination subtitle after the retry = %q, %v; want the captions adopted", got, err)
	}
}
