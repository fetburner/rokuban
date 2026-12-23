package inspection_test

import (
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/fetburner/rokuban/internal/inspection"
	"github.com/fetburner/rokuban/internal/jobq"
	"github.com/fetburner/rokuban/internal/store"
)

type fakeCatalog struct {
	source store.InspectionSource
	err    error
}

func (c fakeCatalog) GetActiveOriginalForInspection(context.Context, int64) (store.InspectionSource, error) {
	return c.source, c.err
}

func (c fakeCatalog) ListMissingInspectionRecordings(context.Context, int64, int32) ([]int64, error) {
	return nil, errors.New("not used by ScanWorker")
}

type fakeInspector[T any] struct {
	name    string
	details T
	err     error
	// readBytes は読み取るバイト数。0 は最後まで読む。
	readBytes int64
	calls     *int
}

func (i fakeInspector[T]) Name() string { return i.name }

func (i fakeInspector[T]) Inspect(_ context.Context, r io.Reader) (T, error) {
	var zero T
	if i.calls != nil {
		(*i.calls)++
	}
	if i.err != nil {
		return zero, i.err
	}
	if i.readBytes > 0 {
		if _, err := io.CopyN(io.Discard, r, i.readBytes); err != nil {
			return zero, err
		}
		return i.details, nil
	}
	if _, err := io.Copy(io.Discard, r); err != nil {
		return zero, err
	}
	return i.details, nil
}

type fakeCommitter[T any] struct {
	calls   int
	source  store.InspectionSource
	size    int64
	details T
	applied bool
	err     error
}

func (c *fakeCommitter[T]) CommitInspection(_ context.Context, source store.InspectionSource, size int64, details T) (bool, error) {
	c.calls++
	c.source = source
	c.size = size
	c.details = details
	return c.applied, c.err
}

func writeOriginal(t *testing.T, size int) (dir, relPath string) {
	t.Helper()
	relPath = "original.m2ts"
	dir = t.TempDir()
	full := filepath.Join(dir, filepath.FromSlash(relPath))
	if err := os.WriteFile(full, make([]byte, size), 0o600); err != nil {
		t.Fatalf("writing original: %v", err)
	}
	return dir, relPath
}

func newWorker[T any](dir, relPath string, size int64, inspector inspection.Inspector[T]) (*inspection.ScanWorker[T], *fakeCommitter[T]) {
	committer := &fakeCommitter[T]{applied: true}
	return &inspection.ScanWorker[T]{
		Catalog: fakeCatalog{source: store.InspectionSource{
			MediaAsset:      store.MediaAsset{ID: 7, Store: "test-store", RelPath: relPath, SizeBytes: size},
			ContentRevision: 3,
		}},
		Inspector: inspector,
		Committer: committer,
		MediaDir:  dir,
	}, committer
}

func TestScanWorkerCommitsInspectorDetails(t *testing.T) {
	dir, relPath := writeOriginal(t, 16)
	calls := 0
	inspector := fakeInspector[struct{ Value int }]{name: "test-format", details: struct{ Value int }{Value: 42}, calls: &calls}
	worker, committer := newWorker(dir, relPath, 16, inspector)

	if err := worker.Work(context.Background(), inspection.ScanArgs{RecordingID: 7}); err != nil {
		t.Fatalf("ScanWorker.Work: %v", err)
	}
	if calls != 1 {
		t.Fatalf("inspector calls = %d, want 1", calls)
	}
	if committer.calls != 1 {
		t.Fatalf("committer calls = %d, want 1", committer.calls)
	}
	if committer.size != 16 || committer.details.Value != 42 {
		t.Errorf("committed size/details = %d/%+v, want 16/{Value:42}", committer.size, committer.details)
	}
	if committer.source.ID != 7 || committer.source.ContentRevision != 3 {
		t.Errorf("committed source = %+v, want asset 7 revision 3", committer.source)
	}
}

// TestScanWorkerIsFormatIndependent は、別の詳細型を返す inspector でも共通の
// ジョブがそのまま動くことを固定する。第二形式を足すときに、この worker を
// 変更しなくてよいことが受け入れ条件である。
func TestScanWorkerIsFormatIndependent(t *testing.T) {
	dir, relPath := writeOriginal(t, 8)
	type secondFormatDetails struct{ Sequences int64 }
	inspector := fakeInspector[secondFormatDetails]{name: "test-second-format", details: secondFormatDetails{Sequences: 99}}
	worker, committer := newWorker(dir, relPath, 8, inspector)

	if err := worker.Work(context.Background(), inspection.ScanArgs{RecordingID: 7}); err != nil {
		t.Fatalf("ScanWorker.Work: %v", err)
	}
	if committer.calls != 1 || committer.details.Sequences != 99 {
		t.Fatalf("committed details = %+v after %d calls, want {Sequences:99}", committer.details, committer.calls)
	}
}

func TestScanWorkerDoesNotCommitFailedInspection(t *testing.T) {
	dir, relPath := writeOriginal(t, 16)
	for name, inspector := range map[string]fakeInspector[struct{}]{
		"unsupported": {name: "test-format", err: inspection.ErrUnsupportedOriginal},
		"read error":  {name: "test-format", err: errors.New("read rejected")},
		"partial":     {name: "test-format", readBytes: 1},
	} {
		t.Run(name, func(t *testing.T) {
			worker, committer := newWorker(dir, relPath, 16, inspector)
			err := worker.Work(context.Background(), inspection.ScanArgs{RecordingID: 7})
			if err == nil {
				t.Fatal("ScanWorker.Work = nil, want an error")
			}
			if committer.calls != 0 {
				t.Fatalf("committer calls = %d after a failed inspection, want 0", committer.calls)
			}
			if name == "unsupported" && !errors.Is(err, inspection.ErrUnsupportedOriginal) {
				t.Fatalf("error = %v, want ErrUnsupportedOriginal", err)
			}
		})
	}
}

