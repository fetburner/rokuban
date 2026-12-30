import { useEffect, useRef, type RefObject } from 'react'

import { shouldAutoLoadNextPage } from '@/lib/auto-load'
import { domLayoutMeasurable } from '@/lib/list-virtualization'

/** AutoLoadQuery は自動読み込みが `useInfiniteQuery` の結果から使う部分。 */
interface AutoLoadQuery {
  hasNextPage: boolean
  isFetching: boolean
  isFetchNextPageError: boolean
  fetchNextPage: () => Promise<unknown>
}

/**
 * useAutoLoadNextPage は、一覧の縁の番兵が見えている間、次のページを 1 つずつ読む。
 *
 * IntersectionObserver が知らせるのは「見える・見えない」の変化だけで、見えたままの番兵については
 * 何も知らせない。次のページが届いても番兵が画面に残る（行が少ない、届いた直後に末尾まで
 * スクロールした、取得が取り直しに打ち切られて行が増えなかった）と、変化を待つだけでは続きが
 * 読まれず、通常時はボタンも隠しているので進む手段が無くなる。そこで、読める状態になるたびに
 * observer を作り直す。observer は観測を始めた直後に、今見えているかを必ず 1 回知らせる。
 *
 * 取り直し（SSE や定期の invalidate）の間も読まない。`fetchNextPage` は進行中の取得を打ち切るので、
 * 読むと取り直しの結果が捨てられる。取り直しが終われば observer を作り直すので、続きは読まれる。
 *
 * `rowCount` は、取得の開始と終了が 1 回の描画にまとまって `isFetching` の変化が見えなかった
 * ときにも、行が増えたことで作り直すためにある。
 */
export function useAutoLoadNextPage({
  sentinelRef,
  mounted,
  rowCount,
  query,
  rootRef,
  rootMargin,
}: {
  sentinelRef: RefObject<HTMLElement | null>
  /** 番兵が DOM にあるか。無い間は observer を作らず、置かれたときに作る。 */
  mounted: boolean
  rowCount: number
  query: AutoLoadQuery
  /** 一覧が自分のスクロール領域を持つときの、その領域。省略時は画面。 */
  rootRef?: RefObject<HTMLElement | null>
  /** 番兵を `root` の縁から何 px 手前で見えたとみなすか（IntersectionObserver の `rootMargin`）。 */
  rootMargin?: string
}): void {
  const { hasNextPage, isFetching, isFetchNextPageError, fetchNextPage } = query
  const fetchNextPageRef = useRef(fetchNextPage)
  useEffect(() => {
    fetchNextPageRef.current = fetchNextPage
  })

  // 番兵が見えたら読んでよい状態か。
  const armed =
    mounted &&
    shouldAutoLoadNextPage({
      isIntersecting: true,
      autoLoadAvailable: domLayoutMeasurable(),
      autoLoadFailed: isFetchNextPageError,
      hasNextPage,
      isFetchingNextPage: isFetching,
    })
  useEffect(() => {
    if (!armed) return
    const node = sentinelRef.current
    const root = rootRef === undefined ? null : rootRef.current
    if (!node || (rootRef !== undefined && !root)) return
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.at(-1)?.isIntersecting) void fetchNextPageRef.current()
      },
      { root, rootMargin },
    )
    observer.observe(node)
    return () => observer.disconnect()
  }, [armed, rowCount, sentinelRef, rootRef, rootMargin])
}
