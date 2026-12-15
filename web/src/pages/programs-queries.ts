import { useCallback, useMemo } from 'react'
import { keepPreviousData, useInfiniteQuery, useQuery } from '@tanstack/react-query'

import { listPrograms, searchPrograms, type ProgramSearchRequest } from '@/api/generated'
import { unwrap } from '@/api/unwrap'
import { programsQueryKeyPrefix } from '@/lib/events'
import { programIdentity, type SiteProgram } from '@/lib/all-sites-services'
import type { UnloadedRange } from '@/lib/epg-grid'

const hourMs = 3_600_000

/**
 * listWindowHours は、進行方向（下スクロールでの自動読み込み・「さらに読み込む」）
 * の 1 回のスクロールステップで取得する時間窓の幅。
 *
 * API はページネーショントークンを持たず、時間窓そのものがカーソルになる。
 * 「次のページ」= 前回の end を start にした次の窓。
 */
const listWindowHours = 6

/** グリッドが描く時間の幅。 */
const gridWindowHours = 24

/**
 * グリッドが最初に取りに行く時間の幅。残り（24 時間までの分）は、この先頭が
 * 届いた直後に 2 段目として取りに行く。初めに見える範囲を先に描くための分割で、
 * 既定の縮尺（120px/時）なら 6 時間で画面の高さを優に超える。
 */
const gridHeadHours = 6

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

/**
 * gridStages は窓を「先頭 6 時間」と「残り」の 2 段に分ける。窓が 6 時間以下
 * （EPG の終端の手前）なら残りは無い。
 */
function gridStages(window: ProgramsWindow): { head: ProgramsWindow; tail: ProgramsWindow | null } {
  const headEndMs = Math.min(window.startMs + gridHeadHours * hourMs, window.endMs)
  return {
    head: { startMs: window.startMs, endMs: headEndMs },
    tail: headEndMs < window.endMs ? { startMs: headEndMs, endMs: window.endMs } : null,
  }
}

/** GridStageData は段ごとの応答。取りに行った窓と絞り込みを持たせ、placeholder の間も何を覆っているかが分かるようにする。 */
type GridStageData = ProgramsWindow & { programs: SiteProgram[]; filterKey: string }

function gridFilterKey(sites: string[], service: number[] | undefined): string {
  return JSON.stringify([sites, service ?? null])
}

/**
 * mergeStagePrograms は 2 段の応答を 1 つの番組一覧にまとめる。境界をまたぐ番組は
 * 両方の応答に現れるので site:programId で潰し、後に届いた応答の版を残す
 * （先に届いた版より新しい EPG を反映している）。
 */
export function mergeStagePrograms(
  stages: readonly { programs: readonly SiteProgram[] | undefined; updatedAt: number }[],
): SiteProgram[] {
  const merged = new Map<string, SiteProgram>()
  const ordered = stages
    .map((stage, index) => ({ ...stage, index }))
    .sort((a, b) => a.updatedAt - b.updatedAt || a.index - b.index)
  for (const stage of ordered) {
    for (const program of stage.programs ?? []) {
      merged.set(programIdentity(program.site, program.programId), program)
    }
  }
  return [...merged.values()]
}

function subtractWindows(window: ProgramsWindow, covered: readonly ProgramsWindow[]): ProgramsWindow[] {
  let pieces = [{ startMs: window.startMs, endMs: window.endMs }]
  for (const cover of covered) {
    pieces = pieces.flatMap((piece) => {
      if (cover.endMs <= piece.startMs || cover.startMs >= piece.endMs) return [piece]
      const rest: ProgramsWindow[] = []
      if (piece.startMs < cover.startMs) rest.push({ startMs: piece.startMs, endMs: cover.startMs })
      if (cover.endMs < piece.endMs) rest.push({ startMs: cover.endMs, endMs: piece.endMs })
      return rest
    })
  }
  return pieces
}

/**
 * unloadedGridRanges は、どの段のデータ（placeholder を含む）にも覆われていない区間を
 * 段ごとに返す。正時の切り替えでは前の窓のデータが新しい窓の大部分を覆うので、
 * 帯は新しく軸に入った末尾の 1 時間だけに出る。日付を飛ぶと前の窓は新しい窓と
 * 重ならないので、全体が帯になる。
 * 失敗した段は、前のデータを持っていても覆っているとみなさない。取り直しの失敗を札で示すためである。
 */
