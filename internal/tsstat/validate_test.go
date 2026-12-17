package tsstat

import (
	"bytes"
	"errors"
	"io"
	"testing"
)

func tsPacket(sync bool) []byte {
	pkt := make([]byte, tsPacketSize)
	if sync {
		pkt[0] = tsSyncByte
	}
	return pkt
}

func TestValidatingReaderAcceptsPacketAlignedStream(t *testing.T) {
	data := append(append(tsPacket(true), tsPacket(true)...), 0x47, 0x00)
	got, err := io.ReadAll(NewValidatingReader(bytes.NewReader(data)))
	if err != nil {
		t.Fatalf("ReadAll of an aligned stream: %v", err)
	}
	if !bytes.Equal(got, data) {
		t.Errorf("validating reader changed the bytes")
	}
}

func TestValidatingReaderRejectsNonTransportStream(t *testing.T) {
	vm := make([]byte, 8<<20)
	for i := range vm {
		vm[i] = byte(i*7 + 1)
	}
	// 0x47 を境界以外にだけ置く。位置探索で拾う実装なら、ここを通ってしまう。
	for _, offset := range []int{1, 100, 377, 1000} {
		vm[offset] = tsSyncByte
	}
	cases := map[string][]byte{
		"empty":                  nil,
		"shorter than a packet":  {0x47, 0x00, 0x00},
		"wrong sync at boundary": {0x00, 0x00, 0x00},
		"tlv-like bytes":         vm,
	}
	for name, data := range cases {
		t.Run(name, func(t *testing.T) {
			_, err := io.ReadAll(NewValidatingReader(bytes.NewReader(data)))
			if !errors.Is(err, ErrNotTransportStream) {
				t.Fatalf("ReadAll error = %v, want ErrNotTransportStream", err)
			}
		})
	}
}

// TestCounterRejectsNonTransportStream は、False の統計を採らずに失敗することを固定する。
// 0x47 を含まない乱数では統計が空のまま成功し、0x47 を偶然含む乱数では偽の統計を
// 採っていた。どちらも原本の削除条件を満たしてしまう。
func TestCounterRejectsNonTransportStream(t *testing.T) {
	random := make([]byte, 1<<20)
	for i := range random {
		random[i] = byte(i*31 + 7)
	}
	for name, data := range map[string][]byte{
		"no sync byte":      random,
		"sync byte in data": append([]byte{0x00}, append(bytes.Repeat([]byte{0x47}, 187), 0x00)...),
	} {
		t.Run(name, func(t *testing.T) {
			counter := NewCounter(io.Discard)
			_, err := io.Copy(counter, NewValidatingReader(bytes.NewReader(data)))
			if !errors.Is(err, ErrNotTransportStream) {
				t.Fatalf("io.Copy error = %v, want ErrNotTransportStream", err)
			}
			if stats := counter.Stats(); len(stats) != 0 {
				t.Fatalf("statistics recorded for a non-TS stream: %d PIDs", len(stats))
			}
		})
	}
}
