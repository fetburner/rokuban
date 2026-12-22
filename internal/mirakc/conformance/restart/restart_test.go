//go:build conformance

// Package restart は、録画中や録画の開始の前後に mirakc 自身を止めて起こしたとき、
// record・schedule・イベント・録画の中身がどうなるかを測る。
package restart

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/fetburner/rokuban/internal/mirakc"
	"github.com/fetburner/rokuban/internal/mirakc/conformance/fixture"
	"github.com/fetburner/rokuban/internal/mirakc/conformance/harness"
	"github.com/fetburner/rokuban/internal/programid"
)

// restartCase は止める操作と時刻を、予定の開始からの相対時間で表す。
type restartCase struct {
	name string
	// stopAt に止め、startAt に起こす。startAt が 0 なら止まった直後に起こす。
	stopAt, startAt time.Duration
	kill            bool
	// epgCache は EPG を保存する設定で起こす。
	epgCache bool
}

// stopGrace は SIGTERM の後に docker が SIGKILL を送るまでの猶予（docker stop -t）。
const stopGrace = 30 * time.Second

var restartCases = withAndWithoutEPGCache([]restartCase{
	{name: "sigterm-before-start", stopAt: -25 * time.Second},
	{name: "down-across-start", stopAt: -20 * time.Second, startAt: 20 * time.Second},
	{name: "sigterm-during-recording", stopAt: 30 * time.Second},
	{name: "sigkill-during-recording", stopAt: 30 * time.Second, kill: true},
})

func withAndWithoutEPGCache(cases []restartCase) []restartCase {
	out := append([]restartCase(nil), cases...)
	for _, c := range cases {
		c.name += "-epg-cache"
		c.epgCache = true
		out = append(out, c)
	}
	return out
}

// wantRestart は pin（mirakc 4.0.0-dev.0 相当）で観測した結果である。
// status が空なら record は作られない。targetFrom / targetTo は録画に入った予約対象の
// 内容の範囲（予定の開始からの秒）で、±3 秒まで許す。rokuban は Rokuban の record_sweep と
// ingest を通した後の recordings 行の状態で、original は原本が commit されたか（EPG を
// 保存する設定のケースだけ測る）。
var wantRestart = map[string]struct {
	status               string
	targetFrom, targetTo float64
	rokuban              string
	original             bool
}{
	// EPG を保存しないと、起こし直した直後の EPG は空で、mirakc は予約を消す。
	"sigterm-before-start": {},
	"down-across-start":    {},
	// 録画中の SIGTERM は 2 秒ほどで終わり、record は止めた時刻で finished になる。
	// 番組はまだ放送中だが、起こし直しても録り直さない。Rokuban は短い録画を原本にする。
	"sigterm-during-recording": {status: "finished", targetFrom: 0, targetTo: 30},
	// SIGKILL では record は recording のまま残り、終わらない。取り込みも終わらない。
	"sigkill-during-recording": {status: "recording", targetFrom: 0, targetTo: 30},
	// EPG を保存すれば予約は残り、開始前に起き直せば全部録る。開始を過ぎて起きると、
	// 起きた時刻から録り始め、頭が欠けた録画を finished にする。
	"sigterm-before-start-epg-cache":     {status: "finished", targetFrom: 0, targetTo: 90, rokuban: "finished", original: true},
	"down-across-start-epg-cache":        {status: "finished", targetFrom: 20, targetTo: 90, rokuban: "finished", original: true},
	"sigterm-during-recording-epg-cache": {status: "finished", targetFrom: 0, targetTo: 30, rokuban: "finished", original: true},
	"sigkill-during-recording-epg-cache": {status: "recording", targetFrom: 0, targetTo: 30, rokuban: "recording"},
}

