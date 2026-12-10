package mysqlstore

import (
	"bytes"
	"context"
	"database/sql"
	"fmt"
	"time"

	"github.com/fetburner/rokuban/internal/store"
)

const reservationPageIndexTimeSQL = `
SELECT r.site, r.program_id, r.rule_id, r.updated_at,
       r.dedup_match_recording_id, r.dedup_similarity, r.base,
       s.title, s.start_at, s.duration_ms, s.channel_type, s.service_name, s.updated_at,
       i.action, i.updated_at, o.overrides, o.updated_at,
       (` + reservationMissingEvent + ` AND NOT EXISTS (
         SELECT 1 FROM recordings rec
         WHERE rec.site = s.site AND rec.network_id = s.network_id
           AND rec.service_id = s.service_id AND rec.event_id = s.event_id
       )) AS never_recorded
` + reservationJoins + `
ORDER BY s.start_at, r.site, r.program_id`

const reservationPageIndexSeriesSQL = `
SELECT r.site, r.program_id, r.rule_id, r.updated_at,
       r.dedup_match_recording_id, r.dedup_similarity, r.base,
       s.title, s.start_at, s.duration_ms, s.channel_type, s.service_name, s.updated_at,
       i.action, i.updated_at, o.overrides, o.updated_at,
       (` + reservationMissingEvent + ` AND NOT EXISTS (
         SELECT 1 FROM recordings rec
         WHERE rec.site = s.site AND rec.network_id = s.network_id
           AND rec.service_id = s.service_id AND rec.event_id = s.event_id
       )) AS never_recorded,
       ep.search_name, ep.series_key,
       (SELECT eps.value FROM epg_program_series eps
        WHERE eps.site = r.site AND eps.program_id = r.program_id) AS series
` + reservationJoins + `
LEFT JOIN epg_programs ep ON ep.site = r.site AND ep.program_id = r.program_id
ORDER BY s.start_at, r.site, r.program_id`

const reservationPageRevisionSeriesSQL = `
SELECT r.site, r.program_id, r.rule_id, r.updated_at,
       r.dedup_match_recording_id, r.dedup_similarity, r.base,
       s.title, s.start_at, s.duration_ms, s.channel_type, s.service_name, s.updated_at,
       i.action, i.updated_at, o.overrides, o.updated_at,
       (` + reservationMissingEvent + ` AND NOT EXISTS (
         SELECT 1 FROM recordings rec
         WHERE rec.site = s.site AND rec.network_id = s.network_id
           AND rec.service_id = s.service_id AND rec.event_id = s.event_id
       )) AS never_recorded,
       ep.search_name, ep.series_key, NULL AS series
` + reservationJoins + `
LEFT JOIN epg_programs ep ON ep.site = r.site AND ep.program_id = r.program_id
ORDER BY s.start_at, r.site, r.program_id`

const reservationPageRulesSQL = `
SELECT id, ` + "`key`" + `, value, keyword, priority, value_key, keyword_key, updated_at
FROM label_rules
ORDER BY id`

const reservationPageTimeFirstSQL = `
WITH page AS (
  SELECT r.site, r.program_id, s.start_at
  FROM reservations r
  JOIN program_snapshots s USING (site, program_id)
  ORDER BY s.start_at, r.site, r.program_id
  LIMIT ?
)
SELECT r.site, r.program_id, r.rule_id, r.base, r.created_at, r.updated_at,
       r.dedup_match_recording_id, r.dedup_similarity, s.title, s.start_at, s.duration_ms,
       s.channel_type, s.service_name, o.overrides, i.action,
       (` + reservationMissingEvent + ` AND NOT EXISTS (
         SELECT 1 FROM recordings rec
         WHERE rec.site = s.site AND rec.network_id = s.network_id
           AND rec.service_id = s.service_id AND rec.event_id = s.event_id
       )), NULL AS series
FROM page pg
JOIN reservations r ON r.site = pg.site AND r.program_id = pg.program_id
JOIN program_snapshots s ON s.site = r.site AND s.program_id = r.program_id
LEFT JOIN program_intents i ON i.site = r.site AND i.program_id = r.program_id
LEFT JOIN program_overrides o ON o.site = r.site AND o.program_id = r.program_id
ORDER BY pg.start_at, pg.site, pg.program_id`

