package main

import (
	"slices"
	"sort"
)

// Tuner は 1 本のチューナー。Types は受けられる種別。mirakc は設定の並び順で空きを探す。
type Tuner struct {
	Name  string
	Types []string
}

func (t Tuner) accepts(channelType string) bool {
	return slices.Contains(t.Types, channelType)
}

// Slot は 1 つの放送枠。時刻は分。Intent は収集の意思（システムが同じ回と見なす単位）、
// Episode は評価用の真の回。候補の同定が誤ると Intent が同じで Episode が違う枠になる。
type Slot struct {
	Intent      int
	Episode     int
	ChannelType string
	Channel     string
	Start, End  int
}

// Intent は 1 つの収集の意思。Fixed が 0 以上なら、利用者が個別の放送枠を指定した手動予約で、
// その枠以外に置き換えない。
type Intent struct {
	Priority int
	Fixed    int
}

// Consumer は Rokuban から見えないチューナーの利用者（並走する別の録画など）。
type Consumer struct {
	ChannelType string
	Channel     string
	Start, End  int
	Priority    int
}

// Instance は 1 つの問題。Planned は計画時の番組表、Actual は実行時の番組表（EPG 変更で
// 時刻がずれうる。添字は Planned と対応する）。
type Instance struct {
	Tuners    []Tuner
	Intents   []Intent
	Planned   []Slot
	Actual    []Slot
	Consumers []Consumer
}

// Attempt は実行した 1 つの録画試行の結果。
type Attempt struct {
	Slot      int
	Complete  bool
	Started   bool
	Preempted bool
}

type user struct {
	slot     int // -1 は見えない利用者
	priority int
	channel  string
	end      int
}

type tunerState struct {
	channel string
	users   []*user
}

// skipFunc は、枠の開始時に、それまでの結果を見てその枠を録らないかを決める。
type skipFunc func(slot int, done []Attempt) bool

// Execute は mirakc の割り当て（docs/data/capacity.md の盲点と同じ読み）を模擬する。
// 開始時刻の順に、同じチャンネルで動いているチューナーへの相乗り、設定順で最初の空き、
// 優先度の低い利用者からの奪取の順に試す。一度掴んだチューナーは替えない。
// 奪われた録画は部分になる。同じ時刻は終了を先に処理する。
func Execute(in Instance, reserved []int, skip skipFunc) []Attempt {
	type event struct {
		at       int
		start    bool
		slot     int // -1 は見えない利用者
		consumer int
	}
	var events []event
	for _, s := range reserved {
		events = append(events, event{at: in.Actual[s].Start, start: true, slot: s})
	}
	for i, c := range in.Consumers {
		events = append(events, event{at: c.Start, start: true, slot: -1, consumer: i})
	}
	sort.SliceStable(events, func(i, j int) bool {
		if events[i].at != events[j].at {
			return events[i].at < events[j].at
		}
		// 見えない利用者を先に入れる（計画からは見えず、同時刻なら先に掴まれうる）
		return events[i].slot < events[j].slot
	})
	tuners := make([]tunerState, len(in.Tuners))
	attempts := map[int]*Attempt{}
	var order []int
	release := func(now int) {
		for i := range tuners {
			kept := tuners[i].users[:0]
			for _, u := range tuners[i].users {
				if u.end > now {
					kept = append(kept, u)
					continue
				}
				if u.slot >= 0 && attempts[u.slot].Started {
					attempts[u.slot].Complete = true
				}
			}
			tuners[i].users = kept
			if len(kept) == 0 {
				tuners[i].channel = ""
			}
		}
	}
	done := func() []Attempt {
		var out []Attempt
		for _, s := range order {
			out = append(out, *attempts[s])
		}
		return out
	}
	for _, e := range events {
		release(e.at)
		var ct, ch string
		var prio, end int
		if e.slot >= 0 {
			if skip != nil && skip(e.slot, done()) {
				continue
			}
			s := in.Actual[e.slot]
			ct, ch, prio, end = s.ChannelType, s.Channel, in.Intents[s.Intent].Priority, s.End
			attempts[e.slot] = &Attempt{Slot: e.slot}
			order = append(order, e.slot)
		} else {
			c := in.Consumers[e.consumer]
			ct, ch, prio, end = c.ChannelType, c.Channel, c.Priority, c.End
		}
		u := &user{slot: e.slot, priority: prio, channel: ch, end: end}
		chosen := pickTuner(in.Tuners, tuners, ct, ch, prio, attempts)
		if chosen < 0 {
			continue
		}
		tuners[chosen].channel = ct + "/" + ch
		tuners[chosen].users = append(tuners[chosen].users, u)
		if e.slot >= 0 {
			attempts[e.slot].Started = true
		}
	}
	release(1 << 30)
	return done()
}

