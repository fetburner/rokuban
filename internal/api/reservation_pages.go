package api

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strings"
	"time"

	"github.com/fetburner/rokuban/internal/store"
)

const reservationPageCursorVersion = 1

type reservationPageCursor struct {
	Version   int                           `json:"v"`
	Grouping  store.ReservationPageGrouping `json:"g"`
	Limit     int                           `json:"l"`
	StartAt   time.Time                     `json:"t"`
	Site      string                        `json:"s"`
	ProgramID *int64                        `json:"p"`
	Revision  []byte                        `json:"r"`
}

// ListReservationPages serves the reservation page API. The legacy array
// endpoint remains unchanged for screens that need complete membership.
func (h *Server) ListReservationPages(
	ctx context.Context,
	request ListReservationPagesRequestObject,
) (ListReservationPagesResponseObject, error) {
	limit := store.DefaultReservationPageSize
	grouping := store.ReservationPageGroupingTime
	if request.Params.Limit != nil {
		limit = *request.Params.Limit
	}
	if request.Params.Grouping != nil {
		grouping = store.ReservationPageGrouping(*request.Params.Grouping)
	}
	if limit < 1 || limit > store.MaxReservationPageSize {
		return ListReservationPages400JSONResponse{Error: fmt.Sprintf("limit must be between 1 and %d", store.MaxReservationPageSize)}, nil
	}
	if grouping != store.ReservationPageGroupingTime && grouping != store.ReservationPageGroupingSeries {
		return ListReservationPages400JSONResponse{Error: "grouping must be time or series"}, nil
	}

	var cursor *reservationPageCursor
	if request.Params.Cursor != nil {
		decoded, err := decodeReservationPageCursor(*request.Params.Cursor)
		if err != nil {
			// Malformed cursors are expected client errors and are translated to HTTP 400.
			//nolint:nilerr
			return ListReservationPages400JSONResponse{Error: err.Error()}, nil
		}
		if request.Params.Limit != nil && limit != decoded.Limit {
			return ListReservationPages400JSONResponse{Error: "limit does not match cursor"}, nil
		}
		if request.Params.Grouping != nil && grouping != decoded.Grouping {
			return ListReservationPages400JSONResponse{Error: "grouping does not match cursor"}, nil
		}
		limit, grouping, cursor = decoded.Limit, decoded.Grouping, &decoded
	}

	pageRequest := store.ReservationPageRequest{Limit: limit, Grouping: grouping}
	if cursor != nil {
		pageRequest.After = &store.ReservationPageKey{StartAt: cursor.StartAt, Site: cursor.Site, ProgramID: *cursor.ProgramID}
		pageRequest.ExpectedRevision = cursor.Revision
	}
	page, err := h.reservationStore.ListReservationsPage(ctx, pageRequest)
	if errors.Is(err, store.ErrStaleReservationPage) {
		return ListReservationPages409JSONResponse{Error: "reservations changed while loading; restart from the first page"}, nil
	}
	if err != nil {
		return nil, err
	}

	items := make([]Reservation, 0, len(page.Items))
	for _, row := range page.Items {
		item, err := reservationFromRow(row)
		if err != nil {
			return nil, err
		}
		items = append(items, item)
	}
	response := ReservationPage{Items: items}
	if cursor == nil {
		members := make([]ReservationPageMember, 0, len(page.Members))
		for _, member := range page.Members {
			members = append(members, ReservationPageMember{
				Site: member.Site, ProgramId: member.ProgramID,
				Source: ReservationPageMemberSource(member.Source), RuleId: member.RuleID,
				State: ReservationPageMemberState(member.State), Title: member.Title,
				ServiceName: member.ServiceName, StartAt: member.StartAt, DurationMs: member.DurationMs,
				Skip: member.Skip, Series: member.Series,
				DedupMatchRecordingId: member.DedupMatchRecordingID,
			})
		}
		response.Summary = &ReservationPageSummary{
			TotalCount: page.TotalCount, SeriesClassified: grouping == store.ReservationPageGroupingSeries,
			CapacityWindowStart: page.CapacityWindowStart, CapacityWindowEnd: page.CapacityWindowEnd,
			Members: members,
		}
	}
	if page.Next != nil {
		programID := page.Next.ProgramID
		token, err := encodeReservationPageCursor(reservationPageCursor{
			Version: reservationPageCursorVersion, Grouping: grouping, Limit: limit,
			StartAt: page.Next.StartAt, Site: page.Next.Site, ProgramID: &programID,
			Revision: page.Revision,
		})
		if err != nil {
			return nil, err
		}
		response.NextCursor = &token
	}
	return ListReservationPages200JSONResponse(response), nil
}

func encodeReservationPageCursor(cursor reservationPageCursor) (string, error) {
	encoded, err := json.Marshal(cursor)
	if err != nil {
		return "", fmt.Errorf("encoding reservation page cursor: %w", err)
	}
	return base64.RawURLEncoding.EncodeToString(encoded), nil
}

func decodeReservationPageCursor(token string) (reservationPageCursor, error) {
	if token == "" || len(token) > 4096 {
		return reservationPageCursor{}, fmt.Errorf("invalid cursor")
	}
	data, err := base64.RawURLEncoding.DecodeString(token)
	if err != nil {
		return reservationPageCursor{}, fmt.Errorf("invalid cursor")
	}
	decoder := json.NewDecoder(strings.NewReader(string(data)))
	decoder.DisallowUnknownFields()
	var cursor reservationPageCursor
	if err := decoder.Decode(&cursor); err != nil {
		return reservationPageCursor{}, fmt.Errorf("invalid cursor")
	}
	if err := decoder.Decode(&struct{}{}); !errors.Is(err, io.EOF) {
		return reservationPageCursor{}, fmt.Errorf("invalid cursor")
	}
	if cursor.Version != reservationPageCursorVersion ||
		(cursor.Grouping != store.ReservationPageGroupingTime && cursor.Grouping != store.ReservationPageGroupingSeries) ||
		cursor.Limit < 1 || cursor.Limit > store.MaxReservationPageSize ||
		cursor.StartAt.IsZero() || cursor.Site == "" || cursor.ProgramID == nil || len(cursor.Revision) != 32 {
		return reservationPageCursor{}, fmt.Errorf("invalid cursor")
	}
	return cursor, nil
}
