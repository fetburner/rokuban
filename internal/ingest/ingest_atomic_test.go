package ingest

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fetburner/rokuban/internal/db/dbtest"
	"github.com/fetburner/rokuban/internal/fsink"
	jobqfaketest "github.com/fetburner/rokuban/internal/jobq/jobqfake/testutil"
	"github.com/fetburner/rokuban/internal/jobs"
	"github.com/fetburner/rokuban/internal/mediapath"
	"github.com/fetburner/rokuban/internal/mirakc"
	"github.com/fetburner/rokuban/internal/mirakc/mirakctest"
	"github.com/fetburner/rokuban/internal/storagemaint"
	"github.com/fetburner/rokuban/internal/store"
	"github.com/fetburner/rokuban/internal/store/pgstore/pgstoretest"
	"github.com/fetburner/rokuban/internal/storemarker"
	"github.com/fetburner/rokuban/internal/testutil"
)

// TestIngestWorker_ConcurrentSameFilenameUsesDistinctPaths は、同じファイル名の原本を並行
// ingest しても、それぞれ別の canonical path と全バイトを保持することを確かめる。各 worker に
// 注入した公開 callback がその worker の公開で 1 回ずつ呼ばれることも確かめ、worker 間で
// 依存を共有しないことを固定する。
func TestIngestWorker_ConcurrentSameFilenameUsesDistinctPaths(t *testing.T) {
	t.Parallel()
	pool := testutil.SetupDB(t)
	mediaDir := t.TempDir()

	const contentPath = "shared/concurrent.m2ts"
	tsDataA := makeTSDataFill(0x21)
	tsDataB := makeTSDataFill(0x22)
	recordingIDA := dbtest.Recording(t, pool, func(fixtureParams *dbtest.RecordingParams) {
		fixtureParams.Site, fixtureParams.EventID = "default", 731101
	})
	recordingIDB := dbtest.Recording(t, pool, func(fixtureParams *dbtest.RecordingParams) {
		fixtureParams.Site, fixtureParams.EventID = "default", 731102
	})
	insertTestRecordSyncForSite(t, pool, "default", recordingIDA, "rec-concurrent-a", 327361024000731101)
	insertTestRecordSyncForSite(t, pool, "default", recordingIDB, "rec-concurrent-b", 327361024000731102)

	started := make(chan struct{}, 2)
	release := make(chan struct{})
	var deleteCalls atomic.Int32
	srvA := newConcurrentIngestServer(t, tsDataA, contentPath, started, release, &deleteCalls)
	srvB := newConcurrentIngestServer(t, tsDataB, contentPath, started, release, &deleteCalls)

	wA := &IngestWorker{
		Publisher:     pgstoretest.Media(pool),
		MirakcClients: singleSiteClients("default", mirakc.NewClient(srvA.URL, nil)),
		Config:        Config{StallTimeout: 5 * time.Second},
		Stores: Stores{
			RecordTarget: pgstoretest.Recordings(pool),
			Precheck:     pgstoretest.Media(pool),
		},
		Mount: storemarker.MountedStore{Name: "", Root: mediaDir},
	}
	var beforeACalls, beforeBCalls atomic.Int32
	wA.deps.beforeFilePublication = func() error {
		beforeACalls.Add(1)
		return nil
	}
	wB := &IngestWorker{
		Publisher:     pgstoretest.Media(pool),
		MirakcClients: singleSiteClients("default", mirakc.NewClient(srvB.URL, nil)),
		Config:        Config{StallTimeout: 5 * time.Second},
		Stores: Stores{
			RecordTarget: pgstoretest.Recordings(pool),
			Precheck:     pgstoretest.Media(pool),
		},
		Mount: storemarker.MountedStore{Name: "", Root: mediaDir},
	}
	wB.deps.beforeFilePublication = func() error {
		beforeBCalls.Add(1)
		return nil
	}
	wA.CMDetectionStore = pgstoretest.Analysis(pool)
	wB.CMDetectionStore = pgstoretest.Analysis(pool)
	jobA := jobs.IngestJobArgs{Site: "default", RecordID: "rec-concurrent-a"}
	jobB := jobs.IngestJobArgs{Site: "default", RecordID: "rec-concurrent-b"}

	type result struct {
		data        []byte
		recordID    string
		recordingID int64
		err         error
	}
	results := make(chan result, 2)
	go func() {
		results <- result{data: tsDataA, recordID: jobA.RecordID, recordingID: recordingIDA, err: jobqfaketest.RunWorkerOnce(context.Background(), wA, jobA)}
	}()
	go func() {
		results <- result{data: tsDataB, recordID: jobB.RecordID, recordingID: recordingIDB, err: jobqfaketest.RunWorkerOnce(context.Background(), wB, jobB)}
	}()

	for i := 0; i < 2; i++ {
		select {
		case <-started:
		case <-time.After(5 * time.Second):
			close(release)
			t.Fatal("did not observe both concurrent stream requests")
		}
	}
	close(release)

	resultsByRecording := make(map[int64]result, 2)
	for i := 0; i < 2; i++ {
		select {
		case got := <-results:
			if got.err != nil {
				t.Errorf("concurrent Work for %s: %v", got.recordID, got.err)
			}
			resultsByRecording[got.recordingID] = got
		case <-time.After(5 * time.Second):
			t.Fatal("concurrent ingest did not finish")
		}
	}
	if len(resultsByRecording) != 2 {
		t.Fatalf("concurrent Work results = %d recording(s), want 2", len(resultsByRecording))
	}
	if got := beforeACalls.Load(); got != 1 {
		t.Errorf("worker A publication callback calls = %d, want 1", got)
	}
	if got := beforeBCalls.Load(); got != 1 {
		t.Errorf("worker B publication callback calls = %d, want 1", got)
	}
	if got := deleteCalls.Load(); got != 2 {
		t.Errorf("DeleteRecord calls = %d, want one for each committed recording", got)
	}

	paths := make(map[int64]string, 2)
	for _, recordingID := range []int64{recordingIDA, recordingIDB} {
		result := resultsByRecording[recordingID]
		relPath := ingestTestCommittedRelPath(t, pool, recordingID)
		assertIngestRelPath(t, relPath, "default", "concurrent.m2ts")
		paths[recordingID] = relPath
		got, err := os.ReadFile(filepath.Join(mediaDir, filepath.FromSlash(relPath)))
		if err != nil {
			t.Fatalf("reading committed file for %s: %v", result.recordID, err)
		}
		if !bytes.Equal(got, result.data) {
			t.Errorf("committed file for %s differs from its input bytes", result.recordID)
		}
	}
	if paths[recordingIDA] == paths[recordingIDB] {
		t.Fatalf("concurrent recordings share rel_path %q", paths[recordingIDA])
	}
	assertNoIngestTempFiles(t, mediaDir)
}