// pickTuner は、同じチャンネルへの相乗り、設定順で最初の空き、より低い優先度の利用者
// からの奪取の順にチューナーを選ぶ。奪った録画には Preempted を立てる。取れなければ -1。
func pickTuner(config []Tuner, tuners []tunerState, ct, ch string, prio int, attempts map[int]*Attempt) int {
	for i, t := range config {
		if len(tuners[i].users) > 0 && tuners[i].channel == ct+"/"+ch && t.accepts(ct) {
			return i
		}
	}
	for i, t := range config {
		if len(tuners[i].users) == 0 && t.accepts(ct) {
			return i
		}
	}
	// mirakc の activate_tuner と同じく、奪える中で（最高優先度, 利用者の数）が最も小さい
	// チューナーを選び、同点なら設定順で先のものを選ぶ。
	lowest, lowestPrio, lowestUsers := -1, 0, 0
	for i, t := range config {
		if !t.accepts(ct) {
			continue
		}
		maxPrio := 0
		for _, v := range tuners[i].users {
			maxPrio = max(maxPrio, v.priority)
		}
		if maxPrio >= prio {
			continue
		}
		n := len(tuners[i].users)
		if lowest < 0 || maxPrio < lowestPrio || maxPrio == lowestPrio && n < lowestUsers {
			lowest, lowestPrio, lowestUsers = i, maxPrio, n
		}
	}
	if lowest < 0 {
		return -1
	}
	for _, v := range tuners[lowest].users {
		if v.slot >= 0 {
			attempts[v.slot].Preempted = true
		}
	}
	tuners[lowest].users = nil
	return lowest
}

// Policy は予約する枠と、実行時に枠を飛ばす規則を決める。
type Policy struct {
	Name string
	Plan func(in Instance) (reserved []int, skip skipFunc)
}

// slotsByIntent は Intent ごとの枠の添字を開始時刻順に返す。
func slotsByIntent(in Instance) [][]int {
	out := make([][]int, len(in.Intents))
	for i, s := range in.Planned {
		out[s.Intent] = append(out[s.Intent], i)
	}
	for _, slots := range out {
		sort.Slice(slots, func(a, b int) bool { return in.Planned[slots[a]].Start < in.Planned[slots[b]].Start })
	}
	return out
}

// skipIfCollected は、同じ Intent の録画が既に完了していれば枠を飛ばす（重複排除と同じ読み。
// 完了を見るのは枠の開始時で、真の回は見ない）。
func skipIfCollected(in Instance) skipFunc {
	return func(slot int, done []Attempt) bool {
		intent := in.Actual[slot].Intent
		if in.Intents[intent].Fixed == slot {
			// 手動の「録る」意図は重複排除に勝つ。
			return false
		}
		for _, a := range done {
			if a.Complete && in.Actual[a.Slot].Intent == intent && in.Actual[a.Slot].End <= in.Actual[slot].Start {
				return true
			}
		}
		return false
	}
}

// allSlots は全枠を返す。手動で枠を指定した意思は、その枠だけを予約する。
func allSlots(in Instance) []int {
	var out []int
	for i, s := range in.Planned {
		if f := in.Intents[s.Intent].Fixed; f >= 0 && f != i {
			continue
		}
		out = append(out, i)
	}
	return out
}

