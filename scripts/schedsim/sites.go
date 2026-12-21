package main

import (
	"fmt"
	"math/rand/v2"
	"strings"
	"time"
)

// Outage はサイト（または全サイト）が録れない時間帯。Site が空なら全サイトに効く
// （共通の保存先や中央との回線など、サイトをまたぐ共通要因）。
type Outage struct {
	Site       string
	Start, End int
}

func (o Outage) covers(site string, start, end int) bool {
	return (o.Site == "" || o.Site == site) && start < o.End && end > o.Start
}

// MultiSite は複数サイトの問題。各サイトはチューナーを持つ。Slots の Site が空なら
// 全サイトで受けられる放送（BS/CS）、値があればそのサイトだけの放送（地上波）。
type MultiSite struct {
	Sites   []string
	Tuners  map[string][]Tuner
	Intents []Intent
	Slots   []SiteSlot
	Outages []Outage
	// IndependentFail は、完了した録画が独立の要因で失われる枠（決め打ちの乱数）。
	IndependentFail map[[2]int]bool
}

// SiteSlot はサイトを持つ放送枠。
type SiteSlot struct {
	Slot
	Site string
}

// SitePolicy は、放送枠ごとに予約するサイトを決める。
type SitePolicy struct {
	Name  string
	Sites func(m MultiSite, slot int) []string
}

// failoverLead は、障害を検知して別のサイトに予約を移せるまでに要る時間（分）。
// 番組の開始後に移しても冒頭が欠けるので、開始のこれだけ前に始まった障害だけを避けられる。
const failoverLead = 5

func (m MultiSite) receivable(slot int) []string {
	if s := m.Slots[slot].Site; s != "" {
		return []string{s}
	}
	return m.Sites
}

// designated は、利用者が意思ごとに 1 サイトを選ぶときのサイトを返す。
// 受けられるサイトのうち、意思の番号で順に割り振る。全ルールを同じサイトに寄せると、
// 他のサイトのチューナーが空いたままになり、比べる相手を不当に弱くする。
func (m MultiSite) designated(slot int) []string {
	sites := m.receivable(slot)
	first := m.Slots[slot].Intent % len(sites)
	return append(append([]string(nil), sites[first:]...), sites[:first]...)
}

// SitePolicies は比べる方針。
var SitePolicies = []SitePolicy{
	{Name: "全サイト（現行の N 予約）", Sites: func(m MultiSite, slot int) []string { return m.receivable(slot) }},
	{Name: "利用者が指定した 1 サイト", Sites: func(m MultiSite, slot int) []string { return m.designated(slot)[:1] }},
	{Name: "重要な番組だけ全サイト", Sites: func(m MultiSite, slot int) []string {
		if m.Intents[m.Slots[slot].Intent].Priority >= importantPriority {
			return m.receivable(slot)
		}
		return m.designated(slot)[:1]
	}},
	{Name: "1 サイト＋開始前の障害で移す", Sites: func(m MultiSite, slot int) []string {
		sites := m.designated(slot)
		s := m.Slots[slot]
		for _, site := range sites {
			down := false
			for _, o := range m.Outages {
				if (o.Site == "" || o.Site == site) && o.Start <= s.Start-failoverLead && o.End > s.Start {
					down = true
				}
			}
			if !down {
				return []string{site}
			}
		}
		return sites[:1]
	}},
}

// importantPriority 以上の優先度の意思を「重要な番組」とする。
const importantPriority = 3

// SiteOutcome は 1 つの方針の集計。
type SiteOutcome struct {
	Collected          int // 完全な録画が 1 本以上ある意思
	Wanted             int
	SharedCollected    int // 全サイトで受けられる放送のうち集めた意思
	SharedWanted       int
	ImportantCollected int // 重要な番組のうち集めた意思
	ImportantWanted    int
	Copies             int // 完全な録画の本数（保存する本数）
	Reservations       int
	LostToOutage       int // 録れたが障害で失った録画
	NoTuner            int
}

