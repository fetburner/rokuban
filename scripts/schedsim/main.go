// ci-extra-deps: none

// Command schedsim は、再放送の候補を含む予約割当の方針を、合成の番組表と mirakc の
// 割り当ての模擬で比べるオフラインの判定である（製品の予約と容量表示は変えない）。
//
// 番組表は合成で、実データではない。チューナーは地上波専用 2 本と兼用 2 本（兼用を先に書く
// 設定と、専用を先に書く設定）。各方針を同じ乱数の問題に当て、完全な録画のある異なる回の数、
// 部分録画、チューナーを取れなかった枠、余分な録画、誤代替、計画の時間を集計する。
//
// 使い方:
//
//	go run ./scripts/schedsim -n 200
//	go run ./scripts/schedsim -mode sites -n 200
//
// sites は、2 サイトで、全サイト予約（N 予約）・1 サイト・重要な番組だけ全サイト・
// 開始前の障害で別サイトへ移す方針を、サイトの障害・共通要因の障害・独立の失敗の下で比べる。
package main

import (
	"flag"
	"fmt"
	"math/rand/v2"
	"os"
	"slices"
	"strings"
	"time"
)

// Scenario は問題の生成条件。
type Scenario struct {
	Name string
	// Intents は収集の意思の数、Rebroadcast は再放送の枠を持つ意思の割合。
	Intents     int
	Rebroadcast float64
	// PrimeShare はゴールデンタイム（19〜23 時）に置く枠の割合。
	PrimeShare float64
	BSShare    float64
	// EPGChange は計画の後に時刻がずれる枠の割合、IdentityError は再放送の枠が実は別の回である割合。
	EPGChange     float64
	IdentityError float64
	// Consumer は見えない利用者（並走する別の録画）を 1 つ置くか。
	Consumer bool
	// FixedShare は手動で枠を指定した意思の割合。
	FixedShare float64
	Days       int
}

// Scenarios は比べる条件。
var Scenarios = []Scenario{
	{Name: "通常の 3 日", Intents: 40, Rebroadcast: 0.4, PrimeShare: 0.5, BSShare: 0.3, Days: 3},
	{Name: "特別編成（ゴールデンに集中）", Intents: 60, Rebroadcast: 0.4, PrimeShare: 0.8, BSShare: 0.3, Days: 3},
	{Name: "EPG 変更・候補の同定の誤り", Intents: 40, Rebroadcast: 0.4, PrimeShare: 0.5, BSShare: 0.3, Days: 3, EPGChange: 0.1, IdentityError: 0.05},
	{Name: "見えない利用者・手動の枠指定", Intents: 40, Rebroadcast: 0.4, PrimeShare: 0.5, BSShare: 0.3, Days: 3, Consumer: true, FixedShare: 0.1},
	{Name: "小規模（全探索と比べる）", Intents: 9, Rebroadcast: 0.6, PrimeShare: 0.9, BSShare: 0.4, Days: 1},
}

// TunerSets はチューナーの構成。
var TunerSets = []struct {
	Name   string
	Tuners []Tuner
}{
	{"兼用を先に書く", []Tuner{{"B1", []string{"GR", "BS", "CS"}}, {"B2", []string{"GR", "BS", "CS"}}, {"A1", []string{"GR"}}, {"A2", []string{"GR"}}}},
	{"専用を先に書く", []Tuner{{"A1", []string{"GR"}}, {"A2", []string{"GR"}}, {"B1", []string{"GR", "BS", "CS"}}, {"B2", []string{"GR", "BS", "CS"}}}},
}

// Generate は乱数から 1 つの問題を作る。
func Generate(sc Scenario, tuners []Tuner, r *rand.Rand) Instance {
	in := Instance{Tuners: tuners}
	durations := []int{30, 30, 30, 60, 60, 90, 120}
	slot := func(intent, episode, day int) Slot {
		ct := "GR"
		ch := fmt.Sprintf("%d", 20+r.IntN(7))
		if r.Float64() < sc.BSShare {
			ct, ch = "BS", fmt.Sprintf("%d", 100+r.IntN(10)*10)
		}
		var start int
		if r.Float64() < sc.PrimeShare {
			start = 19*60 + r.IntN(8)*30
		} else {
			start = 6*60 + r.IntN(26)*30
		}
		d := durations[r.IntN(len(durations))]
		start += day * 24 * 60
		return Slot{Intent: intent, Episode: episode, ChannelType: ct, Channel: ch, Start: start, End: start + d}
	}
	episode := 0
	for i := range sc.Intents {
		in.Intents = append(in.Intents, Intent{Priority: 1 + r.IntN(3), Fixed: -1})
		day := r.IntN(sc.Days)
		first := slot(i, episode, day)
		in.Planned = append(in.Planned, first)
		if r.Float64() < sc.Rebroadcast {
			for range 1 + r.IntN(2) {
				re := slot(i, episode, min(sc.Days-1, day+r.IntN(sc.Days)))
				if re.Start <= first.Start {
					re.Start, re.End = re.Start+24*60, re.End+24*60
				}
				re.End = re.Start + (first.End - first.Start)
				if r.Float64() < sc.IdentityError {
					episode++
					re.Episode = episode
				}
				in.Planned = append(in.Planned, re)
			}
		}
		episode++
		if r.Float64() < sc.FixedShare {
			in.Intents[i].Fixed = len(in.Planned) - 1
		}
	}
	in.Actual = slices.Clone(in.Planned)
	for i := range in.Actual {
		if r.Float64() < sc.EPGChange {
			shift := []int{-30, 30, 60}[r.IntN(3)]
			in.Actual[i].Start += shift
			in.Actual[i].End += shift
		}
	}
	if sc.Consumer {
		start := 19*60 + r.IntN(4)*30 + r.IntN(sc.Days)*24*60
		in.Consumers = append(in.Consumers, Consumer{ChannelType: "GR", Channel: "99", Start: start, End: start + 120, Priority: 10})
	}
	return in
}

