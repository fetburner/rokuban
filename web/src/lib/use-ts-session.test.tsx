import { act, renderHook } from '@testing-library/react'
import { StrictMode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AudioTracks } from '@mpeg2toh264/player'

import { createDeinterlacer } from '@/lib/deinterlace'
import {
  applyTsAudio,
  useTsSession,
  type TsPlayerFactory,
  type TsPlayerLike,
} from '@/lib/use-ts-session'

type FakeAudio = {
  available: { pid: number }[]
  current: number | null
  dualMono: boolean
  dualMonoSub: boolean
}

/** FakePlayer は Mpeg2TsPlayer の面だけを持つ偽物。イベントは emit で送る。 */
class FakePlayer extends EventTarget {
  readonly video: HTMLVideoElement
  follow: boolean
  audio: FakeAudio | null = null
  readonly load: ReturnType<typeof vi.fn<(url: string) => Promise<void>>>
  readonly destroy = vi.fn()
  readonly selectAudio = vi.fn((_pid: number) => {})
  readonly selectDualMono = vi.fn((_sub: boolean) => {})

  constructor(video: HTMLVideoElement, options: { follow?: boolean }, loadImpl: (url: string) => Promise<void>) {
    super()
    this.video = video
    this.follow = options.follow ?? false
    this.load = vi.fn(loadImpl)
  }

  emit(type: string, detail: unknown = {}) {
    this.dispatchEvent(new CustomEvent(type, { detail }))
  }
}

const twoAudio: FakeAudio = {
  available: [{ pid: 0x111 }, { pid: 0x112 }],
  current: 0x111,
  dualMono: false,
  dualMonoSub: false,
}

const URL_V1 = '/api/media/stores/s/recordings/1/ts/v1'

type Setup = {
  follow?: boolean
  audio?: 'main' | 'sub'
  url?: string
  load?: (url: string) => Promise<void>
  handoff?: () => boolean
  /** true なら StrictMode の下で描画し、effect を二重に走らせる。 */
  strict?: boolean
  /** true ならライブ（録画の回復を使わず、中継の失敗・停止・停滞を扱う）。 */
  live?: boolean
  sessionKey?: string
  onDiagnostics?: (diagnostics: { bufferSec: number | null } | null) => void
}

type Props = { follow: boolean; audio: 'main' | 'sub' | undefined; url: string; sessionKey?: string }

