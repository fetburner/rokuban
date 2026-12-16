import type { QueryClient } from '@tanstack/react-query'

/** 和文 webfont の CSS を一度でも取れた端末の印。値は 1 種類で、あるかどうかだけを見る。 */
export const JAPANESE_FONT_LOADED_KEY = 'rokuban.japanese-font-loaded'

/** 印の読み書き。差し替えられるようにしてある。 */
export interface JapaneseFontMark {
  read(): boolean
  write(): void
}

/** localStorage の印。使えない環境や例外は、印が無いものとして扱う。 */
export const localStorageMark: JapaneseFontMark = {
  read() {
    try {
      return window.localStorage.getItem(JAPANESE_FONT_LOADED_KEY) !== null
    } catch {
      return false
    }
  },
  write() {
    try {
      window.localStorage.setItem(JAPANESE_FONT_LOADED_KEY, '1')
    } catch {
      // 保存できなければ印が付かないだけで、次回も初回と同じ挙動になる。
    }
  },
}

export interface ScheduleJapaneseFontOptions {
  /** データの描画を待つ最長の時間。どの画面でも、呼び出しからこの時間が経てば読む。 */
  timeoutMs?: number
  mark?: JapaneseFontMark
}

/**
 * scheduleJapaneseFont は、最初の画面のデータが描かれてから和文 webfont（Noto Sans JP）の CSS を読む。
 * 和文の字種チャンクは 1 画面で 20〜30 個、約 0.5〜0.7 MB あり、先に取るとモバイル回線で API と画像の
 * 帯域を奪う。
 *
 * 取得中のクエリが無く、どれかが応答を持った状態が 2 フレーム続いたら読む。応答を描いた直後に
 * 次のクエリ（前の応答に依存するクエリ）が始まる画面では、その応答まで待つ。
 * 呼び出しから timeoutMs（既定 3 秒）が経ったら、データの有無によらず読む。タイマーは全画面で動くので、
 * データの描画を待つのは最長でこの時間である。実回線で API の応答がこれを超えると、帯域を取り合う。
 *
 * 読み込みが一度成功した端末には印を付け、次回からは待たずにすぐ読む（キャッシュ済みなら、
 * 最初の描画から和文が Noto で出る）。印が読めない環境は、印が無いときと同じく描画を待つ。
 */
export function scheduleJapaneseFont(
  queryClient: QueryClient,
  load: () => Promise<unknown>,
  { timeoutMs = 3_000, mark = localStorageMark }: ScheduleJapaneseFontOptions = {},
): () => void {
  const cache = queryClient.getQueryCache()
  let frame = 0
  let timer: number | undefined
  let unsubscribe: (() => void) | undefined
  const stop = () => {
    unsubscribe?.()
    unsubscribe = undefined
    window.clearTimeout(timer)
    window.cancelAnimationFrame(frame)
  }
  const start = () => {
    stop()
    // 取れなくても和文はシステムフォントで描けるので、失敗は捨てる。
    load().then(() => mark.write(), () => undefined)
  }
  if (mark.read()) {
    start()
    return stop
  }
  const settled = () => queryClient.isFetching() === 0 && cache.getAll().some((query) => query.state.status !== 'pending')
  const check = () => {
    if (frame !== 0 || !settled()) return
    frame = window.requestAnimationFrame(() => {
      frame = window.requestAnimationFrame(() => {
        frame = 0
        if (settled()) start()
      })
    })
  }
  unsubscribe = cache.subscribe(check)
  timer = window.setTimeout(start, timeoutMs)
  return stop
}
