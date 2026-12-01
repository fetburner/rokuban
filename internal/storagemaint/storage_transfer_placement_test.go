package storagemaint

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fetburner/rokuban/internal/config"
	"github.com/fetburner/rokuban/internal/db/dbtest"
	"github.com/fetburner/rokuban/internal/jobs"
	"github.com/fetburner/rokuban/internal/objstore"
	"github.com/fetburner/rokuban/internal/store"
	"github.com/fetburner/rokuban/internal/store/pgstore"
	"github.com/fetburner/rokuban/internal/storemarker"
	"github.com/fetburner/rokuban/internal/testutil"
)

// placementDeleteWorker は 1 つの置き場に束縛した削除 reconcile worker を返す。
func placementDeleteWorker(t *testing.T, pool *pgxpool.Pool, cfg config.StorageConfig, roots map[string]string, storeName string) *DeleteReconcileWorker {
	t.Helper()
	media := pgstore.NewMediaInStore(pool, storeName, mustStoragePolicy(t, cfg))
	return &DeleteReconcileWorker{
		DeleteReconcileStores: store.DeleteReconcileStores{MediaDelete: media, StorageTransfer: media, RecordingPurge: pgstore.NewRecordings(pool, storeName)}, Storage: media,
		Breakers: pgstore.NewBreakers(pool),
		Mount:    storemarker.MountedStore{Name: storeName, Root: roots[storeName]}, StorageObjects: map[string]objstore.Store{storeName: testFSObjectStore(roots[storeName])}, TransferOverlap: time.Nanosecond,
	}
}

// placementDeletingFixture は test-store に deleting の原本コピー、archive に overlap を過ぎた desired のコピーを置く。
func placementDeletingFixture(t *testing.T, pool *pgxpool.Pool, roots map[string]string) (assetID int64, sourcePath string) {
	t.Helper()
	relPath := "sites/default/placement/source.ts"
	recordingID := dbtest.Recording(t, pool)
	assetID = seedOriginalAsset(t, pool, roots["test-store"], recordingID, relPath, []byte("placement bytes"))
	archivePath := filepath.Join(roots["archive"], filepath.FromSlash(relPath))
	testutil.RequireNoError(t, os.MkdirAll(filepath.Dir(archivePath), 0o755), "os.MkdirAll")
	testutil.RequireNoError(t, os.WriteFile(archivePath, []byte("placement bytes"), 0o644), "os.WriteFile")
	transferTestAddCopy(t, pool, assetID, "archive", relPath)
	testutil.MustExec(t, pool, "backdating the archive copy", `UPDATE media_asset_copies SET created_at = now() - interval '3 hours' WHERE media_asset_id = $1 AND store = 'archive'`, assetID)
	testutil.MustExec(t, pool, "marking the test-store copy deleting", `UPDATE media_asset_copies SET state = 'deleting' WHERE media_asset_id = $1 AND store = 'test-store'`, assetID)
	return assetID, filepath.Join(roots["test-store"], filepath.FromSlash(relPath))
}

func copyStateIn(t *testing.T, pool *pgxpool.Pool, assetID int64, storeName string) string {
	t.Helper()
	var state string
	if err := pool.QueryRow(context.Background(), `SELECT state FROM media_asset_copies WHERE media_asset_id = $1 AND store = $2 ORDER BY id DESC LIMIT 1`, assetID, storeName).Scan(&state); err != nil {
		t.Fatalf("reading %s copy state: %v", storeName, err)
	}
	return state
}

func TestDeleteReconcilePendingPathFinishesPlacementDeleting(t *testing.T) {
	t.Parallel()
	pool := testutil.SetupDB(t)
	roots := transferTestRoots(t, "test-store", "archive")
	cfg := transferTestConfig("archive", "archive", "test-store")
	assetID, sourcePath := placementDeletingFixture(t, pool, roots)

	testutil.RequireNoError(t, placementDeleteWorker(t, pool, cfg, roots, "test-store").Work(context.Background(), jobs.DeleteReconcileArgs{}), "DeleteReconcileWorker.Work")
	if got := copyStateIn(t, pool, assetID, "test-store"); got != "deleted" {
		t.Errorf("deleting placement copy state after one pass = %q, want deleted", got)
	}
	if fileExists(sourcePath) {
		t.Errorf("file of the deleting placement copy %q remains after the pending path", sourcePath)
	}
}

