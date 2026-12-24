package db

import (
	"context"
	"errors"
	"fmt"
	"reflect"
	"testing"

	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/pressly/goose/v3"

	"github.com/fetburner/rokuban/internal/db/dbtest"
)

// migrateDownTo は version まで戻す。最新から数えて Down を繰り返す形にしないのは、
// migration を足すたびに戻り先がずれ、別の版を検査するテストになるからである。
func migrateDownTo(t *testing.T, dbURL string, version int64) {
	t.Helper()
	if err := runGooseMigration(context.Background(), dbURL, func(ctx context.Context, p *goose.Provider) error {
		_, err := p.DownTo(ctx, version)
		return err
	}); err != nil {
		t.Fatalf("migrating down to version %d: %v", version, err)
	}
}

func migrateUpTo(t *testing.T, dbURL string, version int64) {
	t.Helper()
	if err := runGooseMigration(context.Background(), dbURL, func(ctx context.Context, p *goose.Provider) error {
		_, err := p.UpTo(ctx, version)
		return err
	}); err != nil {
		t.Fatalf("migrating up to version %d: %v", version, err)
	}
}

func TestTSScanMigrationBackfillsOnlyOriginalsWithDropStats(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dbURL := testDatabaseURL(t)
	if err := MigrateUp(ctx, dbURL); err != nil {
		t.Fatalf("migrating to latest before setup: %v", err)
	}
	migrateDownTo(t, dbURL, 23) // TS 計測記録の表（00024）より前
	t.Cleanup(func() {
		if err := MigrateUp(context.Background(), dbURL); err != nil {
			t.Errorf("restoring latest schema: %v", err)
		}
	})

	pool, err := pgxpool.New(ctx, dbURL)
	if err != nil {
		t.Fatalf("opening test database: %v", err)
	}
	defer pool.Close()

	createRecording := func(eventID int32) int64 {
		t.Helper()
		return dbtest.Recording(t, pool, func(params *dbtest.RecordingParams) {
			params.NetworkID = 32736
			params.ServiceID = 1024
			params.EventID = eventID
			params.ServiceName = "migration test"
			params.Title = "migration test"
			params.ProgramDurationMs = 60_000
		})
	}
	createAsset := func(recordingID int64, kind string, profile *string, size int64) int64 {
		t.Helper()
		switch kind {
		case "original":
			return createPre24MediaAsset(t, pool, recordingID, kind, nil, fmt.Sprintf("migration-test/%d", recordingID), size)
		case "encoded":
			if profile == nil {
				t.Fatal("encoded migration fixture requires a profile")
			}
			return createPre24MediaAsset(t, pool, recordingID, kind, profile, fmt.Sprintf("migration-test/%d", recordingID), size)
		default:
			t.Fatalf("unsupported media asset kind %q", kind)
			return 0
		}
	}
	addDropStat := func(assetID int64) {
		t.Helper()
		if _, err := pool.Exec(ctx, `
			INSERT INTO drop_stats (media_asset_id, pid, packets, drops, errors, scrambled)
			VALUES ($1, 256, 1, 0, 0, 0)`, assetID); err != nil {
			t.Fatalf("creating drop_stats: %v", err)
		}
	}

	withStatsID := createAsset(createRecording(23001), "original", nil, 42)
	addDropStat(withStatsID)
	withoutStatsID := createAsset(createRecording(23002), "original", nil, 84)
	profile := "mobile"
	encodedID := createAsset(createRecording(23003), "encoded", &profile, 126)
	addDropStat(encodedID)

	migrateUpTo(t, dbURL, 39)
	if err := adoptLegacyMediaAssetsForTest(ctx, pool); err != nil {
		t.Fatalf("creating media asset copies before dropping media_assets.rel_path: %v", err)
	}
	if err := MigrateUp(ctx, dbURL); err != nil {
		t.Fatalf("applying TS scan and media asset copy migrations: %v", err)
	}
	rows, err := pool.Query(ctx, `
		SELECT media_asset_id, scanned_size_bytes
		FROM media_asset_inspections WHERE inspector = 'ts' ORDER BY media_asset_id`)
	if err != nil {
		t.Fatalf("querying backfilled scan records: %v", err)
	}
	got := map[int64]int64{}
	for rows.Next() {
		var assetID, size int64
		if err := rows.Scan(&assetID, &size); err != nil {
			rows.Close()
			t.Fatalf("scanning backfilled scan record: %v", err)
		}
		got[assetID] = size
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		t.Fatalf("iterating backfilled scan records: %v", err)
	}
	rows.Close()
	want := map[int64]int64{withStatsID: 42}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("backfilled scan records = %v, want %v (only originals with drop_stats)", got, want)
	}
	if withoutStatsID == withStatsID || encodedID == withStatsID {
		t.Fatal("test fixtures unexpectedly share an asset ID")
	}
}

