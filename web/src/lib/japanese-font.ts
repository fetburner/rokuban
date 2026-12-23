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
  /** データの描画を待つ最長の時間。最初の画面の準備ができてから（screenReady が無ければ呼び出しから）数える。 */
  timeoutMs?: number
  mark?: JapaneseFontMark
  /**
   * 最初の画面の準備ができたら ready を呼ぶ購読。戻り値は購読の解除。渡すと、それまでは待ちも時間切れも
   * 始めない。画面の JS の取得中はクエリが動いていないので、殻のクエリだけで「落ち着いた」とみなしたり、
   * 遅い回線で JS の取得だけで時間切れになったりするのを防ぐ。
   */
  screenReady?: (ready: () => void) => () => void
}

/**
 * scheduleJapaneseFont は、最初の画面のデータが描かれてから和文 webfont（Noto Sans JP）の CSS を読む。
 * 和文の字種チャンクは 1 画面で 20〜30 個、約 0.5〜0.7 MB あり、先に取るとモバイル回線で API と画像の
 * 帯域を奪う。
 *
 * 最初の画面の準備ができた後（screenReady）、取得中のクエリが無く、どれかが応答を持った状態が
 * 2 フレーム続いたら読む。1 フレームは、requestAnimationFrame の後の描画が済んでからのタスクまでと数える。
 * requestAnimationFrame の中で読むと、応答を描く重いフレームでは、行の描画（LCP）より前に要求が始まる。
 * 応答を描いた直後に次のクエリ（前の応答に依存するクエリ）が始まる画面では、その応答まで待つ。準備ができてから timeoutMs（既定 3 秒）が経ったら、データの有無によらず読む。
 * データの描画を待つのは最長でこの時間である。実回線で API の応答がこれを超えると、帯域を取り合う。
 *
 * 読み込みが一度成功した端末には印を付け、次回からは待たずにすぐ読む（キャッシュ済みなら、
 * 最初の描画から和文が Noto で出る）。印が読めない環境は、印が無いときと同じく描画を待つ。
 */
export function scheduleJapaneseFont(
  queryClient: QueryClient,
  load: () => Promise<unknown>,
  { timeoutMs = 3_000, mark = localStorageMark, screenReady }: ScheduleJapaneseFontOptions = {},
): () => void {
  const cache = queryClient.getQueryCache()
  let frame = 0
  let afterFrame: number | undefined
  let timer: number | undefined
  let unsubscribe: (() => void) | undefined
  let unsubscribeScreen: (() => void) | undefined
  const stop = () => {
    unsubscribeScreen?.()
    unsubscribeScreen = undefined
    unsubscribe?.()
    unsubscribe = undefined
    window.clearTimeout(timer)
    window.clearTimeout(afterFrame)
    window.cancelAnimationFrame(frame)
    frame = 0
    afterFrame = undefined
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
  // 次のフレームの描画が済んでから next を呼ぶ。requestAnimationFrame はそのフレームの描画の前に走るので、
  // 描画の後のタスク（setTimeout）まで待つ。
  const afterPaint = (next: () => void) => {
    frame = window.requestAnimationFrame(() => {
      frame = 0
      afterFrame = window.setTimeout(() => {
        afterFrame = undefined
        next()
      }, 0)
    })
  }
  let pending = false
  const check = () => {
    if (pending || !settled()) return
    pending = true
    afterPaint(() => afterPaint(() => {
      pending = false
      if (settled()) start()
    }))
  }
  let waiting = false
  const wait = () => {
    if (waiting) return
    waiting = true
    unsubscribeScreen?.()
    unsubscribeScreen = undefined
    unsubscribe = cache.subscribe(check)
    timer = window.setTimeout(start, timeoutMs)
    // 準備ができた時点で落ち着いていれば、それ以上キャッシュが変わらなくても読めるようにする。
    // 画面が描いた直後にクエリを始めるなら、2 フレームの間に取得中になり、その応答まで待つ。
    check()
  }
  if (screenReady) unsubscribeScreen = screenReady(wait)
  else wait()
  return stop
}
