package main

import (
	"math/rand/v2"
	"testing"
)

var (
	tunerGR  = Tuner{Name: "A", Types: []string{"GR"}}
	tunerAll = Tuner{Name: "B", Types: []string{"GR", "BS", "CS"}}
)

func hm(h, m int) int { return h*60 + m }

func single(slots ...Slot) Instance {
	in := Instance{}
	for i := range slots {
		slots[i].Intent, slots[i].Episode = i, i
		in.Intents = append(in.Intents, Intent{Priority: 1, Fixed: -1})
	}
	in.Planned, in.Actual = slots, slots
	return in
}

func completeSlots(attempts []Attempt) map[int]bool {
	out := map[int]bool{}
	for _, a := range attempts {
		if a.Complete {
			out[a.Slot] = true
		}
	}
	return out
}

func indices(n int) []int {
	out := make([]int, n)
	for i := range out {
		out[i] = i
	}
	return out
}

// TestExecuteFirstFitCounterexamples は、どの瞬間も本数は足りるのに mirakc の割り当て
// （設定順の最初の空き、途中で替えない）では BS が取れない 2 つの例を固定する。
func TestExecuteFirstFitCounterexamples(t *testing.T) {
	t.Run("割り当て方はあるが設定順の first-fit が選ばない", func(t *testing.T) {
		in := single(
			Slot{ChannelType: "GR", Channel: "16", Start: hm(21, 0), End: hm(23, 0)},
			Slot{ChannelType: "GR", Channel: "21", Start: hm(22, 0), End: hm(24, 0)},
			Slot{ChannelType: "BS", Channel: "101", Start: hm(23, 30), End: hm(24, 30)},
		)
		in.Tuners = []Tuner{tunerGR, tunerAll}
		got := completeSlots(Execute(in, indices(3), nil))
		if !got[0] || !got[1] || got[2] {
			t.Fatalf("complete = %v, want the two GR only", got)
		}
	})
	t.Run("兼用を先に書くと 2 本で落ちる", func(t *testing.T) {
		in := single(
			Slot{ChannelType: "GR", Channel: "16", Start: hm(21, 0), End: hm(22, 0)},
			Slot{ChannelType: "BS", Channel: "101", Start: hm(21, 30), End: hm(22, 30)},
		)
		in.Tuners = []Tuner{tunerAll, tunerGR}
		if got := completeSlots(Execute(in, indices(2), nil)); got[1] {
			t.Fatalf("complete = %v, want BS lost", got)
		}
		in.Tuners = []Tuner{tunerGR, tunerAll}
		if got := completeSlots(Execute(in, indices(2), nil)); !got[0] || !got[1] {
			t.Fatalf("complete = %v with the dedicated tuner first, want both", got)
		}
	})
	t.Run("途中で替えずに割り当てる方法が無い", func(t *testing.T) {
		in := single(
			Slot{ChannelType: "GR", Channel: "16", Start: hm(21, 0), End: hm(22, 0)},
			Slot{ChannelType: "BS", Channel: "111", Start: hm(21, 0), End: hm(21, 30)},
			Slot{ChannelType: "GR", Channel: "21", Start: hm(21, 45), End: hm(22, 45)},
			Slot{ChannelType: "BS", Channel: "101", Start: hm(22, 15), End: hm(22, 45)},
		)
		in.Tuners = []Tuner{tunerGR, tunerAll}
		if got := completeSlots(Execute(in, indices(4), nil)); got[3] || len(got) != 3 {
			t.Fatalf("complete = %v, want all but the second BS", got)
		}
	})
}

// TestExecuteSharesAChannelAndPreemptsLowerPriority は、同じチャンネルの相乗りと、
// 高い優先度の録画が低い優先度の録画を途中で切ることを見る。
func TestExecuteSharesAChannelAndPreemptsLowerPriority(t *testing.T) {
	in := single(
		Slot{ChannelType: "GR", Channel: "16", Start: 0, End: 60},
		Slot{ChannelType: "GR", Channel: "16", Start: 30, End: 90},
		Slot{ChannelType: "GR", Channel: "21", Start: 40, End: 100},
	)
	in.Tuners = []Tuner{tunerGR}
	in.Intents[2].Priority = 2
	attempts := Execute(in, indices(3), nil)
	byslot := map[int]Attempt{}
	for _, a := range attempts {
		byslot[a.Slot] = a
	}
	if !byslot[2].Complete {
		t.Fatalf("higher priority attempt = %+v, want complete", byslot[2])
	}
	for _, s := range []int{0, 1} {
		if a := byslot[s]; a.Complete || !a.Started || !a.Preempted {
			t.Fatalf("shared attempt %d = %+v, want started then preempted", s, a)
		}
	}
	o := Evaluate(in, attempts)
	if o.Partial != 2 || o.Collected != 1 || o.NoTuner != 0 {
		t.Fatalf("outcome = %+v, want 2 partial and 1 collected", o)
	}
}

