package main

import "testing"

func oneBS(outages ...Outage) MultiSite {
	tuners := []Tuner{tunerGR, tunerAll}
	return MultiSite{
		Sites:   []string{"site-a", "site-b"},
		Tuners:  map[string][]Tuner{"site-a": tuners, "site-b": tuners},
		Intents: []Intent{{Priority: 1, Fixed: -1}},
		Slots:   []SiteSlot{{Slot: Slot{Intent: 0, Episode: 0, ChannelType: "BS", Channel: "101", Start: 60, End: 90}}},
		Outages: outages,
	}
}

func sitePolicy(t *testing.T, name string) SitePolicy {
	t.Helper()
	for _, p := range SitePolicies {
		if p.Name == name {
			return p
		}
	}
	t.Fatalf("no policy %q", name)
	return SitePolicy{}
}

// TestSitePoliciesUnderOutages は、片方のサイトの障害と全サイトの障害で、どの方針が
// 全サイトで受けられる放送を集めるかを見る。開始の後に移しても冒頭が欠けるので、
// 移せるのは開始の failoverLead 分前までに始まった障害だけである。
func TestSitePoliciesUnderOutages(t *testing.T) {
	tests := []struct {
		name    string
		outages []Outage
		want    map[string]int
	}{
		{"障害なし", nil, map[string]int{
			"全サイト（現行の N 予約）": 2, "利用者が指定した 1 サイト": 1, "1 サイト＋開始前の障害で移す": 1,
		}},
		{"指定サイトが開始の 30 分前から止まる", []Outage{{Site: "site-a", Start: 30, End: 120}}, map[string]int{
			"全サイト（現行の N 予約）": 1, "利用者が指定した 1 サイト": 0, "1 サイト＋開始前の障害で移す": 1,
		}},
		{"指定サイトが開始の 2 分前に止まる", []Outage{{Site: "site-a", Start: 58, End: 120}}, map[string]int{
			"全サイト（現行の N 予約）": 1, "利用者が指定した 1 サイト": 0, "1 サイト＋開始前の障害で移す": 0,
		}},
		{"全サイトが止まる", []Outage{{Start: 30, End: 120}}, map[string]int{
			"全サイト（現行の N 予約）": 0, "利用者が指定した 1 サイト": 0, "1 サイト＋開始前の障害で移す": 0,
		}},
	}
	for _, tt := range tests {
		for name, copies := range tt.want {
			got := RunSites(oneBS(tt.outages...), sitePolicy(t, name))
			if got.Copies != copies {
				t.Fatalf("%s / %s: copies = %d, want %d (%+v)", tt.name, name, got.Copies, copies, got)
			}
			if wantCollected := min(copies, 1); got.SharedCollected != wantCollected {
				t.Fatalf("%s / %s: collected = %d, want %d", tt.name, name, got.SharedCollected, wantCollected)
			}
		}
	}
}

// TestSitePoliciesShareTunerContention は、全サイトで受けられる放送を両サイトで録ると、
// 片方のサイトの地上波とチューナーを取り合うことを見る（兼用 1 本のサイト）。
func TestSitePoliciesShareTunerContention(t *testing.T) {
	m := MultiSite{
		Sites:   []string{"site-a", "site-b"},
		Tuners:  map[string][]Tuner{"site-a": {tunerAll}, "site-b": {tunerAll}},
		Intents: []Intent{{Priority: 1, Fixed: -1}, {Priority: 1, Fixed: -1}},
		Slots: []SiteSlot{
			{Slot: Slot{Intent: 0, Episode: 0, ChannelType: "BS", Channel: "101", Start: 0, End: 60}},
			{Slot: Slot{Intent: 1, Episode: 1, ChannelType: "GR", Channel: "27", Start: 30, End: 90}, Site: "site-b"},
		},
	}
	all := RunSites(m, sitePolicy(t, "全サイト（現行の N 予約）"))
	single := RunSites(m, sitePolicy(t, "利用者が指定した 1 サイト"))
	if all.Collected != 1 || all.NoTuner != 1 {
		t.Fatalf("all sites = %+v, want the GR lost to the BS copy on site-b", all)
	}
	if single.Collected != 2 {
		t.Fatalf("single site = %+v, want both", single)
	}
}
