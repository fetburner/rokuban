import { afterEach, describe, expect, it, vi } from 'vitest'

import { publishHeight } from './publish-height'

type Callback = (entries: Array<Partial<ResizeObserverEntry>>) => void

/** 通知を手で起こせる ResizeObserver。 */
function fakeObserver() {
  const observers: Array<{ callback: Callback; disconnected: boolean }> = []
  vi.stubGlobal('ResizeObserver', class {
    private item: { callback: Callback; disconnected: boolean }
    constructor(callback: Callback) {
      this.item = { callback, disconnected: false }
      observers.push(this.item)
    }
    observe() {}
    unobserve() {}
    disconnect() { this.item.disconnected = true }
  })
  return {
    resize(blockSize: number) {
      for (const item of observers) {
        if (!item.disconnected) item.callback([{ borderBoxSize: [{ blockSize, inlineSize: 100 }] }])
      }
    },
  }
}

afterEach(() => vi.unstubAllGlobals())

describe('publishHeight', () => {
  it('ResizeObserver の通知から書き、マウント時にはレイアウトを読まない', () => {
    const observer = fakeObserver()
    const element = document.createElement('div')
    const target = document.createElement('div')
    const offsetHeight = vi.spyOn(element, 'offsetHeight', 'get')
    publishHeight(element, target, '--h')
    expect(target.style.getPropertyValue('--h')).toBe('')
    observer.resize(56.4)
    expect(target.style.getPropertyValue('--h')).toBe('56px')
    expect(offsetHeight).not.toHaveBeenCalled()
  })

  it('値が変わらなければ書かない', () => {
    const observer = fakeObserver()
    const target = document.createElement('div')
    const setProperty = vi.spyOn(target.style, 'setProperty')
    publishHeight(document.createElement('div'), target, '--h', '0px')
    observer.resize(0)
    expect(setProperty).not.toHaveBeenCalled()
    observer.resize(40)
    observer.resize(40)
    expect(setProperty).toHaveBeenCalledTimes(1)
    expect(target.style.getPropertyValue('--h')).toBe('40px')
  })

  it('止めた後は書かない', () => {
    const observer = fakeObserver()
    const target = document.createElement('div')
    const stop = publishHeight(document.createElement('div'), target, '--h')
    stop()
    observer.resize(40)
    expect(target.style.getPropertyValue('--h')).toBe('')
  })
})
