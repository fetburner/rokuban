package tsscan

import (
	"context"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fetburner/rokuban/internal/db/dbtest"
	"github.com/fetburner/rokuban/internal/inplace"
	"github.com/fetburner/rokuban/internal/inspection"
	"github.com/fetburner/rokuban/internal/jobq"
	jobqfaketest "github.com/fetburner/rokuban/internal/jobq/jobqfake/testutil"
	"github.com/fetburner/rokuban/internal/store"
	"github.com/fetburner/rokuban/internal/store/pgstore/pgstoretest"
	"github.com/fetburner/rokuban/internal/testutil"
)

func runWorkerViaJobQFake[T jobq.Args](ctx context.Context, worker jobq.Worker[T], args T) error {
	return jobqfaketest.RunWorkerOnce(ctx, worker, args)
}

type recordingEnqueuer struct {
	args []jobq.Args
}

func (enqueuer *recordingEnqueuer) Enqueue(_ context.Context, args jobq.Args, _ ...jobq.EnqueueOpt) (jobq.Result, error) {
	enqueuer.args = append(enqueuer.args, args)
	return jobq.Result{}, nil
}

func newScanWorker(media store.TSInspection, mediaDir string) *inspection.ScanWorker[Details] {
	return &inspection.ScanWorker[Details]{
		Catalog:   media,
		Inspector: Inspector{},
		Committer: Committer{Media: media},
		MediaDir:  mediaDir,
	}
}

func seedOriginalAsset(t *testing.T, pool *pgxpool.Pool, mediaDir string, recordingID int64, relPath string, content []byte) int64 {
	t.Helper()
	full := filepath.Join(mediaDir, filepath.FromSlash(relPath))
	if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	if err := os.WriteFile(full, content, 0o644); err != nil {
		t.Fatalf("write: %v", err)
	}
	id := dbtest.MediaAsset(t, pool, recordingID, func(fixtureParams *dbtest.MediaAssetParams) {
		fixtureParams.RelPath = relPath
		fixtureParams.SizeBytes = int64(len(content))
	})

	return id
}

// pcrPacket builds a minimal TS packet carrying a PCR (90,000 ticks = 1 second).
func pcrPacket(pid, cc int, base uint64) []byte {
	pkt := make([]byte, 188)
	pkt[0] = 0x47
	pkt[1] = byte((pid >> 8) & 0x1F)
	pkt[2] = byte(pid & 0xFF)
	pkt[3] = 0x30 | byte(cc&0x0F)
	pkt[4] = 7
	pkt[5] = 0x10
	pkt[6] = byte(base >> 25)
	pkt[7] = byte(base >> 17)
	pkt[8] = byte(base >> 9)
	pkt[9] = byte(base >> 1)
	pkt[10] = byte(base<<7) | 0x7E
	return pkt
}

// TestScanWorker_SizeMismatchFailsWithoutWriting: the DB size differs from the file.
func TestScanWorker_SizeMismatchFailsWithoutWriting(t *testing.T) {
	pool := testutil.SetupDB(t)
	recordingID := dbtest.Recording(t, pool, func(fixtureParams *dbtest.RecordingParams) { fixtureParams.EventID = 12930 })
	mediaDir := t.TempDir()
	data := append(pcrPacket(0x0100, 0, 900000), pcrPacket(0x0100, 2, 990000)...)
	assetID := seedOriginalAsset(t, pool, mediaDir, recordingID, "mismatch/original.m2ts", data)
	if _, err := pool.Exec(context.Background(), `UPDATE media_assets SET size_bytes = $2 WHERE id = $1`, assetID, len(data)+1); err != nil {
		t.Fatalf("changing DB size: %v", err)
	}
	args := ScanArgs{RecordingID: recordingID}
	if err := runWorkerViaJobQFake(context.Background(), (newScanWorker(pgstoretest.Media(pool), mediaDir)), args); err == nil {
		t.Fatal("ScanWorker.Work() succeeded with DB size != file size, want error")
	}
	stats, positions := readTSScanRows(t, pool, assetID)
	if len(stats) != 0 || len(positions) != 0 {
		t.Errorf("rows written on mismatch: stats=%v positions=%v", stats, positions)
	}
	var markers int
	if err := pool.QueryRow(context.Background(), `SELECT count(*) FROM media_asset_inspections WHERE inspector = 'ts' AND media_asset_id = $1`, assetID).Scan(&markers); err != nil {
		t.Fatalf("counting markers: %v", err)
	}
	if markers != 0 {
		t.Errorf("scan markers on mismatch = %d, want 0", markers)
	}
}

