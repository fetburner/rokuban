import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { StrictMode, useState } from 'react'

import { LivePlayer } from '@/components/live-player'
import { tsPlayerInstances, resetTsPlayerMock } from '@/test/ts-player'
import type { LiveRecordingSource } from '@/lib/playback-timeline'
import type { CaptionVisibility } from '@/lib/captions'
import { liveStreamURL } from '@/lib/live'

// 字幕の層は偽物にし、作られたときの表示と、後から替えた表示を見る。
const captionLayers = vi.hoisted(() => ({
  created: [] as Array<{ visibility: CaptionVisibility; changes: CaptionVisibility[] }>,
}))

vi.mock('@/lib/captions', () => ({
  createCaptionLayers: (_video: HTMLVideoElement, visibility: CaptionVisibility) => {
    const layer = { visibility, changes: [] as CaptionVisibility[] }
    captionLayers.created.push(layer)
    return {
      push() {},
      setVisibility(next: CaptionVisibility) {
        layer.changes.push(next)
      },
      destroy() {},
    }
  },
}))

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  resetTsPlayerMock()
})

function okStream(body = new Uint8Array()): Response {
  return new Response(body, { status: 200, headers: { 'Content-Type': 'video/MP2T' } })
}

describe('LivePlayer playback routes', () => {
  it('録画エラーのコールバックが更新されても、player を作り直さない', async () => {
    const firstCallback = vi.fn(() => false)
    const latestCallback = vi.fn(() => false)
    const url = '/api/media/stores/media/recordings/42/ts/v1'
    const props = {
      mode: 'recording-ts' as const,
      site: 'default',
      recordingId: 42,
      recordingDurationMs: 60_000,
      recordingTsUrl: url,
      recordingStartPositionSeconds: 0,
      recordingSeekTilesUrl: '/api/media/recordings/42/seek-tiles?fixture=1',
      recordingInputGrowing: false,
    }
    const { rerender } = render(<LivePlayer {...props} onRecordingPlaybackError={firstCallback} />)
    const video = screen.getByLabelText('録画映像') as HTMLVideoElement
    let currentTime = 0
    let paused = true
    Object.defineProperty(video, 'currentTime', {
      configurable: true,
      get: () => currentTime,
      set: (value: number) => { currentTime = value },
    })
    Object.defineProperty(video, 'paused', { configurable: true, get: () => paused })
    await waitFor(() => expect(tsPlayerInstances()[0]?.load).toHaveBeenCalledWith(url))

    rerender(<LivePlayer {...props} onRecordingPlaybackError={latestCallback} />)
    expect(tsPlayerInstances()).toHaveLength(1)

    fireEvent(video, new Event('canplay'))
    currentTime = 18.5
    paused = false
    fireEvent.playing(video)
    await act(async () => {
      tsPlayerInstances().at(-1)!.emit('error')
    })

    expect(firstCallback).not.toHaveBeenCalled()
    expect(latestCallback).toHaveBeenCalledWith(18.5, true, true)
    expect(tsPlayerInstances()).toHaveLength(1)
  })

  it('録画は API の playbackUrl をそのまま player に読ませる', async () => {
    const url = '/api/media/stores/media/recordings/42/ts/v3'

    render(
      <LivePlayer
        mode="recording-ts"
        recordingInputGrowing={false}
        site="default"
        recordingId={42}
        recordingDurationMs={60_000}
        recordingTsUrl={url}
        recordingStartPositionSeconds={18}
        recordingSeekTilesUrl="/api/media/recordings/42/seek-tiles?fixture=1"
      />,
    )

    await waitFor(() => expect(tsPlayerInstances()[0]?.load).toHaveBeenCalledWith(url))
    // 録画詳細（onReturnLive なし）は再生元の表示を出さない。
    expect(screen.queryByText('● 録画から再生中')).not.toBeInTheDocument()
  })

  it('録画の URL が替わると、新しい世代の URL を読み直す', async () => {
    const common = {
      mode: 'recording-ts' as const,
      site: 'default',
      recordingId: 42,
      recordingDurationMs: 60_000,
      recordingStartPositionSeconds: 0,
      recordingSeekTilesUrl: '/api/media/recordings/42/seek-tiles?fixture=1',
      recordingInputGrowing: false,
    }
    const first = '/api/media/stores/media/recordings/42/ts/v1'
    const second = '/api/media/stores/media/recordings/42/ts/v2'
    const { rerender } = render(<LivePlayer {...common} recordingTsUrl={first} />)
    await waitFor(() => expect(tsPlayerInstances()[0]?.load).toHaveBeenCalledWith(first))

    rerender(<LivePlayer {...common} recordingTsUrl={second} />)

    await waitFor(() => expect(tsPlayerInstances()[1]?.load).toHaveBeenCalledWith(second))
  })

  it('世代の切替中は同じ録画の位置を引き継ぎ、別録画は開始位置に戻す', async () => {
    const common = {
      mode: 'recording-ts' as const,
      site: 'default',
      recordingId: 42,
      recordingDurationMs: 120_000,
      recordingSeekTilesUrl: '/api/media/recordings/42/seek-tiles?fixture=1',
      recordingInputGrowing: false,
    }
    const first = '/api/media/stores/media/recordings/42/ts/v1'
    const second = '/api/media/stores/media/recordings/42/ts/v2'
    const third = '/api/media/stores/media/recordings/42/ts/v3'
    let currentTime = 0
    let paused = true
    const { rerender } = render(
      <LivePlayer {...common} recordingTsUrl={first} recordingStartPositionSeconds={10} />,
    )
    const video = screen.getByLabelText('録画映像') as HTMLVideoElement
    Object.defineProperty(video, 'currentTime', {
      configurable: true,
      get: () => currentTime,
      set: (value: number) => { currentTime = value },
    })
    Object.defineProperty(video, 'paused', { configurable: true, get: () => paused })
    await waitFor(() => expect(tsPlayerInstances()[0]?.load).toHaveBeenCalledWith(first))

    fireEvent(video, new Event('loadedmetadata'))
    expect(currentTime).toBe(10)
    fireEvent(video, new Event('canplay'))
    currentTime = 37.25
    paused = false
    fireEvent.play(video)
    fireEvent.playing(video)

    rerender(<LivePlayer {...common} recordingTsUrl={second} recordingStartPositionSeconds={3} />)
    await waitFor(() => expect(tsPlayerInstances()[1]?.load).toHaveBeenCalledWith(second))

    // 2 回目の読み込みが loadedmetadata / canplay に届く前に、要素は一時的に 0 秒へ戻る。
    currentTime = 0
    rerender(<LivePlayer {...common} recordingTsUrl={third} recordingStartPositionSeconds={4} />)
    await waitFor(() => expect(tsPlayerInstances()[2]?.load).toHaveBeenCalledWith(third))

    fireEvent(video, new Event('loadedmetadata'))
    fireEvent(video, new Event('canplay'))
    expect(currentTime).toBe(37.25)

    // A different recording must start from its own requested position even while the previous
    // recording still has an unpersisted in-memory carryover value.
    const otherRecording = '/api/media/stores/media/recordings/43/ts/v1'
    rerender(
      <LivePlayer
        {...common}
        recordingId={43}
        recordingTsUrl={otherRecording}
        recordingStartPositionSeconds={7}
      />,
    )
    await waitFor(() => expect(tsPlayerInstances()[3]?.load).toHaveBeenCalledWith(otherRecording))
  })

  it('停止中の録画は世代が替わっても、canplay では再開しない', async () => {
    const common = {
      mode: 'recording-ts' as const,
      site: 'default',
      recordingId: 42,
      recordingDurationMs: 120_000,
      recordingSeekTilesUrl: '/api/media/recordings/42/seek-tiles?fixture=1',
      recordingInputGrowing: false,
    }
    const first = '/api/media/stores/media/recordings/42/ts/v1'
    const second = '/api/media/stores/media/recordings/42/ts/v2'
    let currentTime = 0
    let paused = true
    const play = vi.fn(() => Promise.resolve())
    const { rerender } = render(
      <LivePlayer {...common} recordingTsUrl={first} recordingStartPositionSeconds={0} />,
    )
    const video = screen.getByLabelText('録画映像') as HTMLVideoElement
    Object.defineProperty(video, 'currentTime', {
      configurable: true,
      get: () => currentTime,
      set: (value: number) => { currentTime = value },
    })
    Object.defineProperty(video, 'paused', { configurable: true, get: () => paused })
    Object.defineProperty(video, 'play', { configurable: true, value: play })
    await waitFor(() => expect(tsPlayerInstances()[0]?.load).toHaveBeenCalledWith(first))
    fireEvent(video, new Event('loadedmetadata'))
    fireEvent(video, new Event('canplay'))

    fireEvent.play(video)
    paused = false
    fireEvent.playing(video)
    currentTime = 24
    paused = true
    fireEvent.pause(video)
    expect(screen.getByRole('button', { name: '再生' })).toBeInTheDocument()

    rerender(<LivePlayer {...common} recordingTsUrl={second} recordingStartPositionSeconds={0} />)
    await waitFor(() => expect(tsPlayerInstances()[1]?.load).toHaveBeenCalledWith(second))
    fireEvent(video, new Event('canplay'))

    expect(play).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: '再生' })).toBeInTheDocument()
  })

  it('再生中の録画は、error の回復で世代が替わっても位置と再生の意図を保つ', async () => {
    const first = '/api/media/stores/media/recordings/42/ts/v1'
    const second = '/api/media/stores/media/recordings/42/ts/v2'
    let currentTime = 0
    let paused = true
    let readyState = 0
    let recovery: { positionSeconds: number | undefined; wasPlaying: boolean } | null = null
    const play = vi.fn().mockImplementation(() => {
      paused = false
      return Promise.resolve()
    })
    const Harness = () => {
      const [source, setSource] = useState(first)
      const [startSeconds, setStartSeconds] = useState(0)
      const onRecordingPlaybackError = async (positionSeconds: number | undefined, wasPlaying: boolean) => {
        recovery = { positionSeconds, wasPlaying }
        setStartSeconds(positionSeconds ?? 0)
        setSource(second)
        return true
      }
      return (
        <LivePlayer
          mode="recording-ts"
          recordingInputGrowing={false}
          site="default"
          recordingId={42}
          recordingDurationMs={60_000}
          recordingTsUrl={source}
          recordingStartPositionSeconds={startSeconds}
          recordingSeekTilesUrl="/api/media/recordings/42/seek-tiles?fixture=1"
          onRecordingPlaybackError={onRecordingPlaybackError}
        />
      )
    }

    render(<Harness />)
    const video = screen.getByLabelText('録画映像') as HTMLVideoElement
    Object.defineProperty(video, 'currentTime', {
      configurable: true,
      get: () => currentTime,
      set: (value: number) => { currentTime = value },
    })
    Object.defineProperty(video, 'paused', { configurable: true, get: () => paused })
    Object.defineProperty(video, 'readyState', { configurable: true, get: () => readyState })
    Object.defineProperty(video, 'play', { configurable: true, value: play })
    await waitFor(() => expect(tsPlayerInstances()[0]?.load).toHaveBeenCalledWith(first))

    fireEvent(video, new Event('canplay'))
    currentTime = 9.8
    paused = false
    readyState = 4
    fireEvent.playing(video)
    fireEvent.timeUpdate(video)
    // 実 Chrome では、error の時点で paused が true、readyState と currentTime が 0 に戻っていた（観測）。
    currentTime = 0
    paused = true
    readyState = 0
    tsPlayerInstances().at(-1)!.emit('error')

    await waitFor(() => expect(tsPlayerInstances()[1]?.load).toHaveBeenCalledWith(second))
    expect(recovery).toEqual({ positionSeconds: 9.8, wasPlaying: true })
    fireEvent(video, new Event('canplay'))
    await waitFor(() => expect(play).toHaveBeenCalledOnce())
    expect(paused).toBe(false)
  })

  it('停止中の録画は、error の回復で世代が替わっても、video が作り直された後でも再生を始めない', async () => {
    const first = '/api/media/stores/media/recordings/42/ts/v1'
    const second = '/api/media/stores/media/recordings/42/ts/v2'
    let currentTime = 0
    let paused = true
    let readyState = 0
    let recovery: { positionSeconds: number | undefined; wasPlaying: boolean } | null = null
    const play = vi.fn().mockImplementation(() => {
      paused = false
      return Promise.resolve()
    })
    const Harness = () => {
      const [source, setSource] = useState(first)
      const [startSeconds, setStartSeconds] = useState(0)
      const onRecordingPlaybackError = async (positionSeconds: number | undefined, wasPlaying: boolean) => {
        recovery = { positionSeconds, wasPlaying }
        setStartSeconds(positionSeconds ?? 0)
        setSource(second)
        return true
      }
      return (
        <LivePlayer
          mode="recording-ts"
          recordingInputGrowing={false}
          site="default"
          recordingId={42}
          recordingDurationMs={60_000}
          recordingTsUrl={source}
          recordingStartPositionSeconds={startSeconds}
          recordingSeekTilesUrl="/api/media/recordings/42/seek-tiles?fixture=1"
          onRecordingPlaybackError={onRecordingPlaybackError}
        />
      )
    }

    render(<Harness />)
    const video = screen.getByLabelText('録画映像') as HTMLVideoElement
    Object.defineProperty(video, 'currentTime', {
      configurable: true,
      get: () => currentTime,
      set: (value: number) => { currentTime = value },
    })
    Object.defineProperty(video, 'paused', { configurable: true, get: () => paused })
    Object.defineProperty(video, 'readyState', { configurable: true, get: () => readyState })
    Object.defineProperty(video, 'play', { configurable: true, value: play })
    await waitFor(() => expect(tsPlayerInstances()[0]?.load).toHaveBeenCalledWith(first))

    fireEvent(video, new Event('canplay'))
    // 一度再生してから一時停止した状態（位置が確定し、paused が true）。
    readyState = 4
    fireEvent.play(video)
    paused = false
    fireEvent.playing(video)
    currentTime = 9.8
    paused = true
    fireEvent.pause(video)
    // 実 Chrome では、error の時点で readyState と currentTime が 0 に戻っていた（観測）。
    currentTime = 0
    readyState = 0
    tsPlayerInstances().at(-1)!.emit('error')

    await waitFor(() => expect(tsPlayerInstances()[1]?.load).toHaveBeenCalledWith(second))
    expect(recovery).toEqual({ positionSeconds: 9.8, wasPlaying: false })
    fireEvent(video, new Event('canplay'))
    expect(play).not.toHaveBeenCalled()
    expect(paused).toBe(true)
  })

  it('error 後の再読み込みは、報告を止めた時点の録画位置から再開する', async () => {
    const url = '/api/media/stores/media/recordings/42/ts/v1'
    let currentTime = 0
    render(
      <LivePlayer
        mode="recording-ts"
        recordingInputGrowing={false}
        site="default"
        recordingId={42}
        recordingDurationMs={1_800_000}
        recordingTsUrl={url}
        recordingStartPositionSeconds={0}
        recordingSeekTilesUrl="/api/media/recordings/42/seek-tiles?fixture=1"
      />,
    )
    const video = screen.getByLabelText('録画映像') as HTMLVideoElement
    Object.defineProperty(video, 'currentTime', {
      configurable: true,
      get: () => currentTime,
      set: (value: number) => { currentTime = value },
    })
    await waitFor(() => expect(tsPlayerInstances()[0]?.load).toHaveBeenCalledWith(url))
    const player = tsPlayerInstances()[0]!
    // error の後に currentTime が 0 に戻る要素（Chrome の MEDIA_ERR_DECODE）を、destroy で 0 に戻して再現する。
    player.destroy.mockImplementation(() => { currentTime = 0 })

    fireEvent(video, new Event('loadedmetadata'))
    fireEvent(video, new Event('canplay'))
    currentTime = 1200
    await act(async () => {
      player.emit('error', { error: new Error('recording playback failed') })
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(player.destroy).toHaveBeenCalledOnce()
    expect(currentTime).toBe(0)

    fireEvent.click(screen.getByRole('button', { name: '再読み込み' }))
    await waitFor(() => expect(tsPlayerInstances()[1]?.load).toHaveBeenCalledWith(url))
  })

  it('視聴済みの保存が返る前にアンマウントされても、保存が成功すれば onWatched を呼ぶ', async () => {
    let resolveWatched: ((response: Response) => void) | undefined
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      if (init?.method === 'PUT') {
        return new Promise<Response>((resolve) => { resolveWatched = resolve })
      }
      return Promise.resolve(new Response(null, { status: 204 }))
    })
    vi.stubGlobal('fetch', fetchMock)
    const onWatched = vi.fn()
    const url = '/api/media/stores/media/recordings/42/ts/v1'
    const { unmount } = render(
      <LivePlayer
        mode="recording-ts"
        recordingInputGrowing={false}
        site="default"
        recordingId={42}
        recordingDurationMs={60_000}
        recordingTsUrl={url}
        recordingStartPositionSeconds={0}
        recordingSeekTilesUrl="/api/media/recordings/42/seek-tiles?fixture=1"
        onWatched={onWatched}
      />,
    )
    const video = screen.getByLabelText('録画映像') as HTMLVideoElement
    await waitFor(() => expect(tsPlayerInstances()[0]?.load).toHaveBeenCalledWith(url))
    // 入力の長さが分かり、取り込みも終わった（伸びない）ので、録画の終端として確定する。
    await act(async () => { tsPlayerInstances().at(-1)!.emit('seekable', { duration: 60 }) })
    fireEvent(video, new Event('canplay'))
    Object.defineProperty(video, 'currentTime', { value: 58, configurable: true })
    fireEvent.pause(video)
    await waitFor(() => expect(resolveWatched).toBeTypeOf('function'))

    unmount()
    await act(async () => { resolveWatched!(new Response(null, { status: 204 })) })
    await waitFor(() => expect(onWatched).toHaveBeenCalledOnce())
  })

  it('coalesces concurrent errors before the parent accepts a generation change', async () => {
    const first = '/api/media/stores/media/recordings/42/ts/v1'
    const second = '/api/media/stores/media/recordings/42/ts/v2'
    let currentTime = 0
    let paused = true
    let resolveRecovery: ((handled: boolean) => void) | undefined
    const play = vi.fn().mockImplementation(() => {
      paused = false
      return Promise.resolve()
    })
    const onRecordingPlaybackError = vi.fn((_positionSeconds: number | undefined, _wasPlaying: boolean) =>
      new Promise<boolean>((resolve) => { resolveRecovery = resolve }),
    )
    const props = {
      mode: 'recording-ts' as const,
      site: 'default',
      recordingId: 42,
      recordingDurationMs: 60_000,
      recordingSeekTilesUrl: '/api/media/recordings/42/seek-tiles?fixture=1',
      recordingInputGrowing: false,
      onRecordingPlaybackError,
    }
    const { rerender } = render(<LivePlayer {...props} recordingTsUrl={first} recordingStartPositionSeconds={0} />)
    const video = screen.getByLabelText('録画映像') as HTMLVideoElement
    Object.defineProperty(video, 'currentTime', {
      configurable: true,
      get: () => currentTime,
      set: (value: number) => { currentTime = value },
    })
    Object.defineProperty(video, 'paused', { configurable: true, get: () => paused })
    Object.defineProperty(video, 'play', { configurable: true, value: play })
    await waitFor(() => expect(tsPlayerInstances()[0]?.load).toHaveBeenCalledWith(first))

    fireEvent(video, new Event('canplay'))
    currentTime = 9.8
    paused = false
    fireEvent.playing(video)
    tsPlayerInstances().at(-1)!.emit('error')
    tsPlayerInstances().at(-1)!.emit('error')

    expect(onRecordingPlaybackError).toHaveBeenCalledTimes(1)
    expect(onRecordingPlaybackError).toHaveBeenCalledWith(9.8, true, true)
    resolveRecovery!(true)
    rerender(<LivePlayer {...props} recordingTsUrl={second} recordingStartPositionSeconds={9.8} />)
    await waitFor(() => expect(tsPlayerInstances()[1]?.load).toHaveBeenCalledWith(second))
    fireEvent(video, new Event('canplay'))
    await waitFor(() => expect(play).toHaveBeenCalledOnce())
    expect(paused).toBe(false)
  })

  it('old session の play() 拒否は新しい録画の再生状態を止めない', async () => {
    const props = {
      mode: 'recording-ts' as const,
      site: 'default',
      recordingDurationMs: 60_000,
      recordingSeekTilesUrl: '/api/media/recordings/42/seek-tiles?fixture=1',
      recordingInputGrowing: false,
    }
    const first = '/api/media/stores/media/recordings/42/ts/v1'
    const second = '/api/media/stores/media/recordings/42/ts/v2'
    const third = '/api/media/stores/media/recordings/43/ts/v1'
    let currentTime = 0
    let paused = true
    let rejectOldResume: ((reason?: unknown) => void) | undefined
    const play = vi.fn(() => new Promise<void>((_resolve, reject) => { rejectOldResume = reject }))
    const { rerender } = render(
      <LivePlayer {...props} recordingId={42} recordingTsUrl={first} recordingStartPositionSeconds={0} />,
    )
    const video = screen.getByLabelText('録画映像') as HTMLVideoElement
    Object.defineProperty(video, 'currentTime', {
      configurable: true,
      get: () => currentTime,
      set: (value: number) => { currentTime = value },
    })
    Object.defineProperty(video, 'paused', { configurable: true, get: () => paused })
    Object.defineProperty(video, 'play', { configurable: true, value: play })
    await waitFor(() => expect(tsPlayerInstances()[0]?.load).toHaveBeenCalledWith(first))

    fireEvent.play(video)
    paused = false
    fireEvent.playing(video)
    currentTime = 18.5
    rerender(<LivePlayer {...props} recordingId={42} recordingTsUrl={second} recordingStartPositionSeconds={0} />)
    await waitFor(() => expect(tsPlayerInstances()[1]?.load).toHaveBeenCalledWith(second))

    paused = true
    fireEvent(video, new Event('canplay'))
    await waitFor(() => expect(play).toHaveBeenCalledOnce())
    expect(rejectOldResume).toBeDefined()

    rerender(<LivePlayer {...props} recordingId={43} recordingTsUrl={third} recordingStartPositionSeconds={0} />)
    await waitFor(() => expect(tsPlayerInstances()[2]?.load).toHaveBeenCalledWith(third))
    fireEvent.play(video)
    paused = false
    fireEvent.playing(video)
    expect(screen.getByLabelText('一時停止')).toBeInTheDocument()

    await act(async () => {
      rejectOldResume?.(new Error('old session play rejected'))
      await Promise.resolve()
    })
    expect(screen.getByLabelText('一時停止')).toBeInTheDocument()
  })
})

