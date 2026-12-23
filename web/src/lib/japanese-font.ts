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
  /**
   * 落ち着いた時点で読み込み中の画像を返す。返した画像がすべて読み終わる（失敗も含む）まで読み始めない。
   * 既定は、文書の中の遅延読み込みでない画像のうち、まだ読み終わっていないものである。
   */
  pendingImages?: () => HTMLImageElement[]
}

/** decoded は画像のデコードが済むか失敗するまで待つ。decode の無い環境ではすぐ返る。 */
function decoded(image: HTMLImageElement): Promise<void> {
  return typeof image.decode === 'function' ? image.decode().catch(() => undefined) : Promise.resolve()
}

/**
 * eagerPendingImages は、文書の中の遅延読み込みでない画像のうち、まだ読み終わっていないものを返す。
 * ホームの主画像のように、最初の画面で一番大きな要素が画像のとき、その画像はデータの描画の後に
 * 取り始める。同じ時点で和文フォントを取ると、帯域と HTTP/1.1 の接続を取り合う。
 */
export function eagerPendingImages(): HTMLImageElement[] {
  return Array.from(document.images).filter(
    (image) => image.loading !== 'lazy' && (image.getAttribute('src') ?? '') !== '' && !image.complete,
  )
}

/**
 * scheduleJapaneseFont は、最初の画面のデータが描かれてから和文 webfont（Noto Sans JP）の CSS を読む。
 * 和文の字種チャンクは 1 画面で 20〜30 個、約 0.5〜0.7 MB あり、先に取るとモバイル回線で API と画像の
 * 帯域を奪う。
 *
 * 最初の画面の準備ができた後（screenReady）、取得中のクエリが無く、どれかが応答を持った状態が
 * 2 フレーム続き、そのとき読み込み中の遅延読み込みでない画像（pendingImages）が読み終わり、デコードして
 * 2 フレーム描いたら読む。
 * 応答を描いた直後に次のクエリ（前の応答に依存するクエリ）が始まる画面では、その応答まで待つ。準備ができてから timeoutMs（既定 3 秒）が経ったら、データの有無によらず読む。
 * データの描画を待つのは最長でこの時間である。実回線で API の応答がこれを超えると、帯域を取り合う。
 *
 * 読み込みが一度成功した端末には印を付け、次回からは待たずにすぐ読む（キャッシュ済みなら、
 * 最初の描画から和文が Noto で出る）。印が読めない環境は、印が無いときと同じく描画を待つ。
 */
export function scheduleJapaneseFont(
  queryClient: QueryClient,
  load: () => Promise<unknown>,
  {
    timeoutMs = 3_000,
    mark = localStorageMark,
    screenReady,
    pendingImages = eagerPendingImages,
  }: ScheduleJapaneseFontOptions = {},
): () => void {
  const cache = queryClient.getQueryCache()
  let frame = 0
  let timer: number | undefined
  let unsubscribe: (() => void) | undefined
  let unsubscribeScreen: (() => void) | undefined
  let finished = false
  let waitingImages = false
  const stop = () => {
    finished = true
    unsubscribeScreen?.()
    unsubscribeScreen = undefined
    unsubscribe?.()
    unsubscribe = undefined
    window.clearTimeout(timer)
    window.cancelAnimationFrame(frame)
  }
  const start = () => {
    if (finished) return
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
        if (settled()) startAfterImages()
      })
    })
  }
  // 次のフレームの描画が済んでから next を呼ぶ。requestAnimationFrame はそのフレームの描画の前に走るので、
  // 描画の後のタスク（setTimeout）まで待つ。画像は読み終わってもデコードと描画がまだで、そこで要求を
  // 始めると、主画像が画面に出る（LCP）より前に字種チャンクが並ぶ。
  const afterPaint = (next: () => void) => {
    frame = window.requestAnimationFrame(() => {
      frame = 0
      window.setTimeout(next, 0)
    })
  }
  // 画像を待つ間もキャッシュの購読と時間切れは生きている。時間切れになれば、画像を待たずに読む。
  const startAfterImages = () => {
    if (waitingImages) return
    const images = pendingImages()
    if (images.length === 0) {
      start()
      return
    }
    waitingImages = true
    let remaining = images.length
    const done = () => {
      remaining -= 1
      if (remaining === 0) void Promise.all(images.map((image) => decoded(image))).then(() => afterPaint(() => afterPaint(start)))
    }
    for (const image of images) {
      if (image.complete) {
        done()
        continue
      }
      image.addEventListener('load', done, { once: true })
      image.addEventListener('error', done, { once: true })
    }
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
