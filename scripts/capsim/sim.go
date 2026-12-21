package main

import (
	"math"
	"math/rand/v2"
	"sort"
)

// 時間の単位は分、容量の単位は MB。
const (
	minutesPerHour = 60
	minutesPerDay  = 24 * minutesPerHour

	// observeEvery は残量の観測の間隔（worker の観測ループと同じ 5 分）。
	observeEvery = 5
	// evaluateEvery は警告を評価する間隔。ホームの再取得より粗いが、
	// 判定に効く変化（予約・録画の完了）は 1 時間より遅い。
	evaluateEvery = minutesPerHour
	// forecastWindow はホームの見込みと同じ 7 日。
	forecastWindow = 7 * minutesPerDay
	// epgHorizon は予約が見える先（EPG の 8 日）。
	epgHorizon = 8 * minutesPerDay
	// staleAfter はホームが観測を古いとみなすしきい値（1 時間）。
	staleAfter = minutesPerHour
	// sampleLimit はホームが平均ビットレートに使う直近の録画数。
	sampleLimit = 20

	tuners          = 4
	ingestMBPerMin  = 3600 // 60 MB/s の pull
	ingestParallel  = 3
	encodeSpeed     = 0.6 // 尺に対する encode の所要時間の比
	derivedRatio    = 0.2 // 原本に対する派生物の大きさ
	mbpsToMBPerMin  = 60.0 / 8
	transferPerMin  = 50 * mbpsToMBPerMin // 50Mbps の転送帯域
	retryAfterStall = 10                  // ENOSPC で止まった仕事を再開するまでの分
)

// Kind はチャンネルの種別。
type Kind int

const (
	GR Kind = iota
	BS
)

// Program は 1 本の予約（録画される番組）。
type Program struct {
	Start, Dur int // 分
	Kind       Kind
	MBPerMin   float64
	KnownAt    int // 予約が Rokuban に見えるようになる時刻
}

// Scenario は 1 回の模擬の条件。
type Scenario struct {
	Name        string
	Horizon     int
	Programs    []Program
	ArchiveFree float64 // 開始時の空き
	BufferCap   float64 // mirakc の録画バッファの容量（Rokuban は観測しない）
	SecondFree  float64 // 割当先の第 2 の置き場の空き（0 なら無い）
	UntilEnc    bool    // keepOriginal: until_encoded
	// 外部の消費（Rokuban が書かない書き込み）
	ExternalFrom    int
	ExternalPerMin  float64
	TransferFrom    int
	TransferTotalMB float64
	// 置き場の切断（ingest と encode と観測が止まる）
	DisconnectFrom, DisconnectTo int
	// 観測ループの停止
	ObserveStopFrom int
}

// Observation は残量の観測 1 件。
type Observation struct {
	At    int
	Avail float64
}

// Finished は ingest が済んだ録画 1 件（ホームの標本の元）。
type Finished struct {
	CommitAt   int
	Kind       Kind
	Dur        int
	OriginalMB float64
	Deleted    bool // until_encoded で原本が消えた
}

// State は評価の時点で Rokuban から見える状態。
type State struct {
	Now             int
	Obs             []Observation // 観測の履歴（現在の射影は最後の 1 件だけ持つ）
	Finished        []Finished
	Known           []Program // KnownAt <= Now の予約
	BacklogMB       float64   // 未 ingest の record の総量
	TransferWaiting float64   // この置き場へ転送待ちのバイト
	EncodePendingMB float64   // encode 待ちの原本の総量
	SelfWritesMB    []Write   // Rokuban 自身の書き込みと削除（DB から分かる）
	UntilEnc        bool
}

// Write は Rokuban が置き場に加えた増減 1 件。
type Write struct {
	At int
	MB float64
}

// Policy は警告の方針。
type Policy interface {
	Name() string
	Warn(s *State) bool
	// Route は ingest を第 2 の置き場へ向けるかを返す（割当の方針だけが使う）。
	Route(s *State) bool
}

// Outcome は 1 回の模擬の結果。
type Outcome struct {
	FirstENOSPC   int // 初めて置き場が満杯で仕事が止まった時刻（-1 なら無し）
	ENOSPCMinutes int
	LostRecording int // バッファ溢れで欠けた録画の本数
	SecondENOSPC  int
	Routed        int    // 第 2 の置き場へ向けた ingest の本数
	Warned        []bool // 評価ごとの満杯の警告
	Stale         []bool // 評価ごとの「観測が古い」
	FirstLost     int    // バッファ溢れで初めて録画が欠けた時刻（-1 なら無し）
	EvalTimes     []int
	// archiveFreeAtEnd は終わりの主の置き場の空き（試験用）
	archiveFreeAtEnd float64
}

type ingestJob struct {
	prog    *Program
	sizeMB  float64
	written float64
	target  int // 0: 主, 1: 第 2
	retryAt int
}

