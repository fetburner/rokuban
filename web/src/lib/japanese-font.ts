import type { QueryClient } from '@tanstack/react-query'

/**
 * scheduleJapaneseFont は、最初の画面のデータが描かれてから和文 webfont（Noto Sans JP）の CSS を読む。
 * 和文の字種チャンクは 1 画面で 20〜30 個、約 0.5〜0.7 MB あり、先に取るとモバイル回線で API と画像の
 * 帯域を奪う。データが無い画面は timeoutMs で読む。
 */
export function scheduleJapaneseFont(queryClient: QueryClient, load: () => Promise<unknown>, timeoutMs = 3_000): () => void {
  const cache = queryClient.getQueryCache()
  const stop = () => {
    unsubscribe()
    window.clearTimeout(timer)
  }
  // 購読と時計の両方を止めるので、start も取り消しも 2 回目は起きない。
  const start = () => {
    stop()
    // データを描いた次の描画の後に取り始める。取れなくても和文はシステムフォントで描けるので、失敗は捨てる。
    window.requestAnimationFrame(() => window.requestAnimationFrame(() => void load().catch(() => undefined)))
  }
  const check = () => {
    if (queryClient.isFetching() === 0 && cache.getAll().some((query) => query.state.status !== 'pending')) start()
  }
  const unsubscribe = cache.subscribe(check)
  const timer = window.setTimeout(start, timeoutMs)
  return stop
}
