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
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/fetburner/rokuban/internal/db/dbtest"
	"github.com/fetburner/rokuban/internal/fsink"
	"github.com/fetburner/rokuban/internal/jobq"
	jobqfaketest "github.com/fetburner/rokuban/internal/jobq/jobqfake/testutil"
	"github.com/fetburner/rokuban/internal/jobs"
	"github.com/fetburner/rokuban/internal/mirakc"
	"github.com/fetburner/rokuban/internal/mirakc/mirakctest"
	"github.com/fetburner/rokuban/internal/originalformat"
	"github.com/fetburner/rokuban/internal/store/pgstore/pgstoretest"
	"github.com/fetburner/rokuban/internal/storemarker"
	"github.com/fetburner/rokuban/internal/testutil"
)

func TestIngestTempFilePathEscapesIdentityAndIncludesWriterGeneration(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	path := ingestTempFilePath(dir, "site-a", "record/../other")
	if filepath.Dir(path) != dir {
		t.Fatalf("temp path escaped directory: %q", path)
	}
	if got, want := filepath.Base(path), ".rokuban-ingest-site%2Da-record%2F..%2Fother-g1"; got != want {
		t.Fatalf("temp basename = %q, want %q", got, want)
	}
	if other := ingestTempFilePath(dir, "site-a", "record%2F..%2Fother"); filepath.Base(other) == filepath.Base(path) {
		t.Fatalf("temp basename collision for escaped record IDs: %q", filepath.Base(path))
	}
	if got := filepath.Base(ingestTempWriterFilePath(dir, "site-a", "record/../other", 2)); !strings.HasSuffix(got, "-g2") {
		t.Fatalf("second writer path = %q, want writer generation 2", got)
	}
}