async function setup(initial: Setup = {}) {
  const players: FakePlayer[] = []
  const createPlayer = vi.fn<TsPlayerFactory>((video, options) => {
    const player = new FakePlayer(video, options, initial.load ?? (() => Promise.resolve()))
    players.push(player)
    return player as unknown as TsPlayerLike
  })
  const position = {
    isCurrent: () => true,
    markMetadataLoaded: vi.fn(),
    markFinalized: vi.fn(),
    markReportingBlocked: vi.fn(),
    readRecoveryPosition: vi.fn((_key: string, seconds: number | null) => seconds ?? undefined),
    settleResumePosition: vi.fn(() => null),
  }
  const recovery = {
    isCurrent: () => true,
    consumeResumeOnCanPlay: () => false,
    clearResumePending: vi.fn(),
    handoffRecordingError: vi.fn(() => initial.handoff?.() ?? false),
  }
  const video = document.createElement('video')
  const videoRef = { current: video }
  const onSessionStart = vi.fn((key: string) => ({
    positionSession: { key, startAt: null } as never,
    resumePlayback: false,
  }))
  const onSessionEnd = vi.fn()
  const setMediaPlaying = vi.fn()
  const props = (p: Props) => ({
    sessionKey: p.sessionKey ?? 'key-1',
    url: p.url,
    recordingId: initial.live ? undefined : 1,
    live: initial.live ?? false,
    onDiagnostics: initial.onDiagnostics,
    videoRef,
    position: position as never,
    recovery: recovery as never,
    audio: p.audio,
    follow: p.follow,
    createPlayer,
    onSessionStart,
    onSessionEnd,
    onPositionSettled: vi.fn(),
    setMediaPlaying,
  })
  const rendered = renderHook(
    (p: Props) => useTsSession(props(p)),
    {
      wrapper: initial.strict ? StrictMode : undefined,
      initialProps: {
        follow: initial.follow ?? false,
        audio: initial.audio,
        url: initial.url ?? URL_V1,
        sessionKey: initial.sessionKey,
      } as Props,
    },
  )
  // player は load の前の microtask で作られるので、ここで流しておく。
  await act(async () => {})
  return { rendered, players, createPlayer, position, recovery, video, setMediaPlaying, onSessionEnd }
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('useTsSession の player の生存期間', () => {
  it('生成時に GOP 回復・follow・時刻 0・インターレース解除の選択肢を渡し、URL で load する', async () => {
    const { players, createPlayer } = await setup({ follow: true, url: '/api/media/stores/s/recordings/7/ts/v2' })
    expect(createPlayer).toHaveBeenCalledTimes(1)
    expect(createPlayer.mock.calls[0]?.[1]).toEqual({
      openGopRecovery: 'recovery-point',
      follow: true,
      zeroAtFirstVideo: true,
      deinterlace: true,
      deinterlacer: createDeinterlacer,
    })
    expect(players[0]?.load).toHaveBeenCalledWith('/api/media/stores/s/recordings/7/ts/v2')
  })

  it('録画中は follow: true で生成し、完了すると false を代入する。player は作り直さない', async () => {
    const { rendered, players, createPlayer } = await setup({ follow: true })
    expect(createPlayer.mock.calls[0]?.[1]).toMatchObject({ follow: true })
    expect(players[0]?.follow).toBe(true)

    rendered.rerender({ follow: false, audio: undefined, url: URL_V1 })
    expect(players[0]?.follow).toBe(false)
    expect(createPlayer).toHaveBeenCalledTimes(1)
    expect(players[0]?.load).toHaveBeenCalledTimes(1)
    expect(players[0]?.destroy).not.toHaveBeenCalled()
  })

  it('取り込み待ち（follow: false で生成）の player に、後から follow: true を代入できる', async () => {
    const { rendered, players, createPlayer } = await setup({ follow: false })
    rendered.rerender({ follow: true, audio: undefined, url: URL_V1 })
    expect(players[0]?.follow).toBe(true)
    expect(createPlayer).toHaveBeenCalledTimes(1)
  })

  it('StrictMode の二重 effect では、初回に作った player を load せず破棄し、残る 1 つだけに load する', async () => {
    const { rendered, players } = await setup({ strict: true })
    expect(players).toHaveLength(2)
    expect(players[0]?.load).not.toHaveBeenCalled()
    expect(players[0]?.destroy).toHaveBeenCalledOnce()
    expect(players[1]?.load).toHaveBeenCalledWith(URL_V1)
    expect(players[1]?.destroy).not.toHaveBeenCalled()

    rendered.unmount()
    expect(players[1]?.destroy).toHaveBeenCalledOnce()
  })

  it('url が空なら player を作らない（live 側の hook は録画では何もしない）', async () => {
    const { rendered, createPlayer } = await setup({ url: '' })
    expect(createPlayer).not.toHaveBeenCalled()
    expect(rendered.result.current.loading).toBe(true)
  })

  it('取り込みが終わった録画は、seekable が届いた時点で終端として確定する（follow は最初から false）', async () => {
    const { players, position } = await setup({ follow: false })
    await act(async () => {
      players[0]?.emit('seekable', { duration: 1800 })
    })
    expect(position.markFinalized).toHaveBeenCalledWith('key-1')
  })

  it('seekable の後に follow が false になると、録画の終端として確定する', async () => {
    const { rendered, players, position } = await setup({ follow: true })
    await act(async () => {
      players[0]?.emit('seekable', { duration: 1800 })
    })
    expect(position.markFinalized).not.toHaveBeenCalled()
    rendered.rerender({ follow: false, audio: undefined, url: URL_V1 })
    expect(position.markFinalized).toHaveBeenCalledWith('key-1')
  })

  it('follow が true のまま seekable が届いても、終端としては確定しない', async () => {
    const { players, position } = await setup({ follow: true })
    await act(async () => {
      players[0]?.emit('seekable', { duration: 1800 })
    })
    expect(position.markFinalized).not.toHaveBeenCalled()
  })

  it('load が解決すると loading を外す', async () => {
    const { rendered } = await setup()
    expect(rendered.result.current.loading).toBe(false)
    expect(rendered.result.current.error).toBeNull()
  })
})

describe('useTsSession の回復', () => {
  it('error の後の回復の位置は、error の前に観測した位置である（currentTime が 0 に戻っていても）', async () => {
    const { players, recovery, video, position } = await setup()
    // 再生中に観測した位置。readyState > 0 の間の timeupdate で覚える。
    Object.defineProperty(video, 'readyState', { value: 4, configurable: true })
    Object.defineProperty(video, 'currentTime', { value: 12.5, writable: true, configurable: true })
    video.dispatchEvent(new Event('timeupdate'))
    // MEDIA_ERR_DECODE の後、要素は currentTime を 0 に戻す（readyState も 0）。
    Object.defineProperty(video, 'readyState', { value: 0, configurable: true })
    Object.defineProperty(video, 'currentTime', { value: 0, writable: true, configurable: true })

    await act(async () => {
      players[0]?.emit('error')
    })
    expect(position.readRecoveryPosition).toHaveBeenCalledWith('key-1', 12.5)
    expect(recovery.handoffRecordingError).toHaveBeenCalledWith(
      expect.objectContaining({ key: 'key-1', recordingId: 1, sourceURL: URL_V1, positionSeconds: 12.5 }),
    )
  })

  it('seeking で観測した位置も回復に使う（timeupdate が無いまま seek した後の失敗）', async () => {
    const { players, recovery, video } = await setup()
    Object.defineProperty(video, 'readyState', { value: 4, configurable: true })
    Object.defineProperty(video, 'currentTime', { value: 300, writable: true, configurable: true })
    video.dispatchEvent(new Event('seeking'))
    Object.defineProperty(video, 'readyState', { value: 0, configurable: true })
    Object.defineProperty(video, 'currentTime', { value: 0, writable: true, configurable: true })
    await act(async () => {
      players[0]?.emit('error')
    })
    expect(recovery.handoffRecordingError).toHaveBeenCalledWith(expect.objectContaining({ positionSeconds: 300 }))
  })

  /**
   * 再生中・停止中の観測を作って、player のリセットを模す。実 Chrome では、error の時点で video が作り直されて
   * paused が true、readyState と currentTime が 0 になっていた（観測）。
   */
  async function observeThenReset(
    setupResult: Awaited<ReturnType<typeof setup>>,
    options: { paused: boolean; event: string },
  ) {
    const { players, video } = setupResult
    let paused = options.paused
    Object.defineProperty(video, 'paused', { get: () => paused, configurable: true })
    Object.defineProperty(video, 'readyState', { value: 4, configurable: true })
    Object.defineProperty(video, 'currentTime', { value: 4.69, writable: true, configurable: true })
    video.dispatchEvent(new Event(options.event))
    paused = true
    Object.defineProperty(video, 'readyState', { value: 0, configurable: true })
    Object.defineProperty(video, 'currentTime', { value: 0, writable: true, configurable: true })
    await act(async () => {
      players[0]?.emit('error')
    })
  }

  it.each(['timeupdate', 'seeking', 'play'])(
    'error の前に再生中だと観測していたら、video が作り直されて paused が true でも、再生中として回復に渡す（%s）',
    async (event) => {
      const result = await setup()
      await observeThenReset(result, { paused: false, event })
      expect(result.recovery.handoffRecordingError).toHaveBeenCalledWith(
        expect.objectContaining({ positionSeconds: 4.69, wasPlaying: true }),
      )
    },
  )

  it.each(['timeupdate', 'pause'])(
    'error の前に停止中だと観測していたら、停止中として回復に渡す（%s）',
    async (event) => {
      const result = await setup()
      await observeThenReset(result, { paused: true, event })
      expect(result.recovery.handoffRecordingError).toHaveBeenCalledWith(
        expect.objectContaining({ wasPlaying: false }),
      )
    },
  )

  it('再生してから一時停止した後の error は、停止中として回復に渡す（最後の観測を使う）', async () => {
    const result = await setup()
    const { video } = result
    let paused = false
    Object.defineProperty(video, 'paused', { get: () => paused, configurable: true })
    Object.defineProperty(video, 'readyState', { value: 4, configurable: true })
    Object.defineProperty(video, 'currentTime', { value: 8, writable: true, configurable: true })
    video.dispatchEvent(new Event('play'))
    paused = true
    video.dispatchEvent(new Event('pause'))
    await act(async () => {
      result.players[0]?.emit('error')
    })
    expect(result.recovery.handoffRecordingError).toHaveBeenCalledWith(expect.objectContaining({ wasPlaying: false }))
  })

  it('観測が無いまま error になったら、wasPlaying は渡さず、回復が video の現在の状態で決める', async () => {
    const { players, recovery } = await setup()
    await act(async () => {
      players[0]?.emit('error')
    })
    expect(recovery.handoffRecordingError).toHaveBeenCalledWith(expect.objectContaining({ wasPlaying: undefined }))
  })

  it('回復が引き受けられたら、失敗の表示を出さない', async () => {
    const { rendered, players } = await setup({ handoff: () => true })
    await act(async () => {
      players[0]?.emit('error')
    })
    expect(rendered.result.current.error).toBeNull()
  })

  it('回復が引き受けられなければ、失敗の表示は文言を持たず、player の文言も使わない', async () => {
    const { rendered, players, setMediaPlaying } = await setup({ handoff: () => false })
    await act(async () => {
      players[0]?.emit('error', { error: new Error('HTTP 503 Service Unavailable') })
    })
    expect(rendered.result.current.error).toEqual({
      kind: 'other',
      status: 0,
      message: '',
    })
    expect(rendered.result.current.loading).toBe(false)
    expect(setMediaPlaying).toHaveBeenCalledWith(false)
    expect(players[0]?.destroy).toHaveBeenCalled()
  })

  it('error イベントと load の reject が両方来ても、回復は一度だけ依頼する', async () => {
    const { recovery, players } = await setup({
      load: () => Promise.reject(new Error('load failed')),
    })
    await act(async () => {
      players[0]?.emit('error')
    })
    expect(recovery.handoffRecordingError).toHaveBeenCalledTimes(1)
  })

  it('load の reject も失敗として回復に渡す', async () => {
    const { recovery } = await setup({ load: () => Promise.reject(new Error('network')) })
    await act(async () => {})
    expect(recovery.handoffRecordingError).toHaveBeenCalledTimes(1)
  })
})

describe('useTsSession のライブ', () => {
  const LIVE_URL = '/api/sites/default/networks/1/services/1024/live/stream'
  // 取り直し（fetch）と error の後の状態反映は、実時間の 1 周で全部流れる。
  const flush = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)))

  it('中継の URL を読み、follow は false で生成する', async () => {
    const { players, createPlayer } = await setup({ live: true, url: LIVE_URL })
    expect(createPlayer.mock.calls[0]?.[1]).toMatchObject({ follow: false, openGopRecovery: 'recovery-point' })
    expect(players[0]?.load).toHaveBeenCalledWith(LIVE_URL)
  })

  it('player の error の後、同じ URL を 1 回だけ取り直し、503 なら容量エラーにする', async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response('チューナーがありません', { status: 503 }))
    vi.stubGlobal('fetch', fetchMock)
    const { rendered, players, recovery } = await setup({ live: true, url: LIVE_URL })
    await act(async () => {
      players[0]?.emit('error', { error: new Error('decode') })
      players[0]?.emit('error', { error: new Error('decode') })
    })
    await flush()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0]?.[0]).toBe(LIVE_URL)
    expect(rendered.result.current.error).toEqual({ kind: 'capacity', message: 'チューナーがありません' })
    expect(rendered.result.current.loading).toBe(false)
    expect(players[0]?.destroy).toHaveBeenCalledTimes(1)
    // ライブは録画の回復に渡さない
    expect(recovery.handoffRecordingError).not.toHaveBeenCalled()
  })

  it('取り直しが 200 なら要求を中断し、中立のエラーにする', async () => {
    const cancel = vi.fn()
    vi.stubGlobal('fetch', vi.fn(async (_url: string, _init?: RequestInit) => new Response(new ReadableStream({ cancel }), { status: 200 })))
    const { rendered, players } = await setup({ live: true, url: LIVE_URL })
    await act(async () => {
      players[0]?.emit('error', { error: new Error('decode') })
    })
    await flush()
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(rendered.result.current.error).toEqual({ kind: 'other', status: 0, message: '' })
  })

  it('入力が終わった（completed）後は、先読みが残るあいだ中立のエラーにせず、尽きた刻みで中立のエラーにして player を破棄する', async () => {
    vi.useFakeTimers()
    try {
      const fetchMock = vi.fn()
      vi.stubGlobal('fetch', fetchMock)
      const { rendered, players, video } = await setup({ live: true, url: LIVE_URL })
      // 再生は 0 秒のまま、受信済みは 3 秒先まで。completed は受信の終わりであり、再生の終わりではない。
      let currentTime = 0
      const bufferedEnd = 3
      Object.defineProperty(video, 'currentTime', { configurable: true, get: () => currentTime })
      Object.defineProperty(video, 'buffered', {
        configurable: true,
        get: () => ({ length: 1, start: () => 0, end: () => bufferedEnd }),
      })
      await act(async () => {
        players[0]?.emit('statechange', { state: 'completed' })
      })
      await act(async () => {
        vi.advanceTimersByTime(3_000)
      })
      expect(rendered.result.current.error).toBeNull()
      expect(players[0]?.destroy).not.toHaveBeenCalled()
      // 先読みを再生し終えた（残りが 0）刻みで、停止として見せる。
      currentTime = bufferedEnd
      await act(async () => {
        vi.advanceTimersByTime(1_000)
      })
      expect(rendered.result.current.error).toEqual({ kind: 'other', status: 0, message: '' })
      expect(rendered.result.current.loading).toBe(false)
      expect(players[0]?.destroy).toHaveBeenCalledTimes(1)
      expect(fetchMock).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('player の error の取り直しが保留のあいだに停滞の刻みが来ても、取り直しの結果（503 の容量エラー）を優先する', async () => {
    vi.useFakeTimers()
    let resolveFetch: (response: Response) => void = () => {}
    try {
      vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((resolve) => { resolveFetch = resolve })))
      const { rendered, players, video } = await setup({ live: true, url: LIVE_URL })
      Object.defineProperty(video, 'paused', { configurable: true, get: () => false })
      Object.defineProperty(video, 'currentTime', { configurable: true, get: () => 5 })
      await act(async () => {
        players[0]?.emit('error', { error: new Error('decode') })
      })
      // 取り直しの fetch は保留のまま。12 秒以上進まない映像を観測させる。
      await act(async () => {
        vi.advanceTimersByTime(14_000)
      })
      expect(rendered.result.current.error).toBeNull()
      vi.useRealTimers()
      await act(async () => {
        resolveFetch(new Response('チューナーがありません', { status: 503 }))
      })
      await flush()
      expect(rendered.result.current.error).toEqual({ kind: 'capacity', message: 'チューナーがありません' })
      expect(rendered.result.current.loading).toBe(false)
      expect(players[0]?.destroy).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('映像が 12 秒進まなければ（停止中を除く）中立のエラーにする', async () => {
    vi.useFakeTimers()
    try {
      const { rendered, players, video } = await setup({ live: true, url: LIVE_URL })
      Object.defineProperty(video, 'paused', { configurable: true, get: () => false })
      Object.defineProperty(video, 'currentTime', { configurable: true, get: () => 5 })
      await act(async () => {
        vi.advanceTimersByTime(11_000)
      })
      expect(rendered.result.current.error).toBeNull()
      await act(async () => {
        vi.advanceTimersByTime(2_000)
      })
      expect(rendered.result.current.error).toEqual({ kind: 'other', status: 0, message: '' })
      expect(players[0]?.destroy).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('再生中は 1 秒ごとに先読みを渡し、破棄では null を渡す', async () => {
    vi.useFakeTimers()
    try {
      const onDiagnostics = vi.fn()
      const { rendered, video } = await setup({ live: true, url: LIVE_URL, onDiagnostics })
      Object.defineProperty(video, 'paused', { configurable: true, get: () => false })
      Object.defineProperty(video, 'currentTime', { configurable: true, get: () => 4 })
      Object.defineProperty(video, 'buffered', {
        configurable: true,
        get: () => ({ length: 1, start: () => 0, end: () => 10 }),
      })
      await act(async () => {
        vi.advanceTimersByTime(1_000)
      })
      expect(onDiagnostics).toHaveBeenLastCalledWith({ bufferSec: 6 })
      rendered.unmount()
      expect(onDiagnostics).toHaveBeenLastCalledWith(null)
    } finally {
      vi.useRealTimers()
    }
  })

  it('チャンネルを切り替えると旧 player を破棄し、新しい中継の URL で作り直す', async () => {
    const LIVE_URL_2 = '/api/sites/default/networks/1/services/2048/live/stream'
    const { rendered, players, createPlayer } = await setup({ live: true, url: LIVE_URL, sessionKey: 'live-a' })
    await act(async () => {
      rendered.rerender({ follow: false, audio: undefined, url: LIVE_URL_2, sessionKey: 'live-b' })
    })
    await flush()
    expect(players[0]?.destroy).toHaveBeenCalledTimes(1)
    expect(createPlayer).toHaveBeenCalledTimes(2)
    expect(players[1]?.load).toHaveBeenCalledWith(LIVE_URL_2)
  })
})

describe('applyTsAudio', () => {
  function playerWith(audio: FakeAudio | null) {
    return {
      // テストの音声情報は必要な欄だけを持つ。player の型（AudioTracks）へ写すのは、この関数の中だけ。
      audio: audio as unknown as AudioTracks | null,
      selectAudio: vi.fn((_pid: number) => {}),
      selectDualMono: vi.fn((_sub: boolean) => {}),
    }
  }

  it('標準と主は 1 本目、副は 2 本目の音声を選ぶ', () => {
    const player = playerWith(twoAudio)
    applyTsAudio(player, undefined)
    expect(player.selectAudio).toHaveBeenLastCalledWith(0x111)
    applyTsAudio(player, 'main')
    expect(player.selectAudio).toHaveBeenLastCalledWith(0x111)
    applyTsAudio(player, 'sub')
    expect(player.selectAudio).toHaveBeenLastCalledWith(0x112)
  })

  it('二重音声なら selectDualMono で主 / 副を切り替える', () => {
    const player = playerWith({ ...twoAudio, available: [{ pid: 0x111 }], dualMono: true })
    applyTsAudio(player, 'sub')
    expect(player.selectDualMono).toHaveBeenLastCalledWith(true)
    applyTsAudio(player, undefined)
    expect(player.selectDualMono).toHaveBeenLastCalledWith(false)
    expect(player.selectAudio).not.toHaveBeenCalled()
  })

  it('音声の情報がまだ無いあいだは何もしない', () => {
    const player = playerWith(null)
    applyTsAudio(player, 'sub')
    expect(player.selectAudio).not.toHaveBeenCalled()
  })

  it('audio イベントの後に、現在の選択を写す', async () => {
    const { players } = await setup({ audio: 'sub' })
    const player = players[0]!
    player.audio = twoAudio
    await act(async () => {
      player.emit('audio')
    })
    expect(player.selectAudio).toHaveBeenLastCalledWith(0x112)
  })

  it('音声の選択を変えると、読み込み済みの player に写す', async () => {
    const { rendered, players } = await setup()
    players[0]!.audio = twoAudio
    rendered.rerender({ follow: false, audio: 'sub', url: URL_V1 })
    expect(players[0]?.selectAudio).toHaveBeenLastCalledWith(0x112)
  })
})