func TestUntilEncodedMigrationBackfillsMissingOriginalScanMarkers(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dbURL := testDatabaseURL(t)
	if err := MigrateUp(ctx, dbURL); err != nil {
		t.Fatalf("migrating to latest before setup: %v", err)
	}
	migrateDownTo(t, dbURL, 24) // until_encoded が計測を要求する移行（00025）より前
	t.Cleanup(func() {
		if err := MigrateUp(context.Background(), dbURL); err != nil {
			t.Errorf("restoring latest schema: %v", err)
		}
	})

	pool, err := pgxpool.New(ctx, dbURL)
	if err != nil {
		t.Fatalf("opening test database: %v", err)
	}
	defer pool.Close()

	createRecording := func(eventID int32) int64 {
		t.Helper()
		return dbtest.Recording(t, pool, func(params *dbtest.RecordingParams) {
			params.NetworkID = 32736
			params.ServiceID = 1024
			params.EventID = eventID
			params.ServiceName = "migration test"
			params.Title = "migration test"
			params.ProgramDurationMs = 60_000
		})
	}
	createOriginal := func(recordingID int64, size int64) int64 {
		t.Helper()
		return createPre24MediaAsset(t, pool, recordingID, "original", nil, fmt.Sprintf("retention-migration-test/%d", recordingID), size)
	}
	addDropStat := func(assetID int64) {
		t.Helper()
		if _, err := pool.Exec(ctx, `
			INSERT INTO drop_stats (media_asset_id, pid, packets, drops, errors, scrambled)
			VALUES ($1, 256, 1, 0, 0, 0)`, assetID); err != nil {
			t.Fatalf("creating drop_stats: %v", err)
		}
	}

	missingMarkerID := createOriginal(createRecording(23101), 42)
	addDropStat(missingMarkerID)
	noStatsID := createOriginal(createRecording(23102), 84)
	withExistingMarkerID := createOriginal(createRecording(23103), 126)
	addDropStat(withExistingMarkerID)
	if _, err := pool.Exec(ctx, `
		INSERT INTO media_asset_ts_scans (media_asset_id, scanned_size_bytes)
		VALUES ($1, 120)`, withExistingMarkerID); err != nil {
		t.Fatalf("creating existing scan marker: %v", err)
	}
	profile := "mobile"
	encodedID := createPre24MediaAsset(t, pool, createRecording(23104), "encoded", &profile, "retention-migration-test/encoded", 21)
	addDropStat(encodedID)

	migrateUpTo(t, dbURL, 39)
	if err := adoptLegacyMediaAssetsForTest(ctx, pool); err != nil {
		t.Fatalf("creating media asset copies before dropping media_assets.rel_path: %v", err)
	}
	if err := MigrateUp(ctx, dbURL); err != nil {
		t.Fatalf("applying original-retention and media asset copy migrations: %v", err)
	}
	rows, err := pool.Query(ctx, `
		SELECT media_asset_id, scanned_size_bytes
		FROM media_asset_inspections
		WHERE inspector = 'ts' AND media_asset_id = ANY($1::bigint[])
		ORDER BY media_asset_id`, []int64{missingMarkerID, noStatsID, withExistingMarkerID, encodedID})
	if err != nil {
		t.Fatalf("querying scan markers after migration: %v", err)
	}
	got := map[int64]int64{}
	for rows.Next() {
		var assetID, size int64
		if err := rows.Scan(&assetID, &size); err != nil {
			rows.Close()
			t.Fatalf("scanning marker: %v", err)
		}
		got[assetID] = size
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		t.Fatalf("iterating markers: %v", err)
	}
	rows.Close()
	want := map[int64]int64{missingMarkerID: 42, withExistingMarkerID: 120}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("scan markers = %v, want %v (only missing originals with existing drop_stats are backfilled)", got, want)
	}
}