func TestDeleteReconcileRevertsPlacementDeletingWhenDesiredMissing(t *testing.T) {
	t.Parallel()
	setMissing := func(t *testing.T, pool *pgxpool.Pool, assetID int64) {
		t.Helper()
		testutil.MustExec(t, pool, "marking the archive copy missing", `
INSERT INTO missing_media_assets (media_asset_copy_id)
SELECT id FROM media_asset_copies WHERE media_asset_id = $1 AND store = 'archive'`, assetID)
	}
	t.Run("desired copy marked missing returns the deleting copy to active", func(t *testing.T) {
		pool := testutil.SetupDB(t)
		roots := transferTestRoots(t, "test-store", "archive")
		cfg := transferTestConfig("archive", "archive", "test-store")
		assetID, sourcePath := placementDeletingFixture(t, pool, roots)
		setMissing(t, pool, assetID)

		testutil.RequireNoError(t, placementDeleteWorker(t, pool, cfg, roots, "test-store").Work(context.Background(), jobs.DeleteReconcileArgs{}), "DeleteReconcileWorker.Work")
		if got := copyStateIn(t, pool, assetID, "test-store"); got != "active" {
			t.Errorf("deleting copy state after its desired copy was marked missing = %q, want active", got)
		}
		if !fileExists(sourcePath) {
			t.Error("source file was removed although its desired copy is not present")
		}
	})

	t.Run("deleting copy whose desired copy is present is not listed as unqualified", func(t *testing.T) {
		pool := testutil.SetupDB(t)
		roots := transferTestRoots(t, "test-store", "archive")
		cfg := transferTestConfig("archive", "archive", "test-store")
		placementDeletingFixture(t, pool, roots)
		rows, err := pgstore.NewMediaInStore(pool, "test-store", mustStoragePolicy(t, cfg)).ListUnqualifiedDeletingAssets(
			context.Background(), time.Now().Add(-time.Hour), time.Now(), 10)
		if err != nil || len(rows) != 0 {
			t.Fatalf("unqualified deleting rows = %+v, %v; want none while the desired copy is present", rows, err)
		}
	})

	t.Run("revert re-evaluates when the desired copy recovers after listing", func(t *testing.T) {
		pool := testutil.SetupDB(t)
		roots := transferTestRoots(t, "test-store", "archive")
		cfg := transferTestConfig("archive", "archive", "test-store")
		assetID, _ := placementDeletingFixture(t, pool, roots)
		setMissing(t, pool, assetID)
		media := pgstore.NewMediaInStore(pool, "test-store", mustStoragePolicy(t, cfg))
		grace, overlap := time.Now().Add(-time.Hour), time.Now()

		rows, err := media.ListUnqualifiedDeletingAssets(context.Background(), grace, overlap, 10)
		if err != nil || len(rows) != 1 {
			t.Fatalf("unqualified deleting rows = %+v, %v; want the placement copy", rows, err)
		}
		testutil.MustExec(t, pool, "clearing missing_media_assets", `DELETE FROM missing_media_assets`)
		reverted, err := media.RevertToActive(context.Background(), rows[0].ID, grace, overlap)
		testutil.RequireNoError(t, err, "RevertToActive")
		if reverted {
			t.Error("RevertToActive returned true although the desired copy is present again")
		}
		if got := copyStateIn(t, pool, assetID, "test-store"); got != "deleting" {
			t.Errorf("copy state after a revert that no longer applies = %q, want deleting", got)
		}
	})
}