// TestSkipIfCollected は、重複排除と同じ読み（同じ意思の録画が開始前に完了していれば飛ばす）と、
// 手動で指定した枠を飛ばさないことを見る。
func TestSkipIfCollected(t *testing.T) {
	in := Instance{
		Tuners:  []Tuner{tunerGR},
		Intents: []Intent{{Priority: 1, Fixed: -1}},
		Planned: []Slot{
			{Intent: 0, ChannelType: "GR", Channel: "16", Start: 0, End: 30},
			{Intent: 0, ChannelType: "GR", Channel: "16", Start: 60, End: 90},
		},
	}
	in.Actual = in.Planned
	if got := Evaluate(in, Execute(in, indices(2), skipIfCollected(in))); got.Recordings != 1 || got.Extra != 0 {
		t.Fatalf("outcome = %+v, want the rebroadcast skipped", got)
	}
	in.Intents[0].Fixed = 1
	if got := Evaluate(in, Execute(in, indices(2), skipIfCollected(in))); got.Recordings != 2 || got.Extra != 1 {
		t.Fatalf("outcome = %+v, want the fixed slot recorded too", got)
	}
}

// TestGreedyMovesToTheRebroadcast は、1 本のチューナーで、再放送のある意思を後の枠へ
// 動かせば 2 つとも集まる例で、貪欲が後の枠を選び、最初の枠だけでは 1 つ落ちることを見る。
func TestGreedyMovesToTheRebroadcast(t *testing.T) {
	in := Instance{
		Tuners:  []Tuner{tunerGR},
		Intents: []Intent{{Priority: 1, Fixed: -1}, {Priority: 1, Fixed: -1}},
		Planned: []Slot{
			{Intent: 0, Episode: 0, ChannelType: "GR", Channel: "16", Start: 0, End: 60},
			{Intent: 1, Episode: 1, ChannelType: "GR", Channel: "21", Start: 0, End: 60},
			{Intent: 1, Episode: 1, ChannelType: "GR", Channel: "21", Start: 120, End: 180},
		},
	}
	in.Actual = in.Planned
	for _, tt := range []struct {
		policy string
		want   int
	}{
		{"最初の枠だけ", 1},
		{"貪欲に代替枠を選ぶ", 2},
		{"全枠＋重複排除（現行）", 2},
	} {
		var policy Policy
		for _, p := range Policies {
			if p.Name == tt.policy {
				policy = p
			}
		}
		reserved, skip := policy.Plan(in)
		if got := Evaluate(in, Execute(in, reserved, skip)).Collected; got != tt.want {
			t.Fatalf("%s collected %d, want %d", tt.policy, got, tt.want)
		}
	}
}

// TestExactIsAnUpperBoundOnThePlannedSchedule は、計画の番組表どおりに放送され見えない
// 利用者もいない問題で、1 意思 1 枠の全探索が、1 意思 1 枠を選ぶ方針より少なく集めない
// ことを見る。mirakc の割り当ては単調でない（録画を足すと別の録画が空く枠に移る）ので、
// 複数の枠を予約する方針はこの上界に入らない。
func TestExactIsAnUpperBoundOnThePlannedSchedule(t *testing.T) {
	sc := Scenario{Intents: 6, Rebroadcast: 0.6, PrimeShare: 0.9, BSShare: 0.4, Days: 1}
	for seed := range uint64(60) {
		in := Generate(sc, TunerSets[0].Tuners, rand.New(rand.NewPCG(seed, 1)))
		best, ok := Exact(in, 1_000_000)
		if !ok {
			t.Fatalf("seed %d: too many combinations", seed)
		}
		exact := Evaluate(in, Execute(in, best, nil)).Collected
		for _, p := range Policies {
			if p.Name != "最初の枠だけ" && p.Name != "貪欲に代替枠を選ぶ" {
				continue
			}
			reserved, skip := p.Plan(in)
			if got := Evaluate(in, Execute(in, reserved, skip)).Collected; got > exact {
				t.Fatalf("seed %d: %s collected %d > exact %d", seed, p.Name, got, exact)
			}
		}
	}
}

