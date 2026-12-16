import type { QueryClient } from '@tanstack/react-query'

/**
 * scheduleJapaneseFont は、最初の画面のデータが描かれてから和文 webfont（Noto Sans JP）の CSS を読む。
 * 和文の字種チャンクは 1 画面で 20〜30 個、約 0.5〜0.7 MB あり、先に取るとモバイル回線で API と画像の
 * 帯域を奪う。データが無い画面は timeoutMs で読む。
 *
 * 取得中のクエリが無く、どれかが応答を持った状態が 2 フレーム続いたら読む。応答を描いた直後に
 * 次のクエリ（前の応答に依存するクエリ）が始まる画面では、その応答まで待つ。
 */
export function scheduleJapaneseFont(queryClient: QueryClient, load: () => Promise<unknown>, timeoutMs = 3_000): () => void {
  const cache = queryClient.getQueryCache()
  let frame = 0
  const settled = () => queryClient.isFetching() === 0 && cache.getAll().some((query) => query.state.status !== 'pending')
  const stop = () => {
    unsubscribe()
    window.clearTimeout(timer)
    window.cancelAnimationFrame(frame)
  }
  const start = () => {
    stop()
    // 取れなくても和文はシステムフォントで描けるので、失敗は捨てる。
    void load().catch(() => undefined)
  }
  const check = () => {
    if (frame !== 0 || !settled()) return
    frame = window.requestAnimationFrame(() => {
      frame = window.requestAnimationFrame(() => {
        frame = 0
        if (settled()) start()
      })
    })
  }
  const unsubscribe = cache.subscribe(check)
  const timer = window.setTimeout(start, timeoutMs)
  return stop
}