// TestStorageTransferPolicyRoundTripConverges は規則を A→B→A と切り替えても、各段で
// active・実体ありのコピーが 1 つ以上残り、最後は desired の置き場だけに収束することを確かめる。
func TestStorageTransferPolicyRoundTripConverges(t *testing.T) {
	t.Parallel()
	pool := testutil.SetupDB(t)
	roots := transferTestRoots(t, "test-store", "archive")
	relPath := "sites/default/roundtrip/source.ts"
	recordingID := dbtest.Recording(t, pool)
	assetID := seedOriginalAsset(t, pool, roots["test-store"], recordingID, relPath, []byte("round trip bytes"))
	assertPresent := func(t *testing.T, step string) {
		t.Helper()
		rows, err := pool.Query(context.Background(), `SELECT store, rel_path FROM media_asset_copies WHERE media_asset_id = $1 AND state = 'active'`, assetID)
		testutil.RequireNoError(t, err, "pool.Query")
		defer rows.Close()
		present := 0
		for rows.Next() {
			var storeName string
			var path string
			testutil.RequireNoError(t, rows.Scan(&storeName, &path), "rows.Scan")
			if fileExists(filepath.Join(roots[storeName], filepath.FromSlash(path))) {
				present++
			}
		}
		if present == 0 {
			t.Fatalf("%s: no active copy with a file remains", step)
		}
	}
	for i, desired := range []string{"archive", "test-store", "archive"} {
		cfg := transferTestConfig(desired, "archive", "test-store")
		media := pgstore.NewMediaInStore(pool, "test-store", mustStoragePolicy(t, cfg))
		fingerprint, err := cfg.PolicyFingerprint()
		testutil.RequireNoError(t, err, "cfg.PolicyFingerprint")
		transfer := StorageTransferWorker{Storage: media, Config: cfg, Roots: roots, ObjectStores: transferTestObjectStores(t, roots), ScratchDir: t.TempDir()}
		deleters := []*DeleteReconcileWorker{
			placementDeleteWorker(t, pool, cfg, roots, "test-store"), placementDeleteWorker(t, pool, cfg, roots, "archive"),
		}
		for pass := 0; pass < 3; pass++ {
			step := "stage " + desired
			for _, deleter := range deleters {
				if err := deleter.Work(context.Background(), jobs.DeleteReconcileArgs{}); err != nil {
					t.Fatalf("%s pass %d (round %d): delete reconcile: %v", step, pass, i, err)
				}
				assertPresent(t, step+" after delete reconcile")
			}
			if err := transfer.Work(context.Background(), jobs.StorageTransferArgs{MediaAssetID: assetID, Store: desired, PolicyFingerprint: fingerprint}); err != nil {
				t.Fatalf("%s pass %d (round %d): transfer: %v", step, pass, i, err)
			}
			assertPresent(t, step+" after transfer")
		}
		var stores []string
		rows, err := pool.Query(context.Background(), `SELECT store, rel_path FROM media_asset_copies WHERE media_asset_id = $1 AND state <> 'deleted' ORDER BY store`, assetID)
		testutil.RequireNoError(t, err, "pool.Query")
		for rows.Next() {
			var storeName string
			var path string
			testutil.RequireNoError(t, rows.Scan(&storeName, &path), "rows.Scan")
			stores = append(stores, storeName)
			if !fileExists(filepath.Join(roots[storeName], filepath.FromSlash(path))) {
				t.Errorf("round %d: active copy %q in %s has no file", i, path, storeName)
			}
		}
		rows.Close()
		if len(stores) != 1 || stores[0] != desired {
			t.Fatalf("round %d: surviving copies = %v, want only %q", i, stores, desired)
		}
		if i == 1 {
			var returnedRelPath string
			testutil.RequireNoError(t, pool.QueryRow(context.Background(), `SELECT rel_path FROM media_asset_copies WHERE media_asset_id = $1 AND store = 'test-store' AND state <> 'deleted'`, assetID).Scan(&returnedRelPath), "reading returned A copy path")
			if returnedRelPath == relPath {
				t.Fatalf("A→B→A reused tombstoned path %q", relPath)
			}
			var oldPathState string
			testutil.RequireNoError(t, pool.QueryRow(context.Background(), `SELECT state FROM media_asset_copies WHERE media_asset_id = $1 AND store = 'test-store' AND rel_path = $2`, assetID, relPath).Scan(&oldPathState), "reading previous A path state")
			if oldPathState != "deleted" {
				t.Fatalf("previous A path state = %q, want deleted tombstone", oldPathState)
			}
		}
	}
}

