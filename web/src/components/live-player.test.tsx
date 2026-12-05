import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi, type Mock } from 'vitest'
import { StrictMode, useRef, useState } from 'react'
import type Hls from 'hls.js'
import { AttrList, ErrorDetails, ErrorTypes, Events, type ErrorData, type HlsListeners, type LevelLoadedData } from 'hls.js'

import { LivePlayer } from '@/components/live-player'
import { useHlsSession } from '@/lib/use-hls-session'
import type { HlsLike } from '@/lib/hls-player'
import type { LiveRecordingSource } from '@/lib/playback-timeline'
import { classifyLiveLoadError, livePlaylistURL } from '@/lib/live'
import type { usePlaybackPosition } from '@/lib/use-playback-position'
import type { usePlaybackRecovery } from '@/lib/use-playback-recovery'
import { playbackStrategy } from '@/lib/playback-mode'

type HlsMockInstance = HlsLike & {
  on: Mock<HlsLike['on']>
  loadSource: Mock<HlsLike['loadSource']>
  attachMedia: Mock<HlsLike['attachMedia']>
  destroy: Mock<HlsLike['destroy']>
}
type HlsConstructorArgs = ConstructorParameters<typeof Hls>

const mockHls = vi.hoisted(() => ({
  instances: [] as HlsMockInstance[],
  args: [] as HlsConstructorArgs[],
  diagnosticReads: 0,
}))

vi.mock('hls.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('hls.js')>()
  class FakeHls implements HlsLike {
    static Events = original.Events
    static isSupported = () => true
    on = vi.fn<HlsLike['on']>()
    loadSource = vi.fn<HlsLike['loadSource']>()
    attachMedia = vi.fn<HlsLike['attachMedia']>()
    destroy = vi.fn<HlsLike['destroy']>()
    subtitleDisplay = true
    audioTrack = 0
    audioTracks: HlsLike['audioTracks'] = []
    get latency(): number {
      mockHls.diagnosticReads += 1
      return 0
    }

    get mainForwardBufferInfo(): HlsLike['mainForwardBufferInfo'] {
      mockHls.diagnosticReads += 1
      return null
    }

    constructor(...args: HlsConstructorArgs) {
      mockHls.instances.push(this)
      mockHls.args.push(args)
    }
  }
  return { ...original, default: FakeHls }
})

function hlsErrorListener(hls: HlsMockInstance): HlsListeners[Events.ERROR] {
  const call = hls.on.mock.calls.find(([event]) => event === Events.ERROR)
  if (!call) throw new Error('hls.js ERROR listener is not registered')
  return call[1] as HlsListeners[Events.ERROR]
}

function hlsLevelLoadedListener(hls: HlsMockInstance): HlsListeners[Events.LEVEL_LOADED] {
  const call = hls.on.mock.calls.find(([event]) => event === Events.LEVEL_LOADED)
  if (!call) throw new Error('hls.js LEVEL_LOADED listener is not registered')
  return call[1] as HlsListeners[Events.LEVEL_LOADED]
}

// 非 fatal の 410 の例には、variant playlist の読み込み失敗を使う。master の読み込み失敗は
// hls.js が常に fatal で出す（`node_modules/hls.js` 1.7.4 の playlist-loader）。
function expiredHlsError(): ErrorData {
  return {
    type: ErrorTypes.NETWORK_ERROR,
    details: ErrorDetails.LEVEL_LOAD_ERROR,
    error: new Error('recording HLS generation expired'),
    fatal: false,
    response: { url: '/api/media/stores/media/recordings/42/hls/v1/hd/video/index.m3u8', code: 410 },
  }
}

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  mockHls.instances.length = 0
  mockHls.args.length = 0
  mockHls.diagnosticReads = 0
})

function okPlaylist(body = '#EXTM3U\n#EXT-X-ENDLIST\n'): Response {
  return new Response(body, { status: 200, headers: { 'Content-Type': 'application/vnd.apple.mpegurl' } })
}

