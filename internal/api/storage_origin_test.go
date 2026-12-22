package api

import (
	"context"
	"testing"
	"time"

	"github.com/fetburner/rokuban/internal/store"
)

// originStorage は観測の行と、観測の後の書き込みの差を、別々に決めて返す。
type originStorage struct {
	store.StorageObservation
	rows   []store.StorageSync
	writes []store.StorageWritesSinceObservation
}

func (s originStorage) ListStorageSync(context.Context) ([]store.StorageSync, error) {
	return s.rows, nil
}

func (s originStorage) ListStorageWritesSinceObservation(context.Context) ([]store.StorageWritesSinceObservation, error) {
	return s.writes, nil
}

// 2 つの読み取りの間に観測が進んだ置き場では、古い起点の差を新しい観測に添えない。
func TestGetStorageOmitsWritesWhenTheObservationMoved(t *testing.T) {
	t.Parallel()
	observed := time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)
	h := &Server{storageObservation: originStorage{
		rows: []store.StorageSync{
			{Store: "tokyo", Root: "media", ObservedAt: observed},
			{Store: "osaka", Root: "media", ObservedAt: observed.Add(time.Minute)},
		},
		writes: []store.StorageWritesSinceObservation{
			{Store: "tokyo", ObservedAt: observed, NetBytes: 10},
			{Store: "osaka", ObservedAt: observed, NetBytes: 20},
		},
	}}
	resp, err := h.GetStorage(t.Context(), GetStorageRequestObject{})
	if err != nil {
		t.Fatal(err)
	}
	roots := resp.(GetStorage200JSONResponse)
	if roots[0].WrittenBytesSinceObservedAt == nil || *roots[0].WrittenBytesSinceObservedAt != 10 {
		t.Errorf("tokyo = %+v, want writtenBytesSinceObservedAt 10", roots[0])
	}
	if roots[1].WrittenBytesSinceObservedAt != nil {
		t.Errorf("osaka = %+v, want writtenBytesSinceObservedAt omitted (observation moved)", roots[1])
	}
}
