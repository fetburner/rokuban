// 録画の TS 再生（`@mpeg2toh264/player` の Mpeg2TsPlayer）の偽物。
// 実際の変換は実 Chrome でしか測れないので、ここでは「生成・load・破棄・follow・音声」の配線と
// player が出すイベントの流し込みだけを見る。import すると、動的 import の先が偽物になる。
import { vi } from 'vitest'

export type FakeTsPlayer = {
  readonly video: HTMLVideoElement
  readonly options: Record<string, unknown>
  follow: boolean
  url: string | null
  audio: unknown
  load: ReturnType<typeof vi.fn<(url: string) => Promise<void>>>
  destroy: ReturnType<typeof vi.fn>
  selectAudio: ReturnType<typeof vi.fn<(pid: number) => void>>
  selectDualMono: ReturnType<typeof vi.fn<(sub: boolean) => void>>
  /** load の結果を差し替える。既定は解決。 */
  loadImpl: (url: string) => Promise<void>
  emit(type: string, detail?: unknown): void
}

const tsPlayerMock = vi.hoisted(() => ({
  instances: [] as FakeTsPlayer[],
}))

/** tsPlayerInstances は作られた偽 player を作られた順に返す。 */
export function tsPlayerInstances(): readonly FakeTsPlayer[] {
  return tsPlayerMock.instances
}

vi.mock('@mpeg2toh264/player', async (importOriginal) => {
  const original = await importOriginal<typeof import('@mpeg2toh264/player')>()
  class FakeMpeg2TsPlayer extends EventTarget implements FakeTsPlayer {
    follow: boolean
    url: string | null = null
    audio: unknown = null
    loadImpl: (url: string) => Promise<void> = () => Promise.resolve()
    load = vi.fn((url: string) => {
      this.url = url
      this.video.dataset.tsSource = url
      return this.loadImpl(url)
    })
    destroy = vi.fn()
    selectAudio = vi.fn<(pid: number) => void>()
    selectDualMono = vi.fn<(sub: boolean) => void>()

    readonly video: HTMLVideoElement
    readonly options: Record<string, unknown>

    constructor(video: HTMLVideoElement, options: Record<string, unknown>) {
      super()
      this.video = video
      this.options = options
      this.follow = options.follow === true
      tsPlayerMock.instances.push(this)
    }

    emit(type: string, detail: unknown = {}): void {
      this.dispatchEvent(new CustomEvent(type, { detail }))
    }
  }
  return { ...original, Mpeg2TsPlayer: FakeMpeg2TsPlayer }
})

/** tsPlayerFor は video に接続した最新の偽 player を返す。 */
export function tsPlayerFor(video: HTMLVideoElement): FakeTsPlayer {
  const player = [...tsPlayerMock.instances].reverse().find((candidate) => candidate.video === video)
  if (!player) throw new Error('video に接続した録画 TS の player がありません')
  return player
}

/** emitTsPlayerError は player の error を流す。文言は使われないので、固定の文言にする。 */
export function emitTsPlayerError(video: HTMLVideoElement): void {
  tsPlayerFor(video).emit('error', { error: new Error('player failed') })
}

export function resetTsPlayerMock(): void {
  tsPlayerMock.instances.length = 0
}