describe('LivePlayer playback routes', () => {
  it('計器: コールバック未設定時は値を読まず、追加や差し替え後は最新のコールバックに通知する', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const fetchMock = vi.fn().mockResolvedValue(okPlaylist())
    vi.stubGlobal('fetch', fetchMock)
    const onDiagnosticsFirst = vi.fn()
    const onDiagnosticsLatest = vi.fn()
    const props = {
      mode: 'live' as const,
      site: 'default',
      networkId: 1,
      serviceId: 2,
    }
    const { rerender } = render(<LivePlayer {...props} />)

    const liveURL = livePlaylistURL('default', 1, 2)
    await waitFor(() => expect(mockHls.instances[0]?.loadSource).toHaveBeenCalledWith(liveURL))
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(mockHls.diagnosticReads).toBe(0)

    // 購読開始後に診断コールバックを追加し、次の刻みに同じ HLS インスタンスから値を読む。
    rerender(<LivePlayer {...props} onDiagnostics={onDiagnosticsFirst} />)
    await act(async () => { vi.advanceTimersByTime(1_000) })
    expect(onDiagnosticsFirst).toHaveBeenCalledWith({ latencySec: null, bufferSec: null })
    expect(mockHls.diagnosticReads).toBeGreaterThan(0)

    const firstCallbackCalls = onDiagnosticsFirst.mock.calls.length
    rerender(<LivePlayer {...props} onDiagnostics={onDiagnosticsLatest} />)
    expect(mockHls.instances).toHaveLength(1)
    expect(fetchMock).toHaveBeenCalledTimes(1)

    await act(async () => { vi.advanceTimersByTime(1_000) })
    expect(onDiagnosticsFirst).toHaveBeenCalledTimes(firstCallbackCalls)
    expect(onDiagnosticsLatest).toHaveBeenCalledWith({ latencySec: null, bufferSec: null })
    expect(mockHls.instances).toHaveLength(1)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('fatal エラー後は診断 polling を停止する', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const fetchMock = vi.fn().mockResolvedValue(okPlaylist())
    vi.stubGlobal('fetch', fetchMock)
    const onDiagnostics = vi.fn()
    const liveURL = livePlaylistURL('default', 1, 2)
    render(<LivePlayer mode="live" site="default" networkId={1} serviceId={2} onDiagnostics={onDiagnostics} />)
    await waitFor(() => expect(mockHls.instances[0]?.loadSource).toHaveBeenCalledWith(liveURL))
    expect(onDiagnostics).toHaveBeenLastCalledWith({ latencySec: null, bufferSec: null })
    const callsBeforeFatal = onDiagnostics.mock.calls.length

    const fatalError: ErrorData = {
      type: ErrorTypes.NETWORK_ERROR,
      details: ErrorDetails.FRAG_LOAD_ERROR,
      error: new Error('live fragment load failed'),
      fatal: true,
      response: { url: liveURL, code: 503 },
    }
    await act(async () => {
      hlsErrorListener(mockHls.instances[0]!)(Events.ERROR, fatalError)
    })
    expect(onDiagnostics).toHaveBeenCalledTimes(callsBeforeFatal + 1)
    expect(onDiagnostics).toHaveBeenLastCalledWith(null)
    const callsAfterFatal = onDiagnostics.mock.calls.length
    const readsAfterFatal = mockHls.diagnosticReads

    await act(async () => { vi.advanceTimersByTime(2_000) })
    expect(onDiagnostics).toHaveBeenCalledTimes(callsAfterFatal)
    expect(mockHls.diagnosticReads).toBe(readsAfterFatal)
  })

  it('再生の張り直しとアンマウントでは、その時点の onDiagnostics に null を届ける', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(okPlaylist()))
    const onDiagnostics = vi.fn()
    const props = {
      mode: 'live' as const,
      site: 'default',
      networkId: 1,
      serviceId: 2,
      availableProfiles: [
        { name: 'hd', height: 720 },
        { name: 'sd', height: 480 },
      ],
    }
    const { rerender, unmount } = render(<LivePlayer {...props} onDiagnostics={onDiagnostics} />)
    await waitFor(() => expect(mockHls.instances[0]?.loadSource).toHaveBeenCalled())
    expect(onDiagnostics).toHaveBeenCalledWith({ latencySec: null, bufferSec: null })
    onDiagnostics.mockClear()

    // 画質を替えると張り直す。cleanup と、次の再生の開始時の 2 回、null が届く。
    rerender(<LivePlayer {...props} profile="sd" onDiagnostics={onDiagnostics} />)
    expect(onDiagnostics.mock.calls).toEqual([[null], [null]])
    await waitFor(() => expect(mockHls.instances[1]?.loadSource).toHaveBeenCalled())
    await waitFor(() => expect(onDiagnostics).toHaveBeenCalledWith({ latencySec: null, bufferSec: null }))

    onDiagnostics.mockClear()
    unmount()
    expect(onDiagnostics.mock.calls).toEqual([[null]])
  })

  it('停滞コールバックの差し替えは再取得せず、音声と画質の変更を区別する', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    let resolvePlaylist!: (response: Response) => void
    const fetchMock = vi.fn()
      .mockImplementationOnce(() => new Promise<Response>((resolve) => { resolvePlaylist = resolve }))
      .mockResolvedValue(okPlaylist())
    vi.stubGlobal('fetch', fetchMock)
    const onStalledFirst = vi.fn(() => false)
    const onStalledLatest = vi.fn(() => false)
    const props = {
      mode: 'live' as const,
      site: 'default',
      networkId: 1,
      serviceId: 2,
      availableProfiles: [
        { name: 'hd', height: 720 },
        { name: 'sd', height: 480 },
      ],
    }
    const { rerender } = render(<LivePlayer {...props} onStalled={onStalledFirst} />)
    const video = document.querySelector('video')!
    Object.defineProperty(video, 'paused', { configurable: true, get: () => false })
    await waitFor(() => expect(resolvePlaylist).toBeDefined())
    await act(async () => { resolvePlaylist(okPlaylist()) })

    const liveURL = livePlaylistURL('default', 1, 2)
    await waitFor(() => expect(mockHls.instances[0]?.loadSource).toHaveBeenCalledWith(liveURL))
    expect(fetchMock).toHaveBeenCalledTimes(1)

    rerender(<LivePlayer {...props} onStalled={onStalledLatest} />)
    expect(mockHls.instances).toHaveLength(1)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await act(async () => { vi.advanceTimersByTime(12_000) })
    expect(onStalledFirst).not.toHaveBeenCalled()
    expect(onStalledLatest).toHaveBeenCalledOnce()
    expect(mockHls.instances).toHaveLength(1)
    expect(fetchMock).toHaveBeenCalledTimes(1)

    const audioTracks: HlsLike['audioTracks'] = Array.from({ length: 3 }, (_, id) => ({
      attrs: Object.assign(
        new AttrList({ 'GROUP-ID': 'audio', NAME: `track-${id}` }),
        { 'GROUP-ID': 'audio', NAME: `track-${id}` },
      ),
      autoselect: false,
      bitrate: 0,
      default: false,
      forced: false,
      groupId: 'audio',
      id,
      name: `track-${id}`,
      type: 'AUDIO' as const,
      url: `/audio/${id}.m3u8`,
    }))
    Object.defineProperty(mockHls.instances[0]!, 'audioTracks', { configurable: true, value: audioTracks })
    rerender(<LivePlayer {...props} audio="sub" onStalled={onStalledLatest} />)
    expect(mockHls.instances[0]!.audioTrack).toBe(2)
    expect(mockHls.instances).toHaveLength(1)
    expect(fetchMock).toHaveBeenCalledTimes(1)

    // 画質変更では probe をやり直し、ブラウザ側の HLS インスタンスを作り直す。
    rerender(<LivePlayer {...props} audio="sub" profile="sd" onStalled={onStalledLatest} />)
    await waitFor(() => expect(mockHls.instances[1]?.loadSource).toHaveBeenCalledWith(`${liveURL}?profile=sd`))
    expect(mockHls.instances).toHaveLength(2)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(mockHls.instances[0]?.destroy).toHaveBeenCalledOnce()
  })

  it('録画エラーのコールバック更新ではプレイリストを再取得しない', async () => {
    const fetchMock = vi.fn().mockResolvedValue(okPlaylist())
    vi.stubGlobal('fetch', fetchMock)
    const firstCallback = vi.fn(() => false)
    const latestCallback = vi.fn(() => false)
    const url = '/api/media/stores/media/recordings/42/hls/v1/hd/master.m3u8'
    const props = {
      mode: 'recording-hls' as const,
      site: 'default',
      recordingId: 42,
      recordingDurationMs: 60_000,
      recordingHlsUrl: url,
      recordingHlsStartSeconds: 0,
      recordingSeekTilesUrl: '/api/media/recordings/42/seek-tiles?fixture=1',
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
    await waitFor(() => expect(mockHls.instances[0]?.loadSource).toHaveBeenCalledWith(url))

    rerender(<LivePlayer {...props} onRecordingPlaybackError={latestCallback} />)
    expect(mockHls.instances).toHaveLength(1)
    expect(fetchMock).toHaveBeenCalledTimes(1)

    fireEvent(video, new Event('canplay'))
    currentTime = 18.5
    paused = false
    fireEvent.playing(video)
    await act(async () => {
      hlsErrorListener(mockHls.instances[0]!)(Events.ERROR, expiredHlsError())
    })

    expect(firstCallback).not.toHaveBeenCalled()
    expect(latestCallback).toHaveBeenCalledWith(18.5, true, true)
    expect(mockHls.instances).toHaveLength(1)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('live mode probes and loads the live playlist', async () => {
    const fetchMock = vi.fn().mockResolvedValue(okPlaylist())
    vi.stubGlobal('fetch', fetchMock)
    const props = { mode: 'live' as const, site: 'default', networkId: 1, serviceId: 2 }

    render(<LivePlayer {...props} />)

    const url = livePlaylistURL('default', 1, 2)
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(url, expect.any(Object)))
    await waitFor(() => expect(mockHls.instances[0]?.loadSource).toHaveBeenCalledWith(url))
    expect(screen.getByTestId('live-source-label')).toHaveTextContent('ライブ')
  })

  it('recording HLS uses the API master URL and the requested recording position', async () => {
    const fetchMock = vi.fn().mockResolvedValue(okPlaylist())
    vi.stubGlobal('fetch', fetchMock)
    const url = '/api/media/stores/media/recordings/42/hls/v3/hd/master.m3u8'

    render(
      <LivePlayer
        mode="recording-hls"
        site="default"
        recordingId={42}
        recordingDurationMs={60_000}
        recordingHlsUrl={url}
        recordingHlsStartSeconds={18}
        recordingSeekTilesUrl="/api/media/recordings/42/seek-tiles?fixture=1"
      />,
    )

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(url, expect.any(Object)))
    await waitFor(() => expect(mockHls.instances[0]?.loadSource).toHaveBeenCalledWith(url))
    expect(mockHls.args[0]).toEqual([{ startPosition: 18 }])
    // 録画詳細（onReturnLive なし）は再生元の表示を出さない。
    expect(screen.queryByText('● 録画 HLS')).not.toBeInTheDocument()
    expect(screen.queryByText('● 録画から再生中')).not.toBeInTheDocument()
  })

  it('profile URL changes reload the selected recording HLS generation URL', async () => {
    const fetchMock = vi.fn().mockResolvedValue(okPlaylist())
    vi.stubGlobal('fetch', fetchMock)
    const common = {
      mode: 'recording-hls' as const,
      site: 'default',
      recordingId: 42,
      recordingDurationMs: 60_000,
      recordingHlsStartSeconds: 0,
      recordingSeekTilesUrl: '/api/media/recordings/42/seek-tiles?fixture=1',
    }
    const first = '/api/media/stores/media/recordings/42/hls/v3/hd/master.m3u8'
    const second = '/api/media/stores/media/recordings/42/hls/v3/sd/master.m3u8'
    const { rerender } = render(<LivePlayer {...common} recordingHlsUrl={first} />)
    await waitFor(() => expect(mockHls.instances[0]?.loadSource).toHaveBeenCalledWith(first))

    rerender(<LivePlayer {...common} recordingHlsUrl={second} />)

    await waitFor(() => expect(mockHls.instances[1]?.loadSource).toHaveBeenCalledWith(second))
    const requested = fetchMock.mock.calls.map(([requestedUrl]) => String(requestedUrl))
    expect(requested).toEqual([first, second])
  })

  it('profile 切替中は同じ録画の位置を引き継ぎ、別録画は開始位置に戻す', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(okPlaylist()))
    const common = {
      mode: 'recording-hls' as const,
      site: 'default',
      recordingId: 42,
      recordingDurationMs: 120_000,
      recordingSeekTilesUrl: '/api/media/recordings/42/seek-tiles?fixture=1',
    }
    const first = '/api/media/stores/media/recordings/42/hls/v1/hd/master.m3u8'
    const second = '/api/media/stores/media/recordings/42/hls/v1/sd/master.m3u8'
    const third = '/api/media/stores/media/recordings/42/hls/v2/hd/master.m3u8'
    let currentTime = 0
    let paused = true
    const { rerender } = render(
      <LivePlayer {...common} recordingHlsUrl={first} recordingHlsStartSeconds={10} />,
    )
    const video = screen.getByLabelText('録画映像') as HTMLVideoElement
    Object.defineProperty(video, 'currentTime', {
      configurable: true,
      get: () => currentTime,
      set: (value: number) => { currentTime = value },
    })
    Object.defineProperty(video, 'paused', { configurable: true, get: () => paused })
    await waitFor(() => expect(mockHls.instances[0]?.loadSource).toHaveBeenCalledWith(first))

    fireEvent(video, new Event('loadedmetadata'))
    expect(currentTime).toBe(10)
    fireEvent(video, new Event('canplay'))
    currentTime = 37.25
    paused = false
    fireEvent.play(video)
    fireEvent.playing(video)

    rerender(<LivePlayer {...common} recordingHlsUrl={second} recordingHlsStartSeconds={3} />)
    await waitFor(() => expect(mockHls.instances[1]?.loadSource).toHaveBeenCalledWith(second))
    expect(mockHls.args[1]).toEqual([{ startPosition: 37.25 }])

    // 2 回目の読み込みが loadedmetadata / canplay に届く前に、要素は一時的に 0 秒へ戻る。
    currentTime = 0
    rerender(<LivePlayer {...common} recordingHlsUrl={third} recordingHlsStartSeconds={4} />)
    await waitFor(() => expect(mockHls.instances[2]?.loadSource).toHaveBeenCalledWith(third))
    expect(mockHls.args[2]).toEqual([{ startPosition: 37.25 }])

    fireEvent(video, new Event('loadedmetadata'))
    fireEvent(video, new Event('canplay'))
    expect(currentTime).toBe(37.25)

    // A different recording must start from its own requested position even while the previous
    // recording still has an unpersisted in-memory carryover value.
    const otherRecording = '/api/media/stores/media/recordings/43/hls/v1/hd/master.m3u8'
    rerender(
      <LivePlayer
        {...common}
        recordingId={43}
        recordingHlsUrl={otherRecording}
        recordingHlsStartSeconds={7}
      />,
    )
    await waitFor(() => expect(mockHls.instances[3]?.loadSource).toHaveBeenCalledWith(otherRecording))
    expect(mockHls.args[3]).toEqual([{ startPosition: 7 }])
  })

  it('paused の録画 HLS を profile 切替しても canplay では再開しない', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(okPlaylist()))
    const common = {
      mode: 'recording-hls' as const,
      site: 'default',
      recordingId: 42,
      recordingDurationMs: 120_000,
      recordingSeekTilesUrl: '/api/media/recordings/42/seek-tiles?fixture=1',
    }
    const first = '/api/media/stores/media/recordings/42/hls/v1/hd/master.m3u8'
    const second = '/api/media/stores/media/recordings/42/hls/v1/sd/master.m3u8'
    let currentTime = 0
    let paused = true
    const play = vi.fn(() => Promise.resolve())
    const { rerender } = render(
      <LivePlayer {...common} recordingHlsUrl={first} recordingHlsStartSeconds={0} />,
    )
    const video = screen.getByLabelText('録画映像') as HTMLVideoElement
    Object.defineProperty(video, 'currentTime', {
      configurable: true,
      get: () => currentTime,
      set: (value: number) => { currentTime = value },
    })
    Object.defineProperty(video, 'paused', { configurable: true, get: () => paused })
    Object.defineProperty(video, 'play', { configurable: true, value: play })
    await waitFor(() => expect(mockHls.instances[0]?.loadSource).toHaveBeenCalledWith(first))
    fireEvent(video, new Event('loadedmetadata'))
    fireEvent(video, new Event('canplay'))

    fireEvent.play(video)
    paused = false
    fireEvent.playing(video)
    currentTime = 24
    paused = true
    fireEvent.pause(video)
    expect(screen.getByRole('button', { name: '再生' })).toBeInTheDocument()

    rerender(<LivePlayer {...common} recordingHlsUrl={second} recordingHlsStartSeconds={0} />)
    await waitFor(() => expect(mockHls.instances[1]?.loadSource).toHaveBeenCalledWith(second))
    fireEvent(video, new Event('canplay'))

    expect(play).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: '再生' })).toBeInTheDocument()
  })

  it('keeps the playing position and intent when a 410 handoff changes HLS generation', async () => {
    const fetchMock = vi.fn().mockResolvedValue(okPlaylist())
    vi.stubGlobal('fetch', fetchMock)
    const first = '/api/media/stores/media/recordings/42/hls/v1/hd/master.m3u8'
    const second = '/api/media/stores/media/recordings/42/hls/v2/hd/master.m3u8'
    let currentTime = 0
    let paused = true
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
          mode="recording-hls"
          site="default"
          recordingId={42}
          recordingDurationMs={60_000}
          recordingHlsUrl={source}
          recordingHlsStartSeconds={startSeconds}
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
    Object.defineProperty(video, 'play', { configurable: true, value: play })
    await waitFor(() => expect(mockHls.instances[0]?.loadSource).toHaveBeenCalledWith(first))

    fireEvent(video, new Event('canplay'))
    currentTime = 9.8
    paused = false
    fireEvent.playing(video)
    mockHls.instances[0]!.destroy.mockImplementation(() => {
      currentTime = 0
      paused = true
    })
    hlsErrorListener(mockHls.instances[0]!)(Events.ERROR, expiredHlsError())

    await waitFor(() => expect(mockHls.instances[1]?.loadSource).toHaveBeenCalledWith(second))
    expect(recovery).toEqual({ positionSeconds: 9.8, wasPlaying: true })
    expect(mockHls.args[1]).toEqual([{ startPosition: 9.8 }])
    fireEvent(video, new Event('canplay'))
    await waitFor(() => expect(play).toHaveBeenCalledOnce())
    expect(paused).toBe(false)
  })

  it('fatal 後の再読み込みは、報告を止めた時点の録画位置から再開する', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(okPlaylist()))
    const url = '/api/media/stores/media/recordings/42/hls/v1/hd/master.m3u8'
    let currentTime = 0
    render(
      <LivePlayer
        mode="recording-hls"
        site="default"
        recordingId={42}
        recordingDurationMs={1_800_000}
        recordingHlsUrl={url}
        recordingHlsStartSeconds={0}
        recordingSeekTilesUrl="/api/media/recordings/42/seek-tiles?fixture=1"
      />,
    )
    const video = screen.getByLabelText('録画映像') as HTMLVideoElement
    Object.defineProperty(video, 'currentTime', {
      configurable: true,
      get: () => currentTime,
      set: (value: number) => { currentTime = value },
    })
    await waitFor(() => expect(mockHls.instances[0]?.loadSource).toHaveBeenCalledWith(url))
    const hls = mockHls.instances[0]!
    // 実 hls.js の destroy は media を detach して src を外すので、currentTime は 0 に戻る。
    hls.destroy.mockImplementation(() => { currentTime = 0 })

    fireEvent(video, new Event('loadedmetadata'))
    fireEvent(video, new Event('canplay'))
    currentTime = 1200
    const fatalError: ErrorData = {
      type: ErrorTypes.NETWORK_ERROR,
      details: ErrorDetails.FRAG_LOAD_ERROR,
      error: new Error('recording playback failed'),
      fatal: true,
      response: { url, code: 500 },
    }
    await act(async () => {
      hlsErrorListener(hls)(Events.ERROR, fatalError)
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(hls.destroy).toHaveBeenCalledOnce()
    expect(currentTime).toBe(0)

    fireEvent.click(screen.getByRole('button', { name: '再読み込み' }))
    await waitFor(() => expect(mockHls.instances[1]?.loadSource).toHaveBeenCalledWith(url))
    expect(mockHls.args[1]).toEqual([{ startPosition: 1200 }])
  })

  it('視聴済みの保存が返る前にアンマウントされても、保存が成功すれば onWatched を呼ぶ', async () => {
    let resolveWatched: ((response: Response) => void) | undefined
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      if (init?.method === 'PUT') {
        return new Promise<Response>((resolve) => { resolveWatched = resolve })
      }
      return Promise.resolve(okPlaylist('#EXTM3U\n#EXT-X-ENDLIST\n'))
    })
    vi.stubGlobal('fetch', fetchMock)
    const onWatched = vi.fn()
    const url = '/api/media/stores/media/recordings/42/hls/v1/hd/master.m3u8'
    const { unmount } = render(
      <LivePlayer
        mode="recording-hls"
        site="default"
        recordingId={42}
        recordingDurationMs={60_000}
        recordingHlsUrl={url}
        recordingHlsStartSeconds={0}
        recordingSeekTilesUrl="/api/media/recordings/42/seek-tiles?fixture=1"
        onWatched={onWatched}
      />,
    )
    const video = screen.getByLabelText('録画映像') as HTMLVideoElement
    await waitFor(() => expect(mockHls.instances[0]?.loadSource).toHaveBeenCalledWith(url))
    await act(async () => { hlsLevelLoadedListener(mockHls.instances[0]!)(Events.LEVEL_LOADED, { details: { live: false } } as LevelLoadedData) })
    fireEvent(video, new Event('canplay'))
    Object.defineProperty(video, 'currentTime', { value: 58, configurable: true })
    fireEvent.pause(video)
    await waitFor(() => expect(resolveWatched).toBeTypeOf('function'))

    unmount()
    await act(async () => { resolveWatched!(new Response(null, { status: 204 })) })
    await waitFor(() => expect(onWatched).toHaveBeenCalledOnce())
  })

  it('coalesces concurrent 410 errors before the parent accepts a generation change', async () => {
    const fetchMock = vi.fn().mockResolvedValue(okPlaylist())
    vi.stubGlobal('fetch', fetchMock)
    const first = '/api/media/stores/media/recordings/42/hls/v1/hd/master.m3u8'
    const second = '/api/media/stores/media/recordings/42/hls/v2/hd/master.m3u8'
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
      mode: 'recording-hls' as const,
      site: 'default',
      recordingId: 42,
      recordingDurationMs: 60_000,
      recordingSeekTilesUrl: '/api/media/recordings/42/seek-tiles?fixture=1',
      onRecordingPlaybackError,
    }
    const { rerender } = render(<LivePlayer {...props} recordingHlsUrl={first} recordingHlsStartSeconds={0} />)
    const video = screen.getByLabelText('録画映像') as HTMLVideoElement
    Object.defineProperty(video, 'currentTime', {
      configurable: true,
      get: () => currentTime,
      set: (value: number) => { currentTime = value },
    })
    Object.defineProperty(video, 'paused', { configurable: true, get: () => paused })
    Object.defineProperty(video, 'play', { configurable: true, value: play })
    await waitFor(() => expect(mockHls.instances[0]?.loadSource).toHaveBeenCalledWith(first))

    fireEvent(video, new Event('canplay'))
    currentTime = 9.8
    paused = false
    fireEvent.playing(video)
    const onError = hlsErrorListener(mockHls.instances[0]!)
    onError(Events.ERROR, expiredHlsError())
    onError(Events.ERROR, expiredHlsError())

    expect(onRecordingPlaybackError).toHaveBeenCalledTimes(1)
    expect(onRecordingPlaybackError).toHaveBeenCalledWith(9.8, true, true)
    resolveRecovery!(true)
    rerender(<LivePlayer {...props} recordingHlsUrl={second} recordingHlsStartSeconds={9.8} />)
    await waitFor(() => expect(mockHls.instances[1]?.loadSource).toHaveBeenCalledWith(second))
    expect(mockHls.args[1]).toEqual([{ startPosition: 9.8 }])
    fireEvent(video, new Event('canplay'))
    await waitFor(() => expect(play).toHaveBeenCalledOnce())
    expect(paused).toBe(false)
  })

  it('does not stop recording HLS playback for a non-fatal error that is not a 410', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(okPlaylist()))
    const url = '/api/media/stores/media/recordings/42/hls/v1/hd/master.m3u8'
    const onRecordingPlaybackError = vi.fn((_positionSeconds: number | undefined, _wasPlaying: boolean) => false)
    render(
      <LivePlayer
        mode="recording-hls"
        site="default"
        recordingId={42}
        recordingDurationMs={60_000}
        recordingHlsUrl={url}
        recordingHlsStartSeconds={0}
        recordingSeekTilesUrl="/api/media/recordings/42/seek-tiles?fixture=1"
        onRecordingPlaybackError={onRecordingPlaybackError}
      />,
    )
    await waitFor(() => expect(mockHls.instances).toHaveLength(1))
    expect(mockHls.instances[0]?.loadSource).toHaveBeenCalledWith(url)

    const error: ErrorData = {
      type: ErrorTypes.NETWORK_ERROR,
      details: ErrorDetails.FRAG_LOAD_ERROR,
      error: new Error('segment load failed'),
      fatal: false,
      response: { url: '/api/media/stores/media/recordings/42/hls/v1/hd/video/0.ts', code: 503 },
    }
    hlsErrorListener(mockHls.instances[0]!)(Events.ERROR, error)

    expect(mockHls.instances[0]!.destroy).not.toHaveBeenCalled()
    expect(onRecordingPlaybackError).not.toHaveBeenCalled()
  })

  it('does not destroy live playback for a non-fatal error that is not a recording HLS 410', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(okPlaylist()))
    const url = livePlaylistURL('default', 1, 2)
    render(<LivePlayer mode="live" site="default" networkId={1} serviceId={2} />)
    await waitFor(() => expect(mockHls.instances[0]?.loadSource).toHaveBeenCalledWith(url))

    const error: ErrorData = {
      type: ErrorTypes.NETWORK_ERROR,
      details: ErrorDetails.LEVEL_LOAD_ERROR,
      error: new Error('live playlist expired'),
      fatal: false,
      response: { url, code: 410 },
    }
    hlsErrorListener(mockHls.instances[0]!)(Events.ERROR, error)

    expect(mockHls.instances[0]!.destroy).not.toHaveBeenCalled()
  })

  it('StrictMode の probe は初回 cleanup で abort され、active HLS は cleanup で一度だけ破棄する', async () => {
    const signals: AbortSignal[] = []
    const fetchMock = vi.fn().mockImplementation((_url: string, init: RequestInit) => {
      signals.push(init.signal as AbortSignal)
      return Promise.resolve(okPlaylist())
    })
    vi.stubGlobal('fetch', fetchMock)
    const props = {
      mode: 'recording-hls' as const,
      site: 'default',
      recordingId: 42,
      recordingDurationMs: 60_000,
      recordingHlsUrl: '/api/media/stores/media/recordings/42/hls/v1/hd/master.m3u8',
      recordingHlsStartSeconds: 0,
      recordingSeekTilesUrl: '/api/media/recordings/42/seek-tiles?fixture=1',
    }

    const { unmount } = render(<StrictMode><LivePlayer {...props} /></StrictMode>)
    await waitFor(() => expect(mockHls.instances).toHaveLength(1))
    await waitFor(() => expect(mockHls.instances[0]?.loadSource).toHaveBeenCalledWith(props.recordingHlsUrl))

    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(signals).toHaveLength(2)
    expect(signals[0]?.aborted).toBe(true)
    expect(signals[1]?.aborted).toBe(false)
    unmount()
    expect(mockHls.instances[0]?.destroy).toHaveBeenCalledOnce()
  })

  it('診断 callback が無くても session cleanup は HLS の interval を clear する', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(okPlaylist()))
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval')
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval')
    const { unmount } = render(
      <LivePlayer mode="live" site="default" networkId={1} serviceId={2} />,
    )
    const url = livePlaylistURL('default', 1, 2)
    await waitFor(() => expect(mockHls.instances[0]?.loadSource).toHaveBeenCalledWith(url))

    const intervalIndex = setIntervalSpy.mock.calls.findIndex(([, delay]) => delay === 1_000)
    expect(intervalIndex).toBeGreaterThanOrEqual(0)
    const ownedInterval = setIntervalSpy.mock.results[intervalIndex]?.value
    unmount()
    expect(clearIntervalSpy).toHaveBeenCalledWith(ownedInterval)
  })

  it('fatal teardown 後に遅れて届いた LEVEL_LOADED は録画位置を確定しない', async () => {
    const fetchMock = vi.fn().mockResolvedValue(okPlaylist())
    vi.stubGlobal('fetch', fetchMock)
    const sessionKey = 'recording-session-1'
    const markFinalized = vi.fn()
    const position = {
      isCurrent: vi.fn(() => true),
      markMetadataLoaded: vi.fn(),
      settleResumePosition: vi.fn(() => null),
      readRecoveryPosition: vi.fn(() => undefined),
      markFinalized,
      markReportingBlocked: vi.fn(),
    } as unknown as ReturnType<typeof usePlaybackPosition>
    const recovery = {
      isCurrent: vi.fn(() => true),
      handoffRecordingError: vi.fn(() => false),
      clearResumePending: vi.fn(),
      consumeResumeOnCanPlay: vi.fn(() => false),
      isResumePending: vi.fn(() => false),
      observePlaybackStall: vi.fn(() => false),
      notifyPlaybackStall: vi.fn(() => false),
      resetStallObservation: vi.fn(),
    } as unknown as ReturnType<typeof usePlaybackRecovery>
    const strategy = playbackStrategy({ mode: 'recording-hls', recordingDurationMs: 60_000 })
    const recordingSession = {
      positionSession: {
        id: 1,
        key: sessionKey,
        recordingIdentity: '["recording-hls","default",42]',
        recordingId: 42,
        isRecordingHLS: true,
        startAt: null,
      },
      resumePlayback: false,
      preservedSubtitles: null,
    }
    const Harness = () => {
      const videoRef = useRef<HTMLVideoElement>(null)
      useHlsSession({
        sessionKey,
        mode: 'recording-hls',
        url: '/api/media/stores/media/recordings/42/hls/v1/hd/master.m3u8',
        recordingId: 42,
        videoRef,
        position,
        recovery,
        classifyLoadError: classifyLiveLoadError,
        errorMessages: strategy.errorMessages,
        audioTrackIndex: 0,
        onSessionStart: () => recordingSession,
        onSessionEnd: () => {},
        onPositionSettled: () => {},
        setMediaPlaying: () => {},
      })
      return <video ref={videoRef} />
    }

    render(<Harness />)
    const url = '/api/media/stores/media/recordings/42/hls/v1/hd/master.m3u8'
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(url, expect.any(Object)))
    await waitFor(() => expect(mockHls.instances).toHaveLength(1))
    expect(mockHls.instances[0]?.loadSource).toHaveBeenCalledWith(url)
    const hls = mockHls.instances[0]!
    const levelLoaded = hlsLevelLoadedListener(hls)
    const levelLoadedData = { details: { live: false } } as LevelLoadedData
    await act(async () => { levelLoaded(Events.LEVEL_LOADED, levelLoadedData) })
    expect(markFinalized).toHaveBeenCalledOnce()
    markFinalized.mockClear()

    const fatalError: ErrorData = {
      type: ErrorTypes.NETWORK_ERROR,
      details: ErrorDetails.FRAG_LOAD_ERROR,
      error: new Error('recording playback failed'),
      fatal: true,
      response: { url, code: 500 },
    }
    await act(async () => {
      hlsErrorListener(hls)(Events.ERROR, fatalError)
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(hls.destroy).toHaveBeenCalledOnce()
    expect(position.markReportingBlocked).toHaveBeenCalledOnce()

    await act(async () => {
      levelLoaded(Events.LEVEL_LOADED, levelLoadedData)
    })
    expect(markFinalized).not.toHaveBeenCalled()
  })

  it('old session の play() 拒否は新しい録画の再生状態を止めない', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(okPlaylist()))
    const props = {
      mode: 'recording-hls' as const,
      site: 'default',
      recordingDurationMs: 60_000,
      recordingSeekTilesUrl: '/api/media/recordings/42/seek-tiles?fixture=1',
    }
    const first = '/api/media/stores/media/recordings/42/hls/v1/hd/master.m3u8'
    const second = '/api/media/stores/media/recordings/42/hls/v2/hd/master.m3u8'
    const third = '/api/media/stores/media/recordings/43/hls/v1/hd/master.m3u8'
    let currentTime = 0
    let paused = true
    let rejectOldResume: ((reason?: unknown) => void) | undefined
    const play = vi.fn(() => new Promise<void>((_resolve, reject) => { rejectOldResume = reject }))
    const { rerender } = render(
      <LivePlayer {...props} recordingId={42} recordingHlsUrl={first} recordingHlsStartSeconds={0} />,
    )
    const video = screen.getByLabelText('録画映像') as HTMLVideoElement
    Object.defineProperty(video, 'currentTime', {
      configurable: true,
      get: () => currentTime,
      set: (value: number) => { currentTime = value },
    })
    Object.defineProperty(video, 'paused', { configurable: true, get: () => paused })
    Object.defineProperty(video, 'play', { configurable: true, value: play })
    await waitFor(() => expect(mockHls.instances[0]?.loadSource).toHaveBeenCalledWith(first))

    fireEvent.play(video)
    paused = false
    fireEvent.playing(video)
    currentTime = 18.5
    rerender(<LivePlayer {...props} recordingId={42} recordingHlsUrl={second} recordingHlsStartSeconds={0} />)
    await waitFor(() => expect(mockHls.instances[1]?.loadSource).toHaveBeenCalledWith(second))

    paused = true
    fireEvent(video, new Event('canplay'))
    await waitFor(() => expect(play).toHaveBeenCalledOnce())
    expect(rejectOldResume).toBeDefined()

    rerender(<LivePlayer {...props} recordingId={43} recordingHlsUrl={third} recordingHlsStartSeconds={0} />)
    await waitFor(() => expect(mockHls.instances[2]?.loadSource).toHaveBeenCalledWith(third))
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
  const url = '/api/media/stores/media/recordings/42/hls/v3/hd/master.m3u8'
  const rect600 = () => ({ x: 0, y: 0, left: 0, top: 0, right: 600, bottom: 24, width: 600, height: 24, toJSON: () => ({}) })

  async function renderLiveRecording(
    extra: {
      startSeconds?: number
      onReturnLive?: () => void
      onRecordingPlaybackError?: (positionSeconds: number | undefined, wasPlaying: boolean) => boolean
    } = {},
  ) {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(okPlaylist()))
    render(
      <LivePlayer
        mode="recording-hls"
        site="default"
        recordingId={42}
        recordingDurationMs={1_500_000}
        recordingHlsUrl={url}
        recordingHlsStartSeconds={extra.startSeconds ?? 0}
        recordingSeekTilesUrl="/api/media/recordings/42/seek-tiles?fixture=1"
        liveRecording={liveRecording}
        onReturnLive={extra.onReturnLive}
        onRecordingPlaybackError={extra.onRecordingPlaybackError}
      />,
    )
    await waitFor(() => expect(mockHls.instances[0]?.loadSource).toHaveBeenCalledWith(url))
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

    hlsErrorListener(mockHls.instances[0]!)(Events.ERROR, expiredHlsError())
    await waitFor(() => expect(onRecordingPlaybackError).toHaveBeenCalledOnce())
    expect(onRecordingPlaybackError.mock.calls[0]?.[0]).toBeUndefined()
  })

  it('ライブの再生は録画の位置を確定しない。ライブから録画 HLS へ切り替えて停止のまま世代切れしても、位置を回復に渡さない', async () => {
    vi.stubGlobal('fetch', vi.fn().mockImplementation(() => Promise.resolve(okPlaylist())))
    const onRecordingPlaybackError = vi.fn((_positionSeconds: number | undefined, _wasPlaying: boolean) => true)
    const { rerender } = render(<LivePlayer mode="live" site="default" networkId={1} serviceId={2} />)
    await waitFor(() => expect(mockHls.instances[0]?.loadSource).toHaveBeenCalledWith(livePlaylistURL('default', 1, 2)))
    fireEvent.playing(document.querySelector('video')!)

    rerender(
      <LivePlayer
        mode="recording-hls"
        site="default"
        recordingId={42}
        recordingDurationMs={1_500_000}
        recordingHlsUrl={url}
        recordingHlsStartSeconds={0}
        recordingSeekTilesUrl="/api/media/recordings/42/seek-tiles?fixture=1"
        liveRecording={liveRecording}
        onRecordingPlaybackError={onRecordingPlaybackError}
      />,
    )
    await waitFor(() => expect(mockHls.instances[1]?.loadSource).toHaveBeenCalledWith(url))
    fireEvent.canPlay(document.querySelector('video')!)

    hlsErrorListener(mockHls.instances[1]!)(Events.ERROR, expiredHlsError())
    await waitFor(() => expect(onRecordingPlaybackError).toHaveBeenCalledOnce())
    expect(onRecordingPlaybackError.mock.calls[0]?.[0]).toBeUndefined()
  })

  it('録画 A で再生した印を、別の録画 B への切替に引き継がない', async () => {
    vi.stubGlobal('fetch', vi.fn().mockImplementation(() => Promise.resolve(okPlaylist())))
    const onRecordingPlaybackError = vi.fn((_positionSeconds: number | undefined, _wasPlaying: boolean) => true)
    const urlB = '/api/media/stores/media/recordings/43/hls/v3/hd/master.m3u8'
    const propsFor = (recordingId: number, hlsUrl: string) => ({
      mode: 'recording-hls' as const,
      site: 'default',
      recordingId,
      recordingDurationMs: 1_500_000,
      recordingHlsUrl: hlsUrl,
      recordingHlsStartSeconds: 0,
      recordingSeekTilesUrl: '/api/media/recordings/42/seek-tiles?fixture=1',
      liveRecording,
      onRecordingPlaybackError,
    })
    const { rerender } = render(<LivePlayer {...propsFor(42, url)} />)
    await waitFor(() => expect(mockHls.instances[0]?.loadSource).toHaveBeenCalledWith(url))
    const videoA = document.querySelector('video')!
    fireEvent.canPlay(videoA)
    fireEvent.playing(videoA) // 録画 A で再生を始めた

    rerender(<LivePlayer {...propsFor(43, urlB)} />)
    await waitFor(() => expect(mockHls.instances[1]?.loadSource).toHaveBeenCalledWith(urlB))
    fireEvent.canPlay(document.querySelector('video')!)

    hlsErrorListener(mockHls.instances[1]!)(Events.ERROR, expiredHlsError())
    await waitFor(() => expect(onRecordingPlaybackError).toHaveBeenCalledOnce())
    expect(onRecordingPlaybackError.mock.calls[0]?.[0]).toBeUndefined()
  })

  it('ライブで再生した後に録画 HLS へ切り替えて停止のままシークしても、世代切れの回復にそのシーク位置を渡す', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(okPlaylist()))
    const onRecordingPlaybackError = vi.fn((_positionSeconds: number | undefined, _wasPlaying: boolean) => true)
    const { rerender } = render(<LivePlayer mode="live" site="default" networkId={1} serviceId={2} />)
    await waitFor(() => expect(mockHls.instances[0]?.loadSource).toHaveBeenCalledWith(livePlaylistURL('default', 1, 2)))
    fireEvent.playing(document.querySelector('video')!)

    rerender(
      <LivePlayer
        mode="recording-hls"
        site="default"
        recordingId={42}
        recordingDurationMs={1_500_000}
        recordingHlsUrl={url}
        recordingHlsStartSeconds={0}
        recordingSeekTilesUrl="/api/media/recordings/42/seek-tiles?fixture=1"
        liveRecording={liveRecording}
        onRecordingPlaybackError={onRecordingPlaybackError}
      />,
    )
    await waitFor(() => expect(mockHls.instances[1]?.loadSource).toHaveBeenCalledWith(url))
    const video = document.querySelector('video')!
    const slider = screen.getByRole('slider', { name: 'シークバー' })
    Object.defineProperty(slider, 'getBoundingClientRect', { value: rect600 })
    seekable(video, 1500)
    fireEvent.canPlay(video)

    dragTo(slider, 350) // 軸 2100 秒 = 録画先頭から 900 秒。再生はしない
    expect(video.currentTime).toBe(900)
    expect(video.paused).toBe(true)

    hlsErrorListener(mockHls.instances[1]!)(Events.ERROR, expiredHlsError())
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

    hlsErrorListener(mockHls.instances[0]!)(Events.ERROR, expiredHlsError())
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
    expect(screen.queryByText('● 録画 HLS')).not.toBeInTheDocument()
  })
})

