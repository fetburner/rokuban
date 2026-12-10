package pgstore

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/fetburner/rokuban/internal/db/sqlcgen"
	"github.com/fetburner/rokuban/internal/store"
)

func (s *Reservations) ListReservationsPage(ctx context.Context, request store.ReservationPageRequest) (store.ReservationPage, error) {
	if err := validateReservationPageRequest(request); err != nil {
		return store.ReservationPage{}, err
	}
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return store.ReservationPage{}, fmt.Errorf("beginning reservation page snapshot: %w", err)
	}
	defer rollback(tx)

	q := sqlcgen.New(tx)
	page := store.ReservationPage{}
	var versions []store.ReservationPageVersion
	var rules []store.ReservationPageRuleVersion
	if request.After == nil {
		page.Members, versions, err = pgReservationPageIndex(ctx, q, request.Grouping)
	} else {
		versions, err = pgReservationPageRevision(ctx, q, request.Grouping)
	}
	if err != nil {
		return store.ReservationPage{}, fmt.Errorf("reading reservation page index: %w", err)
	}
	if request.Grouping == store.ReservationPageGroupingSeries {
		rules, err = pgReservationPageRuleVersions(ctx, q)
		if err != nil {
			return store.ReservationPage{}, fmt.Errorf("reading reservation page rule inputs: %w", err)
		}
	}
	page.Revision, err = store.ReservationPageRevision(request.Grouping, versions, rules)
	if err != nil {
		return store.ReservationPage{}, err
	}
	if request.After != nil && len(request.ExpectedRevision) != 32 {
		return store.ReservationPage{}, fmt.Errorf("invalid reservation page revision")
	}
	if request.After != nil && !bytes.Equal(request.ExpectedRevision, page.Revision) {
		return store.ReservationPage{}, store.ErrStaleReservationPage
	}
	if request.After == nil {
		page.TotalCount = int64(len(page.Members))
		page.CapacityWindowStart, page.CapacityWindowEnd = store.ReservationPageCapacityWindow(page.Members)
	}

	limit := int32(request.Limit + 1)
	var details []store.ReservationDetails
	if request.After != nil && request.Grouping == store.ReservationPageGroupingSeries {
		details, err = pgReservationPageSeriesRows(ctx, q, *request.After, limit)
	} else {
		details, err = pgReservationPageTimeRows(ctx, q, request.After, limit)
	}
	if err != nil {
		return store.ReservationPage{}, fmt.Errorf("reading reservation page details: %w", err)
	}
	if request.After == nil && request.Grouping == store.ReservationPageGroupingSeries {
		store.ReservationPageAttachSeries(page.Members, details)
	}
	if len(details) > request.Limit {
		details = details[:request.Limit]
		last := details[len(details)-1]
		page.Next = &store.ReservationPageKey{
			StartAt: last.Snapshot.StartAt, Site: last.Reservation.Site, ProgramID: last.Reservation.ProgramID,
		}
	}
	page.Items = details
	if err := tx.Commit(ctx); err != nil {
		return store.ReservationPage{}, fmt.Errorf("committing reservation page snapshot: %w", err)
	}
	return page, nil
}