// Cancellation leaves an unclean handoff. The retry must use Range 0 and a new
// writer file while the streamer-facing path continues to point at the old bytes
// until the new writer catches up, then removes the superseded temp on commit.
// Writer generation must not change the HLS byte generation.
//
//nolint:funlen // This integration test follows one restart through the visible pointer, catch-up, and final commit.
func TestIngestWorker_UncleanRestartUsesRangeZeroAndKeepsVisibleTemp(t *testing.T) {
	t.Parallel()
	full := makeTSData(8)
	cutoff := 3 * 188

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	var firstStream atomic.Bool
	var retryRange atomic.Int64
	retryRange.Store(-1)
	var deleteRequested atomic.Bool
	firstChunkFlushed := make(chan struct{}, 1)
	retryStreamStarted := make(chan struct{}, 1)
	retryStreamRelease := make(chan struct{})
	var retryStreamReleaseOnce sync.Once
	releaseRetryStream := func() { retryStreamReleaseOnce.Do(func() { close(retryStreamRelease) }) }
	t.Cleanup(releaseRetryStream)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/stream"):
			offset := mirakctest.RangeOffset(r)
			if offset == 0 && firstStream.CompareAndSwap(false, true) {
				// Keep the response open after the prefix. The test cancels Work only
				// after recording_ingest_progress confirms that the temp Write completed.
				w.Header().Set("Content-Length", fmt.Sprintf("%d", len(full)))
				w.WriteHeader(http.StatusPartialContent)
				_, _ = w.Write(full[:cutoff])
				if flusher, ok := w.(http.Flusher); ok {
					flusher.Flush()
				}
				firstChunkFlushed <- struct{}{}
				<-r.Context().Done()
				return
			}
			if offset == 0 {
				retryRange.Store(offset)
				select {
				case retryStreamStarted <- struct{}{}:
				default:
				}
				<-retryStreamRelease
			}
			mirakctest.WriteRecordStream(w, r, full)
		case r.Method == http.MethodHead && strings.HasSuffix(r.URL.Path, "/stream"):
			w.Header().Set("Content-Length", fmt.Sprintf("%d", len(full)))
			w.WriteHeader(http.StatusOK)
		case r.Method == http.MethodGet && strings.Contains(r.URL.Path, "/records/"):
			record := mirakc.Record{
				Recording: mirakc.RecordInfo{Status: "finished", Options: mirakc.Options{ContentPath: strPtr("resume/recording.m2ts")}},
				Content:   mirakc.ContentInfo{Path: "/recording/resume/recording.m2ts", Sha256: strPtr(sha256Hex(full))},
			}
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusOK)
			_ = json.NewEncoder(w).Encode(record)
		case r.Method == http.MethodDelete:
			deleteRequested.Store(true)
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusOK)
			_ = json.NewEncoder(w).Encode(mirakc.RecordRemovalResult{RecordRemoved: true, ContentRemoved: true})
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)

	mediaDir := t.TempDir()
	pool := testutil.SetupDB(t)
	if pool == nil {
		return
	}
	recordingID := dbtest.Recording(t, pool)
	insertTestRecordSync(t, pool, recordingID, "rec-resume")
	w := &IngestWorker{
		Publisher:     pgstoretest.Media(pool),
		MirakcClients: singleSiteClients("", mirakc.NewClient(srv.URL, nil)),
		Config:        Config{StallTimeout: 5 * time.Second},
		Stores: Stores{
			RecordTarget: pgstoretest.Recordings(pool),
			Precheck:     pgstoretest.Media(pool),
		},
		Mount: storemarker.MountedStore{Name: "", Root: mediaDir},
	}
	w.CMDetectionStore = pgstoretest.Analysis(pool)
	args := jobs.IngestJobArgs{Site: "default", RecordID: "rec-resume"}
	firstWork := make(chan error, 1)
	go func() { firstWork <- jobqfaketest.RunWorkerOnce(ctx, w, args) }()
	select {
	case <-firstChunkFlushed:
	case <-time.After(5 * time.Second):
		t.Fatal("first stream did not flush its partial prefix")
	}
	progressDeadline := time.Now().Add(5 * time.Second)
	for {
		var writtenBytes int64
		err := pool.QueryRow(context.Background(), `SELECT written_bytes FROM recording_ingest_progress WHERE recording_id = $1`, recordingID).Scan(&writtenBytes)
		if err == nil && writtenBytes == int64(cutoff) {
			break
		}
		if time.Now().After(progressDeadline) {
			t.Fatalf("visible progress after first file Write = (%d, %v), want %d bytes", writtenBytes, err, cutoff)
		}
		time.Sleep(10 * time.Millisecond)
	}
	cancel()
	if err := <-firstWork; err == nil || !errors.Is(err, context.Canceled) {
		t.Fatalf("first Work() error = %v, want context.Canceled", err)
	}

	canonicalRelPath := ingestTestReservedRelPath(t, pool, recordingID)
	fullPath := filepath.Join(mediaDir, filepath.FromSlash(canonicalRelPath))
	firstTemp := ingestTestTempFilePath(t, pool, mediaDir, recordingID, args.Site, args.RecordID)
	info, err := os.Stat(firstTemp)
	if err != nil || info.Size() != int64(cutoff) {
		t.Fatalf("unclean writer temp stat = (%v, %v), want %d bytes", info, err, cutoff)
	}
	var firstByteGeneration, visibleBytes int64
	var visiblePath string
	testutil.RequireNoError(t, pool.QueryRow(context.Background(), `SELECT temp_generation, written_bytes, temp_rel_path FROM recording_ingest_progress WHERE recording_id = $1`, recordingID).Scan(&firstByteGeneration, &visibleBytes, &visiblePath), "pool.QueryRow")
	firstTempRelPath, err := ingestTempRelPath(mediaDir, firstTemp)
	testutil.RequireNoError(t, err, "ingestTempRelPath")
	if visiblePath != firstTempRelPath {
		t.Fatalf("visible temp path after cancellation = %q, want the first writer path %q", visiblePath, firstTempRelPath)
	}
	if visibleBytes != int64(cutoff) {
		t.Fatalf("visible bytes after cancellation = %d, want %d", visibleBytes, cutoff)
	}

	secondTemp := ingestTempWriterFilePath(filepath.Dir(fullPath), args.Site, args.RecordID, 2)
	retryDone := make(chan error, 1)
	go func() { retryDone <- jobqfaketest.RunWorkerOnce(context.Background(), w, args) }()
	select {
	case <-retryStreamStarted:
	case <-time.After(5 * time.Second):
		t.Fatal("retry did not reach the gated Range 0 stream")
	}
	if info, err := os.Stat(secondTemp); err != nil || info.Size() != 0 {
		t.Fatalf("new writer temp before catch-up = (%v, %v), want empty generation 2", info, err)
	}
	var pathBeforeCatchup string
	var bytesBeforeCatchup, generationBeforeCatchup int64
	testutil.RequireNoError(t, pool.QueryRow(context.Background(), `SELECT temp_rel_path, written_bytes, temp_generation FROM recording_ingest_progress WHERE recording_id = $1`, recordingID).Scan(&pathBeforeCatchup, &bytesBeforeCatchup, &generationBeforeCatchup), "pool.QueryRow")
	if pathBeforeCatchup != firstTempRelPath || bytesBeforeCatchup != int64(cutoff) || generationBeforeCatchup != firstByteGeneration {
		t.Fatalf("visible progress before catch-up = (%q, %d, %d), want old pointer/offset/generation (%q, %d, %d)", pathBeforeCatchup, bytesBeforeCatchup, generationBeforeCatchup, firstTempRelPath, cutoff, firstByteGeneration)
	}
	releaseRetryStream()
	testutil.RequireNoError(t, <-retryDone, "retry Work() error")
	if _, err := os.Stat(secondTemp); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("new writer temp after commit: err=%v, want os.ErrNotExist", err)
	}
	if _, err := os.Stat(firstTemp); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("superseded writer temp after commit: err=%v, want os.ErrNotExist", err)
	}
	got, err := os.ReadFile(fullPath)
	testutil.RequireNoError(t, err, "reading committed original")
	if !bytes.Equal(got, full) {
		t.Fatalf("committed original differs: got %d bytes, want %d", len(got), len(full))
	}
	if got := retryRange.Load(); got != 0 {
		t.Errorf("retry Range offset = %d, want Range 0 after an unclean handoff", got)
	}
	var committedByteGeneration int64
	testutil.RequireNoError(t, pool.QueryRow(context.Background(), `SELECT ingest_generation FROM media_assets WHERE recording_id = $1 AND kind = 'original'`, recordingID).Scan(&committedByteGeneration), "pool.QueryRow")
	if committedByteGeneration != firstByteGeneration {
		t.Errorf("committed byte generation = %d, want the unchanged HLS generation %d after writer catch-up", committedByteGeneration, firstByteGeneration)
	}
	if !deleteRequested.Load() {
		t.Error("edge record was not deleted after commit")
	}
}

