package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"
)

var t0 = time.Date(2026, 12, 13, 22, 23, 20, 0, time.UTC)

func at(sec int) time.Time { return t0.Add(time.Duration(sec) * time.Second) }

func mkJob(id int64, name string, created, started, completed int, conclusion string) job {
	return job{ID: id, Name: name, Status: "completed", Conclusion: conclusion,
		CreatedAt: at(created), StartedAt: at(started), CompletedAt: at(completed)}
}

func check(name string, completed int, conclusion string) checkRun {
	return checkRun{Name: name, Status: "completed", Conclusion: conclusion, StartedAt: at(0), CompletedAt: at(completed)}
}

// sampleRun は plan → shard 2 本 → 集約、という形の run。shard 2 は 40 秒待ってから開始し、最後に終わる。
// lint は CI の別ジョブ、actionlint は別 workflow の必須チェック。cleanup は skip されたが、開始と終了の時刻が 2 秒ずれている。
func sampleRun() runInput {
	return runInput{
		Run: workflowRun{ID: 1, Event: "push", HeadBranch: "main", HeadSHA: "0123456789", Status: "completed",
			Conclusion: "success", RunAttempt: 1, CreatedAt: at(0)},
		Jobs: []job{
			mkJob(10, "plan", 1, 3, 25, "success"),
			mkJob(11, "lint", 1, 4, 120, "success"),
			mkJob(12, "shard (1)", 27, 29, 200, "success"),
			mkJob(13, "shard (2)", 27, 67, 250, "success"),
			mkJob(14, "test", 253, 255, 260, "success"),
			{ID: 15, Name: "cleanup", Status: "completed", Conclusion: "skipped", CreatedAt: at(253), StartedAt: at(253), CompletedAt: at(255)},
		},
		Checks: []checkRun{
			check("lint", 120, "success"),
			check("test", 260, "success"),
			check("actionlint", 15, "success"),
			check("shard (1)", 200, "success"),
		},
		Files: []string{"internal/api/x.go", "docs/a.md", "web/src/a.ts", "go.sum", ".github/workflows/ci.yml", "internal/db/q.sql", "Makefile"},
	}
}

func TestAnalyzeSeparatesElapsedRunnerTimeAndQueue(t *testing.T) {
	s := analyze(sampleRun(), []string{"lint", "test", "actionlint"})
	if !s.Complete || s.Elapsed != 260*time.Second || s.LastRequired != "test" {
		t.Fatalf("elapsed = %v complete=%v last=%q, want 260s true test", s.Elapsed, s.Complete, s.LastRequired)
	}
	// 走ったジョブの実行時間の和: 22+116+171+183+5。skip された cleanup は数えない。
	if want := 497 * time.Second; s.RunnerTime != want {
		t.Errorf("runner time = %v, want %v", s.RunnerTime, want)
	}
	if s.BilledMinutes != 1+2+3+4+1 {
		t.Errorf("billed minutes = %d, want 11", s.BilledMinutes)
	}
	if s.Jobs != 5 || s.SkippedJobs != 1 {
		t.Errorf("jobs = %d skipped = %d, want 5 and 1", s.Jobs, s.SkippedJobs)
	}
	if s.MaxQueue != 40*time.Second || s.MaxQueueJob != "shard (2)" {
		t.Errorf("max queue = %v %q, want 40s shard (2)", s.MaxQueue, s.MaxQueueJob)
	}
	var names []string
	for _, p := range s.Path {
		names = append(names, p.Job.Name)
	}
	if want := []string{"plan", "shard (2)", "test"}; !slices.Equal(names, want) {
		t.Errorf("path = %v, want %v", names, want)
	}
	if s.PathQueue != 44*time.Second {
		t.Errorf("path queue = %v, want 44s (2+40+2)", s.PathQueue)
	}
	if s.Path[1].Queue != 40*time.Second || s.Path[1].Exec != 183*time.Second {
		t.Errorf("path[1] queue/exec = %v/%v, want 40s/183s", s.Path[1].Queue, s.Path[1].Exec)
	}
	if want := []string{"ci", "deps", "docs", "go", "other", "sql", "web"}; !slices.Equal(s.Categories, want) {
		t.Errorf("categories = %v, want %v", s.Categories, want)
	}
	if ok, reason := populationKind(s); !ok {
		t.Errorf("populationKind = false %q, want true", reason)
	}
}

