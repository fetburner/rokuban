//go:build conformance

package pathology

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/fetburner/rokuban/internal/mirakc"
	"github.com/fetburner/rokuban/internal/mirakc/conformance/fixture"
	"github.com/fetburner/rokuban/internal/mirakc/conformance/harness"
	"github.com/fetburner/rokuban/internal/programid"
	"github.com/fetburner/rokuban/internal/ptr"
)

// ContentResult は、内容の印を流すケース 1 つの観測である。時間は予定の開始時刻からの相対。
type ContentResult struct {
	Status     string
	Failed     string
	Events     []string
	RecordFrom time.Duration
	RecordTo   time.Duration
	// ScheduledName は予約を作った時点で mirakc が返した番組名、RecordedName と
	// RecordedEventID は録画が終わった時点の record が持つ番組名と event_id。
	ScheduledName   string
	RecordedName    string
	RecordedEventID int
	Target          *fixture.MarkerSpan
	Other           *fixture.MarkerSpan
	Preceding       *fixture.MarkerSpan
	Following       *fixture.MarkerSpan
}

// RunContentCase は 1 ケースを専用の mirakc コンテナで予約から終了まで観測する。
// 予定の開始は、予約が周期の先頭（予定の 42〜58 秒前）に作れる周期に置く。
func RunContentCase(t *testing.T, c fixture.ShiftCase) ContentResult {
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

	scheduled, scheduledName := scheduleEarlyInCycle(t, ctx, client, programID, "conformance/"+c.Name+".ts")
	result := ContentResult{ScheduledName: scheduledName}
	deadline := scheduled.Add(fixture.ShiftScheduledDuration + 75*time.Second)
	var record *mirakc.Record
	for time.Now().Before(deadline) {
		drainContentEvents(events, programID, &result)
		if r, ok := findContentRecord(ctx, client, programID); ok {
			record = &r
			if r.Recording.Status == "finished" || r.Recording.Status == "failed" {
				break
			}
		}
		time.Sleep(500 * time.Millisecond)
	}
	drainContentEvents(events, programID, &result)
	if record == nil {
		result.Status = "record なし"
		return result
	}
	result.Status = record.Recording.Status
	result.RecordedName = ptr.Deref(record.Program.Name)
	result.RecordedEventID = record.Program.EventID
	if record.Recording.FailedReason != nil {
		result.Failed = "(" + record.Recording.FailedReason.Type + ")"
	}
	result.RecordFrom = record.Recording.StartTime.Time().Sub(scheduled)
	if record.Recording.EndTime != nil {
		result.RecordTo = record.Recording.EndTime.Time().Sub(scheduled)
	}
	if result.Status == "recording" {
		// 録画中の record を流すと、録画が終わるまで読み続けてしまう。
		return result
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
	result.Other = spans[fixture.MarkerOther]
	result.Target = spans[fixture.MarkerTarget]
	result.Preceding = spans[fixture.MarkerPreceding]
	result.Following = spans[fixture.MarkerFollowing]
	return result
}

// scheduleEarlyInCycle は、予定の開始が 42〜58 秒先に見えている周期の先頭で予約する。
// EIT schedule を予定の 40 秒前に更新するケースがあるので、それより前に予約を作る。
func scheduleEarlyInCycle(t *testing.T, ctx context.Context, client *mirakc.Client, programID int64, contentPath string) (time.Time, string) {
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
					Options:   mirakc.Options{ContentPath: new(contentPath), Priority: 1},
					Tags:      []string{mirakc.ProgramTag(programID)},
				})
				if err != nil {
					t.Fatalf("CreateSchedule(programId=%d): %v", programID, err)
				}
				if created.Program.StartAt == nil || !created.Program.StartAt.Time().Equal(p.StartAt.Time()) {
					t.Fatalf("CreateSchedule の startAt が一覧と違う: %v と %v", created.Program.StartAt, p.StartAt)
				}
				return p.StartAt.Time(), ptr.Deref(created.Program.Name)
			}
		}
		time.Sleep(500 * time.Millisecond)
	}
	t.Fatalf("programId=%d の予定の開始が 42〜58 秒先に見える時点が来なかった", programID)
	return time.Time{}, ""
}

func findContentRecord(ctx context.Context, client *mirakc.Client, programID int64) (mirakc.Record, bool) {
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

func drainContentEvents(events <-chan mirakc.Event, programID int64, result *ContentResult) {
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
			result.Events = append(result.Events, name)
		default:
			return
		}
	}
}