func TestCompleteMediaAssetTransferRejectsChangedSHA(t *testing.T) {
	t.Parallel()
	pool := testutil.SetupDB(t)
	roots := transferTestRoots(t, "test-store", "archive")
	assetID := transferTestOriginal(t, pool, roots["test-store"], []byte("sha guarded bytes"))
	cfg := transferTestConfig("archive", "archive", "test-store")
	media := pgstore.NewMediaInStore(pool, "test-store", mustStoragePolicy(t, cfg))
	transfer, ok, err := media.PrepareMediaAssetTransfer(context.Background(), assetID, "archive", cfg.FSStoreNames(), cfg.FSStoreNames(), cfg.FSStoreNames(), store.MediaAssetTransferAttemptLimit)
	if err != nil || !ok {
		t.Fatalf("PrepareMediaAssetTransfer = (%+v, %t, %v)", transfer, ok, err)
	}
	recorded := []byte("0123456789abcdef0123456789abcdef")
	observed := []byte("fedcba9876543210fedcba9876543210")
	testutil.MustExec(t, pool, "recording the expected sha256", `UPDATE media_assets SET sha256 = $1 WHERE id = $2`, recorded, assetID)

	active, outcome, err := media.CompleteMediaAssetTransfer(context.Background(), transfer, "archive", observed)
	testutil.RequireNoError(t, err, "CompleteMediaAssetTransfer")
	if active || outcome != "sha_mismatch" {
		t.Errorf("CompleteMediaAssetTransfer = (active=%t, %q), want (false, sha_mismatch)", active, outcome)
	}
	var sha []byte
	testutil.RequireNoError(t, pool.QueryRow(context.Background(), `SELECT sha256 FROM media_assets WHERE id = $1`, assetID).Scan(&sha), "pool.QueryRow")
	if string(sha) != string(recorded) {
		t.Errorf("media_assets.sha256 = %x, want the recorded %x kept", sha, recorded)
	}
	if got := copyStateIn(t, pool, assetID, "archive"); got != "pending" {
		t.Errorf("destination copy state = %q, want pending", got)
	}
	if _, ok := transferMarkerAt(t, pool); ok {
		t.Error("storage transfer marker written for a rejected completion, want no write")
	}
}

