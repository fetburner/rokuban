import { keepPreviousData, useInfiniteQuery, useQuery } from '@tanstack/react-query'

import { listPrograms, searchPrograms, type ProgramSearchRequest } from '@/api/generated'
import { unwrap } from '@/api/unwrap'
import { programsQueryKeyPrefix } from '@/lib/events'
import type { SiteProgram } from '@/lib/all-sites-services'

const hourMs = 3_600_000

/** 1 回のリスト読み込みで進める時間窓の幅。 */
export const programsListWindowHours = 6

/** グリッドが一度に取得して描く時間の幅。 */
export const programsGridWindowHours = 24

/** ProgramsWindow は番組 API が取得した半開区間。 */
export type ProgramsWindow = { startMs: number; endMs: number }

/** initialProgramsWindow はリストの最初の時間窓を上限内に作る。 */
export function initialProgramsWindow(originMs: number, limitMs: number): ProgramsWindow {
  return {
    startMs: originMs,
    endMs: Math.min(originMs + programsListWindowHours * hourMs, limitMs),
  }
}

/** nextProgramsWindow は直近窓の直後を返し、ローリングウィンドウ終端で止める。 */
export function nextProgramsWindow(
  lastWindow: ProgramsWindow,
  limitMs: number,
): ProgramsWindow | undefined {
  if (lastWindow.endMs >= limitMs) return undefined
  return {
    startMs: lastWindow.endMs,
    endMs: Math.min(lastWindow.endMs + programsListWindowHours * hourMs, limitMs),
  }
}

/** gridProgramsWindow はグリッドの 24 時間窓をローリングウィンドウ内に作る。 */
export function gridProgramsWindow(originMs: number, limitMs: number): ProgramsWindow {
  return {
    startMs: originMs,
    endMs: Math.min(originMs + programsGridWindowHours * hourMs, limitMs),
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
  const initialWindow = initialProgramsWindow(originMs, limitMs)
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
    getNextPageParam: (lastPage) => nextProgramsWindow(lastPage, limitMs),
  })

  const gridWindow = gridProgramsWindow(originMs, limitMs)
  const gridQuery = useQuery({
    queryKey: [programsQueryKeyPrefix, 'grid', sites, originMs, gridWindow.endMs, service],
    enabled: showGrid && sites.length > 0,
    // 正時でも前の番組を残し、絶対時刻の軸へ投影する。
    placeholderData: keepPreviousData,
    queryFn: () => fetchPrograms(sites, gridWindow, service),
  })

  return { listQuery, gridQuery, gridWindow }
}


/** useProgramsConditionQuery owns the server-backed condition lens query. */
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