func pgReservationPageIndex(
	ctx context.Context,
	q *sqlcgen.Queries,
	grouping store.ReservationPageGrouping,
) ([]store.ReservationPageMember, []store.ReservationPageVersion, error) {
	if grouping == store.ReservationPageGroupingSeries {
		rows, err := q.ListReservationsPageIndexSeries(ctx)
		if err != nil {
			return nil, nil, err
		}
		members := make([]store.ReservationPageMember, 0, len(rows))
		versions := make([]store.ReservationPageVersion, 0, len(rows))
		for _, row := range rows {
			detail := pgReservationPageDetail(row.Site, row.ProgramID, row.RuleID, row.ReservationUpdatedAt,
				row.DedupMatchRecordingID, row.DedupSimilarity, row.Base, row.Title, row.StartAt, row.DurationMs,
				row.ChannelType, row.ServiceName, row.Overrides, row.IntentAction, row.NeverRecorded, row.Series)
			member, err := store.ReservationPageMemberFromDetails(detail)
			if err != nil {
				return nil, nil, err
			}
			members = append(members, member)
			versions = append(versions, pgReservationPageVersion(member, row.ReservationUpdatedAt, row.SnapshotUpdatedAt,
				row.IntentUpdatedAt, row.OverridesUpdatedAt, &row.EpgName, row.EpgSeriesKey))
		}
		return members, versions, nil
	}
	rows, err := q.ListReservationsPageIndexTime(ctx)
	if err != nil {
		return nil, nil, err
	}
	members := make([]store.ReservationPageMember, 0, len(rows))
	versions := make([]store.ReservationPageVersion, 0, len(rows))
	for _, row := range rows {
		detail := pgReservationPageDetail(row.Site, row.ProgramID, row.RuleID, row.ReservationUpdatedAt,
			row.DedupMatchRecordingID, row.DedupSimilarity, row.Base, row.Title, row.StartAt, row.DurationMs,
			row.ChannelType, row.ServiceName, row.Overrides, row.IntentAction, row.NeverRecorded, nil)
		member, err := store.ReservationPageMemberFromDetails(detail)
		if err != nil {
			return nil, nil, err
		}
		members = append(members, member)
		versions = append(versions, pgReservationPageVersion(member, row.ReservationUpdatedAt, row.SnapshotUpdatedAt,
			row.IntentUpdatedAt, row.OverridesUpdatedAt, nil, nil))
	}
	return members, versions, nil
}

func pgReservationPageRevision(
	ctx context.Context,
	q *sqlcgen.Queries,
	grouping store.ReservationPageGrouping,
) ([]store.ReservationPageVersion, error) {
	if grouping == store.ReservationPageGroupingSeries {
		rows, err := q.ListReservationsPageRevisionSeries(ctx)
		if err != nil {
			return nil, err
		}
		versions := make([]store.ReservationPageVersion, 0, len(rows))
		for _, row := range rows {
			detail := pgReservationPageDetail(row.Site, row.ProgramID, row.RuleID, row.ReservationUpdatedAt,
				row.DedupMatchRecordingID, row.DedupSimilarity, row.Base, row.Title, row.StartAt, row.DurationMs,
				row.ChannelType, row.ServiceName, row.Overrides, row.IntentAction, row.NeverRecorded, nil)
			member, err := store.ReservationPageMemberFromDetails(detail)
			if err != nil {
				return nil, err
			}
			versions = append(versions, pgReservationPageVersion(member, row.ReservationUpdatedAt, row.SnapshotUpdatedAt,
				row.IntentUpdatedAt, row.OverridesUpdatedAt, &row.EpgName, row.EpgSeriesKey))
		}
		return versions, nil
	}
	rows, err := q.ListReservationsPageRevisionTime(ctx)
	if err != nil {
		return nil, err
	}
	versions := make([]store.ReservationPageVersion, 0, len(rows))
	for _, row := range rows {
		detail := pgReservationPageDetail(row.Site, row.ProgramID, row.RuleID, row.ReservationUpdatedAt,
			row.DedupMatchRecordingID, row.DedupSimilarity, row.Base, row.Title, row.StartAt, row.DurationMs,
			row.ChannelType, row.ServiceName, row.Overrides, row.IntentAction, row.NeverRecorded, nil)
		member, err := store.ReservationPageMemberFromDetails(detail)
		if err != nil {
			return nil, err
		}
		versions = append(versions, pgReservationPageVersion(member, row.ReservationUpdatedAt, row.SnapshotUpdatedAt,
			row.IntentUpdatedAt, row.OverridesUpdatedAt, nil, nil))
	}
	return versions, nil
}

func pgReservationPageRuleVersions(ctx context.Context, q *sqlcgen.Queries) ([]store.ReservationPageRuleVersion, error) {
	rows, err := q.ListReservationPageRuleVersions(ctx)
	if err != nil {
		return nil, err
	}
	result := make([]store.ReservationPageRuleVersion, 0, len(rows))
	for _, row := range rows {
		result = append(result, store.ReservationPageRuleVersion{
			ID: row.ID, Key: row.Key, Value: row.Value, Keyword: row.Keyword, Priority: row.Priority,
			ValueKey: row.ValueKey, KeywordKey: row.KeywordKey, UpdatedAt: row.UpdatedAt,
		})
	}
	return result, nil
}

