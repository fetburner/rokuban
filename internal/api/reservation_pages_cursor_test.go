package api

import (
	"bytes"
	"testing"
	"time"

	"github.com/fetburner/rokuban/internal/store"
)

func TestReservationPageCursorAcceptsZeroProgramID(t *testing.T) {
	programID := int64(0)
	want := reservationPageCursor{
		Version: reservationPageCursorVersion, Grouping: store.ReservationPageGroupingTime,
		Limit: 200, StartAt: time.Date(2032, time.June, 4, 9, 0, 0, 0, time.UTC),
		Site: "default", ProgramID: &programID, Revision: bytes.Repeat([]byte{7}, 32),
	}
	token, err := encodeReservationPageCursor(want)
	if err != nil {
		t.Fatalf("encodeReservationPageCursor() = %v", err)
	}
	got, err := decodeReservationPageCursor(token)
	if err != nil {
		t.Fatalf("decodeReservationPageCursor() = %v, want zero program ID accepted", err)
	}
	if got.ProgramID == nil || *got.ProgramID != 0 {
		t.Fatalf("cursor program ID = %v, want 0", got.ProgramID)
	}
}