func newConcurrentIngestServer(t *testing.T, tsData []byte, contentPath string, started chan<- struct{}, release <-chan struct{}, deleteCalls *atomic.Int32) *httptest.Server {
	t.Helper()
	// 追従ループは 1 回の Work で /stream を複数回叩く（差分 + finished 後の
	// drain）。ゲートは最初の 1 回だけに掛ける --- 毎回掛けると release 前に
	// 2 回目の要求が自身を待ってデッドロックする。
	var gate sync.Once
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/stream"):
			gate.Do(func() {
				started <- struct{}{}
				<-release
			})
			mirakctest.WriteRecordStream(w, r, tsData)
		case r.Method == http.MethodHead && strings.HasSuffix(r.URL.Path, "/stream"):
			w.Header().Set("Content-Length", fmt.Sprintf("%d", len(tsData)))
			w.WriteHeader(http.StatusOK)
		case r.Method == http.MethodGet && strings.Contains(r.URL.Path, "/records/"):
			record := mirakc.Record{
				Recording: mirakc.RecordInfo{Status: "finished", Options: mirakc.Options{ContentPath: strPtr(contentPath)}},
				Content:   mirakc.ContentInfo{Path: "/recording/" + contentPath, Sha256: strPtr(sha256Hex(tsData))},
			}
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusOK)
			_ = json.NewEncoder(w).Encode(record)
		case r.Method == http.MethodDelete:
			deleteCalls.Add(1)
			result := mirakc.RecordRemovalResult{RecordRemoved: true, ContentRemoved: true}
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusOK)
			_ = json.NewEncoder(w).Encode(result)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	return srv
}

