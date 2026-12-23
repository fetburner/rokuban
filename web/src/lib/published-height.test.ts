import { afterEach, describe, expect, it, vi } from 'vitest'

import { observeHeight } from '@/lib/published-height'

type Callback = (entries: Partial<ResizeObserverEntry>[]) => void

/** 通知をテスト側から起こせる ResizeObserver。 */
function stubResizeObserver() {
  const observers: { callback: Callback; disconnected: boolean }[] = []
  const observed: (ResizeObserverOptions | undefined)[] = []
  vi.stubGlobal(
    'ResizeObserver',
    class {
      record: { callback: Callback; disconnected: boolean }
      constructor(callback: Callback) {
        this.record = { callback, disconnected: false }
        observers.push(this.record)
      }
      observe(_target: Element, options?: ResizeObserverOptions) {
        observed.push(options)
      }
      unobserve() {}
      disconnect() {
        this.record.disconnected = true
      }
    },
  )
  const notify = (target: Element, blockSize?: number) => {
    for (const observer of observers.filter((o) => !o.disconnected)) {
      observer.callback([
        { target, borderBoxSize: blockSize === undefined ? undefined : [{ blockSize, inlineSize: 100 }] },
      ])
    }
  }
  return { observers, observed, notify }
}

describe('observeHeight', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('観測を始めた時点では高さを読まず、通知の高さを整数の px で書く', () => {
    const { notify } = stubResizeObserver()
    const el = document.createElement('div')
    // offsetHeight を読むと、その場でレイアウトを強制する
    const offsetHeight = vi.spyOn(el, 'offsetHeight', 'get')
    const write = vi.fn()
    observeHeight(el, '', write)
    expect(write).not.toHaveBeenCalled()

    notify(el, 56.4)
    expect(write).toHaveBeenCalledWith('56px')
    expect(offsetHeight).not.toHaveBeenCalled()
  })

  it('border box を監視する（padding や border だけの変化も通知される）', () => {
    const { observed } = stubResizeObserver()
    observeHeight(document.createElement('div'), '', vi.fn())
    expect(observed).toEqual([{ box: 'border-box' }])
  })

  it('今の値と同じ高さは書かず、変わったときだけ書く', () => {
    const { notify } = stubResizeObserver()
    const el = document.createElement('div')
    const write = vi.fn()
    observeHeight(el, '0px', write)

    // バナーが出ていないときの 0 は、読む側の既定値と同じなので書かない
    notify(el, 0)
    expect(write).not.toHaveBeenCalled()
    notify(el, 40)
    notify(el, 40)
    notify(el, 0)
    expect(write.mock.calls).toEqual([['40px'], ['0px']])
  })

  it('borderBoxSize の無い環境では、通知の後に offsetHeight を読む', () => {
    const { notify } = stubResizeObserver()
    const el = document.createElement('div')
    vi.spyOn(el, 'offsetHeight', 'get').mockReturnValue(72)
    const write = vi.fn()
    observeHeight(el, '', write)
    notify(el)
    expect(write).toHaveBeenCalledWith('72px')
  })

  it('解除した後の通知では書かない', () => {
    const { notify } = stubResizeObserver()
    const el = document.createElement('div')
    const write = vi.fn()
    const stop = observeHeight(el, '', write)
    stop()
    notify(el, 30)
    expect(write).not.toHaveBeenCalled()
  })
})
