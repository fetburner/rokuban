import type * as Aribb24Module from 'aribb24.js'
import type { PrivateStream } from '@mpeg2toh264/player'

/** CaptionVisibility は字幕と文字スーパーの表示の有無。二つは互いに独立に切り替える。 */
export type CaptionVisibility = { captions: boolean; superimpose: boolean }

/** CaptionLayers は player が渡す字幕の PES を aribb24.js の層へ流す。 */
export type CaptionLayers = {
  /** push は player の private_stream の PES を渡す。`pts` が null のものは捨てる。 */
  push(stream: PrivateStream): void
  setVisibility(visibility: CaptionVisibility): void
  destroy(): void
}

/** CaptionLayersFactory は video の上に字幕の層を作る。テストは偽の層で差し替える。 */
export type CaptionLayersFactory = (video: HTMLVideoElement, visibility: CaptionVisibility) => CaptionLayers

type Aribb24 = Pick<typeof Aribb24Module, 'Controller' | 'MPEGTSFeeder' | 'CanvasMainThreadRenderer'>

type Layer = {
  kind: 'Caption' | 'Superimpose'
  controller: InstanceType<Aribb24['Controller']>
  feeder: InstanceType<Aribb24['MPEGTSFeeder']>
  renderer: InstanceType<Aribb24['CanvasMainThreadRenderer']>
}

/** 読み込みを待つ間に溜める PES の上限。溢れたら古いものから捨てる（kotatsu と同じ件数）。 */
const MAX_BUFFERED = 256

/**
 * createCaptionLayers は player の PES を aribb24.js の字幕の層と文字スーパーの層へ流す。
 *
 * aribb24.js は 2.x を使う。保守が続いていて、feeder・controller・renderer が分かれているので、
 * 字幕と文字スーパーを別々に出し入れできる。kotatsu も同じ player のイベントで使っている。
 * 1.x（2024-10 の 1.11.5 で止まっている）は KonomiTV（DPlayer）が使う形で、`CanvasRenderer` と
 * `pushID3v2PRIVData` を使う。こちらは今の player の形に合わない。
 *
 * 両方の層に同じ PES を渡す。どちらの層に描くかは feeder の `receive.type` で aribb24.js が決める。
 * web/src は PES の PID も中身も読まない。`pts` が null の PES を渡さないのは、受け取った時点の
 * `video.currentTime` で埋めると、変換が再生より先読みする分だけ早く出るからである。
 *
 * aribb24.js は動的 import で読むので、再生画面の外の初期バンドルに入らない。読み込みか層の作成に
 * 失敗しても例外は投げず、映像は止めない（字幕が出ないだけになる）。
 */
export function createCaptionLayers(
  video: HTMLVideoElement,
  visibility: CaptionVisibility,
  load: () => Promise<Aribb24> = () => import('aribb24.js'),
): CaptionLayers {
  let state: 'loading' | 'ready' | 'closed' = 'loading'
  let current = visibility
  let layers: Layer[] = []
  let buffer: Array<{ data: ArrayBuffer; pts: number }> = []

  const shownBy = (v: CaptionVisibility, kind: Layer['kind']) => (kind === 'Caption' ? v.captions : v.superimpose)

  const build = (aribb24: Aribb24) => {
    for (const kind of ['Caption', 'Superimpose'] as const) {
      const controller = new aribb24.Controller()
      const feeder = new aribb24.MPEGTSFeeder({ receive: { type: kind } })
      const renderer = new aribb24.CanvasMainThreadRenderer()
      // 後始末で壊せるように、作った直後に登録する。
      const layer: Layer = { kind, controller, feeder, renderer }
      layers.push(layer)
      const canvas = renderer.getPresentationCanvas()
      canvas.setAttribute('aria-hidden', 'true')
      canvas.setAttribute('data-testid', kind === 'Caption' ? 'ts-captions' : 'ts-superimpose')
      controller.attachFeeder(feeder)
      controller.attachRenderer(renderer)
      controller.attachMedia(video)
      if (shownBy(current, kind)) controller.show()
      else controller.hide()
    }
    state = 'ready'
    for (const { data, pts } of buffer) feed(data, pts)
    buffer = []
  }

  const feed = (data: ArrayBuffer, pts: number) => {
    for (const layer of layers) layer.feeder.feedB24(data, pts)
  }

  const teardown = () => {
    for (const layer of layers) {
      layer.controller.detachMedia()
      layer.feeder.destroy()
      layer.renderer.destroy()
    }
    layers = []
  }

  // 読み込みは作成と同時に始める。失敗・破棄の後は溜めた PES を捨てて、何もしない。
  new Promise<Aribb24>((resolve) => resolve(load()))
    .then((aribb24) => {
      if (state !== 'loading') return
      build(aribb24)
    })
    .catch(() => {
      if (state !== 'loading') return
      state = 'closed'
      buffer = []
      teardown()
    })

  return {
    push(stream) {
      const pts = stream.pts
      if (pts === null || state === 'closed') return
      if (state === 'loading') {
        buffer.push({ data: stream.data, pts })
        if (buffer.length > MAX_BUFFERED) buffer.shift()
        return
      }
      feed(stream.data, pts)
    },
    setVisibility(next) {
      const prev = current
      current = next
      if (state !== 'ready') return
      // 変わった層だけを出し入れする。
      for (const layer of layers) {
        if (shownBy(prev, layer.kind) === shownBy(next, layer.kind)) continue
        if (shownBy(next, layer.kind)) layer.controller.show()
        else layer.controller.hide()
      }
    },
    destroy() {
      if (state === 'closed') return
      state = 'closed'
      buffer = []
      teardown()
    },
  }
}