// TestEvaluateCountsFalseSubstitution は、同じ意思と見なした再放送が実は別の回のとき、
// それを録っても求めた回は集まらず、誤代替に数えることを見る。
func TestEvaluateCountsFalseSubstitution(t *testing.T) {
	in := Instance{
		Tuners:  []Tuner{tunerGR},
		Intents: []Intent{{Priority: 1, Fixed: -1}},
		Planned: []Slot{
			{Intent: 0, Episode: 0, ChannelType: "GR", Channel: "16", Start: 0, End: 60},
			{Intent: 0, Episode: 1, ChannelType: "GR", Channel: "16", Start: 120, End: 180},
		},
	}
	in.Actual = in.Planned
	got := Evaluate(in, Execute(in, []int{1}, nil))
	if got.Collected != 0 || got.FalseSubstit != 1 || got.Wanted != 1 {
		t.Fatalf("outcome = %+v, want 0 collected and 1 false substitution", got)
	}
}

// TestGreedyKeepsJudgingAfterAnIntentThatCannotComplete は、どの枠でも完了しない意思の
// 後でも、貪欲が後の意思の判定を続けることを見る。完了しない枠を判定に数えると、後の意思は
// 全部最初の枠に落ち、空いている再放送を選ばない。
func TestGreedyKeepsJudgingAfterAnIntentThatCannotComplete(t *testing.T) {
	in := Instance{
		Tuners:  []Tuner{tunerGR},
		Intents: []Intent{{Priority: 3, Fixed: -1}, {Priority: 3, Fixed: -1}, {Priority: 1, Fixed: -1}},
		Planned: []Slot{
			{Intent: 0, Episode: 0, ChannelType: "GR", Channel: "16", Start: 0, End: 60},
			{Intent: 1, Episode: 1, ChannelType: "GR", Channel: "21", Start: 0, End: 60},
			{Intent: 2, Episode: 2, ChannelType: "GR", Channel: "22", Start: 0, End: 60},
			{Intent: 2, Episode: 2, ChannelType: "GR", Channel: "22", Start: 120, End: 180},
		},
	}
	in.Actual = in.Planned
	if got := Evaluate(in, Execute(in, greedy(in), nil)).Collected; got != 2 {
		t.Fatalf("collected %d with reserved %v, want 2 (the rebroadcast of intent 2)", got, greedy(in))
	}
}

// TestExecuteIsNotMonotone は、録画を 1 本足すと別の録画が完了するようになる例を固定する。
// 足した録画が同じチャンネルに相乗りして優先度を上げ、別の録画からの奪取を防ぐ。
func TestExecuteIsNotMonotone(t *testing.T) {
	in := single(
		Slot{ChannelType: "GR", Channel: "16", Start: 0, End: 60},
		Slot{ChannelType: "GR", Channel: "21", Start: 30, End: 60},
		Slot{ChannelType: "GR", Channel: "16", Start: 20, End: 60},
	)
	in.Tuners = []Tuner{tunerGR}
	in.Intents[1].Priority = 2
	in.Intents[2].Priority = 3
	if got := completeSlots(Execute(in, []int{0, 1}, nil)); got[0] {
		t.Fatalf("complete = %v without the third recording, want the first preempted", got)
	}
	if got := completeSlots(Execute(in, []int{0, 1, 2}, nil)); !got[0] {
		t.Fatalf("complete = %v with the third recording, want the first complete", got)
	}
}

// TestPreemptionPrefersTheTunerWithFewerUsers は、奪える 2 本の最高優先度が同じとき、
// mirakc と同じく利用者の少ない方を奪うことを見る。
func TestPreemptionPrefersTheTunerWithFewerUsers(t *testing.T) {
	in := single(
		Slot{ChannelType: "GR", Channel: "16", Start: 0, End: 60},
		Slot{ChannelType: "GR", Channel: "16", Start: 0, End: 60},
		Slot{ChannelType: "GR", Channel: "21", Start: 0, End: 60},
		Slot{ChannelType: "GR", Channel: "22", Start: 30, End: 60},
	)
	in.Tuners = []Tuner{tunerGR, {Name: "C", Types: []string{"GR"}}}
	in.Intents[3].Priority = 2
	got := completeSlots(Execute(in, indices(4), nil))
	if !got[0] || !got[1] || got[2] || !got[3] {
		t.Fatalf("complete = %v, want the single-user tuner preempted", got)
	}
}