describe('LivePlayer / ライブ画面の録画軸', () => {
  // 録画ファイルの先頭は番組開始の 20 分後（head 1200 秒）。録画済みは 25 分で、先端は番組開始から 45 分。
  // 軸は番組の予定 60 分（0〜3600 秒）。
  const liveRecording: LiveRecordingSource = { recordingHeadSeconds: 1200, plannedSeconds: 3600, recordedSeconds: 1500 }
  const url = '/api/media/stores/media/recordings/42/ts/v3'
  const rect600 = () => ({ x: 0, y: 0, left: 0, top: 0, right: 600, bottom: 24, width: 600, height: 24, toJSON: () => ({}) })

  async function renderLiveRecording(
    extra: {
      startSeconds?: number
      onReturnLive?: () => void
      onRecordingPlaybackError?: (positionSeconds: number | undefined, wasPlaying: boolean) => boolean
    } = {},
  ) {
    render(
      <LivePlayer
        mode="recording-ts"
        recordingInputGrowing={false}
        site="default"
        recordingId={42}
        recordingDurationMs={1_500_000}
        recordingTsUrl={url}
        recordingStartPositionSeconds={extra.startSeconds ?? 0}
        recordingSeekTilesUrl="/api/media/recordings/42/seek-tiles?fixture=1"
        liveRecording={liveRecording}
        onReturnLive={extra.onReturnLive}
        onRecordingPlaybackError={extra.onRecordingPlaybackError}
      />,
    )
    await waitFor(() => expect(tsPlayerInstances().at(-1)?.load).toHaveBeenCalledWith(url))
    const video = document.querySelector('video')!
    const slider = screen.getByRole('slider', { name: 'シークバー' })
    Object.defineProperty(slider, 'getBoundingClientRect', { value: rect600 })
    return { video, slider }
  }

  const seekable = (video: HTMLVideoElement, end: number) => {
    Object.defineProperty(video, 'seekable', { value: { length: 1, start: () => 0, end: () => end }, configurable: true })
    Object.defineProperty(video, 'currentTime', { value: 0, writable: true, configurable: true })
  }
  const dragTo = (slider: HTMLElement, clientX: number) => {
    fireEvent.pointerDown(slider, { pointerId: 1, pointerType: 'mouse', clientX, clientY: 12 })
    fireEvent.pointerUp(slider, { pointerId: 1, pointerType: 'mouse', clientX, clientY: 12 })
  }

  it('録画範囲の外にホバーすると「まだ録画されていません」を添える（先頭より前・先端より後ろ）', async () => {
    const { slider } = await renderLiveRecording()

    fireEvent.pointerMove(slider, { pointerId: 1, pointerType: 'mouse', clientX: 60, clientY: 12 })
    expect(screen.getByTestId('live-recording-hover-label')).toHaveTextContent('6:00 · まだ録画されていません')
    fireEvent.pointerMove(slider, { pointerId: 1, pointerType: 'mouse', clientX: 300, clientY: 12 })
    expect(screen.getByTestId('live-recording-hover-label').textContent).toBe('30:00')
    fireEvent.pointerMove(slider, { pointerId: 1, pointerType: 'mouse', clientX: 500, clientY: 12 })
    expect(screen.getByTestId('live-recording-hover-label')).toHaveTextContent('50:00 · まだ録画されていません')
  })

  it('軸上の位置は録画先頭の位置に media の秒を足したもの', async () => {
    const { video, slider } = await renderLiveRecording({ startSeconds: 18 })
    fireEvent.canPlay(video)
    await waitFor(() => expect(slider).toHaveAttribute('aria-valuenow', '1218'))

    Object.defineProperty(video, 'currentTime', { value: 30, writable: true, configurable: true })
    fireEvent.timeUpdate(video)
    expect(slider).toHaveAttribute('aria-valuenow', '1230')
  })

  it('軸上の秒を録画先頭からの秒へ直してシークする（先頭より前は 0、先端より後ろは先端の 1 秒前、再生リストの終端でも丸める）', async () => {
    const { video, slider } = await renderLiveRecording()
    seekable(video, 1500)

    dragTo(slider, 300) // 軸 1800 秒 = 録画先頭から 600 秒
    expect(video.currentTime).toBe(600)
    expect(slider).toHaveAttribute('aria-valuenow', '1800')

    dragTo(slider, 60) // 軸 360 秒は録画先頭より前
    expect(video.currentTime).toBe(0)
    expect(slider).toHaveAttribute('aria-valuenow', '1200')

    dragTo(slider, 590) // 軸 3540 秒は先端（2700 秒）より後ろ。先端の 1 秒前 = 録画先頭から 1499 秒
    expect(video.currentTime).toBe(1499)

    seekable(video, 200)
    dragTo(slider, 300) // 再生リストが 200 秒までしか無いときはそこまで
    expect(video.currentTime).toBe(200)
  })

  it('再生もシークもしていない録画の世代切れは、位置を回復に渡さない', async () => {
    const onRecordingPlaybackError = vi.fn((_positionSeconds: number | undefined, _wasPlaying: boolean) => true)
    const { video } = await renderLiveRecording({ onRecordingPlaybackError })
    fireEvent.canPlay(video) // 復元待ちは解くが、位置は確定しない

    tsPlayerInstances().at(-1)!.emit('error')
    await waitFor(() => expect(onRecordingPlaybackError).toHaveBeenCalledOnce())
    expect(onRecordingPlaybackError.mock.calls[0]?.[0]).toBeUndefined()
  })

  it('ライブの再生は録画の位置を確定しない。ライブから原本 TS へ切り替えて停止のまま世代切れしても、位置を回復に渡さない', async () => {
    vi.stubGlobal('fetch', vi.fn().mockImplementation(() => Promise.resolve(okStream())))
    const onRecordingPlaybackError = vi.fn((_positionSeconds: number | undefined, _wasPlaying: boolean) => true)
    const { rerender } = render(<LivePlayer mode="live" site="default" networkId={1} serviceId={2} />)
    await waitFor(() => expect(tsPlayerInstances()[0]?.load).toHaveBeenCalledWith(liveStreamURL('default', 1, 2)))
    fireEvent.playing(document.querySelector('video')!)

    rerender(
      <LivePlayer
        mode="recording-ts"
        recordingInputGrowing={false}
        site="default"
        recordingId={42}
        recordingDurationMs={1_500_000}
        recordingTsUrl={url}
        recordingStartPositionSeconds={0}
        recordingSeekTilesUrl="/api/media/recordings/42/seek-tiles?fixture=1"
        liveRecording={liveRecording}
        onRecordingPlaybackError={onRecordingPlaybackError}
      />,
    )
    await waitFor(() => expect(tsPlayerInstances().at(-1)?.load).toHaveBeenCalledWith(url))
    fireEvent.canPlay(document.querySelector('video')!)

    tsPlayerInstances().at(-1)!.emit('error')
    await waitFor(() => expect(onRecordingPlaybackError).toHaveBeenCalledOnce())
    expect(onRecordingPlaybackError.mock.calls[0]?.[0]).toBeUndefined()
  })

  it('録画 A で再生した印を、別の録画 B への切替に引き継がない', async () => {
    const onRecordingPlaybackError = vi.fn((_positionSeconds: number | undefined, _wasPlaying: boolean) => true)
    const urlB = '/api/media/stores/media/recordings/43/ts/v3'
    const propsFor = (recordingId: number, tsUrl: string) => ({
      mode: 'recording-ts' as const,
      site: 'default',
      recordingId,
      recordingDurationMs: 1_500_000,
      recordingTsUrl: tsUrl,
      recordingStartPositionSeconds: 0,
      recordingSeekTilesUrl: '/api/media/recordings/42/seek-tiles?fixture=1',
      recordingInputGrowing: false,
      liveRecording,
      onRecordingPlaybackError,
    })
    const { rerender } = render(<LivePlayer {...propsFor(42, url)} />)
    await waitFor(() => expect(tsPlayerInstances()[0]?.load).toHaveBeenCalledWith(url))
    const videoA = document.querySelector('video')!
    fireEvent.canPlay(videoA)
    fireEvent.playing(videoA) // 録画 A で再生を始めた

    rerender(<LivePlayer {...propsFor(43, urlB)} />)
    await waitFor(() => expect(tsPlayerInstances()[1]?.load).toHaveBeenCalledWith(urlB))
    fireEvent.canPlay(document.querySelector('video')!)

    tsPlayerInstances()[1]!.emit('error')
    await waitFor(() => expect(onRecordingPlaybackError).toHaveBeenCalledOnce())
    expect(onRecordingPlaybackError.mock.calls[0]?.[0]).toBeUndefined()
  })

  it('ライブで再生した後に原本 TS へ切り替えて停止のままシークしても、世代切れの回復にそのシーク位置を渡す', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(okStream()))
    const onRecordingPlaybackError = vi.fn((_positionSeconds: number | undefined, _wasPlaying: boolean) => true)
    const { rerender } = render(<LivePlayer mode="live" site="default" networkId={1} serviceId={2} />)
    await waitFor(() => expect(tsPlayerInstances()[0]?.load).toHaveBeenCalledWith(liveStreamURL('default', 1, 2)))
    fireEvent.playing(document.querySelector('video')!)

    rerender(
      <LivePlayer
        mode="recording-ts"
        recordingInputGrowing={false}
        site="default"
        recordingId={42}
        recordingDurationMs={1_500_000}
        recordingTsUrl={url}
        recordingStartPositionSeconds={0}
        recordingSeekTilesUrl="/api/media/recordings/42/seek-tiles?fixture=1"
        liveRecording={liveRecording}
        onRecordingPlaybackError={onRecordingPlaybackError}
      />,
    )
    await waitFor(() => expect(tsPlayerInstances().at(-1)?.load).toHaveBeenCalledWith(url))
    const video = document.querySelector('video')!
    const slider = screen.getByRole('slider', { name: 'シークバー' })
    Object.defineProperty(slider, 'getBoundingClientRect', { value: rect600 })
    seekable(video, 1500)
    fireEvent.canPlay(video)

    dragTo(slider, 350) // 軸 2100 秒 = 録画先頭から 900 秒。再生はしない
    expect(video.currentTime).toBe(900)
    expect(video.paused).toBe(true)

    tsPlayerInstances().at(-1)!.emit('error')
    await waitFor(() => expect(onRecordingPlaybackError).toHaveBeenCalledOnce())
    expect(onRecordingPlaybackError.mock.calls[0]?.[0]).toBe(900)
  })

  it('停止のまま録画の位置へシークした後の世代切れは、そのシーク位置を回復に渡す', async () => {
    const onRecordingPlaybackError = vi.fn((_positionSeconds: number | undefined, _wasPlaying: boolean) => true)
    const { video, slider } = await renderLiveRecording({ onRecordingPlaybackError })
    seekable(video, 1500)
    fireEvent.canPlay(video)

    dragTo(slider, 350) // 軸 2100 秒 = 録画先頭から 900 秒。再生はしない
    expect(video.currentTime).toBe(900)
    expect(video.paused).toBe(true)

    tsPlayerInstances().at(-1)!.emit('error')
    await waitFor(() => expect(onRecordingPlaybackError).toHaveBeenCalledOnce())
    expect(onRecordingPlaybackError.mock.calls[0]?.[0]).toBe(900)
  })

  it('ライブ位置の印を押すと onReturnLive を呼ぶ。印の title にライブ位置の時刻を出す', async () => {
    const onReturnLive = vi.fn()
    await renderLiveRecording({ onReturnLive })

    const edge = screen.getByRole('button', { name: 'ライブへ戻る' })
    expect(edge).toHaveAttribute('title', 'ライブ 45:00（押すとライブへ戻る）')
    fireEvent.click(edge)
    expect(onReturnLive).toHaveBeenCalledOnce()
  })

  it('「録画から再生中」はライブ画面（onReturnLive あり）だけに出す', async () => {
    await renderLiveRecording({ onReturnLive: () => {} })
    expect(screen.getByTestId('live-recording-source-label')).toHaveTextContent('● 録画から再生中')
  })
})