// RunSites は方針でサイトを選び、サイトごとに mirakc の割り当てを模擬し、障害を当てる。
func RunSites(m MultiSite, p SitePolicy) SiteOutcome {
	var o SiteOutcome
	perSite := map[string][]int{} // サイト → 予約した枠の添字
	for i := range m.Slots {
		for _, site := range p.Sites(m, i) {
			perSite[site] = append(perSite[site], i)
		}
	}
	collected := map[int]bool{}
	for si, site := range m.Sites {
		slots := perSite[site]
		o.Reservations += len(slots)
		in := Instance{Tuners: m.Tuners[site], Intents: m.Intents}
		for _, s := range slots {
			in.Planned = append(in.Planned, m.Slots[s].Slot)
		}
		in.Actual = in.Planned
		for _, a := range Execute(in, indices(len(slots)), nil) {
			slot := slots[a.Slot]
			s := m.Slots[slot]
			if !a.Complete {
				if !a.Started {
					o.NoTuner++
				}
				continue
			}
			lost := m.IndependentFail[[2]int{si, slot}]
			for _, out := range m.Outages {
				if out.covers(site, s.Start, s.End) {
					lost = true
				}
			}
			if lost {
				o.LostToOutage++
				continue
			}
			o.Copies++
			collected[s.Intent] = true
		}
	}
	shared := map[int]bool{}
	for _, s := range m.Slots {
		if s.Site == "" {
			shared[s.Intent] = true
		}
	}
	o.Wanted = len(m.Intents)
	for i, in := range m.Intents {
		if in.Priority >= importantPriority {
			o.ImportantWanted++
			if collected[i] {
				o.ImportantCollected++
			}
		}
	}
	o.SharedWanted = len(shared)
	for intent := range collected {
		o.Collected++
		if shared[intent] {
			o.SharedCollected++
		}
	}
	return o
}

func indices(n int) []int {
	out := make([]int, n)
	for i := range out {
		out[i] = i
	}
	return out
}

// SiteScenario は複数サイトの問題の生成条件。
type SiteScenario struct {
	Name string
	// SameRegion なら地上波も両サイトで受けられる（同一地域の複数サイト）。
	SameRegion bool
	// SiteOutagePerDay は各サイトに 6 時間の障害が起きる 1 日あたりの確率、
	// SharedOutagePerDay は全サイトに 3 時間の障害が起きる確率、IndependentFail は録画ごとの失敗率。
	SiteOutagePerDay, SharedOutagePerDay, IndependentFail float64
	// GRPerSite・Shared は 1 サイトの地上波の意思と、全サイトで受けられる意思の数（3 日）。
	GRPerSite, Shared int
}

// SiteScenarios は比べる条件。
var SiteScenarios = []SiteScenario{
	{Name: "別地域 2 サイト・障害なし", GRPerSite: 30, Shared: 20},
	{Name: "別地域 2 サイト・独立の失敗 2%", GRPerSite: 30, Shared: 20, IndependentFail: 0.02},
	{Name: "別地域 2 サイト・サイトの障害（1 日 5%、6 時間）", GRPerSite: 30, Shared: 20, SiteOutagePerDay: 0.05},
	{Name: "別地域 2 サイト・共通要因の障害（1 日 3%、3 時間）", GRPerSite: 30, Shared: 20, SharedOutagePerDay: 0.03},
	{Name: "同一地域 2 サイト・サイトの障害（1 日 5%、6 時間）", GRPerSite: 30, Shared: 20, SiteOutagePerDay: 0.05, SameRegion: true},
}

