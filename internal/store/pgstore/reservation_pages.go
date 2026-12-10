package pgstore

import (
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
	if err := store.ValidateReservationPageRequest(request); err != nil {
		return store.ReservationPage{}, err
	}
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return store.ReservationPage{}, fmt.Errorf("beginning reservation page snapshot: %w", err)
	}
	defer rollback(tx)

	q := sqlcgen.New(tx)
	var members []store.ReservationPageMember
	var versions []store.ReservationPageVersion
	var rules []store.ReservationPageRuleVersion
	members, versions, err = pgReservationPageIndex(ctx, q, request.Grouping, request.After == nil)
	if err != nil {
		return store.ReservationPage{}, fmt.Errorf("reading reservation page index: %w", err)
	}
	if request.Grouping == store.ReservationPageGroupingSeries {
		rules, err = pgReservationPageRuleVersions(ctx, q)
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
	page := store.AssembleReservationPage(request, members, revision, details)
	if err := tx.Commit(ctx); err != nil {
		return store.ReservationPage{}, fmt.Errorf("committing reservation page snapshot: %w", err)
	}
	return page, nil
}

func pgReservationPageIndex(
	ctx context.Context,
	q *sqlcgen.Queries,
	grouping store.ReservationPageGrouping,
	includeMembers bool,
) ([]store.ReservationPageMember, []store.ReservationPageVersion, error) {
	if grouping == store.ReservationPageGroupingSeries {
		if includeMembers {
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
		rows, err := q.ListReservationsPageRevisionSeries(ctx)
		if err != nil {
			return nil, nil, err
		}
		versions := make([]store.ReservationPageVersion, 0, len(rows))
		for _, row := range rows {
			detail := pgReservationPageDetail(row.Site, row.ProgramID, row.RuleID, row.ReservationUpdatedAt,
				row.DedupMatchRecordingID, row.DedupSimilarity, row.Base, row.Title, row.StartAt, row.DurationMs,
				row.ChannelType, row.ServiceName, row.Overrides, row.IntentAction, row.NeverRecorded, nil)
			member, err := store.ReservationPageMemberFromDetails(detail)
			if err != nil {
				return nil, nil, err
			}
			versions = append(versions, pgReservationPageVersion(member, row.ReservationUpdatedAt, row.SnapshotUpdatedAt,
				row.IntentUpdatedAt, row.OverridesUpdatedAt, &row.EpgName, row.EpgSeriesKey))
		}
		return nil, versions, nil
	}
	return pgReservationPageTimeIndex(ctx, q, includeMembers)
}

func pgReservationPageTimeIndex(
	ctx context.Context,
	q *sqlcgen.Queries,
	includeMembers bool,
) ([]store.ReservationPageMember, []store.ReservationPageVersion, error) {
	rows, err := q.ListReservationsPageIndexTime(ctx)
	if err != nil {
		return nil, nil, err
	}
	var members []store.ReservationPageMember
	if includeMembers {
		members = make([]store.ReservationPageMember, 0, len(rows))
	}
	versions := make([]store.ReservationPageVersion, 0, len(rows))
	for _, row := range rows {
		detail := pgReservationPageDetail(row.Site, row.ProgramID, row.RuleID, row.ReservationUpdatedAt,
			row.DedupMatchRecordingID, row.DedupSimilarity, row.Base, row.Title, row.StartAt, row.DurationMs,
			row.ChannelType, row.ServiceName, row.Overrides, row.IntentAction, row.NeverRecorded, nil)
		member, err := store.ReservationPageMemberFromDetails(detail)
		if err != nil {
			return nil, nil, err
		}
		if includeMembers {
			members = append(members, member)
		}
		versions = append(versions, pgReservationPageVersion(member, row.ReservationUpdatedAt, row.SnapshotUpdatedAt,
			row.IntentUpdatedAt, row.OverridesUpdatedAt, nil, nil))
	}
	return members, versions, nil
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
	params := sqlcgen.ListReservationsPageTimeParams{Limit: limit}
	if after != nil {
		params.AfterStartAt, params.AfterSite, params.AfterProgramID = &after.StartAt, &after.Site, &after.ProgramID
	}
	rows, err := q.ListReservationsPageTime(ctx, params)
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

var _ store.Reservations = (*Reservations)(nil)
