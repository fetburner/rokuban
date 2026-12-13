package main

import (
	"fmt"
	"io"
	"sort"
	"strings"
	"time"
)

func secs(d time.Duration) string { return fmt.Sprintf("%.0f", d.Seconds()) }

// writeReport は run ごとの行（TSV）、必要なら最長経路、event ごとの集計の順に書く。
func writeReport(out io.Writer, stats []runStats, required []string, o options) {
	_, _ = fmt.Fprintf(out, "# 必須チェック: %s\n", strings.Join(required, ", "))
	_, _ = fmt.Fprintln(out, "run\tevent\tbranch\tsha\tattempt\tconclusion\tpopulation\telapsed_s\tpath_queue_s\tlast_required\trunner_s\tbilled_min\tjobs\tskipped_jobs\tmax_queue_s\tmax_queue_job\tcategories")
	for _, s := range stats {
		ok, reason := populationKind(s)
		pop := "yes"
		if !ok {
			pop = "no:" + reason
		}
		elapsed := "-"
		if s.Complete {
			elapsed = secs(s.Elapsed)
		}
		sha := s.Run.HeadSHA
		if len(sha) > 7 {
			sha = sha[:7]
		}
		_, _ = fmt.Fprintf(out, "%d\t%s\t%s\t%s\t%d\t%s\t%s\t%s\t%s\t%s\t%s\t%d\t%d\t%d\t%s\t%s\t%s\n",
			s.Run.ID, s.Run.Event, s.Run.HeadBranch, sha, s.Run.RunAttempt, s.Run.Conclusion, pop, elapsed, secs(s.PathQueue),
			s.LastRequired, secs(s.RunnerTime), s.BilledMinutes, s.Jobs, s.SkippedJobs, secs(s.MaxQueue), s.MaxQueueJob,
			strings.Join(s.Categories, ","))
		if len(s.Missing) > 0 {
			_, _ = fmt.Fprintf(out, "#   run %d: 終わっていない必須チェック: %s\n", s.Run.ID, strings.Join(s.Missing, ", "))
		}
		if len(s.RequiredFailing) > 0 {
			_, _ = fmt.Fprintf(out, "#   run %d: 成功でない必須チェック: %s\n", s.Run.ID, strings.Join(s.RequiredFailing, ", "))
		}
	}
	if o.path {
		writePaths(out, stats, o.steps)
	}
	writeSummary(out, stats)
}

func writePaths(out io.Writer, stats []runStats, nSteps int) {
	for _, s := range stats {
		_, _ = fmt.Fprintf(out, "\n## run %d の最長経路（作成から %s 秒、最後の必須チェック %s）\n", s.Run.ID, secs(s.Elapsed), s.LastRequired)
		for _, p := range s.Path {
			_, _ = fmt.Fprintf(out, "- %s: 作成 +%s 秒、待ち %s 秒、実行 %s 秒\n",
				p.Job.Name, secs(p.Job.CreatedAt.Sub(s.Run.CreatedAt)), secs(p.Queue), secs(p.Exec))
			for _, st := range longestSteps(p.Job.Steps, nSteps) {
				_, _ = fmt.Fprintf(out, "  - %s: %s 秒\n", st.Name, secs(st.CompletedAt.Sub(st.StartedAt)))
			}
		}
	}
}

func longestSteps(steps []step, n int) []step {
	if n <= 0 {
		return nil
	}
	var s []step
	for _, st := range steps {
		if !st.StartedAt.IsZero() && !st.CompletedAt.IsZero() {
			s = append(s, st)
		}
	}
	sort.SliceStable(s, func(i, j int) bool {
		return s[i].CompletedAt.Sub(s[i].StartedAt) > s[j].CompletedAt.Sub(s[j].StartedAt)
	})
	return s[:min(n, len(s))]
}

// writeSummary は event ごとに、母集団の run の経過と合計 runner 時間の分布と、母集団から外した run の件数を書く。
func writeSummary(out io.Writer, stats []runStats) {
	events := map[string]bool{}
	for _, s := range stats {
		events[s.Run.Event] = true
	}
	names := make([]string, 0, len(events))
	for e := range events {
		names = append(names, e)
	}
	sort.Strings(names)
	_, _ = fmt.Fprintln(out, "\n## 集計（結果が success で必須チェックがすべて終わった、再実行していない run。分位点は最近傍順位法）")
	_, _ = fmt.Fprintln(out, "| event | 指標 | 標本数 | 中央値 | p95 | 最大 |")
	_, _ = fmt.Fprintln(out, "|---|---|---|---|---|---|")
	excluded := map[string]map[string]int{}
	for _, e := range names {
		var elapsed, pathQueue, runner, billed []time.Duration
		for _, s := range stats {
			if s.Run.Event != e {
				continue
			}
			if ok, reason := populationKind(s); !ok {
				if excluded[e] == nil {
					excluded[e] = map[string]int{}
				}
				excluded[e][reason]++
				continue
			}
			elapsed = append(elapsed, s.Elapsed)
			pathQueue = append(pathQueue, s.PathQueue)
			runner = append(runner, s.RunnerTime)
			billed = append(billed, time.Duration(s.BilledMinutes)*time.Minute)
		}
		for _, row := range []struct {
			label string
			xs    []time.Duration
		}{{"経過（秒）", elapsed}, {"最長経路の待ち（秒）", pathQueue}, {"合計 runner 時間（秒）", runner}, {"課金の分の和（秒換算）", billed}} {
			d := distributionOf(row.xs)
			_, _ = fmt.Fprintf(out, "| %s | %s | %d | %s | %s | %s |\n", e, row.label, d.N, secs(d.P50), secs(d.P95), secs(d.Max))
		}
	}
	for _, e := range names {
		if len(excluded[e]) == 0 {
			continue
		}
		var parts []string
		for r, n := range excluded[e] {
			parts = append(parts, fmt.Sprintf("%s %d", r, n))
		}
		sort.Strings(parts)
		_, _ = fmt.Fprintf(out, "母集団から外した %s の run: %s\n", e, strings.Join(parts, "、"))
	}
}