// withLaterSpares は、選んだ枠より後に始まる同じ意思の枠を予備として足す。予備は、
// 選んだ枠が完了していれば飛ばす。手動で枠を指定した意思には足さない。
func withLaterSpares(in Instance, chosen []int) ([]int, skipFunc) {
	primary := map[int]int{}
	for _, s := range chosen {
		primary[in.Planned[s].Intent] = s
	}
	out := append([]int(nil), chosen...)
	for intent, slots := range slotsByIntent(in) {
		p, ok := primary[intent]
		if !ok || in.Intents[intent].Fixed >= 0 {
			continue
		}
		for _, s := range slots {
			if in.Planned[s].Start >= in.Planned[p].End {
				out = append(out, s)
			}
		}
	}
	return out, skipIfCollected(in)
}

// fixedOrFirst は手動で指定した枠を返す。無ければ最初の枠。
func fixedOrFirst(in Instance, intent int, slots []int) int {
	if f := in.Intents[intent].Fixed; f >= 0 {
		return f
	}
	return slots[0]
}

// Policies は比べる方針。
var Policies = []Policy{
	{Name: "全枠（重複排除なし）", Plan: func(in Instance) ([]int, skipFunc) { return allSlots(in), nil }},
	{Name: "全枠＋重複排除（現行）", Plan: func(in Instance) ([]int, skipFunc) { return allSlots(in), skipIfCollected(in) }},
	{Name: "最初の枠だけ", Plan: func(in Instance) ([]int, skipFunc) {
		var out []int
		for intent, slots := range slotsByIntent(in) {
			if len(slots) > 0 {
				out = append(out, fixedOrFirst(in, intent, slots))
			}
		}
		return out, nil
	}},
	{Name: "貪欲に代替枠を選ぶ", Plan: func(in Instance) ([]int, skipFunc) { return greedy(in), nil }},
	{Name: "貪欲＋後の枠を予備に", Plan: func(in Instance) ([]int, skipFunc) { return withLaterSpares(in, greedy(in)) }},
}

// ExactWithSpares は全探索の枠に、後の枠を予備として足す。組み合わせが多すぎれば ok=false。
func ExactWithSpares(in Instance, limit int) ([]int, skipFunc, bool) {
	best, ok := Exact(in, limit)
	if !ok {
		return nil, nil, false
	}
	reserved, skip := withLaterSpares(in, best)
	return reserved, skip, true
}

// greedy は優先度の高い順、候補の少ない順に、計画の番組表で、既に完了していた枠を
// 壊さずに自分も完了する最も早い枠を選ぶ。どれも完了しなければ最初の枠を選ぶ。
// 完了しない枠を選んだ後も、他の枠の判定はその枠の失敗を数えない。
func greedy(in Instance) []int {
	byIntent := slotsByIntent(in)
	order := make([]int, 0, len(in.Intents))
	for i := range in.Intents {
		if len(byIntent[i]) > 0 {
			order = append(order, i)
		}
	}
	sort.SliceStable(order, func(a, b int) bool {
		ia, ib := in.Intents[order[a]], in.Intents[order[b]]
		if ia.Priority != ib.Priority {
			return ia.Priority > ib.Priority
		}
		return len(byIntent[order[a]]) < len(byIntent[order[b]])
	})
	planned := in
	planned.Actual = in.Planned
	planned.Consumers = nil
	var chosen []int
	complete := map[int]bool{}
	for _, intent := range order {
		candidates := byIntent[intent]
		if f := in.Intents[intent].Fixed; f >= 0 {
			candidates = []int{f}
		}
		pick := candidates[0]
		for _, s := range candidates {
			trial := append(append([]int(nil), chosen...), s)
			if keepsComplete(Execute(planned, trial, nil), complete, s) {
				pick = s
				break
			}
		}
		chosen = append(chosen, pick)
		complete = completeSet(Execute(planned, chosen, nil))
	}
	return chosen
}

// keepsComplete は、slot が完了し、before で完了していた枠がどれも完了したままかを返す。
func keepsComplete(attempts []Attempt, before map[int]bool, slot int) bool {
	after := completeSet(attempts)
	if !after[slot] {
		return false
	}
	for s := range before {
		if !after[s] {
			return false
		}
	}
	return true
}

func completeSet(attempts []Attempt) map[int]bool {
	out := map[int]bool{}
	for _, a := range attempts {
		if a.Complete {
			out[a.Slot] = true
		}
	}
	return out
}

