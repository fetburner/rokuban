package worker

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/fetburner/rokuban/internal/config"
	"github.com/fetburner/rokuban/internal/jobs"
	"github.com/fetburner/rokuban/internal/mediapath"
	"github.com/fetburner/rokuban/internal/store"
)

type cleanupRegistrationBreakers struct {
	store.Breakers
	threshold int
	total     int
}

func (b *cleanupRegistrationBreakers) IsTripped(context.Context, string, string) (bool, error) {
	return false, nil
}

func (b *cleanupRegistrationBreakers) Trip(_ context.Context, _, _ string, threshold int, sample store.BreakerSample) (time.Time, error) {
	b.threshold, b.total = threshold, sample.Total
	return time.Now(), nil
}

type cleanupRegistrationMediaDelete struct {
	store.MediaDelete
	trashCutoff   time.Time
	overlapCutoff time.Time
}

func (s *cleanupRegistrationMediaDelete) ListUnqualifiedDeletingAssets(_ context.Context, trash, overlap time.Time, _ int32) ([]store.MediaDeleteRevertCandidate, error) {
	s.trashCutoff, s.overlapCutoff = trash, overlap
	return nil, nil
}

func (s *cleanupRegistrationMediaDelete) ListPendingDeleteAssets(_ context.Context, trash, overlap time.Time, _ int32) ([]store.MediaDeleteAsset, error) {
	s.trashCutoff, s.overlapCutoff = trash, overlap
	return nil, nil
}

func (s *cleanupRegistrationMediaDelete) ListTrashAssetsToDelete(_ context.Context, trash time.Time, _ int32) ([]store.MediaDeleteAsset, error) {
	s.trashCutoff = trash
	assets := make([]store.MediaDeleteAsset, 101)
	for i := range assets {
		assets[i].ID = int64(i + 1)
	}
	return assets, nil
}

func (*cleanupRegistrationMediaDelete) ListUntilEncodedOriginalsToDelete(context.Context, int32) ([]store.MediaDeleteAsset, error) {
	return nil, nil
}

func (*cleanupRegistrationMediaDelete) ListRemovedEncodedAssetsToDelete(context.Context, int32) ([]store.MediaDeleteAsset, error) {
	return nil, nil
}

func (s *cleanupRegistrationMediaDelete) ListOldGenerationMediaAssetCopiesToDelete(_ context.Context, overlap time.Time, _ int32) ([]store.MediaDeleteAsset, error) {
	s.overlapCutoff = overlap
	return nil, nil
}

type cleanupRegistrationStorage struct {
	store.StorageObservation
	upsertedOrphans []string
	orphanAges      []time.Duration
	missingAges     []time.Duration
}

func (*cleanupRegistrationStorage) ListAllMediaAssetRelPaths(context.Context) ([]string, error) {
	return nil, nil
}

func (s *cleanupRegistrationStorage) UpsertOrphanFile(_ context.Context, relPath string) error {
	s.upsertedOrphans = append(s.upsertedOrphans, relPath)
	return nil
}

func (*cleanupRegistrationStorage) ListAllOrphanFiles(context.Context) ([]store.OrphanFile, error) {
	return nil, nil
}

func (*cleanupRegistrationStorage) ListActiveMediaAssets(context.Context) ([]store.ActiveMediaAsset, error) {
	return nil, nil
}

func (s *cleanupRegistrationStorage) ListAgedOrphanFiles(_ context.Context, age time.Duration) ([]string, error) {
	s.orphanAges = append(s.orphanAges, age)
	return nil, nil
}

func (s *cleanupRegistrationStorage) ListAgedMissingMediaAssets(_ context.Context, age time.Duration) ([]store.AgedMissingMediaAsset, error) {
	s.missingAges = append(s.missingAges, age)
	return nil, nil
}