type encodeJob struct {
	prog     *Program
	original float64
	target   int
	doneAt   int
	started  bool
	finished int // Finished の添字
}

// Run は 1 本の模擬を走らせる。
func Run(sc Scenario, pol Policy) Outcome {
	progs := append([]Program(nil), sc.Programs...)
	sort.Slice(progs, func(i, j int) bool { return progs[i].Start < progs[j].Start })
	m := &machine{
		sc: sc, pol: pol, progs: progs,
		free:         [2]float64{sc.ArchiveFree, sc.SecondFree},
		out:          Outcome{FirstENOSPC: -1, SecondENOSPC: -1, FirstLost: -1},
		recBuffered:  make([]float64, len(progs)),
		lost:         make([]bool, len(progs)),
		transferLeft: sc.TransferTotalMB,
	}
	for t := 0; t < sc.Horizon; t++ {
		m.record(t)
		m.external(t)
		m.transfer(t)
		m.ingest(t)
		m.encode(t)
		m.observe(t)
		m.evaluate(t)
	}
	for _, l := range m.lost {
		if l {
			m.out.LostRecording++
		}
	}
	m.out.archiveFreeAtEnd = m.free[0]
	return m.out
}

// machine は模擬の途中の状態。
type machine struct {
	sc           Scenario
	pol          Policy
	progs        []Program
	free         [2]float64
	buffer       float64
	out          Outcome
	recBuffered  []float64 // 録画ごとのバッファ上の量
	lost         []bool
	ingests      []*ingestJob
	encodes      []*encodeJob
	obs          []Observation
	finished     []Finished
	self         []Write
	transferLeft float64
	route        bool
}

func (m *machine) disconnected(t int) bool {
	return t >= m.sc.DisconnectFrom && t < m.sc.DisconnectTo
}

func (m *machine) enospc(t, target int) {
	if target == 1 {
		if m.out.SecondENOSPC < 0 {
			m.out.SecondENOSPC = t
		}
		return
	}
	m.out.ENOSPCMinutes++
	if m.out.FirstENOSPC < 0 {
		m.out.FirstENOSPC = t
	}
}

// record は録画をバッファへ書く。バッファが満杯なら欠ける。
func (m *machine) record(t int) {
	for i := range m.progs {
		p := &m.progs[i]
		if t < p.Start || t >= p.Start+p.Dur {
			continue
		}
		if m.buffer+p.MBPerMin > m.sc.BufferCap {
			m.lost[i] = true
			if m.out.FirstLost < 0 {
				m.out.FirstLost = t
			}
		} else {
			m.buffer += p.MBPerMin
			m.recBuffered[i] += p.MBPerMin
		}
		// 最後の 1 分が欠けても、それまでに書いた分は ingest する
		if t == p.Start+p.Dur-1 && m.recBuffered[i] > 0 {
			target := 0
			if m.route && m.sc.SecondFree > 0 {
				target = 1
				m.out.Routed++
			}
			m.ingests = append(m.ingests, &ingestJob{prog: p, sizeMB: m.recBuffered[i], target: target})
		}
	}
}

// external は Rokuban が書かない消費を主の置き場から引く。
func (m *machine) external(t int) {
	if m.sc.ExternalPerMin > 0 && t >= m.sc.ExternalFrom {
		m.free[0] = math.Max(0, m.free[0]-m.sc.ExternalPerMin)
	}
}

// transfer は主の置き場へ入る転送を進める。
func (m *machine) transfer(t int) {
	if m.transferLeft <= 0 || t < m.sc.TransferFrom || m.disconnected(t) {
		return
	}
	n := math.Min(transferPerMin, m.transferLeft)
	if m.free[0] < n {
		m.enospc(t, 0)
		n = m.free[0]
	}
	m.free[0] -= n
	m.transferLeft -= n
	m.self = append(m.self, Write{t, n})
}

// ingest は同時に ingestParallel 本まで進める。ENOSPC なら record を消さずに再試行する。
func (m *machine) ingest(t int) {
	running := 0
	for _, j := range m.ingests {
		if running >= ingestParallel {
			break
		}
		if t < j.retryAt || (j.target == 0 && m.disconnected(t)) {
			continue
		}
		running++
		n := math.Min(ingestMBPerMin, j.sizeMB-j.written)
		if m.free[j.target] < n {
			m.enospc(t, j.target)
			j.retryAt = t + retryAfterStall
			continue
		}
		m.free[j.target] -= n
		j.written += n
		if j.target == 0 {
			m.self = append(m.self, Write{t, n})
		}
	}
	kept := m.ingests[:0]
	for _, j := range m.ingests {
		if j.written+1e-9 < j.sizeMB {
			kept = append(kept, j)
			continue
		}
		m.buffer -= j.sizeMB
		m.finished = append(m.finished, Finished{CommitAt: t, Kind: j.prog.Kind, Dur: j.prog.Dur, OriginalMB: j.sizeMB})
		m.encodes = append(m.encodes, &encodeJob{prog: j.prog, original: j.sizeMB, target: j.target, finished: len(m.finished) - 1})
	}
	m.ingests = kept
}

