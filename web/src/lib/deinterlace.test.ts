import { describe, expect, it } from 'vitest'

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
})
