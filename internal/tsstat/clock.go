package tsstat

import "time"

// TOT（Time Offset Table）から読むのは固定部の JST_time（section[3:8]）だけである
// （docs/recording/delegation.md §1「例外の境界」）。後ろの descriptors_loop_length と
// 記述子ループには触れない。TDT は CRC が無いので読まない。

const (
	totPID     = 0x0014
	tableIDTDT = 0x70
	tableIDTOT = 0x73

	// totMinSectionLen は TOT セクション（table_id から CRC まで）の最小長。
	totMinSectionLen = 3 + minTOTSectionLength
)

// jst は JST_time のタイムゾーン。ARIB STD-B10 の JST_time は日本標準時（+09:00、
// 夏時間なし）で、UTC ではない。この換算が Rokuban のコードに入る ARIB 固有の知識の
// 1 点である。
var jst = time.FixedZone("JST", 9*60*60)

// mjdEpoch は修正ユリウス日 0（1858-11-17）の JST 0 時。
var mjdEpoch = time.Date(1858, time.November, 17, 0, 0, 0, 0, jst)

// ClockAnchor は放送時刻と録画内の位置を結ぶ 1 点の生の観測値。
type ClockAnchor struct {
	// JSTTime は TOT の JST_time。秒未満は持たない。
	JSTTime time.Time
	// PCRBase は JSTTime と組にした PCR base の生の 33 ビット。
	PCRBase uint64
	// ElapsedMs は同じ時点の、最初の PCR からの経過時間。
	ElapsedMs int64
	// PCRInvalidAtByte はアンカーの後に PCR の時計が無効になった位置。
	// nil なら最後まで有効だった。
	PCRInvalidAtByte *int64
}

// ClockAnchorMissing の戻り値。
const (
	// AnchorTOTNotSeen は有効な TOT が 1 つも無かった。
	AnchorTOTNotSeen = "tot_not_seen"
	// AnchorPCRInvalidBeforeTOT は組にできる TOT より先に PCR の時計が無効になった。
	AnchorPCRInvalidBeforeTOT = "pcr_invalid_before_tot"
	// AnchorTOTBeforePCROnly は有効な TOT が最初の PCR より前にしか無かった。
	// PCR を 1 つも観測しなかった原本もこれに含む。
	AnchorTOTBeforePCROnly = "tot_before_pcr_only"
)

// clockObserver は PID 0x14 から TOT を取り出し、PCR の時計が有効な間に最初に完成した
// 有効な TOT を PCR と組にする。
type clockObserver struct {
	section sectionReassembler
	anchor  *ClockAnchor
	// seen は有効な TOT を 1 つでも見たか。
	seen bool
}

func (o *clockObserver) init() {
	o.section.chain = true
}

func (o *clockObserver) observe(payload []byte, pusi bool, pcr *pcrTracker) {
	if o.anchor != nil {
		return
	}
	o.section.push(payload, pusi, func(section []byte) {
		o.onSection(section, pcr)
	})
}

func (o *clockObserver) onSection(section []byte, pcr *pcrTracker) {
	if o.anchor != nil {
		return
	}
	jstTime, ok := parseTOT(section)
	if !ok {
		return
	}
	o.seen = true
	elapsed := pcr.elapsedMS()
	if elapsed == nil {
		return
	}
	o.anchor = &ClockAnchor{JSTTime: jstTime, PCRBase: pcr.lastBase, ElapsedMs: *elapsed}
}

// afterPCR はアンカーの後に時計が無効になった最初の位置を記録する。
func (o *clockObserver) afterPCR(pcr *pcrTracker, byteOffset int64) {
	if o.anchor != nil && o.anchor.PCRInvalidAtByte == nil && pcr.invalid {
		o.anchor.PCRInvalidAtByte = &byteOffset
	}
}

// parseTOT は CRC を通り、JST_time が BCD として妥当な TOT の時刻を返す。
//
// JST_time は MJD 16 ビット + BCD の時分秒 24 ビット。16 ビットの MJD は 2038-04-22 で
// 上限に達する。それより後の扱いは実装していない。
func parseTOT(section []byte) (time.Time, bool) {
	if len(section) < totMinSectionLen || section[0] != tableIDTOT || !validCRC(section) {
		return time.Time{}, false
	}
	jstTime := section[3:8]
	mjd := int(jstTime[0])<<8 | int(jstTime[1])
	hour, ok := bcd(jstTime[2], 24)
	if !ok {
		return time.Time{}, false
	}
	minute, ok := bcd(jstTime[3], 60)
	if !ok {
		return time.Time{}, false
	}
	second, ok := bcd(jstTime[4], 60)
	if !ok {
		return time.Time{}, false
	}
	offset := time.Duration(hour)*time.Hour + time.Duration(minute)*time.Minute + time.Duration(second)*time.Second
	return mjdEpoch.AddDate(0, 0, mjd).Add(offset), true
}

// bcd は 2 桁の BCD を読み、各桁が 9 以下で値が limit 未満のときだけ真を返す。
func bcd(b byte, limit int) (int, bool) {
	high, low := int(b>>4), int(b&0x0F)
	value := high*10 + low
	return value, high <= 9 && low <= 9 && value < limit
}

// ClockAnchor は放送時刻のアンカーを返す。有効な組を観測していなければ false。
func (c *Counter) ClockAnchor() (ClockAnchor, bool) {
	if c.clock.anchor == nil {
		return ClockAnchor{}, false
	}
	return *c.clock.anchor, true
}

// ClockAnchorMissing はアンカーが無い理由を返す。アンカーがあれば空文字。
func (c *Counter) ClockAnchorMissing() string {
	switch {
	case c.clock.anchor != nil:
		return ""
	case !c.clock.seen:
		return AnchorTOTNotSeen
	case c.pcr.invalid:
		return AnchorPCRInvalidBeforeTOT
	default:
		return AnchorTOTBeforePCROnly
	}
}
