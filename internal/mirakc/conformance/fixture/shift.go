//go:build conformance

package fixture

import (
	"encoding/binary"
	"io"
	"time"
)

// shiftCycle は開始時刻のずれのケースの放送周期。予定の開始時刻は周期の先頭から
// shiftScheduledAt 後に置く。最も早い内容（予定の 25 秒前）から最も遅い内容（予定の
// 35 秒後）までと、予約を作る時間（周期の先頭から十数秒）が 1 周期に収まる長さにする。
const (
	shiftCycle       = 120 * time.Second
	shiftScheduledAt = 60 * time.Second
	// ShiftScheduledDuration は EIT schedule が予約対象に書く長さ。
	ShiftScheduledDuration = 15 * time.Second
)

// ShiftCase は、予約対象の内容が実際に流れる区間と、EIT がそれをどう告げるかを、
// 予定の開始時刻（EIT schedule が最初に告げる時刻）からの相対時間で表す。
// 真値は内容の区間で、EIT はそれを遅れて・欠けて告げうる。
type ShiftCase struct {
	Name string
	// TargetStart / TargetEnd は予約対象の内容が流れる区間。
	TargetStart, TargetEnd time.Duration
	// PresentFrom は EIT[p/f] の present が予約対象に変わる時刻。0 なら TargetStart。
	PresentFrom time.Duration
	// PresentUndefined は present の予約対象を未定尺（延長中）として告げる。
	PresentUndefined bool
	// PresentDefinedAt は、未定尺の present に、この時刻から確定した長さを告げる。0 なら
	// 終わるまで未定尺のまま次の番組へ切り替える。
	PresentDefinedAt time.Duration
	// FollowingIsOther は、予約対象が present になるまで following に別の番組を告げる
	// （予約対象が p/f のどちらにも現れない）。
	FollowingIsOther bool
	// ScheduleMovedAt / ScheduleMovedTo / ScheduleDurationTo は、EIT schedule が予約対象の
	// 開始時刻と長さを ScheduleMovedAt の時点で更新することを表す。ScheduleMovedAt が 0 なら
	// 更新しない。ScheduleDurationTo が 0 なら長さは変えない。
	ScheduleMovedAt, ScheduleMovedTo, ScheduleDurationTo time.Duration
	// Content は予約対象の区間に流す内容の印。0 なら MarkerTarget（予約した番組そのもの）。
	// MarkerOther は、同じ event_id のまま別の番組が流れる差し替えを表す。
	Content byte
	// Rename は、RenameAt の時点から EIT（p/f と schedule）が予約対象に告げる名前。
	// 空なら名前を変えない。
	Rename   string
	RenameAt time.Duration
	// ReplaceEventID は、予約対象の内容が流れている間、present の event_id を
	// ReplacementEventID に振り直す（内容は予約した番組のまま）。
	ReplaceEventID bool
	// Cycle / ScheduledAt / ScheduledDuration は放送周期、周期の先頭から予定の開始までの
	// 時間、EIT schedule が告げる長さ。0 なら shiftCycle / shiftScheduledAt /
	// ShiftScheduledDuration。録画中に mirakc を止めて起こすケースは長い番組が要る。
	Cycle, ScheduledAt, ScheduledDuration time.Duration
	// CycleFromFirstStart は、周期をテストのプロセスで最初の mirakc を起こした時刻から数える
	// （CycleOriginFor）。最初の予定の開始は起こしてから ScheduledAt 後に来る。false なら周期は
	// 壁時計に揃い、最初の予定の開始までの待ちは 0〜1 周期でぶれる。
	CycleFromFirstStart bool
	// origin は周期の起点（jstNow と同じ規約）。ゼロ値なら壁時計に揃える。
	origin time.Time
}

// RestartCases は、録画中や開始の前後に mirakc を止めて起こすケース。番組は予定の開始から
// 90 秒流れ、5 分半の周期の先頭から 2 分半後に始まる。止めて起こす操作はテスト側が行う。
//
// 周期が長いので、壁時計に揃えると最初の予定の開始までの待ちが 0〜1 周期でぶれる。そこで
// 周期を最初の mirakc を起こした時刻から数え、起こしてから 150 秒後に最初の予定の開始を置く。
// CI の実測では、起こしてから予約を作れるまで（EPG の収集）が 72 秒、最も早く止めるケースが
// 要る先行きが 35 秒なので、43 秒の余裕がある。予定の開始から周期の終わりまでは 180 秒で、
// 観測の期限（予定の開始の 165 秒後）より後に次の周期が始まる。
var RestartCases = []ShiftCase{
	{Name: "restart", TargetStart: 0, TargetEnd: 90 * time.Second, Cycle: 330 * time.Second, ScheduledAt: 150 * time.Second, ScheduledDuration: 90 * time.Second, CycleFromFirstStart: true},
}

