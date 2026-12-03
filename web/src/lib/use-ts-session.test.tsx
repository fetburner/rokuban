import { act, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { createDeinterlacer } from '@/lib/deinterlace'
import { classifyLiveLoadError } from '@/lib/live'
import {
  applyTsAudio,
  loadErrorInputFrom,
  readTsDiagnostics,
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
  follow: boolean
  audio: FakeAudio | null = null
  readonly load: ReturnType<typeof vi.fn<(url: string) => Promise<void>>>
  readonly destroy = vi.fn()
  readonly stop = vi.fn()
  readonly selectAudio = vi.fn((_pid: number) => {})
  readonly selectDualMono = vi.fn((_sub: boolean) => {})

  readonly video: HTMLVideoElement

  constructor(video: HTMLVideoElement, options: { follow?: boolean }, loadImpl: (url: string) => Promise<void>) {
    super()
    this.video = video
    this.follow = options.follow ?? false
    this.load = vi.fn(loadImpl)
  }

  emit(type: string, detail: unknown) {
    this.dispatchEvent(new CustomEvent(type, { detail }))
  }
}

const twoAudio: FakeAudio = {
  available: [{ pid: 0x111 }, { pid: 0x112 }],
  current: 0x111,
  dualMono: false,
  dualMonoSub: false,
}

type Props = { follow: boolean; audio: 'main' | 'sub' | undefined }

async function setup(initial: {
  follow?: boolean
  audio?: 'main' | 'sub'
  url?: string
  sessionKey?: string
  load?: (url: string) => Promise<void>
} = {}) {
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
    finishSession: vi.fn(),
  }
  const recovery = {
    isCurrent: () => true,
    consumeResumeOnCanPlay: () => false,
    clearResumePending: vi.fn(),
    handoffRecordingError: vi.fn(() => false),
  }
  const video = document.createElement('video')
  const videoRef = { current: video }
  const onSessionStart = vi.fn((key: string) => ({
    positionSession: { key, startAt: null } as never,
    resumePlayback: false,
  }))
  const onDiagnostics = vi.fn()
  const props = (p: Partial<Props>) => ({
    sessionKey: initial.sessionKey ?? 'key-1',
    mode: 'recording-hls' as const,
    url: initial.url ?? '/api/media/stores/s/recordings/1/ts/v1',
    recordingId: 1,
    videoRef,
    position: position as never,
    recovery: recovery as never,
    classifyLoadError: classifyLiveLoadError,
    audio: p.audio,
    follow: p.follow ?? false,
    createPlayer,
    onDiagnostics,
    onSessionStart,
    onSessionEnd: vi.fn(),
    onPositionSettled: vi.fn(),
    setMediaPlaying: vi.fn(),
  })
  const rendered = renderHook((p: Partial<Props>) => useTsSession(props(p)), {
    initialProps: { follow: initial.follow, audio: initial.audio } as Partial<Props>,
  })
  // player は load の後の microtask で作られるので、ここで 1 回流しておく。
  await act(async () => {})
  return { rendered, players, createPlayer, position, recovery, onDiagnostics }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('useTsSession の player', () => {
  it('生成時に既定の GOP 回復と follow を渡し、URL で load する', async () => {
    const { players, createPlayer } = await setup({ follow: true, url: '/api/media/stores/s/recordings/7/ts/v2' })
    expect(createPlayer).toHaveBeenCalledTimes(1)
    expect(createPlayer.mock.calls[0]?.[1]).toEqual({
      openGopRecovery: 'recovery-point',
      follow: true,
      deinterlace: true,
      deinterlacer: createDeinterlacer,
    })
    expect(players[0]?.load).toHaveBeenCalledWith('/api/media/stores/s/recordings/7/ts/v2')
  })

  it('follow を変えてもセッションを作り直さず、player.follow へ代入するだけ', async () => {
    const { rendered, players, createPlayer } = await setup({ follow: true })
    rendered.rerender({ follow: false })
    expect(createPlayer).toHaveBeenCalledTimes(1)
    expect(players[0]?.load).toHaveBeenCalledTimes(1)
    expect(players[0]?.destroy).not.toHaveBeenCalled()
    expect(players[0]?.follow).toBe(false)
  })

  it('error イベントの HTTP 503 は capacity のエラー状態になる', async () => {
    const { rendered, players } = await setup()
    await act(async () => {
      players[0]?.emit('error', { error: new Error('HTTP 503 Service Unavailable') })
    })
    expect(rendered.result.current.error).toEqual({ kind: 'capacity', message: '' })
    expect(rendered.result.current.loading).toBe(false)
  })

  it('load の reject は HTTP ステータスを読んで同じ分類に渡す', async () => {
    const { rendered } = await setup({ load: () => Promise.reject(new Error('HTTP 404 Not Found')) })
    await act(async () => {})
    expect(rendered.result.current.error).toEqual({ kind: 'other', status: 404, message: '' })
  })

  it('load を中断した reject（AbortError）はエラーにしない', async () => {
    const abort = new DOMException('aborted', 'AbortError')
    const { rendered } = await setup({ load: () => Promise.reject(abort) })
    await act(async () => {})
    expect(rendered.result.current.error).toBeNull()
  })

  it('アンマウントで player を destroy する', async () => {
    const { rendered, players } = await setup()
    rendered.unmount()
    expect(players[0]?.destroy).toHaveBeenCalledTimes(1)
  })

  it('follow が false で seekable が来たら、録画を確定する（finalized）', async () => {
    const { position, players } = await setup({ follow: false })
    await act(async () => {
      players[0]?.emit('seekable', { duration: 1800 })
    })
    expect(position.markFinalized).toHaveBeenCalledWith('key-1')
  })

  it('follow が true のまま seekable が来ても確定しない', async () => {
    const { position, players } = await setup({ follow: true })
    await act(async () => {
      players[0]?.emit('seekable', { duration: 1800 })
    })
    expect(position.markFinalized).not.toHaveBeenCalled()
  })

  it('seekable の後で follow が false になったら確定する', async () => {
    const { position, players, rendered } = await setup({ follow: true })
    await act(async () => {
      players[0]?.emit('seekable', { duration: 1800 })
    })
    expect(position.markFinalized).not.toHaveBeenCalled()
    rendered.rerender({ follow: false })
    expect(position.markFinalized).toHaveBeenCalledWith('key-1')
  })
})

describe('復帰位置（MEDIA_ERR_DECODE の後）', () => {
  it('error の時点で currentTime が 0 に戻っていても、error 前に観測した 60 秒で復帰する', async () => {
    const { players, recovery } = await setup({ follow: false })
    const video = players[0]!.video
    // 実機の要素は media error の後に currentTime を 0・readyState を 0 にする。ここでは同じ状態を作る。
    let seconds = 0
    Object.defineProperty(video, 'currentTime', { configurable: true, get: () => seconds, set: (v: number) => { seconds = v } })
    Object.defineProperty(video, 'readyState', { configurable: true, get: () => 4 })
    seconds = 60
    await act(async () => {
      video.dispatchEvent(new Event('timeupdate'))
    })
    seconds = 0
    Object.defineProperty(video, 'readyState', { configurable: true, get: () => 0 })
    await act(async () => {
      video.dispatchEvent(new Event('timeupdate'))
      players[0]?.emit('error', { error: new Error('PIPELINE_ERROR_DECODE') })
    })
    expect(recovery.handoffRecordingError).toHaveBeenCalledWith(expect.objectContaining({ positionSeconds: 60 }))
  })
})

describe('applyTsAudio（音声の写し方）', () => {
  it('二重音声なら副は selectDualMono(true)、標準と主は selectDualMono(false)', () => {
    const player = { audio: { ...twoAudio, dualMono: true } as never, selectAudio: vi.fn(), selectDualMono: vi.fn() }
    applyTsAudio(player, 'sub')
    expect(player.selectDualMono).toHaveBeenLastCalledWith(true)
    applyTsAudio(player, undefined)
    expect(player.selectDualMono).toHaveBeenLastCalledWith(false)
    expect(player.selectAudio).not.toHaveBeenCalled()
  })

  it('二重音声でなく音声が 2 本あるとき、副は 2 本目の pid', () => {
    const player = { audio: twoAudio as never, selectAudio: vi.fn(), selectDualMono: vi.fn() }
    applyTsAudio(player, 'sub')
    expect(player.selectAudio).toHaveBeenLastCalledWith(0x112)
    expect(player.selectDualMono).not.toHaveBeenCalled()
  })

  it('音声の情報がまだ無いときは何もしない', () => {
    const player = { audio: null, selectAudio: vi.fn(), selectDualMono: vi.fn() }
    applyTsAudio(player, 'sub')
    expect(player.selectAudio).not.toHaveBeenCalled()
    expect(player.selectDualMono).not.toHaveBeenCalled()
  })

  it('音声の情報が後から届いたら、今の選択を当て直す（audio イベント）', async () => {
    const { players } = await setup({ audio: 'sub' })
    players[0]!.audio = twoAudio
    await act(async () => {
      players[0]?.emit('audio', twoAudio)
    })
    expect(players[0]?.selectAudio).toHaveBeenLastCalledWith(0x112)
  })

  it('副音声の選択を変えたら、既存の player に写す', async () => {
    const { rendered, players } = await setup({ audio: undefined })
    players[0]!.audio = twoAudio
    rendered.rerender({ audio: 'sub' })
    expect(players[0]?.selectAudio).toHaveBeenLastCalledWith(0x112)
  })
})

describe('loadErrorInputFrom と readTsDiagnostics', () => {
  it('HTTP ステータスを取り出し、取れなければ network', () => {
    expect(loadErrorInputFrom('HTTP 503 Service Unavailable')).toEqual({ kind: 'http', status: 503, body: '' })
    expect(loadErrorInputFrom('decode failed')).toEqual({ kind: 'network' })
    expect(loadErrorInputFrom(undefined)).toEqual({ kind: 'network' })
  })

  it('バッファは現在位置より先の秒数、範囲の外なら 0', () => {
    const buffered = {
      length: 2,
      start: (i: number) => [0, 20][i]!,
      end: (i: number) => [10, 35][i]!,
    } as unknown as TimeRanges
    expect(readTsDiagnostics({ currentTime: 22, buffered })).toEqual({ latencySec: null, bufferSec: 13 })
    expect(readTsDiagnostics({ currentTime: 15, buffered })).toEqual({ latencySec: null, bufferSec: 0 })
  })
})
