package tsscan

import (
	"context"
	"fmt"
	"io"
	"log/slog"
	"slices"

	"github.com/fetburner/rokuban/internal/inspection"
	"github.com/fetburner/rokuban/internal/metrics"
	"github.com/fetburner/rokuban/internal/store"
	"github.com/fetburner/rokuban/internal/tsstat"
)

// Details is the TS-specific result of inspecting an original. It is written by
// Committer together with the shared completion record, never as generic JSON.
type Details struct {
	store.TSDetails
	// ClockAnchorMissing はアンカーが無い理由（tsstat.ClockAnchorMissing）。あれば空。
	ClockAnchorMissing string
}

// Inspector parses a transport stream and returns per-PID statistics.
type Inspector struct{}

var _ inspection.Inspector[Details] = Inspector{}

// Name returns the key recorded with the completion record.
func (Inspector) Name() string { return InspectorName }

// Inspect feeds r to the statistics counter exactly as the pre-inspection scan
// did. The counter resyncs on the next sync byte after damaged or missing bytes,
// so a recording with corruption still yields statistics and a completion.
//
// The format is already fixed at ingest from the supplier's content.type, so the
// bytes are not sniffed here. ErrUnsupportedOriginal is returned only when the
// whole file yields no counted TS packet: a completion with empty statistics
// would otherwise let the original be deleted without any inspection evidence.
func (Inspector) Inspect(_ context.Context, r io.Reader) (Details, error) {
	counter := tsstat.NewCounter(io.Discard)
	if _, err := io.Copy(counter, r); err != nil {
		return Details{}, fmt.Errorf("reading original: %w", err)
	}
	if len(counter.Stats()) == 0 {
		return Details{}, fmt.Errorf("%w: no transport stream packet in the file", inspection.ErrUnsupportedOriginal)
	}

	metrics.TSScanDroppedPackets.Add(float64(counter.TotalDrops()))
	metrics.TSScanErrorPackets.Add(float64(counter.TotalErrors()))
	metrics.TSScanScrambledPackets.Add(float64(counter.TotalScrambled()))

	stats, positions := scanResults(counter)
	details := Details{
		TSDetails:          store.TSDetails{Stats: stats, Positions: positions},
		ClockAnchorMissing: counter.ClockAnchorMissing(),
	}
	if anchor, ok := counter.ClockAnchor(); ok {
		details.ClockAnchor = &store.ClockAnchor{
			JSTTime: anchor.JSTTime, PCRBase: int64(anchor.PCRBase),
			ElapsedMs: anchor.ElapsedMs, PCRInvalidAtByte: anchor.PCRInvalidAtByte,
		}
	}
	if pts, ok := counter.FirstVideoPTS(); ok {
		v := int64(pts)
		details.VideoStartPTS = &v
	}
	return details, nil
}

// Committer writes TS details and the shared completion record atomically.
type Committer struct {
	Media store.TSInspection
}

var _ inspection.Committer[Details] = Committer{}

// CommitInspection records the TS inspector key with the details.
func (c Committer) CommitInspection(ctx context.Context, source store.InspectionSource, readSizeBytes int64, details Details) (bool, error) {
	applied, err := c.Media.CommitTSInspection(ctx, source, InspectorName, readSizeBytes, details.TSDetails)
	if err == nil && applied && details.ClockAnchorMissing != "" {
		metrics.TSScanMissingClockAnchors.WithLabelValues(details.ClockAnchorMissing).Inc()
		// --once の検査 Pod は scrape されないので、どの原本がなぜ採れなかったかはログに残す。
		slog.Info("ts_scan: no clock anchor", "media_asset_id", source.ID, "reason", details.ClockAnchorMissing)
	}
	return applied, err
}

func scanResults(counter *tsstat.Counter) ([]store.RecordingDropStat, []store.RecordingDropPosition) {
	stats := counter.Stats()
	pids := make([]int, 0, len(stats))
	for pid := range stats {
		pids = append(pids, pid)
	}
	slices.Sort(pids)

	statRows := make([]store.RecordingDropStat, 0, len(pids))
	positionRows := make([]store.RecordingDropPosition, 0)
	for _, pid := range pids {
		stat := stats[pid]
		var pidType *string
		if stat.Type != "" {
			t := stat.Type
			pidType = &t
		}
		statRows = append(statRows, store.RecordingDropStat{
			Pid: int32(pid), Packets: stat.Packets, Drops: stat.Drops,
			Errors: stat.Errors, Scrambled: stat.Scrambled, PidType: pidType,
		})
		for _, position := range stat.Positions {
			positionRows = append(positionRows, store.RecordingDropPosition{
				ByteOffset: position.ByteOffset, Pid: int32(pid), ElapsedMs: position.ElapsedMs,
			})
		}
	}
	return statRows, positionRows
}