// TestInspectionRequiresAnInspectorVersion は、版を書かない検査の完了が拒まれることを
// 固定する。既定値があると、書き忘れた INSERT が黙って古い版の完了になる。
func TestInspectionRequiresAnInspectorVersion(t *testing.T) {
	t.Parallel()
	pool := setupTestDB(t)
	assetID := dbtest.MediaAsset(t, pool, dbtest.Recording(t, pool))

	_, err := pool.Exec(context.Background(), `
INSERT INTO media_asset_inspections (media_asset_id, inspector, scanned_size_bytes)
VALUES ($1, 'ts', 1)`, assetID)

	var pgErr *pgconn.PgError
	if !errors.As(err, &pgErr) || pgErr.Code != "23502" || pgErr.ColumnName != "inspector_version" {
		t.Fatalf("inserting without inspector_version: err = %v, want a not-null violation of inspector_version", err)
	}
}

func createPre24MediaAsset(t *testing.T, pool *pgxpool.Pool, recordingID int64, kind string, profile *string, relPath string, sizeBytes int64) int64 {
	t.Helper()
	var id int64
	err := pool.QueryRow(context.Background(), `
INSERT INTO media_assets (recording_id, kind, profile, rel_path, size_bytes)
VALUES ($1, $2, $3, $4, $5)
RETURNING id`, recordingID, kind, profile, relPath, sizeBytes).Scan(&id)
	if err != nil {
		t.Fatalf("creating pre-24 media asset: %v", err)
	}
	return id
}

func adoptLegacyMediaAssetsForTest(ctx context.Context, pool *pgxpool.Pool) error {
	_, err := pool.Exec(ctx, `
INSERT INTO media_asset_copies (media_asset_id, store, rel_path, state, created_at, deleted_at)
SELECT id, 'migration-test', rel_path, state, created_at, deleted_at
FROM media_assets`)
	return err
}

// adoptLegacyMediaAssetsWithGenerationsForTest はコピー表に世代の列がある版（42 以降）で、
// 各論理資産のコピーを 1 つずつ作る。世代は original が 0、派生物は論理資産の derived_generation である。
func adoptLegacyMediaAssetsWithGenerationsForTest(ctx context.Context, pool *pgxpool.Pool) error {
	_, err := pool.Exec(ctx, `
INSERT INTO media_asset_copies (media_asset_id, store, rel_path, generation, state, created_at, deleted_at)
SELECT id, 'migration-test', rel_path, COALESCE(derived_generation, 0), state, created_at, deleted_at
FROM media_assets`)
	return err
}

