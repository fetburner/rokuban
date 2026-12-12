package api

import (
	"context"

	"github.com/fetburner/rokuban/internal/store"
)

// ListReservationsCompact は予約画面の一覧に要る項目だけを、全予約について 1 回で返す（issue #2417）。
// 項目の値は reservationFromRow の結果から取るので、state・source・skip・実効シリーズの規則は
// GET /api/reservations と同じである。
//
// grouping=series のときだけ実効シリーズを評価する。grouping=time は ListReservationsWithoutSeries を
// 呼び、分類ルールと EPG を読まない。このとき series は常に null で、「シリーズが無い」ではなく
// 「評価していない」を意味する。
func (h *Server) ListReservationsCompact(ctx context.Context, request ListReservationsCompactRequestObject) (ListReservationsCompactResponseObject, error) {
	grouping := ListReservationsCompactParamsGroupingTime
	if request.Params.Grouping != nil {
		grouping = *request.Params.Grouping
	}
	var (
		rows []store.ReservationDetails
		err  error
	)
	switch grouping {
	case ListReservationsCompactParamsGroupingTime:
		rows, err = h.reservationStore.ListReservationsWithoutSeries(ctx)
	case ListReservationsCompactParamsGroupingSeries:
		rows, err = h.reservationStore.ListReservations(ctx)
	default:
		return ListReservationsCompact400JSONResponse{Error: "grouping must be time or series"}, nil
	}
	if err != nil {
		return nil, err
	}

	result := make([]ReservationListItem, 0, len(rows))
	for _, row := range rows {
		res, err := reservationFromRow(row)
		if err != nil {
			return nil, err
		}
		result = append(result, ReservationListItem{
			Site:                  res.Site,
			ProgramId:             res.ProgramId,
			Source:                ReservationListItemSource(res.Source),
			RuleId:                res.RuleId,
			State:                 ReservationListItemState(res.State),
			Title:                 res.Title,
			ServiceName:           res.ServiceName,
			StartAt:               res.StartAt,
			DurationMs:            res.DurationMs,
			Skip:                  res.Skip,
			Series:                res.Series,
			DedupMatchRecordingId: res.DedupMatchRecordingId,
		})
	}
	return ListReservationsCompact200JSONResponse(result), nil
}