func TestIngestWorker_RejectsSymlinkedCleanHandoff(t *testing.T) {
	t.Parallel()
	pool := testutil.SetupDB(t)
	if pool == nil {
		return
	}
	ctx := context.Background()
	media := pgstoretest.Media(pool)
	recordingID := dbtest.Recording(t, pool)
	prefix := []byte("already-written-prefix")
	hasher := sha256.New()
	if _, err := hasher.Write(prefix); err != nil {
		t.Fatal(err)
	}
	hashState, err := fsink.MarshalHashState(hasher)
	testutil.RequireNoError(t, err, "marshaling checkpoint hash state")
	firstOwner := uuid.New()
	checkpoint, acquired, err := media.AcquireIngestCheckpoint(ctx, recordingID, firstOwner, time.Minute)
	if err != nil || !acquired {
		t.Fatalf("first Acquire = (%+v, %t, %v), want acquired", checkpoint, acquired, err)
	}
	mediaDir := t.TempDir()
	dir := filepath.Join(mediaDir, "sites", "default", "test")
	testutil.RequireNoError(t, os.MkdirAll(dir, 0o755), "os.MkdirAll")
	tempPath := ingestTempWriterFilePath(dir, "default", "rec-symlink", checkpoint.WriterGeneration)
	externalPath := filepath.Join(t.TempDir(), "outside")
	testutil.RequireNoError(t, os.WriteFile(externalPath, prefix, 0o600), "os.WriteFile")
	testutil.RequireNoError(t, os.Symlink(externalPath, tempPath), "os.Symlink")
	testutil.RequireNoError(t, media.SaveIngestCheckpoint(ctx, recordingID, firstOwner, checkpoint.WriterGeneration, int64(len(prefix)), hashState), "saving clean handoff")
	secondOwner := uuid.New()
	checkpoint, acquired, err = media.AcquireIngestCheckpoint(ctx, recordingID, secondOwner, time.Minute)
	if err != nil || !acquired || !checkpoint.Resumed {
		t.Fatalf("second Acquire = (%+v, %t, %v), want resumed handoff", checkpoint, acquired, err)
	}

	w := &IngestWorker{Mount: storemarker.MountedStore{Name: "", Root: mediaDir}, Publisher: media}
	checkpoint, openedPath, _, file, offset, err := w.openIngestWriterFile(
		ctx, dir, "default", "rec-symlink", recordingID, secondOwner, checkpoint,
	)
	testutil.RequireNoError(t, err, "opening replacement writer")
	defer func() { _ = file.Close() }()
	if checkpoint.WriterGeneration != 2 || checkpoint.Resumed || offset != 0 {
		t.Fatalf("checkpoint after rejecting symlink = (%+v, offset %d), want fresh generation 2 at zero", checkpoint, offset)
	}
	if openedPath != ingestTempWriterFilePath(dir, "default", "rec-symlink", 2) {
		t.Fatalf("replacement path = %q, want generation 2", openedPath)
	}
	if got, err := os.ReadFile(externalPath); err != nil || !bytes.Equal(got, prefix) {
		t.Fatalf("symlink target after rejecting handoff = (%q, %v), want unchanged prefix", got, err)
	}
	if info, err := os.Lstat(tempPath); err != nil || info.Mode()&os.ModeSymlink == 0 {
		t.Fatalf("original handoff path = (%v, %v), want preserved symlink", info, err)
	}
}