// TestOriginalInspectionsMigrationKeepsTSCompletions は、00083 の TS 計測記録が
// 00084 で inspector = 'ts' の検査の完了として残り、現在の内容に一致する行だけが
// 削除可否の述語に現れることを固定する。サイズや内容のリビジョンが古い行は現れない。
func TestOriginalInspectionsMigrationKeepsTSCompletions(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dbURL := testDatabaseURL(t)
	if err := MigrateUp(ctx, dbURL); err != nil {
		t.Fatalf("migrating to latest before setup: %v", err)
	}
	migrateDownTo(t, dbURL, 83)
	t.Cleanup(func() {
		if err := MigrateUp(context.Background(), dbURL); err != nil {
			t.Errorf("restoring latest schema: %v", err)
		}
	})

	pool, err := pgxpool.New(ctx, dbURL)
	if err != nil {
		t.Fatalf("opening test database: %v", err)
	}
	defer pool.Close()

	original := func(eventID int32, size int64) int64 {
		t.Helper()
		recordingID := dbtest.Recording(t, pool, func(params *dbtest.RecordingParams) {
			params.NetworkID = 32736
			params.ServiceID = 1024
			params.EventID = eventID
			params.ServiceName = "migration test"
			params.Title = "migration test"
		})
		return dbtest.MediaAsset(t, pool, recordingID, func(params *dbtest.MediaAssetParams) {
			params.RelPath = fmt.Sprintf("inspection-migration/%d", eventID)
			params.SizeBytes = size
		})
	}
	currentID := original(24001, 100)
	staleSizeID := original(24002, 200)
	staleRevisionID := original(24003, 300)
	for _, row := range []struct {
		id   int64
		size int64
	}{{currentID, 100}, {staleSizeID, 199}, {staleRevisionID, 300}} {
		if _, err := pool.Exec(ctx,
			`INSERT INTO media_asset_ts_scans (media_asset_id, scanned_size_bytes) VALUES ($1, $2)`,
			row.id, row.size); err != nil {
			t.Fatalf("inserting 00083 TS scan record for asset %d: %v", row.id, err)
		}
	}
	if _, err := pool.Exec(ctx, `UPDATE media_assets SET content_revision = content_revision + 1 WHERE id = $1`, staleRevisionID); err != nil {
		t.Fatalf("bumping content revision: %v", err)
	}

	if err := MigrateUp(ctx, dbURL); err != nil {
		t.Fatalf("applying 00084: %v", err)
	}

	inspectors := map[int64]string{}
	rows, err := pool.Query(ctx, `SELECT media_asset_id, inspector FROM media_asset_inspections WHERE media_asset_id = ANY($1::bigint[])`,
		[]int64{currentID, staleSizeID, staleRevisionID})
	if err != nil {
		t.Fatalf("querying inspections: %v", err)
	}
	for rows.Next() {
		var id int64
		var inspector string
		if err := rows.Scan(&id, &inspector); err != nil {
			t.Fatal(err)
		}
		inspectors[id] = inspector
	}
	rows.Close()
	want := map[int64]string{currentID: "ts", staleSizeID: "ts", staleRevisionID: "ts"}
	if !reflect.DeepEqual(inspectors, want) {
		t.Fatalf("inspections after migration = %v, want %v", inspectors, want)
	}

	// 版 2 より前の完了は drop summary（current_ts_scanned_originals）には残るが、
	// 削除可否の current_inspected_originals には入らない（読み直しを待つ）。
	for view, wantIDs := range map[string][]int64{"current_inspected_originals": nil, "current_ts_scanned_originals": {currentID}} {
		var got []int64
		viewRows, err := pool.Query(ctx, `SELECT media_asset_id FROM `+view+` WHERE media_asset_id = ANY($1::bigint[]) ORDER BY media_asset_id`,
			[]int64{currentID, staleSizeID, staleRevisionID})
		if err != nil {
			t.Fatalf("querying %s: %v", view, err)
		}
		for viewRows.Next() {
			var id int64
			if err := viewRows.Scan(&id); err != nil {
				t.Fatal(err)
			}
			got = append(got, id)
		}
		viewRows.Close()
		if !reflect.DeepEqual(got, wantIDs) {
			t.Errorf("%s = %v, want %v", view, got, wantIDs)
		}
	}

	var oldName *string
	if err := pool.QueryRow(ctx, `SELECT to_regclass('media_asset_ts_scans')::text`).Scan(&oldName); err != nil {
		t.Fatal(err)
	}
	if oldName != nil {
		t.Errorf("media_asset_ts_scans still exists after migration: %s", *oldName)
	}
}