describe('LivePlayer / 録画 TS のチャプター編集中の境界再生', () => {
  const chapterEditProps = {
    mode: 'recording-ts' as const,
    site: 'default',
    recordingId: 42,
    recordingDurationMs: 120_000,
    recordingStartPositionSeconds: 0,
    recordingInputGrowing: false,
    recordingSeekTilesUrl: '/api/media/recordings/42/seek-tiles?fixture=1',
    chapters: [{ startMs: 10_000, endMs: 20_000, label: 'CM', cut: true }],
    chapterVersion: 'v1',
    chapterEditing: true,
    onSaveChapters: () => Promise.resolve(),
    onResetChapters: () => {},
  }

  // 編集画面の動的 import と、最初の load が済むまで実時計で待つ。
  async function renderEditingRecording(url: string) {
    const view = render(<LivePlayer {...chapterEditProps} recordingTsUrl={url} />)
    await act(async () => {
      await import('@/components/recording-chapter-editor')
      await vi.dynamicImportSettled()
    })
    await view.findByTestId('chapter-span-list')
    await waitFor(() => expect(tsPlayerInstances()[0]?.load).toHaveBeenCalledWith(url))
    return view
  }

  // jsdom の video は再生しないので、currentTime と paused を状態として持たせる。
  function controlVideo(video: HTMLVideoElement) {
    const state = { currentTime: 0, paused: true }
    // 録画の seek は seekable の末尾が無いと捨てられる。
    Object.defineProperty(video, 'seekable', { value: { length: 1, start: () => 0, end: () => 120 }, configurable: true })
    Object.defineProperty(video, 'currentTime', {
      configurable: true,
      get: () => state.currentTime,
      set: (value: number) => { state.currentTime = value },
    })
    Object.defineProperty(video, 'paused', { configurable: true, get: () => state.paused })
    const pause = vi.spyOn(video, 'pause').mockImplementation(() => { state.paused = true })
    const play = vi.spyOn(video, 'play').mockImplementation(() => {
      state.paused = false
      return Promise.resolve()
    })
    return { state, pause, play }
  }

  it('前後再生が進まなくても保険タイマーで止め、止めた後は停止位置で止めない', async () => {
    await renderEditingRecording('/api/media/stores/media/recordings/42/ts/v1')
    const video = screen.getByLabelText('録画映像') as HTMLVideoElement
    const { state, pause } = controlVideo(video)
    vi.useFakeTimers()

    // 境界 10 秒の前後再生は、7 秒から始めて 13 秒で止める。
    fireEvent.click(screen.getByRole('button', { name: /前後3秒を再生/ }))
    expect(state.currentTime).toBe(7)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(pause).toHaveBeenCalledOnce()

    state.paused = false
    state.currentTime = 14
    fireEvent.timeUpdate(video)
    expect(pause).toHaveBeenCalledOnce()
  })

  it('世代の切替の読み込み待ちの間に保険タイマーが止めると、遅れた canplay で再生を再開しない', async () => {
    const first = '/api/media/stores/media/recordings/42/ts/v1'
    const second = '/api/media/stores/media/recordings/42/ts/v2'
    const { rerender } = await renderEditingRecording(first)
    const video = screen.getByLabelText('録画映像') as HTMLVideoElement
    const { pause, play } = controlVideo(video)
    vi.useFakeTimers()

    fireEvent.click(screen.getByRole('button', { name: /前後3秒を再生/ }))
    fireEvent.playing(video)
    // 「やめる → 新しい世代の URL」に相当する。2 本目の canplay はまだ届かない。
    rerender(<LivePlayer {...chapterEditProps} chapterEditing={false} recordingTsUrl={second} />)
    await vi.advanceTimersByTimeAsync(0)
    expect(tsPlayerInstances()[1]?.load).toHaveBeenCalledWith(second)

    await vi.advanceTimersByTimeAsync(10_000)
    expect(pause).toHaveBeenCalledOnce()

    fireEvent(video, new Event('canplay'))
    expect(play).toHaveBeenCalledOnce()
  })
})