// TestIngestWorker_CanonicalOrphanSurvivesPublishCallbackFailure は、link 後の
// publish callback を失敗させる。停止中も失敗後も削除 reconcile が canonical の
// 内容を保持し、失敗後はエイジング済みの孤児記録も残ることを確認する。
func TestIngestWorker_CanonicalOrphanSurvivesPublishCallbackFailure(t *testing.T) {
	runCanonicalOrphanSurvives(t, "sites/default/lock/callback-failure.m2ts", true,
		func(t *testing.T, _ *pgxpool.Pool, w *IngestWorker, paused func(), wait <-chan struct{}) {
			w.deps.afterFilePublication = func() error {
				paused()
				<-wait
				return errors.New("injected publication callback failure")
			}
		})
}

// TestIngestWorker_CanonicalOrphanSurvivesDBDisconnect は、link の前に DB セッションを
// 切断する。停止中の削除 reconcile を挟んでも link でき、commit の失敗後に
// エイジングした canonical 孤児の内容と追跡記録が削除 reconcile 後も残ることを確認する。
func TestIngestWorker_CanonicalOrphanSurvivesDBDisconnect(t *testing.T) {
	runCanonicalOrphanSurvives(t, "sites/default/lock/db-disconnect.m2ts", false,
		func(t *testing.T, pool *pgxpool.Pool, w *IngestWorker, paused func(), wait <-chan struct{}) {
			w.deps.beforeFilePublication = func() error {
				testutil.TerminateOpenTransactions(t, pool)
				paused()
				<-wait
				return nil
			}
		})
}

