import type { PrivateStream } from '@mpeg2toh264/player'
import type * as Aribb24 from 'aribb24.js'
import { describe, expect, it, vi } from 'vitest'

import { createCaptionLayers } from '@/lib/captions'

type Library = Pick<typeof Aribb24, 'Controller' | 'MPEGTSFeeder' | 'CanvasMainThreadRenderer'>

type Feed = { layer: string; bytes: number[]; pts: number }

/**
 * fakeLibrary は aribb24.js の 3 つの型を、呼び出しを記録するだけの偽物にする。
 * `log` は層ごとの呼び出しを順に、`feeds` は feedB24 の引数を、`controllers` は作った controller を残す。
 */
function fakeLibrary() {
  const log: string[] = []
  const feeds: Feed[] = []
  const controllers: unknown[] = []

  class FakeFeeder {
    readonly kind: string
    constructor(option: { receive: { type: string } }) {
      this.kind = option.receive.type
    }
    feedB24(data: ArrayBufferLike, pts: number) {
      feeds.push({ layer: this.kind, bytes: [...new Uint8Array(data)], pts })
    }
    destroy() {
      log.push(`${this.kind}.feeder.destroy`)
    }
  }

  class FakeRenderer {
    readonly canvas = document.createElement('canvas')
    getPresentationCanvas() {
      return this.canvas
    }
    destroy() {
      log.push(`renderer.destroy:${this.canvas.getAttribute('data-testid')}`)
    }
  }

  class FakeController {
    kind = ''
    constructor() {
      controllers.push(this)
    }
    attachFeeder(feeder: FakeFeeder) {
      this.kind = feeder.kind
    }
    attachRenderer() {}
    attachMedia() {
      log.push(`${this.kind}.attachMedia`)
    }
    detachMedia() {
      log.push(`${this.kind}.detachMedia`)
    }
    show() {
      log.push(`${this.kind}.show`)
    }
    hide() {
      log.push(`${this.kind}.hide`)
    }
  }

  const lib = {
    Controller: FakeController,
    MPEGTSFeeder: FakeFeeder,
    CanvasMainThreadRenderer: FakeRenderer,
  } as unknown as Library
  return { load: () => Promise.resolve(lib), log, feeds, controllers }
}

/** pes は data が 1 バイトの PES を作る。中身は読まれないことを示すために 1 バイトだけ持たせる。 */
function pes(byte: number, pts: number | null): PrivateStream {
  return { pid: 0x1234, data: new Uint8Array([byte]).buffer, pts }
}

/** flush は既に予約されたマイクロタスクがすべて終わるまで待つ。 */
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

const video = () => document.createElement('video')

describe('createCaptionLayers', () => {
  it('pts のある PES を、字幕と文字スーパーの両方の層に (data, pts) で渡す', async () => {
    const lib = fakeLibrary()
    const layers = createCaptionLayers(video(), { captions: true, superimpose: true }, lib.load)
    await vi.waitFor(() => expect(lib.controllers).toHaveLength(2))

    layers.push(pes(0x41, 1.5))

    expect(lib.feeds).toEqual([
      { layer: 'Caption', bytes: [0x41], pts: 1.5 },
      { layer: 'Superimpose', bytes: [0x41], pts: 1.5 },
    ])
  })

  it('pts が null の PES は渡さない', async () => {
    const lib = fakeLibrary()
    const layers = createCaptionLayers(video(), { captions: true, superimpose: true }, lib.load)
    await vi.waitFor(() => expect(lib.controllers).toHaveLength(2))

    layers.push(pes(0x41, null))
    layers.push(pes(0x42, 2))

    expect(lib.feeds).toEqual([
      { layer: 'Caption', bytes: [0x42], pts: 2 },
      { layer: 'Superimpose', bytes: [0x42], pts: 2 },
    ])
  })

  it('読み込み前に届いた PES を溜め、読み終えたら渡す', async () => {
    const lib = fakeLibrary()
    const layers = createCaptionLayers(video(), { captions: true, superimpose: true }, lib.load)
    layers.push(pes(0x41, 1))
    layers.push(pes(0x42, 2))

    await vi.waitFor(() => expect(lib.feeds).toHaveLength(4))

    expect(lib.feeds).toEqual([
      { layer: 'Caption', bytes: [0x41], pts: 1 },
      { layer: 'Superimpose', bytes: [0x41], pts: 1 },
      { layer: 'Caption', bytes: [0x42], pts: 2 },
      { layer: 'Superimpose', bytes: [0x42], pts: 2 },
    ])
  })

  it('字幕と文字スーパーの切替は、それぞれの層だけを出し入れする', async () => {
    const lib = fakeLibrary()
    const layers = createCaptionLayers(video(), { captions: true, superimpose: true }, lib.load)
    await vi.waitFor(() => expect(lib.controllers).toHaveLength(2))
    expect(lib.log).toEqual([
      'Caption.attachMedia',
      'Caption.show',
      'Superimpose.attachMedia',
      'Superimpose.show',
    ])

    lib.log.length = 0
    layers.setVisibility({ captions: false, superimpose: true })
    expect(lib.log).toEqual(['Caption.hide'])

    lib.log.length = 0
    layers.setVisibility({ captions: false, superimpose: false })
    expect(lib.log).toEqual(['Superimpose.hide'])
  })

  it('溜めるのは 256 件までで、溢れたら古いものから捨てる', async () => {
    const lib = fakeLibrary()
    const layers = createCaptionLayers(video(), { captions: true, superimpose: true }, lib.load)
    for (let pts = 0; pts < 300; pts++) layers.push(pes(0x41, pts))

    await vi.waitFor(() => expect(lib.feeds).toHaveLength(512))
    const captionPts = lib.feeds.filter((feed) => feed.layer === 'Caption').map((feed) => feed.pts)
    expect(captionPts).toHaveLength(256)
    expect(captionPts[0]).toBe(44)
    expect(captionPts[255]).toBe(299)
  })

  it('読み込みの前に破棄したら、読み終えても層を作らない', async () => {
    const lib = fakeLibrary()
    const layers = createCaptionLayers(video(), { captions: true, superimpose: true }, lib.load)
    layers.push(pes(0x41, 1))
    layers.destroy()

    await flush()

    expect(lib.controllers).toHaveLength(0)
    expect(lib.feeds).toEqual([])
  })

  it('破棄すると controller・feeder・renderer を破棄する', async () => {
    const lib = fakeLibrary()
    const layers = createCaptionLayers(video(), { captions: true, superimpose: true }, lib.load)
    await vi.waitFor(() => expect(lib.controllers).toHaveLength(2))

    lib.log.length = 0
    layers.destroy()
    expect(lib.log).toEqual([
      'Caption.detachMedia',
      'Caption.feeder.destroy',
      'renderer.destroy:ts-captions',
      'Superimpose.detachMedia',
      'Superimpose.feeder.destroy',
      'renderer.destroy:ts-superimpose',
    ])

    layers.push(pes(0x41, 3))
    expect(lib.feeds).toEqual([])
  })

  it('読み込みに失敗しても例外を投げない', async () => {
    const layers = createCaptionLayers(video(), { captions: true, superimpose: true }, () =>
      Promise.reject(new Error('chunk load failed')),
    )
    await flush()

    expect(() => layers.push(pes(0x41, 1))).not.toThrow()
    expect(() => layers.setVisibility({ captions: false, superimpose: false })).not.toThrow()
    expect(() => layers.destroy()).not.toThrow()
  })
})
