package pgstore

import (
	"context"
	"errors"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fetburner/rokuban/internal/db/dbtest"
	"github.com/fetburner/rokuban/internal/store/contracttest"
	"github.com/fetburner/rokuban/internal/testutil"
)

var rulerPassProgramCounter atomic.Int64
var rulerPassEventCounter atomic.Int32

func TestRulerPassContract(t *testing.T) {
	t.Parallel()
	contracttest.RunRulerPass(t, func(t *testing.T) contracttest.RulerPassFixture {
		pool := testutil.SetupDB(t)
		reservations := NewReservations(pool)
		return contracttest.RulerPassFixture{
			Pass: reservations, Bumper: reservations, Reservations: reservations, Breakers: NewBreakers(pool),
			NewProgram: func(t *testing.T, title string) contracttest.RulerProgram {
				return seedRulerPassProgram(t, pool, title)
			},
			NewRule: func(t *testing.T, name string, dedupeEnabled bool, threshold float32) int64 {
				return seedRulerPassRule(t, pool, name, dedupeEnabled, threshold)
			},
			NewFinishedRecording: func(t *testing.T, ruleID int64, program contracttest.RulerProgram, title string) int64 {
				return dbtest.Recording(t, pool, func(p *dbtest.RecordingParams) {
					p.RuleID = &ruleID
					p.Source = "rule"
					p.Status = "finished"
					p.Site = program.Site
					p.NetworkID = 32736
					p.EventID = program.EventID
					p.Title = title
					p.ProgramStartAt = program.StartAt.Add(-48 * time.Hour)
				})
			},
			SetRuleOrder: func(t *testing.T, ruleID int64, enabled bool, priority int32) {
				if _, err := pool.Exec(context.Background(), `UPDATE rules SET enabled = $2, priority = $3 WHERE id = $1`, ruleID, enabled, priority); err != nil {
					t.Fatal(err)
				}
			},
			CommitOriginal: func(t *testing.T, recordingID int64) {
				dbtest.MediaAsset(t, pool, recordingID)
			},
			SetProgramStarts: func(t *testing.T, program contracttest.RulerProgram, snapshotStart, projectionStart time.Time) {
				setRulerPassProgramStarts(t, pool, program, snapshotStart, projectionStart)
			},
			SetDedupeWindow: func(t *testing.T, ruleID int64, window time.Duration) {
				setRulerPassDedupeWindow(t, pool, ruleID, window)
			},
			SetRecordingStartAt: func(t *testing.T, recordingID int64, start time.Time) {
				setRulerPassRecordingStartAt(t, pool, recordingID, start)
			},
			FailBreakerTrip: func(t *testing.T, name string) {
				installRulerPassBreakerFailure(t, pool, name)
			},
			SetRecordingStatus: func(t *testing.T, recordingID int64, status string) {
				testutil.MustExec(t, pool, "setting ruler pass recording status", `
UPDATE recordings SET status = $2 WHERE id = $1`, recordingID, status)
			},
			MarkRecordBroken: func(t *testing.T, recordingID int64) {
				testutil.MustExec(t, pool, "marking ruler pass recording broken", `
UPDATE recordings
SET quality_events = quality_events || '[{"at": "2026-12-01T21:05:00+09:00", "event": "recording.record-broken", "reason": {"type": "resync"}}]'::jsonb
WHERE id = $1`, recordingID)
			},
			InspectOriginal: func(t *testing.T, recordingID int64, inspection contracttest.RulerOriginalInspection) {
				inspectRulerPassOriginal(t, pool, recordingID, inspection)
			},
			TrashRecording: func(t *testing.T, recordingID int64, purged bool) {
				testutil.MustExec(t, pool, "trashing ruler pass recording", `
UPDATE recordings SET deleted_at = now(), purged_at = CASE WHEN $2 THEN now() END WHERE id = $1`, recordingID, purged)
			},
			DeleteOriginalCopies: func(t *testing.T, recordingID int64) {
				testutil.MustExec(t, pool, "deleting ruler pass original copies", `
UPDATE media_asset_copies c SET state = 'deleted', deleted_at = now()
FROM media_assets a
WHERE a.id = c.media_asset_id AND a.recording_id = $1 AND a.kind = 'original'`, recordingID)
			},
			LabelRules:            NewLabelRules(pool),
			LabelRuleReevaluation: NewLabelRules(pool),
			RenameProgram: func(t *testing.T, program contracttest.RulerProgram, name string) {
				testutil.MustExec(t, pool, "renaming ruler pass EPG program", `
UPDATE epg_programs SET name = $3 WHERE site = $1 AND program_id = $2`, program.Site, program.ProgramID, name)
			},
			SeriesWinner: func(t *testing.T, program contracttest.RulerProgram) (string, *int64, bool) {
				t.Helper()
				var name string
				var ruleID *int64
				err := pool.QueryRow(context.Background(), `
SELECT name, rule_id FROM reservation_series_cache WHERE site = $1 AND program_id = $2`, program.Site, program.ProgramID).Scan(&name, &ruleID)
				if errors.Is(err, pgx.ErrNoRows) {
					return "", nil, false
				}
				if err != nil {
					t.Fatalf("reading reservation series winner: %v", err)
				}
				return name, ruleID, true
			},
			SetSeriesWinnerRule: func(t *testing.T, program contracttest.RulerProgram, ruleID int64) {
				testutil.MustExec(t, pool, "rewriting reservation series winner", `
UPDATE reservation_series_cache SET rule_id = $3 WHERE site = $1 AND program_id = $2`, program.Site, program.ProgramID, ruleID)
			},
		}
	})
}