func TestScanWorkerDoesNotInspectWhenTheFileSizeDiffers(t *testing.T) {
	dir, relPath := writeOriginal(t, 16)
	calls := 0
	worker, committer := newWorker(dir, relPath, 17, fakeInspector[struct{}]{name: "test-format", calls: &calls})
	if err := worker.Work(context.Background(), inspection.ScanArgs{RecordingID: 7}); err == nil {
		t.Fatal("ScanWorker.Work = nil, want a size mismatch error")
	}
	if calls != 0 || committer.calls != 0 {
		t.Fatalf("inspector/committer calls = %d/%d after a size mismatch, want 0/0", calls, committer.calls)
	}
}

func TestScanWorkerTreatsAnAlreadyInspectedOriginalAsSuccess(t *testing.T) {
	inspector := fakeInspector[struct{}]{name: "test-format"}
	committer := &fakeCommitter[struct{}]{applied: true}
	worker := &inspection.ScanWorker[struct{}]{
		Catalog:   fakeCatalog{err: store.ErrNotFound},
		Inspector: inspector,
		Committer: committer,
		MediaDir:  t.TempDir(),
	}
	if err := worker.Work(context.Background(), inspection.ScanArgs{RecordingID: 7}); err != nil {
		t.Fatalf("ScanWorker.Work for a missing original: %v", err)
	}
	if committer.calls != 0 {
		t.Fatalf("committer calls = %d, want 0", committer.calls)
	}
}

func TestScanWorkerHonorsCancellation(t *testing.T) {
	dir, relPath := writeOriginal(t, 16)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	worker, committer := newWorker(dir, relPath, 16, fakeInspector[struct{}]{name: "test-format"})
	err := worker.Work(ctx, inspection.ScanArgs{RecordingID: 7})
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("ScanWorker.Work error = %v, want context.Canceled", err)
	}
	if committer.calls != 0 {
		t.Fatalf("committer calls = %d after cancellation, want 0", committer.calls)
	}
}

func TestScanWorkerLeavesReplacedTargetUnchanged(t *testing.T) {
	dir, relPath := writeOriginal(t, 16)
	worker, committer := newWorker(dir, relPath, 16, fakeInspector[struct{}]{name: "test-format"})
	// 置き換えられた対象は store が false を返す。共通ジョブは success にする。
	committer.applied = false
	if err := worker.Work(context.Background(), inspection.ScanArgs{RecordingID: 7}); err != nil {
		t.Fatalf("ScanWorker.Work with a replaced target: %v", err)
	}
	if committer.calls != 1 {
		t.Fatalf("committer calls = %d, want 1", committer.calls)
	}
}

func TestScanWorkerReportsCommitFailure(t *testing.T) {
	dir, relPath := writeOriginal(t, 16)
	worker, committer := newWorker(dir, relPath, 16, fakeInspector[struct{}]{name: "test-format"})
	committer.err = errors.New("commit rejected")
	if err := worker.Work(context.Background(), inspection.ScanArgs{RecordingID: 7}); err == nil {
		t.Fatal("ScanWorker.Work = nil, want the commit error")
	}
}

type candidateCatalog struct{ fakeCatalog }

func (candidateCatalog) ListMissingInspectionRecordings(context.Context, int64, int32) ([]int64, error) {
	return []int64{7}, nil
}

type fakeLocator struct{ store.OriginalLocator }

func (fakeLocator) OriginalStores(context.Context, []int64) (map[int64]string, error) {
	return map[int64]string{7: "test-store"}, nil
}

type priorityEnqueuer struct{ priorities []int }

func (e *priorityEnqueuer) Enqueue(_ context.Context, args jobq.Args, opts ...jobq.EnqueueOpt) (jobq.Result, error) {
	e.priorities = append(e.priorities, jobq.EffectivePriority(args.Spec(), opts...))
	return jobq.Result{}, nil
}

// TestReconcileWorkerEnqueuesBelowTheIngestHint は、定期パスの投入が ingest のヒント
// （1 が最高）より低い優先度になることを固定する。
func TestReconcileWorkerEnqueuesBelowTheIngestHint(t *testing.T) {
	enqueuer := &priorityEnqueuer{}
	worker := &inspection.ReconcileWorker{Catalog: candidateCatalog{}, Enqueuer: enqueuer, Locator: fakeLocator{}}
	if err := worker.Work(context.Background(), inspection.ReconcileArgs{}); err != nil {
		t.Fatalf("ReconcileWorker.Work: %v", err)
	}
	if err := inspection.EnqueueScan(context.Background(), enqueuer, 8, "test-store"); err != nil {
		t.Fatalf("EnqueueScan: %v", err)
	}
	if want := []int{2, 1}; !slices.Equal(enqueuer.priorities, want) {
		t.Fatalf("priorities of [reconcile pass, ingest hint] = %v, want %v", enqueuer.priorities, want)
	}
}
