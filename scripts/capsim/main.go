// capsim は録画の置き場の満杯を事前に警告する方針を、模擬の上で比べる。
//
// 1 つのサイトに mirakc の録画バッファと原本の置き場があり、予約どおりに録画・
// ingest・encode・転送が進む。方針は 1 時間ごとに、Rokuban から見える情報だけで
// 「7 日のうちに満杯になる」かを判定する。結果を、置き場が実際に満杯になって
// 仕事が止まった時刻と突き合わせる。
//
//	go run ./scripts/capsim -seeds 40
package main

import (
	"flag"
	"fmt"
	"math/rand/v2"
	"os"
	"sort"
	"strings"
)

func main() {
	seeds := flag.Int("seeds", 40, "シナリオごとの乱数の種の数")
	only := flag.String("scenario", "", "この名前を含むシナリオだけを走らせる")
	flag.Parse()

	policies := []Policy{Current{}, Fixed{}, Conservative{}, Trend{}, Assign{}}
	for _, build := range Scenarios() {
		name := build(rand.New(rand.NewPCG(0, 0))).Name
		if *only != "" && !strings.Contains(name, *only) {
			continue
		}
		fmt.Printf("## %s\n\n", name)
		fmt.Println("| 方針 | 満杯 | 24h 前に警告 | 72h 前に警告 | 先行の中央値 | 誤報の率 | 欠けた録画 | 満杯から欠損まで | 別の置き場へ | 観測が古い |")
		fmt.Println("|---|---|---|---|---|---|---|---|---|---|")
		for _, pol := range policies {
			var agg Aggregate
			for i := 0; i < *seeds; i++ {
				sc := build(rand.New(rand.NewPCG(uint64(i), 7)))
				agg.Add(Run(sc, pol))
			}
			fmt.Printf("| %s | %s |\n", pol.Name(), agg.Row())
		}
		fmt.Println()
	}
	_ = os.Stdout.Sync()
}

// Aggregate は種ごとの結果をまとめる。
type Aggregate struct {
	Runs, Incidents, Warned24, Warned72 int
	Leads                               []float64
	SafeEvals, FalseEvals               int
	Lost, Routed, StaleEvals, Evals     int
	Early                               int
	ToLoss                              []float64
}

// Add は 1 本の結果を足す。
func (a *Aggregate) Add(o Outcome) {
	a.Runs++
	a.Routed += o.Routed
	a.Lost += o.LostRecording
	T := o.FirstENOSPC
	if T >= 0 && o.FirstLost >= T {
		a.ToLoss = append(a.ToLoss, float64(o.FirstLost-T)/minutesPerHour)
	}
	for _, st := range o.Stale {
		a.Evals++
		if st {
			a.StaleEvals++
		}
	}
	for i, t := range o.EvalTimes {
		if T >= 0 && t >= T {
			break
		}
		if T < 0 || T > t+forecastWindow {
			a.SafeEvals++
			if o.Warned[i] {
				a.FalseEvals++
			}
		}
	}
	if T < 0 || len(o.EvalTimes) == 0 || T > o.EvalTimes[len(o.EvalTimes)-1]+evaluateEvery {
		return
	}
	a.Incidents++
	if T < 72*minutesPerHour {
		// 始まって 3 日以内の満杯は、先行を測る余地が無いので別に数える
		a.Early++
		return
	}
	if warnedAt(o, T-24*minutesPerHour) {
		a.Warned24++
	}
	if warnedAt(o, T-72*minutesPerHour) {
		a.Warned72++
	}
	a.Leads = append(a.Leads, leadHours(o, T))
}

// warnedAt は時刻 at の直前の評価が警告していたかを返す。
func warnedAt(o Outcome, at int) bool {
	idx := -1
	for i, t := range o.EvalTimes {
		if t <= at {
			idx = i
		}
	}
	return idx >= 0 && o.Warned[idx]
}

// leadHours は満杯の直前まで途切れずに続いた警告の長さ（時間）。
func leadHours(o Outcome, T int) float64 {
	last := -1
	for i, t := range o.EvalTimes {
		if t < T {
			last = i
		}
	}
	if last < 0 || !o.Warned[last] {
		return 0
	}
	first := last
	for first > 0 && o.Warned[first-1] {
		first--
	}
	return float64(T-o.EvalTimes[first]) / minutesPerHour
}