func (c ShiftCase) cycle() time.Duration {
	if c.Cycle != 0 {
		return c.Cycle
	}
	return shiftCycle
}

func (c ShiftCase) scheduledAt() time.Duration {
	if c.ScheduledAt != 0 {
		return c.ScheduledAt
	}
	return shiftScheduledAt
}

func (c ShiftCase) scheduledDuration() time.Duration {
	if c.ScheduledDuration != 0 {
		return c.ScheduledDuration
	}
	return ShiftScheduledDuration
}

// IdentityCases は、予約した番組と録った内容の同一性の判定に使うケース。
// 予定どおりの時間に流れ、違うのは名前・event_id・内容だけである。
var IdentityCases = []ShiftCase{
	{Name: "identity-same", TargetStart: 0, TargetEnd: 15 * time.Second},
	{Name: "identity-renamed", TargetStart: 0, TargetEnd: 15 * time.Second, Rename: "renamed program", RenameAt: -30 * time.Second},
	{Name: "identity-renamed-after-tuner-open", TargetStart: 0, TargetEnd: 15 * time.Second, Rename: "renamed program", RenameAt: -10 * time.Second},
	{Name: "identity-substituted-renamed", TargetStart: 0, TargetEnd: 15 * time.Second, Content: MarkerOther, Rename: "substitute program", RenameAt: -30 * time.Second},
	{Name: "identity-substituted-same-name", TargetStart: 0, TargetEnd: 15 * time.Second, Content: MarkerOther},
	{Name: "identity-substituted-renamed-at-start", TargetStart: 0, TargetEnd: 15 * time.Second, Content: MarkerOther, Rename: "substitute program", RenameAt: 1 * time.Millisecond},
	{Name: "identity-event-id-replaced", TargetStart: 0, TargetEnd: 15 * time.Second, ReplaceEventID: true},
}

// ShiftCases は開始時刻のずれの判定に使うケース。予定は予定の開始から 15 秒。
// mirakc がチューナーを開くのは予定の 15 秒前である（docs/recording/delegation.md）。
var ShiftCases = []ShiftCase{
	{Name: "shift-on-time", TargetStart: 0, TargetEnd: 15 * time.Second},
	{Name: "shift-late-8s", TargetStart: 8 * time.Second, TargetEnd: 23 * time.Second},
	{Name: "shift-late-8s-pf-lag-3s", TargetStart: 8 * time.Second, TargetEnd: 23 * time.Second, PresentFrom: 11 * time.Second},
	{Name: "shift-early-8s", TargetStart: -8 * time.Second, TargetEnd: 7 * time.Second},
	{Name: "shift-early-25s", TargetStart: -25 * time.Second, TargetEnd: -10 * time.Second},
	{Name: "shift-late-20s-not-in-pf", TargetStart: 20 * time.Second, TargetEnd: 35 * time.Second, FollowingIsOther: true},
	{
		Name: "shift-late-20s-schedule-updated", TargetStart: 20 * time.Second, TargetEnd: 35 * time.Second,
		ScheduleMovedAt: -40 * time.Second, ScheduleMovedTo: 20 * time.Second,
	},
	{Name: "shift-end-extended-10s", TargetStart: 0, TargetEnd: 25 * time.Second, PresentUndefined: true},
	{Name: "shift-end-extended-10s-pf-defined", TargetStart: 0, TargetEnd: 25 * time.Second},
	{Name: "shift-end-extended-10s-defined-5s-before-end", TargetStart: 0, TargetEnd: 25 * time.Second, PresentUndefined: true, PresentDefinedAt: 20 * time.Second},
	{
		Name: "shift-end-extended-10s-schedule-updated", TargetStart: 0, TargetEnd: 25 * time.Second, PresentUndefined: true,
		ScheduleMovedAt: -40 * time.Second, ScheduleMovedTo: 0, ScheduleDurationTo: 25 * time.Second,
	},
	{
		Name: "shift-late-8s-schedule-updated-at-start", TargetStart: 8 * time.Second, TargetEnd: 23 * time.Second,
		ScheduleMovedAt: 1 * time.Millisecond, ScheduleMovedTo: 8 * time.Second,
	},
}

