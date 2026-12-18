import { infiniteQueryOptions } from '@tanstack/react-query'

import { listPrograms } from '@/api/generated'
import { unwrap } from '@/api/unwrap'
import type { SiteProgram } from '@/lib/all-sites-services'
import { dayOffsetForMs, dayOrigin } from '@/lib/day-offset'
import { programsQueryKeyPrefix } from '@/lib/events'
import {
  programsDayOffset,
  programsSelectableDays,
  type ProgramsPageSearch,
} from '@/lib/programs-search'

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

/**
 * programsListRange は URL の検索値から、リストの起点（originMs）と上限（limitMs）を求める。
 * 画面と先読みが同じ関数を使うので、計算の違いで queryKey がずれることはない（`nowMs` の違いによるずれは `lib/programs-prefetch.ts` に書いた）。
 *
 * 起点はジャンプ先（`day` と `at`）の日の 0 時で、`at` と `day` が矛盾するときは `at` の日を優先する。
 * `??` は offset 0（今日）を残す。上限はどの選択でも共通の、EPG のローリングウィンドウの終端（8 日先の 0 時）である。
 * 日付を選んでも 24 時で打ち切らないのは、連続フィードとして選んだ日から先も読み続けられるようにするため。
 * dayOffset は画面が日付の選択に使うので、あわせて返す。
 */
export function programsListRange(
  search: Pick<ProgramsPageSearch, 'day' | 'at'>,
  nowMs: number,
): { dayOffset: number; originMs: number; limitMs: number } {
  const dayOffset =
    (search.at === undefined
      ? undefined
      : dayOffsetForMs(search.at, nowMs, programsSelectableDays)) ??
    programsDayOffset(search.day, nowMs)
  return {
    dayOffset,
    originMs: dayOrigin(dayOffset, nowMs).getTime(),
    limitMs: dayOrigin(programsSelectableDays, nowMs).getTime(),
  }
}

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
