import type { Reservation, ReservationListItem } from '@/api/generated'

/**
 * compactReservationList は GET /api/reservations/compact のサーバーの振る舞いを写す。
 * 一覧の行を描く項目だけを返し、series は grouping=series のときだけ実効シリーズを入れる
 * （grouping=time は未評価の null）。
 */
export function compactReservationList(
  reservations: readonly Reservation[],
  url: URL,
): ReservationListItem[] {
  const withSeries = url.searchParams.get('grouping') === 'series'
  return reservations.map((reservation) => ({
    site: reservation.site,
    programId: reservation.programId,
    source: reservation.source,
    ruleId: reservation.ruleId,
    state: reservation.state,
    title: reservation.title,
    serviceName: reservation.serviceName,
    startAt: reservation.startAt,
    durationMs: reservation.durationMs,
    skip: reservation.skip,
    series: withSeries ? reservation.series : null,
    dedupMatchRecordingId: reservation.dedupMatchRecordingId,
  }))
}