export function unloadedGridRanges(
  stages: readonly {
    window: ProgramsWindow | null
    data: ProgramsWindow | undefined
    isError: boolean
  }[],
): UnloadedRange[] {
  const covered = stages.flatMap((stage) =>
    stage.data === undefined || stage.isError
      ? []
      : [{ startMs: stage.data.startMs, endMs: stage.data.endMs }],
  )
  return stages.flatMap((stage) =>
    stage.window === null
      ? []
      : subtractWindows(stage.window, covered).map(
          (piece): UnloadedRange => ({ ...piece, state: stage.isError ? 'error' : 'loading' }),
        ),
  )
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

/**
 * useProgramsQueries はリストの継ぎ足し窓とグリッドの固定窓を別々に取得する。
 * グリッドの窓は先頭 6 時間と残りの 2 段で取り、まだ届いていない区間を
 * `gridQuery.unloadedRanges` で返す。
 */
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

  const selectedGridWindow = useMemo(() => gridWindow(originMs, limitMs), [originMs, limitMs])
  const stages = useMemo(() => gridStages(selectedGridWindow), [selectedGridWindow])
  const gridEnabled = showGrid && sites.length > 0
  // 窓や絞り込みが変わったら、先頭 6 時間を先に取り、届いてから残りを取る。2 つを
  // 同時に投げないのは、先頭の応答（＝最初に見える範囲）をサーバーの処理で後回しに
  // させないため。invalidate による取り直しでは、手元のデータを描いたまま 2 つを同時に取り直す。
  const headQuery = useQuery({
    queryKey: [programsQueryKeyPrefix, 'grid', 'head', sites, originMs, stages.head.endMs, service],
    enabled: gridEnabled,
    // 正時で queryKey が変わってもグリッドを外さない。番組の時刻は絶対時刻なので、
    // 前の窓のデータを新しい軸へそのまま投影できる。軸・日付目盛りは新しい
    // `originMs`、現在時刻と放送終了判定は `nowMs` へ進める（ProgramGrid の
    // 30 秒時計だけに任せると、再レンダー直後は前の正時の時刻が残る）。
    placeholderData: keepPreviousData,
    queryFn: async (): Promise<GridStageData> => ({
      ...stages.head,
      programs: await fetchPrograms(sites, stages.head, service),
      filterKey: gridFilterKey(sites, service),
    }),
  })
  const tailQuery = useQuery({
    queryKey: [
      programsQueryKeyPrefix,
      'grid',
      'tail',
      sites,
      stages.tail?.startMs,
      stages.tail?.endMs,
      service,
    ],
    // 先頭が placeholder（前の窓のデータ）の間は待つ。前の窓の成功で残りを
    // 先に取りに行くと、先頭より残りが先に届く順序に戻ってしまう。
    enabled:
      gridEnabled && stages.tail !== null && headQuery.isSuccess && !headQuery.isPlaceholderData,
    // 先頭と同じく、正時の切り替えでは前の窓の残りを描いたまま取り直す。
    placeholderData: keepPreviousData,
    queryFn: async (): Promise<GridStageData> => {
      const tail = stages.tail
      if (tail === null) throw new Error('グリッドの残りの窓がありません')
      return {
        ...tail,
        programs: await fetchPrograms(sites, tail, service),
        filterKey: gridFilterKey(sites, service),
      }
    },
  })

  const headData = headQuery.data
  // 先頭と別の絞り込み（sites・service）で取った残りは使わない。絞り込みを変えた直後の
  // 残りの placeholder は前の絞り込みのデータなので、混ぜると外した局の番組が残りの区間に描かれる。
  const tailData =
    stages.tail === null ||
    headData === undefined ||
    tailQuery.data?.filterKey !== headData.filterKey
      ? undefined
      : tailQuery.data
  const headUpdatedAt = headQuery.dataUpdatedAt
  const tailUpdatedAt = tailQuery.dataUpdatedAt
  const gridPrograms = useMemo(
    () =>
      headData === undefined
        ? undefined
        : mergeStagePrograms([
            { programs: headData.programs, updatedAt: headUpdatedAt },
            { programs: tailData?.programs, updatedAt: tailUpdatedAt },
          ]),
    [headData, headUpdatedAt, tailData, tailUpdatedAt],
  )

  // 先頭がデータを持たないときはグリッド全体を読み込み中・失敗として出すので、
  // 帯が意味を持つのは先頭が何かを描けているときだけ。
  const headIsError = headQuery.isError
  const tailIsError = tailQuery.isError
  const unloadedRanges = useMemo(
    () =>
      headData === undefined
        ? []
        : unloadedGridRanges([
            { window: stages.head, data: headData, isError: headIsError },
            { window: stages.tail, data: tailData, isError: tailIsError },
          ]),
    [headData, tailData, headIsError, tailIsError, stages],
  )

  const refetchHead = headQuery.refetch
  const refetchTail = tailQuery.refetch
  const gridQuery = {
    data: gridPrograms,
    isPending: headQuery.isPending,
    isError: headQuery.isError,
    // 先頭の失敗はグリッド全体の失敗として出す。取り直しが成功すれば残りも続く。
    refetch: refetchHead,
    unloadedRanges,
    retryUnloaded: useCallback(() => {
      void refetchTail()
    }, [refetchTail]),
  }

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
