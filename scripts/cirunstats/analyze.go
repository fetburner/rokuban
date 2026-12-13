package main

import (
	"math"
	"path"
	"slices"
	"sort"
	"strings"
	"time"
)

// workflowRun は run の API 応答のうち使う項目。
type workflowRun struct {
	ID         int64     `json:"id"`
	Name       string    `json:"name"`
	Event      string    `json:"event"`
	HeadBranch string    `json:"head_branch"`
	HeadSHA    string    `json:"head_sha"`
	Status     string    `json:"status"`
	Conclusion string    `json:"conclusion"`
	RunAttempt int       `json:"run_attempt"`
	CreatedAt  time.Time `json:"created_at"`
	// PullRequests は pull_request の run が対象にする PR。fork からの PR では空になる。
	PullRequests []struct {
		Number int `json:"number"`
	} `json:"pull_requests"`
}

type job struct {
	ID          int64     `json:"id"`
	Name        string    `json:"name"`
	Status      string    `json:"status"`
	Conclusion  string    `json:"conclusion"`
	CreatedAt   time.Time `json:"created_at"`
	StartedAt   time.Time `json:"started_at"`
	CompletedAt time.Time `json:"completed_at"`
	Steps       []step    `json:"steps"`
}

type step struct {
	Name        string    `json:"name"`
	Conclusion  string    `json:"conclusion"`
	StartedAt   time.Time `json:"started_at"`
	CompletedAt time.Time `json:"completed_at"`
}

// checkRun は commit の check run。必須チェックは名前で照合する。
type checkRun struct {
	Name        string    `json:"name"`
	Status      string    `json:"status"`
	Conclusion  string    `json:"conclusion"`
	StartedAt   time.Time `json:"started_at"`
	CompletedAt time.Time `json:"completed_at"`
}

// runInput は 1 つの run の分析に使う API の応答一式。
type runInput struct {
	Run    workflowRun
	Jobs   []job
	Checks []checkRun
	Files  []string
}

// pathEntry は最長経路の 1 ジョブ。
type pathEntry struct {
	Job   job
	Queue time.Duration
	Exec  time.Duration
}

// runStats は 1 つの run の分析結果。
type runStats struct {
	Run             workflowRun
	Elapsed         time.Duration // run の作成から最後の必須チェックの終了まで。Complete のときだけ意味を持つ
	Complete        bool          // 必須チェックがすべて終わっている
	Missing         []string      // 見つからない、または終わっていない必須チェック
	LastRequired    string        // 最後に終わった必須チェック
	RunnerTime      time.Duration
	BilledMinutes   int
	Jobs            int // 開始したジョブの数
	SkippedJobs     int
	MaxQueue        time.Duration
	MaxQueueJob     string
	Path            []pathEntry
	PathQueue       time.Duration // 最長経路のジョブの待ちの和。経過のうち runner の空きを待っていた分
	Categories      []string
	RequiredFailing []string // 必須チェックのうち success・skipped・neutral 以外で終わったもの
}

// startedJob は、ジョブが runner で実際に走ったかを返す。skip されたジョブは開始と終了の時刻が無いか同じになる。
func startedJob(j job) bool {
	if j.Conclusion == "skipped" || j.StartedAt.IsZero() || j.CompletedAt.IsZero() {
		return false
	}
	return j.CompletedAt.After(j.StartedAt)
}

func analyze(in runInput, required []string) runStats {
	s := runStats{Run: in.Run, Categories: categorize(in.Files)}
	for _, j := range in.Jobs {
		if !startedJob(j) {
			if j.Conclusion == "skipped" {
				s.SkippedJobs++
			}
			continue
		}
		d := j.CompletedAt.Sub(j.StartedAt)
		s.Jobs++
		s.RunnerTime += d
		s.BilledMinutes += int(math.Ceil(d.Minutes()))
		if q := j.StartedAt.Sub(j.CreatedAt); q > s.MaxQueue {
			s.MaxQueue, s.MaxQueueJob = q, j.Name
		}
	}
	analyzeRequired(&s, in, required)
	if s.LastRequired != "" {
		s.Path = criticalPath(in.Jobs, s.LastRequired)
		for _, p := range s.Path {
			s.PathQueue += p.Queue
		}
	}
	return s
}

// analyzeRequired は必須チェックの終わりから経過を決める。必須チェックの名前が、この run のジョブ（最新の試行）にあれば
// そのジョブを使う。無ければ（actionlint のように別の workflow が作るもの）commit の check run から、この run の作成より後に
// 始まったものを選び、最も早く終わったものを使う。後から同じ commit で走る別の workflow（週次の検証など）が同じ名前の
// check run を作っても、この run の経過に入れないため。
func analyzeRequired(s *runStats, in runInput, required []string) {
	var last time.Time
	for _, name := range required {
		c, ok := requiredResult(in, name)
		if !ok {
			s.Missing = append(s.Missing, name)
			continue
		}
		switch c.Conclusion {
		case "success", "skipped", "neutral":
		default:
			s.RequiredFailing = append(s.RequiredFailing, name)
		}
		if c.CompletedAt.After(last) {
			last, s.LastRequired = c.CompletedAt, name
		}
	}
	s.Complete = len(s.Missing) == 0
	if s.Complete {
		s.Elapsed = last.Sub(in.Run.CreatedAt)
	}
}