func TestRegistrationPassesCleanupConfigAndSeparateTransferOverlapToDeleteWorker(t *testing.T) {
	t.Parallel()
	root := t.TempDir()
	mount := testMountedStore("tokyo", root)
	if err := mediapath.WriteStoreMarker(root, mount.Name); err != nil {
		t.Fatalf("writing store marker: %v", err)
	}
	orphanRel := "unfinished.ingest.tmp"
	orphanPath := filepath.Join(root, filepath.FromSlash(orphanRel))
	if err := os.WriteFile(orphanPath, []byte("partial"), 0o600); err != nil {
		t.Fatalf("writing orphan fixture: %v", err)
	}
	old := time.Now().Add(-time.Hour)
	if err := os.Chtimes(orphanPath, old, old); err != nil {
		t.Fatalf("aging orphan fixture: %v", err)
	}

	cleanup := config.CleanupConfig{
		TrashRetention: 3 * time.Hour, OrphanMTimeGrace: 30 * time.Minute,
		OrphanAge: 4 * time.Hour, MaxDeletesPerPass: 1, MissingAssetAge: 5 * time.Hour,
	}
	const overlap = 13 * time.Hour
	mediaDelete := &cleanupRegistrationMediaDelete{}
	storage := &cleanupRegistrationStorage{}
	breakers := &cleanupRegistrationBreakers{}
	registry := NewWorkers(&RegistrationConfig{
		Breakers: breakers, Cleanup: cleanup, TransferOverlap: overlap,
		StoreWorkers: []*StoreWorkerConfig{
			{
				Mount: mount, StorageObservation: storage,
				DeleteReconcile: store.DeleteReconcileStores{MediaDelete: mediaDelete},
			},
		},
	})
	if err := registry.Work(context.Background(), jobs.DeleteReconcileArgs{Store: mount.Name}); err != nil {
		t.Fatalf("delete reconcile Work(): %v", err)
	}
	if breakers.threshold != cleanup.MaxDeletesPerPass || breakers.total != 101 {
		t.Fatalf("registered delete breaker = threshold %d total %d, want configured threshold %d and 101 candidates", breakers.threshold, breakers.total, cleanup.MaxDeletesPerPass)
	}
	if len(storage.upsertedOrphans) != 1 || storage.upsertedOrphans[0] != orphanRel {
		t.Fatalf("orphan candidates = %v, want the file older than configured mtime grace %q", storage.upsertedOrphans, orphanRel)
	}
	assertCutoff := func(name string, cutoff time.Time, want time.Duration) {
		t.Helper()
		if got := time.Since(cutoff); got < want-time.Minute || got > want+time.Minute {
			t.Errorf("%s cutoff age = %s, want about %s", name, got, want)
		}
	}
	assertCutoff("trash retention", mediaDelete.trashCutoff, cleanup.TrashRetention)
	assertCutoff("transfer overlap", mediaDelete.overlapCutoff, overlap)
	for _, age := range storage.orphanAges {
		if age != cleanup.OrphanAge {
			t.Errorf("orphan report age = %s, want %s", age, cleanup.OrphanAge)
		}
	}
	if len(storage.orphanAges) == 0 {
		t.Fatal("delete worker did not pass orphan age to storage audit")
	}
	for _, age := range storage.missingAges {
		if age != cleanup.MissingAssetAge {
			t.Errorf("missing-asset report age = %s, want %s", age, cleanup.MissingAssetAge)
		}
	}
	if len(storage.missingAges) == 0 {
		t.Fatal("delete worker did not pass missing-asset age to storage audit")
	}
}

func (*cleanupRegistrationMediaDelete) ListObsoleteSubtitleAssetsToDelete(context.Context, int32) ([]store.MediaDeleteAsset, error) {
	return nil, nil
}

func (*cleanupRegistrationMediaDelete) ListSubtitleBackfillItems(context.Context, int64, int32) ([]store.SubtitleBackfillItem, error) {
	return nil, nil
}

func (*cleanupRegistrationMediaDelete) CompleteSubtitleBackfill(context.Context, store.SubtitleBackfillItem, *store.BackfilledSubtitle) (bool, error) {
	return false, nil
}