// runCanonicalOrphanSurvives は、公開の停止中と、commit 失敗で残った canonical が
// 孤児としてエイジングした後に削除 reconcile を実行する。link 済みなら canonical の
// 内容を確認し、失敗後はエイジング済みの孤児記録が残ることも確認する。
// install は公開関数の途中に止める hook を入れ、止まったら paused を呼び、wait が閉じるまで待つ。
// linkedWhilePaused は止まっている間に canonical が既にあるかを表す。
func runCanonicalOrphanSurvives(
	t *testing.T,
	relPath string,
	linkedWhilePaused bool,
	install func(t *testing.T, pool *pgxpool.Pool, w *IngestWorker, paused func(), wait <-chan struct{}),
) {
	pool := testutil.SetupDB(t)
	if pool == nil {
		return
	}
	mediaDir := t.TempDir()
	ctx := context.Background()
	const content = "canonical bytes after the failed commit"
	fullPath := filepath.Join(mediaDir, filepath.FromSlash(relPath))
	tempPath := filepath.Join(filepath.Dir(fullPath), ".rokuban-ingest-db-disconnect")
	testutil.RequireNoError(t, os.MkdirAll(filepath.Dir(fullPath), 0o755), "creating commit directory")
	testutil.RequireNoError(t, os.WriteFile(tempPath, []byte(content), 0o644), "writing commit temp")
	recordingID := dbtest.Recording(t, pool)
	seedIngestTempForCommit(t, pool, recordingID, mediaDir, tempPath)
	lease := acquireTestWriterLease(t, pool, recordingID)

	publicationStarted := make(chan struct{})
	releasePublication := make(chan struct{})
	var releasePublicationOnce sync.Once
	release := func() { releasePublicationOnce.Do(func() { close(releasePublication) }) }
	t.Cleanup(release)
	w := &IngestWorker{Publisher: pgstoretest.Media(pool), Mount: storemarker.MountedStore{Name: "", Root: mediaDir}, Stores: Stores{Precheck: pgstoretest.Media(pool)}}
	install(t, pool, w, func() { close(publicationStarted) }, releasePublication)
	commitDone := make(chan error, 1)
	go func() {
		commitDone <- w.commit(ctx, stagedRecording{
			recordingID: recordingID,
			relPath:     relPath,
			tempPath:    tempPath,
			fullPath:    fullPath,
			size:        int64(len(content)),
		}, lease)
	}()

	waitCommit := func() error {
		t.Helper()
		select {
		case err := <-commitDone:
			return err
		case <-time.After(5 * time.Second):
			t.Fatal("commit did not finish after the publication gate was released")
			return nil
		}
	}
	select {
	case <-publicationStarted:
	case err := <-commitDone:
		release()
		t.Fatalf("commit returned before the publication hook: %v", err)
	case <-time.After(5 * time.Second):
		release()
		err := waitCommit()
		t.Fatalf("commit did not reach the publication hook (result: %v)", err)
	}

	// 停止中は既定の猶予で走らせる。作成直後の temp は孤児候補に入らない。
	cleanup := &storagemaint.DeleteReconcileWorker{DeleteReconcileStores: store.DeleteReconcileStores{MediaDelete: pgstoretest.Media(pool), RecordingPurge: pgstoretest.Recordings(pool)}, Storage: pgstoretest.Media(pool), Breakers: pgstoretest.Breakers(pool), Mount: storemarker.MountedStore{Name: "", Root: mediaDir}, StorageObjects: testStorageObjects(t, "", mediaDir),
		DerivedObjects: testFilesystemObjectStore(t, mediaDir)}
	testutil.RequireNoError(t, cleanup.Work(ctx, jobs.DeleteReconcileArgs{}), "reconciling while publication is paused")
	if linkedWhilePaused {
		if got, err := os.ReadFile(fullPath); err != nil || string(got) != content {
			t.Fatalf("canonical file while publication is paused = %q, err %v; want %q", got, err, content)
		}
	} else if _, err := os.Stat(fullPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("canonical file before publication: stat error = %v, want not exist", err)
	}
	select {
	case err := <-commitDone:
		release()
		t.Fatalf("commit completed before publication gate was released: %v", err)
	default:
	}

	release()
	if err := waitCommit(); err == nil {
		t.Fatal("commit succeeded although its publication or database session failed")
	}
	got, err := os.ReadFile(fullPath)
	testutil.RequireNoError(t, err, "reading canonical file after commit failure")
	if string(got) != content {
		t.Errorf("canonical file after commit failure = %q, want %q", got, content)
	}

	// 失敗後の canonical を既定の mtime 猶予とエイジング期間を過ぎた状態にする。
	// hard link した temp の mtime も変わるが、古い孤児記録は canonical だけに与える。
	old := time.Now().Add(-30 * 24 * time.Hour)
	testutil.RequireNoError(t, os.Chtimes(fullPath, old, old), "aging canonical file after commit failure")
	testutil.MustExec(t, pool, "seeding aged canonical orphan", `
INSERT INTO orphan_files (store, rel_path, first_seen) VALUES ($1, $2, $3)`, dbtest.StoreName, relPath, old)
	// canonical 名だけでは公開状態が決まらない。失敗後もファイルと孤児記録が残ることを検査する。
	testutil.RequireNoError(t, cleanup.Work(ctx, jobs.DeleteReconcileArgs{}), "reconciling aged canonical orphan")
	if got, err := os.ReadFile(fullPath); err != nil || string(got) != content {
		t.Errorf("canonical file after reconciling aged orphan = %q, err %v; want %q", got, err, content)
	}
	var orphanCount int
	testutil.RequireNoError(t, pool.QueryRow(ctx,
		"SELECT count(*) FROM orphan_files WHERE store = $1 AND rel_path = $2", dbtest.StoreName, relPath).Scan(&orphanCount), "querying canonical orphan record after reconcile")
	if orphanCount != 1 {
		t.Errorf("canonical orphan record count after reconcile = %d, want 1", orphanCount)
	}
}

