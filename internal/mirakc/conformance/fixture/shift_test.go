//go:build conformance

package fixture

import (
	"bytes"
	"testing"
	"time"
)

// TestSectionVersionsAdvanceOnlyOnChange は、中身が変わったときだけ version_number が進み、
// 書き換えた後も CRC32 が合うことを見る。版が進まないと受信側は更新を捨てる。
func TestSectionVersionsAdvanceOnlyOnChange(t *testing.T) {
	v := newSectionVersions()
	a := buildEIT(0x4E, 101, 1, 1, 0, 1, 1, 0x4E, []eitEvent{{EventID: 1, Start: time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC), Duration: time.Minute}})
	b := buildEIT(0x4E, 101, 1, 1, 0, 1, 1, 0x4E, []eitEvent{{EventID: 2, Start: time.Date(2026, 1, 1, 0, 1, 0, 0, time.UTC), Duration: time.Minute}})
	other := buildEIT(0x4E, 101, 1, 1, 1, 1, 1, 0x4E, []eitEvent{{EventID: 3, Start: time.Date(2026, 1, 1, 0, 2, 0, 0, time.UTC), Duration: time.Minute}})
	version := func(section []byte) byte { return section[5] >> 1 & 0x1F }
	steps := []struct {
		section []byte
		want    byte
	}{
		{a, 0}, {a, 0}, {b, 1}, {b, 1}, {other, 0}, {a, 2},
	}
	for i, step := range steps {
		got := v.apply(step.section)
		if version(got) != step.want {
			t.Fatalf("step %d: version = %d, want %d", i, version(got), step.want)
		}
		if got[5]&0xC1 != 0xC1 {
			t.Fatalf("step %d: reserved bits or current_next_indicator lost: %#x", i, got[5])
		}
		if crc := crc32MPEG(got); crc != 0 {
			t.Fatalf("step %d: CRC32 over the section with its CRC = %#x, want 0", i, crc)
		}
	}
}

// TestReadMarkersCountsHeadTailAndGaps は、内容の印の往復と、途中の欠けの数え方を見る。
func TestReadMarkersCountsHeadTailAndGaps(t *testing.T) {
	var ts bytes.Buffer
	var cc uint8
	write := func(tag byte, from, to time.Duration) {
		for rel := from; rel < to; rel += markerInterval {
			ts.Write(markerPacket(pidVideo, tag, rel, &cc))
			ts.Write(pcrPacket(pidVideo, 0))
		}
	}
	write(MarkerPreceding, -2*time.Second, 0)
	write(MarkerTarget, 0, 3*time.Second)
	write(MarkerTarget, 4*time.Second, 5*time.Second)
	write(MarkerFollowing, 5*time.Second, 6*time.Second)
	ts.Write([]byte{0x47, 0x00}) // 途中で切れたパケットは無視する

	spans, err := ReadMarkers(&ts)
	if err != nil {
		t.Fatal(err)
	}
	target := spans[MarkerTarget]
	if target == nil || target.First != 0 || target.Last != 5*time.Second-markerInterval {
		t.Fatalf("target span = %+v, want 0s to 4.98s", target)
	}
	if target.Gaps != time.Second {
		t.Fatalf("target gaps = %s, want 1s", target.Gaps)
	}
	if target.Count != 200 {
		t.Fatalf("target count = %d, want 200", target.Count)
	}
	if p := spans[MarkerPreceding]; p == nil || p.Count != 100 || p.First != -2*time.Second {
		t.Fatalf("preceding span = %+v, want 100 markers from -2s", p)
	}
}

// TestShiftEvents は、ケースの EIT が内容の区間とずれて告げることを、代表の時刻で見る。
func TestShiftEvents(t *testing.T) {
	s := time.Date(2026, 1, 2, 3, 5, 0, 0, time.UTC) // 120 秒周期の先頭 + 60 秒
	cfg := NewConfig()
	at := func(rel time.Duration) time.Time { return s.Add(rel) }
	tests := []struct {
		name          string
		rel           time.Duration
		wantPresent   uint16
		wantFollowing uint16
		wantDuration  time.Duration
		wantTag       byte
	}{
		{"shift-late-8s", -15 * time.Second, PrecedingEventID, EventID, ShiftScheduledDuration, MarkerPreceding},
		{"shift-late-8s", 5 * time.Second, PrecedingEventID, EventID, ShiftScheduledDuration, MarkerPreceding},
		{"shift-late-8s", 9 * time.Second, EventID, FollowingEventID, 15 * time.Second, MarkerTarget},
		{"shift-late-8s-pf-lag-3s", 9 * time.Second, PrecedingEventID, EventID, ShiftScheduledDuration, MarkerTarget},
		{"shift-late-20s-not-in-pf", -15 * time.Second, PrecedingEventID, OtherEventID, ShiftScheduledDuration, MarkerPreceding},
		{"shift-end-extended-10s", 10 * time.Second, EventID, FollowingEventID, UndefinedDuration, MarkerTarget},
		{"shift-end-extended-10s-defined-5s-before-end", 21 * time.Second, EventID, FollowingEventID, 25 * time.Second, MarkerTarget},
		{"shift-end-extended-10s", 26 * time.Second, FollowingEventID, FollowingEventID + 10, time.Hour, MarkerFollowing},
	}
	for _, tt := range tests {
		c, ok := shiftCaseByName(tt.name)
		if !ok {
			t.Fatalf("unknown case %q", tt.name)
		}
		present, following := shiftEvents(cfg, c, at(tt.rel))
		if present.EventID != tt.wantPresent || following.EventID != tt.wantFollowing {
			t.Fatalf("%s at %s: present=%d following=%d, want %d %d", tt.name, tt.rel, present.EventID, following.EventID, tt.wantPresent, tt.wantFollowing)
		}
		duration := present.Duration
		if present.EventID != EventID {
			duration = following.Duration
		}
		if duration != tt.wantDuration {
			t.Fatalf("%s at %s: duration=%s, want %s", tt.name, tt.rel, duration, tt.wantDuration)
		}
		if got := shiftMarkerTag(c, tt.rel); got != tt.wantTag {
			t.Fatalf("%s at %s: marker=%c, want %c", tt.name, tt.rel, got, tt.wantTag)
		}
	}

	moved, _ := shiftCaseByName("shift-late-20s-schedule-updated")
	if got := shiftScheduleEvents(cfg, moved, at(-41*time.Second))[0].Start; !got.Equal(s) {
		t.Fatalf("schedule before the update starts at %s, want %s", got, s)
	}
	if got := shiftScheduleEvents(cfg, moved, at(-40*time.Second))[0].Start; !got.Equal(s.Add(20 * time.Second)) {
		t.Fatalf("schedule after the update starts at %s, want %s", got, s.Add(20*time.Second))
	}
}