func TestAnalyzeExcludesIncompleteAndFailedRuns(t *testing.T) {
	in := sampleRun()
	s := analyze(in, []string{"lint", "test", "docs-lint"})
	if s.Complete || !slices.Equal(s.Missing, []string{"docs-lint"}) {
		t.Errorf("missing = %v complete=%v, want [docs-lint] false", s.Missing, s.Complete)
	}
	if ok, reason := populationKind(s); ok || reason != "required-missing" {
		t.Errorf("populationKind = %v %q, want false required-missing", ok, reason)
	}

	in = sampleRun()
	in.Run.Conclusion = "cancelled"
	if ok, reason := populationKind(analyze(in, []string{"lint"})); ok || reason != "cancelled" {
		t.Errorf("cancelled run: populationKind = %v %q, want false cancelled", ok, reason)
	}

	in = sampleRun()
	in.Run.RunAttempt = 2
	if ok, reason := populationKind(analyze(in, []string{"lint"})); ok || reason != "rerun" {
		t.Errorf("rerun: populationKind = %v %q, want false rerun", ok, reason)
	}

	in = sampleRun()
	in.Jobs[4].Conclusion = "failure"
	s = analyze(in, []string{"lint", "test"})
	if ok, reason := populationKind(s); ok || reason != "required-failed" || !slices.Equal(s.RequiredFailing, []string{"test"}) {
		t.Errorf("failed job: populationKind = %v %q failing=%v, want false required-failed [test]", ok, reason, s.RequiredFailing)
	}
}

// 必須チェックの名前がこの run のジョブにあれば、同じ名前の check run（後から同じ commit で走った別の workflow のもの）は使わない。
// run に無い名前は check run で見るが、この run より前に始まったものと、後から走った同名のものは使わない（最も早く終わったものを使う）。
func TestAnalyzeRequiredPrefersThisRunsJobs(t *testing.T) {
	in := sampleRun()
	in.Checks = append(in.Checks,
		check("test", 9000, "success"),       // 週次の workflow の同名ジョブ
		check("actionlint", 8000, "failure"), // 後から走った同じ workflow の別の run
		checkRun{Name: "actionlint", Status: "completed", Conclusion: "failure", StartedAt: at(-3600), CompletedAt: at(-3500)},
	)
	s := analyze(in, []string{"test", "actionlint"})
	if !s.Complete || s.Elapsed != 260*time.Second || s.LastRequired != "test" || len(s.RequiredFailing) != 0 {
		t.Errorf("elapsed = %v last = %q failing = %v, want 260s test none", s.Elapsed, s.LastRequired, s.RequiredFailing)
	}

	in = sampleRun()
	in.Jobs[4].Status, in.Jobs[4].CompletedAt = "in_progress", time.Time{}
	if s := analyze(in, []string{"test"}); s.Complete || !slices.Equal(s.Missing, []string{"test"}) {
		t.Errorf("running job: complete = %v missing = %v, want false [test]", s.Complete, s.Missing)
	}
}

func TestCriticalPathIgnoresJobsFinishedLongBefore(t *testing.T) {
	// b は a が終わってから 60 秒後に作られた（pathSlack を超える）ので、a は経路に入らない。
	jobs := []job{
		mkJob(1, "a", 0, 1, 10, "success"),
		mkJob(2, "b", 70, 71, 90, "success"),
	}
	p := criticalPath(jobs, "b")
	if len(p) != 1 || p[0].Job.Name != "b" {
		t.Errorf("path = %+v, want only b", p)
	}
}

func TestDistributionNearestRank(t *testing.T) {
	var xs []time.Duration
	for i := 1; i <= 20; i++ {
		xs = append(xs, time.Duration(i)*time.Second)
	}
	d := distributionOf(xs)
	if d.N != 20 || d.P50 != 10*time.Second || d.P95 != 19*time.Second || d.Max != 20*time.Second {
		t.Errorf("distribution = %+v, want N=20 p50=10s p95=19s max=20s", d)
	}
	if d := distributionOf(nil); d.N != 0 {
		t.Errorf("empty distribution = %+v", d)
	}
}

func TestSummaryCountsOnlyPopulation(t *testing.T) {
	ok := analyze(sampleRun(), []string{"test"})
	bad := sampleRun()
	bad.Run.ID, bad.Run.Conclusion = 2, "failure"
	var buf bytes.Buffer
	writeReport(&buf, []runStats{ok, analyze(bad, []string{"test"})}, []string{"test"}, options{})
	out := buf.String()
	for _, want := range []string{
		"| push | 経過（秒） | 1 | 260 | 260 | 260 |",
		"| push | 最長経路の待ち（秒） | 1 | 44 | 44 | 44 |",
		"母集団から外した push の run: failure 1",
		"\n2\tpush\tmain\t0123456\t1\tfailure\tno:failure\t", // 外した run も行は書く
	} {
		if !strings.Contains(out, want) {
			t.Errorf("report does not contain %q:\n%s", want, out)
		}
	}
}

