import type { QueryClient } from '@tanstack/react-query'

import {
  getListReservationScheduleQueryOptions,
  getListServicesQueryOptions,
  getListSitesQueryOptions,
} from '@/api/generated'
import { unwrap } from '@/api/unwrap'

/**
 * prefetchSitesServices は `useAllSitesServices` と同じ site の一覧と各 site のサービスを先に取る。
 * 失敗は画面側のクエリが改めて取り、エラー表示も画面が持つので、ここでは握りつぶす。
 */
function prefetchSitesServices(queryClient: QueryClient): void {
  void queryClient
    .fetchQuery(getListSitesQueryOptions())
    .then((response) => {
      for (const site of unwrap(response) ?? []) {
        void queryClient.prefetchQuery(getListServicesQueryOptions(site))
      }
    })
    .catch(() => undefined)
}

/**
 * prefetchProgramsRoute は番組画面が最初に要る問い合わせを、画面の chunk と並べて取り始める。
 *
 * 画面のクエリは chunk の評価後にしか始まらない。番組の取得は site の一覧を待つので、
 * chunk → site → 番組の 3 段になる。ルートの loader から先に投げると、最初の段が chunk と重なる。
 */
export function prefetchProgramsRoute(queryClient: QueryClient): void {
  prefetchSitesServices(queryClient)
  void queryClient.prefetchQuery(getListReservationScheduleQueryOptions())
}