// OtherEventID は、予約対象の代わりに following に現れる別の番組の event_id。
const OtherEventID = 1004

// CycleOriginEnv は、周期の起点を Unix 秒で偽チューナーへ渡す環境変数。
const CycleOriginEnv = "ROKUBAN_FIXTURE_CYCLE_ORIGIN"

// CycleOriginFor は、name のケースの周期の起点を返す。CycleFromFirstStart のケースは
// firstStart（最初の mirakc を起こした時刻）を起点にし、それ以外は ok=false で、周期は
// 壁時計に揃ったままになる。同じテストで起こす mirakc はどれも同じ起点を使う
// （同じ時刻に同じ内容を流すため）。
func CycleOriginFor(name string, firstStart time.Time) (origin time.Time, ok bool) {
	c, found := shiftCaseByName(name)
	if !found || !c.CycleFromFirstStart {
		return time.Time{}, false
	}
	return firstStart, true
}

// shiftCaseFor は cfg のケースを、cfg の周期の起点を付けて返す。
func shiftCaseFor(cfg Config) (ShiftCase, bool) {
	c, ok := shiftCaseByName(cfg.Case)
	c.origin = cfg.CycleOrigin
	return c, ok
}

func shiftCaseByName(name string) (ShiftCase, bool) {
	for _, cases := range [][]ShiftCase{ShiftCases, IdentityCases, RestartCases} {
		for _, c := range cases {
			if c.Name == name {
				return c, true
			}
		}
	}
	return ShiftCase{}, false
}

// targetName は now の時点で EIT が予約対象に告げる名前を返す。
func (c ShiftCase) targetName(cfg Config, now, s time.Time) string {
	if c.Rename != "" && !now.Before(s.Add(c.RenameAt)) {
		return c.Rename
	}
	return cfg.EventName
}

// scheduledStart は now を含む周期の、予定の開始時刻を返す（jstNow と同じ規約）。
// 周期は origin から数え、origin がゼロ値なら壁時計に揃える。
func (c ShiftCase) scheduledStart(now time.Time) time.Time {
	if c.origin.IsZero() {
		return now.Truncate(c.cycle()).Add(c.scheduledAt())
	}
	elapsed := now.Sub(c.origin)
	cycles := elapsed / c.cycle()
	if elapsed < 0 && elapsed%c.cycle() != 0 {
		cycles--
	}
	return c.origin.Add(cycles * c.cycle()).Add(c.scheduledAt())
}

func (c ShiftCase) presentFrom() time.Duration {
	if c.PresentFrom != 0 {
		return c.PresentFrom
	}
	return c.TargetStart
}

// scheduled は now の時点で EIT schedule が告げる予約対象の開始時刻と長さを返す。
func (c ShiftCase) scheduled(now, s time.Time) (time.Time, time.Duration) {
	if c.ScheduleMovedAt == 0 || now.Before(s.Add(c.ScheduleMovedAt)) {
		return s, c.scheduledDuration()
	}
	d := c.scheduledDuration()
	if c.ScheduleDurationTo != 0 {
		d = c.ScheduleDurationTo
	}
	return s.Add(c.ScheduleMovedTo), d
}

// shiftEvents は EIT[p/f] の present / following を返す。
func shiftEvents(cfg Config, c ShiftCase, now time.Time) (eitEvent, eitEvent) {
	s := c.scheduledStart(now)
	rel := now.Sub(s)
	preceding := eitEvent{EventID: PrecedingEventID, Start: s.Add(-c.scheduledAt()), Duration: UndefinedDuration, Name: cfg.EventName + " (preceding)", RunningStatus: 4}
	start, duration := c.scheduled(now, s)
	target := eitEvent{EventID: cfg.EventID, Start: start, Duration: duration, Name: c.targetName(cfg, now, s), RunningStatus: 1}
	next := eitEvent{EventID: cfg.FollowingEventID, Start: s.Add(c.TargetEnd), Duration: time.Hour, Name: cfg.EventName + " (following)", RunningStatus: 1}
	switch {
	case rel < c.presentFrom():
		if c.FollowingIsOther {
			other := eitEvent{EventID: OtherEventID, Start: s, Duration: c.scheduledDuration(), Name: cfg.EventName + " (other)", RunningStatus: 1}
			return preceding, other
		}
		return preceding, target
	case rel < c.TargetEnd:
		target.Start = s.Add(c.presentFrom())
		target.Duration = c.TargetEnd - c.presentFrom()
		if c.PresentUndefined && (c.PresentDefinedAt == 0 || rel < c.PresentDefinedAt) {
			target.Duration = UndefinedDuration
		}
		target.RunningStatus = 4
		if c.ReplaceEventID {
			target.EventID = ReplacementEventID
		}
		return target, next
	default:
		next.RunningStatus = 4
		after := eitEvent{EventID: cfg.FollowingEventID + 10, Start: next.Start.Add(time.Hour), Duration: time.Hour, Name: cfg.EventName + " (after)", RunningStatus: 1}
		return next, after
	}
}

