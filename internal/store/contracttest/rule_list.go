package contracttest

import (
	"context"
	"fmt"
	"os"
	"reflect"
	"slices"
	"testing"
	"time"

	"github.com/fetburner/rokuban/internal/store"
)

func ruleListInput(name string, priority int32) store.RuleInput {
	in := ruleInput(name, priority, name+"-first")
	in.TextMatches = append(in.TextMatches, store.RuleTextMatch{Target: "description", Mode: "keyword", Value: name + "-second", Negate: true})
	in.Services = []store.RuleService{{NetworkID: 2, ServiceID: 5}, {NetworkID: 1, ServiceID: 6}}
	in.ChannelTypes = []string{"GR", "BS"}
	in.Genres = []int16{4, 1}
	in.Times = []store.RuleTimeWindow{{Weekdays: 2, StartSec: 7200, EndSec: 9000}, {Weekdays: 4, StartSec: 1800, EndSec: 3600}}
	in.Sites = []string{"rev-b", "rev-a"}
	return in
}

func runRuleListGrouping(t *testing.T, newFixture NewRulesFixture) {
	f := newFixture(t)
	ctx := t.Context()
	var expected []store.Rule
	for _, in := range []store.RuleInput{
		ruleListInput("low", 1),
		ruleListInput("first", 3),
		{Name: "empty", Priority: new(int32(3))},
		// 最後に作ったルールが優先度によって先頭にくる。子の順と親の順を独立に確かめる。
		ruleListInput("high", 5),
	} {
		r, err := f.Store.Create(ctx, in)
		if err != nil {
			t.Fatalf("creating rule %q: %v", in.Name, err)
		}
		expected = append(expected, r)
	}
	expected = []store.Rule{expected[3], expected[1], expected[2], expected[0]}
	got, err := f.Store.List(ctx)
	if err != nil || len(got) != len(expected) {
		t.Fatalf("List = %d rules, %v; want %d rules", len(got), err, len(expected))
	}
	for i, want := range expected {
		if !reflect.DeepEqual(got[i], want) {
			t.Errorf("List row %d = %+v; want %+v", i, got[i], want)
		}
	}
	// 行に複数の子があるため、sequence 順とキーによるソートを取り違えると落ちる。
	if got[0].TextMatches[0].Value != "high-first" ||
		got[0].Services[0].NetworkID != 1 ||
		!slices.Equal(got[0].ChannelTypes, []string{"BS", "GR"}) ||
		!slices.Equal(got[0].Genres, []int16{1, 4}) ||
		got[0].Times[0].StartSec != 7200 ||
		!slices.Equal(got[0].Sites, []string{"rev-a", "rev-b"}) {
		t.Errorf("rank-1 rule child order = %+v", got[0])
	}
}

func runRuleListCount(t *testing.T, newFixture NewRulesFixture) {
	f := newFixture(t)
	ctx := t.Context()
	big := os.Getenv("ROKUBAN_BENCH_RULE_LIST") == "1"
	sizes := []int{0, 1, 10}
	if big {
		sizes = append(sizes, 100, 500)
	}
	reader, count := f.ObserveRuleReads(t, nil)
	seeded := 0
	for _, n := range sizes {
		for seeded < n {
			in := ruleListInput(fmt.Sprintf("rule-%d", seeded), int32(seeded%7))
			if _, err := f.Store.Create(ctx, in); err != nil {
				t.Fatalf("seeding rule %d: %v", seeded, err)
			}
			seeded++
		}
		before := count()
		got, err := reader.List(ctx)
		selects := count() - before
		if err != nil || len(got) != n || (n == 0 && got == nil) {
			t.Fatalf("List %d rules = %d, %v (nil slice %t)", n, len(got), err, got == nil)
		}
		want := int64(7)
		if n == 0 {
			want = 1
		}
		if selects != want {
			t.Errorf("List %d rules: executed %d SELECTs, want %d", n, selects, want)
		}
		if big {
			// 計測中は観測プールを使わず、SELECT の計数とドライバラップの費用を含めない。
			bench := testing.Benchmark(func(b *testing.B) {
				b.ReportAllocs()
				for b.Loop() {
					result, err := f.Store.List(ctx)
					if err != nil || len(result) != n {
						b.Fatalf("List %d rules = %d, %v", n, len(result), err)
					}
				}
			})
			t.Logf("rule list n=%d selects=%d ns/op=%d B/op=%d allocs/op=%d", n, selects,
				bench.NsPerOp(), bench.AllocedBytesPerOp(), bench.AllocsPerOp())
		}
	}
}

func runRuleReadSnapshot(t *testing.T, newFixture NewRulesFixture, list bool) {
	f := newFixture(t)
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	old := ruleListInput("before", 1)
	before, err := f.Store.Create(ctx, old)
	if err != nil {
		t.Fatal(err)
	}
	next := ruleListInput("after", 2)
	next.Services = []store.RuleService{{NetworkID: 3, ServiceID: 7}}
	next.ChannelTypes = []string{"CS"}
	next.Genres = []int16{6}
	next.Times = []store.RuleTimeWindow{{Weekdays: 1, StartSec: 0, EndSec: 3600}}
	next.Sites = []string{"rev-c"}
	var updated store.Rule
	var updateErr error
	reader, _ := f.ObserveRuleReads(t, func() {
		updated, updateErr = f.Store.Update(ctx, before.ID, next)
	})
	var got store.Rule
	if list {
		rows, err := reader.List(ctx)
		if err != nil || len(rows) != 1 {
			t.Fatalf("List snapshot = %d rules, %v; want one rule", len(rows), err)
		}
		got = rows[0]
	} else {
		got, err = reader.Get(ctx, before.ID)
		if err != nil {
			t.Fatalf("Get snapshot: %v", err)
		}
	}
	if updateErr != nil || updated.ID != before.ID {
		t.Fatalf("competing update did not commit: rule %+v, error %v", updated, updateErr)
	}
	if !reflect.DeepEqual(got, before) {
		t.Errorf("read after a competing commit = %+v; want one old snapshot %+v", got, before)
	}
	current, err := f.Store.Get(ctx, before.ID)
	if err != nil || !reflect.DeepEqual(current, updated) {
		t.Errorf("fresh read = %+v, %v; want committed %+v", current, err, updated)
	}
}