func seedRulerPassProgram(t *testing.T, pool *pgxpool.Pool, title string) contracttest.RulerProgram {
	t.Helper()
	ctx := context.Background()
	const site = "contract-ruler-pass"
	const networkID = int32(32736)
	const serviceID = int32(5168)
	programID := int64(700000000000000) + rulerPassProgramCounter.Add(1)
	eventID := rulerPassEventCounter.Add(1)
	startAt := time.Now().UTC().Truncate(time.Second).Add(24 * time.Hour)
	if _, err := pool.Exec(ctx, `
INSERT INTO epg_services (
  site, network_id, service_id, type, logo_id, remote_control_key_id,
  name, channel_type, channel, has_logo_data
) VALUES ($1, $2, $3, 1, 0, 1, 'ruler pass contract', 'GR', '27', false)
ON CONFLICT (site, network_id, service_id) DO NOTHING`, site, networkID, serviceID); err != nil {
		t.Fatalf("seeding ruler pass service: %v", err)
	}
	if _, err := pool.Exec(ctx, `
INSERT INTO epg_programs (
  site, program_id, network_id, service_id, event_id,
  start_at, duration_ms, end_at, is_free, name, description
) VALUES ($1, $2, $3, $4, $5, $6::timestamptz, 1800000, $6::timestamptz + interval '30 minutes', true, $7, '')`,
		site, programID, networkID, serviceID, eventID, startAt, title); err != nil {
		t.Fatalf("seeding ruler pass EPG program: %v", err)
	}
	dbtest.ProgramSnapshot(t, pool, programID, func(p *dbtest.ProgramSnapshotParams) {
		p.Site = site
		p.Title = title
		p.StartAt = startAt
		p.NetworkID = networkID
		p.ServiceID = serviceID
		p.EventID = eventID
		p.ServiceName = "ruler pass contract"
	})
	return contracttest.RulerProgram{Site: site, ProgramID: programID, EventID: eventID, Title: title, StartAt: startAt}
}

func inspectRulerPassOriginal(t *testing.T, pool *pgxpool.Pool, recordingID int64, inspection contracttest.RulerOriginalInspection) {
	t.Helper()
	revisionLag, sizeLag := 0, 0
	if inspection.Stale {
		revisionLag = 1
	}
	if inspection.SizeMismatch {
		sizeLag = 1
	}
	testutil.MustExec(t, pool, "seeding ruler pass inspection", `
INSERT INTO media_asset_inspections (media_asset_id, scanned_size_bytes, content_revision, inspector)
SELECT id, size_bytes + $4, content_revision - $2, $3 FROM media_assets WHERE recording_id = $1 AND kind = 'original'`,
		recordingID, revisionLag, inspection.Inspector, sizeLag)
	testutil.MustExec(t, pool, "seeding ruler pass drop stats", `
INSERT INTO drop_stats (media_asset_id, pid, packets, drops, errors, scrambled, pid_type)
SELECT id, 256, 1000, $2, $3, $4, 'video' FROM media_assets WHERE recording_id = $1 AND kind = 'original'`,
		recordingID, inspection.Drops, inspection.Errors, inspection.Scrambled)
}