func TestIngestWorker_CommitForwardsStagedTargetAndLease(t *testing.T) {
	t.Parallel()
	pool := testutil.SetupDB(t)
	if pool == nil {
		return
	}

	ctx := context.Background()
	mediaDir := t.TempDir()
	recordingID := dbtest.Recording(t, pool)
	lease := acquireTestWriterLease(t, pool, recordingID)

	content := []byte("verified staged original")
	digest := sha256.Sum256(content)
	relPath := "sites/default/staged-target/original.m2ts"
	fullPath := filepath.Join(mediaDir, filepath.FromSlash(relPath))
	tempPath := filepath.Join(filepath.Dir(fullPath), ".rokuban-ingest-test")
	testutil.RequireNoError(t, os.MkdirAll(filepath.Dir(fullPath), 0o755), "creating staged recording directory")
	testutil.RequireNoError(t, os.WriteFile(tempPath, content, 0o600), "writing staged temp")
	tempRelPath, err := ingestTempRelPath(mediaDir, tempPath)
	testutil.RequireNoError(t, err, "building temp_rel_path for staged temp")
	seedIngestTempProgress(t, pool, recordingID, tempRelPath, 7)

	worker := &IngestWorker{Publisher: pgstoretest.Media(pool), Mount: storemarker.MountedStore{Name: "", Root: mediaDir}, Stores: Stores{Precheck: pgstoretest.Media(pool)}}
	testutil.RequireNoError(t, worker.commit(ctx, stagedRecording{
		recordingID: recordingID,
		relPath:     relPath,
		tempPath:    tempPath,
		fullPath:    fullPath,
		size:        int64(len(content)),
		sha256:      digest[:],
	}, lease), "committing staged recording")

	var gotSize, gotGeneration int64
	var gotDigest []byte
	testutil.RequireNoError(t, pool.QueryRow(ctx, `
SELECT size_bytes, sha256, ingest_generation
FROM media_assets WHERE recording_id = $1 AND kind = 'original'`, recordingID,
	).Scan(&gotSize, &gotDigest, &gotGeneration), "reading committed original metadata")
	if gotSize != int64(len(content)) || !bytes.Equal(gotDigest, digest[:]) || gotGeneration != 7 {
		t.Errorf("committed original metadata = (size %d, sha256 %x, generation %d), want (%d, %x, 7)", gotSize, gotDigest, gotGeneration, len(content), digest)
	}
	var gotRelPath, gotState string
	testutil.RequireNoError(t, pool.QueryRow(ctx, `
SELECT rel_path, state FROM media_asset_copies c
JOIN media_assets a ON a.id = c.media_asset_id
WHERE a.recording_id = $1 AND a.kind = 'original'`, recordingID,
	).Scan(&gotRelPath, &gotState), "reading committed original copy")
	if gotRelPath != relPath || gotState != "active" {
		t.Errorf("committed copy = (%q, %q), want (%q, active)", gotRelPath, gotState, relPath)
	}
	if got, err := os.ReadFile(fullPath); err != nil || !bytes.Equal(got, content) {
		t.Errorf("canonical file = (%q, %v), want staged bytes", got, err)
	}
	if !fsink.SameFile(tempPath, fullPath) {
		t.Errorf("published canonical file is not the staged temp inode")
	}
	// store は WriterGeneration > 0 のときだけ checkpoint 行を消す。残っていれば lease は store に届いていない。
	var checkpointRows int
	testutil.RequireNoError(t, pool.QueryRow(ctx,
		`SELECT count(*) FROM recording_ingest_checkpoints WHERE recording_id = $1`, recordingID,
	).Scan(&checkpointRows), "counting ingest checkpoint rows")
	if checkpointRows != 0 {
		t.Errorf("ingest checkpoint rows after commit = %d, want 0 (lease was not forwarded to the store)", checkpointRows)
	}
}

