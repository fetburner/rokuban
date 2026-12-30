import { renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useAutoLoadNextPage } from '@/lib/use-auto-load'

// jsdom はレイアウトを計算しない。計測できる環境として扱い、番兵の可視は偽の observer で決める。
vi.mock('@/lib/list-virtualization', () => ({ domLayoutMeasurable: () => true }))

/** 実物と同じく、観測を始めた直後に今の可視を 1 回だけ知らせる。変化しない限り、以後は何も知らせない。 */
let sentinelVisible = true
class FakeIntersectionObserver {
  private readonly callback: IntersectionObserverCallback
  constructor(callback: IntersectionObserverCallback) {
    this.callback = callback
  }
  observe() {
    this.callback(
      [{ isIntersecting: sentinelVisible } as IntersectionObserverEntry],
      this as unknown as IntersectionObserver,
    )
  }
  disconnect() {}
}

beforeEach(() => {
  sentinelVisible = true
  vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver)
})
afterEach(() => {
  vi.unstubAllGlobals()
})

function renderAutoLoad() {
  const fetchNextPage = vi.fn(() => Promise.resolve())
  const sentinelRef = { current: document.createElement('div') }
  const idle = { hasNextPage: true, isFetching: false, isFetchNextPageError: false, rowCount: 10 }
  const view = renderHook(
    ({ rowCount, ...query }: typeof idle) =>
      useAutoLoadNextPage({ sentinelRef, mounted: true, rowCount, query: { ...query, fetchNextPage } }),
    { initialProps: idle },
  )
  return { fetchNextPage, idle, rerender: view.rerender }
}

describe('useAutoLoadNextPage', () => {
  it('続きが届いても番兵が見えたままなら、次も読む', () => {
    const { fetchNextPage, idle, rerender } = renderAutoLoad()
    expect(fetchNextPage).toHaveBeenCalledTimes(1)
    rerender({ ...idle, isFetching: true })
    expect(fetchNextPage).toHaveBeenCalledTimes(1)
    rerender({ ...idle, rowCount: 20 })
    expect(fetchNextPage).toHaveBeenCalledTimes(2)
  })

  it('取得が打ち切られて行が増えなくても、終われば読み直す', () => {
    const { fetchNextPage, idle, rerender } = renderAutoLoad()
    rerender({ ...idle, isFetching: true })
    rerender(idle)
    expect(fetchNextPage).toHaveBeenCalledTimes(2)
  })

  it('番兵が画面から出たら読まない', () => {
    const { fetchNextPage, idle, rerender } = renderAutoLoad()
    rerender({ ...idle, isFetching: true })
    sentinelVisible = false
    rerender({ ...idle, rowCount: 20 })
    expect(fetchNextPage).toHaveBeenCalledTimes(1)
  })

  it('続きの取得に失敗した後と、続きが無いときは読まない', () => {
    const { fetchNextPage, idle, rerender } = renderAutoLoad()
    rerender({ ...idle, isFetching: true })
    rerender({ ...idle, isFetchNextPageError: true })
    rerender({ ...idle, isFetching: true })
    rerender({ ...idle, hasNextPage: false, rowCount: 20 })
    expect(fetchNextPage).toHaveBeenCalledTimes(1)
  })
})