// TestScanWorker_RejectsFileWithoutTransportPacketsWithoutWriting は、TS パケットを
// 1 つも数えられないファイルに統計も検査の完了も書かないことを固定する。形式は
// ingest で供給元の content.type から確定済みなので、バイト列は嗅ぎ分けない。
// 空の統計で完了すると、検査の証拠なしに原本が削除可能になる。
func TestScanWorker_RejectsFileWithoutTransportPacketsWithoutWriting(t *testing.T) {
	pool := testutil.SetupDB(t)
	recordingID := dbtest.Recording(t, pool, func(fixtureParams *dbtest.RecordingParams) { fixtureParams.EventID = 12931 })
	mediaDir := t.TempDir()
	data := make([]byte, 1<<20)
	assetID := seedOriginalAsset(t, pool, mediaDir, recordingID, "not-ts/original.m2ts", data)
	worker := newScanWorker(pgstoretest.Media(pool), mediaDir)
	if err := runWorkerViaJobQFake(context.Background(), worker, ScanArgs{RecordingID: recordingID}); err == nil {
		t.Fatal("ScanWorker.Work() succeeded for non-TS bytes, want an error")
	}
	stats, positions := readTSScanRows(t, pool, assetID)
	if len(stats) != 0 || len(positions) != 0 {
		t.Errorf("rows written for non-TS bytes: stats=%v positions=%v", stats, positions)
	}
	var inspections int
	if err := pool.QueryRow(context.Background(), `SELECT count(*) FROM media_asset_inspections WHERE media_asset_id = $1`, assetID).Scan(&inspections); err != nil {
		t.Fatalf("counting inspections: %v", err)
	}
	if inspections != 0 {
		t.Errorf("inspection markers for non-TS bytes = %d, want 0", inspections)
	}
}

// TestReconcileWorker_RecordsLastPass: a completed pass saves the ts_scan marker in loop_success_markers.
func TestReconcileWorker_RecordsLastPass(t *testing.T) {
	pool := testutil.SetupDB(t)
	markers := pgstoretest.Reservations(pool)
	ctx := context.Background()
	args := ReconcileArgs{}
	if err := runWorkerViaJobQFake(ctx, (&inspection.ReconcileWorker{Catalog: pgstoretest.Media(pool), Enqueuer: &recordingEnqueuer{}, Locator: pgstoretest.Media(pool), Markers: markers}), args); err != nil {
		t.Fatalf("ReconcileWorker.Work: %v", err)
	}
	saved, err := markers.ReadLoopMarkers(ctx, store.LoopReconcilePass)
	if err != nil {
		t.Fatalf("ReadLoopMarkers: %v", err)
	}
	if at := saved[store.ReconcilePassTSScan]; at.Before(time.Now().Add(-time.Minute)) {
		t.Errorf("ts_scan pass marker = %v, want a current time", at)
	}
}

type tsScanStatRow struct {
	pid       int32
	packets   int64
	drops     int64
	errors    int64
	scrambled int64
	pidType   *string
}

type tsScanPositionRow struct {
	offset  int64
	pid     int32
	elapsed *int64
}

func runTSScan(t *testing.T, pool *pgxpool.Pool, mediaDir string, recordingID int64) {
	t.Helper()
	worker := newScanWorker(pgstoretest.Media(pool), mediaDir)
	args := ScanArgs{RecordingID: recordingID}
	if err := runWorkerViaJobQFake(context.Background(), worker, args); err != nil {
		t.Fatalf("ScanWorker.Work: %v", err)
	}
}

