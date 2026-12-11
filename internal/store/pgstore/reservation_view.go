package pgstore

import (
	"context"
	"fmt"

	"github.com/jackc/pgx/v5"

	"github.com/fetburner/rokuban/internal/db/sqlcgen"
	"github.com/fetburner/rokuban/internal/store"
)

// ReadReservationView は PoC（#2417 B 案）。全予約の compact な索引を読み、pick が選んだ
// キーの詳細だけを同じ読み取り時点で読む。集計と絞り込みは呼び出し側（API）が索引で行う。
func (s *Reservations) ReadReservationView(
	ctx context.Context,
	grouping store.ReservationPageGrouping,
	pick func([]store.ReservationPageMember) ([]store.ReservationPageKey, error),
) ([]store.ReservationPageMember, []store.ReservationDetails, error) {
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return nil, nil, fmt.Errorf("beginning reservation view snapshot: %w", err)
	}
	defer rollback(tx)
	q := sqlcgen.New(tx)

	members, err := pgReservationViewIndex(ctx, q, grouping)
	if err != nil {
		return nil, nil, fmt.Errorf("reading reservation view index: %w", err)
	}
	keys, err := pick(members)
	if err != nil {
		return nil, nil, err
	}
	var details []store.ReservationDetails
	if len(keys) > 0 {
		sites := make([]string, len(keys))
		programIDs := make([]int64, len(keys))
		for i, key := range keys {
			sites[i], programIDs[i] = key.Site, key.ProgramID
		}
		rows, err := q.ListReservationDetailsByKeys(ctx, sqlcgen.ListReservationDetailsByKeysParams{Sites: sites, ProgramIds: programIDs})
		if err != nil {
			return nil, nil, fmt.Errorf("reading reservation view details: %w", err)
		}
		details = make([]store.ReservationDetails, 0, len(rows))
		for _, row := range rows {
			details = append(details, reservationDetails(row.Reservation, row.ProgramSnapshot, row.Overrides,
				row.IntentAction, row.NeverRecorded, row.Series))
		}
	}
	if err := tx.Commit(ctx); err != nil {
		return nil, nil, fmt.Errorf("committing reservation view snapshot: %w", err)
	}
	return members, details, nil
}

func pgReservationViewIndex(ctx context.Context, q *sqlcgen.Queries, grouping store.ReservationPageGrouping) ([]store.ReservationPageMember, error) {
	if grouping == store.ReservationPageGroupingSeries {
		rows, err := q.ListReservationsPageIndexSeries(ctx)
		if err != nil {
			return nil, err
		}
		members := make([]store.ReservationPageMember, 0, len(rows))
		for _, row := range rows {
			member, err := store.ReservationPageMemberFromDetails(pgReservationPageDetail(row.Site, row.ProgramID, row.RuleID,
				row.ReservationUpdatedAt, row.DedupMatchRecordingID, row.DedupSimilarity, row.Base, row.Title, row.StartAt,
				row.DurationMs, row.ChannelType, row.ServiceName, row.Overrides, row.IntentAction, row.NeverRecorded, row.Series))
			if err != nil {
				return nil, err
			}
			members = append(members, member)
		}
		return members, nil
	}
	rows, err := q.ListReservationsPageIndexTime(ctx)
	if err != nil {
		return nil, err
	}
	members := make([]store.ReservationPageMember, 0, len(rows))
	for _, row := range rows {
		member, err := store.ReservationPageMemberFromDetails(pgReservationPageDetail(row.Site, row.ProgramID, row.RuleID,
			row.ReservationUpdatedAt, row.DedupMatchRecordingID, row.DedupSimilarity, row.Base, row.Title, row.StartAt,
			row.DurationMs, row.ChannelType, row.ServiceName, row.Overrides, row.IntentAction, row.NeverRecorded, nil))
		if err != nil {
			return nil, err
		}
		members = append(members, member)
	}
	return members, nil
}
