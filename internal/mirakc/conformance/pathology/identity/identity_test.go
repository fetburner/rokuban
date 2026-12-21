//go:build conformance

package identity

import (
	"fmt"
	"strings"
	"sync"
	"testing"

	"github.com/fetburner/rokuban/internal/mirakc/conformance/fixture"
	"github.com/fetburner/rokuban/internal/mirakc/conformance/pathology"
)

// wantIdentity は pin（mirakc 4.0.0-dev.0 相当）で観測した結果である。どのケースも
// finished で終わり event_id も予約と同じなので、録画の状態と event_id だけでは差し替えを
// 見分けられない。番組名が変わるのは、録画を始める前に EIT の名前が変わったときだけである。
//
// 番組名が変わるのは、チューナーを開く前（予定の 30 秒前）に EIT の名前が変わったときで、
// チューナーを開いた後（予定の 10 秒前）の改名は record に現れない。
//
// 放送中の event_id の振り直しは試行ごとに結果が変わった（17 回中、need-rescheduling で
// 何も残らない回が 13、finished で全部録れる回が 4）。版を進めた別の測定では録画中のまま
// 終わらない回もあった。このテストが見るのは同一性なので、3 つとも受け入れて結果をログに残す。
var wantIdentity = map[string]struct {
	content     byte
	nameChanged bool
	mayFail     bool
}{
	"identity-same":                         {fixture.MarkerTarget, false, false},
	"identity-renamed":                      {fixture.MarkerTarget, true, false},
	"identity-renamed-after-tuner-open":     {fixture.MarkerTarget, false, false},
	"identity-substituted-renamed":          {fixture.MarkerOther, true, false},
	"identity-substituted-same-name":        {fixture.MarkerOther, false, false},
	"identity-substituted-renamed-at-start": {fixture.MarkerOther, false, false},
	"identity-event-id-replaced":            {fixture.MarkerTarget, false, true},
}

func checkIdentity(t *testing.T, name string, r pathology.ContentResult) {
	t.Helper()
	want, ok := wantIdentity[name]
	if !ok {
		t.Fatalf("case %s has no expected outcome", name)
	}
	if want.mayFail && r.Status == "failed" && r.Failed == "(need-rescheduling)" && r.Target == nil && r.Other == nil {
		t.Logf("%s: failed(need-rescheduling) without content", name)
		return
	}
	if want.mayFail && r.Status == "recording" {
		t.Logf("%s: still recording after the deadline", name)
		return
	}
	if r.Status != "finished" || r.RecordedEventID != fixture.EventID {
		t.Fatalf("status=%s%s event_id=%d, want finished with the reserved event_id", r.Status, r.Failed, r.RecordedEventID)
	}
	got, other := r.Target, r.Other
	if want.content == fixture.MarkerOther {
		got, other = r.Other, r.Target
	}
	if got == nil || got.Count < 600 || other != nil {
		t.Fatalf("content %c recorded %s, the other %s, want only %c for at least 12s", want.content, seconds(got), seconds(other), want.content)
	}
	if changed := r.RecordedName != r.ScheduledName; changed != want.nameChanged {
		t.Fatalf("name changed=%v (%q -> %q), want %v", changed, r.ScheduledName, r.RecordedName, want.nameChanged)
	}
}

// TestContentIdentity は、予約した番組と録った内容が同じかを、内容の印（真値）と、
// 製品が持てる情報（予約時と録画後の番組名・event_id、録画の状態）の比較で測る。
func TestContentIdentity(t *testing.T) {
	var mu sync.Mutex
	results := map[string]pathology.ContentResult{}
	t.Run("cases", func(t *testing.T) {
		for _, c := range fixture.IdentityCases {
			t.Run(c.Name, func(t *testing.T) {
				t.Parallel()
				r := pathology.RunContentCase(t, c)
				mu.Lock()
				results[c.Name] = r
				mu.Unlock()
				checkIdentity(t, c.Name, r)
			})
		}
	})
	var b strings.Builder
	b.WriteString("| ケース | 状態 | 予約時の名前 | 録画後の名前 | 録画後の event_id | 予約対象の内容 | 別の内容 | 真値 | 状態だけ | 名前の一致 | 名前と event_id |\n")
	for _, c := range fixture.IdentityCases {
		r, ok := results[c.Name]
		if !ok {
			continue
		}
		fmt.Fprintf(&b, "| %s | %s%s | %q | %q | %d | %s | %s | %s | %s | %s | %s |\n",
			c.Name, r.Status, r.Failed, r.ScheduledName, r.RecordedName, r.RecordedEventID,
			seconds(r.Target), seconds(r.Other), truth(r), judgeStatus(r), judgeName(r), judgeNameAndEventID(r))
	}
	t.Logf("content identity\n%s", b.String())
}

func seconds(s *fixture.MarkerSpan) string {
	if s == nil {
		return "0s"
	}
	return fmt.Sprintf("%.1fs", float64(s.Count)*0.02)
}

func truth(r pathology.ContentResult) string {
	switch {
	case r.Other != nil && r.Target == nil:
		return "別の番組"
	case r.Target != nil && r.Other == nil:
		return "予約した番組"
	case r.Target == nil:
		return "録れていない"
	default:
		return "混在"
	}
}

func judgeStatus(r pathology.ContentResult) string {
	if r.Status == "finished" {
		return "一致"
	}
	return "判定不能"
}

func judgeName(r pathology.ContentResult) string {
	if r.Status != "finished" {
		return "判定不能"
	}
	if r.RecordedName == r.ScheduledName {
		return "一致"
	}
	return "不一致"
}

// judgeNameAndEventID は、番組名に加えて event_id も比べた場合の判定である。checkIdentity は
// event_id が予約と違う録画を先に失敗にするので、テストが通ればこの列は名前の一致の列と
// 同じになる。event_id を足しても判定が変わらないことを示すための列である。
func judgeNameAndEventID(r pathology.ContentResult) string {
	if r.Status != "finished" {
		return "判定不能"
	}
	if r.RecordedName == r.ScheduledName && r.RecordedEventID == fixture.EventID {
		return "一致"
	}
	return "不一致"
}
