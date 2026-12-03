import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi, type Mock } from 'vitest'

import { createDeinterlacer } from '@/lib/deinterlace'
import { LivePlayer } from '@/components/live-player'
import { liveStreamURL } from '@/lib/live'
import type { LiveRecordingSource } from '@/lib/playback-timeline'

type FakeTsPlayer = {
  video: HTMLVideoElement
  follow: boolean
  audio: unknown
  load: Mock<(url: string) => Promise<void>>
  destroy: Mock<() => void>
  selectAudio: Mock<(pid: number) => void>
  selectDualMono: Mock<(sub: boolean) => void>
  options: { openGopRecovery?: string; follow?: boolean }
  emit: (type: string, detail: unknown) => void
}

const mockTs = vi.hoisted(() => ({
  instances: [] as FakeTsPlayer[],
}))

// TS 再生の player を偽物にする。映像は描かない（jsdom は MSE を持たない）。
// 録画の世代切れや 503 は、`error` イベントを emit で送って再現する。
vi.mock('@mpeg2toh264/player', () => {
  class FakeMpeg2TsPlayer extends EventTarget {
    readonly video: HTMLVideoElement
    follow: boolean
    audio: unknown = null
    readonly options: { openGopRecovery?: string; follow?: boolean }
    readonly load = vi.fn(async (_url: string) => {})
    readonly destroy = vi.fn()
    readonly stop = vi.fn()
    readonly selectAudio = vi.fn((_pid: number) => {})
    readonly selectDualMono = vi.fn((_sub: boolean) => {})

    constructor(video: HTMLVideoElement, options: { openGopRecovery?: string; follow?: boolean } = {}) {
      super()
      this.video = video
      this.options = options
      this.follow = options.follow ?? false
      mockTs.instances.push(this as unknown as FakeTsPlayer)
    }

    emit(type: string, detail: unknown): void {
      this.dispatchEvent(new CustomEvent(type, { detail }))
    }
  }
  return { Mpeg2TsPlayer: FakeMpeg2TsPlayer }
})

// 録画の世代切れ（410）と上限（503）は、load の失敗と同じく HTTP ステータス付きの error で届く。
const expiredTsError = { error: new Error('HTTP 410 Gone') }

afterEach(() => {
  vi.restoreAllMocks()
  mockTs.instances.length = 0
})

const recordingProps = {
  mode: 'recording-hls' as const,
  site: 'default',
  recordingId: 42,
  recordingDurationMs: 1_500_000,
  recordingHlsUrl: '/api/media/stores/media/recordings/42/ts/v3',
  recordingHlsStartSeconds: 0,
  recordingSeekTilesUrl: '/api/media/recordings/42/seek-tiles?fixture=1',
}