const reservationPageTimeAfterSQL = `
WITH page AS (
  SELECT r.site, r.program_id, s.start_at
  FROM reservations r
  JOIN program_snapshots s USING (site, program_id)
  WHERE (s.start_at, r.site, r.program_id) > (?, ?, ?)
  ORDER BY s.start_at, r.site, r.program_id
  LIMIT ?
)
SELECT r.site, r.program_id, r.rule_id, r.base, r.created_at, r.updated_at,
       r.dedup_match_recording_id, r.dedup_similarity, s.title, s.start_at, s.duration_ms,
       s.channel_type, s.service_name, o.overrides, i.action,
       (` + reservationMissingEvent + ` AND NOT EXISTS (
         SELECT 1 FROM recordings rec
         WHERE rec.site = s.site AND rec.network_id = s.network_id
           AND rec.service_id = s.service_id AND rec.event_id = s.event_id
       )), NULL AS series
FROM page pg
JOIN reservations r ON r.site = pg.site AND r.program_id = pg.program_id
JOIN program_snapshots s ON s.site = r.site AND s.program_id = r.program_id
LEFT JOIN program_intents i ON i.site = r.site AND i.program_id = r.program_id
LEFT JOIN program_overrides o ON o.site = r.site AND o.program_id = r.program_id
ORDER BY pg.start_at, pg.site, pg.program_id`

const reservationPageSeriesAfterSQL = `
WITH page AS (
  SELECT r.site, r.program_id, s.start_at
  FROM reservations r
  JOIN program_snapshots s USING (site, program_id)
  WHERE (s.start_at, r.site, r.program_id) > (?, ?, ?)
  ORDER BY s.start_at, r.site, r.program_id
  LIMIT ?
)
SELECT r.site, r.program_id, r.rule_id, r.base, r.created_at, r.updated_at,
       r.dedup_match_recording_id, r.dedup_similarity, s.title, s.start_at, s.duration_ms,
       s.channel_type, s.service_name, o.overrides, i.action,
       (` + reservationMissingEvent + ` AND NOT EXISTS (
         SELECT 1 FROM recordings rec
         WHERE rec.site = s.site AND rec.network_id = s.network_id
           AND rec.service_id = s.service_id AND rec.event_id = s.event_id
       )),
       (SELECT eps.value FROM epg_program_series eps
        WHERE eps.site = r.site AND eps.program_id = r.program_id) AS series
FROM page pg
JOIN reservations r ON r.site = pg.site AND r.program_id = pg.program_id
JOIN program_snapshots s ON s.site = r.site AND s.program_id = r.program_id
LEFT JOIN program_intents i ON i.site = r.site AND i.program_id = r.program_id
LEFT JOIN program_overrides o ON o.site = r.site AND o.program_id = r.program_id
ORDER BY pg.start_at, pg.site, pg.program_id`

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
	if err := validateMySQLReservationPageRequest(request); err != nil {
		return store.ReservationPage{}, err
	}
	tx, err := s.db.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelRepeatableRead, ReadOnly: true})
	if err != nil {
		return store.ReservationPage{}, fmt.Errorf("beginning reservation page snapshot: %w", err)
	}
	defer func() { _ = tx.Rollback() }()

	page := store.ReservationPage{}
	var versions []store.ReservationPageVersion
	var rules []store.ReservationPageRuleVersion
	if request.After == nil {
		page.Members, versions, err = mysqlReservationPageIndex(ctx, tx, request.Grouping)
	} else {
		versions, err = mysqlReservationPageRevision(ctx, tx, request.Grouping)
	}
	if err != nil {
		return store.ReservationPage{}, fmt.Errorf("reading reservation page index: %w", err)
	}
	if request.Grouping == store.ReservationPageGroupingSeries {
		rules, err = mysqlReservationPageRuleVersions(ctx, tx)
		if err != nil {
			return store.ReservationPage{}, fmt.Errorf("reading reservation page rule inputs: %w", err)
		}
	}
	page.Revision, err = store.ReservationPageRevision(request.Grouping, versions, rules)
	if err != nil {
		return store.ReservationPage{}, err
	}
	if request.After != nil && len(request.ExpectedRevision) != 32 {
		return store.ReservationPage{}, fmt.Errorf("reservation page cursor is missing its revision")
	}
	if request.After != nil && !bytes.Equal(request.ExpectedRevision, page.Revision) {
		return store.ReservationPage{}, store.ErrStaleReservationPage
	}
	if request.After == nil {
		page.TotalCount = int64(len(page.Members))
		page.CapacityWindowStart, page.CapacityWindowEnd = store.ReservationPageCapacityWindow(page.Members)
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
	if request.After == nil && request.Grouping == store.ReservationPageGroupingSeries {
		store.ReservationPageAttachSeries(page.Members, details)
	}
	if len(details) > request.Limit {
		details = details[:request.Limit]
		last := details[len(details)-1]
		page.Next = &store.ReservationPageKey{StartAt: last.Snapshot.StartAt, Site: last.Reservation.Site, ProgramID: last.Reservation.ProgramID}
	}
	page.Items = details
	if err := tx.Commit(); err != nil {
		return store.ReservationPage{}, fmt.Errorf("committing reservation page snapshot: %w", err)
	}
	return page, nil
}

