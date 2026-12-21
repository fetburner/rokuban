//go:build conformance

package startshift

import (
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/fetburner/rokuban/internal/mirakc/conformance/fixture"
	"github.com/fetburner/rokuban/internal/mirakc/conformance/pathology"
)

// shiftOutcome は pin に対して観測した結果の種類である。
type shiftOutcome int

const (
	// outcomeComplete は予約対象の内容を先頭から末尾まで録った。
	outcomeComplete shiftOutcome = iota
	// outcomeHeadLost はチューナーを開く前に始まった分だけ先頭が欠けた。
	outcomeHeadLost
	// outcomeFailedNow はチューナーを開いた時点で待たずに失敗した。
	outcomeFailedNow
	// outcomeNotStopped は予約対象が終わっても録画が止まらなかった。
	outcomeNotStopped
)

// wantShift は pin（mirakc 4.0.0-dev.0 相当）で 2 回測って一致した結果である。
// 逸脱したら mirakc 側の変化として docs/recording/delegation.md を見直す。
var wantShift = map[string]shiftOutcome{
	"shift-on-time":                                outcomeComplete,
	"shift-late-8s":                                outcomeComplete,
	"shift-late-8s-pf-lag-3s":                      outcomeComplete,
	"shift-early-8s":                               outcomeComplete,
	"shift-early-25s":                              outcomeHeadLost,
	"shift-late-20s-not-in-pf":                     outcomeFailedNow,
	"shift-late-20s-schedule-updated":              outcomeComplete,
	"shift-end-extended-10s":                       outcomeNotStopped,
	"shift-end-extended-10s-pf-defined":            outcomeComplete,
	"shift-end-extended-10s-defined-5s-before-end": outcomeNotStopped,
	"shift-end-extended-10s-schedule-updated":      outcomeNotStopped,
	"shift-late-8s-schedule-updated-at-start":      outcomeComplete,
}

func checkShiftOutcome(t *testing.T, c fixture.ShiftCase, r pathology.ContentResult) {
	t.Helper()
	want, ok := wantShift[c.Name]
	if !ok {
		t.Fatalf("case %s has no expected outcome", c.Name)
	}
	switch want {
	case outcomeComplete, outcomeHeadLost:
		if r.Status != "finished" || r.Target == nil {
			t.Fatalf("status=%s%s, target markers=%v, want a finished record with the target", r.Status, r.Failed, r.Target != nil)
		}
		head := r.Target.First - c.TargetStart
		tail := c.TargetEnd - r.Target.Last - 20*time.Millisecond
		if tail > 500*time.Millisecond || r.Target.Gaps > 0 {
			t.Fatalf("tail lost %s, gaps %s, want the target to the end", tail, r.Target.Gaps)
		}
		if want == outcomeComplete && head > 1500*time.Millisecond {
			t.Fatalf("head lost %s, want the target from its start", head)
		}
		// 予定の 25 秒前に始まった内容は、チューナーを開く予定の 15 秒前より前の約 10 秒が欠ける。
		if want == outcomeHeadLost && (head < 7*time.Second || head > 11*time.Second) {
			t.Fatalf("head lost %s, want about the 10s aired before the tuner opened", head)
		}
	case outcomeFailedNow:
		if r.Status != "failed" || r.Failed != "(need-rescheduling)" || r.Target != nil {
			t.Fatalf("status=%s%s, target markers=%v, want failed(need-rescheduling) without the target", r.Status, r.Failed, r.Target != nil)
		}
	case outcomeNotStopped:
		if r.Status != "recording" {
			t.Fatalf("status=%s%s, want still recording after the target ended", r.Status, r.Failed)
		}
	}
}

// TestStartShift は、予約対象の内容が予定からずれて流れるときに、mirakc の録画が
// 内容のどこを取りこぼすかを、内容の印（EIT とは独立した真値）で測る。
// ケースは別々のコンテナで並行に走らせる（1 ケースは予約から終了まで約 2 分）。
func TestStartShift(t *testing.T) {
	var mu sync.Mutex
	results := map[string]pathology.ContentResult{}
	t.Run("cases", func(t *testing.T) {
		for _, c := range fixture.ShiftCases {
			t.Run(c.Name, func(t *testing.T) {
				t.Parallel()
				r := pathology.RunContentCase(t, c)
				mu.Lock()
				results[c.Name] = r
				mu.Unlock()
				checkShiftOutcome(t, c, r)
			})
		}
	})
	var b strings.Builder
	b.WriteString("| ケース | 内容の区間 | 状態 | record の開始〜終了 | 予約対象の先頭の欠け | 末尾の欠け | 途中の欠け | 前番組 | 次番組 | 印の範囲 | イベント |\n")
	for _, c := range fixture.ShiftCases {
		r, ok := results[c.Name]
		if !ok {
			continue
		}
		head, tail, gaps := "全欠け", "-", "-"
		if r.Target != nil {
			head = fmtDur(r.Target.First - c.TargetStart)
			tail = fmtDur(c.TargetEnd - r.Target.Last - 20*time.Millisecond)
			gaps = fmtDur(r.Target.Gaps)
		}
		fmt.Fprintf(&b, "| %s | %s〜%s | %s%s | %s〜%s | %s | %s | %s | %s | %s | %s | %s |\n",
			c.Name, fmtDur(c.TargetStart), fmtDur(c.TargetEnd), r.Status, r.Failed, fmtDur(r.RecordFrom), fmtDur(r.RecordTo),
			head, tail, gaps, spanSeconds(r.Preceding), spanSeconds(r.Following), markerRange(r), strings.Join(r.Events, ","))
	}
	t.Logf("start shift\n%s", b.String())
}

func markerRange(r pathology.ContentResult) string {
	var first, last *time.Duration
	for _, s := range []*fixture.MarkerSpan{r.Preceding, r.Target, r.Following} {
		if s == nil {
			continue
		}
		if first == nil || s.First < *first {
			first = &s.First
		}
		if last == nil || s.Last > *last {
			last = &s.Last
		}
	}
	if first == nil {
		return "-"
	}
	return fmtDur(*first) + "〜" + fmtDur(*last)
}

func fmtDur(d time.Duration) string {
	return fmt.Sprintf("%.1fs", d.Seconds())
}

func spanSeconds(s *fixture.MarkerSpan) string {
	if s == nil {
		return "0s"
	}
	return fmt.Sprintf("%.1fs", float64(s.Count)*0.02)
}
