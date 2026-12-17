import { infiniteQueryOptions } from '@tanstack/react-query'

import { getListRecordingsQueryKey, listRecordings, type ListRecordingsParams } from '@/api/generated'
import { unwrap } from '@/api/unwrap'
import { buildListRecordingsParams, type RecordingsPageSearch } from '@/lib/recording-search'

/** recordingsPageSize は 1 回のフェッチで取る件数（API の既定と同じ）。 */
export const recordingsPageSize = 50

export type RecordingsPageParam = { before?: string; beforeId?: number }

/** recordingsListParams は録画一覧の URL の条件を、最初のページの API のクエリにする。 */
export function recordingsListParams(search: RecordingsPageSearch): ListRecordingsParams {
  return { ...buildListRecordingsParams(search, search.tab === 'trash'), limit: recordingsPageSize }
}

/**
 * recordingsListQueryOptions は録画一覧の無限クエリの共通部分。画面とルートの先読みが同じ queryKey を使うため、
 * 画面の部品を読み込まないこのファイルに置く。
 *
 * getListRecordingsQueryKey は先頭要素が recordingsQueryKeyPrefix になるキーを返すので、
 * RecordingActions の invalidateQueries({ queryKey: [recordingsQueryKeyPrefix] })（前方一致）がここにも効く。
 * カーソル（before/beforeId）はキーに含めない --- 同じ絞り込みの中でページを積んでいくのが
 * useInfiniteQuery の前提であり、カーソルをキーに入れるとページごとに別クエリになってしまう。
 */
export function recordingsListQueryOptions(listParams: ListRecordingsParams) {
  return infiniteQueryOptions({
    queryKey: getListRecordingsQueryKey(listParams),
    queryFn: ({ pageParam }: { pageParam: RecordingsPageParam }) => listRecordings({ ...listParams, ...pageParam }),
    initialPageParam: {} as RecordingsPageParam,
    getNextPageParam: (lastPage: Awaited<ReturnType<typeof listRecordings>>): RecordingsPageParam | undefined => {
      const data = unwrap(lastPage) ?? []
      if (data.length < recordingsPageSize) return undefined
      const last = data.at(-1)
      if (!last) return undefined
      return { before: last.startAt, beforeId: last.id }
    },
  })
}