func mysqlReservationPageIndex(
	ctx context.Context,
	tx *sql.Tx,
	grouping store.ReservationPageGrouping,
) (members []store.ReservationPageMember, versions []store.ReservationPageVersion, err error) {
	query := reservationPageIndexTimeSQL
	if grouping == store.ReservationPageGroupingSeries {
		query = reservationPageIndexSeriesSQL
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
	members = make([]store.ReservationPageMember, 0)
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
		members = append(members, member)
		versions = append(versions, mysqlPageVersion(member, entry))
	}
	if err := rows.Err(); err != nil {
		return nil, nil, err
	}
	return members, versions, nil
}

func mysqlReservationPageRevision(
	ctx context.Context,
	tx *sql.Tx,
	grouping store.ReservationPageGrouping,
) (versions []store.ReservationPageVersion, err error) {
	query := reservationPageIndexTimeSQL
	if grouping == store.ReservationPageGroupingSeries {
		query = reservationPageRevisionSeriesSQL
	}
	rows, err := tx.QueryContext(ctx, query)
	if err != nil {
		return nil, err
	}
	defer func() {
		if closeErr := rows.Close(); err == nil && closeErr != nil {
			err = closeErr
		}
	}()
	versions = make([]store.ReservationPageVersion, 0)
	for rows.Next() {
		entry, err := scanMySQLPageIndexRow(rows, grouping == store.ReservationPageGroupingSeries)
		if err != nil {
			return nil, err
		}
		member, err := store.ReservationPageMemberFromDetails(entry.Detail)
		if err != nil {
			return nil, err
		}
		member.Series = nil
		versions = append(versions, mysqlPageVersion(member, entry))
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return versions, nil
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

func validateMySQLReservationPageRequest(request store.ReservationPageRequest) error {
	if request.Limit < 1 || request.Limit > store.MaxReservationPageSize {
		return fmt.Errorf("reservation page limit must be between 1 and %d", store.MaxReservationPageSize)
	}
	if request.Grouping != store.ReservationPageGroupingTime && request.Grouping != store.ReservationPageGroupingSeries {
		return fmt.Errorf("invalid reservation page grouping %q", request.Grouping)
	}
	if request.After == nil && len(request.ExpectedRevision) != 0 {
		return fmt.Errorf("reservation page revision supplied without a cursor")
	}
	if request.After != nil && len(request.ExpectedRevision) != 32 {
		return fmt.Errorf("reservation page cursor is missing its revision")
	}
	return nil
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
