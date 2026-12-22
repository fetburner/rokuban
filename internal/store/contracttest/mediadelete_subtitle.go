package contracttest

import (
	"context"
	"errors"
	"slices"
	"testing"
	"time"

	"github.com/fetburner/rokuban/internal/store"
)

// queuedEncoded は encoded を 1 件持つ録画を作り、そのコピーを字幕の取り込み queue に積んで返す。
func queuedEncoded(t *testing.T, f MediaDeleteFixture) (recordingID, encodedID, copyID int64) {
	t.Helper()
	recordingID, _ = f.NewOriginal(t)
	encodedID = f.NewRetainedEncoded(t, recordingID)
	copyID = f.CopyID(t, encodedID)
	f.QueueSubtitleBackfill(t, copyID)
	return recordingID, encodedID, copyID
}

func onlyBackfillItem(t *testing.T, f MediaDeleteFixture, copyID int64) store.SubtitleBackfillItem {
	t.Helper()
	items, err := f.Store.ListSubtitleBackfillItems(context.Background(), 0, 100)
	if err != nil {
		t.Fatalf("ListSubtitleBackfillItems: %v", err)
	}
	if len(items) != 1 || items[0].CopyID != copyID {
		t.Fatalf("backfill items = %+v, want one for copy %d", items, copyID)
	}
	return items[0]
}

func obsoleteSubtitles(t *testing.T, f MediaDeleteFixture) []store.MediaDeleteAsset {
	t.Helper()
	rows, err := f.Store.ListObsoleteSubtitleAssetsToDelete(context.Background(), 100)
	if err != nil {
		t.Fatalf("ListObsoleteSubtitleAssetsToDelete: %v", err)
	}
	return rows
}

// registerSubtitle は item の隣の .vtt を字幕の行にする。
func registerSubtitle(t *testing.T, f MediaDeleteFixture, item store.SubtitleBackfillItem) string {
	t.Helper()
	relPath := item.RelPath + ".vtt"
	registered, err := f.Store.CompleteSubtitleBackfill(context.Background(), item, &store.BackfilledSubtitle{RelPath: relPath, SizeBytes: 8})
	if err != nil || !registered {
		t.Fatalf("CompleteSubtitleBackfill = (%t, %v), want registered", registered, err)
	}
	return relPath
}

func requireNoBackfillItems(t *testing.T, f MediaDeleteFixture) {
	t.Helper()
	items, err := f.Store.ListSubtitleBackfillItems(context.Background(), 0, 100)
	if err != nil || len(items) != 0 {
		t.Fatalf("backfill items = %+v, %v; want none", items, err)
	}
}

// runSubtitleBackfillAndObsolete は、取り込んだ字幕が配信でき、元の encoded の世代が進むと
// 配信されず削除の候補になることを検査する。
func runSubtitleBackfillAndObsolete(t *testing.T, newFixture func(*testing.T) MediaDeleteFixture) {
	f := newFixture(t)
	ctx := context.Background()
	recordingID, encodedID, copyID := queuedEncoded(t, f)
	item := onlyBackfillItem(t, f, copyID)
	if item.RecordingID != recordingID || item.State != "active" || item.Profile == "" {
		t.Fatalf("backfill item = %+v, want recording %d, active copy and a profile", item, recordingID)
	}
	relPath := registerSubtitle(t, f, item)
	requireNoBackfillItems(t, f)

	served, err := f.Serving.GetSubtitleMediaAssetForServing(ctx, recordingID, item.Profile)
	if err != nil || served.RelPath != relPath {
		t.Fatalf("served subtitle = %+v, %v; want %q", served, err, relPath)
	}
	if rows := obsoleteSubtitles(t, f); len(rows) != 0 {
		t.Fatalf("obsolete subtitles of the current generation = %+v, want none", rows)
	}

	f.AdvanceDerivedGeneration(t, encodedID)
	if _, err := f.Serving.GetSubtitleMediaAssetForServing(ctx, recordingID, item.Profile); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("subtitle of an older generation = %v, want ErrNotFound", err)
	}
	rows := obsoleteSubtitles(t, f)
	if len(rows) != 1 || rows[0].RelPath != relPath || rows[0].Kind != store.AssetKindSubtitle {
		t.Fatalf("obsolete subtitles = %+v, want %q", rows, relPath)
	}
	requireSubtitleDeletion(t, f, rows[0].ID)
}

