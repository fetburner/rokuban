import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import type { AudioTracks, Mpeg2TsPlayer, Mpeg2TsPlayerOptions } from '@mpeg2toh264/player'
import { createDeinterlacer } from '@/lib/deinterlace'
import type { LiveAudioChoice, LiveDiagnostics, LiveLoadError, LiveLoadErrorClassifier, LiveLoadErrorInput } from '@/lib/live'
import type { PlaybackMode } from '@/lib/playback-mode'
import type { PlaybackPositionSession } from '@/lib/use-playback-position'
import type { usePlaybackPosition } from '@/lib/use-playback-position'
import type { usePlaybackRecovery } from '@/lib/use-playback-recovery'

type PlaybackPositionController = ReturnType<typeof usePlaybackPosition>
type PlaybackRecoveryController = ReturnType<typeof usePlaybackRecovery>

/** TsPlayerLike は useTsSession が使う Mpeg2TsPlayer の面。テストは偽の player で差し替える。 */
export type TsPlayerLike = Pick<
  Mpeg2TsPlayer,
  'load' | 'stop' | 'destroy' | 'addEventListener' | 'follow' | 'audio' | 'selectAudio' | 'selectDualMono'
>

/** TsPlayerFactory は player の生成。省略時は `@mpeg2toh264/player` の Mpeg2TsPlayer を動的 import して作る。 */
export type TsPlayerFactory = (video: HTMLVideoElement, options: Mpeg2TsPlayerOptions) => TsPlayerLike

type TsSessionRuntime = {
  positionSession: PlaybackPositionSession
  resumePlayback: boolean
}

/**
 * loadErrorInputFrom は player のエラーメッセージから HTTP ステータスを取り出す。
 * 取れなければ network 扱い（デコード失敗などもここに入る）。
 */
export function loadErrorInputFrom(message: string | undefined): LiveLoadErrorInput {
  const match = /HTTP (\d{3})/.exec(message ?? '')
  return match ? { kind: 'http', status: Number(match[1]), body: '' } : { kind: 'network' }
}

/**
 * applyTsAudio は音声の選択を player に写す。標準と主は最初の音声、副は二重音声なら
 * 副の側、そうでなければ 2 本目の音声。音声の情報は `audio` イベントで後から届くので、
 * 届くたびに呼び直す。
 */
export function applyTsAudio(
  player: Pick<TsPlayerLike, 'audio' | 'selectAudio' | 'selectDualMono'>,
  choice: LiveAudioChoice | undefined,
): void {
  const info: AudioTracks | null = player.audio
  if (!info) return
  if (info.dualMono) {
    player.selectDualMono(choice === 'sub')
    return
  }
  const [main, sub] = info.available
  if (!main || !sub) return
  player.selectAudio(choice === 'sub' ? sub.pid : main.pid)
}

/**
 * readTsDiagnostics は現在位置より先に溜まっている秒数を計器の値にする。
 * 遅延は TS 再生では測らない（放送からの遅れを持たない）ので null。
 */
export function readTsDiagnostics(video: Pick<HTMLVideoElement, 'currentTime' | 'buffered'>): LiveDiagnostics {
  const { buffered, currentTime } = video
  for (let i = 0; i < buffered.length; i++) {
    const start = buffered.start(i)
    const end = buffered.end(i)
    if (start <= currentTime && currentTime <= end) {
      return { latencySec: null, bufferSec: Math.max(0, end - currentTime) }
    }
  }
  return { latencySec: null, bufferSec: 0 }
}

async function createDefaultPlayer(video: HTMLVideoElement, options: Mpeg2TsPlayerOptions): Promise<TsPlayerLike> {
  const { Mpeg2TsPlayer: Player } = await import('@mpeg2toh264/player')
  return new Player(video, options)
}

/**
 * useTsSession は TS 再生の player の生存期間（生成・load・音声・follow・破棄）を所有する。
 *
 * 引数と戻り値（`error` / `loading`）は旧 HLS 版と同じ。follow は player の生成時に
 * 渡し、その後の変化は代入だけで反映する（セッションを作り直さない）。
 */