// Exact は各 Intent に 1 枠（または無し）を選ぶ全組み合わせを、計画の番組表で
// 完了する異なる Intent の数、優先度の合計、録画本数の少なさの順で最大化する。
// mirakc の割り当ては単調でないので、複数の枠を予約する方針より多いとは限らない。
// 組み合わせが limit を超えたら ok=false を返す。
func Exact(in Instance, limit int) (best []int, ok bool) {
	byIntent := slotsByIntent(in)
	total := 1
	for i, slots := range byIntent {
		n := len(slots) + 1
		if in.Intents[i].Fixed >= 0 {
			n = 2
		}
		total *= n
		if total > limit {
			return nil, false
		}
	}
	planned := in
	planned.Actual = in.Planned
	planned.Consumers = nil
	bestScore := [3]int{-1}
	choice := make([]int, len(in.Intents))
	var walk func(i int)
	walk = func(i int) {
		if i == len(in.Intents) {
			var reserved []int
			for _, c := range choice {
				if c >= 0 {
					reserved = append(reserved, c)
				}
			}
			attempts := Execute(planned, reserved, nil)
			score := [3]int{0, 0, -len(reserved)}
			for _, a := range attempts {
				if a.Complete {
					score[0]++
					score[1] += in.Intents[in.Planned[a.Slot].Intent].Priority
				}
			}
			if score[0] > bestScore[0] || score[0] == bestScore[0] && (score[1] > bestScore[1] || score[1] == bestScore[1] && score[2] > bestScore[2]) {
				bestScore = score
				best = reserved
			}
			return
		}
		candidates := byIntent[i]
		if f := in.Intents[i].Fixed; f >= 0 {
			candidates = []int{f}
		}
		choice[i] = -1
		walk(i + 1)
		for _, s := range candidates {
			choice[i] = s
			walk(i + 1)
		}
	}
	walk(0)
	return best, true
}

// Outcome は 1 つの方針を 1 つの問題で実行した結果の集計。
type Outcome struct {
	Collected     int // 完全な録画のある異なる真の回
	Wanted        int // 真の回の数
	Partial       int // 始めたが奪われた録画
	NoTuner       int // チューナーを取れなかった枠
	Recordings    int // 完了した録画の本数
	Extra         int // 同じ真の回の 2 本目以降
	FalseSubstit  int // システムは集めたと見なすが真の回が欠けた Intent
	PriorityLoss  int // より低い優先度の Intent を集め、高い優先度の Intent を落とした組
	MissedFixed   int // 手動で指定した枠を録れなかった Intent
	AttemptsTotal int
}

// Evaluate は試行の結果を真の回で採点する。
func Evaluate(in Instance, attempts []Attempt) Outcome {
	var o Outcome
	collectedEpisode := map[int]bool{}
	// 意思として求めた真の回は、各 Intent の最初の枠の Episode とする。
	wanted := map[int]int{}
	for i, slots := range slotsByIntent(in) {
		if len(slots) > 0 {
			wanted[i] = in.Planned[fixedOrFirst(in, i, slots)].Episode
		}
	}
	o.Wanted = len(wanted)
	intentDone := map[int]bool{}
	for _, a := range attempts {
		o.AttemptsTotal++
		s := in.Actual[a.Slot]
		switch {
		case a.Complete:
			o.Recordings++
			if collectedEpisode[s.Episode] {
				o.Extra++
			}
			collectedEpisode[s.Episode] = true
			intentDone[s.Intent] = true
		case !a.Started:
			o.NoTuner++
		default:
			o.Partial++
		}
	}
	for intent, ep := range wanted {
		if collectedEpisode[ep] {
			o.Collected++
		} else if intentDone[intent] {
			o.FalseSubstit++
		}
		if f := in.Intents[intent].Fixed; f >= 0 {
			ok := false
			for _, a := range attempts {
				if a.Slot == f && a.Complete {
					ok = true
				}
			}
			if !ok {
				o.MissedFixed++
			}
		}
	}
	for a, ea := range wanted {
		if collectedEpisode[ea] {
			continue
		}
		for b, eb := range wanted {
			if collectedEpisode[eb] && in.Intents[b].Priority < in.Intents[a].Priority {
				o.PriorityLoss++
				break
			}
		}
	}
	return o
}
