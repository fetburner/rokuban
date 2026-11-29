import { keepPreviousData, useInfiniteQuery, useQuery } from '@tanstack/react-query'

import { listPrograms, searchPrograms, type ProgramSearchRequest } from '@/api/generated'
import { unwrap } from '@/api/unwrap'
import { programsQueryKeyPrefix } from '@/lib/events'
import type { SiteProgram } from '@/lib/all-sites-services'

const hourMs = 3_600_000

/**
 * listWindowHours は、進行方向（下スクロールでの自動読み込み・「さらに読み込む」）
 * の 1 回のスクロールステップで取得する時間窓の幅。
 *
 * API はページネーショントークンを持たず、時間窓そのものがカーソルになる。
 * 「次のページ」= 前回の end を start にした次の窓。
 */
const listWindowHours = 6

/** グリッドが一度に取得して描く時間の幅。 */
const gridWindowHours = 24

type ProgramsWindow = { startMs: number; endMs: number }

function listWindow(startMs: number, limitMs: number): ProgramsWindow {
  return {
    startMs,
    endMs: Math.min(startMs + listWindowHours * hourMs, limitMs),
  }
}

function gridWindow(originMs: number, limitMs: number): ProgramsWindow {
  return {
    startMs: originMs,
    endMs: Math.min(originMs + gridWindowHours * hourMs, limitMs),
  }
}

async function fetchPrograms(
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

/** useProgramsQueries はリストの継ぎ足し窓とグリッドの固定窓を別々に取得する。 */
export function useProgramsQueries({
  sites,
  originMs,
  limitMs,
  service,
  showGrid,
}: {
  sites: string[]
  originMs: number
  limitMs: number
  service?: number[]
  showGrid: boolean
}) {
  const initialWindow = listWindow(originMs, limitMs)
  // サーバーが選択に応じて絞るので、queryKey にも選択（service）を入れる。入れないと
  // 別の選択で取得した結果をそのまま再利用してしまう（日付や時間窓と同じ「結果を
  // 左右するパラメータ」）。pageParam / ページの形は「取得した半開区間
  // [startMs, endMs)」そのもの（`step` のような抽象的なカーソルにしない）。
  const listQuery = useInfiniteQuery({
    queryKey: [programsQueryKeyPrefix, 'infinite', sites, originMs, limitMs, service],
    initialPageParam: initialWindow,
    // グリッド表示中はリストの窓を追いかけない（同じ時間帯を 2 つの形で同時に
    // 取りに行かない）。戻ったときはキャッシュがそのまま出る。
    enabled: !showGrid && sites.length > 0,
    // 日付ジャンプで originMs（＝ queryKey）が変わると infinite query が作り直される。
    // 未キャッシュの日だと `isPending` が即 true になり、`ProgramsListView` が
    // `ListSkeleton` に挿し替わって文書高さがビューポートまで潰れる（レイアウトシフト）。
    // 前のリストを残したまま差し替えれば潰れない。着地時に先頭へ戻す処理は
    // `pages/programs.tsx` の `useLayoutEffect`（originMs 変化）が持つ。
    placeholderData: keepPreviousData,
    queryFn: ({ pageParam }) => fetchPrograms(sites, pageParam, service).then((programs) => ({
      ...pageParam,
      programs,
    })),
    getNextPageParam: (lastPage) =>
      lastPage.endMs >= limitMs ? undefined : listWindow(lastPage.endMs, limitMs),
  })

  const selectedGridWindow = gridWindow(originMs, limitMs)
  const gridQuery = useQuery({
    queryKey: [programsQueryKeyPrefix, 'grid', sites, originMs, selectedGridWindow.endMs, service],
    enabled: showGrid && sites.length > 0,
    // 正時で queryKey が変わってもグリッドを外さない。番組の時刻は絶対時刻なので、
    // 前の窓のデータを新しい軸へそのまま投影できる。軸・日付目盛りは新しい
    // `originMs`、現在時刻と放送終了判定は `nowMs` へ進める（ProgramGrid の
    // 30 秒時計だけに任せると、再レンダー直後は前の正時の時刻が残る）。
    placeholderData: keepPreviousData,
    queryFn: () => fetchPrograms(sites, selectedGridWindow, service),
  })

  return { listQuery, gridQuery, gridWindow: selectedGridWindow }
}

/** useProgramsConditionQuery は番組の条件レンズを検索 API から取得する。 */
export function useProgramsConditionQuery(condition: ProgramSearchRequest | undefined) {
  return useQuery({
    queryKey: [programsQueryKeyPrefix, 'condition-lens', condition],
    enabled: condition !== undefined,
    retry: false,
    queryFn: async () => {
      if (condition === undefined) throw new Error('番組表の条件がありません')
      const result = unwrap(await searchPrograms(condition))
      if (result === undefined) throw new Error('検索 API の応答が空です')
      return result
    },
  })
}
