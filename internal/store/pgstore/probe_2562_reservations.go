// Diagnostic-branch-only adapter. It changes only the SQL text used by the
// generated reader, preserving the production mapper and HTTP response path.
package pgstore

import (
	"context"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fetburner/rokuban/internal/db/sqlcgen"
	"github.com/fetburner/rokuban/internal/store"
)

type probe2562Reservations struct {
	*Reservations
	q *sqlcgen.Queries
}

type probe2562DB struct {
	*pgxpool.Pool
	query string
}

func (d probe2562DB) Query(ctx context.Context, _ string, args ...any) (pgx.Rows, error) {
	return d.Pool.Query(ctx, d.query, args...)
}

func NewProbe2562Reservations(pool *pgxpool.Pool, sql string) store.Reservations {
	return &probe2562Reservations{Reservations: NewReservations(pool), q: sqlcgen.New(probe2562DB{Pool: pool, query: sql})}
}

func (r *probe2562Reservations) ListReservations(ctx context.Context) ([]store.ReservationDetails, error) {
	rows, err := r.q.ListReservationsFull(ctx)
	if err != nil {
		return nil, err
	}
	out := make([]store.ReservationDetails, 0, len(rows))
	for _, row := range rows {
		out = append(out, reservationDetails(row.Reservation, row.ProgramSnapshot, row.Overrides, row.IntentAction, row.NeverRecorded, row.Series))
	}
	return out, nil
}