describe('LivePlayer / TS 再生', () => {
  it('ライブは liveStreamURL を 1 本だけ load し、生成時に follow と GOP 回復を渡す', async () => {
    render(<LivePlayer mode="live" site="default" networkId={1} serviceId={2} />)
    await waitFor(() => expect(mockTs.instances[0]?.load).toHaveBeenCalledWith(liveStreamURL('default', 1, 2)))
    expect(mockTs.instances).toHaveLength(1)
    expect(mockTs.instances[0]?.options).toEqual({
      openGopRecovery: 'recovery-point',
      follow: true,
      deinterlace: true,
      deinterlacer: createDeinterlacer,
    })
  })

  it('録画は media.playbackUrl を load し、follow は inputGrowing に従う', async () => {
    render(<LivePlayer {...recordingProps} inputGrowing />)
    await waitFor(() => expect(mockTs.instances[0]?.load).toHaveBeenCalledWith(recordingProps.recordingHlsUrl))
    expect(mockTs.instances[0]?.options.follow).toBe(true)
  })

  it('inputGrowing が変わっても player を作り直さず、follow へ代入するだけ', async () => {
    const { rerender } = render(<LivePlayer {...recordingProps} inputGrowing />)
    await waitFor(() => expect(mockTs.instances[0]?.load).toHaveBeenCalledOnce())

    rerender(<LivePlayer {...recordingProps} inputGrowing={false} />)
    await waitFor(() => expect(mockTs.instances[0]?.follow).toBe(false))
    expect(mockTs.instances).toHaveLength(1)
    expect(mockTs.instances[0]?.destroy).not.toHaveBeenCalled()
  })

  it('アンマウントすると player を destroy し、計器へ null を届ける', async () => {
    const onDiagnostics = vi.fn()
    const { unmount } = render(<LivePlayer mode="live" site="default" networkId={1} serviceId={2} onDiagnostics={onDiagnostics} />)
    await waitFor(() => expect(mockTs.instances[0]?.load).toHaveBeenCalledOnce())

    unmount()
    expect(mockTs.instances[0]?.destroy).toHaveBeenCalledOnce()
    expect(onDiagnostics).toHaveBeenLastCalledWith(null)
  })

  it('error イベントの HTTP 503 は同時視聴上限の表示になる', async () => {
    render(<LivePlayer mode="live" site="default" networkId={1} serviceId={2} />)
    await waitFor(() => expect(mockTs.instances[0]?.load).toHaveBeenCalledOnce())

    act(() => {
      mockTs.instances[0]!.emit('error', { error: new Error('HTTP 503 Service Unavailable') })
    })
    expect(await screen.findByText('いま視聴できません（チューナー不足または同時視聴数の上限）。')).toBeInTheDocument()
  })

  it('副音声は、二重音声なら selectDualMono(true) に写る', async () => {
    render(<LivePlayer mode="live" site="default" networkId={1} serviceId={2} audio="sub" />)
    await waitFor(() => expect(mockTs.instances[0]?.load).toHaveBeenCalledOnce())

    act(() => {
      const player = mockTs.instances[0]!
      player.audio = { available: [{ pid: 0x111 }], current: 0x111, dualMono: true, dualMonoSub: false }
      player.emit('audio', player.audio)
    })
    expect(mockTs.instances[0]?.selectDualMono).toHaveBeenLastCalledWith(true)
  })

  it('副音声は、二重音声でなければ 2 本目の pid に写る', async () => {
    render(<LivePlayer mode="live" site="default" networkId={1} serviceId={2} audio="sub" />)
    await waitFor(() => expect(mockTs.instances[0]?.load).toHaveBeenCalledOnce())

    act(() => {
      const player = mockTs.instances[0]!
      player.audio = { available: [{ pid: 0x111 }, { pid: 0x112 }], current: 0x111, dualMono: false, dualMonoSub: false }
      player.emit('audio', player.audio)
    })
    expect(mockTs.instances[0]?.selectAudio).toHaveBeenLastCalledWith(0x112)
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
    await waitFor(() => expect(mockTs.instances[0]?.load).toHaveBeenCalledWith(url))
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

    mockTs.instances[0]!.emit('error', expiredTsError)
    await waitFor(() => expect(onRecordingPlaybackError).toHaveBeenCalledOnce())
    expect(onRecordingPlaybackError.mock.calls[0]?.[0]).toBeUndefined()
  })

  it('ライブの再生は録画の位置を確定しない。ライブから録画 TS へ切り替えて停止のまま世代切れしても、位置を回復に渡さない', async () => {
    const onRecordingPlaybackError = vi.fn((_positionSeconds: number | undefined, _wasPlaying: boolean) => true)
    const { rerender } = render(<LivePlayer mode="live" site="default" networkId={1} serviceId={2} />)
    await waitFor(() => expect(mockTs.instances[0]?.load).toHaveBeenCalledWith(liveStreamURL('default', 1, 2)))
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
    await waitFor(() => expect(mockTs.instances[1]?.load).toHaveBeenCalledWith(url))
    fireEvent.canPlay(document.querySelector('video')!)

    mockTs.instances[1]!.emit('error', expiredTsError)
    await waitFor(() => expect(onRecordingPlaybackError).toHaveBeenCalledOnce())
    expect(onRecordingPlaybackError.mock.calls[0]?.[0]).toBeUndefined()
  })

  it('録画 A で再生した印を、別の録画 B への切替に引き継がない', async () => {
    const onRecordingPlaybackError = vi.fn((_positionSeconds: number | undefined, _wasPlaying: boolean) => true)
    const urlB = '/api/media/stores/media/recordings/43/ts/v3'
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
    await waitFor(() => expect(mockTs.instances[0]?.load).toHaveBeenCalledWith(url))
    const videoA = document.querySelector('video')!
    fireEvent.canPlay(videoA)
    fireEvent.playing(videoA) // 録画 A で再生を始めた

    rerender(<LivePlayer {...propsFor(43, urlB)} />)
    await waitFor(() => expect(mockTs.instances[1]?.load).toHaveBeenCalledWith(urlB))
    fireEvent.canPlay(document.querySelector('video')!)

    mockTs.instances[1]!.emit('error', expiredTsError)
    await waitFor(() => expect(onRecordingPlaybackError).toHaveBeenCalledOnce())
    expect(onRecordingPlaybackError.mock.calls[0]?.[0]).toBeUndefined()
  })

  it('ライブで再生した後に録画 TS へ切り替えて停止のままシークしても、世代切れの回復にそのシーク位置を渡す', async () => {
    const onRecordingPlaybackError = vi.fn((_positionSeconds: number | undefined, _wasPlaying: boolean) => true)
    const { rerender } = render(<LivePlayer mode="live" site="default" networkId={1} serviceId={2} />)
    await waitFor(() => expect(mockTs.instances[0]?.load).toHaveBeenCalledWith(liveStreamURL('default', 1, 2)))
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
    await waitFor(() => expect(mockTs.instances[1]?.load).toHaveBeenCalledWith(url))
    const video = document.querySelector('video')!
    const slider = screen.getByRole('slider', { name: 'シークバー' })
    Object.defineProperty(slider, 'getBoundingClientRect', { value: rect600 })
    seekable(video, 1500)
    fireEvent.canPlay(video)

    dragTo(slider, 350) // 軸 2100 秒 = 録画先頭から 900 秒。再生はしない
    expect(video.currentTime).toBe(900)
    expect(video.paused).toBe(true)

    mockTs.instances[1]!.emit('error', expiredTsError)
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

    mockTs.instances[0]!.emit('error', expiredTsError)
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
    expect(screen.queryByText('● 録画 TS')).not.toBeInTheDocument()
  })
})
