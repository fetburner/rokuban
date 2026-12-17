package tsscan

import (
	"bytes"
	"context"
	"errors"
	"io"
	"reflect"
	"testing"

	"github.com/fetburner/rokuban/internal/inspection"
	"github.com/fetburner/rokuban/internal/tsstat"
)

func TestInspectorReturnsStatisticsForTransportStream(t *testing.T) {
	data := append(pcrPacket(0x0100, 0, 900000), pcrPacket(0x0100, 2, 990000)...)
	details, err := (Inspector{}).Inspect(context.Background(), bytes.NewReader(data))
	if err != nil {
		t.Fatalf("Inspector.Inspect: %v", err)
	}
	if len(details.Stats) != 1 || details.Stats[0].Pid != 0x0100 || details.Stats[0].Drops != 1 {
		t.Fatalf("Inspector.Inspect stats = %#v, want one drop for PID 256", details.Stats)
	}
}

// TestInspectorRecoversFromDamagedBytes は、先頭や途中に同期していないバイトが
// ある TS でも、従来どおり Counter に直接流した場合と同じ統計とドロップ位置を返し、
// 検査を失敗させないことを固定する。実録画は壊れたバイトや欠けたパケットを含みうる。
func TestInspectorRecoversFromDamagedBytes(t *testing.T) {
	var data []byte
	data = append(data, bytes.Repeat([]byte{0x00, 0x11, 0x22}, 37)...) // 先頭のごみ
	data = append(data, pcrPacket(0x0100, 0, 900000)...)
	data = append(data, bytes.Repeat([]byte{0x55}, 91)...) // 途中のごみ
	data = append(data, pcrPacket(0x0100, 1, 945000)...)
	data = append(data, pcrPacket(0x0100, 3, 990000)...) // CC が飛ぶ
	data = append(data, pcrPacket(0x0101, 0, 990000)...)

	counter := tsstat.NewCounter(io.Discard)
	if _, err := io.Copy(counter, bytes.NewReader(data)); err != nil {
		t.Fatalf("Counter: %v", err)
	}
	wantStats, wantPositions := scanResults(counter)
	if len(wantStats) == 0 || len(wantPositions) == 0 {
		t.Fatalf("fixture yields stats=%v positions=%v, want both non-empty", wantStats, wantPositions)
	}

	details, err := (Inspector{}).Inspect(context.Background(), bytes.NewReader(data))
	if err != nil {
		t.Fatalf("Inspector.Inspect on damaged TS: %v", err)
	}
	if !reflect.DeepEqual(details.Stats, wantStats) || !reflect.DeepEqual(details.Positions, wantPositions) {
		t.Fatalf("Inspector.Inspect = %+v, want stats %+v positions %+v", details, wantStats, wantPositions)
	}
}

func TestInspectorRejectsFileWithoutTransportStreamPackets(t *testing.T) {
	for name, data := range map[string][]byte{
		"empty":     nil,
		"no sync":   bytes.Repeat([]byte{0x00, 0x11}, 4096),
		"too short": pcrPacket(0x0100, 0, 0)[:100],
	} {
		t.Run(name, func(t *testing.T) {
			_, err := (Inspector{}).Inspect(context.Background(), bytes.NewReader(data))
			if !errors.Is(err, inspection.ErrUnsupportedOriginal) {
				t.Fatalf("Inspector.Inspect error = %v, want ErrUnsupportedOriginal", err)
			}
		})
	}
}
