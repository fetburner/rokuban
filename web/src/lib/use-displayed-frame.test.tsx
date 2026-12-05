import { act, renderHook } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { useDisplayedFrameSeconds } from '@/lib/use-displayed-frame'

type Cb = (now: number, metadata: { mediaTime: number }) => void

/** requestVideoFrameCallback を持つ偽の video。fire で登録済みの通知を 1 回起こす。 */
function fakeVideo(withApi = true) {
  const video = document.createElement('video')
  // jsdom の currentTime は代入が効かないので、テストが動かせる値にする。
  let currentTime = 2.5
  Object.defineProperty(video, 'currentTime', { get: () => currentTime, set: (v: number) => { currentTime = v }, configurable: true })
  let cb: Cb | null = null
  if (withApi) {
    Object.assign(video, {
      requestVideoFrameCallback: (c: Cb) => {
        cb = c
        return 1
      },
      cancelVideoFrameCallback: () => {
        cb = null
      },
    })
  }
  return {
    video,
    fire: (mediaTime: number) => {
      const c = cb
      cb = null
      act(() => c?.(0, { mediaTime }))
    },
  }
}

function setup(initial: HTMLVideoElement, enabled = true) {
  const ref = { current: initial }
  const view = renderHook(({ on, k }) => useDisplayedFrameSeconds(ref, on, k), {
    initialProps: { on: enabled, k: 'a' },
  })
  return {
    get: () => view.result.current(),
    rerender: (video: HTMLVideoElement, on = true, k = 'a') => {
      ref.current = video
      view.rerender({ on, k })
    },
  }
}

describe('useDisplayedFrameSeconds', () => {
  it('(a) 通知で mediaTime が入る', () => {
    const f = fakeVideo()
    const h = setup(f.video)
    expect(h.get()).toBeNull()
    f.fire(2.5)
    expect(h.get()).toBe(2.5)
  })

  it('(b) seeking で捨てる', () => {
    const f = fakeVideo()
    const h = setup(f.video)
    f.fire(2.5)
    act(() => {
      f.video.dispatchEvent(new Event('seeking'))
    })
    expect(h.get()).toBeNull()
  })

  it('(c) enabled=false では追わない', () => {
    const f = fakeVideo()
    const h = setup(f.video, false)
    f.fire(2.5)
    expect(h.get()).toBeNull()
  })

  it('(d) API が無ければ null', () => {
    const f = fakeVideo(false)
    const h = setup(f.video)
    expect(h.get()).toBeNull()
  })

  it('(e) 要素の作り直しで null に戻り、新しい要素の通知を拾う', () => {
    const a = fakeVideo()
    const b = fakeVideo()
    const h = setup(a.video)
    a.fire(2.5)
    h.rerender(b.video, true, 'b')
    expect(h.get()).toBeNull()
    b.video.currentTime = 7
    b.fire(7)
    expect(h.get()).toBe(7)
    a.fire(9)
    expect(h.get()).toBe(7)
  })

  it('(f) 再生位置から 0.5 秒を超えて離れた mediaTime は捨てる（映像が止まった・古い値）', () => {
    const f = fakeVideo()
    const h = setup(f.video)
    f.video.currentTime = 11
    f.fire(11.4)
    expect(h.get()).toBe(11.4)
    f.video.currentTime = 1.5
    f.fire(11.9453)
    expect(h.get()).toBeNull()
    f.video.currentTime = 12
    f.fire(11.6)
    expect(h.get()).toBe(11.6)
  })

  it('(g) 再生が進んで、最後の通知から 0.5 秒を超えて離れたら捨てる', () => {
    const f = fakeVideo()
    const h = setup(f.video)
    f.video.currentTime = 0.4
    f.fire(0.4)
    expect(h.get()).toBe(0.4)
    f.video.currentTime = 0.8
    expect(h.get()).toBe(0.4)
    f.video.currentTime = 0.91
    expect(h.get()).toBeNull()
  })
})
