package tsscan

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
	"strings"
	"testing"

	"github.com/fetburner/rokuban/internal/store"
)

type fakeTSInspection struct {
	store.TSInspection
	applied bool
	err     error
}

func (f fakeTSInspection) CommitTSInspection(context.Context, store.InspectionSource, string, int64, store.TSDetails) (bool, error) {
	return f.applied, f.err
}

// アンカーを採れなかった原本と理由は、検査の完了を書けたときだけログに残る。
func TestCommitterLogsWhyTheClockAnchorIsMissing(t *testing.T) {
	// slog の既定の logger を差し替えるので、並列にしない。
	previous := slog.Default()
	t.Cleanup(func() { slog.SetDefault(previous) })
	for _, tc := range []struct {
		name    string
		reason  string
		applied bool
		err     error
		logged  bool
	}{
		{name: "applied with a reason", reason: "tot_not_seen", applied: true, logged: true},
		{name: "applied with an anchor", applied: true},
		{name: "not applied", reason: "tot_not_seen"},
		{name: "commit failed", reason: "tot_not_seen", applied: true, err: errors.New("rejected")},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var logs bytes.Buffer
			slog.SetDefault(slog.New(slog.NewTextHandler(&logs, nil)))
			committer := Committer{Media: fakeTSInspection{applied: tc.applied, err: tc.err}}
			source := store.InspectionSource{MediaAsset: store.MediaAsset{ID: 4321}}
			if _, err := committer.CommitInspection(context.Background(), source, 1, Details{ClockAnchorMissing: tc.reason}); !errors.Is(err, tc.err) {
				t.Fatalf("CommitInspection error = %v, want %v", err, tc.err)
			}
			got := logs.String()
			if !tc.logged {
				if got != "" {
					t.Fatalf("log = %q, want none", got)
				}
				return
			}
			for _, want := range []string{"level=INFO", "media_asset_id=4321", "reason=tot_not_seen"} {
				if !strings.Contains(got, want) {
					t.Errorf("log = %q, want it to contain %q", got, want)
				}
			}
		})
	}
}