// TestRunReadsAPI は API の応答から行と集計までを通す。ジョブは 2 ページに分け、ページ番号で読み進めることも確かめる。
func TestRunReadsAPI(t *testing.T) {
	in := sampleRun()
	in.Run.Event = "pull_request"
	in.Run.PullRequests = []struct {
		Number int `json:"number"`
	}{{Number: 7}}
	manyJobs := slices.Clone(in.Jobs)
	for i := range 100 {
		manyJobs = append(manyJobs, job{ID: int64(100 + i), Name: "skipped", Status: "completed", Conclusion: "skipped"})
	}
	mux := http.NewServeMux()
	base := "/repos/o/r"
	writeJSON := func(w http.ResponseWriter, v any) { _ = json.NewEncoder(w).Encode(v) }
	mux.HandleFunc(base+"/rules/branches/main", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, []map[string]any{{"type": "required_status_checks", "parameters": map[string]any{
			"required_status_checks": []map[string]string{{"context": "test"}, {"context": "lint"}}}}})
	})
	mux.HandleFunc(base+"/actions/runs/1", func(w http.ResponseWriter, _ *http.Request) { writeJSON(w, in.Run) })
	mux.HandleFunc(base+"/actions/runs/1/jobs", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("filter") != "latest" {
			t.Errorf("jobs filter = %q, want latest", r.URL.Query().Get("filter"))
		}
		if r.URL.Query().Get("page") == "1" {
			writeJSON(w, map[string]any{"jobs": manyJobs[:100]})
			return
		}
		writeJSON(w, map[string]any{"jobs": manyJobs[100:]})
	})
	mux.HandleFunc(base+"/commits/0123456789/check-runs", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, map[string]any{"check_runs": in.Checks})
	})
	mux.HandleFunc(base+"/pulls/7/files", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, []map[string]string{{"filename": "web/src/a.ts"}})
	})
	srv := httptest.NewServer(mux)
	defer srv.Close()

	c := &client{httpClient: srv.Client(), apiURL: srv.URL, repo: "o/r"}
	var buf bytes.Buffer
	if err := run(context.Background(), c, options{runIDs: []int64{1}, ruleRef: "main", path: true}, &buf); err != nil {
		t.Fatal(err)
	}
	out := buf.String()
	for _, want := range []string{
		"# 必須チェック: test, lint",
		"1\tpull_request\tmain\t0123456\t1\tsuccess\tyes\t260\t44\ttest\t497\t11\t5\t101\t40\tshard (2)\tweb",
		"- shard (2): 作成 +27 秒、待ち 40 秒、実行 183 秒",
		"| pull_request | 経過（秒） | 1 | 260 | 260 | 260 |",
	} {
		if !strings.Contains(out, want) {
			t.Errorf("output does not contain %q:\n%s", want, out)
		}
	}
}

// 積み上げた PR の run は pull_requests が空なので、head のブランチで PR を探し、head の commit が一致する PR のファイルを読む。
func TestChangedFilesFindsStackedPullByHead(t *testing.T) {
	mux := http.NewServeMux()
	mux.HandleFunc("/repos/o/r/pulls", func(w http.ResponseWriter, r *http.Request) {
		if got := r.URL.Query().Get("head"); got != "o:feature" {
			t.Errorf("head = %q, want o:feature", got)
		}
		_ = json.NewEncoder(w).Encode([]map[string]any{
			{"number": 3, "head": map[string]string{"sha": "old"}},
			{"number": 4, "head": map[string]string{"sha": "abc"}},
		})
	})
	mux.HandleFunc("/repos/o/r/pulls/4/files", func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode([]map[string]string{{"filename": "docs/a.md"}})
	})
	srv := httptest.NewServer(mux)
	defer srv.Close()
	c := &client{httpClient: srv.Client(), apiURL: srv.URL, repo: "o/r"}
	files, err := c.changedFiles(context.Background(), workflowRun{Event: "pull_request", HeadBranch: "feature", HeadSHA: "abc"})
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(files, []string{"docs/a.md"}) {
		t.Errorf("files = %v, want [docs/a.md]", files)
	}
}
