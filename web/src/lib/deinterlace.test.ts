import { describe, expect, it, vi } from 'vitest'

import { createDeinterlacer, scanAt } from '@/lib/deinterlace'

const interlacedTff = { interlaced: true, topFieldFirst: true }
const progressive = { interlaced: false, topFieldFirst: false }
const timeline = [
  { start: 10, codedSize: { width: 1440, height: 1080 } },
  { start: 20, scan: interlacedTff },
  { start: 30, codedSize: { width: 1920, height: 1080 } },
  { start: 40, scan: progressive },
]

describe('scanAt', () => {
  it.each([
    ['最初の知らせより前は不明', 5, null],
    ['走査方式の無い区切りだけなら不明', 15, null],
    ['区切りの開始時刻ちょうどからその方式', 20, interlacedTff],
    ['走査方式の無い区切りを越えても直前の方式のまま', 35, interlacedTff],
    ['後の知らせで切り替わる', 40, progressive],
  ])('%s', (_name, seconds, expected) => {
    expect(scanAt(timeline, seconds)).toEqual(expected)
  })
})

describe('createDeinterlacer', () => {
  // jsdom には requestVideoFrameCallback も WebGL2 も無い。ここで投げると player が
  // error を出して読み込みごと失敗するので、何もしないまま素の <video> を残す。
  it('描けない環境では投げず、canvas も足さず、running は false のまま', () => {
    const parent = document.createElement('div')
    const video = document.createElement('video')
    parent.append(video)
    const deinterlacer = createDeinterlacer(video)
    deinterlacer.videoTimeline = timeline
    deinterlacer.enabled = true
    expect(deinterlacer.enabled).toBe(true)
    expect(deinterlacer.running).toBe(false)
    expect(parent.children).toHaveLength(1)
    deinterlacer.destroy()
    expect(parent.children).toHaveLength(1)
  })

  // 同じフレームを 2 回描くと前と今が同じ絵になり、シェーダーは動き 0 と見て縞を残す。
  it('同じ mediaTime の通知では描き直さず、次のフレームとシークの後は描く', () => {
    const draws: unknown[] = []
    // 呼ばれた GL のメソッドは何でも成功を返し、drawArrays の回数だけ数える。
    const gl = new Proxy({}, {
      get: (_target, name) => {
        if (name === 'drawArrays') return () => draws.push(name)
        if (name === 'getExtension') return () => null
        return () => ({})
      },
    })
    const getContext = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(gl as never)
    const video = document.createElement('video')
    Object.defineProperty(video, 'videoWidth', { value: 1440 })
    Object.defineProperty(video, 'videoHeight', { value: 1080 })
    let onFrame: VideoFrameRequestCallback | null = null
    video.requestVideoFrameCallback = (callback) => { onFrame = callback; return 1 }
    video.cancelVideoFrameCallback = () => {}
    document.createElement('div').append(video)
    try {
      const deinterlacer = createDeinterlacer(video)
      deinterlacer.videoTimeline = timeline
      deinterlacer.enabled = true
      const frame = (mediaTime: number) =>
        onFrame?.(0, { mediaTime } as VideoFrameCallbackMetadata)
      frame(25)
      frame(25)
      expect(draws).toHaveLength(1)
      frame(25.033)
      expect(draws).toHaveLength(2)
      video.dispatchEvent(new Event('seeking'))
      frame(25.033)
      expect(draws).toHaveLength(3)
      deinterlacer.destroy()
    } finally {
      getContext.mockRestore()
    }
  })
})