func checkRestart(t *testing.T, name string, r restartResult) {
	t.Helper()
	want, ok := wantRestart[name]
	if !ok {
		t.Fatalf("case %s has no expected outcome", name)
	}
	if want.status == "" {
		if len(r.Records) != 0 {
			t.Errorf("records = %+v, want none", r.Records)
		}
	} else if len(r.Records) != 1 || r.Records[0].Status != want.status {
		t.Errorf("records = %+v, want one %s", r.Records, want.status)
	}
	if want.status != "" {
		span := r.Files[name+".ts"]
		if span == nil {
			t.Errorf("file %s.ts has no target content", name)
		} else if d := span.First.Seconds() - want.targetFrom; d < -3 || d > 3 {
			t.Errorf("target content starts at %.1fs, want about %.0fs", span.First.Seconds(), want.targetFrom)
		} else if d := span.Last.Seconds() - want.targetTo; d < -3 || d > 3 {
			t.Errorf("target content ends at %.1fs, want about %.0fs", span.Last.Seconds(), want.targetTo)
		}
	}
	if r.RokubanOK && (r.Rokuban.Status != want.rokuban || (r.Rokuban.OriginalBytes >= 0) != want.original) {
		t.Errorf("rokuban recordings=%s original bytes=%d, want %s with original=%v", r.Rokuban.Status, r.Rokuban.OriginalBytes, want.rokuban, want.original)
	}
}

// recordResult は 1 つの record の最終的な観測である。時間は予定の開始からの相対。
type recordResult struct {
	ID          string
	Status      string
	Failed      string
	From, To    time.Duration
	ContentPath string
}

type restartResult struct {
	StoppedIn    time.Duration
	ExitCode     string
	BeforeStop   string // 止める直前の record の状態
	AfterStart   string // 起こした直後の schedule の状態
	EventsBefore []string
	EventsAfter  []string
	Records      []recordResult
	// Rokuban は起き直した mirakc を Rokuban の record_sweep と ingest に通した結果。
	Rokuban   rokubanResult
	RokubanOK bool
	// Files は録画ディレクトリに残ったファイルごとの、予約対象の内容の印の集計。
	Files map[string]*fixture.MarkerSpan
}

// TestMirakcRestart は 4 つの止め方を別コンテナで並行に測り、結果を表にしてログに残す。
func TestMirakcRestart(t *testing.T) {
	t.Parallel()
	var c fixture.ShiftCase
	for _, rc := range fixture.RestartCases {
		if rc.Name == "restart" {
			c = rc
		}
	}
	var mu sync.Mutex
	results := map[string]restartResult{}
	t.Run("cases", func(t *testing.T) {
		for _, rc := range restartCases {
			t.Run(rc.name, func(t *testing.T) {
				t.Parallel()
				r := runRestartCase(t, c, rc)
				mu.Lock()
				results[rc.name] = r
				mu.Unlock()
				checkRestart(t, rc.name, r)
			})
		}
	})
	var b strings.Builder
	for _, rc := range restartCases {
		r, ok := results[rc.name]
		if !ok {
			continue
		}
		fmt.Fprintf(&b, "## %s\n- stopped in %.1fs, exit %s, record before stop: %s, schedule after start: %s\n",
			rc.name, r.StoppedIn.Seconds(), r.ExitCode, r.BeforeStop, r.AfterStart)
		fmt.Fprintf(&b, "- events before stop: %s\n- events after start: %s\n",
			strings.Join(r.EventsBefore, ", "), strings.Join(r.EventsAfter, ", "))
		for _, rec := range r.Records {
			fmt.Fprintf(&b, "- record %s: %s%s from %.1fs to %.1fs (%s)\n", rec.ID, rec.Status, rec.Failed, rec.From.Seconds(), rec.To.Seconds(), rec.ContentPath)
		}
		if r.RokubanOK {
			fmt.Fprintf(&b, "- rokuban: recordings=%s, original bytes=%d, ingest runs cut off=%d\n", r.Rokuban.Status, r.Rokuban.OriginalBytes, r.Rokuban.IngestTimedOut)
		}
		names := make([]string, 0, len(r.Files))
		for n := range r.Files {
			names = append(names, n)
		}
		sort.Strings(names)
		for _, n := range names {
			s := r.Files[n]
			if s == nil {
				fmt.Fprintf(&b, "- file %s: no target content\n", n)
				continue
			}
			fmt.Fprintf(&b, "- file %s: target %.1fs to %.1fs, %.1fs recorded, gaps %.1fs\n",
				n, s.First.Seconds(), s.Last.Seconds(), float64(s.Count)*0.02, s.Gaps.Seconds())
		}
	}
	t.Logf("mirakc restart\n%s", b.String())
}

