import type { QueryClient } from '@tanstack/react-query'

import {
  getListReservationScheduleQueryOptions,
  getListServicesQueryOptions,
  getListSitesQueryOptions,
} from '@/api/generated'
import { unwrap } from '@/api/unwrap'
import { dayOrigin } from '@/lib/day-offset'
import {
  programsDayOffset,
  programsSelectableDays,
  type ProgramsPageSearch,
} from '@/lib/programs-search'
import { loadProgramsView } from '@/lib/programs-view-storage'
import { lgMediaQuery } from '@/lib/use-media-query'
import { programsListQueryOptions } from '@/pages/programs-list-query'

/**
 * prefetchProgramsList は、番組リストを開いたときに画面の JS を待たずに API を取り始める。
 *
 * 画面の JS が届いてから サイト一覧 → 番組 の順に取ると、遅い回線では往復が直列に重なる。
 * ここでは画面の JS の取得と並べて、画面と同じ queryKey で取っておく。
 * 画面は同じキャッシュを使うので、二重には取らない（staleTime の間）。
 *
 * 画面と同じ queryKey になると確かめられる、よく使う場合だけ先読みする。
 * ジャンプ先の時刻（`at`）付きと、グリッドを出す場合は先読みしない。外れても画面が自分で取るだけで、
 * 表示は変わらない。
 */
export function prefetchProgramsList(
  queryClient: QueryClient,
  search: ProgramsPageSearch,
  nowMs = Date.now(),
): void {
  if (search.at !== undefined) return
  const view = search.view ?? loadProgramsView() ?? 'list'
  if (view === 'grid' && window.matchMedia(lgMediaQuery).matches) return

  // 画面（`pages/programs.tsx`）と同じ起点と上限。
  const originMs = dayOrigin(programsDayOffset(search.day, nowMs), nowMs).getTime()
  const limitMs = dayOrigin(programsSelectableDays, nowMs).getTime()

  void queryClient.prefetchQuery(getListReservationScheduleQueryOptions())
  void queryClient
    .fetchQuery(getListSitesQueryOptions())
    .then((response) => {
      const sites = unwrap(response) ?? []
      if (sites.length === 0) return
      for (const site of sites) void queryClient.prefetchQuery(getListServicesQueryOptions(site))
      void queryClient.prefetchInfiniteQuery(
        programsListQueryOptions({ sites, originMs, limitMs, service: search.service }),
      )
    })
    // 失敗は画面が自分で取り直して表示するので、ここでは何もしない。
    .catch(() => {})
}