// runStartSlack は、別の workflow の check run がこの run より前に作られたとみなす許容。同じ push で作られた workflow の
// 作成時刻は数秒ずれる。
const runStartSlack = time.Minute

func requiredResult(in runInput, name string) (checkRun, bool) {
	var found *job
	for i := range in.Jobs {
		j := &in.Jobs[i]
		if j.Name == name && (found == nil || j.CompletedAt.After(found.CompletedAt)) {
			found = j
		}
	}
	if found != nil {
		if found.Status != "completed" || found.CompletedAt.IsZero() {
			return checkRun{}, false
		}
		return checkRun{Name: name, Status: found.Status, Conclusion: found.Conclusion, StartedAt: found.StartedAt, CompletedAt: found.CompletedAt}, true
	}
	var best *checkRun
	for i := range in.Checks {
		c := &in.Checks[i]
		if c.Name != name || c.Status != "completed" || c.CompletedAt.IsZero() || c.StartedAt.Before(in.Run.CreatedAt.Add(-runStartSlack)) {
			continue
		}
		if best == nil || c.CompletedAt.Before(best.CompletedAt) {
			best = c
		}
	}
	if best == nil {
		return checkRun{}, false
	}
	return *best, true
}

// pathSlack は、前のジョブの終了から後続のジョブの作成までに許す遅れ。GitHub は依存の解決から数秒で後続を作る。
const pathSlack = 15 * time.Second

// criticalPath は name のジョブから、作成の直前（pathSlack 以内）に終わったジョブを順にたどる。
// 候補が複数あれば最も遅く終わったものを選ぶ。run の始めに作られたジョブに着いたら止める。
func criticalPath(jobs []job, name string) []pathEntry {
	var cur *job
	for i := range jobs {
		if jobs[i].Name == name && startedJob(jobs[i]) {
			cur = &jobs[i]
		}
	}
	var out []pathEntry
	seen := map[int64]bool{}
	for cur != nil && !seen[cur.ID] {
		seen[cur.ID] = true
		out = append(out, pathEntry{Job: *cur, Queue: cur.StartedAt.Sub(cur.CreatedAt), Exec: cur.CompletedAt.Sub(cur.StartedAt)})
		var prev *job
		for i := range jobs {
			p := &jobs[i]
			if !startedJob(*p) || seen[p.ID] {
				continue
			}
			if p.CompletedAt.After(cur.CreatedAt) || cur.CreatedAt.Sub(p.CompletedAt) > pathSlack {
				continue
			}
			if prev == nil || p.CompletedAt.After(prev.CompletedAt) {
				prev = p
			}
		}
		cur = prev
	}
	slices.Reverse(out)
	return out
}

// categorize は変えたファイルの種類を返す。同じ種類は 1 回だけ、名前順に並べる。
func categorize(files []string) []string {
	set := map[string]bool{}
	for _, f := range files {
		base := path.Base(f)
		switch {
		case f == "go.mod" || f == "go.sum" || f == "web/package.json" || f == "web/pnpm-lock.yaml" || f == "package.json" || f == "package-lock.json":
			set["deps"] = true
		case strings.HasPrefix(f, ".github/"):
			set["ci"] = true
		case strings.HasPrefix(f, "web/"):
			set["web"] = true
		case strings.HasSuffix(f, ".go"):
			set["go"] = true
		case strings.HasSuffix(f, ".sql"):
			set["sql"] = true
		case strings.HasSuffix(base, ".md") || strings.HasPrefix(f, "docs/"):
			set["docs"] = true
		default:
			set["other"] = true
		}
	}
	out := make([]string, 0, len(set))
	for k := range set {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

// distribution は標本の数・中央値・95 パーセンタイル・最大。分位点は最近傍順位法で取る。
type distribution struct {
	N             int
	P50, P95, Max time.Duration
}

func distributionOf(xs []time.Duration) distribution {
	if len(xs) == 0 {
		return distribution{}
	}
	s := slices.Clone(xs)
	slices.Sort(s)
	rank := func(p float64) time.Duration {
		i := int(math.Ceil(p*float64(len(s)))) - 1
		return s[max(i, 0)]
	}
	return distribution{N: len(s), P50: rank(0.5), P95: rank(0.95), Max: s[len(s)-1]}
}

// populationKind は集計の母集団に入るかを返す。入らないときは理由を返す。
func populationKind(s runStats) (ok bool, reason string) {
	switch {
	case s.Run.Status != "completed":
		return false, "running"
	case s.Run.Conclusion != "success":
		return false, s.Run.Conclusion
	case s.Run.RunAttempt > 1:
		// 失敗したジョブを再実行して緑にした run。経過に再実行までの時間が入るので、成功の分布に混ぜない。
		return false, "rerun"
	case !s.Complete:
		return false, "required-missing"
	case len(s.RequiredFailing) > 0:
		return false, "required-failed"
	}
	return true, ""
}
