package storagemaint

import (
	"testing"
	"time"

	"github.com/fetburner/rokuban/internal/config"
)

func TestDeleteSettingsPreservesCleanupValuesAndTransferOverlap(t *testing.T) {
	cleanup := config.CleanupConfig{
		TrashRetention: 19 * time.Hour, OrphanMTimeGrace: 7 * time.Minute,
		OrphanAge: 11 * time.Hour, MaxDeletesPerPass: 37, MissingAssetAge: 5 * time.Hour,
	}
	worker := &DeleteReconcileWorker{Cleanup: cleanup, TransferOverlap: 13 * time.Hour}
	want := deleteSettings{
		trashRetention: 19 * time.Hour, orphanMTimeGrace: 7 * time.Minute,
		orphanAge: 11 * time.Hour, maxPerPass: 37, missingAssetAge: 5 * time.Hour,
		transferOverlap: 13 * time.Hour,
	}
	if got := worker.settings(); got != want {
		t.Fatalf("settings() = %+v, want %+v", got, want)
	}
	if worker.Cleanup != cleanup || worker.TransferOverlap != 13*time.Hour {
		t.Fatalf("worker config mutated during settings resolution: Cleanup=%+v TransferOverlap=%s", worker.Cleanup, worker.TransferOverlap)
	}
}

func TestDeleteSettingsRetainsZeroValueDefaults(t *testing.T) {
	want := deleteSettings{
		trashRetention: defaultTrashRetention, orphanMTimeGrace: defaultOrphanMTimeGrace,
		orphanAge: defaultOrphanAge, maxPerPass: defaultDeleteReconcileMaxPerPass,
		missingAssetAge: config.DefaultMissingAssetAge, transferOverlap: config.DefaultTransferOverlap,
	}
	if got := (&DeleteReconcileWorker{}).settings(); got != want {
		t.Fatalf("zero-value settings() = %+v, want defaults %+v", got, want)
	}
}
