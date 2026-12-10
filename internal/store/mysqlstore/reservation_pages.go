package mysqlstore

import (
	"context"
	"database/sql"
	"fmt"
	"time"

	"github.com/fetburner/rokuban/internal/store"
)

const reservationPageIndexProjectionSQL = `
SELECT r.site, r.program_id, r.rule_id, r.updated_at,
       r.dedup_match_recording_id, r.dedup_similarity, r.base,
       s.title, s.start_at, s.duration_ms, s.channel_type, s.service_name, s.updated_at,
       i.action, i.updated_at, o.overrides, o.updated_at,
       (` + reservationMissingEvent + ` AND NOT EXISTS (
         SELECT 1 FROM recordings rec
         WHERE rec.site = s.site AND rec.network_id = s.network_id
           AND rec.service_id = s.service_id AND rec.event_id = s.event_id
       )) AS never_recorded`

const reservationPageIndexSeriesInputsSQL = `
       ep.search_name, ep.series_key`

const reservationPageIndexSeriesJoinSQL = `
LEFT JOIN epg_programs ep ON ep.site = r.site AND ep.program_id = r.program_id`

const reservationPageIndexTimeSQL = reservationPageIndexProjectionSQL + reservationJoins + `
ORDER BY s.start_at, r.site, r.program_id`

const reservationPageIndexSeriesSQL = reservationPageIndexProjectionSQL + "," + reservationPageIndexSeriesInputsSQL + `,
       (SELECT eps.value FROM epg_program_series eps
        WHERE eps.site = r.site AND eps.program_id = r.program_id) AS series
` + reservationJoins + reservationPageIndexSeriesJoinSQL + `
ORDER BY s.start_at, r.site, r.program_id`

// Continuations need the same EPG inputs for revision checks but do not need to
// fetch/derive the member series value for rows that are not being returned.
const reservationPageRevisionSeriesSQL = reservationPageIndexProjectionSQL + "," + reservationPageIndexSeriesInputsSQL + `, NULL AS series
` + reservationJoins + reservationPageIndexSeriesJoinSQL + `
ORDER BY s.start_at, r.site, r.program_id`

const reservationPageRulesSQL = `
SELECT id, ` + "`key`" + `, value, keyword, priority, value_key, keyword_key, updated_at
FROM label_rules
ORDER BY id`

const reservationPageFirstKeysSQL = `
WITH page AS (
  SELECT r.site, r.program_id, s.start_at
  FROM reservations r
  JOIN program_snapshots s USING (site, program_id)
  ORDER BY s.start_at, r.site, r.program_id
  LIMIT ?
)`

const reservationPageAfterKeysSQL = `
WITH page AS (
  SELECT r.site, r.program_id, s.start_at
  FROM reservations r
  JOIN program_snapshots s USING (site, program_id)
  WHERE (s.start_at, r.site, r.program_id) > (?, ?, ?)
  ORDER BY s.start_at, r.site, r.program_id
  LIMIT ?
)`

const reservationPageDetailProjectionSQL = `
SELECT r.site, r.program_id, r.rule_id, r.base, r.created_at, r.updated_at,
       r.dedup_match_recording_id, r.dedup_similarity, s.title, s.start_at, s.duration_ms,
       s.channel_type, s.service_name, o.overrides, i.action,
       (` + reservationMissingEvent + ` AND NOT EXISTS (
         SELECT 1 FROM recordings rec
         WHERE rec.site = s.site AND rec.network_id = s.network_id
           AND rec.service_id = s.service_id AND rec.event_id = s.event_id
       )), `

const reservationPageDetailJoinsSQL = `
FROM page pg
JOIN reservations r ON r.site = pg.site AND r.program_id = pg.program_id
JOIN program_snapshots s ON s.site = r.site AND s.program_id = r.program_id
LEFT JOIN program_intents i ON i.site = r.site AND i.program_id = r.program_id
LEFT JOIN program_overrides o ON o.site = r.site AND o.program_id = r.program_id
ORDER BY pg.start_at, pg.site, pg.program_id`

const reservationPageTimeFirstSQL = reservationPageFirstKeysSQL +
	reservationPageDetailProjectionSQL + `NULL AS series` + reservationPageDetailJoinsSQL

const reservationPageTimeAfterSQL = reservationPageAfterKeysSQL +
	reservationPageDetailProjectionSQL + `NULL AS series` + reservationPageDetailJoinsSQL

