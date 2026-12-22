package mysqlstore

import (
	"context"
	"database/sql"
	"errors"
	"testing"
	"time"

	"github.com/fetburner/rokuban/internal/mysqltest"
	"github.com/fetburner/rokuban/internal/serieskey"
	"github.com/fetburner/rokuban/internal/store/contracttest"
)

func TestRulerPassContract(t *testing.T) {
	t.Parallel()
	contracttest.RunRulerPass(t, func(t *testing.T) contracttest.RulerPassFixture {
		db := mysqltest.SetupDB(t)
		reservations := NewReservations(db)
		return contracttest.RulerPassFixture{
			Pass:         reservations,
			Bumper:       reservations,
			Reservations: reservations,
			Breakers:     NewBreakers(db),
			NewProgram: func(t *testing.T, title string) contracttest.RulerProgram {
				return seedReservationProgram(t, db, title, contracttest.ReservationProgramOptions{Projection: true, Snapshot: true})
			},
			NewRule: func(t *testing.T, name string, dedupeEnabled bool, threshold float32) int64 {
				var value *float32
				if dedupeEnabled {
					value = &threshold
				}
				return fixtureID(t, execFixture(t, db, `
    INSERT INTO rules (name, dedupe_enabled, dedupe_threshold) VALUES (?, ?, ?)
    `, name, dedupeEnabled, value))
			},
			NewFinishedRecording: func(t *testing.T, ruleID int64, program contracttest.RulerProgram, title string) int64 {
				return seedFinishedRecording(t, db, ruleID, program, title)
			},
			SetRuleOrder: func(t *testing.T, ruleID int64, enabled bool, priority int32) {
				execFixture(t, db, `UPDATE rules SET enabled = ?, priority = ? WHERE id = ?`, enabled, priority, ruleID)
			},
			CommitOriginal: func(t *testing.T, recordingID int64) {
				assetID := fixtureID(t, execFixture(t, db, `INSERT INTO media_assets (recording_id, kind, size_bytes) VALUES (?, 'original', 1)`, recordingID))
				execFixture(t, db, `
    INSERT INTO media_asset_copies (media_asset_id, store, rel_path, generation, state)
    VALUES (?, 'tokyo', CONCAT('ruler-pass/', ?, '.m2ts'), 0, 'active')
    `, assetID, assetID)
			},
			SetProgramStarts: func(t *testing.T, p contracttest.RulerProgram, snapshotStart, projectionStart time.Time) {
				execFixture(t, db, `UPDATE program_snapshots SET start_at = ? WHERE site = ? AND program_id = ?`,
					snapshotStart, p.Site, p.ProgramID)
				execFixture(t, db, `UPDATE epg_programs SET start_at = ?, end_at = ? WHERE site = ? AND program_id = ?`,
					projectionStart, projectionStart.Add(30*time.Minute), p.Site, p.ProgramID)
			},
			SetDedupeWindow: func(t *testing.T, ruleID int64, window time.Duration) {
				execFixture(t, db, `UPDATE rules SET dedupe_window = ? WHERE id = ?`, int64(window/time.Second), ruleID)
			},
			SetRecordingStartAt: func(t *testing.T, recordingID int64, start time.Time) {
				execFixture(t, db, `UPDATE recordings SET program_start_at = ? WHERE id = ?`, start, recordingID)
			},
			SetRecordingStatus: func(t *testing.T, recordingID int64, status string) {
				execFixture(t, db, `UPDATE recordings SET status = ? WHERE id = ?`, status, recordingID)
			},
			MarkRecordBroken: func(t *testing.T, recordingID int64) {
				execFixture(t, db, `
    UPDATE recordings
    SET quality_events = JSON_ARRAY_APPEND(quality_events, '$', CAST('{"at": "2026-12-01T21:05:00+09:00", "event": "recording.record-broken", "reason": {"type": "resync"}}' AS JSON))
    WHERE id = ?`, recordingID)
			},
			InspectOriginal: func(t *testing.T, recordingID int64, inspection contracttest.RulerOriginalInspection) {
				revisionLag, sizeLag := 0, 0
				if inspection.Stale {
					revisionLag = 1
				}
				if inspection.SizeMismatch {
					sizeLag = 1
				}
				execFixture(t, db, `
    INSERT INTO media_asset_inspections (media_asset_id, scanned_size_bytes, content_revision, inspector)
    SELECT id, size_bytes + ?, content_revision - ?, ? FROM media_assets WHERE recording_id = ? AND kind = 'original'
    `, sizeLag, revisionLag, inspection.Inspector, recordingID)
				execFixture(t, db, `
    INSERT INTO drop_stats (media_asset_id, pid, packets, drops, errors, scrambled, pid_type)
    SELECT id, 256, 1000, ?, ?, ?, 'video' FROM media_assets WHERE recording_id = ? AND kind = 'original'
    `, inspection.Drops, inspection.Errors, inspection.Scrambled, recordingID)
			},
			TrashRecording: func(t *testing.T, recordingID int64, purged bool) {
				execFixture(t, db, `
    UPDATE recordings SET deleted_at = CURRENT_TIMESTAMP(6), purged_at = CASE WHEN ? THEN CURRENT_TIMESTAMP(6) END WHERE id = ?
    `, purged, recordingID)
			},
			DeleteOriginalCopies: func(t *testing.T, recordingID int64) {
				execFixture(t, db, `
    UPDATE media_asset_copies c JOIN media_assets a ON a.id = c.media_asset_id
    SET c.state = 'deleted', c.deleted_at = CURRENT_TIMESTAMP(6)
    WHERE a.recording_id = ? AND a.kind = 'original'
    `, recordingID)
			},
			LabelRules:            NewLabelRules(db),
			LabelRuleReevaluation: NewLabelRules(db),
			RenameProgram: func(t *testing.T, program contracttest.RulerProgram, name string) {
				execFixture(t, db, `UPDATE epg_programs SET name = ? WHERE site = ? AND program_id = ?`, name, program.Site, program.ProgramID)
			},
			SeriesWinner: func(t *testing.T, program contracttest.RulerProgram) (string, *int64, bool) {
				t.Helper()
				var name string
				var ruleID sql.NullInt64
				err := db.QueryRowContext(context.Background(), `
    SELECT name, rule_id FROM reservation_series_cache WHERE site = ? AND program_id = ?
    `, program.Site, program.ProgramID).Scan(&name, &ruleID)
				if errors.Is(err, sql.ErrNoRows) {
					return "", nil, false
				}
				if err != nil {
					t.Fatalf("reading reservation series winner: %v", err)
				}
				if !ruleID.Valid {
					return name, nil, true
				}
				return name, &ruleID.Int64, true
			},
			SetSeriesWinnerRule: func(t *testing.T, program contracttest.RulerProgram, ruleID int64) {
				execFixture(t, db, `UPDATE reservation_series_cache SET rule_id = ? WHERE site = ? AND program_id = ?`, ruleID, program.Site, program.ProgramID)
			},
			FailBreakerTrip: func(t *testing.T, name string) {
				// 各ケースに専用 DB があり、ブレーカーを書くのはこのパスだけである。
				execFixture(t, db, `
    CREATE TRIGGER reject_ruler_breaker BEFORE INSERT ON circuit_breakers FOR EACH ROW
      SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'ruler pass breaker write rejected'
    `)
			},
		}
	})
}

func seedFinishedRecording(t *testing.T, db *sql.DB, ruleID int64, p contracttest.RulerProgram, title string) int64 {
	t.Helper()
	var series *string
	if key, ok := serieskey.SeriesKey(title); ok {
		series = &key
	}
	return fixtureID(t, execFixture(t, db, `
 INSERT INTO recordings (rule_id, source, site, network_id, service_id, event_id, service_name, channel_type,
                         channel, title, program_start_at, program_duration_ms, status, series_key)
 VALUES (?, 'rule', ?, ?, ?, ?, 'store contract', 'GR', '27', ?, ?, 1800000, 'finished', ?)
 `, ruleID, p.Site, fixtureNetworkID, fixtureServiceID, p.EventID, title, p.StartAt.Add(-48*time.Hour), series))
}
