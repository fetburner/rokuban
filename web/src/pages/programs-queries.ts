import { keepPreviousData, useInfiniteQuery, useQuery } from '@tanstack/react-query'

import { listPrograms, searchPrograms, type ProgramSearchRequest } from '@/api/generated'
import { unwrap } from '@/api/unwrap'
import { programsQueryKeyPrefix } from '@/lib/events'
import type { SiteProgram } from '@/lib/all-sites-services'

const hourMs = 3_600_000

/** リストが 1 回に取得する時間窓の幅。 */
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
  const listQuery = useInfiniteQuery({
    queryKey: [programsQueryKeyPrefix, 'infinite', sites, originMs, limitMs, service],
    initialPageParam: initialWindow,
    // グリッド表示中はリスト窓を追いかけず、同じ時間帯を二重取得しない。
    enabled: !showGrid && sites.length > 0,
    // 日付切替中は前の行を保ち、高さとスクロール位置を維持する。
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
    // 正時でも前の番組を残し、絶対時刻の軸へ投影する。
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