export function useTsSession(options: {
  sessionKey: string
  mode: PlaybackMode
  url: string
  recordingId?: number
  videoRef: RefObject<HTMLVideoElement | null>
  position: PlaybackPositionController
  recovery: PlaybackRecoveryController
  classifyLoadError: LiveLoadErrorClassifier
  audio: LiveAudioChoice | undefined
  /** 入力がまだ伸びる間 true（録画中、または ingest 待ち）。 */
  follow: boolean
  createPlayer?: TsPlayerFactory
  onDiagnostics?: (diagnostics: LiveDiagnostics | null) => void
  onSessionStart: (sessionKey: string) => TsSessionRuntime
  onSessionEnd: (session: TsSessionRuntime, video: HTMLVideoElement | null) => void
  onPositionSettled: (seconds: number) => void
  setMediaPlaying: (playing: boolean) => void
}) {
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<LiveLoadError | null>(null)
  const currentPlayerRef = useRef<TsPlayerLike | null>(null)
  const audioRef = useRef(options.audio)
  const followRef = useRef(options.follow)
  const seekableRef = useRef(false)
  const renderedSessionKeyRef = useRef(options.sessionKey)
  const { audio, follow, mode, position, recovery, sessionKey: renderedSessionKey, url, videoRef } = options

  useLayoutEffect(() => {
    renderedSessionKeyRef.current = renderedSessionKey
  }, [renderedSessionKey])

  const beginSession = useEffectEvent((sessionKey: string) => options.onSessionStart(sessionKey))
  const endSession = useEffectEvent((session: TsSessionRuntime, video: HTMLVideoElement | null) => {
    options.onSessionEnd(session, video)
  })
  const setMediaPlaying = useEffectEvent((playing: boolean) => options.setMediaPlaying(playing))
  const reportPositionSettled = useEffectEvent((seconds: number) => options.onPositionSettled(seconds))
  const reportDiagnostics = useEffectEvent((read?: () => LiveDiagnostics) => {
    if (options.onDiagnostics) options.onDiagnostics(read ? read() : null)
  })
  const classifyLoadError = useEffectEvent((result: LiveLoadErrorInput) => options.classifyLoadError(result))
  const finalizeSession = useEffectEvent((sessionKey: string) => position.markFinalized(sessionKey))
  const createPlayerNow = useEffectEvent((video: HTMLVideoElement, playerOptions: Mpeg2TsPlayerOptions) =>
    (options.createPlayer ?? createDefaultPlayer)(video, playerOptions))

  useEffect(() => {
    audioRef.current = audio
    const player = currentPlayerRef.current
    if (player) applyTsAudio(player, audio)
  }, [audio])

  useEffect(() => {
    followRef.current = follow
    const player = currentPlayerRef.current
    if (player) player.follow = follow
    // 入力の長さが分かってから止まったら、録画の終端として確定する。
    if (!follow && seekableRef.current) {
      const sessionKey = renderedSessionKeyRef.current
      if (recovery.isCurrent(sessionKey)) finalizeSession(sessionKey)
    }
  }, [follow, recovery])

  useEffect(() => {
    let cancelled = false
    // 切替の render 後から passive cleanup までの間も旧 listener を止める。
    const sessionKey = renderedSessionKey
    const video = videoRef.current
    const session = beginSession(sessionKey)
    const isRecordingTS = mode === 'recording-hls'
    let player: TsPlayerLike | null = null
    let playerDestroyed = false
    let fatalCompletionStarted = false
    let diagnosticsStopped = false
    let stopTicker: (() => void) | null = null
    const isCurrent = () =>
      !cancelled &&
      !playerDestroyed &&
      renderedSessionKeyRef.current === sessionKey &&
      recovery.isCurrent(sessionKey) &&
      position.isCurrent(session.positionSession)
    const teardown: Array<() => void> = []
    seekableRef.current = false

    // oxlint-disable-next-line react/set-state-in-effect -- each resource session starts a new loading state
    setLoading(true)
    setError(null)
    reportDiagnostics()

    const destroyPlayer = () => {
      if (!player || playerDestroyed) return
      playerDestroyed = true
      if (currentPlayerRef.current === player) currentPlayerRef.current = null
      player.destroy()
    }

    const stopDiagnostics = () => {
      if (diagnosticsStopped) return
      diagnosticsStopped = true
      reportDiagnostics()
    }

    const markLoaded = () => {
      if (isCurrent()) position.markMetadataLoaded(sessionKey)
    }
    // MEDIA_ERR_DECODE の後、要素は currentTime を 0 に戻す（readyState も 0）。error を受けた時点で
    // 読むと 0:00 から復帰してしまうので、readyState > 0 の間に観測した位置を覚えておく。
    let lastObservedSeconds: number | null = null
    if (video && isRecordingTS) {
      const observe = () => {
        if (isCurrent() && video.readyState > 0) lastObservedSeconds = video.currentTime
      }
      video.addEventListener('timeupdate', observe)
      video.addEventListener('seeking', observe)
      teardown.push(() => {
        video.removeEventListener('timeupdate', observe)
        video.removeEventListener('seeking', observe)
      })
    }
    if (video && isRecordingTS) {
      video.addEventListener('loadedmetadata', markLoaded, { once: true })
      teardown.push(() => video.removeEventListener('loadedmetadata', markLoaded))
    }

    if (video && session.positionSession.startAt !== null) {
      const startAt = session.positionSession.startAt
      const apply = () => {
        if (isCurrent() && Math.abs(video.currentTime - startAt) > 0.5) video.currentTime = startAt
      }
      const settle = () => {
        if (!isCurrent()) return
        const settledAt = position.settleResumePosition(sessionKey, video)
        if (settledAt === null) return
        reportPositionSettled(settledAt)
      }
      video.addEventListener('loadedmetadata', apply, { once: true })
      video.addEventListener('canplay', settle, { once: true })
      teardown.push(() => {
        video.removeEventListener('loadedmetadata', apply)
        video.removeEventListener('canplay', settle)
      })
    }

    async function handOffRecordingError(media: HTMLVideoElement | null): Promise<boolean> {
      if (!isRecordingTS || !isCurrent()) return false
      return await recovery.handoffRecordingError({
        key: sessionKey,
        recordingId: options.recordingId,
        sourceURL: url,
        media,
        positionSeconds: position.readRecoveryPosition(sessionKey, lastObservedSeconds ?? media?.currentTime ?? null),
        allowSameSourceRetry: true,
      })
    }

    // 失敗は一度だけ扱う（error イベントと load の reject が両方来うる）。
    const fail = (input: LiveLoadErrorInput) => {
      if (fatalCompletionStarted || !isCurrent()) return
      fatalCompletionStarted = true
      const finish = (handled: boolean) => {
        position.markReportingBlocked(sessionKey, video)
        destroyPlayer()
        stopTicker?.()
        if (handled) return
        if (!isRecordingTS) recovery.clearResumePending(sessionKey)
        if (isRecordingTS) setMediaPlaying(false)
        setError(classifyLoadError(input))
        setLoading(false)
      }
      void handOffRecordingError(video).then(finish, () => finish(false))
    }

    async function start() {
      if (!video || !isCurrent()) return

      if (session.resumePlayback) {
        const resume = () => {
          if (!isCurrent() || !recovery.consumeResumeOnCanPlay(sessionKey)) return
          void video.play().catch(() => {
            if (isCurrent() && isRecordingTS) setMediaPlaying(false)
          })
        }
        video.addEventListener('canplay', resume, { once: true })
        teardown.push(() => video.removeEventListener('canplay', resume))
      }

      const created = await createPlayerNow(video, {
        openGopRecovery: 'recovery-point',
        follow: followRef.current,
        // 放送の TS はインターレースのまま H.264 になるので、表示の前に解除する。
        deinterlace: true,
        deinterlacer: createDeinterlacer,
      })
      if (!isCurrent()) {
        created.destroy()
        return
      }
      player = created
      currentPlayerRef.current = created

      created.addEventListener('audio', () => {
        if (isCurrent()) applyTsAudio(created, audioRef.current)
      })
      created.addEventListener('seekable', () => {
        if (!isCurrent()) return
        seekableRef.current = true
        if (!followRef.current) finalizeSession(sessionKey)
      })
      created.addEventListener('error', (event) => {
        fail(loadErrorInputFrom(event.detail?.error?.message))
      })

      const tick = () => {
        if (!isCurrent()) return
        reportDiagnostics(() => readTsDiagnostics(video))
      }
      tick()
      const timer = setInterval(tick, 1000)
      stopTicker = () => {
        clearInterval(timer)
        stopDiagnostics()
      }
      teardown.push(() => stopTicker?.())

      try {
        await created.load(url)
      } catch (err) {
        // 中断（cleanup・destroy）で届いた reject は失敗ではない。
        if (!isCurrent() || (err instanceof DOMException && err.name === 'AbortError')) return
        fail(loadErrorInputFrom(err instanceof Error ? err.message : undefined))
        return
      }
      if (!isCurrent()) return
      applyTsAudio(created, audioRef.current)
      setLoading(false)
    }

    void start().catch((err: unknown) => {
      fail(loadErrorInputFrom(err instanceof Error ? err.message : undefined))
    })

    return () => {
      cancelled = true
      endSession(session, video)
      for (const fn of teardown) fn()
      destroyPlayer()
      if (video) {
        video.removeAttribute('src')
        video.load()
      }
    }
  }, [renderedSessionKey, url, mode, options.recordingId, videoRef, position, recovery])

  return { error, loading }
}
