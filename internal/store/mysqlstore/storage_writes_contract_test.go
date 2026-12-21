package mysqlstore

import (
	"fmt"
	"testing"
	"time"

	"github.com/fetburner/rokuban/internal/mysqltest"
	"github.com/fetburner/rokuban/internal/store"
	"github.com/fetburner/rokuban/internal/store/contracttest"
)

func TestStorageWritesSinceObservationContract(t *testing.T) {
	t.Parallel()
	contracttest.RunStorageWritesSinceObservation(t, func(t *testing.T) contracttest.StorageWritesFixture {
		db := mysqltest.SetupDB(t)
		n := 0
		return contracttest.StorageWritesFixture{
			Open: func(storeName string) store.StorageObservation {
				if storeName == "" {
					return NewMediaUnboundWithPolicy(db, store.StoragePolicy{})
				}
				return NewMediaInStore(db, storeName, store.StoragePolicy{})
			},
			AddCopy: func(t *testing.T, storeName, state string, sizeBytes int64, createdAt time.Time, deletedAt *time.Time) {
				t.Helper()
				n++
				recordingID := fixtureID(t, execFixture(t, db, `
INSERT INTO recordings (source, site, network_id, service_id, event_id, service_name, channel_type,
                        channel, title, program_start_at, program_duration_ms, status)
VALUES ('unattributed', 'test', ?, ?, ?, 'store contract', 'GR', '27', 'writes', ?, 1800000, 'finished')`,
					fixtureNetworkID, fixtureServiceID, n, createdAt))
				assetID := fixtureID(t, execFixture(t, db, `
INSERT INTO media_assets (recording_id, kind, size_bytes) VALUES (?, 'original', ?)`, recordingID, sizeBytes))
				execFixture(t, db, `
INSERT INTO media_asset_copies (media_asset_id, store, rel_path, generation, state, created_at, deleted_at)
VALUES (?, ?, ?, 0, ?, ?, ?)`, assetID, storeName, fmt.Sprintf("writes/%d.m2ts", n), state, createdAt, deletedAt)
			},
			SetObservedAt: func(t *testing.T, storeName, root string, at time.Time) {
				t.Helper()
				execFixture(t, db, `UPDATE storage_sync SET observed_at = ? WHERE store = ? AND root = ?`, at, storeName, root)
			},
		}
	})
}