//nolint:funlen // 予約・停止・再起動・観測を 1 本の時系列で追う。分けると時刻の対応が追えなくなる。
func runRestartCase(t *testing.T, c fixture.ShiftCase, rc restartCase) restartResult {
	t.Helper()
	dir := harness.TestDir(t)
	tunerBin := harness.BuildFixtureTuner(t, dir)
	config := harness.MirakcConfigYAML("/fixtures/fixturetuner")
	if rc.epgCache {
		if err := os.MkdirAll(filepath.Join(dir, "recordings", "epg"), 0o755); err != nil {
			t.Fatalf("mkdir epg cache: %v", err)
		}
		config = harness.MirakcConfigWithEPGCacheYAML("/fixtures/fixturetuner")
	}
	t.Logf("PHASE %s start", rc.name)
	container := harness.StartMirakcWithConfig(t, dir, tunerBin, c.Name, config)
	t.Logf("PHASE %s container up", rc.name)
	ctx := context.Background()
	serviceID := programid.ServiceID(fixture.NetworkID, fixture.ServiceID)
	programID := programid.ComposeProgramID(fixture.NetworkID, fixture.ServiceID, fixture.EventID)
	client := mirakc.NewClient(container.BaseURL, nil)
	harness.WaitForService(t, ctx, client, serviceID)
	t.Logf("PHASE %s service ready", rc.name)

	var result restartResult
	before := subscribe(ctx, client)
	scheduled := scheduleAhead(t, ctx, client, programID, "conformance/"+rc.name+".ts", max(-rc.stopAt+10*time.Second, 20*time.Second))

	t.Logf("PHASE %s scheduled, start in %s", rc.name, time.Until(scheduled))
	sleepUntil(scheduled.Add(rc.stopAt))
	if r, ok := findRecord(ctx, client, programID); ok {
		result.BeforeStop = r.Recording.Status
	} else {
		result.BeforeStop = "record なし"
	}
	result.StoppedIn = container.Stop(t, rc.kill, stopGrace)
	result.ExitCode = container.ExitCode(t)
	result.EventsBefore = before.stop()
	if rc.startAt != 0 {
		sleepUntil(scheduled.Add(rc.startAt))
	}
	container.StartAgain(t)
	t.Logf("PHASE %s started again", rc.name)
	client = mirakc.NewClient(container.BaseURL, nil)
	after := subscribe(ctx, client)
	if s, err := client.GetSchedule(ctx, programID); err == nil {
		result.AfterStart = s.State
	} else {
		result.AfterStart = "schedule なし"
	}

	deadline := scheduled.Add(c.ScheduledDuration + 75*time.Second)
	for time.Now().Before(deadline) {
		if settled(ctx, client, programID) {
			break
		}
		time.Sleep(time.Second)
	}
	t.Logf("PHASE %s settled", rc.name)
	time.Sleep(3 * time.Second)
	result.EventsAfter = after.stop()
	records, err := client.ListRecords(ctx)
	if err != nil {
		t.Fatalf("ListRecords: %v", err)
	}
	for _, r := range records {
		if r.Program.ID != programID {
			continue
		}
		rec := recordResult{ID: r.ID, Status: r.Recording.Status, From: r.Recording.StartTime.Time().Sub(scheduled)}
		if r.Recording.EndTime != nil {
			rec.To = r.Recording.EndTime.Time().Sub(scheduled)
		}
		if r.Recording.FailedReason != nil {
			rec.Failed = "(" + r.Recording.FailedReason.Type + ")"
		}
		if r.Recording.Options.ContentPath != nil {
			rec.ContentPath = *r.Recording.Options.ContentPath
		}
		result.Records = append(result.Records, rec)
	}
	result.Files = readFiles(t, filepath.Join(dir, "recordings", "conformance"))
	// EPG を保存しない設定は、record が残る場合は保存する設定と同じ止め方なので、
	// Rokuban に通すのは保存する設定だけにする（どれも Rokuban を 1 つずつ動かすので時間がかかる）。
	if rc.epgCache {
		result.Rokuban, result.RokubanOK = observeWithRokuban(t, dir, container.BaseURL, rc.name)
	}
	t.Logf("PHASE %s done", rc.name)
	return result
}

