import { QueryClient } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { JAPANESE_FONT_LOADED_KEY, scheduleJapaneseFont } from '@/lib/japanese-font'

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