type pacedIngestResponseWriter struct {
	http.ResponseWriter
	chunkSize int
	delay     time.Duration
}

func (w *pacedIngestResponseWriter) Write(p []byte) (int, error) {
	total := 0
	for len(p) > 0 {
		n := min(len(p), w.chunkSize)
		written, err := w.ResponseWriter.Write(p[:n])
		total += written
		p = p[written:]
		if flusher, ok := w.ResponseWriter.(http.Flusher); ok {
			flusher.Flush()
		}
		if err != nil {
			return total, err
		}
		if len(p) > 0 {
			time.Sleep(w.delay)
		}
	}
	return total, nil
}

func TestIngestWorker_SnoozesAndResumesSameJobFromCheckpoint(t *testing.T) {
	data := makeTSData(700)
	contentPath := "test/sliced-transfer.m2ts"
	expectedHash := sha256Hex(data)
	var rangeMu sync.Mutex
	var offsets []int64
	var deleteAttempts atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/stream"):
			rangeMu.Lock()
			offsets = append(offsets, mirakctest.RangeOffset(r))
			rangeMu.Unlock()
			mirakctest.WriteRecordStream(&pacedIngestResponseWriter{ResponseWriter: w, chunkSize: 8 * 1024, delay: 10 * time.Millisecond}, r, data)
		case r.Method == http.MethodHead && strings.HasSuffix(r.URL.Path, "/stream"):
			w.Header().Set("Content-Length", fmt.Sprintf("%d", len(data)))
			w.WriteHeader(http.StatusOK)
		case r.Method == http.MethodGet && strings.Contains(r.URL.Path, "/records/"):
			record := mirakc.Record{
				Recording: mirakc.RecordInfo{Status: "finished", Options: mirakc.Options{ContentPath: strPtr(contentPath)}},
				Content:   mirakc.ContentInfo{Path: "/recording/" + contentPath, Sha256: &expectedHash},
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(record)
		case r.Method == http.MethodDelete:
			deleteAttempts.Add(1)
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(mirakc.RecordRemovalResult{RecordRemoved: true, ContentRemoved: true})
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)

	pool := testutil.SetupDB(t)
	if pool == nil {
		return
	}
	recordingID := dbtest.Recording(t, pool)
	const recordID = "rec-sliced-transfer"
	insertTestRecordSync(t, pool, recordingID, recordID)
	mediaDir := t.TempDir()
	newWorker := func() *IngestWorker {
		w := &IngestWorker{
			Publisher:     pgstoretest.Media(pool),
			MirakcClients: singleSiteClients("", mirakc.NewClient(srv.URL, nil)),
			Config:        Config{StallTimeout: time.Second},
			Stores: Stores{
				RecordTarget: pgstoretest.Recordings(pool),
				Precheck:     pgstoretest.Media(pool),
			},
			Mount: storemarker.MountedStore{Name: "", Root: mediaDir},
			deps:  fastIngestDependencies(),
		}
		w.deps.transferSlice = 100 * time.Millisecond
		w.CMDetectionStore = pgstoretest.Analysis(pool)
		return w
	}
	worker := newWorker()
	job := jobs.IngestJobArgs{Site: "default", RecordID: recordID}

	firstErr := jobqfaketest.RunWorkerOnce(context.Background(), worker, job)
	if _, ok := jobq.SnoozeDelay(firstErr); !ok {
		t.Fatalf("first Work() error = %v, want slice snooze", firstErr)
	}
	tempPath := ingestTestTempFilePath(t, pool, mediaDir, recordingID, "default", recordID)
	firstTemp, err := os.ReadFile(tempPath)
	testutil.RequireNoError(t, err, "reading temp after first slice")
	if len(firstTemp) == 0 || len(firstTemp) >= len(data) {
		t.Fatalf("first slice temp size = %d, want a nonempty partial transfer of %d bytes", len(firstTemp), len(data))
	}
	var handedOff bool
	var checkpointOffset int64
	var hashState []byte
	testutil.RequireNoError(t, pool.QueryRow(context.Background(), `
SELECT handed_off, offset_bytes, hash_state
FROM recording_ingest_checkpoints WHERE recording_id = $1`, recordingID).Scan(&handedOff, &checkpointOffset, &hashState), "reading DB checkpoint after first slice")
	if !handedOff || checkpointOffset != int64(len(firstTemp)) || len(hashState) == 0 {
		t.Fatalf("DB checkpoint after first slice = (handed_off=%t, offset=%d, hash state %d bytes), want clean handoff at %d", handedOff, checkpointOffset, len(hashState), len(firstTemp))
	}
	firstTempRelPath, firstTempGeneration, ok := readIngestTempGeneration(t, pool, recordingID)
	if !ok {
		t.Fatal("ingest temp state was not recorded after the first transfer slice")
	}
	wantFirstTempRelPath, err := ingestTempRelPath(mediaDir, tempPath)
	testutil.RequireNoError(t, err, "building expected first temp_rel_path")
	if firstTempRelPath != wantFirstTempRelPath {
		t.Errorf("temp_rel_path after first slice = %q, want %q", firstTempRelPath, wantFirstTempRelPath)
	}
	if firstTempGeneration <= 0 {
		t.Fatalf("temp_generation after first slice = %d, want a positive sequence value", firstTempGeneration)
	}
	// Resume through a fresh worker to model a process restart. The only generation
	// source for this attempt is the persisted progress row.
	worker = newWorker()

	completed := false
	for slice := 1; slice <= 5; slice++ {
		err := jobqfaketest.RunWorkerOnce(context.Background(), worker, job)
		if err == nil {
			completed = true
			break
		}
		if _, ok := jobq.SnoozeDelay(err); !ok {
			t.Fatalf("resumed Work() error = %v, want another slice snooze or completion", err)
		}
	}
	if !completed {
		t.Fatal("same job did not complete within five resumed slices")
	}
	var committedGeneration int64
	testutil.RequireNoError(t, pool.QueryRow(context.Background(),
		`SELECT COALESCE(ingest_generation, 0) FROM media_assets WHERE recording_id = $1 AND kind = 'original'`,
		recordingID).Scan(&committedGeneration), "reading committed original ingest generation")
	if committedGeneration != firstTempGeneration {
		t.Fatalf("committed ingest_generation = %d, want the same byte generation %d across clean handoff", committedGeneration, firstTempGeneration)
	}
	canonicalPath := filepath.Join(mediaDir, filepath.FromSlash(ingestTestCommittedRelPath(t, pool, recordingID)))
	got, err := os.ReadFile(canonicalPath)
	testutil.RequireNoError(t, err, "reading committed canonical file")
	if !bytes.Equal(got, data) {
		t.Fatal("committed file differs from the single source byte stream")
	}
	if gotHash := sha256Hex(got); gotHash != expectedHash {
		t.Fatalf("committed SHA-256 = %s, want %s", gotHash, expectedHash)
	}
	rangeMu.Lock()
	gotOffsets := slices.Clone(offsets)
	rangeMu.Unlock()
	if len(gotOffsets) < 2 || gotOffsets[0] != 0 || gotOffsets[1] != int64(len(firstTemp)) {
		t.Errorf("Range offsets across slice resume = %v, want first resume at %d", gotOffsets, len(firstTemp))
	}
	if got := deleteAttempts.Load(); got != 1 {
		t.Errorf("DeleteRecord attempts = %d, want 1 after final commit", got)
	}
	var checkpointRows int
	testutil.RequireNoError(t, pool.QueryRow(context.Background(), `SELECT count(*) FROM recording_ingest_checkpoints WHERE recording_id = $1`, recordingID).Scan(&checkpointRows), "counting DB checkpoints after commit")
	if checkpointRows != 0 {
		t.Errorf("DB checkpoint rows after commit = %d, want 0", checkpointRows)
	}
}

