package inspection

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"time"

	"github.com/fetburner/rokuban/internal/jobq"
	"github.com/fetburner/rokuban/internal/jobs"
	"github.com/fetburner/rokuban/internal/mediapath"
	"github.com/fetburner/rokuban/internal/metrics"
	"github.com/fetburner/rokuban/internal/store"
)

const (
	reconcileRowLimit = 1000
	// reconcileScanPriority は定期パスが積む検査の優先度で、ingest のヒント
	// （ScanArgs.Spec の 1）より低い。検査の版を上げると原本が残る全録画がこのパスの
	// 候補になる。同じ優先度だと、同時 1 件の ts_scan で全原本の読み直しが先に並び、
	// 新しい録画の検査（ドロップ統計と、until_encoded の原本の削除の前提）が待たされる。
	reconcileScanPriority = 2
)

// ScanWorker reads an active original and replaces the inspector's details and
// the shared completion record atomically.
type ScanWorker[T any] struct {
	Catalog   store.InspectionCatalog
	Inspector Inspector[T]
	Committer Committer[T]
	MediaDir  string
}

// Work reads an original from byte zero, then replaces the inspector's details
// and the completion record in one database transaction. ScanArgs.Spec().Timeout
// bounds the attempt so the queue adapter can recover it after process death. A
// size change during the read leaves the original eligible for the next reconcile
// pass.
func (w *ScanWorker[T]) Work(ctx context.Context, args ScanArgs) error {
	started := time.Now()
	result := "failure"
	defer func() {
		// The rokuban_ts_scan_* names are kept after the move to the shared job so
		// existing dashboards and alerts keep working; today only TS is inspected.
		metrics.TSScanDuration.Observe(time.Since(started).Seconds())
		metrics.TSScanJobs.WithLabelValues(result).Inc()
	}()

	source, err := w.Catalog.GetActiveOriginalForInspection(ctx, args.RecordingID)
	if errors.Is(err, store.ErrNotFound) {
		result = "success"
		return nil
	}
	if err != nil {
		return fmt.Errorf("loading active original for recording %d: %w", args.RecordingID, err)
	}

	details, read, err := inspectFile(ctx, w.MediaDir, source.RelPath, source.SizeBytes, w.Inspector)
	if err != nil {
		return fmt.Errorf("inspecting original media asset %d: %w", source.ID, err)
	}
	if _, err := w.Committer.CommitInspection(ctx, source, read, details); err != nil {
		return fmt.Errorf("recording inspection for media asset %d: %w", source.ID, err)
	}
	result = "success"
	return nil
}

// ReconcileWorker enqueues missing or stale inspections from the current database state.
type ReconcileWorker struct {
	Catalog  store.InspectionCatalog
	Enqueuer jobq.Enqueuer
	// Locator は原本のコピーがある置き場を返し、検査を積む物理キューの置き場を決める。
	Locator  store.OriginalLocator
	RowLimit int32
	// Markers は全件パスの完走時刻を記録する。nil は記録を呼ばない部分テストでのみ許容する。
	Markers store.LoopMarkers
}

// Work enqueues one bounded window and persists the next page in a continuation job.
func (w *ReconcileWorker) Work(ctx context.Context, args ReconcileArgs) error {
	if w.Enqueuer == nil {
		return fmt.Errorf("original inspection reconcile: job enqueuer is nil")
	}
	rowLimit := w.RowLimit
	if rowLimit <= 0 {
		rowLimit = reconcileRowLimit
	}
	rows, err := w.Catalog.ListMissingInspectionRecordings(ctx, args.AfterRecordingID, rowLimit)
	if err != nil {
		return fmt.Errorf("listing originals that need inspections: %w", err)
	}
	stores, err := w.Locator.OriginalStores(ctx, rows)
	if err != nil {
		return fmt.Errorf("locating originals for inspections: %w", err)
	}
	for _, recordingID := range rows {
		storeName, ok := stores[recordingID]
		if !ok {
			// コピーが消えた録画は、次のパスが引き直す。
			slog.Error("ts_scan_reconcile: no active original copy to choose a store from", "recording_id", recordingID)
			continue
		}
		if err := EnqueueScan(ctx, w.Enqueuer, recordingID, storeName, jobq.Priority(reconcileScanPriority)); err != nil {
			slog.Error("ts_scan_reconcile: failed to enqueue inspection", "recording_id", recordingID, "err", err)
		}
	}

	var continuationAfter int64
	if int32(len(rows)) >= rowLimit {
		continuationAfter = rows[len(rows)-1]
		jobs.EnqueueContinuation(ctx, w.Enqueuer, ReconcileArgs{AfterRecordingID: continuationAfter},
			"candidate window is full; continuation enqueued",
			[]any{"after_recording_id", continuationAfter},
			[]any{"row_limit", rowLimit})
	}
	if len(rows) > 0 {
		slog.Info("ts_scan_reconcile: pass complete", "candidates", len(rows),
			"row_limit", rowLimit, "continuation_after", continuationAfter)
	}
	if w.Markers != nil {
		if err := w.Markers.MarkReconcilePass(ctx, store.ReconcilePassTSScan); err != nil {
			return fmt.Errorf("original inspection reconcile: marking completed pass: %w", err)
		}
	}
	return nil
}

// inspectFile opens an original and hands it to the inspector. It rejects a file
// whose size differs from wantSize before reading, so a persistent mismatch does
// not cost a full read on every retry and reconcile pass.
func inspectFile[T any](ctx context.Context, mediaDir, relPath string, wantSize int64, inspector Inspector[T]) (T, int64, error) {
	var zero T
	path, err := mediapath.Resolve(mediaDir, relPath)
	if err != nil {
		return zero, 0, fmt.Errorf("resolving original path: %w", err)
	}
	f, err := os.Open(path)
	if err != nil {
		return zero, 0, fmt.Errorf("opening original: %w", err)
	}
	defer func() { _ = f.Close() }()
	info, err := f.Stat()
	if err != nil {
		return zero, 0, fmt.Errorf("stating original: %w", err)
	}
	if !info.Mode().IsRegular() {
		return zero, 0, fmt.Errorf("original is not a regular file: %s", path)
	}

	if info.Size() != wantSize {
		return zero, 0, fmt.Errorf("original size differs from database: database=%d file=%d", wantSize, info.Size())
	}

	counter := &countingReader{reader: contextReader{ctx: ctx, reader: f}}
	details, err := inspector.Inspect(ctx, counter)
	if err != nil {
		return zero, counter.read, err
	}
	if counter.read != info.Size() {
		return zero, counter.read, fmt.Errorf("original size changed during inspection: before=%d read=%d", info.Size(), counter.read)
	}
	return details, counter.read, nil
}

type countingReader struct {
	reader io.Reader
	read   int64
}

func (r *countingReader) Read(p []byte) (int, error) {
	n, err := r.reader.Read(p)
	r.read += int64(n)
	return n, err
}

type contextReader struct {
	ctx    context.Context
	reader io.Reader
}

func (r contextReader) Read(p []byte) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	return r.reader.Read(p)
}