// GenerateSites は 2 サイトの問題を作る。チューナーは各サイト専用 2 本・兼用 2 本（専用を先に書く）。
func GenerateSites(sc SiteScenario, r *rand.Rand) MultiSite {
	const days = 3
	sites := []string{"site-a", "site-b"}
	m := MultiSite{Sites: sites, Tuners: map[string][]Tuner{}, IndependentFail: map[[2]int]bool{}}
	for _, site := range sites {
		m.Tuners[site] = tunerSet("専用を先に書く")
	}
	base := Scenario{Intents: 1, PrimeShare: 0.6, Days: days}
	add := func(site string, bs bool) {
		gen := base
		if bs {
			gen.BSShare = 1
		}
		in := Generate(gen, nil, r)
		intent := len(m.Intents)
		m.Intents = append(m.Intents, in.Intents[0])
		for _, s := range in.Planned {
			s.Intent, s.Episode = intent, intent
			m.Slots = append(m.Slots, SiteSlot{Slot: s, Site: site})
		}
	}
	for _, site := range sites {
		for range sc.GRPerSite {
			if sc.SameRegion {
				add("", false)
			} else {
				add(site, false)
			}
		}
	}
	for range sc.Shared {
		add("", true)
	}
	for day := range days {
		for _, site := range sites {
			if r.Float64() < sc.SiteOutagePerDay {
				start := day*24*60 + r.IntN(24)*60
				m.Outages = append(m.Outages, Outage{Site: site, Start: start, End: start + 6*60})
			}
		}
		if r.Float64() < sc.SharedOutagePerDay {
			start := day*24*60 + r.IntN(24)*60
			m.Outages = append(m.Outages, Outage{Start: start, End: start + 3*60})
		}
	}
	for si := range sites {
		for slot := range m.Slots {
			if r.Float64() < sc.IndependentFail {
				m.IndependentFail[[2]int{si, slot}] = true
			}
		}
	}
	return m
}

// SitesReport は複数サイトの方針を比べた表を返す。
func SitesReport(n int, seed uint64) string {
	var b strings.Builder
	for _, sc := range SiteScenarios {
		fmt.Fprintf(&b, "\n### %s（%d 問）\n\n", sc.Name, n)
		b.WriteString("| 方針 | 集めた意思 / 求めた意思 | 全サイトで受けられる意思 | 重要な番組 | 完全な録画の本数 | 予約 | 障害で失った録画 | チューナー無し | 計算 p95 |\n|---|---|---|---|---|---|---|---|---|\n")
		totals := make([]SiteOutcome, len(SitePolicies))
		times := make([][]time.Duration, len(SitePolicies))
		for i := range n {
			m := GenerateSites(sc, rand.New(rand.NewPCG(seed, uint64(i))))
			for p, policy := range SitePolicies {
				t0 := time.Now()
				o := RunSites(m, policy)
				times[p] = append(times[p], time.Since(t0))
				t := &totals[p]
				t.Collected += o.Collected
				t.Wanted += o.Wanted
				t.SharedCollected += o.SharedCollected
				t.SharedWanted += o.SharedWanted
				t.ImportantCollected += o.ImportantCollected
				t.ImportantWanted += o.ImportantWanted
				t.Copies += o.Copies
				t.Reservations += o.Reservations
				t.LostToOutage += o.LostToOutage
				t.NoTuner += o.NoTuner
			}
		}
		for p, policy := range SitePolicies {
			t := totals[p]
			fmt.Fprintf(&b, "| %s | %d / %d | %d / %d | %d / %d | %d | %d | %d | %d | %s |\n",
				policy.Name, t.Collected, t.Wanted, t.SharedCollected, t.SharedWanted, t.ImportantCollected, t.ImportantWanted, t.Copies, t.Reservations, t.LostToOutage, t.NoTuner, round(percentile(times[p], 0.95)))
		}
	}
	return b.String()
}

// tunerSet は名前でチューナーの構成を引く。
func tunerSet(name string) []Tuner {
	for _, set := range TunerSets {
		if set.Name == name {
			return set.Tuners
		}
	}
	panic("no tuner set " + name)
}