func TestIngestWorker_CommitRejectsSupersededOrMissingLease(t *testing.T) {
	t.Parallel()
	pool := testutil.SetupDB(t)
	if pool == nil {
		return
	}

	ctx := context.Background()
	mediaDir := t.TempDir()
	recordingID := dbtest.Recording(t, pool)
	content := []byte("staged bytes for the superseded writer")
	relPath := "sites/default/superseded-lease/original.m2ts"
	fullPath := filepath.Join(mediaDir, filepath.FromSlash(relPath))
	tempPath := filepath.Join(filepath.Dir(fullPath), ".rokuban-ingest-test")
	testutil.RequireNoError(t, os.MkdirAll(filepath.Dir(fullPath), 0o755), "creating staged recording directory")
	testutil.RequireNoError(t, os.WriteFile(tempPath, content, 0o600), "writing staged temp")
	seedIngestTempForCommit(t, pool, recordingID, mediaDir, tempPath)

	old := acquireTestWriterLease(t, pool, recordingID)
	testutil.MustExec(t, pool, "expiring old writer lease", "UPDATE recording_ingest_checkpoints SET lease_expires_at = now() - interval '1 second' WHERE recording_id = $1", recordingID)
	cur := acquireTestWriterLease(t, pool, recordingID)
	if cur.generation != 2 {
		t.Fatalf("current writer generation = %d, want 2 after superseding the expired lease", cur.generation)
	}

	worker := &IngestWorker{Publisher: pgstoretest.Media(pool), Mount: storemarker.MountedStore{Name: "", Root: mediaDir}, Stores: Stores{Precheck: pgstoretest.Media(pool)}}
	staged := stagedRecording{
		recordingID: recordingID,
		relPath:     relPath,
		tempPath:    tempPath,
		fullPath:    fullPath,
		size:        int64(len(content)),
	}

	cases := []struct {
		name     string
		lease    writerLease
		wantLost bool
	}{
		{name: "旧 owner・旧世代", lease: old, wantLost: true},
		{name: "旧 owner・現世代", lease: writerLease{owner: old.owner, generation: cur.generation}, wantLost: true},
		{name: "現 owner・旧世代", lease: writerLease{owner: cur.owner, generation: old.generation}, wantLost: true},
		{name: "ゼロ値", lease: writerLease{}, wantLost: false},
	}
	for _, tc := range cases {
		// 1 行が誤って commit すると進捗行が消え、後の行は無関係な理由で落ちるので、最初の失敗で止める。
		if !t.Run(tc.name, func(t *testing.T) {
			err := worker.commit(ctx, staged, tc.lease)
			if err == nil {
				t.Fatal("commit succeeded with a rejected writer lease, want error")
			}
			if got := errors.Is(err, store.ErrIngestCheckpointLeaseLost); got != tc.wantLost {
				t.Fatalf("commit error = %v (lease-lost %t), want lease-lost %t", err, got, tc.wantLost)
			}
			if _, err := os.Stat(fullPath); !errors.Is(err, os.ErrNotExist) {
				t.Errorf("canonical path after rejected lease = %v, want no file", err)
			}
			if got, err := os.ReadFile(tempPath); err != nil || !bytes.Equal(got, content) {
				t.Errorf("staged temp after rejected lease = (%q, %v), want original bytes", got, err)
			}
			assertIngestAssetCount(t, pool, recordingID, 0)
		}) {
			return
		}
	}

	testutil.RequireNoError(t, worker.commit(ctx, staged, cur), "committing with the current writer lease")
	assertIngestAssetCount(t, pool, recordingID, 1)
}

