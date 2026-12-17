import { infiniteQueryOptions } from '@tanstack/react-query'

import { listPrograms } from '@/api/generated'
import { unwrap } from '@/api/unwrap'
import type { SiteProgram } from '@/lib/all-sites-services'
import { programsQueryKeyPrefix } from '@/lib/events'

// 番組リストの最初の窓の取得を、画面とルートの先読み（`lib/programs-prefetch.ts`）で共有する。
// 先読みは最初の JS に入るので、このモジュールは画面の部品やグリッドの処理を読み込まない。

export const hourMs = 3_600_000

/**
 * listWindowHours は、進行方向（下スクロールでの自動読み込み・「さらに読み込む」）
 * の 1 回のスクロールステップで取得する時間窓の幅。
 *
 * API はページネーショントークンを持たず、時間窓そのものがカーソルになる。
 * 「次のページ」= 前回の end を start にした次の窓。
 */
const listWindowHours = 6

export type ProgramsWindow = { startMs: number; endMs: number }

function listWindow(startMs: number, limitMs: number): ProgramsWindow {
  return {
    startMs,
    endMs: Math.min(startMs + listWindowHours * hourMs, limitMs),
  }
}

export async function fetchPrograms(
  sites: string[],
  window: ProgramsWindow,
  service: number[] | undefined,
): Promise<SiteProgram[]> {
  const responses = await Promise.all(
    sites.map((site) =>
      listPrograms(site, {
        start: new Date(window.startMs).toISOString(),
        end: new Date(window.endMs).toISOString(),
        service,
      }).then((res) =>
        (unwrap(res) ?? []).map((program): SiteProgram => ({ ...program, site })),
      ),
    ),
  )
  return responses.flat()
}

/**
 * programsListQueryOptions はリストの継ぎ足し窓の infinite query を作る。
 * 画面と先読みが同じ queryKey・最初の窓・次の窓の決め方を使うので、先読みした結果を画面がそのまま使う。
 */
export function programsListQueryOptions({
  sites,
  originMs,
  limitMs,
  service,
}: {
  sites: string[]
  originMs: number
  limitMs: number
  service?: number[]
}) {
  // サーバーが選択に応じて絞るので、queryKey にも選択（service）を入れる。入れないと
  // 別の選択で取得した結果をそのまま再利用してしまう（日付や時間窓と同じ「結果を
  // 左右するパラメータ」）。pageParam / ページの形は「取得した半開区間
  // [startMs, endMs)」そのもの（`step` のような抽象的なカーソルにしない）。
  return infiniteQueryOptions({
    queryKey: [programsQueryKeyPrefix, 'infinite', sites, originMs, limitMs, service],
    initialPageParam: listWindow(originMs, limitMs),
    queryFn: ({ pageParam }) => fetchPrograms(sites, pageParam, service).then((programs) => ({
      ...pageParam,
      programs,
    })),
    getNextPageParam: (lastPage) =>
      lastPage.endMs >= limitMs ? undefined : listWindow(lastPage.endMs, limitMs),
  })
}
