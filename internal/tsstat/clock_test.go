package tsstat

import (
	"io"
	"testing"
	"time"

	"github.com/Comcast/gots/v3"
)

// totSection は JST_time の 5 バイトと記述子ループから TOT セクションを組み立てる。
func totSection(jstTime [5]byte, descriptors []byte) []byte {
	body := []byte{tableIDTOT, 0x70, byte(5 + 2 + len(descriptors) + 4)}
	body = append(body, jstTime[:]...)
	body = append(body, 0xF0|byte(len(descriptors)>>8), byte(len(descriptors)))
	body = append(body, descriptors...)
	return finishTOT(body)
}

func finishTOT(body []byte) []byte {
	return append(body, gots.ComputeCRC(body)...)
}

// sampleTOT は 2026-12-23 21:03:15 JST（MJD 61397）。
var sampleTOT = [5]byte{0xEF, 0xD5, 0x21, 0x03, 0x15}

var sampleTOTTime = time.Date(2026, time.December, 23, 21, 3, 15, 0, time.FixedZone("JST", 9*3600))

func totPackets(section []byte) []byte { return psiPackets(totPID, 0, section) }

func countTOT(t *testing.T, chunks ...[]byte) *Counter {
	t.Helper()
	c := NewCounter(io.Discard)
	for _, chunk := range chunks {
		mustWrite(t, c, chunk)
	}
	return c
}

func requireAnchor(t *testing.T, c *Counter, pcr uint64, elapsedMs int64) ClockAnchor {
	t.Helper()
	anchor, ok := c.ClockAnchor()
	if !ok {
		t.Fatalf("no clock anchor, reason = %q", c.ClockAnchorMissing())
	}
	if !anchor.JSTTime.Equal(sampleTOTTime) || anchor.PCRBase != pcr || anchor.ElapsedMs != elapsedMs {
		t.Fatalf("anchor = %+v, want time %s pcr %d elapsed %d", anchor, sampleTOTTime, pcr, elapsedMs)
	}
	if got := c.ClockAnchorMissing(); got != "" {
		t.Errorf("ClockAnchorMissing() = %q, want empty", got)
	}
	return anchor
}

func requireNoAnchor(t *testing.T, c *Counter, reason string) {
	t.Helper()
	if anchor, ok := c.ClockAnchor(); ok {
		t.Fatalf("anchor = %+v, want none", anchor)
	}
	if got := c.ClockAnchorMissing(); got != reason {
		t.Errorf("ClockAnchorMissing() = %q, want %q", got, reason)
	}
}

// 記述子の無い TOT（section_length 11）も採る。
func TestCounter_ClockAnchorFromTOTWithoutDescriptors(t *testing.T) {
	c := countTOT(t,
		makePacket(0x100, 0, withPCRBase(90000)),
		makePacket(0x100, 1, withPCRBase(270000)),
		totPackets(totSection(sampleTOT, nil)),
	)
	anchor := requireAnchor(t, c, 270000, 2000)
	if anchor.PCRInvalidAtByte != nil {
		t.Errorf("PCRInvalidAtByte = %d, want nil", *anchor.PCRInvalidAtByte)
	}
}

// local_time_offset_descriptor の中身が何であっても結果は変わらない。
func TestCounter_ClockAnchorIgnoresDescriptors(t *testing.T) {
	for name, descriptors := range map[string][]byte{
		"local time offset": {0x58, 0x0D, 'J', 'P', 'N', 0x02, 0x00, 0x00, 0xEF, 0xD5, 0x00, 0x00, 0x00, 0x00, 0x00},
		"rewritten":         {0x58, 0x0D, 'X', 'X', 'X', 0x03, 0x12, 0x45, 0x00, 0x00, 0x23, 0x59, 0x59, 0x09, 0x30},
		"broken length":     {0x58, 0xFF},
	} {
		t.Run(name, func(t *testing.T) {
			c := countTOT(t,
				makePacket(0x100, 0, withPCRBase(90000)),
				totPackets(totSection(sampleTOT, descriptors)),
			)
			requireAnchor(t, c, 90000, 0)
		})
	}
}

func TestCounter_ClockAnchorRejectsInvalidTOT(t *testing.T) {
	badCRC := totSection(sampleTOT, nil)
	badCRC[len(badCRC)-1] ^= 0xFF
	tdt := []byte{tableIDTDT, 0x70, 0x05, sampleTOT[0], sampleTOT[1], sampleTOT[2], sampleTOT[3], sampleTOT[4]}
	cases := map[string][]byte{
		"bad CRC":            badCRC,
		"TDT":                tdt,
		"hour 24":            totSection([5]byte{0xEF, 0xD5, 0x24, 0x00, 0x00}, nil),
		"minute 60":          totSection([5]byte{0xEF, 0xD5, 0x21, 0x60, 0x00}, nil),
		"second 60":          totSection([5]byte{0xEF, 0xD5, 0x21, 0x00, 0x60}, nil),
		"non decimal digit":  totSection([5]byte{0xEF, 0xD5, 0x0A, 0x00, 0x00}, nil),
		"non decimal second": totSection([5]byte{0xEF, 0xD5, 0x21, 0x00, 0x1F}, nil),
	}
	for name, section := range cases {
		t.Run(name, func(t *testing.T) {
			c := countTOT(t, makePacket(0x100, 0, withPCRBase(90000)), totPackets(section))
			requireNoAnchor(t, c, AnchorTOTNotSeen)
		})
	}
}

