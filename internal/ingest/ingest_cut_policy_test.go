package ingest

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/fetburner/rokuban/internal/db/dbtest"
	jobqfaketest "github.com/fetburner/rokuban/internal/jobq/jobqfake/testutil"
	"github.com/fetburner/rokuban/internal/jobs"
	"github.com/fetburner/rokuban/internal/mirakc"
	"github.com/fetburner/rokuban/internal/store/pgstore/pgstoretest"
	"github.com/fetburner/rokuban/internal/storemarker"
	"github.com/fetburner/rokuban/internal/testutil"
)

// TestIngestWorker_FreezesCutOnlyProfileSelection は、マージ結果が cut だけになる予約を
// 凍結しても cut を落とさないことを固定する（4 経路目。確認は原本の TS の再生で行う）。
// ルール（cut + h264）と override（h264 を打ち消す）の単独ではどちらも cut だけを選ばないが、
// マージ結果は cut だけになる。旧規則は cut を落としていた。
// 壊し方: 凍結時に cut を落とすクランプを戻すと、profiles が [] になり下の検査が落ちる。
func TestIngestWorker_FreezesCutOnlyProfileSelection(t *testing.T) {
	t.Parallel()
	pool := testutil.SetupDB(t)
	if pool == nil {
		return
	}

	programID := int64(900000000000008)
	insertProgramSnapshotAndReservation(t, pool, programID, "live 有効で cut だけになる予約番組")
	setReservationBase(t, pool, programID, `{"keepOriginal":"always","encodeProfiles":["cut","h264"]}`)

	overrides, err := json.Marshal(map[string]any{"encodeProfiles": []string{"cut"}})
	testutil.RequireNoError(t, err, "json.Marshal")
	dbtest.ProgramOverrides(t, pool, programID, func(p *dbtest.ProgramOverridesParams) { p.Overrides = overrides })
	t.Cleanup(func() {
		_, _ = pool.Exec(context.Background(),
			"DELETE FROM program_overrides WHERE site = $1 AND program_id = $2", "default", programID)
	})

	recordingID := dbtest.Recording(t, pool, func(fixtureParams *dbtest.RecordingParams) {
		fixtureParams.Source, fixtureParams.NetworkID, fixtureParams.ServiceID, fixtureParams.EventID = "rule", 32736, 1024, int32(programID%100000)
	})
	insertTestRecordSyncForSite(t, pool, "default", recordingID, "rec-policy-cut-only-live", programID)

	fake := newFullTransferFake(t, "rec-policy-cut-only-live", makeTSData(20), "test/policy-cut-only-live.m2ts")
	mc := mirakc.NewClient(fake.URL(), nil)
	w := &IngestWorker{
		Publisher:     pgstoretest.Media(pool),
		MirakcClients: singleSiteClients("", mc),
		Mount:         storemarker.MountedStore{Name: "", Root: t.TempDir()},
		Config:        Config{StallTimeout: 5 * time.Second},
		Stores: Stores{
			RecordTarget: pgstoretest.Recordings(pool),
			Precheck:     pgstoretest.Media(pool),
		},
		CutProfiles: map[string]struct{}{"cut": {}},
	}
	w.CMDetectionStore = pgstoretest.Analysis(pool)

	job := jobs.IngestJobArgs{Site: "default", RecordID: "rec-policy-cut-only-live"}
	w.Enqueuer = jobqfaketest.NewRecordingEnqueuer()
	workCtx := context.Background()
	testutil.RequireNoError(t, jobqfaketest.RunWorkerOnce(workCtx, w, job), "Work() error")

	_, profiles := encodePolicyOfRecording(t, pool, recordingID)
	if len(profiles) != 1 || profiles[0] != "cut" {
		t.Errorf("encode_profiles = %v, want [cut]", profiles)
	}
}