describe('LivePlayer / ライブの中継（放送 TS の 1 本）', () => {
  const liveProps = { mode: 'live' as const, site: 'default', networkId: 1, serviceId: 2 }
  const liveURL = liveStreamURL('default', 1, 2)
  const capacityTitle = 'いま視聴できません（チューナー不足または同時視聴数の上限）。'
  const otherTitle = 'ライブ視聴でエラーが発生しました。'

  /** openStreamResponse は 200 の中継応答。本文は届かないまま開いている（実際の中継と同じ）。 */
  function openStreamResponse(): Response {
    return new Response(new ReadableStream<Uint8Array>({ pull() {} }), { status: 200 })
  }

  it('ライブは中継の URL 1 本を読み、follow を使わない（応答が終わったら失敗として扱うため）', async () => {
    render(<LivePlayer {...liveProps} />)
    await waitFor(() => expect(tsPlayerInstances().at(-1)?.load).toHaveBeenCalledWith(liveURL))
    expect(tsPlayerInstances()).toHaveLength(1)
    expect(tsPlayerInstances()[0]!.options).toMatchObject({ follow: false, openGopRecovery: 'recovery-point' })
  })

  it('チャンネルを切り替えると、旧チャンネルの player を 1 回だけ破棄して新しい中継を読む', async () => {
    const { rerender } = render(<LivePlayer {...liveProps} />)
    await waitFor(() => expect(tsPlayerInstances()).toHaveLength(1))
    const first = tsPlayerInstances()[0]!

    rerender(<LivePlayer {...liveProps} serviceId={3} />)
    await waitFor(() => expect(tsPlayerInstances().at(-1)?.load).toHaveBeenCalledWith(liveStreamURL('default', 1, 3)))
    expect(first.destroy).toHaveBeenCalledTimes(1)
  })

  it('player の error の後に中継を 1 回だけ取り直し、503 なら容量のエラーと本文を出す', async () => {
    const fetchMock = vi.fn(() => Promise.resolve(new Response('チューナーが空いていません', { status: 503 })))
    vi.stubGlobal('fetch', fetchMock)
    render(<LivePlayer {...liveProps} />)
    await waitFor(() => expect(tsPlayerInstances().length).toBeGreaterThan(0))

    await act(async () => { tsPlayerInstances()[0]!.emit('error', { error: new Error('x') }) })
    // error の後に error と completed が続いても（同じ失敗の別経路）、取り直しは 1 回
    await act(async () => { tsPlayerInstances()[0]!.emit('error', { error: new Error('y') }) })
    await act(async () => { tsPlayerInstances()[0]!.emit('statechange', { state: 'completed' }) })
    await screen.findByText(capacityTitle)
    expect(screen.getByText('チューナーが空いていません')).toBeInTheDocument()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenCalledWith(liveURL, expect.any(Object))
    expect(screen.getByRole('button', { name: '再読み込み' })).toBeInTheDocument()
  })

  it('200 の取り直しは本文を読まずに中断し、中立のエラーにする', async () => {
    let signal: AbortSignal | undefined
    vi.stubGlobal('fetch', vi.fn((_url: string, init?: RequestInit) => {
      signal = init?.signal ?? undefined
      return Promise.resolve(openStreamResponse())
    }))
    render(<LivePlayer {...liveProps} />)
    await waitFor(() => expect(tsPlayerInstances().length).toBeGreaterThan(0))

    await act(async () => { tsPlayerInstances()[0]!.emit('error', { error: new Error('x') }) })
    await screen.findByText(otherTitle)
    expect(signal?.aborted).toBe(true)
    expect(screen.getByRole('button', { name: '再読み込み' })).toBeInTheDocument()
  })

  it('中継の応答が終わると（completed）失敗として扱い、エラーを出す', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(openStreamResponse())))
    render(<LivePlayer {...liveProps} />)
    await waitFor(() => expect(tsPlayerInstances().length).toBeGreaterThan(0))

    await act(async () => { tsPlayerInstances()[0]!.emit('statechange', { state: 'completed' }) })
    await screen.findByText(otherTitle)
    expect(tsPlayerInstances()[0]!.destroy).toHaveBeenCalledTimes(1)
  })

  it('取り直しの最中にチャンネルを切り替えると、結果を捨てる（エラーを出さない）', async () => {
    let fetchSignal: AbortSignal | undefined
    vi.stubGlobal('fetch', vi.fn((_url: string, init?: RequestInit) => {
      fetchSignal = init?.signal ?? undefined
      return new Promise<Response>((_resolve, reject) => {
        fetchSignal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
      })
    }))
    const { rerender } = render(<LivePlayer {...liveProps} />)
    await waitFor(() => expect(tsPlayerInstances().length).toBeGreaterThan(0))
    await act(async () => { tsPlayerInstances()[0]!.emit('error', { error: new Error('x') }) })
    await waitFor(() => expect(fetchSignal).toBeDefined())

    rerender(<LivePlayer {...liveProps} serviceId={3} />)
    expect(fetchSignal?.aborted).toBe(true)
    expect(screen.queryByText(otherTitle)).not.toBeInTheDocument()
  })

  it('StrictMode でも player は effect の cleanup で 1 回だけ破棄される', async () => {
    const { unmount } = render(
      <StrictMode>
        <LivePlayer {...liveProps} />
      </StrictMode>,
    )
    await waitFor(() => expect(tsPlayerInstances().length).toBeGreaterThan(0))
    const destroyed = tsPlayerInstances().map((player) => player.destroy)
    unmount()
    for (const destroy of destroyed) expect(destroy).toHaveBeenCalledTimes(1)
  })

  it('再生中の計器は「先読み」の秒数を出し、失敗の後は止めて null を 1 回届ける', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response('', { status: 503 }))))
    const onDiagnostics = vi.fn()
    render(<LivePlayer {...liveProps} onDiagnostics={onDiagnostics} />)
    await waitFor(() => expect(tsPlayerInstances().length).toBeGreaterThan(0))
    const video = document.querySelector('video')!
    Object.defineProperty(video, 'buffered', {
      configurable: true,
      get: () => ({ length: 1, end: () => 12 }),
    })
    Object.defineProperty(video, 'currentTime', { configurable: true, get: () => 5 })

    await act(async () => { vi.advanceTimersByTime(1_000) })
    expect(onDiagnostics).toHaveBeenLastCalledWith({ bufferSec: 7 })

    await act(async () => { tsPlayerInstances()[0]!.emit('error', { error: new Error('x') }) })
    await screen.findByText(capacityTitle)
    expect(onDiagnostics).toHaveBeenLastCalledWith(null)
    const calls = onDiagnostics.mock.calls.length
    await act(async () => { vi.advanceTimersByTime(3_000) })
    expect(onDiagnostics.mock.calls.length).toBe(calls)
    vi.useRealTimers()
  })

  it('録画の再生中にライブへ戻った後、新しい中継が 200 のまま映像が進まないと、video が paused でも停滞として数える', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const fetchMock = vi.fn(() => Promise.resolve(new Response('', { status: 503 })))
    vi.stubGlobal('fetch', fetchMock)
    const recordingTs = '/api/media/stores/media/recordings/42/ts/v3'
    // 録画の再生中（同じ LivePlayer のまま mode が recording-ts → live に替わる。「ライブへ戻る」の経路）
    const { rerender } = render(
      <LivePlayer
        mode="recording-ts"
        recordingInputGrowing={false}
        site="default"
        recordingId={42}
        recordingDurationMs={1_500_000}
        recordingTsUrl={recordingTs}
        recordingStartPositionSeconds={0}
        recordingSeekTilesUrl="/api/media/recordings/42/seek-tiles?fixture=1"
        liveRecording={{ recordingHeadSeconds: 1200, plannedSeconds: 3600, recordedSeconds: 1500 }}
      />,
    )
    await waitFor(() => expect(tsPlayerInstances().at(-1)?.load).toHaveBeenCalledWith(recordingTs))
    const video = document.querySelector('video')!
    let paused = false
    Object.defineProperty(video, 'paused', { configurable: true, get: () => paused })

    rerender(<LivePlayer {...liveProps} />)
    await waitFor(() => expect(tsPlayerInstances().at(-1)?.load).toHaveBeenCalledWith(liveURL))
    // 新しい読み込みは paused から始まる。canplay が来ないので resumePending のまま残る。
    paused = true
    await act(async () => { vi.advanceTimersByTime(11_000) })
    expect(screen.queryByText(capacityTitle)).not.toBeInTheDocument()
    // 停滞の基準は 1 秒の観測で始まるので、閾値 12 秒は 13 秒目の観測で満たされる。
    await act(async () => { vi.advanceTimersByTime(2_000) })
    await screen.findByText(capacityTitle)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    vi.useRealTimers()
  })

  it('paused のまま 13 秒進めても停滞にせず、取り直しもしない（自動再生の無い開始）', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const fetchMock = vi.fn(() => Promise.resolve(new Response('', { status: 503 })))
    vi.stubGlobal('fetch', fetchMock)
    render(<LivePlayer {...liveProps} />)
    await waitFor(() => expect(tsPlayerInstances().length).toBeGreaterThan(0))

    await act(async () => { vi.advanceTimersByTime(13_000) })
    expect(screen.queryByText(capacityTitle)).not.toBeInTheDocument()
    expect(screen.queryByText(otherTitle)).not.toBeInTheDocument()
    expect(fetchMock).toHaveBeenCalledTimes(0)
    vi.useRealTimers()
  })

  it('非表示のタブでは 13 秒進めても停滞にしない', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const fetchMock = vi.fn(() => Promise.resolve(new Response('', { status: 503 })))
    vi.stubGlobal('fetch', fetchMock)
    render(<LivePlayer {...liveProps} />)
    await waitFor(() => expect(tsPlayerInstances().length).toBeGreaterThan(0))
    const video = document.querySelector('video')!
    Object.defineProperty(video, 'paused', { configurable: true, get: () => false })
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true })

    await act(async () => { vi.advanceTimersByTime(13_000) })
    expect(screen.queryByText(capacityTitle)).not.toBeInTheDocument()
    expect(fetchMock).toHaveBeenCalledTimes(0)
    delete (document as unknown as Record<string, unknown>).hidden
    vi.useRealTimers()
  })
})