// requireSubtitleDeletion は、古くなった字幕のコピーが deleting から戻されず、削除を終えられることを検査する。
func requireSubtitleDeletion(t *testing.T, f MediaDeleteFixture, copyID int64) {
	t.Helper()
	ctx := context.Background()
	if marked, err := f.Store.MarkDeleting(ctx, copyID, "active"); err != nil || !marked {
		t.Fatalf("MarkDeleting = (%t, %v), want marked", marked, err)
	}
	cutoff := time.Now().Add(-time.Hour)
	pending, err := f.Store.ListPendingDeleteAssets(ctx, cutoff, cutoff, 100)
	if err != nil || !slices.ContainsFunc(pending, func(a store.MediaDeleteAsset) bool { return a.ID == copyID }) {
		t.Fatalf("pending deletes = %+v, %v; want copy %d", pending, err, copyID)
	}
	if reverted, err := f.Store.RevertToActive(ctx, copyID, cutoff, cutoff); err != nil || reverted {
		t.Fatalf("RevertToActive of an obsolete subtitle = (%t, %v), want false", reverted, err)
	}
	if err := f.Store.MarkDeleted(ctx, copyID); err != nil {
		t.Fatalf("MarkDeleted: %v", err)
	}
}

// runSubtitleWithoutEncodedCopy は、encoded のコピーがすべて削除された字幕が削除の候補になることを検査する。
func runSubtitleWithoutEncodedCopy(t *testing.T, newFixture func(*testing.T) MediaDeleteFixture) {
	f := newFixture(t)
	ctx := context.Background()
	_, _, copyID := queuedEncoded(t, f)
	relPath := registerSubtitle(t, f, onlyBackfillItem(t, f, copyID))
	if marked, err := f.Store.MarkDeleting(ctx, copyID, "active"); err != nil || !marked {
		t.Fatalf("MarkDeleting encoded = (%t, %v), want marked", marked, err)
	}
	if rows := obsoleteSubtitles(t, f); len(rows) != 0 {
		t.Fatalf("obsolete subtitles while the encoded copy is deleting = %+v, want none", rows)
	}
	if err := f.Store.MarkDeleted(ctx, copyID); err != nil {
		t.Fatalf("MarkDeleted encoded: %v", err)
	}
	if rows := obsoleteSubtitles(t, f); len(rows) != 1 || rows[0].RelPath != relPath {
		t.Fatalf("obsolete subtitles = %+v, want %q", rows, relPath)
	}
}

// runSubtitleBackfillSkips は、字幕が無いときと、キーが別の行のものであるときに、
// 行を作らず queue からは消すことを検査する。
func runSubtitleBackfillSkips(t *testing.T, newFixture func(*testing.T) MediaDeleteFixture) {
	for _, taken := range []bool{false, true} {
		f := newFixture(t)
		ctx := context.Background()
		recordingID, _, copyID := queuedEncoded(t, f)
		item := onlyBackfillItem(t, f, copyID)
		var found *store.BackfilledSubtitle
		if taken {
			// encoded 自身のキーを字幕として渡し、(store, rel_path) の一意性に当てる。
			found = &store.BackfilledSubtitle{RelPath: item.RelPath, SizeBytes: 8}
		}
		registered, err := f.Store.CompleteSubtitleBackfill(ctx, item, found)
		if err != nil || registered {
			t.Fatalf("CompleteSubtitleBackfill(taken=%t) = (%t, %v), want not registered", taken, registered, err)
		}
		requireNoBackfillItems(t, f)
		if _, err := f.Serving.GetSubtitleMediaAssetForServing(ctx, recordingID, item.Profile); !errors.Is(err, store.ErrNotFound) {
			t.Fatalf("subtitle after a skipped backfill(taken=%t) = %v, want ErrNotFound", taken, err)
		}
	}
}

// runSubtitleBackfillEnqueuedByRestore は、catalog の復元が字幕の行を持たない encoded のコピーを
// 取り込みの queue に積むことを検査する。
func runSubtitleBackfillEnqueuedByRestore(t *testing.T, newFixture func(*testing.T) MediaDeleteFixture) {
	f := newFixture(t)
	ctx := context.Background()
	recordingID, _ := f.NewOriginal(t)
	copyID := f.CopyID(t, f.NewRetainedEncoded(t, recordingID))
	requireNoBackfillItems(t, f)
	document, err := f.Catalog.Export(ctx)
	if err != nil {
		t.Fatalf("Export: %v", err)
	}
	if _, err := f.Catalog.Restore(ctx, document, store.RestoreOptions{}); err != nil {
		t.Fatalf("Restore: %v", err)
	}
	onlyBackfillItem(t, f, copyID)
}