func pgReservationPageVersion(
	member store.ReservationPageMember,
	reservationUpdatedAt, snapshotUpdatedAt time.Time,
	intentUpdatedAt, overridesUpdatedAt *time.Time,
	epgName, epgSeriesKey *string,
) store.ReservationPageVersion {
	return store.ReservationPageVersion{
		Member: member, ReservationUpdatedAt: reservationUpdatedAt, SnapshotUpdatedAt: snapshotUpdatedAt,
		IntentUpdatedAt: intentUpdatedAt, OverridesUpdatedAt: overridesUpdatedAt,
		EPGName: epgName, EPGSeriesKey: epgSeriesKey,
	}
}

func pgReservationPageDetail(
	site string,
	programID int64,
	ruleID *int64,
	updatedAt time.Time,
	dedupMatchRecordingID *int64,
	dedupSimilarity pgtype.Float4,
	base json.RawMessage,
	title string,
	startAt time.Time,
	durationMs int64,
	channelType string,
	serviceName string,
	overrides json.RawMessage,
	intentAction *string,
	neverRecorded bool,
	series *string,
) store.ReservationDetails {
	var similarity *float32
	if dedupSimilarity.Valid {
		value := dedupSimilarity.Float32
		similarity = &value
	}
	return store.ReservationDetails{
		Reservation: store.ReservationRecord{
			Site: site, ProgramID: programID, RuleID: ruleID, Base: base,
			UpdatedAt: updatedAt, DedupMatchRecordingID: dedupMatchRecordingID, DedupSimilarity: similarity,
		},
		Snapshot: store.ProgramSnapshot{
			Title: title, StartAt: startAt, DurationMs: durationMs,
			ChannelType: channelType, ServiceName: serviceName,
		},
		Overrides: overrides, IntentAction: intentAction, NeverRecorded: neverRecorded, Series: series,
	}
}

func pgReservationPageTimeRows(
	ctx context.Context,
	q *sqlcgen.Queries,
	after *store.ReservationPageKey,
	limit int32,
) ([]store.ReservationDetails, error) {
	var result []store.ReservationDetails
	if after == nil {
		rows, err := q.ListReservationsPageTimeFirst(ctx, limit)
		if err != nil {
			return nil, err
		}
		result = make([]store.ReservationDetails, 0, len(rows))
		for _, row := range rows {
			result = append(result, reservationDetails(row.Reservation, row.ProgramSnapshot, row.Overrides,
				row.IntentAction, row.NeverRecorded, row.Series))
		}
		return result, nil
	}
	rows, err := q.ListReservationsPageTimeAfter(ctx, sqlcgen.ListReservationsPageTimeAfterParams{
		Column1: after.StartAt, Column2: after.Site, Column3: after.ProgramID, Limit: limit,
	})
	if err != nil {
		return nil, err
	}
	result = make([]store.ReservationDetails, 0, len(rows))
	for _, row := range rows {
		result = append(result, reservationDetails(row.Reservation, row.ProgramSnapshot, row.Overrides,
			row.IntentAction, row.NeverRecorded, row.Series))
	}
	return result, nil
}

func pgReservationPageSeriesRows(
	ctx context.Context,
	q *sqlcgen.Queries,
	after store.ReservationPageKey,
	limit int32,
) ([]store.ReservationDetails, error) {
	rows, err := q.ListReservationsPageSeriesAfter(ctx, sqlcgen.ListReservationsPageSeriesAfterParams{
		Column1: after.StartAt, Column2: after.Site, Column3: after.ProgramID, Limit: limit,
	})
	if err != nil {
		return nil, err
	}
	result := make([]store.ReservationDetails, 0, len(rows))
	for _, row := range rows {
		result = append(result, reservationDetails(row.Reservation, row.ProgramSnapshot, row.Overrides,
			row.IntentAction, row.NeverRecorded, row.Series))
	}
	return result, nil
}

func validateReservationPageRequest(request store.ReservationPageRequest) error {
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

var _ store.Reservations = (*Reservations)(nil)