// scheduleAhead は、予定の開始が lead 以上先に見えている周期で予約する。
func scheduleAhead(t *testing.T, ctx context.Context, client *mirakc.Client, programID int64, contentPath string, lead time.Duration) time.Time {
	t.Helper()
	deadline := time.Now().Add(harness.EPGBootstrapTimeout + 6*time.Minute)
	for time.Now().Before(deadline) {
		programs, err := client.ListPrograms(ctx)
		if err == nil {
			for _, p := range programs {
				if p.ID != programID || p.StartAt == nil {
					continue
				}
				if time.Until(p.StartAt.Time()) < lead {
					continue
				}
				if _, err := client.CreateSchedule(ctx, mirakc.ScheduleInput{
					ProgramID: programID,
					Options:   mirakc.Options{ContentPath: new(contentPath), Priority: 1},
					Tags:      []string{mirakc.ProgramTag(programID)},
				}); err != nil {
					t.Fatalf("CreateSchedule(programId=%d): %v", programID, err)
				}
				return p.StartAt.Time()
			}
		}
		time.Sleep(500 * time.Millisecond)
	}
	t.Fatalf("programId=%d の予定の開始が %s 以上先に見える時点が来なかった", programID, lead)
	return time.Time{}
}

// settled は、予約が残っておらず、record がすべて録画中でなくなったかを返す。
func settled(ctx context.Context, client *mirakc.Client, programID int64) bool {
	if _, err := client.GetSchedule(ctx, programID); err == nil {
		return false
	}
	records, err := client.ListRecords(ctx)
	if err != nil {
		return false
	}
	found := false
	for _, r := range records {
		if r.Program.ID != programID {
			continue
		}
		found = true
		if r.Recording.Status == "recording" {
			return false
		}
	}
	return found
}

func findRecord(ctx context.Context, client *mirakc.Client, programID int64) (mirakc.Record, bool) {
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

func readFiles(t *testing.T, dir string) map[string]*fixture.MarkerSpan {
	t.Helper()
	out := map[string]*fixture.MarkerSpan{}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return out
	}
	for _, e := range entries {
		f, err := os.Open(filepath.Join(dir, e.Name()))
		if err != nil {
			t.Fatalf("opening %s: %v", e.Name(), err)
		}
		spans, err := fixture.ReadMarkers(f)
		_ = f.Close()
		if err != nil {
			t.Fatalf("reading markers of %s: %v", e.Name(), err)
		}
		out[e.Name()] = spans[fixture.MarkerTarget]
	}
	return out
}

func sleepUntil(at time.Time) {
	if d := time.Until(at); d > 0 {
		time.Sleep(d)
	}
}

// subscription は SSE の録画イベントを止めるまで集める。
type subscription struct {
	cancel context.CancelFunc
	events chan mirakc.Event
	mu     sync.Mutex
	got    []string
	done   chan struct{}
}

func subscribe(ctx context.Context, client *mirakc.Client) *subscription {
	sctx, cancel := context.WithCancel(ctx)
	s := &subscription{cancel: cancel, events: make(chan mirakc.Event, 256), done: make(chan struct{})}
	go func() { _ = client.Subscribe(sctx, s.events, nil) }()
	go func() {
		defer close(s.done)
		for {
			select {
			case <-sctx.Done():
				return
			case e := <-s.events:
				if !strings.HasPrefix(e.Type, "recording.") {
					continue
				}
				name := strings.TrimPrefix(e.Type, "recording.")
				var data struct {
					Reason *struct {
						Type string `json:"type"`
					} `json:"reason"`
					RecordingStatus string `json:"recordingStatus"`
				}
				if json.Unmarshal(e.Data, &data) == nil {
					if data.Reason != nil {
						name += "(" + data.Reason.Type + ")"
					}
					if data.RecordingStatus != "" {
						name += "[" + data.RecordingStatus + "]"
					}
				}
				s.mu.Lock()
				s.got = append(s.got, name)
				s.mu.Unlock()
			}
		}
	}()
	return s
}

func (s *subscription) stop() []string {
	s.cancel()
	<-s.done
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]string(nil), s.got...)
}
