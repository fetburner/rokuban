package main

import (
	"math"
	"sort"
)

// Current は 2 点の直しを入れる前のホームの見込み（web/src/lib/storage-forecast.ts）を写したもの。
// 直した後の見込みに当たるのは Fixed である。
// 直近 20 件の平均ビットレートで 7 日の予約を積み、最新の観測の空きを超えたら
// 警告する。観測が古くても見込みは出す（「観測が古い」は模擬の側で別に数える）。
type Current struct{}

func (Current) Name() string      { return "現行" }
func (Current) Route(*State) bool { return false }
func (Current) Warn(s *State) bool {
	last := s.Obs[len(s.Obs)-1]
	var size, dur float64
	n := 0
	for i := len(s.Finished) - 1; i >= 0 && n < sampleLimit; i-- {
		f := s.Finished[i]
		if f.Deleted {
			continue
		}
		size += f.OriginalMB
		dur += float64(f.Dur)
		n++
	}
	if n == 0 {
		return false
	}
	rate := size / dur
	need := 0.0
	for _, p := range s.Known {
		if p.Start < s.Now+forecastWindow {
			need += float64(p.Dur) * rate
		}
	}
	return need > last.Avail
}

// Conservative は今 Rokuban が DB から知れることを足した保守的な見積もり。
//   - 空き: 最新の観測から、観測後に Rokuban 自身が書いた量を引く
//   - 既に決まった消費: 未 ingest の record、転送待ち、encode 待ちの派生物
//   - 予約: 種別ごとの 90 パーセンタイルのビットレート、派生物も数える
//
// 観測の履歴は使わない（storage_sync は最新の 1 行だけを持つ）。
type Conservative struct{}

func (Conservative) Name() string       { return "保守的" }
func (Conservative) Route(*State) bool  { return false }
func (Conservative) Warn(s *State) bool { return conservativeShortfall(s) > 0 }

// conservativeShortfall は保守的な見積もりで 7 日のうちに足りなくなる量を返す。
func conservativeShortfall(s *State) float64 {
	last := s.Obs[len(s.Obs)-1]
	avail := last.Avail
	avail -= selfWritesSince(s, last.At)
	committed := s.BacklogMB + math.Min(s.TransferWaiting, transferPerMin*forecastWindow) + s.EncodePendingMB*derivedRatio
	rates := percentileRates(s.Finished, 0.9)
	if rates == nil {
		return committed - avail
	}
	need := 0.0
	var origs []Program
	for _, p := range s.Known {
		if p.Start >= s.Now+forecastWindow {
			continue
		}
		orig := float64(p.Dur) * rates[p.Kind]
		if s.UntilEnc {
			need += orig * derivedRatio
			origs = append(origs, p)
		} else {
			need += orig * (1 + derivedRatio)
		}
	}
	if s.UntilEnc {
		// 原本は encode が済むまで残る。encode が 1 日のうちに追いつくとみて、
		// 任意の 24 時間に入る原本の和の最大を、一時的な山として足す。
		need += peakOriginals(origs, rates, minutesPerDay)
	}
	return committed + need - avail
}

// percentileRates は直近の録画から種別ごとの q 分位のビットレートを返す。
// 原本を消した録画も標本に入れる（media_assets の deleted の行が size_bytes を残す）。
// 標本の無い種別は全体の分位で埋める。標本が 1 件も無ければ nil。
func percentileRates(fs []Finished, q float64) map[Kind]float64 {
	const limit = 50
	by := map[Kind][]float64{}
	var all []float64
	n := 0
	for i := len(fs) - 1; i >= 0 && n < limit; i-- {
		f := fs[i]
		if f.Dur == 0 {
			continue
		}
		r := f.OriginalMB / float64(f.Dur)
		by[f.Kind] = append(by[f.Kind], r)
		all = append(all, r)
		n++
	}
	if len(all) == 0 {
		return nil
	}
	out := map[Kind]float64{}
	for _, k := range []Kind{GR, BS} {
		v := by[k]
		if len(v) == 0 {
			v = all
		}
		out[k] = quantile(v, q)
	}
	return out
}