// TDT と TOT が 1 パケットに並んでいても TOT を読む。
func TestCounter_ClockAnchorFromTOTAfterTDTInSamePacket(t *testing.T) {
	tdt := []byte{tableIDTDT, 0x70, 0x05, sampleTOT[0], sampleTOT[1], 0x00, 0x00, 0x00}
	c := countTOT(t,
		makePacket(0x100, 0, withPCRBase(90000)),
		totPackets(append(tdt, totSection(sampleTOT, nil)...)),
	)
	requireAnchor(t, c, 90000, 0)
}

// 最初の PCR より前の TOT は見送り、次の TOT を採る。
func TestCounter_ClockAnchorSkipsTOTBeforeFirstPCR(t *testing.T) {
	later := sampleTOT
	later[4] = 0x20
	c := countTOT(t,
		totPackets(totSection(sampleTOT, nil)),
		makePacket(0x100, 0, withPCRBase(90000)),
		psiPackets(totPID, 1, totSection(later, nil)),
	)
	anchor, ok := c.ClockAnchor()
	if !ok || !anchor.JSTTime.Equal(sampleTOTTime.Add(5*time.Second)) {
		t.Fatalf("anchor = %+v, %v, want the second TOT", anchor, ok)
	}
}

func TestCounter_ClockAnchorMissingReasons(t *testing.T) {
	tot := totPackets(totSection(sampleTOT, nil))
	t.Run("no TOT", func(t *testing.T) {
		requireNoAnchor(t, countTOT(t, makePacket(0x100, 0, withPCRBase(90000))), AnchorTOTNotSeen)
	})
	t.Run("TOT only before PCR", func(t *testing.T) {
		requireNoAnchor(t, countTOT(t, tot, makePacket(0x100, 0, withPCRBase(90000))), AnchorTOTBeforePCROnly)
	})
	t.Run("clock invalid before TOT", func(t *testing.T) {
		c := countTOT(t,
			makePacket(0x100, 0, withPCRBase(900000)),
			makePacket(0x100, 1, withPCRBase(90000)),
			tot,
		)
		requireNoAnchor(t, c, AnchorPCRInvalidBeforeTOT)
	})
}

// アンカーの後に時計が無効になったら、その最初の位置を残す。
func TestCounter_ClockAnchorRecordsWherePCRBecameInvalid(t *testing.T) {
	cases := map[string][]byte{
		"backward":      makePacket(0x100, 1, withPCRBase(1000)),
		"discontinuity": makePacket(0x100, 1, withPCRBase(180000), withDiscontinuousFlag()),
	}
	for name, breaking := range cases {
		t.Run(name, func(t *testing.T) {
			c := countTOT(t,
				makePacket(0x100, 0, withPCRBase(90000)),
				totPackets(totSection(sampleTOT, nil)),
				breaking,
				makePacket(0x100, 2, withPCRBase(500)),
			)
			anchor := requireAnchor(t, c, 90000, 0)
			if anchor.PCRInvalidAtByte == nil || *anchor.PCRInvalidAtByte != 2*188 {
				t.Fatalf("PCRInvalidAtByte = %v, want %d", fmtElapsed(anchor.PCRInvalidAtByte), 2*188)
			}
		})
	}
}

// pesPayload は PTS を持つ PES ヘッダで始まる payload を作る。
func pesPayload(streamID byte, pts uint64) []byte {
	return []byte{
		0, 0, 1, streamID, 0, 0, 0x80, 0x80, 0x05,
		0x21 | byte(pts>>29&0x0E), byte(pts >> 22), 0x01 | byte(pts>>14), byte(pts >> 7), 0x01 | byte(pts<<1),
	}
}

func pesPacket(pid, cc int, payload []byte, opts ...packetOpt) []byte {
	pkt := makePacket(pid, cc, opts...)
	pkt[1] |= 0x40
	copy(pkt[4:], payload)
	return pkt
}

func TestCounter_FirstVideoPTS(t *testing.T) {
	const want = uint64(1)<<32 + 0x1234567
	c := countTOT(t,
		pesPacket(0x110, 0, pesPayload(0xC0, 111)), // 音声が先に始まる
		pesPacket(0x100, 0, pesPayload(0xE0, 222), withScrambling(2)),
		pesPacket(0x100, 1, pesPayload(0xE0, want)),
		pesPacket(0x100, 2, pesPayload(0xE0, 333)),
	)
	if got, ok := c.FirstVideoPTS(); !ok || got != want {
		t.Fatalf("FirstVideoPTS() = %d, %v, want %d", got, ok, want)
	}
}

func TestCounter_FirstVideoPTSWithoutVideo(t *testing.T) {
	c := countTOT(t, pesPacket(0x110, 0, pesPayload(0xC0, 111)))
	if got, ok := c.FirstVideoPTS(); ok {
		t.Fatalf("FirstVideoPTS() = %d, want none", got)
	}
}

// PES ヘッダが 2 パケットにまたがっても、次の PES ではなく最初の PES の PTS を採る。
func TestCounter_FirstVideoPTSFromSplitHeader(t *testing.T) {
	header := pesPayload(0xE0, 123456)
	first := makePacket(0x100, 0)
	first[1] |= 0x40
	first[3] = 0x30 // adaptation field + payload
	const payloadLen = 6
	first[4] = 188 - 5 - payloadLen // adaptation_field_length
	first[5] = 0
	copy(first[188-payloadLen:], header[:payloadLen])
	second := makePacket(0x100, 1)
	copy(second[4:], header[payloadLen:])
	c := countTOT(t, first, second, pesPacket(0x100, 2, pesPayload(0xE0, 999)))
	if got, ok := c.FirstVideoPTS(); !ok || got != 123456 {
		t.Fatalf("FirstVideoPTS() = %d, %v, want 123456", got, ok)
	}
}
