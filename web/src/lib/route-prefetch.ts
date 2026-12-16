import { infiniteQueryOptions, type QueryClient } from '@tanstack/react-query'

import {
  getGetEncodeQueueQueryOptions,
  getListRecordingsQueryKey,
  getListReservationScheduleQueryOptions,
  getListServicesQueryOptions,
  getListSitesQueryOptions,
  listRecordings,
} from '@/api/generated'
import { unwrap } from '@/api/unwrap'
import { buildListRecordingsParams, type RecordingsPageSearch } from '@/lib/recording-search'

/** recordingsPageSize は録画一覧が 1 回のフェッチで取る件数（API の既定と同じ）。 */
export const recordingsPageSize = 50

export type RecordingsPageParam = { before?: string; beforeId?: number }

/**
 * recordingsListQueryOptions は録画一覧の infinite query の共通部分を返す。
 *
 * 画面（`pages/recordings.tsx`）とルートの先読み（`prefetchRecordingsRoute`）が
 * 同じキーと取得関数を使うために 1 か所へ置く。キーがずれると先読みが無駄打ちになる。
 */
export function recordingsListQueryOptions(search: RecordingsPageSearch, trash: boolean) {
  const listParams = { ...buildListRecordingsParams(search, trash), limit: recordingsPageSize }
  return infiniteQueryOptions({
    // getListRecordingsQueryKey は先頭要素が recordingsQueryKeyPrefix になる
    // キーを返すので、RecordingActions の invalidateQueries({ queryKey:
    // [recordingsQueryKeyPrefix] })（前方一致）がここにも効く。カーソル
    // （before/beforeId）はキーに含めない ---
    // 同じ絞り込みの中でページを積んでいくのが useInfiniteQuery の前提であり、
    // カーソルをキーに入れるとページごとに別クエリになってしまう。
    queryKey: getListRecordingsQueryKey(listParams),
    queryFn: ({ pageParam }: { pageParam: RecordingsPageParam }) =>
      listRecordings({ ...listParams, ...pageParam }),
    initialPageParam: {} as RecordingsPageParam,
    getNextPageParam: (lastPage) => {
      const data = unwrap(lastPage) ?? []
      if (data.length < recordingsPageSize) return undefined
      const last = data.at(-1)
      if (!last) return undefined
      return { before: last.startAt, beforeId: last.id }
    },
  })
}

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

/** prefetchRecordingsRoute は録画一覧の先頭ページと、同じ画面が最初に要る問い合わせを先に取る。 */
export function prefetchRecordingsRoute(queryClient: QueryClient, search: RecordingsPageSearch): void {
  void queryClient.prefetchInfiniteQuery(recordingsListQueryOptions(search, search.tab === 'trash'))
  void queryClient.prefetchQuery(getListSitesQueryOptions())
  void queryClient.prefetchQuery(getGetEncodeQueueQueryOptions())
}