func quantile(v []float64, q float64) float64 {
	c := append([]float64(nil), v...)
	sort.Float64s(c)
	i := int(math.Ceil(q*float64(len(c)))) - 1
	if i < 0 {
		i = 0
	}
	return c[i]
}

// Trend は保守的な見積もりに、観測の履歴から推した Rokuban 以外の消費を足す。
// 観測の履歴を持つことが前提で、今の射影（最新の 1 行）には無い情報を使う。
type Trend struct{}

func (Trend) Name() string      { return "保守的＋外部の傾向" }
func (Trend) Route(*State) bool { return false }
func (Trend) Warn(s *State) bool {
	return conservativeShortfall(s)+externalRate(s)*forecastWindow > 0
}

// selfWritesSince は時刻 at の観測の後に Rokuban が書いた量を返す。
// 同じ分の中では観測が書き込みの後に走るので、同じ分の書き込みは観測に入っている。
func selfWritesSince(s *State, at int) float64 {
	n := 0.0
	for _, w := range s.SelfWritesMB {
		if w.At > at {
			n += w.MB
		}
	}
	return n
}

// externalRate は直近 24 時間の観測の減りから Rokuban 自身の書き込みを除いた分の速さ。
func externalRate(s *State) float64 {
	last := s.Obs[len(s.Obs)-1]
	var first *Observation
	for i := range s.Obs {
		if s.Obs[i].At >= last.At-minutesPerDay {
			first = &s.Obs[i]
			break
		}
	}
	if first == nil || last.At-first.At < 6*minutesPerHour {
		return 0
	}
	self := 0.0
	for _, w := range s.SelfWritesMB {
		if w.At > first.At && w.At <= last.At {
			self += w.MB
		}
	}
	ext := (first.Avail - last.Avail) - self
	if ext <= 0 {
		return 0
	}
	return ext / float64(last.At-first.At)
}

// Assign は保守的な見積もりで足りなくなると見たら、新しい ingest を第 2 の置き場へ向ける。
type Assign struct{}

func (Assign) Name() string        { return "保守的＋別の置き場へ割当" }
func (Assign) Warn(s *State) bool  { return Conservative{}.Warn(s) }
func (Assign) Route(s *State) bool { return Conservative{}.Warn(s) }

// peakOriginals は、開始が window 分の窓に収まる予約の原本の和の最大を返す。
func peakOriginals(progs []Program, rates map[Kind]float64, window int) float64 {
	best := 0.0
	for _, a := range progs {
		sum := 0.0
		for _, b := range progs {
			if b.Start >= a.Start && b.Start < a.Start+window {
				sum += float64(b.Dur) * rates[b.Kind]
			}
		}
		best = math.Max(best, sum)
	}
	return best
}

// Fixed は今の見込みに 2 点の直しだけを足したもの。docs/storage/capacity-forecast.md の「採る最小の機能」に当たる。
//   - 原本を消した録画も、消えた原本の大きさで標本にする。原本を消す設定では、今後の消費を
//     派生物と、encode を待つ原本の一時的な山で数える
//   - 観測の後に Rokuban 自身が書いた量を空きから引く
//
// 平均ビットレート・7 日の窓・派生物を数えないことは今の見込みのまま変えない。
type Fixed struct{}

func (Fixed) Name() string      { return "現行＋2 点の直し" }
func (Fixed) Route(*State) bool { return false }
func (Fixed) Warn(s *State) bool {
	last := s.Obs[len(s.Obs)-1]
	avail := last.Avail - selfWritesSince(s, last.At)
	var size, dur float64
	n := 0
	for i := len(s.Finished) - 1; i >= 0 && n < sampleLimit; i-- {
		f := s.Finished[i]
		size += f.OriginalMB
		dur += float64(f.Dur)
		n++
	}
	if n == 0 {
		return false
	}
	rate := size / dur
	need := 0.0
	var origs []Program
	for _, p := range s.Known {
		if p.Start >= s.Now+forecastWindow {
			continue
		}
		if s.UntilEnc {
			need += float64(p.Dur) * rate * derivedRatio
			origs = append(origs, p)
		} else {
			need += float64(p.Dur) * rate
		}
	}
	if s.UntilEnc {
		need += peakOriginals(origs, map[Kind]float64{GR: rate, BS: rate}, minutesPerDay)
	}
	return need > avail
}