// encode は 1 本ずつ進め、完了時に派生物を置き場へ公開する。
func (m *machine) encode(t int) {
	if len(m.encodes) == 0 {
		return
	}
	e := m.encodes[0]
	if e.target == 0 && m.disconnected(t) {
		return
	}
	if !e.started {
		e.started = true
		e.doneAt = t + int(float64(e.prog.Dur)*encodeSpeed)
	}
	if t < e.doneAt {
		return
	}
	d := e.original * derivedRatio
	if m.free[e.target] < d {
		m.enospc(t, e.target)
		e.doneAt = t + retryAfterStall
		return
	}
	m.free[e.target] -= d
	delta := d
	if m.sc.UntilEnc {
		m.free[e.target] += e.original
		delta -= e.original
		m.finished[e.finished].Deleted = true
	}
	if e.target == 0 {
		m.self = append(m.self, Write{t, delta})
	}
	m.encodes = m.encodes[1:]
}

func (m *machine) observe(t int) {
	stopped := m.sc.ObserveStopFrom > 0 && t >= m.sc.ObserveStopFrom
	if t%observeEvery == 0 && !m.disconnected(t) && !stopped {
		m.obs = append(m.obs, Observation{t, m.free[0]})
	}
}

// evaluate は Rokuban から見える状態を組み立てて方針に渡す。
func (m *machine) evaluate(t int) {
	if t%evaluateEvery != 0 || t+forecastWindow > m.sc.Horizon || len(m.obs) == 0 {
		return
	}
	st := &State{Now: t, Obs: m.obs, Finished: m.finished, UntilEnc: m.sc.UntilEnc, SelfWritesMB: m.self}
	for _, p := range m.progs {
		if p.KnownAt <= t && p.Start >= t {
			st.Known = append(st.Known, p)
		}
	}
	st.BacklogMB = m.buffer
	st.TransferWaiting = m.transferLeft
	for _, e := range m.encodes {
		st.EncodePendingMB += e.original
	}
	m.out.Warned = append(m.out.Warned, m.pol.Warn(st))
	m.out.EvalTimes = append(m.out.EvalTimes, t)
	m.out.Stale = append(m.out.Stale, t-m.obs[len(m.obs)-1].At > staleAfter)
	m.route = m.pol.Route(st)
}

// GenerateSchedule は 1 日あたり perDay 本前後の番組を tuners 本以下の重なりで作る。
func GenerateSchedule(r *rand.Rand, days, perDay int, bsShare float64) []Program {
	durs := []int{30, 30, 30, 60, 60, 60, 120, 180}
	var progs []Program
	for d := 0; d < days; d++ {
		for k := 0; k < perDay; k++ {
			for try := 0; try < 20; try++ {
				dur := durs[r.IntN(len(durs))]
				// 夜に寄せる: 18 時〜翌 3 時が 7 割
				var hour int
				if r.Float64() < 0.7 {
					hour = 18 + r.IntN(9)
				} else {
					hour = r.IntN(24)
				}
				start := d*minutesPerDay + hour*minutesPerHour + 30*r.IntN(2)
				if overlapCount(progs, start, start+dur) >= tuners {
					continue
				}
				kind := GR
				if r.Float64() < bsShare {
					kind = BS
				}
				progs = append(progs, Program{Start: start, Dur: dur, Kind: kind, MBPerMin: drawRate(r, kind, false), KnownAt: start - epgHorizon})
				break
			}
		}
	}
	return progs
}

// drawRate は番組のビットレートを種別ごとの幅から選ぶ。
func drawRate(r *rand.Rand, kind Kind, sports bool) float64 {
	var lo, hi float64
	switch kind {
	case GR:
		lo, hi = 12, 17
	default:
		lo, hi = 16, 24
	}
	if sports {
		return hi * mbpsToMBPerMin
	}
	return (lo + (hi-lo)*r.Float64()) * mbpsToMBPerMin
}

func overlapCount(progs []Program, s, e int) int {
	// 区間内の最大の重なりを数える（開始点だけ見れば足りる）
	points := []int{s}
	for _, p := range progs {
		if p.Start >= s && p.Start < e {
			points = append(points, p.Start)
		}
	}
	best := 0
	for _, x := range points {
		n := 0
		for _, p := range progs {
			if p.Start <= x && x < p.Start+p.Dur {
				n++
			}
		}
		if n > best {
			best = n
		}
	}
	return best
}