describe('LivePlayer / 字幕と文字スーパー', () => {
  const liveProps = { mode: 'live' as const, site: 'default', networkId: 1, serviceId: 2 }
  const recordingProps = {
    mode: 'recording-ts',
    recordingInputGrowing: false,
    site: 'default',
    recordingId: 42,
    recordingDurationMs: 60_000,
    recordingStartPositionSeconds: 0,
    recordingTsUrl: '/api/media/stores/media/recordings/42/ts/v3',
    recordingSeekTilesUrl: '/api/media/recordings/42/seek-tiles?fixture=1',
  } as const

  it('字幕はライブで切・録画で入を既定にし、文字スーパーは入を既定にして字幕と別に切り替える', async () => {
    const live = render(<LivePlayer {...liveProps} />)
    await waitFor(() => expect(tsPlayerInstances()).toHaveLength(1))
    const liveLayer = captionLayers.created.at(-1)!
    expect(screen.getByRole('button', { name: '字幕' })).toHaveAttribute('aria-pressed', 'false')
    expect(liveLayer.visibility).toEqual({ captions: false, superimpose: true })

    fireEvent.click(screen.getByRole('button', { name: 'ライブ設定' }))
    fireEvent.click(screen.getByRole('menuitemcheckbox', { name: '文字スーパー' }))
    expect(screen.getByRole('menuitemcheckbox', { name: '文字スーパー' })).toHaveAttribute('aria-checked', 'false')
    expect(screen.getByRole('menuitemcheckbox', { name: '字幕' })).toHaveAttribute('aria-checked', 'false')
    expect(liveLayer.changes).toEqual([{ captions: false, superimpose: false }])

    fireEvent.click(screen.getByRole('button', { name: '字幕' }))
    expect(screen.getByRole('button', { name: '字幕' })).toHaveAttribute('aria-pressed', 'true')
    expect(liveLayer.changes).toEqual([
      { captions: false, superimpose: false },
      { captions: true, superimpose: false },
    ])
    live.unmount()

    render(<LivePlayer {...recordingProps} />)
    await waitFor(() => expect(tsPlayerInstances().at(-1)?.load).toHaveBeenCalled())
    const recordingLayer = captionLayers.created.at(-1)!
    expect(screen.getByRole('button', { name: '字幕' })).toHaveAttribute('aria-pressed', 'true')
    expect(recordingLayer.visibility).toEqual({ captions: true, superimpose: true })
    fireEvent.click(screen.getByRole('button', { name: '再生設定' }))
    expect(screen.getByRole('menuitemcheckbox', { name: '文字スーパー' })).toHaveAttribute('aria-checked', 'true')
  })
})