// Row は表の 1 行を作る。
func (a Aggregate) Row() string {
	median := "—"
	if len(a.Leads) > 0 {
		l := append([]float64(nil), a.Leads...)
		sort.Float64s(l)
		median = fmt.Sprintf("%.0fh", l[len(l)/2])
	}
	fa := "—"
	if a.SafeEvals > 0 {
		fa = fmt.Sprintf("%.1f%%", 100*float64(a.FalseEvals)/float64(a.SafeEvals))
	}
	toLoss := "—"
	if len(a.ToLoss) > 0 {
		l := append([]float64(nil), a.ToLoss...)
		sort.Float64s(l)
		toLoss = fmt.Sprintf("%.0fh", l[len(l)/2])
	}
	inc := fmt.Sprintf("%d/%d", a.Incidents, a.Runs)
	if a.Early > 0 {
		inc += fmt.Sprintf("（3 日以内 %d）", a.Early)
	}
	return fmt.Sprintf("%s | %d | %d | %s | %s | %.2f | %s | %.1f | %.1f%%",
		inc, a.Warned24, a.Warned72, median, fa,
		float64(a.Lost)/float64(a.Runs), toLoss, float64(a.Routed)/float64(a.Runs),
		100*float64(a.StaleEvals)/float64(max(a.Evals, 1)))
}

// Scenarios はシナリオの組み立て方の一覧。
func Scenarios() []func(*rand.Rand) Scenario {
	const (
		days    = 21
		perDay  = 12
		bsShare = 0.25
		gb      = 1000.0
	)
	base := func(r *rand.Rand, name string) Scenario {
		return Scenario{
			Name:        name,
			Horizon:     days * minutesPerDay,
			Programs:    GenerateSchedule(r, days, perDay, bsShare),
			ArchiveFree: (800 + 2200*r.Float64()) * gb,
			BufferCap:   1500 * gb,
			SecondFree:  2000 * gb,
		}
	}
	return []func(*rand.Rand) Scenario{
		func(r *rand.Rand) Scenario { return base(r, "通常") },
		func(r *rand.Rand) Scenario {
			sc := base(r, "同時録画が多い")
			sc.Programs = GenerateSchedule(r, days, 24, bsShare)
			sc.ArchiveFree = (1600 + 3400*r.Float64()) * gb
			return sc
		},
		func(r *rand.Rand) Scenario {
			sc := base(r, "ビットレートが上がる")
			early := GenerateSchedule(r, 7, perDay, 0)
			for i := range early {
				early[i].MBPerMin = 12 * mbpsToMBPerMin
			}
			late := GenerateSchedule(r, days, perDay, 0.6)
			var progs []Program
			progs = append(progs, early...)
			for _, p := range late {
				if p.Start >= 7*minutesPerDay {
					p.MBPerMin = drawRate(r, p.Kind, r.Float64() < 0.3)
					progs = append(progs, p)
				}
			}
			sc.Programs = progs
			return sc
		},
		func(r *rand.Rand) Scenario {
			sc := base(r, "先行する大容量転送")
			sc.TransferFrom = 2 * minutesPerDay
			sc.TransferTotalMB = 1500 * gb
			sc.ArchiveFree += 1500 * gb
			return sc
		},
		func(r *rand.Rand) Scenario {
			sc := base(r, "予期しない消費")
			sc.ExternalFrom = 3 * minutesPerDay
			sc.ExternalPerMin = 100 * gb / minutesPerDay
			sc.ArchiveFree += 1000 * gb
			return sc
		},
		func(r *rand.Rand) Scenario {
			sc := base(r, "置き場の切断")
			sc.DisconnectFrom = 6 * minutesPerDay
			sc.DisconnectTo = 9 * minutesPerDay
			sc.BufferCap = 200 * gb
			return sc
		},
		func(r *rand.Rand) Scenario {
			sc := base(r, "観測の停止")
			sc.ObserveStopFrom = 3 * minutesPerDay
			return sc
		},
		func(r *rand.Rand) Scenario {
			sc := base(r, "予約の追加")
			extra := GenerateSchedule(r, days, 10, bsShare)
			for _, p := range extra {
				if p.Start < 6*minutesPerDay {
					continue
				}
				if p.KnownAt < 5*minutesPerDay {
					p.KnownAt = 5 * minutesPerDay
				}
				if overlapCount(sc.Programs, p.Start, p.Start+p.Dur) < tuners {
					sc.Programs = append(sc.Programs, p)
				}
			}
			return sc
		},
		func(r *rand.Rand) Scenario {
			sc := base(r, "原本をエンコード後に消す")
			sc.UntilEnc = true
			sc.ArchiveFree = (150 + 600*r.Float64()) * gb
			return sc
		},
	}
}
