//go:build conformance

package startshift

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/fetburner/rokuban/internal/mirakc"
	"github.com/fetburner/rokuban/internal/mirakc/conformance/fixture"
	"github.com/fetburner/rokuban/internal/mirakc/conformance/harness"
	"github.com/fetburner/rokuban/internal/programid"
)

// shiftResult は 1 ケースの観測である。時間は予定の開始時刻からの相対。
type shiftResult struct {
	status     string
	failed     string
	events     []string
	recordFrom time.Duration
	recordTo   time.Duration
	target     *fixture.MarkerSpan
	preceding  *fixture.MarkerSpan
	following  *fixture.MarkerSpan
}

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

func checkShiftOutcome(t *testing.T, c fixture.ShiftCase, r shiftResult) {
	t.Helper()
	want, ok := wantShift[c.Name]
	if !ok {
		t.Fatalf("case %s has no expected outcome", c.Name)
	}
	switch want {
	case outcomeComplete, outcomeHeadLost:
		if r.status != "finished" || r.target == nil {
			t.Fatalf("status=%s%s, target markers=%v, want a finished record with the target", r.status, r.failed, r.target != nil)
		}
		head := r.target.First - c.TargetStart
		tail := c.TargetEnd - r.target.Last - 20*time.Millisecond
		if tail > 500*time.Millisecond || r.target.Gaps > 0 {
			t.Fatalf("tail lost %s, gaps %s, want the target to the end", tail, r.target.Gaps)
		}
		if want == outcomeComplete && head > 1500*time.Millisecond {
			t.Fatalf("head lost %s, want the target from its start", head)
		}
		// 予定の 25 秒前に始まった内容は、チューナーを開く予定の 15 秒前より前の約 10 秒が欠ける。
		if want == outcomeHeadLost && (head < 7*time.Second || head > 11*time.Second) {
			t.Fatalf("head lost %s, want about the 10s aired before the tuner opened", head)
		}
	case outcomeFailedNow:
		if r.status != "failed" || r.failed != "(need-rescheduling)" || r.target != nil {
			t.Fatalf("status=%s%s, target markers=%v, want failed(need-rescheduling) without the target", r.status, r.failed, r.target != nil)
		}
	case outcomeNotStopped:
		if r.status != "recording" {
			t.Fatalf("status=%s%s, want still recording after the target ended", r.status, r.failed)
		}
	}
}