// shiftScheduleEvents は EIT schedule に載せる予約対象を返す。
func shiftScheduleEvents(cfg Config, c ShiftCase, now time.Time) []eitEvent {
	s := c.scheduledStart(now)
	start, duration := c.scheduled(now, s)
	eventID := cfg.EventID
	if c.ReplaceEventID && !now.Before(s.Add(c.TargetStart)) {
		eventID = ReplacementEventID
	}
	return []eitEvent{{EventID: eventID, Start: start, Duration: duration, Name: c.targetName(cfg, now, s), RunningStatus: 1}}
}

// 内容の印。映像 PID の payload に、いま流れている内容（前番組・予約対象・次番組）と、
// 予定の開始からの相対ミリ秒を書く。EIT とは独立した真値で、録画の中身から
// 予約対象のどこが欠けたかを数えるために使う。
const (
	markerMagic = "RKBN"
	// MarkerPreceding などは印の内容の種別。
	MarkerPreceding = 'P'
	MarkerTarget    = 'T'
	MarkerFollowing = 'F'
	// MarkerOther は、予約対象の時間に流れた別の番組の内容。
	MarkerOther = 'X'
)

func shiftMarkerTag(c ShiftCase, rel time.Duration) byte {
	switch {
	case rel < c.TargetStart:
		return MarkerPreceding
	case rel < c.TargetEnd:
		if c.Content != 0 {
			return c.Content
		}
		return MarkerTarget
	default:
		return MarkerFollowing
	}
}

func markerPacket(pid uint16, tag byte, rel time.Duration, cc *uint8) []byte {
	pkt := make([]byte, packetSize)
	pkt[0] = 0x47
	pkt[1] = byte(pid >> 8 & 0x1F)
	pkt[2] = byte(pid & 0xFF)
	pkt[3] = 0x10 | (*cc & 0x0F)
	*cc = (*cc + 1) & 0x0F
	copy(pkt[4:], markerMagic)
	pkt[8] = tag
	binary.BigEndian.PutUint32(pkt[9:13], uint32(int32(rel.Milliseconds())))
	for i := 13; i < packetSize; i++ {
		pkt[i] = 0xFF
	}
	return pkt
}

// MarkerSpan は録画に含まれた 1 種類の内容の印の集計である。
type MarkerSpan struct {
	Count int
	// First / Last は予定の開始からの相対時間。
	First, Last time.Duration
	// Gaps は隣り合う印の間隔が maxGap を超えた区間の合計。
	Gaps time.Duration
}

// markerInterval は印を送る間隔（tickInterval と同じ）。
const markerInterval = tickInterval

// ReadMarkers は録画の TS から内容の印を種別ごとに集計する。
func ReadMarkers(r io.Reader) (map[byte]*MarkerSpan, error) {
	const maxGap = 10 * markerInterval
	spans := map[byte]*MarkerSpan{}
	buf := make([]byte, packetSize)
	for {
		if _, err := io.ReadFull(r, buf); err != nil {
			if err == io.EOF || err == io.ErrUnexpectedEOF {
				return spans, nil
			}
			return spans, err
		}
		if buf[0] != 0x47 || buf[3]&0x30 != 0x10 || string(buf[4:8]) != markerMagic {
			continue
		}
		tag := buf[8]
		rel := time.Duration(int32(binary.BigEndian.Uint32(buf[9:13]))) * time.Millisecond
		s, ok := spans[tag]
		if !ok {
			spans[tag] = &MarkerSpan{Count: 1, First: rel, Last: rel}
			continue
		}
		if gap := rel - s.Last; gap > maxGap {
			s.Gaps += gap - markerInterval
		}
		s.Count++
		s.Last = rel
	}
}