// TestStorageTransferCorruptRetirementSerializesWithUntilEncoded は、破損した派生コピーの退役と
// until_encoded の原本削除が、同じ録画の行ロックで直列化されることを確かめる。
// 派生物の desired の置き場を test-store にして、どちらが先でも他方の資格が消える構成にしてある。
// 順序は advisory lock で決める。先に動く側の deleting への遷移を、テストが持つ lock の解放まで
// トリガで止め、止まったのを pg_locks で確かめてから後の側を起動する。
func TestStorageTransferCorruptRetirementSerializesWithUntilEncoded(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name         string
		corruptFirst bool
	}{
		{name: "until_encoded stalls before commit", corruptFirst: false},
		{name: "corrupt retirement stalls before commit", corruptFirst: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			const gateKey = 7771
			pool := testutil.SetupDB(t)
			ctx := context.Background()
			roots := transferTestRoots(t, "test-store")
			recordingID := dbtest.Recording(t, pool)
			originalID := seedOriginalAsset(t, pool, roots["test-store"], recordingID, "sites/default/serialize/original.ts", []byte("original"))
			profile := "web"
			seedEncodedOrThumbnailAsset(t, pool, roots["test-store"], recordingID, store.AssetKindEncoded, &profile, "sites/default/serialize/encoded.mp4", []byte("encoded"))
			thumbnailID := seedEncodedOrThumbnailAsset(t, pool, roots["test-store"], recordingID, store.AssetKindThumbnail, nil, "sites/default/serialize/thumbnail.jpg", []byte("thumbnail"))
			seedSeekTilesAsset(t, pool, roots["test-store"], recordingID, "sites/default/serialize/tiles.jpg")
			markRecordingUntilEncoded(t, pool, recordingID, []string{profile})
			var eligible bool
			if err := pool.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM until_encoded_deletable_originals('test-store') WHERE asset_id = $1)`, originalID).Scan(&eligible); err != nil || !eligible {
				t.Fatalf("until_encoded fixture eligibility = %t, %v; want true", eligible, err)
			}
			originalCopyID := transferTestCopyID(t, pool, originalID, "test-store")
			thumbnailCopyID := transferTestCopyID(t, pool, thumbnailID, "test-store")
			gatedCopyID := originalCopyID
			if tc.corruptFirst {
				gatedCopyID = thumbnailCopyID
			}

			testutil.MustExec(t, pool, "creating gate trigger function", fmt.Sprintf(`
CREATE FUNCTION public.gate_storage_copy_delete_for_test() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF OLD.state IS DISTINCT FROM NEW.state AND NEW.state = 'deleting' AND NEW.id = %d THEN
        PERFORM pg_advisory_lock(%d);
        PERFORM pg_advisory_unlock(%d);
    END IF;
    RETURN NEW;
END
$$`, gatedCopyID, gateKey, gateKey))
			testutil.MustExec(t, pool, "creating gate trigger", `
CREATE TRIGGER gate_storage_copy_delete_for_test
BEFORE UPDATE OF state ON media_asset_copies
FOR EACH ROW EXECUTE FUNCTION public.gate_storage_copy_delete_for_test()`)
			t.Cleanup(func() {
				_, _ = pool.Exec(ctx, `DROP TRIGGER IF EXISTS gate_storage_copy_delete_for_test ON media_asset_copies`)
				_, _ = pool.Exec(ctx, `DROP FUNCTION IF EXISTS public.gate_storage_copy_delete_for_test()`)
			})

			gate, err := pool.Acquire(ctx)
			testutil.RequireNoError(t, err, "pool.Acquire")
			if _, err := gate.Exec(ctx, `SELECT pg_advisory_lock($1)`, int64(gateKey)); err != nil {
				t.Fatal(err)
			}
			released := false
			release := func() {
				if released {
					return
				}
				released = true
				if _, err := gate.Exec(ctx, `SELECT pg_advisory_unlock($1)`, int64(gateKey)); err != nil {
					t.Errorf("releasing gate lock: %v", err)
				}
				gate.Release()
			}
			defer release()

			media := pgstore.NewMediaInStore(pool, "test-store", mustStoragePolicy(t, transferTestConfig("test-store", "test-store")))
			type result struct {
				marked bool
				err    error
			}
			corrupt := make(chan result, 1)
			untilEncoded := make(chan result, 1)
			runCorrupt := func() {
				go func() {
					marked, err := media.MarkMediaAssetCopyCorrupt(ctx, recordingID, thumbnailID, thumbnailCopyID, "test-store")
					corrupt <- result{marked, err}
				}()
			}
			runUntilEncoded := func() {
				go func() {
					marked, err := media.MarkUntilEncodedDeleting(ctx, recordingID, originalID, originalCopyID)
					untilEncoded <- result{marked, err}
				}()
			}
			if tc.corruptFirst {
				runCorrupt()
			} else {
				runUntilEncoded()
			}
			deadline := time.Now().Add(10 * time.Second)
			for {
				var waiting int
				testutil.RequireNoError(t, pool.QueryRow(ctx, `SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND objid = $1`, int64(gateKey)).Scan(&waiting), "pool.QueryRow")
				if waiting == 1 {
					break
				}
				if time.Now().After(deadline) {
					t.Fatal("the first transaction never reached the gate")
				}
				time.Sleep(10 * time.Millisecond)
			}
			if tc.corruptFirst {
				runUntilEncoded()
			} else {
				runCorrupt()
			}
			// 後の側が先の側を追い越せるなら、この間に commit まで進む。
			time.Sleep(500 * time.Millisecond)
			release()

			markedCount := 0
			for _, ch := range []chan result{corrupt, untilEncoded} {
				got := <-ch
				if got.err != nil {
					t.Fatalf("marking copies deleting: %v", got.err)
				}
				if got.marked {
					markedCount++
				}
			}
			if markedCount != 1 {
				t.Fatalf("copies marked deleting by the corrupt retirement and the until_encoded deletion = %d, want exactly one", markedCount)
			}
		})
	}
}