describe('LivePlayer / 録画 HLS のチャプター編集中の境界再生', () => {
  const chapterEditProps = {
    mode: 'recording-hls' as const,
    site: 'default',
    recordingId: 42,
    recordingDurationMs: 120_000,
    recordingHlsStartSeconds: 0,
    recordingSeekTilesUrl: '/api/media/recordings/42/seek-tiles?fixture=1',
    chapters: [{ startMs: 10_000, endMs: 20_000, label: 'CM', cut: true }],
    chapterVersion: 'v1',
    chapterEditing: true,
    onSaveChapters: () => Promise.resolve(),
    onResetChapters: () => {},
  }

  // 編集画面の動的 import と、最初の master の読み込みが済むまで実時計で待つ。
  async function renderEditingRecording(url: string) {
    const view = render(<LivePlayer {...chapterEditProps} recordingHlsUrl={url} />)
    await act(async () => {
      await import('@/components/recording-chapter-editor')
      await vi.dynamicImportSettled()
    })
    await view.findByTestId('chapter-span-list')
    await waitFor(() => expect(mockHls.instances[0]?.loadSource).toHaveBeenCalledWith(url))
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
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(okPlaylist()))
    const url = '/api/media/stores/media/recordings/42/hls/v1/hd/master.m3u8'
    await renderEditingRecording(url)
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

  it('画質切替の読み込み待ちの間に保険タイマーが止めると、遅れた canplay で再生を再開しない', async () => {
    const first = '/api/media/stores/media/recordings/42/hls/v1/hd/master.m3u8'
    const second = '/api/media/stores/media/recordings/42/hls/v1/sd/master.m3u8'
    let resolveSecond: (response: Response) => void = () => {}
    const fetchMock = vi.fn((requested: string) => requested === second
      ? new Promise<Response>((resolve) => { resolveSecond = resolve })
      : Promise.resolve(okPlaylist()))
    vi.stubGlobal('fetch', fetchMock)
    const { rerender } = await renderEditingRecording(first)
    const video = screen.getByLabelText('録画映像') as HTMLVideoElement
    const { pause, play } = controlVideo(video)
    vi.useFakeTimers()

    fireEvent.click(screen.getByRole('button', { name: /前後3秒を再生/ }))
    fireEvent.playing(video)
    // 「やめる → 画質 sd」に相当する。2 本目の master は読み込みが返らないまま。
    rerender(<LivePlayer {...chapterEditProps} chapterEditing={false} recordingHlsUrl={second} />)
    await vi.advanceTimersByTimeAsync(0)
    expect(fetchMock).toHaveBeenCalledWith(second, expect.any(Object))

    await vi.advanceTimersByTimeAsync(10_000)
    expect(pause).toHaveBeenCalledOnce()

    resolveSecond(okPlaylist())
    vi.useRealTimers()
    await waitFor(() => expect(mockHls.instances[1]?.loadSource).toHaveBeenCalledWith(second))
    fireEvent(video, new Event('canplay'))
    expect(play).toHaveBeenCalledOnce()
  })
})
