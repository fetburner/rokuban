import type { QueryClient } from '@tanstack/react-query'

import {
  getListReservationScheduleQueryOptions,
  getListServicesQueryOptions,
  getListSitesQueryOptions,
} from '@/api/generated'
import { unwrap } from '@/api/unwrap'
import type { ProgramsPageSearch } from '@/lib/programs-search'
import { loadProgramsView } from '@/lib/programs-view-storage'
import { lgMediaQuery } from '@/lib/use-media-query'
import { programsListQueryOptions, programsListRange } from '@/pages/programs-list-query'

/**
 * prefetchProgramsList は、番組リストを開いたときに画面の JS を待たずに API を取り始める。
 *
 * 画面の JS が届いてから サイト一覧 → 番組 の順に取ると、遅い回線では往復が直列に重なる。
 * ここでは画面の JS の取得と並べて、画面と同じ queryKey で取っておく。
 * 画面は同じキャッシュを使うので、二重には取らない（staleTime の間）。
 *
 * サイト一覧・サービス一覧・予約スケジュールの queryKey は、表示形式にも時刻にも依らないので常に先読みする。
 * 番組リストの最初の窓は、画面と同じ queryKey になると確かめられる、よく使う場合だけ先読みする。
 * ジャンプ先の時刻（`at`）付きと、グリッドを出す場合は先読みしない。外れても画面が自分で取るだけで、
 * 表示は変わらない。
 *
 * 窓の起点は今日なら `dayOrigin(0)` で、正時に切り捨てる。ここは `Date.now()`、画面は共有時計
 * （`lib/use-now.ts`）の値を使う。JS が届くまでに正時をまたぐと、他の画面から来て共有時計が最大 30 秒
 * 古いときも、queryKey がずれて窓を 1 回余分に取る。稀で、表示は正しいままなので、揃えない。
 *
 * 呼ぶのはルートに入るときだけにする（`routes.tsx`）。画面内の URL 変更で呼ぶと、読み込み済みの窓を
 * staleTime 後に全部取り直す。
 */
export function prefetchProgramsList(
  queryClient: QueryClient,
  search: ProgramsPageSearch,
  nowMs = Date.now(),
): void {
  void queryClient.prefetchQuery(getListReservationScheduleQueryOptions())
  const view = search.view ?? loadProgramsView() ?? 'list'
  const showsGrid = view === 'grid' && window.matchMedia(lgMediaQuery).matches
  const prefetchWindow = search.at === undefined && !showsGrid
  // 画面（`pages/programs.tsx`）と同じ起点と上限。
  const { originMs, limitMs } = programsListRange(search, nowMs)

  void queryClient
    .fetchQuery(getListSitesQueryOptions())
    .then((response) => {
      const sites = unwrap(response) ?? []
      if (sites.length === 0) return
      for (const site of sites) void queryClient.prefetchQuery(getListServicesQueryOptions(site))
      if (!prefetchWindow) return
      void queryClient.prefetchInfiniteQuery(
        programsListQueryOptions({ sites, originMs, limitMs, service: search.service }),
      )
    })
    // 失敗は画面が自分で取り直して表示するので、ここでは何もしない。
    .catch(() => {})
}
