package api

import (
	"context"
	"fmt"

	"github.com/fetburner/rokuban/internal/reservation"
)

// ListReservationSchedule は、予約を番組・時間帯と突き合わせる画面（ホーム・番組表・検索・ライブ・ルール・
// 容量見込み）に要る項目だけを、全予約について 1 回で返す。
//
// どの画面も実効シリーズを使わないので、ListReservationsWithoutSeries で読み、分類ルールと EPG を読まない。
// 値は reservationFromRow の結果から取るので、state・source・skip の規則は GET /api/reservations と同じである。
// 実効シリーズは null で埋めずに項目ごと持たないので、クライアントが「シリーズが無い」と取り違える形にならない。
func (h *Server) ListReservationSchedule(ctx context.Context, _ ListReservationScheduleRequestObject) (ListReservationScheduleResponseObject, error) {
	rows, err := h.reservationStore.ListReservationsWithoutSeries(ctx)
	if err != nil {
		return nil, err
	}
	result := make([]ReservationScheduleItem, 0, len(rows))
	for _, row := range rows {
		res, err := reservationFromRow(row)
		if err != nil {
			return nil, err
		}
		opts, err := reservation.EffectiveOptions(row.Reservation.Base, row.Overrides, row.IntentAction)
		if err != nil {
			return nil, fmt.Errorf("resolving effective options for program %d: %w", row.Reservation.ProgramID, err)
		}
		// 満杯見込みが今後の消費を数えるのに使う。ingest が録画ごとに凍結する値と同じ関数で決める。
		frozen, _ := reservation.FrozenKeepOriginal(opts.KeepOriginal, opts.EncodeProfiles)
		keepOriginal := ReservationScheduleItemKeepOriginal(frozen)
		result = append(result, ReservationScheduleItem{
			Site:        res.Site,
			ProgramId:   res.ProgramId,
			Source:      ReservationScheduleItemSource(res.Source),
			RuleId:      res.RuleId,
			State:       ReservationScheduleItemState(res.State),
			Title:       res.Title,
			ServiceName: res.ServiceName,
			ChannelType: ReservationScheduleItemChannelType(res.ChannelType),
			StartAt:     res.StartAt,
			DurationMs:  res.DurationMs,
			Skip:        res.Skip,

			KeepOriginal: &keepOriginal,

			DedupMatchRecordingId: res.DedupMatchRecordingId,
		})
	}
	return ListReservationSchedule200JSONResponse(result), nil
}