// TestStartShift は、予約対象の内容が予定からずれて流れるときに、mirakc の録画が
// 内容のどこを取りこぼすかを、内容の印（EIT とは独立した真値）で測る。
// ケースは別々のコンテナで並行に走らせる（1 ケースは予約から終了まで約 2 分）。
func TestStartShift(t *testing.T) {
	var mu sync.Mutex
	results := map[string]shiftResult{}
	t.Run("cases", func(t *testing.T) {
		for _, c := range fixture.ShiftCases {
			t.Run(c.Name, func(t *testing.T) {
				t.Parallel()
				r := runShiftCase(t, c)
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
		if r.target != nil {
			head = fmtDur(r.target.First - c.TargetStart)
			tail = fmtDur(c.TargetEnd - r.target.Last - 20*time.Millisecond)
			gaps = fmtDur(r.target.Gaps)
		}
		fmt.Fprintf(&b, "| %s | %s〜%s | %s%s | %s〜%s | %s | %s | %s | %s | %s | %s | %s |\n",
			c.Name, fmtDur(c.TargetStart), fmtDur(c.TargetEnd), r.status, r.failed, fmtDur(r.recordFrom), fmtDur(r.recordTo),
			head, tail, gaps, spanSeconds(r.preceding), spanSeconds(r.following), markerRange(r), strings.Join(r.events, ","))
	}
	t.Logf("start shift\n%s", b.String())
}

func markerRange(r shiftResult) string {
	var first, last *time.Duration
	for _, s := range []*fixture.MarkerSpan{r.preceding, r.target, r.following} {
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

func runShiftCase(t *testing.T, c fixture.ShiftCase) shiftResult {
	t.Helper()
	dir := harness.TestDir(t)
	tunerBin := harness.BuildFixtureTuner(t, dir)
	container := harness.StartMirakc(t, dir, tunerBin, c.Name)
	client := mirakc.NewClient(container.BaseURL, nil)
	ctx := context.Background()
	serviceID := programid.ServiceID(fixture.NetworkID, fixture.ServiceID)
	programID := programid.ComposeProgramID(fixture.NetworkID, fixture.ServiceID, fixture.EventID)
	harness.WaitForService(t, ctx, client, serviceID)

	events := make(chan mirakc.Event, 256)
	sseCtx, stopSSE := context.WithCancel(ctx)
	defer stopSSE()
	go func() { _ = client.Subscribe(sseCtx, events, nil) }()

	scheduled := scheduleEarlyInCycle(t, ctx, client, programID)
	var result shiftResult
	deadline := scheduled.Add(fixture.ShiftScheduledDuration + 75*time.Second)
	var record *mirakc.Record
	for time.Now().Before(deadline) {
		drainShiftEvents(events, programID, &result)
		if r, ok := findShiftRecord(ctx, client, programID); ok {
			record = &r
			if r.Recording.Status == "finished" || r.Recording.Status == "failed" {
				break
			}
		}
		time.Sleep(500 * time.Millisecond)
	}
	drainShiftEvents(events, programID, &result)
	if record == nil {
		result.status = "record なし"
		return result
	}
	result.status = record.Recording.Status
	if record.Recording.FailedReason != nil {
		result.failed = "(" + record.Recording.FailedReason.Type + ")"
	}
	result.recordFrom = record.Recording.StartTime.Time().Sub(scheduled)
	if record.Recording.EndTime != nil {
		result.recordTo = record.Recording.EndTime.Time().Sub(scheduled)
	}
	body, _, err := client.StreamRecord(ctx, record.ID, 0)
	if err != nil {
		t.Logf("streaming record %s: %v", record.ID, err)
		return result
	}
	defer func() { _ = body.Close() }()
	spans, err := fixture.ReadMarkers(body)
	if err != nil {
		t.Fatalf("reading markers: %v", err)
	}
	result.target = spans[fixture.MarkerTarget]
	result.preceding = spans[fixture.MarkerPreceding]
	result.following = spans[fixture.MarkerFollowing]
	return result
}

// scheduleEarlyInCycle は、予定の開始が 42〜58 秒先に見えている周期の先頭で予約する。
// EIT schedule を予定の 40 秒前に更新するケースがあるので、それより前に予約を作る。
func scheduleEarlyInCycle(t *testing.T, ctx context.Context, client *mirakc.Client, programID int64) time.Time {
	t.Helper()
	deadline := time.Now().Add(harness.EPGBootstrapTimeout + 4*time.Minute)
	for time.Now().Before(deadline) {
		programs, err := client.ListPrograms(ctx)
		if err == nil {
			for _, p := range programs {
				if p.ID != programID || p.StartAt == nil {
					continue
				}
				lead := time.Until(p.StartAt.Time())
				if lead < 42*time.Second || lead > 58*time.Second {
					continue
				}
				created, err := client.CreateSchedule(ctx, mirakc.ScheduleInput{
					ProgramID: programID,
					Options:   mirakc.Options{ContentPath: new("conformance/start-shift.ts"), Priority: 1},
					Tags:      []string{mirakc.ProgramTag(programID)},
				})
				if err != nil {
					t.Fatalf("CreateSchedule(programId=%d): %v", programID, err)
				}
				if created.Program.StartAt == nil || !created.Program.StartAt.Time().Equal(p.StartAt.Time()) {
					t.Fatalf("CreateSchedule の startAt が一覧と違う: %v と %v", created.Program.StartAt, p.StartAt)
				}
				return p.StartAt.Time()
			}
		}
		time.Sleep(500 * time.Millisecond)
	}
	t.Fatalf("programId=%d の予定の開始が 42〜58 秒先に見える時点が来なかった", programID)
	return time.Time{}
}

func findShiftRecord(ctx context.Context, client *mirakc.Client, programID int64) (mirakc.Record, bool) {
	records, err := client.ListRecords(ctx)
	if err != nil {
		return mirakc.Record{}, false
	}
	for _, r := range records {
		if r.Program.ID == programID {
			return r, true
		}
	}
	return mirakc.Record{}, false
}

func drainShiftEvents(events <-chan mirakc.Event, programID int64, result *shiftResult) {
	for {
		select {
		case e := <-events:
			if !strings.HasPrefix(e.Type, "recording.") || e.Type == "recording.record-saved" {
				continue
			}
			var data struct {
				ProgramID int64 `json:"programId"`
				Reason    *struct {
					Type string `json:"type"`
				} `json:"reason"`
			}
			if err := json.Unmarshal(e.Data, &data); err != nil || data.ProgramID != programID {
				continue
			}
			name := strings.TrimPrefix(e.Type, "recording.")
			if data.Reason != nil {
				name += "(" + data.Reason.Type + ")"
			}
			result.events = append(result.events, name)
		default:
			return
		}
	}
}