// TestIngestWorker_ResumesAndCommitsNonPacketAlignedBytes は、188 バイト境界に
// 揃っていないテスト専用のバイト列でも、Range の追従・clean handoff・サイズと
// SHA-256 の照合・原子コミットが同じ手順で成立することを固定する。
//
// 転送・再開・コミットはバイト列を解釈しない（docs/recording/ingest.md
// 「原本の形式の権威」）。ここで流すバイト列は TS として妥当ではないが、
// 供給元が content.type で video/MP2T と主張しているので ingest は受け入れる。
// 任意のバイト列を扱えることは、第二形式を足すときに転送側を変えない根拠になる。
func TestIngestWorker_ResumesAndCommitsNonPacketAlignedBytes(t *testing.T) {
	t.Parallel()
	data := make([]byte, 70001)
	for i := range data {
		data[i] = byte((i*37 + 11) % 251)
	}
	if len(data)%188 == 0 {
		t.Fatalf("test payload is %d bytes, want a length that is not a multiple of 188", len(data))
	}
	contentPath := "test/non-packet-aligned.bin"
	expectedHash := sha256Hex(data)
	var rangeMu sync.Mutex
	var offsets []int64
	var deleteAttempts atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/stream"):
			rangeMu.Lock()
			offsets = append(offsets, mirakctest.RangeOffset(r))
			rangeMu.Unlock()
			mirakctest.WriteRecordStream(&pacedIngestResponseWriter{ResponseWriter: w, chunkSize: 2 * 1024, delay: 5 * time.Millisecond}, r, data)
		case r.Method == http.MethodHead && strings.HasSuffix(r.URL.Path, "/stream"):
			w.Header().Set("Content-Length", fmt.Sprintf("%d", len(data)))
			w.WriteHeader(http.StatusOK)
		case r.Method == http.MethodGet && strings.Contains(r.URL.Path, "/records/"):
			record := mirakc.Record{
				Recording: mirakc.RecordInfo{Status: "finished", Options: mirakc.Options{ContentPath: strPtr(contentPath)}},
				Content:   mirakc.ContentInfo{Path: "/recording/" + contentPath, Type: "video/MP2T", Sha256: &expectedHash},
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(record)
		case r.Method == http.MethodDelete:
			deleteAttempts.Add(1)
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(mirakc.RecordRemovalResult{RecordRemoved: true, ContentRemoved: true})
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)

	pool := testutil.SetupDB(t)
	if pool == nil {
		return
	}
	recordingID := dbtest.Recording(t, pool)
	const recordID = "rec-non-packet-aligned"
	insertTestRecordSync(t, pool, recordingID, recordID)
	mediaDir := t.TempDir()
	newWorker := func() *IngestWorker {
		w := &IngestWorker{
			Publisher:     pgstoretest.Media(pool),
			MirakcClients: singleSiteClients("", mirakc.NewClient(srv.URL, nil)),
			Config:        Config{StallTimeout: time.Second},
			Stores: Stores{
				RecordTarget: pgstoretest.Recordings(pool),
				Precheck:     pgstoretest.Media(pool),
			},
			Mount: storemarker.MountedStore{Name: "", Root: mediaDir},
			deps:  fastIngestDependencies(),
		}
		w.deps.transferSlice = 50 * time.Millisecond
		w.CMDetectionStore = pgstoretest.Analysis(pool)
		return w
	}
	worker := newWorker()
	job := jobs.IngestJobArgs{Site: "default", RecordID: recordID}

	firstErr := jobqfaketest.RunWorkerOnce(context.Background(), worker, job)
	if _, ok := jobq.SnoozeDelay(firstErr); !ok {
		t.Fatalf("first Work() error = %v, want slice snooze", firstErr)
	}
	tempPath := ingestTestTempFilePath(t, pool, mediaDir, recordingID, "default", recordID)
	firstTemp, err := os.ReadFile(tempPath)
	testutil.RequireNoError(t, err, "reading temp after first slice")
	if len(firstTemp) == 0 || len(firstTemp) >= len(data) {
		t.Fatalf("first slice temp size = %d, want a nonempty partial transfer of %d bytes", len(firstTemp), len(data))
	}

	// Resume through fresh workers to model process restarts. The checkpoint in the
	// DB is the only thing that carries the offset between attempts.
	completed := false
	for attempt := 1; attempt <= 10; attempt++ {
		worker = newWorker()
		err := jobqfaketest.RunWorkerOnce(context.Background(), worker, job)
		if err == nil {
			completed = true
			break
		}
		if _, ok := jobq.SnoozeDelay(err); !ok {
			t.Fatalf("resumed Work() error = %v, want another slice snooze or completion", err)
		}
	}
	if !completed {
		t.Fatal("same job did not complete within ten resumed slices")
	}

	canonicalPath := filepath.Join(mediaDir, filepath.FromSlash(ingestTestCommittedRelPath(t, pool, recordingID)))
	got, err := os.ReadFile(canonicalPath)
	testutil.RequireNoError(t, err, "reading committed canonical file")
	if !bytes.Equal(got, data) {
		t.Fatal("committed file differs from the single source byte stream")
	}
	if gotHash := sha256Hex(got); gotHash != expectedHash {
		t.Fatalf("committed SHA-256 = %s, want %s", gotHash, expectedHash)
	}
	var committedSize int64
	testutil.RequireNoError(t, pool.QueryRow(context.Background(),
		`SELECT size_bytes FROM media_assets WHERE recording_id = $1 AND kind = 'original'`,
		recordingID).Scan(&committedSize), "reading committed original size")
	if committedSize != int64(len(data)) {
		t.Fatalf("committed size = %d, want %d", committedSize, len(data))
	}
	assertOriginalAssetSHA256(t, pool, recordingID, data)

	rangeMu.Lock()
	gotOffsets := slices.Clone(offsets)
	rangeMu.Unlock()
	if len(gotOffsets) < 2 || gotOffsets[0] != 0 || gotOffsets[1] != int64(len(firstTemp)) {
		t.Errorf("Range offsets across slice resume = %v, want first resume at %d", gotOffsets, len(firstTemp))
	}
	if got := deleteAttempts.Load(); got != 1 {
		t.Errorf("DeleteRecord attempts = %d, want 1 after final commit", got)
	}
	assertNoIngestTempFiles(t, mediaDir)
}