const reservationPageSeriesAfterSQL = reservationPageAfterKeysSQL + reservationPageDetailProjectionSQL + `
       (SELECT eps.value FROM epg_program_series eps
        WHERE eps.site = r.site AND eps.program_id = r.program_id) AS series` + reservationPageDetailJoinsSQL

type mysqlPageIndexRow struct {
	Detail             store.ReservationDetails
	SnapshotUpdatedAt  time.Time
	IntentUpdatedAt    *time.Time
	OverridesUpdatedAt *time.Time
	EPGName            *string
	EPGSeriesKey       *string
	Series             *string
}

func (s *Reservations) ListReservationsPage(ctx context.Context, request store.ReservationPageRequest) (store.ReservationPage, error) {
	if err := store.ValidateReservationPageRequest(request); err != nil {
		return store.ReservationPage{}, err
	}
	tx, err := s.db.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelRepeatableRead, ReadOnly: true})
	if err != nil {
		return store.ReservationPage{}, fmt.Errorf("beginning reservation page snapshot: %w", err)
	}
	defer func() { _ = tx.Rollback() }()

	var members []store.ReservationPageMember
	var versions []store.ReservationPageVersion
	var rules []store.ReservationPageRuleVersion
	members, versions, err = mysqlReservationPageReadIndex(ctx, tx, request.Grouping, request.After == nil)
	if err != nil {
		return store.ReservationPage{}, fmt.Errorf("reading reservation page index: %w", err)
	}
	if request.Grouping == store.ReservationPageGroupingSeries {
		rules, err = mysqlReservationPageRuleVersions(ctx, tx)
		if err != nil {
			return store.ReservationPage{}, fmt.Errorf("reading reservation page rule inputs: %w", err)
		}
	}
	revision, err := store.ReservationPageRevision(request.Grouping, versions, rules)
	if err != nil {
		return store.ReservationPage{}, err
	}
	if err := store.CheckReservationPageRevision(request, revision); err != nil {
		return store.ReservationPage{}, err
	}

	query := reservationPageTimeFirstSQL
	args := []any{request.Limit + 1}
	if request.After != nil {
		query = reservationPageTimeAfterSQL
		args = []any{request.After.StartAt, request.After.Site, request.After.ProgramID, request.Limit + 1}
		if request.Grouping == store.ReservationPageGroupingSeries {
			query = reservationPageSeriesAfterSQL
		}
	}
	details, err := queryRows(ctx, tx, "reservation page details", query,
		func(rows *sql.Rows) (store.ReservationDetails, error) { return scanReservationDetails(rows) }, args...)
	if err != nil {
		return store.ReservationPage{}, err
	}
	page := store.AssembleReservationPage(request, members, revision, details)
	if err := tx.Commit(); err != nil {
		return store.ReservationPage{}, fmt.Errorf("committing reservation page snapshot: %w", err)
	}
	return page, nil
}

func mysqlReservationPageReadIndex(
	ctx context.Context,
	tx *sql.Tx,
	grouping store.ReservationPageGrouping,
	includeMembers bool,
) (members []store.ReservationPageMember, versions []store.ReservationPageVersion, err error) {
	query := reservationPageIndexTimeSQL
	if grouping == store.ReservationPageGroupingSeries {
		query = reservationPageIndexSeriesSQL
		if !includeMembers {
			query = reservationPageRevisionSeriesSQL
		}
	}
	rows, err := tx.QueryContext(ctx, query)
	if err != nil {
		return nil, nil, err
	}
	defer func() {
		if closeErr := rows.Close(); err == nil && closeErr != nil {
			err = closeErr
		}
	}()
	if includeMembers {
		members = make([]store.ReservationPageMember, 0)
	}
	versions = make([]store.ReservationPageVersion, 0)
	for rows.Next() {
		entry, err := scanMySQLPageIndexRow(rows, grouping == store.ReservationPageGroupingSeries)
		if err != nil {
			return nil, nil, err
		}
		member, err := store.ReservationPageMemberFromDetails(entry.Detail)
		if err != nil {
			return nil, nil, err
		}
		member.Series = entry.Series
		if includeMembers {
			members = append(members, member)
		}
		versions = append(versions, mysqlPageVersion(member, entry))
	}
	if err := rows.Err(); err != nil {
		return nil, nil, err
	}
	return members, versions, nil
}

