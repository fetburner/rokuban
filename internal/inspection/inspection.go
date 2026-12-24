// Package inspection runs the post-commit, read-only inspection of an original.
//
// The job, its convergence, and the identity check of the target original are
// format independent. Format-specific parsing and detail rows are supplied by an
// Inspector and a Committer; the TS adapter lives in internal/tsscan. A completed
// inspection is recorded in media_asset_inspections, and that completion — not the
// quality verdict in the format's detail tables — is what the original-retention
// predicate consults.
//
// The job kind and physical queue remain "ts_scan": queued rows and the per-store
// queue names are durable identifiers, so renaming them would strand in-flight
// jobs. A second format adds an inspector and a committer without changing this
// package, the delete predicate, or the queue.
package inspection

import (
	"context"
	"errors"
	"fmt"
	"io"
	"time"

	"github.com/fetburner/rokuban/internal/jobq"
	"github.com/fetburner/rokuban/internal/jobs"
	"github.com/fetburner/rokuban/internal/store"
)

// ErrUnsupportedOriginal is returned by an Inspector when the bytes are not the
// inspector's format. The worker writes no completion record for it, so the
// original neither counts as inspected nor becomes deletable.
var ErrUnsupportedOriginal = errors.New("original is not in the inspector's format")

// ScanArgs identifies an original to inspect.
type ScanArgs struct {
	RecordingID int64 `json:"recording_id"`
	// Store は原本のコピーがある置き場。投入側が選び、物理キュー `ts_scan_{store}` を決める。
	Store string `json:"store"`
}

// QueueStore returns the store whose queue runs this inspection.
func (a ScanArgs) QueueStore() string { return a.Store }

// Kind returns the job kind for a single inspection.
func (ScanArgs) Kind() string { return "ts_scan" }

// Spec returns the inspection queue, six-hour timeout, default retry limit, and coalescing hint.
// The timeout is the attempt's context deadline. Unverified: the
// longest original and the read throughput were not measured. If six hours is too short,
// a long original's inspection times out and is retried forever. An inspection is idempotent and
// restartable, so a timeout only costs a retry.
func (ScanArgs) Spec() jobq.Spec {
	return jobq.Spec{
		Queue: jobs.TSScanQueue,
		Timeout: func(jobq.Args) time.Duration {
			return 6 * time.Hour
		},
		Coalesce: true,
		Priority: 1,
	}
}

// ReconcileArgs requests one page of original assets that need an inspection.
type ReconcileArgs struct {
	AfterRecordingID int64 `json:"after_recording_id,omitempty"`
}

// Kind returns the job kind for the inspection reconciliation pass.
func (ReconcileArgs) Kind() string { return "ts_scan_reconcile" }

// Spec returns the scan queue, five-minute timeout, and coalescing hint.
// Failed passes are not retried; the next periodic enqueue retries them.
func (ReconcileArgs) Spec() jobq.Spec {
	return jobq.Spec{
		Queue: jobs.CleanupQueue,
		Timeout: func(jobq.Args) time.Duration {
			return 5 * time.Minute
		},
		MaxAttempts: 1,
		Coalesce:    true,
		Priority:    1,
	}
}

var (
	_ jobq.Args = ScanArgs{}
	_ jobq.Args = ReconcileArgs{}
)

// EnqueueScan inserts a best-effort hint for the committed original of recordingID.
// The periodic reconcile pass remains the source of truth if this insert fails.
// opts are passed to the enqueuer; without them the job runs at ScanArgs.Spec().Priority.
func EnqueueScan(ctx context.Context, enqueuer jobq.Enqueuer, recordingID int64, storeName string, opts ...jobq.EnqueueOpt) error {
	if enqueuer == nil {
		return errors.New("original inspection enqueuer is nil")
	}
	if _, err := enqueuer.Enqueue(ctx, ScanArgs{RecordingID: recordingID, Store: storeName}, opts...); err != nil {
		return fmt.Errorf("inserting original inspection for recording %d: %w", recordingID, err)
	}
	return nil
}

// Inspector reads an original's bytes for one format. Implementations must verify
// that the bytes are their format before returning details; when they are not,
// Inspect returns ErrUnsupportedOriginal and the worker writes no result.
type Inspector[T any] interface {
	// Name is the stable key recorded in media_asset_inspections.inspector. The
	// store reads it back to tell which inspector's detail rows are current.
	Name() string
	// Inspect reads r to EOF. The worker rechecks the read length against the
	// original's size, so a partial read is not a completed inspection.
	Inspect(ctx context.Context, r io.Reader) (T, error)
}

// Committer writes an inspector's details and the shared completion record in one
// transaction. It returns false, without writing, when the source is no longer an
// active original or its content revision or size changed since selection.
type Committer[T any] interface {
	CommitInspection(ctx context.Context, source store.InspectionSource, readSizeBytes int64, details T) (bool, error)
}
