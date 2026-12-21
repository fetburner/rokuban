package main

import (
	"math"
	"testing"
)

// 置き場が満杯でも ingest は record を消さずに再試行するので、録画が欠けるのは
// バッファが溢れたときだけである。
func TestRunArchiveFullLosesOnlyWhenBufferOverflows(t *testing.T) {
	progs := []Program{
		{Start: 0, Dur: 60, Kind: GR, MBPerMin: 100},
		{Start: 60, Dur: 60, Kind: GR, MBPerMin: 100},
		{Start: 120, Dur: 60, Kind: GR, MBPerMin: 100},
	}
	sc := Scenario{Horizon: 300, Programs: progs, ArchiveFree: 1000, BufferCap: 1e9}
	o := Run(sc, Current{})
	if o.FirstENOSPC < 0 {
		t.Fatal("置き場が満杯にならなかった")
	}
	if o.LostRecording != 0 {
		t.Fatalf("バッファに余裕があるのに %d 本欠けた", o.LostRecording)
	}
	sc.BufferCap = 12500
	o = Run(sc, Current{})
	if o.LostRecording == 0 {
		t.Fatal("ingest が止まりバッファが溢れても欠けなかった")
	}
}

// 原本を消した録画は、今の見込みの標本から外れる。保守的な見積もりは
// 消えた原本の大きさも標本に使う。
func TestUntilEncodedSamples(t *testing.T) {
	s := &State{
		Now:      0,
		Obs:      []Observation{{0, 100}},
		UntilEnc: true,
		Finished: []Finished{{Kind: GR, Dur: 60, OriginalMB: 6000, Deleted: true}},
		Known:    []Program{{Start: 10, Dur: 60, Kind: GR}},
	}
	if (Current{}).Warn(s) {
		t.Fatal("現行は標本が無いのに警告した")
	}
	if !(Conservative{}).Warn(s) {
		t.Fatal("保守的な見積もりが消えた原本の大きさを使わなかった")
	}
}

// 観測の後に Rokuban 自身が書いた量は、観測が古くても空きから引く。
func TestConservativeSubtractsSelfWritesSinceObservation(t *testing.T) {
	s := &State{
		Now:          600,
		Obs:          []Observation{{0, 100}},
		Finished:     []Finished{{Kind: GR, Dur: 60, OriginalMB: 60}},
		SelfWritesMB: []Write{{At: 10, MB: 150}},
	}
	if got := conservativeShortfall(s); got <= 0 {
		t.Fatalf("不足 = %v、観測後の書き込みを引いていない", got)
	}
	s.SelfWritesMB = []Write{{At: -10, MB: 150}}
	if got := conservativeShortfall(s); got > 0 {
		t.Fatalf("不足 = %v、観測より前の書き込みまで引いた", got)
	}
}

// 確定した消費（未 ingest、転送待ち、encode 待ちの派生物）を足す。
func TestConservativeCountsCommitted(t *testing.T) {
	s := &State{Obs: []Observation{{0, 100}}, BacklogMB: 101}
	if conservativeShortfall(s) <= 0 {
		t.Fatal("未 ingest を数えていない")
	}
	s = &State{Obs: []Observation{{0, 100}}, TransferWaiting: 101}
	if conservativeShortfall(s) <= 0 {
		t.Fatal("転送待ちを数えていない")
	}
	s = &State{Obs: []Observation{{0, 100}}, EncodePendingMB: 101 / derivedRatio}
	if conservativeShortfall(s) <= 0 {
		t.Fatal("encode 待ちの派生物を数えていない")
	}
}

func TestExternalRate(t *testing.T) {
	s := &State{
		Obs:          []Observation{{0, 1000}, {720, 400}},
		SelfWritesMB: []Write{{At: 100, MB: 240}},
	}
	if got, want := externalRate(s), 360.0/720; math.Abs(got-want) > 1e-9 {
		t.Fatalf("externalRate = %v, want %v", got, want)
	}
}

func TestPeakOriginals(t *testing.T) {
	rates := map[Kind]float64{GR: 1, BS: 2}
	progs := []Program{
		{Start: 0, Dur: 60, Kind: GR},
		{Start: 600, Dur: 60, Kind: BS},
		{Start: minutesPerDay + 1, Dur: 60, Kind: BS},
	}
	if got := peakOriginals(progs, rates, minutesPerDay); got != 240 {
		t.Fatalf("peakOriginals = %v, want 240", got)
	}
}

func TestLeadAndWarnedAt(t *testing.T) {
	o := Outcome{
		EvalTimes: []int{0, 60, 120, 180},
		Warned:    []bool{false, true, true, true},
	}
	if got := leadHours(o, 200); got != float64(200-60)/60 {
		t.Fatalf("leadHours = %v", got)
	}
	if warnedAt(o, 30) {
		t.Fatal("時刻 30 の直前の評価は警告していない")
	}
	if !warnedAt(o, 130) {
		t.Fatal("時刻 130 の直前の評価は警告している")
	}
}

// 2 点の直しだけの方針も、消えた原本を標本にし、観測の後の自分の書き込みを引く。
func TestFixedAppliesBothCorrections(t *testing.T) {
	s := &State{
		Obs:      []Observation{{0, 100}},
		UntilEnc: true,
		Finished: []Finished{{Kind: GR, Dur: 60, OriginalMB: 6000, Deleted: true}},
		Known:    []Program{{Start: 10, Dur: 60, Kind: GR}},
	}
	if !(Fixed{}).Warn(s) {
		t.Fatal("消えた原本の大きさを標本に使わなかった")
	}
	s = &State{
		Now:          600,
		Obs:          []Observation{{0, 100}},
		Finished:     []Finished{{Kind: GR, Dur: 60, OriginalMB: 60}},
		SelfWritesMB: []Write{{At: 10, MB: 150}},
	}
	if !(Fixed{}).Warn(s) {
		t.Fatal("観測の後の自分の書き込みを引かなかった")
	}
}

// 観測と同じ分の書き込みは、観測に入っているので引かない。
func TestSelfWritesSinceExcludesTheObservedMinute(t *testing.T) {
	s := &State{SelfWritesMB: []Write{{At: 5, MB: 1}, {At: 6, MB: 2}}}
	if got := selfWritesSince(s, 5); got != 2 {
		t.Fatalf("selfWritesSince = %v, want 2", got)
	}
}

// 最後の 1 分がバッファ溢れで欠けても、それまでに書いた分は ingest してバッファから出す。
func TestRunIngestsRecordingWhoseLastMinuteOverflowed(t *testing.T) {
	progs := []Program{{Start: 0, Dur: 3, Kind: GR, MBPerMin: 100}, {Start: 2, Dur: 1, Kind: GR, MBPerMin: 50}}
	sc := Scenario{Horizon: 30, Programs: progs, ArchiveFree: 1e9, BufferCap: 250}
	o := Run(sc, Current{})
	if o.LostRecording == 0 {
		t.Fatal("バッファが溢れなかった")
	}
	// 2 本とも ingest と encode が済めば、置き場に書いた量はバッファに入った 250 MB と派生物の和になる
	if got, want := sc.ArchiveFree-o.archiveFreeAtEnd, 250*(1+derivedRatio); math.Abs(got-want) > 1e-6 {
		t.Fatalf("置き場に書いた量 = %v, want %v", got, want)
	}
}