type tally struct {
	Outcome
	planTimes []time.Duration
	instances int
	vsExact   int
}

func (t *tally) add(o Outcome) {
	t.Collected += o.Collected
	t.Wanted += o.Wanted
	t.Partial += o.Partial
	t.NoTuner += o.NoTuner
	t.Recordings += o.Recordings
	t.Extra += o.Extra
	t.FalseSubstit += o.FalseSubstit
	t.PriorityLoss += o.PriorityLoss
	t.MissedFixed += o.MissedFixed
	t.instances++
}

func percentile(ds []time.Duration, p float64) time.Duration {
	if len(ds) == 0 {
		return 0
	}
	s := slices.Clone(ds)
	slices.Sort(s)
	return s[int(float64(len(s)-1)*p)]
}

func main() {
	n := flag.Int("n", 200, "条件ごとの問題の数")
	seed := flag.Uint64("seed", 2672, "乱数の種")
	mode := flag.String("mode", "assign", "assign（再放送の枠の割当）、sites（複数サイトの冗長録画）か drain（録画の無い時間まで待つ停止）")
	flag.Parse()
	switch *mode {
	case "sites":
		if _, err := os.Stdout.WriteString(SitesReport(*n, *seed)); err != nil {
			os.Exit(1)
		}
		return
	case "drain":
		if _, err := os.Stdout.WriteString(DrainReport(*n, *seed)); err != nil {
			os.Exit(1)
		}
		return
	case "assign":
	default:
		fmt.Fprintf(os.Stderr, "unknown -mode %q (assign, sites or drain)\n", *mode)
		os.Exit(2)
	}
	var b strings.Builder
	for _, set := range TunerSets {
		for _, sc := range Scenarios {
			fmt.Fprintf(&b, "\n### %s / %s（%d 問）\n\n", sc.Name, set.Name, *n)
			b.WriteString("| 方針 | 集めた回 / 求めた回 | 部分録画 | チューナー無し | 録画本数 | 余分 | 誤代替 | 優先度の逆転 | 手動枠の取りこぼし | 全探索より少ない問題 | 計画 p50 / p95 / 最大 |\n|---|---|---|---|---|---|---|---|---|---|---|\n")
			tallies := make([]tally, len(Policies)+2)
			exactAvailable := 0
			for i := range *n {
				in := Generate(sc, set.Tuners, rand.New(rand.NewPCG(*seed, uint64(i))))
				var exactCollected = -1
				if sc.Intents <= 10 {
					t0 := time.Now()
					best, ok := Exact(in, 2_000_000)
					d := time.Since(t0)
					if ok {
						exactAvailable++
						o := Evaluate(in, Execute(in, best, nil))
						tallies[len(Policies)].add(o)
						tallies[len(Policies)].planTimes = append(tallies[len(Policies)].planTimes, d)
						exactCollected = o.Collected
						reserved, skip, _ := ExactWithSpares(in, 2_000_000)
						tallies[len(Policies)+1].add(Evaluate(in, Execute(in, reserved, skip)))
						tallies[len(Policies)+1].planTimes = append(tallies[len(Policies)+1].planTimes, d)
					}
				}
				for p, policy := range Policies {
					t0 := time.Now()
					reserved, skip := policy.Plan(in)
					d := time.Since(t0)
					o := Evaluate(in, Execute(in, reserved, skip))
					tallies[p].add(o)
					tallies[p].planTimes = append(tallies[p].planTimes, d)
					if exactCollected >= 0 && o.Collected < exactCollected {
						tallies[p].vsExact++
					}
				}
			}
			names := make([]string, 0, len(Policies)+1)
			for _, p := range Policies {
				names = append(names, p.Name)
			}
			names = append(names, "1 意思 1 枠の全探索", "全探索＋後の枠を予備に")
			for i, t := range tallies {
				if t.instances == 0 {
					continue
				}
				vs := "-"
				if exactAvailable > 0 && i < len(Policies) {
					vs = fmt.Sprintf("%d / %d", t.vsExact, exactAvailable)
				}
				fmt.Fprintf(&b, "| %s | %d / %d | %d | %d | %d | %d | %d | %d | %d | %s | %s / %s / %s |\n",
					names[i], t.Collected, t.Wanted, t.Partial, t.NoTuner, t.Recordings, t.Extra, t.FalseSubstit, t.PriorityLoss, t.MissedFixed, vs,
					round(percentile(t.planTimes, 0.5)), round(percentile(t.planTimes, 0.95)), round(percentile(t.planTimes, 1)))
			}
		}
	}
	if _, err := os.Stdout.WriteString(b.String()); err != nil {
		os.Exit(1)
	}
}

func round(d time.Duration) string {
	switch {
	case d >= time.Second:
		return d.Round(10 * time.Millisecond).String()
	case d >= time.Millisecond:
		return d.Round(10 * time.Microsecond).String()
	default:
		return d.Round(time.Microsecond).String()
	}
}