// TestIngestWorker_CommitStopPointsKeepMirakcRecord は、公開プロトコルの 4 つの
// 停止点を検証する。どの停止点でも temp を残す。link 後の fsync / DB callback / commit 失敗では
// canonical が孤児として残り、temp と同じ inode になる。DB 行と mirakc の削除は公開点
// （DB commit）まで発生せず、同じジョブを再試行できる。
func TestIngestWorker_CommitStopPointsKeepMirakcRecord(t *testing.T) {
	tests := []struct {
		name             string
		canonicalOnError bool
		installFailure   func(t *testing.T, pool *pgxpool.Pool, w *IngestWorker)
	}{
		{
			name: "link before publication",
			installFailure: func(t *testing.T, _ *pgxpool.Pool, w *IngestWorker) {
				w.deps.fileOps.linkFile = func(string, string) error { return errors.New("injected link failure") }
			},
		},
		{
			name:             "parent fsync after link",
			canonicalOnError: true,
			installFailure: func(t *testing.T, _ *pgxpool.Pool, w *IngestWorker) {
				original := defaultIngestFileOperations().syncParentDir
				w.deps.fileOps.syncParentDir = func(path string) error {
					if err := original(path); err != nil {
						return err
					}
					return errors.New("injected parent directory fsync failure")
				}
			},
		},
		{
			name:             "database commit after link",
			canonicalOnError: true,
			installFailure: func(t *testing.T, pool *pgxpool.Pool, w *IngestWorker) {
				w.deps.afterFilePublication = func() error {
					testutil.TerminateOpenTransactions(t, pool)
					return nil
				}
			},
		},
		{
			name:             "publication callback after link",
			canonicalOnError: true,
			installFailure: func(t *testing.T, _ *pgxpool.Pool, w *IngestWorker) {
				w.deps.afterFilePublication = func() error {
					return errors.New("injected publication callback failure")
				}
			},
		},
	}

	for i, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			pool := testutil.SetupDB(t)
			mediaDir := t.TempDir()
			contentPath := fmt.Sprintf("stop-points/%s.m2ts", strings.ReplaceAll(tt.name, " ", "-"))
			tsData := makeTSDataFill(byte(0x30 + i))
			recordingID := dbtest.Recording(t, pool, func(fixtureParams *dbtest.RecordingParams) {
				fixtureParams.Site, fixtureParams.EventID = "default", int32(731200+i)
			})
			recordID := fmt.Sprintf("rec-stop-point-%d", i)
			insertTestRecordSyncForSite(t, pool, "default", recordingID, recordID, int64(327361024000731200+i))

			fake := newFullTransferFake(t, recordID, tsData, contentPath)
			w := &IngestWorker{
				MirakcClients: singleSiteClients("default", mirakc.NewClient(fake.URL(), nil)),
				Publisher:     pgstoretest.Media(pool),
				Config:        Config{StallTimeout: 5 * time.Second},
				Stores: Stores{
					RecordTarget: pgstoretest.Recordings(pool),
					Precheck:     pgstoretest.Media(pool),
				},
				Mount: storemarker.MountedStore{Name: "", Root: mediaDir},
				deps:  fastIngestDependencies(),
			}
			w.CMDetectionStore = pgstoretest.Analysis(pool)
			job := jobs.IngestJobArgs{Site: "default", RecordID: recordID}

			tt.installFailure(t, pool, w)

			if err := jobqfaketest.RunWorkerOnce(context.Background(), w, job); err == nil {
				t.Fatal("first Work() returned nil despite the injected stop point")
			}
			assertIngestAssetCount(t, pool, recordingID, 0)
			if got := fake.CallCount(http.MethodDelete, "/api/recording/records/"+recordID); got != 0 {
				t.Errorf("DeleteRecord calls after failed publication = %d, want 0", got)
			}
			canonicalRelPath := ingestTestReservedRelPath(t, pool, recordingID)
			fullPath := filepath.Join(mediaDir, filepath.FromSlash(canonicalRelPath))
			if tt.canonicalOnError {
				got, err := os.ReadFile(fullPath)
				testutil.RequireNoError(t, err, "reading orphan canonical file")
				if !bytes.Equal(got, tsData) {
					t.Errorf("orphan canonical file differs from transferred bytes")
				}
			} else if _, err := os.Stat(fullPath); !errors.Is(err, os.ErrNotExist) {
				t.Errorf("canonical file stat error = %v, want not exist", err)
			}
			tempPath := ingestTestTempFilePath(t, pool, mediaDir, recordingID, "default", recordID)
			got, err := os.ReadFile(tempPath)
			testutil.RequireNoError(t, err, "reading preserved ingest temp")
			if !bytes.Equal(got, tsData) {
				t.Errorf("preserved ingest temp differs from transferred bytes")
			}
			if tt.canonicalOnError && !fsink.SameFile(tempPath, fullPath) {
				t.Errorf("preserved ingest temp is not linked to the orphan canonical file")
			}

			w.deps = fastIngestDependencies()
			testutil.RequireNoError(t, jobqfaketest.RunWorkerOnce(context.Background(), w, job), "retry Work() error")
			assertIngestAssetCount(t, pool, recordingID, 1)
			if got := fake.CallCount(http.MethodDelete, "/api/recording/records/"+recordID); got != 1 {
				t.Errorf("DeleteRecord calls after retry = %d, want 1", got)
			}
			got, err = os.ReadFile(fullPath)
			testutil.RequireNoError(t, err, "reading retried canonical file")
			if !bytes.Equal(got, tsData) {
				t.Errorf("retried canonical file differs from transferred bytes")
			}
			assertNoIngestTempFiles(t, mediaDir)
		})
	}
}

func assertIngestAssetCount(t *testing.T, pool *pgxpool.Pool, recordingID int64, want int) {
	t.Helper()
	var got int
	if err := pool.QueryRow(context.Background(),
		"SELECT count(*) FROM media_assets WHERE recording_id = $1 AND kind = 'original'",
		recordingID,
	).Scan(&got); err != nil {
		t.Fatalf("counting original media_assets for recording %d: %v", recordingID, err)
	}
	if got != want {
		t.Errorf("original media_assets for recording %d = %d, want %d", recordingID, got, want)
	}
}

func assertNoIngestTempFiles(t *testing.T, mediaDir string) {
	t.Helper()
	var paths []string
	err := filepath.WalkDir(mediaDir, func(path string, entry os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if !entry.IsDir() && mediapath.IsIngestTempFile(entry.Name()) {
			paths = append(paths, path)
		}
		return nil
	})
	testutil.RequireNoError(t, err, "walking media dir for ingest temps")
	if len(paths) != 0 {
		t.Errorf("ingest temporary files remain: %v", paths)
	}
}