func seedRulerPassRule(t *testing.T, pool *pgxpool.Pool, name string, dedupeEnabled bool, threshold float32) int64 {
	t.Helper()
	var id int64
	if err := pool.QueryRow(context.Background(), `
INSERT INTO rules (name, dedupe_enabled, dedupe_threshold)
VALUES ($1, $2, CASE WHEN $2 THEN $3::real ELSE NULL::real END)
RETURNING id`, name, dedupeEnabled, threshold).Scan(&id); err != nil {
		t.Fatalf("seeding ruler pass rule: %v", err)
	}
	return id
}

func setRulerPassProgramStarts(t *testing.T, pool *pgxpool.Pool, program contracttest.RulerProgram, snapshotStart, projectionStart time.Time) {
	t.Helper()
	ctx := context.Background()
	if _, err := pool.Exec(ctx, `
UPDATE program_snapshots SET start_at = $3::timestamptz
WHERE site = $1 AND program_id = $2`, program.Site, program.ProgramID, snapshotStart); err != nil {
		t.Fatalf("setting ruler pass snapshot start: %v", err)
	}
	if _, err := pool.Exec(ctx, `
UPDATE epg_programs
SET start_at = $3::timestamptz, end_at = $3::timestamptz + interval '30 minutes'
WHERE site = $1 AND program_id = $2`, program.Site, program.ProgramID, projectionStart); err != nil {
		t.Fatalf("setting ruler pass projection start: %v", err)
	}
}

func setRulerPassDedupeWindow(t *testing.T, pool *pgxpool.Pool, ruleID int64, window time.Duration) {
	t.Helper()
	if _, err := pool.Exec(context.Background(), `
UPDATE rules SET dedupe_window = $2::double precision * interval '1 second'
WHERE id = $1`, ruleID, window.Seconds()); err != nil {
		t.Fatalf("setting ruler pass dedupe window: %v", err)
	}
}

func setRulerPassRecordingStartAt(t *testing.T, pool *pgxpool.Pool, recordingID int64, start time.Time) {
	t.Helper()
	if _, err := pool.Exec(context.Background(), `
UPDATE recordings SET program_start_at = $2::timestamptz WHERE id = $1`, recordingID, start); err != nil {
		t.Fatalf("setting ruler pass recording start: %v", err)
	}
}

func installRulerPassBreakerFailure(t *testing.T, pool *pgxpool.Pool, name string) {
	t.Helper()
	ctx := context.Background()
	if _, err := pool.Exec(ctx, `DROP TRIGGER IF EXISTS reject_ruler_pass_breaker ON circuit_breakers`); err != nil {
		t.Fatalf("dropping ruler pass breaker trigger: %v", err)
	}
	if _, err := pool.Exec(ctx, `
CREATE OR REPLACE FUNCTION reject_ruler_pass_breaker_write() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.name = TG_ARGV[0] THEN
    RAISE EXCEPTION 'ruler pass breaker write rejected for %', NEW.name;
  END IF;
  RETURN NEW;
END;
$$`); err != nil {
		t.Fatalf("creating ruler pass breaker trigger function: %v", err)
	}
	if _, err := pool.Exec(ctx, `
CREATE TRIGGER reject_ruler_pass_breaker
BEFORE INSERT OR UPDATE ON circuit_breakers
FOR EACH ROW EXECUTE FUNCTION reject_ruler_pass_breaker_write(`+sqlLiteral(name)+`)`); err != nil {
		t.Fatalf("creating ruler pass breaker trigger: %v", err)
	}
	t.Cleanup(func() {
		if _, err := pool.Exec(ctx, `DROP TRIGGER IF EXISTS reject_ruler_pass_breaker ON circuit_breakers`); err != nil {
			t.Errorf("dropping ruler pass breaker trigger: %v", err)
		}
		if _, err := pool.Exec(ctx, `DROP FUNCTION IF EXISTS reject_ruler_pass_breaker_write()`); err != nil {
			t.Errorf("dropping ruler pass breaker trigger function: %v", err)
		}
	})
}

// sqlLiteral は DDL（CREATE TRIGGER の引数）に埋める文字列リテラルを返す。
// DDL はバインド変数を取れないので、単引用符を二重にして囲む。
func sqlLiteral(v string) string {
	return "'" + strings.ReplaceAll(v, "'", "''") + "'"
}
