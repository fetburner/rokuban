//go:build conformance

package restart

import (
	"context"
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

// handoverCase は、録画中の mirakc を止めるときに録画を引き継ぐ方式を表す。
// 時刻は予定の開始からの相対時間。
type handoverCase struct {
	name string
	// standby は、もう 1 つの mirakc を最初から動かしておき、takeoverAt にそちらへ予約を作る。
	standby    bool
	takeoverAt time.Duration
	// stopAt に元の mirakc を止める。kill なら SIGKILL、そうでなければ SIGTERM。
	stopAt time.Duration
	kill   bool
	// restartRecreate は、止めた mirakc をすぐ起こし、録画中のまま残った予約を消して作り直す。
	restartRecreate bool
}

var handoverCases = []handoverCase{
	// 計画停止: 新しい mirakc で録り始めてから、古い mirakc を止める（重なりは 10 秒）。
	{name: "planned-overlap", standby: true, takeoverAt: 20 * time.Second, stopAt: 30 * time.Second},
	// 強制停止: 待機している mirakc に、止まったのを見てから予約を作る。
	{name: "forced-standby", standby: true, takeoverAt: 30 * time.Second, stopAt: 30 * time.Second, kill: true},
	// 強制停止: 同じ mirakc を起こし直し、残った予約を消して作り直す。
	{name: "forced-restart-recreate", stopAt: 30 * time.Second, kill: true, restartRecreate: true},
}

// handoverResult は、2 つの録画を合わせたときの観測である。
type handoverResult struct {
	// Spans はファイルごとの予約対象の内容の範囲。
	Spans map[string]*fixture.MarkerSpan
	// Missing は、どのファイルにも入らなかった予約対象の時間。
	Missing time.Duration
	// Overlap は、2 つのファイルが同じ時刻の内容を持つ時間（重複と、チューナーを 2 本使う時間）。
	Overlap time.Duration
	// Statuses は record ごとの最終状態。
	Statuses []string
	// RecoveredAfter は、止めてから次の録画に予約対象の内容が入り始めるまでの時間。
	RecoveredAfter time.Duration
}

// wantHandover は pin で観測した結果である。時間は秒で、±3 秒まで許す。
var wantHandover = map[string]struct {
	missing, overlap float64
}{
	"planned-overlap":         {missing: 0, overlap: 10},
	"forced-standby":          {missing: 0, overlap: 0},
	"forced-restart-recreate": {missing: 0, overlap: 0},
}

// TestRecordingHandover は、録画を別の mirakc に引き継ぐ方式と、強制停止からの復旧を比べる。
func TestRecordingHandover(t *testing.T) {
	t.Parallel()
	var c fixture.ShiftCase
	for _, rc := range fixture.RestartCases {
		if rc.Name == "restart" {
			c = rc
		}
	}
	var mu sync.Mutex
	results := map[string]handoverResult{}
	t.Run("cases", func(t *testing.T) {
		for _, hc := range handoverCases {
			t.Run(hc.name, func(t *testing.T) {
				t.Parallel()
				r := runHandoverCase(t, c, hc)
				mu.Lock()
				results[hc.name] = r
				mu.Unlock()
				want := wantHandover[hc.name]
				if d := r.Missing.Seconds() - want.missing; d < -3 || d > 3 {
					t.Errorf("missing %.1fs, want about %.0fs", r.Missing.Seconds(), want.missing)
				}
				if d := r.Overlap.Seconds() - want.overlap; d < -3 || d > 3 {
					t.Errorf("overlap %.1fs, want about %.0fs", r.Overlap.Seconds(), want.overlap)
				}
			})
		}
	})
	var b strings.Builder
	for _, hc := range handoverCases {
		r, ok := results[hc.name]
		if !ok {
			continue
		}
		fmt.Fprintf(&b, "## %s\n- missing %.1fs, overlap %.1fs, recovered %.1fs after stop, records %s\n",
			hc.name, r.Missing.Seconds(), r.Overlap.Seconds(), r.RecoveredAfter.Seconds(), strings.Join(r.Statuses, ", "))
		names := make([]string, 0, len(r.Spans))
		for n := range r.Spans {
			names = append(names, n)
		}
		sort.Strings(names)
		for _, n := range names {
			if s := r.Spans[n]; s != nil {
				fmt.Fprintf(&b, "- %s: target %.1fs to %.1fs, gaps %.1fs\n", n, s.First.Seconds(), s.Last.Seconds(), s.Gaps.Seconds())
			}
		}
	}
	t.Logf("recording handover\n%s", b.String())
}

//nolint:funlen // 2 つの mirakc の予約・停止・引き継ぎを 1 本の時系列で追う。
func runHandoverCase(t *testing.T, c fixture.ShiftCase, hc handoverCase) handoverResult {
	t.Helper()
	ctx := context.Background()
	serviceID := programid.ServiceID(fixture.NetworkID, fixture.ServiceID)
	programID := programid.ComposeProgramID(fixture.NetworkID, fixture.ServiceID, fixture.EventID)
	base := harness.TestDir(t)
	start := func(sub string) (*harness.Container, string) {
		dir := filepath.Join(base, sub)
		if err := os.MkdirAll(filepath.Join(dir, "recordings", "epg"), 0o755); err != nil {
			t.Fatalf("mkdir: %v", err)
		}
		tunerBin := harness.BuildFixtureTuner(t, dir)
		container := harness.StartNamedMirakc(t, sub, dir, tunerBin, c.Name,
			harness.MirakcConfigWithEPGCacheYAML("/fixtures/fixturetuner"))
		harness.WaitForService(t, ctx, mirakc.NewClient(container.BaseURL, nil), serviceID)
		return container, dir
	}
	old, oldDir := start("old")
	var standby *harness.Container
	var standbyDir string
	if hc.standby {
		standby, standbyDir = start("new")
	}
	oldClient := mirakc.NewClient(old.BaseURL, nil)
	scheduled := scheduleAhead(t, ctx, oldClient, programID, "conformance/old.ts", 20*time.Second)

	if hc.standby && hc.takeoverAt < hc.stopAt {
		sleepUntil(scheduled.Add(hc.takeoverAt))
		createSchedule(t, ctx, mirakc.NewClient(standby.BaseURL, nil), programID, "conformance/new.ts")
	}
	sleepUntil(scheduled.Add(hc.stopAt))
	stoppedAt := time.Now()
	old.Stop(t, hc.kill, stopGrace)
	switch {
	case hc.standby && hc.takeoverAt >= hc.stopAt:
		createSchedule(t, ctx, mirakc.NewClient(standby.BaseURL, nil), programID, "conformance/new.ts")
	case hc.restartRecreate:
		old.StartAgain(t)
		oldClient = mirakc.NewClient(old.BaseURL, nil)
		if err := oldClient.DeleteSchedule(ctx, programID); err != nil {
			t.Fatalf("DeleteSchedule after restart: %v", err)
		}
		createSchedule(t, ctx, oldClient, programID, "conformance/new.ts")
	}

	// 番組が終わり、録画が閉じるまで待つ。
	sleepUntil(scheduled.Add(c.ScheduledDuration + 20*time.Second))
	var result handoverResult
	for _, cl := range []*harness.Container{old, standby} {
		if cl == nil {
			continue
		}
		if records, err := mirakc.NewClient(cl.BaseURL, nil).ListRecords(ctx); err == nil {
			for _, r := range records {
				if r.Program.ID == programID {
					path := ""
					if r.Recording.Options.ContentPath != nil {
						path = *r.Recording.Options.ContentPath
					}
					result.Statuses = append(result.Statuses, path+"="+r.Recording.Status)
				}
			}
		}
	}
	result.Spans = map[string]*fixture.MarkerSpan{}
	for name, s := range readFiles(t, filepath.Join(oldDir, "recordings", "conformance")) {
		result.Spans["old/"+name] = s
	}
	if hc.standby {
		for name, s := range readFiles(t, filepath.Join(standbyDir, "recordings", "conformance")) {
			result.Spans["new/"+name] = s
		}
	}
	result.Missing, result.Overlap, result.RecoveredAfter = combine(result.Spans, c.TargetEnd, stoppedAt.Sub(scheduled))
	return result
}

func createSchedule(t *testing.T, ctx context.Context, client *mirakc.Client, programID int64, contentPath string) {
	t.Helper()
	if _, err := client.CreateSchedule(ctx, mirakc.ScheduleInput{
		ProgramID: programID,
		Options:   mirakc.Options{ContentPath: new(contentPath), Priority: 1},
		Tags:      []string{mirakc.ProgramTag(programID)},
	}); err != nil {
		t.Fatalf("CreateSchedule(programId=%d): %v", programID, err)
	}
}

// combine は、ファイルごとの予約対象の範囲から、どれにも入らなかった時間、2 つ以上に入った時間、
// stopAt より後に始まった範囲の始まりまでの時間を返す。範囲の中の隙間は、どれも 0 であることを
// 前提にする（隙間があれば missing に足す）。
func combine(spans map[string]*fixture.MarkerSpan, end, stopAt time.Duration) (missing, overlap, recovered time.Duration) {
	type interval struct{ from, to time.Duration }
	var ivs []interval
	for _, s := range spans {
		if s == nil {
			continue
		}
		ivs = append(ivs, interval{s.First, s.Last})
		missing += s.Gaps
		if s.First > stopAt && (recovered == 0 || s.First-stopAt < recovered) {
			recovered = s.First - stopAt
		}
	}
	sort.Slice(ivs, func(i, j int) bool { return ivs[i].from < ivs[j].from })
	covered := time.Duration(0)
	for i, iv := range ivs {
		if i == 0 {
			if iv.from > time.Second {
				missing += iv.from
			}
			covered = iv.to
			continue
		}
		if iv.from > covered+time.Second {
			missing += iv.from - covered
		} else if iv.from < covered {
			overlap += min(covered, iv.to) - iv.from
		}
		covered = max(covered, iv.to)
	}
	if len(ivs) == 0 {
		return end, 0, 0
	}
	if covered < end-time.Second {
		missing += end - covered
	}
	return missing, overlap, recovered
}
