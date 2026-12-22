package pgstore

import (
	"fmt"
	"testing"
	"time"

	"github.com/fetburner/rokuban/internal/db/dbtest"
	"github.com/fetburner/rokuban/internal/db/sqlcgen"
	"github.com/fetburner/rokuban/internal/store"
	"github.com/fetburner/rokuban/internal/store/contracttest"
	"github.com/fetburner/rokuban/internal/testutil"
)

func TestStorageWritesSinceObservationContract(t *testing.T) {
	t.Parallel()
	contracttest.RunStorageWritesSinceObservation(t, func(t *testing.T) contracttest.StorageWritesFixture {
		pool := testutil.SetupDB(t)
		n := 0
		return contracttest.StorageWritesFixture{
			Open: func(storeName string) store.StorageObservation { return testMedia(pool, storeName, "") },
			AddCopy: func(t *testing.T, storeName, state string, sizeBytes int64, createdAt time.Time, deletedAt *time.Time) int64 {
				t.Helper()
				n++
				recordingID := dbtest.Recording(t, pool)
				assetID := dbtest.MediaAsset(t, pool, recordingID, func(p *dbtest.MediaAssetParams) {
					p.RelPath = fmt.Sprintf("writes/%d.m2ts", n)
					p.SizeBytes = sizeBytes
				})
				if _, err := pool.Exec(t.Context(), `
UPDATE media_asset_copies SET store = $2, state = $3, created_at = $4, deleted_at = $5
WHERE media_asset_id = $1`, assetID, storeName, state, createdAt, deletedAt); err != nil {
					t.Fatalf("setting copy of asset %d: %v", assetID, err)
				}
				return dbtest.MediaAssetCopyID(t, pool, assetID, storeName)
			},
			ActivatePending: func(t *testing.T, copyID int64) {
				t.Helper()
				var params sqlcgen.ActivatePendingMediaAssetCopyParams
				if err := pool.QueryRow(t.Context(), `SELECT media_asset_id, store, rel_path, generation FROM media_asset_copies WHERE id = $1`, copyID).
					Scan(&params.MediaAssetID, &params.Store, &params.RelPath, &params.Generation); err != nil {
					t.Fatalf("reading copy %d: %v", copyID, err)
				}
				if n, err := sqlcgen.New(pool).ActivatePendingMediaAssetCopy(t.Context(), params); err != nil || n != 1 {
					t.Fatalf("activating copy %d = %d, %v", copyID, n, err)
				}
			},
			SetObservedAt: func(t *testing.T, storeName, root string, at time.Time) {
				t.Helper()
				if _, err := pool.Exec(t.Context(), `UPDATE storage_sync SET observed_at = $3 WHERE store = $1 AND root = $2`, storeName, root, at); err != nil {
					t.Fatalf("setting observed_at of %s/%s: %v", storeName, root, err)
				}
			},
		}
	})
}