func TestIdentityCaseEvents(t *testing.T) {
	s := time.Date(2026, 1, 2, 3, 5, 0, 0, time.UTC) // 120 秒周期の先頭 + 60 秒
	cfg := NewConfig()
	at := func(rel time.Duration) time.Time { return s.Add(rel) }
	byName := func(name string) ShiftCase {
		c, ok := shiftCaseByName(name)
		if !ok {
			t.Fatalf("unknown case %q", name)
		}
		return c
	}

	replaced := byName("identity-event-id-replaced")
	if got := shiftScheduleEvents(cfg, replaced, at(-time.Millisecond))[0].EventID; got != EventID {
		t.Fatalf("schedule before the start has event_id %d, want %d", got, EventID)
	}
	if got := shiftScheduleEvents(cfg, replaced, at(0))[0].EventID; got != ReplacementEventID {
		t.Fatalf("schedule at the start has event_id %d, want %d", got, ReplacementEventID)
	}
	if present, _ := shiftEvents(cfg, replaced, at(5*time.Second)); present.EventID != ReplacementEventID {
		t.Fatalf("present while the target is on air has event_id %d, want %d", present.EventID, ReplacementEventID)
	}
	if got := shiftMarkerTag(replaced, 5*time.Second); got != MarkerTarget {
		t.Fatalf("marker while the event_id is replaced = %c, want %c", got, MarkerTarget)
	}

	renamed := byName("identity-renamed")
	for _, tt := range []struct {
		rel  time.Duration
		want string
	}{
		{renamed.RenameAt - time.Millisecond, cfg.EventName},
		{renamed.RenameAt, renamed.Rename},
	} {
		if got := shiftScheduleEvents(cfg, renamed, at(tt.rel))[0].Name; got != tt.want {
			t.Fatalf("schedule name at %s = %q, want %q", tt.rel, got, tt.want)
		}
		if present, following := shiftEvents(cfg, renamed, at(tt.rel)); following.EventID == EventID && following.Name != tt.want {
			t.Fatalf("following name at %s = %q, want %q (present %d)", tt.rel, following.Name, tt.want, present.EventID)
		}
	}

	if got := shiftMarkerTag(byName("identity-substituted-same-name"), 5*time.Second); got != MarkerOther {
		t.Fatalf("marker of a substituted program = %c, want %c", got, MarkerOther)
	}
}

func TestShiftCaseNamesAreUnique(t *testing.T) {
	seen := map[string]bool{}
	for _, cases := range [][]ShiftCase{ShiftCases, IdentityCases} {
		for _, c := range cases {
			if seen[c.Name] {
				t.Fatalf("case name %q is used twice", c.Name)
			}
			seen[c.Name] = true
		}
	}
}

// TestCycleOriginPlacesFirstScheduledStart は、周期の起点を渡したケースの最初の予定の開始が、
// 最初の mirakc を起こしてから ScheduledAt 後に来て、その後は周期ごとに来ることを確かめる。
func TestCycleOriginPlacesFirstScheduledStart(t *testing.T) {
	firstStart := time.Date(2026, 12, 22, 23, 11, 7, 0, time.UTC)
	origin, ok := CycleOriginFor("restart", firstStart)
	if !ok {
		t.Fatal("CycleOriginFor(restart) ok = false, want the restart case to move its origin")
	}
	c, _ := shiftCaseByName("restart")
	c.origin = origin
	want := firstStart.Add(c.scheduledAt())
	for _, tt := range []struct {
		name string
		now  time.Time
		want time.Time
	}{
		{"at the first start", firstStart, want},
		{"just before the first scheduled start", want.Add(-time.Second), want},
		{"after the first scheduled start", want.Add(time.Minute), want},
		{"in the next cycle", origin.Add(c.cycle()), want.Add(c.cycle())},
		{"before the origin", origin.Add(-time.Second), want.Add(-c.cycle())},
	} {
		if got := c.scheduledStart(tt.now); !got.Equal(tt.want) {
			t.Errorf("%s: scheduledStart(%s) = %s, want %s", tt.name, tt.now, got, tt.want)
		}
	}
	if _, ok := CycleOriginFor("identity-same", firstStart); ok {
		t.Error("CycleOriginFor(identity-same) ok = true, want cases without CycleFromFirstStart to stay on the wall clock")
	}
	c.origin = time.Time{}
	if got, want := c.scheduledStart(firstStart), firstStart.Truncate(c.cycle()).Add(c.scheduledAt()); !got.Equal(want) {
		t.Errorf("without an origin: scheduledStart = %s, want the wall-clock cycle %s", got, want)
	}
}
