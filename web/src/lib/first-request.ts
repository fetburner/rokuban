/**
 * isFirstRequestPending は、クエリが初回の要求中で、まだ一度も失敗していないかを返す。
 * 取得中に高さを予約するかの判定に使う。
 *
 * `isLoading` だけでは、失敗が確定した後の再取得でも真になる。`!isFetched` を外すと
 * `pages/recordings.test.tsx` の「一度失敗したら再取得中の空の帯は出さない」が落ちる。
 * 再試行中も偽にする。`failureCount === 0` を外すと、`e2e/design-layout.mjs` の観測なしの
 * ケースで、再試行の間だけ空の管理情報帯が残って落ちる。
 */
export function isFirstRequestPending(query: {
  isLoading: boolean
  isFetched: boolean
  failureCount: number
}): boolean {
  return query.isLoading && !query.isFetched && query.failureCount === 0
}