// 形式の判定は rel_path を予約する前の試行でだけ行う。最初の試行で受け入れた
// ジョブは、再開した試行で content.type が未対応に変わっても discard されず完了する。
func TestIngestWorker_ResumedAttemptDoesNotRejudgeOriginalFormat(t *testing.T) {
	t.Parallel()
	data := make([]byte, 70001)
	for i := range data {
		data[i] = byte((i*37 + 11) % 251)
	}
	contentPath := "test/format-not-rejudged.bin"
	expectedHash := sha256Hex(data)
	var recordGets atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/stream"):
			mirakctest.WriteRecordStream(&pacedIngestResponseWriter{ResponseWriter: w, chunkSize: 2 * 1024, delay: 5 * time.Millisecond}, r, data)
		case r.Method == http.MethodHead && strings.HasSuffix(r.URL.Path, "/stream"):
			w.Header().Set("Content-Length", fmt.Sprintf("%d", len(data)))
			w.WriteHeader(http.StatusOK)
		case r.Method == http.MethodGet && strings.Contains(r.URL.Path, "/records/"):
			contentType := "video/MMTP"
			if recordGets.Add(1) == 1 {
				contentType = "video/MP2T"
			}
			record := mirakc.Record{
				Recording: mirakc.RecordInfo{Status: "finished", Options: mirakc.Options{ContentPath: strPtr(contentPath)}},
				Content:   mirakc.ContentInfo{Path: "/recording/" + contentPath, Type: contentType, Sha256: &expectedHash},
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(record)
		case r.Method == http.MethodDelete:
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(mirakc.RecordRemovalResult{RecordRemoved: true, ContentRemoved: true})
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)

	pool := testutil.SetupDB(t)
	if pool == nil {
		return
	}
	recordingID := dbtest.Recording(t, pool)
	const recordID = "rec-format-not-rejudged"
	insertTestRecordSync(t, pool, recordingID, recordID)
	mediaDir := t.TempDir()
	newWorker := func() *IngestWorker {
		w := &IngestWorker{
			Publisher:     pgstoretest.Media(pool),
			MirakcClients: singleSiteClients("", mirakc.NewClient(srv.URL, nil)),
			Config:        Config{StallTimeout: time.Second},
			Stores: Stores{
				RecordTarget: pgstoretest.Recordings(pool),
				Precheck:     pgstoretest.Media(pool),
			},
			Mount: storemarker.MountedStore{Name: "", Root: mediaDir},
			deps:  fastIngestDependencies(),
		}
		w.deps.transferSlice = 50 * time.Millisecond
		w.CMDetectionStore = pgstoretest.Analysis(pool)
		return w
	}
	job := jobs.IngestJobArgs{Site: "default", RecordID: recordID}

	firstErr := jobqfaketest.RunWorkerOnce(context.Background(), newWorker(), job)
	if _, ok := jobq.SnoozeDelay(firstErr); !ok {
		t.Fatalf("first Work() error = %v, want slice snooze", firstErr)
	}
	completed := false
	for attempt := 1; attempt <= 10; attempt++ {
		err := jobqfaketest.RunWorkerOnce(context.Background(), newWorker(), job)
		if errors.Is(err, jobq.ErrDiscard) || errors.Is(err, originalformat.ErrUnsupported) {
			t.Fatalf("resumed Work() error = %v, want no format re-judgement after rel_path reservation", err)
		}
		if err == nil {
			completed = true
			break
		}
		if _, ok := jobq.SnoozeDelay(err); !ok {
			t.Fatalf("resumed Work() error = %v, want another slice snooze or completion", err)
		}
	}
	if !completed {
		t.Fatal("same job did not complete within ten resumed slices")
	}
	if recordGets.Load() < 2 {
		t.Fatalf("GetRecord calls = %d, want the fake to have served an unsupported type on a resumed attempt", recordGets.Load())
	}
	assertOriginalAssetSHA256(t, pool, recordingID, data)
	assertNoIngestTempFiles(t, mediaDir)
}