func scanMySQLPageIndexRow(scanner interface{ Scan(...any) error }, series bool) (mysqlPageIndexRow, error) {
	var entry mysqlPageIndexRow
	var r, s = &entry.Detail.Reservation, &entry.Detail.Snapshot
	var base, overrides []byte
	var ruleID, dedupID sql.NullInt64
	var dedupSimilarity sql.NullFloat64
	var intentAction, epgName, epgSeriesKey, seriesValue sql.NullString
	var intentUpdatedAt, overridesUpdatedAt sql.NullTime
	args := []any{
		&r.Site, &r.ProgramID, &ruleID, &r.UpdatedAt, &dedupID, &dedupSimilarity, &base,
		&s.Title, &s.StartAt, &s.DurationMs, &s.ChannelType, &s.ServiceName, &entry.SnapshotUpdatedAt,
		&intentAction, &intentUpdatedAt, &overrides, &overridesUpdatedAt, &entry.Detail.NeverRecorded,
	}
	if series {
		args = append(args, &epgName, &epgSeriesKey, &seriesValue)
	}
	err := scanner.Scan(args...)
	if err != nil {
		return mysqlPageIndexRow{}, err
	}
	ruleIDPtr, dedupIDPtr := nullableInt64(ruleID), nullableInt64(dedupID)
	r.RuleID, r.DedupMatchRecordingID = ruleIDPtr, dedupIDPtr
	r.DedupSimilarity = nullableFloat32(dedupSimilarity)
	r.Base, entry.Detail.Overrides = base, overrides
	entry.Detail.IntentAction = reservationPageNullableString(intentAction)
	entry.IntentUpdatedAt, entry.OverridesUpdatedAt = reservationPageNullableTime(intentUpdatedAt), reservationPageNullableTime(overridesUpdatedAt)
	entry.EPGName, entry.EPGSeriesKey, entry.Series = reservationPageNullableString(epgName), reservationPageNullableString(epgSeriesKey), reservationPageNullableString(seriesValue)
	return entry, nil
}

func mysqlPageVersion(member store.ReservationPageMember, entry mysqlPageIndexRow) store.ReservationPageVersion {
	return store.ReservationPageVersion{
		Member: member, ReservationUpdatedAt: entry.Detail.Reservation.UpdatedAt,
		SnapshotUpdatedAt: entry.SnapshotUpdatedAt, IntentUpdatedAt: entry.IntentUpdatedAt,
		OverridesUpdatedAt: entry.OverridesUpdatedAt, EPGName: entry.EPGName, EPGSeriesKey: entry.EPGSeriesKey,
	}
}

func mysqlReservationPageRuleVersions(ctx context.Context, tx *sql.Tx) (result []store.ReservationPageRuleVersion, err error) {
	rows, err := tx.QueryContext(ctx, reservationPageRulesSQL)
	if err != nil {
		return nil, err
	}
	defer func() {
		if closeErr := rows.Close(); err == nil && closeErr != nil {
			err = closeErr
		}
	}()
	result = make([]store.ReservationPageRuleVersion, 0)
	for rows.Next() {
		var rule store.ReservationPageRuleVersion
		var valueKey, keywordKey sql.NullString
		if err := rows.Scan(&rule.ID, &rule.Key, &rule.Value, &rule.Keyword, &rule.Priority,
			&valueKey, &keywordKey, &rule.UpdatedAt); err != nil {
			return nil, err
		}
		rule.ValueKey, rule.KeywordKey = reservationPageNullableString(valueKey), reservationPageNullableString(keywordKey)
		result = append(result, rule)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return result, nil
}

func nullableInt64(value sql.NullInt64) *int64 {
	if !value.Valid {
		return nil
	}
	return &value.Int64
}

func nullableFloat32(value sql.NullFloat64) *float32 {
	if !value.Valid {
		return nil
	}
	converted := float32(value.Float64)
	return &converted
}

func reservationPageNullableString(value sql.NullString) *string {
	if !value.Valid {
		return nil
	}
	return &value.String
}

func reservationPageNullableTime(value sql.NullTime) *time.Time {
	if !value.Valid {
		return nil
	}
	return &value.Time
}

var _ store.Reservations = (*Reservations)(nil)
