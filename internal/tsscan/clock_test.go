package tsscan

import (
	"context"
	"testing"
	"time"

	"github.com/fetburner/rokuban/internal/db/dbtest"
	"github.com/fetburner/rokuban/internal/inspection"
	"github.com/fetburner/rokuban/internal/store"
	"github.com/fetburner/rokuban/internal/store/pgstore/pgstoretest"
	"github.com/fetburner/rokuban/internal/testutil"
)

// totPacket は 2026-12-23 21:03:15 JST の TOT（記述子なし）を 1 パケットにする。
func totPacket() []byte {
	// psiSection は section_length を body の長さから埋める。
	return psiPacket(0x0014, psiSection([]byte{0x73, 0x70, 0x00, 0xEF, 0xD5, 0x21, 0x03, 0x15, 0xF0, 0x00}))
}

// videoPESPacket は PTS 900000 の映像 PES ヘッダで始まるパケット。
func videoPESPacket(pid int) []byte {
	pkt := esPacket(pid, 0)
	pkt[1] |= 0x40
	copy(pkt[4:], []byte{0, 0, 1, 0xE0, 0, 0, 0x80, 0x80, 0x05, 0x21, 0x00, 0x37, 0x77, 0x41})
	return pkt
}

// 版の古い検査を持つ原本は reconcile が読み直し、アンカーと先頭 PTS が付く。映像の
// 無い原本も検査が完了し、読み直しの候補に残り続けない。
func TestTSScan_ReinspectionAddsClockRows(t *testing.T) {
	pool := testutil.SetupDB(t)
	if pool == nil {
		return
	}
	ctx := context.Background()
	mediaDir := t.TempDir()
	videoRecording := dbtest.Recording(t, pool, func(p *dbtest.RecordingParams) { p.EventID = 12950 })
	radioRecording := dbtest.Recording(t, pool, func(p *dbtest.RecordingParams) { p.EventID = 12951 })
	video := append(append(pcrPacket(0x0100, 0, 900000), totPacket()...), videoPESPacket(0x0111)...)
	radio := append(pcrPacket(0x0100, 0, 900000), totPacket()...)
	videoAsset := seedOriginalAsset(t, pool, mediaDir, videoRecording, "clock/video.m2ts", video)
	radioAsset := seedOriginalAsset(t, pool, mediaDir, radioRecording, "clock/radio.m2ts", radio)
	for _, asset := range []int64{videoAsset, radioAsset} {
		testutil.MustExec(t, pool, "seeding a version 1 inspection", `
INSERT INTO media_asset_inspections (media_asset_id, inspector, scanned_size_bytes, inspector_version)
SELECT id, 'ts', size_bytes, 1 FROM media_assets WHERE id = $1`, asset)
	}

	media := pgstoretest.Media(pool)
	enqueuer := &recordingEnqueuer{}
	reconcile := func() {
		t.Helper()
		worker := &inspection.ReconcileWorker{Catalog: media, Enqueuer: enqueuer, Locator: media}
		if err := runWorkerViaJobQFake(ctx, worker, ReconcileArgs{}); err != nil {
			t.Fatalf("ReconcileWorker.Work: %v", err)
		}
	}
	reconcile()
	for _, recordingID := range []int64{videoRecording, radioRecording} {
		if got := countTSScanJobs(enqueuer, recordingID); got != 1 {
			t.Fatalf("jobs for recording %d = %d, want 1", recordingID, got)
		}
		runTSScan(t, pool, mediaDir, recordingID)
	}

	var jstTime time.Time
	var pcrBase, elapsed int64
	if err := pool.QueryRow(ctx, `SELECT jst_time, pcr_base, elapsed_ms FROM media_asset_clock_anchors WHERE media_asset_id = $1`, videoAsset).
		Scan(&jstTime, &pcrBase, &elapsed); err != nil {
		t.Fatalf("reading clock anchor: %v", err)
	}
	wantTime := time.Date(2026, time.December, 23, 12, 3, 15, 0, time.UTC)
	if !jstTime.Equal(wantTime) || pcrBase != 900000 || elapsed != 0 {
		t.Errorf("anchor = %s, %d, %d, want %s, 900000, 0", jstTime, pcrBase, elapsed, wantTime)
	}
	var startPTS int64
	if err := pool.QueryRow(ctx, `SELECT start_pts FROM media_asset_video_starts WHERE media_asset_id = $1`, videoAsset).Scan(&startPTS); err != nil {
		t.Fatalf("reading video start: %v", err)
	}
	if startPTS != 900000 {
		t.Errorf("start_pts = %d, want 900000", startPTS)
	}
	var radioStarts int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM media_asset_video_starts WHERE media_asset_id = $1`, radioAsset).Scan(&radioStarts); err != nil {
		t.Fatalf("counting video starts: %v", err)
	}
	if radioStarts != 0 {
		t.Errorf("video starts for an original without video = %d, want 0", radioStarts)
	}

	enqueuer.args = nil
	reconcile()
	if len(enqueuer.args) != 0 {
		t.Errorf("jobs after reinspection = %v, want none", enqueuer.args)
	}
	var outdated int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM media_asset_inspections WHERE inspector_version <> $1`, store.TSInspectionVersion).Scan(&outdated); err != nil {
		t.Fatalf("counting versions: %v", err)
	}
	if outdated != 0 {
		t.Errorf("outdated inspections = %d, want 0", outdated)
	}
}
