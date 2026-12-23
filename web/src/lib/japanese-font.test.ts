import { QueryClient } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { JAPANESE_FONT_LOADED_KEY, eagerPendingImages, scheduleJapaneseFont } from '@/lib/japanese-font'

/** deferred は外から解決できる Promise を返す。クエリの応答が届く瞬間をテスト側で決める。 */
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

/** frames はデータの描画の後の 2 フレームと、その間のマイクロタスクを進める。 */
async function frames() {
  await vi.advanceTimersByTimeAsync(40)
}

describe('scheduleJapaneseFont', () => {
  let queryClient: QueryClient

  beforeEach(() => {
    window.localStorage.clear()
    vi.useFakeTimers()
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  })

  afterEach(() => {
    queryClient.clear()
    vi.useRealTimers()
  })

  it('最初のデータが届くまでは読まず、届いた後の描画を待ってから 1 回だけ読む', async () => {
    const load = vi.fn(() => Promise.resolve())
    scheduleJapaneseFont(queryClient, load)
    const response = deferred<string[]>()
    void queryClient.fetchQuery({ queryKey: ['recordings'], queryFn: () => response.promise })
    await frames()
    expect(load).not.toHaveBeenCalled()

    response.resolve(['録画'])
    await vi.advanceTimersByTimeAsync(0)
    // 応答を描く前に取り始めると、モバイル回線で画像と帯域を取り合う
    expect(load).not.toHaveBeenCalled()
    await frames()
    expect(load).toHaveBeenCalledTimes(1)

    await queryClient.fetchQuery({ queryKey: ['channels'], queryFn: () => Promise.resolve(['NHK']) })
    await vi.advanceTimersByTimeAsync(5_000)
    expect(load).toHaveBeenCalledTimes(1)
  })

  it('並んで取得中のクエリが残っていれば、先に届いた分だけでは読まない', async () => {
    const load = vi.fn(() => Promise.resolve())
    scheduleJapaneseFont(queryClient, load)
    const slow = deferred<string[]>()
    void queryClient.fetchQuery({ queryKey: ['programs'], queryFn: () => slow.promise })
    await queryClient.fetchQuery({ queryKey: ['services'], queryFn: () => Promise.resolve(['NHK']) })
    await frames()
    expect(load).not.toHaveBeenCalled()

    slow.resolve(['番組'])
    await frames()
    expect(load).toHaveBeenCalledTimes(1)
  })

  it('応答を描いた直後に次のクエリが始まる画面では、その応答まで待つ', async () => {
    const load = vi.fn(() => Promise.resolve())
    scheduleJapaneseFont(queryClient, load)
    const dependent = deferred<string[]>()
    await queryClient.fetchQuery({ queryKey: ['services'], queryFn: () => Promise.resolve(['NHK']) })
    // 最初の応答を描いた次のフレームで、その応答に依存するクエリが始まる
    await vi.advanceTimersByTimeAsync(16)
    void queryClient.fetchQuery({ queryKey: ['programs'], queryFn: () => dependent.promise })
    await frames()
    expect(load).not.toHaveBeenCalled()

    dependent.resolve(['番組'])
    await frames()
    expect(load).toHaveBeenCalledTimes(1)
  })

  it('取得に失敗しても、その画面は描かれるので読む', async () => {
    const load = vi.fn(() => Promise.resolve())
    scheduleJapaneseFont(queryClient, load)
    const response = deferred<string[]>()
    const fetched = queryClient.fetchQuery({ queryKey: ['recordings'], queryFn: () => response.promise })
    response.reject(new Error('502'))
    await expect(fetched).rejects.toThrow('502')
    await frames()
    expect(load).toHaveBeenCalledTimes(1)
  })

  it('データを取らない画面では timeoutMs の後に読む', async () => {
    const load = vi.fn(() => Promise.resolve())
    scheduleJapaneseFont(queryClient, load, { timeoutMs: 3_000 })
    await vi.advanceTimersByTimeAsync(2_900)
    expect(load).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(100)
    await frames()
    expect(load).toHaveBeenCalledTimes(1)
  })

  it('応答が timeoutMs より遅くても待たずに読み、届いた後に重ねて読まない', async () => {
    const load = vi.fn(() => Promise.resolve())
    scheduleJapaneseFont(queryClient, load, { timeoutMs: 3_000 })
    const response = deferred<string[]>()
    void queryClient.fetchQuery({ queryKey: ['recordings'], queryFn: () => response.promise })
    await vi.advanceTimersByTimeAsync(3_000)
    await frames()
    expect(load).toHaveBeenCalledTimes(1)

    response.resolve(['録画'])
    await frames()
    expect(load).toHaveBeenCalledTimes(1)
  })

  it('描画を待つ間にキャッシュが何度変わっても 1 回だけ読む', async () => {
    const load = vi.fn(() => Promise.resolve())
    scheduleJapaneseFont(queryClient, load)
    await queryClient.fetchQuery({ queryKey: ['services'], queryFn: () => Promise.resolve(['NHK']) })
    queryClient.setQueryData(['services'], ['NHK', 'BS'])
    queryClient.setQueryData(['channels'], ['1'])
    await frames()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(load).toHaveBeenCalledTimes(1)
  })

  it('描画を待つ間に取り消しても読まない', async () => {
    const load = vi.fn(() => Promise.resolve())
    const cancel = scheduleJapaneseFont(queryClient, load)
    await queryClient.fetchQuery({ queryKey: ['recordings'], queryFn: () => Promise.resolve(['録画']) })
    cancel()
    await frames()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(load).not.toHaveBeenCalled()
  })

  it('取り消すと、データが届いても時間が経っても読まない', async () => {
    const load = vi.fn(() => Promise.resolve())
    const cancel = scheduleJapaneseFont(queryClient, load, { timeoutMs: 3_000 })
    cancel()
    await queryClient.fetchQuery({ queryKey: ['recordings'], queryFn: () => Promise.resolve(['録画']) })
    await vi.advanceTimersByTimeAsync(5_000)
    expect(load).not.toHaveBeenCalled()
  })

  describe('読み込み中の画像', () => {
    /** loadingImage はまだ読み終わっていない画像を作る。jsdom は画像を読まないので complete を固定する。 */
    function loadingImage() {
      const image = document.createElement('img')
      Object.defineProperty(image, 'complete', { configurable: true, value: false })
      return image
    }

    it('落ち着いた時点で読み込み中の画像が読み終わるまで待ってから読む', async () => {
      const load = vi.fn(() => Promise.resolve())
      const hero = loadingImage()
      scheduleJapaneseFont(queryClient, load, { pendingImages: () => [hero] })
      await queryClient.fetchQuery({ queryKey: ['home'], queryFn: () => Promise.resolve(['録画']) })
      await frames()
      // ホームの主画像と帯域を取り合わないよう、画像が届くまでは読まない
      expect(load).not.toHaveBeenCalled()

      hero.dispatchEvent(new Event('load'))
      await vi.advanceTimersByTimeAsync(0)
      // 読み終わっても、デコードして画面に出る（LCP）までは読まない
      expect(load).not.toHaveBeenCalled()
      await frames()
      expect(load).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(5_000)
      expect(load).toHaveBeenCalledTimes(1)
    })

    it('画像がすべて読み終わるまで待ち、失敗も読み終わりとみなす', async () => {
      const load = vi.fn(() => Promise.resolve())
      const first = loadingImage()
      const second = loadingImage()
      scheduleJapaneseFont(queryClient, load, { pendingImages: () => [first, second] })
      await queryClient.fetchQuery({ queryKey: ['home'], queryFn: () => Promise.resolve(['録画']) })
      await frames()

      first.dispatchEvent(new Event('error'))
      expect(load).not.toHaveBeenCalled()
      second.dispatchEvent(new Event('load'))
      await frames()
      expect(load).toHaveBeenCalledTimes(1)
    })

    it('画像が読み終わらなくても timeoutMs で読み、後から届いても重ねて読まない', async () => {
      const load = vi.fn(() => Promise.resolve())
      const hero = loadingImage()
      scheduleJapaneseFont(queryClient, load, { pendingImages: () => [hero], timeoutMs: 3_000 })
      await queryClient.fetchQuery({ queryKey: ['home'], queryFn: () => Promise.resolve(['録画']) })
      await frames()
      expect(load).not.toHaveBeenCalled()

      await vi.advanceTimersByTimeAsync(3_000)
      expect(load).toHaveBeenCalledTimes(1)
      hero.dispatchEvent(new Event('load'))
      expect(load).toHaveBeenCalledTimes(1)
    })

    it('画像を待つ間に取り消すと、画像が届いても読まない', async () => {
      const load = vi.fn(() => Promise.resolve())
      const hero = loadingImage()
      const cancel = scheduleJapaneseFont(queryClient, load, { pendingImages: () => [hero] })
      await queryClient.fetchQuery({ queryKey: ['home'], queryFn: () => Promise.resolve(['録画']) })
      await frames()

      cancel()
      hero.dispatchEvent(new Event('load'))
      await vi.advanceTimersByTimeAsync(5_000)
      expect(load).not.toHaveBeenCalled()
    })

    it('既定では、遅延読み込みの画像・src の無い画像・読み終わった画像を待たない', () => {
      document.body.innerHTML = ''
      const eager = loadingImage()
      eager.setAttribute('src', '/api/recordings/1/thumbnail')
      const lazy = loadingImage()
      lazy.setAttribute('src', '/api/recordings/2/thumbnail')
      lazy.loading = 'lazy'
      const empty = loadingImage()
      const loaded = document.createElement('img')
      loaded.setAttribute('src', '/api/recordings/3/thumbnail')
      Object.defineProperty(loaded, 'complete', { value: true })
      document.body.append(eager, lazy, empty, loaded)

      expect(eagerPendingImages()).toEqual([eager])
      document.body.innerHTML = ''
    })
  })

  describe('最初の画面の準備（screenReady）', () => {
    /** screen は準備の購読と、準備ができたと知らせる関数を返す。 */
    function screen() {
      let listener: (() => void) | undefined
      const unsubscribe = vi.fn(() => {
        listener = undefined
      })
      return {
        screenReady: (ready: () => void) => {
          listener = ready
          return unsubscribe
        },
        rendered: () => listener?.(),
        unsubscribe,
      }
    }

    it('準備ができるまでは、殻のクエリが落ち着いても時間切れでも読まない', async () => {
      const load = vi.fn(() => Promise.resolve())
      const { screenReady } = screen()
      scheduleJapaneseFont(queryClient, load, { timeoutMs: 3_000, screenReady })
      // 画面の JS を取っている間に、殻のクエリだけが落ち着く
      await queryClient.fetchQuery({ queryKey: ['capacity'], queryFn: () => Promise.resolve(1) })
      await frames()
      await vi.advanceTimersByTimeAsync(10_000)
      expect(load).not.toHaveBeenCalled()
    })

    it('時間切れは準備ができてから数える', async () => {
      const load = vi.fn(() => Promise.resolve())
      const { screenReady, rendered } = screen()
      scheduleJapaneseFont(queryClient, load, { timeoutMs: 3_000, screenReady })
      await vi.advanceTimersByTimeAsync(5_000)
      rendered()
      // 応答は返さない。後片付けで取り消された取得の失敗は捨てる。
      queryClient.fetchQuery({ queryKey: ['recordings'], queryFn: () => deferred<string[]>().promise }).catch(() => undefined)
      await vi.advanceTimersByTimeAsync(2_900)
      expect(load).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(100)
      expect(load).toHaveBeenCalledTimes(1)
    })

    it('準備の直後に画面がクエリを始めれば、その応答の描画まで待つ', async () => {
      const load = vi.fn(() => Promise.resolve())
      const { screenReady, rendered } = screen()
      scheduleJapaneseFont(queryClient, load, { screenReady })
      await queryClient.fetchQuery({ queryKey: ['capacity'], queryFn: () => Promise.resolve(1) })
      rendered()
      // 画面を描いた直後のフレームで、その画面のクエリが始まる
      await vi.advanceTimersByTimeAsync(16)
      const response = deferred<string[]>()
      void queryClient.fetchQuery({ queryKey: ['recordings'], queryFn: () => response.promise })
      await frames()
      expect(load).not.toHaveBeenCalled()

      response.resolve(['録画'])
      await frames()
      expect(load).toHaveBeenCalledTimes(1)
    })

    it('準備の時点で落ち着いていて、画面がクエリを始めなければ、2 フレーム後に読む', async () => {
      const load = vi.fn(() => Promise.resolve())
      const { screenReady, rendered } = screen()
      scheduleJapaneseFont(queryClient, load, { screenReady })
      await queryClient.fetchQuery({ queryKey: ['capacity'], queryFn: () => Promise.resolve(1) })
      await frames()
      rendered()
      await frames()
      expect(load).toHaveBeenCalledTimes(1)
    })

    it('取り消すと準備の購読も外し、その後に準備ができても読まない', async () => {
      const load = vi.fn(() => Promise.resolve())
      const { screenReady, rendered, unsubscribe } = screen()
      const cancel = scheduleJapaneseFont(queryClient, load, { timeoutMs: 100, screenReady })
      cancel()
      expect(unsubscribe).toHaveBeenCalled()
      rendered()
      await vi.advanceTimersByTimeAsync(5_000)
      expect(load).not.toHaveBeenCalled()
    })

    it('印があれば準備を待たずに読む', () => {
      window.localStorage.setItem(JAPANESE_FONT_LOADED_KEY, '1')
      const load = vi.fn(() => Promise.resolve())
      scheduleJapaneseFont(queryClient, load, { screenReady: screen().screenReady })
      expect(load).toHaveBeenCalledTimes(1)
    })
  })

  describe('再訪問', () => {
    it('印があれば、データを待たずに起動時にすぐ 1 回だけ読む', async () => {
      window.localStorage.setItem(JAPANESE_FONT_LOADED_KEY, '1')
      const load = vi.fn(() => Promise.resolve())
      scheduleJapaneseFont(queryClient, load)
      expect(load).toHaveBeenCalledTimes(1)
      await queryClient.fetchQuery({ queryKey: ['recordings'], queryFn: () => Promise.resolve(['録画']) })
      await frames()
      await vi.advanceTimersByTimeAsync(5_000)
      expect(load).toHaveBeenCalledTimes(1)
    })

    it('印が無ければ、データの描画を待つ', async () => {
      const load = vi.fn(() => Promise.resolve())
      scheduleJapaneseFont(queryClient, load)
      expect(load).not.toHaveBeenCalled()
      await queryClient.fetchQuery({ queryKey: ['recordings'], queryFn: () => Promise.resolve(['録画']) })
      await frames()
      expect(load).toHaveBeenCalledTimes(1)
    })

    it('読み込みに成功すると印が付く', async () => {
      const load = vi.fn(() => Promise.resolve())
      scheduleJapaneseFont(queryClient, load, { timeoutMs: 100 })
      await vi.advanceTimersByTimeAsync(100)
      expect(load).toHaveBeenCalledTimes(1)
      expect(window.localStorage.getItem(JAPANESE_FONT_LOADED_KEY)).not.toBeNull()
    })

    it('読み込みに失敗したら印は付かず、次回も描画を待つ', async () => {
      const load = vi.fn(() => Promise.reject(new Error('offline')))
      scheduleJapaneseFont(queryClient, load, { timeoutMs: 100 })
      await vi.advanceTimersByTimeAsync(100)
      expect(load).toHaveBeenCalledTimes(1)
      expect(window.localStorage.getItem(JAPANESE_FONT_LOADED_KEY)).toBeNull()

      const next = vi.fn(() => Promise.resolve())
      scheduleJapaneseFont(queryClient, next)
      expect(next).not.toHaveBeenCalled()
    })

    it('読み込みが終わる前は印を付けない', async () => {
      const pending = deferred<void>()
      scheduleJapaneseFont(queryClient, () => pending.promise, { timeoutMs: 100 })
      await vi.advanceTimersByTimeAsync(100)
      expect(window.localStorage.getItem(JAPANESE_FONT_LOADED_KEY)).toBeNull()
      pending.resolve()
      await vi.advanceTimersByTimeAsync(0)
      expect(window.localStorage.getItem(JAPANESE_FONT_LOADED_KEY)).not.toBeNull()
    })

    it('localStorage が例外を投げても、従来どおり描画を待って読む', async () => {
      const getItem = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
        throw new Error('denied')
      })
      const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
        throw new Error('denied')
      })
      try {
        const load = vi.fn(() => Promise.resolve())
        scheduleJapaneseFont(queryClient, load)
        expect(load).not.toHaveBeenCalled()
        await queryClient.fetchQuery({ queryKey: ['recordings'], queryFn: () => Promise.resolve(['録画']) })
        await frames()
        expect(load).toHaveBeenCalledTimes(1)
      } finally {
        getItem.mockRestore()
        setItem.mockRestore()
      }
    })

    it('mark を差し替えられ、読み込みの解決後に write が 1 回呼ばれる', async () => {
      const write = vi.fn()
      const load = vi.fn(() => Promise.resolve())
      scheduleJapaneseFont(queryClient, load, { mark: { read: () => true, write } })
      expect(load).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(0)
      expect(write).toHaveBeenCalledTimes(1)
    })
  })
})
