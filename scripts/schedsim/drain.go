package main

import (
	"fmt"
	"math/rand/v2"
	"slices"
	"strings"
)

// drainWindow は mirakc を止めて起こし直すのに要る分数。止めてから起きて録画できるまでは
// 数秒だが、模擬は分単位なので、その間に始まる録画が無いことを 1 分の空きとして求める。
const drainWindow = 1

// DrainWait は、mirakc を止めたいと思った時刻から、録画中のものも window のうちに
// 始まる録画も無い時刻まで待つ分数を返す。window は止めてから起き直すまでの分数。録画は reserved を実行して録り始めた枠。
// at から horizon までに空きが無ければ -1 を返す。
func DrainWait(in Instance, attempts []Attempt, at, horizon, window int) int {
	var busy [][2]int
	for _, a := range attempts {
		if a.Started {
			s := in.Actual[a.Slot]
			busy = append(busy, [2]int{s.Start, s.End})
		}
	}
	slices.SortFunc(busy, func(a, b [2]int) int { return a[0] - b[0] })
	for t := at; t+window <= horizon; t++ {
		free := true
		for _, b := range busy {
			// [t, t+window) と [b0, b1) が重なれば止められない。
			if b[0] < t+window && t < b[1] {
				free = false
				break
			}
		}
		if free {
			return t - at
		}
	}
	return -1
}

// DrainReport は、計画停止で録画の無い時間まで待つ方式の待ち時間を、条件ごとに集める。
// 止めたい時刻は 3 日の間に 10 分おきに置く。
func DrainReport(n int, seed uint64) string {
	var b strings.Builder
	b.WriteString("\n### 録画の無い時間まで待つときの待ち時間（分）\n\n")
	b.WriteString("| 条件 | 待たずに止められる割合 | 待ち p50 | p95 | 最大 | 日中（9〜18 時）の最大 |\n|---|---|---|---|---|---|\n")
	policy := Policies[1] // 全枠＋重複排除
	for _, sc := range Scenarios {
		if sc.Days < 3 {
			continue
		}
		var waits []int
		var daytimeMax int
		r := rand.New(rand.NewPCG(seed, 2684))
		for range n {
			in := Generate(sc, TunerSets[1].Tuners, r)
			reserved, skip := policy.Plan(in)
			attempts := Execute(in, reserved, skip)
			horizon := sc.Days*24*60 + 24*60
			for at := 0; at < sc.Days*24*60; at += 10 {
				w := DrainWait(in, attempts, at, horizon, drainWindow)
				if w < 0 {
					continue
				}
				waits = append(waits, w)
				if h := at % (24 * 60); h >= 9*60 && h < 18*60 {
					daytimeMax = max(daytimeMax, w)
				}
			}
		}
		slices.Sort(waits)
		zero := 0
		for _, w := range waits {
			if w == 0 {
				zero++
			}
		}
		q := func(p float64) int { return waits[int(float64(len(waits)-1)*p)] }
		fmt.Fprintf(&b, "| %s | %.1f%% | %d | %d | %d | %d |\n", sc.Name, 100*float64(zero)/float64(len(waits)), q(0.5), q(0.95), waits[len(waits)-1], daytimeMax)
	}
	return b.String()
}
