package tsscan

import (
	"bytes"
	"context"
	"errors"
	"testing"

	"github.com/fetburner/rokuban/internal/inspection"
)

func TestInspectorRejectsBytesThatAreNotTransportStream(t *testing.T) {
	data := make([]byte, 1<<20)
	for i := range data {
		data[i] = byte(i*13 + 1)
	}
	data[1] = 0x47
	if _, err := (Inspector{}).Inspect(context.Background(), bytes.NewReader(data)); !errors.Is(err, inspection.ErrUnsupportedOriginal) {
		t.Fatalf("Inspector.Inspect error = %v, want ErrUnsupportedOriginal", err)
	}
}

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
