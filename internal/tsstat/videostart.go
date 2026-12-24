package tsstat

// PES ヘッダのうち読むのは stream_id と PTS だけで、その後ろの ES は解釈しない
// （docs/recording/delegation.md §1「例外の境界」）。

const (
	// pesPTSHeaderLen は packet_start_code_prefix から PTS までの長さ。
	pesPTSHeaderLen = 14
	// stream_id 0xE0〜0xEF は映像（ISO/IEC 13818-1）。PMT を待たずに映像と分かる。
	minVideoStreamID = 0xE0
	maxVideoStreamID = 0xEF
)

// videoStartObserver はファイルで最初に現れた映像 PES の PTS を採る。
//
// 「最初の映像フレームの PTS」はこの値と定義する。ffmpeg が -show_entries
// stream=start_pts で返す値と、合成した TS（MPEG-2 と H.264、open GOP を含み、途中で
// 切ったもの）で一致した。デコードできる最初のフレームの PTS ではない（先頭が壊れた
// 録画や GOP の途中から始まる録画では食い違う）。並べ替えの前の値で、表示順で最小の
// PTS とも限らない。
type videoStartObserver struct {
	// header は PES ヘッダが複数パケットにまたがるときの蓄積。
	header []byte
	pid    int
	found  bool
	pts    uint64
}

func (o *videoStartObserver) observe(pid int, payload []byte, pusi bool) {
	if o.found {
		return
	}
	switch {
	case pusi && isVideoPESStart(payload):
		// 先に集め始めたヘッダが未完でも、ここで新しいヘッダに置き換える。
		o.pid = pid
		o.header = append(o.header[:0], payload[:min(len(payload), pesPTSHeaderLen)]...)
	case len(o.header) > 0 && pid == o.pid && !pusi:
		o.header = append(o.header, payload[:min(len(payload), pesPTSHeaderLen-len(o.header))]...)
	case pusi && pid == o.pid:
		// 同じ PID で別のものが始まった。未完のヘッダは捨てる。
		o.header = o.header[:0]
		return
	default:
		return
	}
	if len(o.header) < pesPTSHeaderLen {
		return
	}
	if pts, ok := parsePESPTS(o.header); ok {
		o.found, o.pts = true, pts
	}
	o.header = o.header[:0]
}

func isVideoPESStart(payload []byte) bool {
	return len(payload) >= 4 && payload[0] == 0 && payload[1] == 0 && payload[2] == 1 &&
		payload[3] >= minVideoStreamID && payload[3] <= maxVideoStreamID
}

// parsePESPTS は PTS を持つ PES ヘッダから 33 ビットの PTS を読む。
func parsePESPTS(h []byte) (uint64, bool) {
	// '10' の固定ビット、PTS_DTS_flags、PES_header_data_length、marker_bit を確かめる。
	if h[6]&0xC0 != 0x80 || h[7]&0x80 == 0 || h[8] < 5 {
		return 0, false
	}
	v := h[9:14]
	if prefix := v[0] >> 4; (prefix != 0x2 && prefix != 0x3) || v[0]&1 == 0 || v[2]&1 == 0 || v[4]&1 == 0 {
		return 0, false
	}
	return uint64(v[0]>>1&0x07)<<30 |
		uint64(v[1])<<22 |
		uint64(v[2]>>1)<<15 |
		uint64(v[3])<<7 |
		uint64(v[4]>>1), true
}

// FirstVideoPTS は最初に現れた映像 PES の PTS を返す。映像が無ければ false。
func (c *Counter) FirstVideoPTS() (uint64, bool) {
	return c.videoStart.pts, c.videoStart.found
}