// TestTSScan_InPlaceOriginalAndSizeChangeReplaceStatistics covers in-place imports
// and the same asset ID being reused after its file size changes.
func TestTSScan_InPlaceOriginalAndSizeChangeReplaceStatistics(t *testing.T) {
	pool := testutil.SetupDB(t)
	if pool == nil {
		return
	}

	ctx := context.Background()
	mediaDir := t.TempDir()
	relPath := "inplace/scan.m2ts"
	fullPath := filepath.Join(mediaDir, filepath.FromSlash(relPath))
	if err := os.MkdirAll(filepath.Dir(fullPath), 0o755); err != nil {
		t.Fatalf("creating original directory: %v", err)
	}
	firstBytes := append(
		pcrPacket(0x0100, 0, 900000),
		pcrPacket(0x0100, 2, 990000)...,
	)
	if err := os.WriteFile(fullPath, firstBytes, 0o600); err != nil {
		t.Fatalf("writing in-place original: %v", err)
	}
	input := inplace.Input{
		Recording: inplace.Recording{
			Source: "manual", Site: "default",
			NetworkID: -1290, ServiceID: -1290, EventID: -1290,
			ServiceName: "in-place scan", ChannelType: "GR", Channel: "unknown",
			Title: "in-place scan", ProgramStartAt: time.Unix(1_700_000_000, 0),
			ProgramDurationMs: 60000, Status: "finished",
		},
		Assets: []inplace.Asset{{Kind: store.AssetKindOriginal, RelPath: relPath}},
	}
	first, err := inplace.Register(ctx, pgstoretest.Media(pool), mediaDir, input)
	if err != nil {
		t.Fatalf("first inplace.Register: %v", err)
	}
	var statsBefore int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM drop_stats WHERE media_asset_id = $1`, first.AssetIDs[0]).Scan(&statsBefore); err != nil {
		t.Fatalf("counting in-place stats before scan: %v", err)
	}
	if statsBefore != 0 {
		t.Fatalf("in-place original already has %d drop_stats rows, want none", statsBefore)
	}
	runTSScan(t, pool, mediaDir, first.RecordingID)
	firstStats, _ := readTSScanRows(t, pool, first.AssetIDs[0])
	if len(firstStats) != 1 || firstStats[0].pid != 0x0100 || firstStats[0].drops != 1 {
		t.Fatalf("first scan stats = %#v, want one drop for PID 256", firstStats)
	}

	secondBytes := append([]byte{},
		pcrPacket(0x0200, 0, 900000)...,
	)
	secondBytes = append(secondBytes, pcrPacket(0x0200, 1, 990000)...)
	secondBytes = append(secondBytes, pcrPacket(0x0200, 2, 1080000)...)
	if err := os.WriteFile(fullPath, secondBytes, 0o600); err != nil {
		t.Fatalf("replacing in-place original: %v", err)
	}
	dbtest.SetMediaAssetState(t, pool, first.AssetIDs[0], "deleted")
	secondRelPath := "inplace/scan-renamed.m2ts"
	secondPath := filepath.Join(mediaDir, filepath.FromSlash(secondRelPath))
	if err := os.Rename(fullPath, secondPath); err != nil {
		t.Fatalf("renaming in-place original after tombstone: %v", err)
	}
	input.Assets[0].RelPath = secondRelPath
	second, err := inplace.Register(ctx, pgstoretest.Media(pool), mediaDir, input)
	if err != nil {
		t.Fatalf("second inplace.Register: %v", err)
	}
	if second.RecordingID != first.RecordingID || second.AssetIDs[0] != first.AssetIDs[0] {
		t.Fatalf("in-place identity changed: first=%+v second=%+v", first, second)
	}
	runTSScan(t, pool, mediaDir, second.RecordingID)
	secondStats, secondPositions := readTSScanRows(t, pool, second.AssetIDs[0])
	if len(secondStats) != 1 || secondStats[0].pid != 0x0200 || secondStats[0].packets != 3 || secondStats[0].drops != 0 {
		t.Errorf("replacement stats = %#v, want only three packets for PID 512", secondStats)
	}
	if len(secondPositions) != 0 {
		t.Errorf("replacement positions = %#v, want none", secondPositions)
	}
	if got := scannedSize(t, pool, second.AssetIDs[0]); got != int64(len(secondBytes)) {
		t.Errorf("scanned_size_bytes = %d, want changed size %d", got, len(secondBytes))
	}
}

func TestTSScan_ReplacementRollsBackStatisticsAndMarkerTogether(t *testing.T) {
	pool := testutil.SetupDB(t)
	if pool == nil {
		return
	}

	ctx := context.Background()
	recordingID := dbtest.Recording(t, pool, func(fixtureParams *dbtest.RecordingParams) { fixtureParams.EventID = 12940 })
	mediaDir := t.TempDir()
	relPath := "rollback/original.m2ts"
	oldBytes := []byte("old")
	assetID := seedOriginalAsset(t, pool, mediaDir, recordingID, relPath, oldBytes)
	if _, err := pool.Exec(ctx, `
		INSERT INTO drop_stats (media_asset_id, pid, packets, drops, errors, scrambled, pid_type)
		VALUES ($1, 700, 9, 2, 1, 3, 'old')`, assetID); err != nil {
		t.Fatalf("seeding old drop_stats: %v", err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO drop_positions (media_asset_id, byte_offset, pid, elapsed_ms)
		VALUES ($1, 8, 700, 99)`, assetID); err != nil {
		t.Fatalf("seeding old drop_positions: %v", err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO media_asset_inspections (media_asset_id, inspector, scanned_size_bytes, inspector_version)
		VALUES ($1, 'ts', $2, 2)`, assetID, len(oldBytes)); err != nil {
		t.Fatalf("seeding old scan marker: %v", err)
	}
	oldStats, oldPositions := readTSScanRows(t, pool, assetID)

	newBytes := append(
		pcrPacket(0x0100, 0, 900000),
		pcrPacket(0x0100, 2, 990000)...,
	)
	fullPath := filepath.Join(mediaDir, filepath.FromSlash(relPath))
	if err := os.WriteFile(fullPath, newBytes, 0o600); err != nil {
		t.Fatalf("replacing original: %v", err)
	}
	if _, err := pool.Exec(ctx, `UPDATE media_assets SET size_bytes = $2 WHERE id = $1`, assetID, len(newBytes)); err != nil {
		t.Fatalf("updating original size: %v", err)
	}
	if _, err := pool.Exec(ctx, `
		CREATE FUNCTION fail_ts_scan_position_insert() RETURNS trigger AS $$
		BEGIN RAISE EXCEPTION 'injected TS scan insert failure'; END;
		$$ LANGUAGE plpgsql;
		CREATE TRIGGER fail_ts_scan_position_insert
		BEFORE INSERT ON drop_positions
		FOR EACH ROW EXECUTE FUNCTION fail_ts_scan_position_insert()`); err != nil {
		t.Fatalf("creating failure trigger: %v", err)
	}
	t.Cleanup(func() {
		_, _ = pool.Exec(context.Background(), `DROP TRIGGER IF EXISTS fail_ts_scan_position_insert ON drop_positions`)
		_, _ = pool.Exec(context.Background(), `DROP FUNCTION IF EXISTS fail_ts_scan_position_insert()`)
	})

	worker := newScanWorker(pgstoretest.Media(pool), mediaDir)
	args := ScanArgs{RecordingID: recordingID}
	if err := runWorkerViaJobQFake(ctx, worker, args); err == nil {
		t.Fatal("ScanWorker.Work() succeeded with failing drop_positions trigger, want error")
	}
	gotStats, gotPositions := readTSScanRows(t, pool, assetID)
	if !reflect.DeepEqual(gotStats, oldStats) {
		t.Errorf("drop_stats after rollback = %#v, want prior rows %#v", gotStats, oldStats)
	}
	if !reflect.DeepEqual(gotPositions, oldPositions) {
		t.Errorf("drop_positions after rollback = %#v, want prior rows %#v", gotPositions, oldPositions)
	}
	if got := scannedSize(t, pool, assetID); got != int64(len(oldBytes)) {
		t.Errorf("scanned_size_bytes after rollback = %d, want prior size %d", got, len(oldBytes))
	}
}

func TestTSScanReconcile_EnqueuesOnlyUnmeasuredCurrentOriginals(t *testing.T) {
	pool := testutil.SetupDB(t)
	if pool == nil {
		return
	}

	ctx := context.Background()
	mediaDir := t.TempDir()
	missingScanID := dbtest.Recording(t, pool, func(fixtureParams *dbtest.RecordingParams) { fixtureParams.EventID = 12901 })
	staleScanID := dbtest.Recording(t, pool, func(fixtureParams *dbtest.RecordingParams) { fixtureParams.EventID = 12902 })
	equalScanID := dbtest.Recording(t, pool, func(fixtureParams *dbtest.RecordingParams) { fixtureParams.EventID = 12903 })
	trashedID := dbtest.Recording(t, pool, func(fixtureParams *dbtest.RecordingParams) { fixtureParams.EventID = 12904 })
	missingFileID := dbtest.Recording(t, pool, func(fixtureParams *dbtest.RecordingParams) { fixtureParams.EventID = 12905 })

	seedOriginalAsset(t, pool, mediaDir, missingScanID, "ts-scan/missing.m2ts", []byte("new"))
	staleAsset := seedOriginalAsset(t, pool, mediaDir, staleScanID, "ts-scan/stale.m2ts", []byte("changed"))
	equalAsset := seedOriginalAsset(t, pool, mediaDir, equalScanID, "ts-scan/equal.m2ts", []byte("equal"))
	trashedAsset := seedOriginalAsset(t, pool, mediaDir, trashedID, "ts-scan/trashed.m2ts", []byte("trash"))
	missingAssetID := seedOriginalAsset(t, pool, mediaDir, missingFileID, "ts-scan/missing-file.m2ts", []byte("gone"))
	if err := pgstoretest.Recordings(pool).SoftDelete(ctx, trashedID); err != nil {
		t.Fatalf("soft deleting recording: %v", err)
	}
	for _, row := range []struct {
		assetID int64
		size    int64
	}{
		{assetID: staleAsset, size: 1},
		{assetID: equalAsset, size: int64(len("equal"))},
		{assetID: trashedAsset, size: 1},
		{assetID: missingAssetID, size: 1},
	} {
		if _, err := pool.Exec(ctx,
			`INSERT INTO media_asset_inspections (media_asset_id, inspector, scanned_size_bytes, inspector_version) VALUES ($1, 'ts', $2, 2)`,
			row.assetID, row.size,
		); err != nil {
			t.Fatalf("seeding scan record for %d: %v", row.assetID, err)
		}
	}
	if _, err := pool.Exec(ctx,
		`INSERT INTO missing_media_assets (media_asset_copy_id) SELECT id FROM media_asset_copies WHERE media_asset_id = $1 AND store = 'test-store'`, missingAssetID,
	); err != nil {
		t.Fatalf("marking original missing: %v", err)
	}

	enqueuer := &recordingEnqueuer{}
	w := &inspection.ReconcileWorker{Catalog: pgstoretest.Media(pool), Enqueuer: enqueuer, Locator: pgstoretest.Media(pool)}
	args := ReconcileArgs{}
	if err := runWorkerViaJobQFake(context.Background(), w, args); err != nil {
		t.Fatalf("ReconcileWorker.Work: %v", err)
	}
	var got []int64
	for _, queued := range enqueuer.args {
		if args, ok := queued.(ScanArgs); ok {
			got = append(got, args.RecordingID)
			// 投入側が原本のコピーのある置き場を選ぶ。選び損ねると物理キューが誰も購読しない置き場になる。
			if args.Store != "test-store" {
				t.Errorf("scan for recording %d queued for store %q, want literal %q", args.RecordingID, args.Store, "test-store")
			}
		}
	}
	slices.Sort(got)
	want := []int64{missingScanID, staleScanID}
	slices.Sort(want)
	if !slices.Equal(got, want) {
		t.Errorf("queued scan recording IDs = %v, want %v (active unmeasured or stale only)", got, want)
	}
}

func TestTSScanReconcile_ContinuationSurvivesFreshWorker(t *testing.T) {
	pool := testutil.SetupDB(t)
	if pool == nil {
		return
	}

	mediaDir := t.TempDir()
	firstID := dbtest.Recording(t, pool, func(fixtureParams *dbtest.RecordingParams) { fixtureParams.EventID = 12911 })
	secondID := dbtest.Recording(t, pool, func(fixtureParams *dbtest.RecordingParams) { fixtureParams.EventID = 12912 })
	seedOriginalAsset(t, pool, mediaDir, firstID, "ts-scan/window-first.m2ts", []byte("first"))
	seedOriginalAsset(t, pool, mediaDir, secondID, "ts-scan/window-second.m2ts", []byte("second"))
	enqueuer := &recordingEnqueuer{}
	firstWorker := &inspection.ReconcileWorker{Catalog: pgstoretest.Media(pool), Enqueuer: enqueuer, Locator: pgstoretest.Media(pool), RowLimit: 1}
	ctx := context.Background()
	if err := runWorkerViaJobQFake(ctx, firstWorker, ReconcileArgs{}); err != nil {
		t.Fatalf("first reconcile pass: %v", err)
	}
	if got := countTSScanJobs(enqueuer, firstID); got != 1 {
		t.Fatalf("first recording jobs after first pass = %d, want 1", got)
	}
	if got := countTSScanJobs(enqueuer, secondID); got != 0 {
		t.Fatalf("second recording jobs after first pass = %d, want 0", got)
	}
	var continuationAfter int64
	for _, queued := range enqueuer.args {
		if args, ok := queued.(ReconcileArgs); ok {
			continuationAfter = args.AfterRecordingID
		}
	}
	if continuationAfter != firstID {
		t.Fatalf("continuation cursor = %d, want first recording ID %d", continuationAfter, firstID)
	}

	// KEDA starts a fresh --once process for each queue item. The next page must
	// come from the continuation args, not state held by the previous worker.
	secondWorker := &inspection.ReconcileWorker{Catalog: pgstoretest.Media(pool), Enqueuer: enqueuer, Locator: pgstoretest.Media(pool), RowLimit: 1}
	if err := runWorkerViaJobQFake(ctx, secondWorker, ReconcileArgs{AfterRecordingID: continuationAfter}); err != nil {
		t.Fatalf("second reconcile page: %v", err)
	}
	if got := countTSScanJobs(enqueuer, secondID); got != 1 {
		t.Fatalf("second recording jobs after continuation page = %d, want 1", got)
	}
}

func TestTSScanReconcile_ShortPageDoesNotContinue(t *testing.T) {
	pool := testutil.SetupDB(t)
	if pool == nil {
		return
	}

	mediaDir := t.TempDir()
	recordingID := dbtest.Recording(t, pool, func(fixtureParams *dbtest.RecordingParams) { fixtureParams.EventID = 12914 })
	seedOriginalAsset(t, pool, mediaDir, recordingID, "ts-scan/short-page.m2ts", []byte("original"))
	enqueuer := &recordingEnqueuer{}
	w := &inspection.ReconcileWorker{Catalog: pgstoretest.Media(pool), Enqueuer: enqueuer, Locator: pgstoretest.Media(pool), RowLimit: 2}
	if err := runWorkerViaJobQFake(context.Background(), w, ReconcileArgs{}); err != nil {
		t.Fatalf("short reconcile page: %v", err)
	}
	if got := countTSScanJobs(enqueuer, recordingID); got != 1 {
		t.Errorf("scan jobs for the candidate = %d, want 1", got)
	}
	for _, queued := range enqueuer.args {
		if continuation, ok := queued.(ReconcileArgs); ok {
			t.Errorf("continuation after a short page = %+v, want none", continuation)
		}
	}
}

func readTSScanRows(t *testing.T, pool *pgxpool.Pool, assetID int64) ([]tsScanStatRow, []tsScanPositionRow) {
	t.Helper()
	ctx := context.Background()
	var stats []tsScanStatRow
	rows, err := pool.Query(ctx, `
		SELECT pid, packets, drops, errors, scrambled, pid_type
		FROM drop_stats WHERE media_asset_id = $1 ORDER BY pid`, assetID)
	if err != nil {
		t.Fatalf("querying drop_stats: %v", err)
	}
	for rows.Next() {
		var row tsScanStatRow
		if err := rows.Scan(&row.pid, &row.packets, &row.drops, &row.errors, &row.scrambled, &row.pidType); err != nil {
			rows.Close()
			t.Fatalf("scanning drop_stats: %v", err)
		}
		stats = append(stats, row)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		t.Fatalf("iterating drop_stats: %v", err)
	}
	rows.Close()

	var positions []tsScanPositionRow
	rows, err = pool.Query(ctx, `
		SELECT byte_offset, pid, elapsed_ms
		FROM drop_positions WHERE media_asset_id = $1 ORDER BY byte_offset`, assetID)
	if err != nil {
		t.Fatalf("querying drop_positions: %v", err)
	}
	for rows.Next() {
		var row tsScanPositionRow
		if err := rows.Scan(&row.offset, &row.pid, &row.elapsed); err != nil {
			rows.Close()
			t.Fatalf("scanning drop_positions: %v", err)
		}
		positions = append(positions, row)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		t.Fatalf("iterating drop_positions: %v", err)
	}
	rows.Close()
	return stats, positions
}

func scannedSize(t *testing.T, pool *pgxpool.Pool, assetID int64) int64 {
	t.Helper()
	var size int64
	if err := pool.QueryRow(context.Background(),
		`SELECT scanned_size_bytes FROM media_asset_inspections WHERE inspector = 'ts' AND media_asset_id = $1`, assetID,
	).Scan(&size); err != nil {
		t.Fatalf("querying scan size: %v", err)
	}
	return size
}

func countTSScanJobs(enqueuer *recordingEnqueuer, recordingID int64) int {
	var count int
	for _, queued := range enqueuer.args {
		if args, ok := queued.(ScanArgs); ok && args.RecordingID == recordingID {
			count++
		}
	}
	return count
}
