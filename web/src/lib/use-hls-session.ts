import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import type { LiveDiagnostics, LiveLoadError, LiveLoadErrorClassifier } from '@/lib/live'
import { probeLivePlaylist } from '@/lib/live'
import type { PlaybackErrorMessages, PlaybackMode } from '@/lib/playback-mode'
import type { PlaybackPositionSession } from '@/lib/use-playback-position'
import type { usePlaybackPosition } from '@/lib/use-playback-position'
import type { usePlaybackRecovery } from '@/lib/use-playback-recovery'
import type { HlsLike } from '@/lib/hls-player'
import { applyHlsAudioTrack, readHlsDiagnostics } from '@/lib/hls-session-decisions'
import { shouldHandlePlaybackHlsError } from '@/lib/playback-recovery'

type PlaybackPositionController = ReturnType<typeof usePlaybackPosition>
type PlaybackRecoveryController = ReturnType<typeof usePlaybackRecovery>

type HlsSessionRuntime = {
  positionSession: PlaybackPositionSession
  resumePlayback: boolean
  preservedSubtitles: boolean | null
}

/** useHlsSession は probe、hls.js とその listener / timer の lifetime を所有する。 */
export function useHlsSession(options: {
  sessionKey: string
  mode: PlaybackMode
  url: string
  recordingId?: number
  videoRef: RefObject<HTMLVideoElement | null>
  position: PlaybackPositionController
  recovery: PlaybackRecoveryController
  classifyLoadError: LiveLoadErrorClassifier
  errorMessages: PlaybackErrorMessages
  audioTrackIndex: number
  onDiagnostics?: (diagnostics: LiveDiagnostics | null) => void
  onSessionStart: (sessionKey: string) => HlsSessionRuntime
  onSessionEnd: (session: HlsSessionRuntime, video: HTMLVideoElement | null) => void
  onPositionSettled: (seconds: number) => void
  setMediaPlaying: (playing: boolean) => void
}) {
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<LiveLoadError | null>(null)
  const currentHlsRef = useRef<HlsLike | null>(null)
  const audioTrackIndexRef = useRef(options.audioTrackIndex)
  const renderedSessionKeyRef = useRef(options.sessionKey)
  const { audioTrackIndex, mode, position, recovery, sessionKey: renderedSessionKey, url, videoRef } = options

  useLayoutEffect(() => {
    renderedSessionKeyRef.current = renderedSessionKey
  }, [renderedSessionKey])

  const beginSession = useEffectEvent((sessionKey: string) => options.onSessionStart(sessionKey))
  const endSession = useEffectEvent((session: HlsSessionRuntime, video: HTMLVideoElement | null) => {
    options.onSessionEnd(session, video)
  })
  const setMediaPlaying = useEffectEvent((playing: boolean) => options.setMediaPlaying(playing))
  const reportPositionSettled = useEffectEvent((seconds: number) => options.onPositionSettled(seconds))
  const reportDiagnostics = useEffectEvent((read?: () => LiveDiagnostics) => {
    if (options.onDiagnostics) options.onDiagnostics(read ? read() : null)
  })
  const classifyLoadError = useEffectEvent((result: Parameters<LiveLoadErrorClassifier>[0]) =>
    options.classifyLoadError(result))
  const errorMessages = useEffectEvent(() => options.errorMessages)

  useEffect(() => {
    audioTrackIndexRef.current = audioTrackIndex
    if (currentHlsRef.current) applyHlsAudioTrack(currentHlsRef.current, audioTrackIndex)
  }, [audioTrackIndex])

  const setSubtitleDisplay = useCallback((visible: boolean) => {
    if (currentHlsRef.current) currentHlsRef.current.subtitleDisplay = visible
  }, [])

  useEffect(() => {
    // 録画の hook と live の hook の片方は URL が空で呼ばれる。その側では session を始めない。
    // 始めると、一度きりの自動再生の予約を空の側が消費してしまう。
    if (url === '') return undefined
    let cancelled = false
    // 切替の render 後から passive cleanup までの間も旧 listener を止める。
    const sessionKey = renderedSessionKey
    const video = videoRef.current
    const session = beginSession(sessionKey)
    const isRecordingTS = mode === 'recording-ts'
    const isCurrent = () =>
      !cancelled &&
      !hlsDestroyed &&
      renderedSessionKeyRef.current === sessionKey &&
      recovery.isCurrent(sessionKey) &&
      position.isCurrent(session.positionSession)
    const teardown: Array<() => void> = []
    const controller = new AbortController()
    let hls: HlsLike | null = null
    let hlsDestroyed = false
    let fatalCompletionStarted = false
    let diagnosticsStopped = false

    // oxlint-disable-next-line react/set-state-in-effect -- each resource session starts a new loading state
    setLoading(true)
    setError(null)
    reportDiagnostics()

    const destroyHls = () => {
      if (!hls || hlsDestroyed) return
      hlsDestroyed = true
      if (currentHlsRef.current === hls) currentHlsRef.current = null
      hls.destroy()
    }

    const stopDiagnostics = () => {
      if (diagnosticsStopped) return
      diagnosticsStopped = true
      reportDiagnostics()
    }

    const markLoaded = () => {
      if (isCurrent()) position.markMetadataLoaded(sessionKey)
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

    let stopStallDiagnostics: (() => void) | null = null

    async function handOffRecordingError(media: HTMLVideoElement | null): Promise<boolean> {
      if (!isRecordingTS || !isCurrent()) return false
      const result = recovery.handoffRecordingError({
        key: sessionKey,
        recordingId: options.recordingId,
        sourceURL: url,
        media,
        positionSeconds: position.readRecoveryPosition(sessionKey, media?.currentTime ?? null),
        allowSameSourceRetry: true,
      })
      return await result
    }

    async function start() {
      let probe: Awaited<ReturnType<typeof probeLivePlaylist>>
      try {
        probe = await probeLivePlaylist(url, controller.signal, classifyLoadError)
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') return
        throw err
      }
      if (!isCurrent()) return
      if (!probe.ok) {
        const handedOff = await handOffRecordingError(video)
        if (!isCurrent() || handedOff) return
        if (!isRecordingTS) recovery.clearResumePending(sessionKey)
        if (isRecordingTS) setMediaPlaying(false)
        setError(probe.error)
        setLoading(false)
        return
      }
      if (!video || !isCurrent()) return

      const { default: Hls } = await import('hls.js')
      if (!isCurrent()) return
      if (!Hls.isSupported()) {
        setError({
          kind: 'other',
          status: 0,
          message: errorMessages().unsupported,
        })
        setLoading(false)
        return
      }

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

      hls = new Hls(isRecordingTS
        ? { startPosition: session.positionSession.startAt ?? 0 }
        : undefined)
      hls.subtitleDisplay = true
      if (session.preservedSubtitles !== null) {
        const visible = session.preservedSubtitles
        hls.on(Hls.Events.MANIFEST_PARSED, () => {
          if (isCurrent()) hls!.subtitleDisplay = visible
        })
      }
      hls.on(Hls.Events.AUDIO_TRACKS_UPDATED, () => {
        if (!isCurrent()) return
        applyHlsAudioTrack(hls!, audioTrackIndexRef.current)
      })
      currentHlsRef.current = hls

      const canDowngrade = !probe.bundlesProfiles && !isRecordingTS
      const tick = () => {
        if (!isCurrent()) return
        reportDiagnostics(() => readHlsDiagnostics(hls!))
        if (!canDowngrade) return
        const stalled = recovery.observePlaybackStall(sessionKey, {
          paused: video.paused && !recovery.isResumePending(sessionKey),
          hidden: document.hidden,
          currentTime: video.currentTime,
        }, Date.now())
        if (!stalled) return
        if (recovery.notifyPlaybackStall(sessionKey) === 'wait') {
          recovery.resetStallObservation(sessionKey)
        }
      }
      tick()
      const timer = setInterval(tick, 1000)
      stopStallDiagnostics = () => {
        clearInterval(timer)
        stopDiagnostics()
      }
      teardown.push(() => stopStallDiagnostics?.())

      if (isRecordingTS) {
        hls.on(Hls.Events.LEVEL_LOADED, (_event, data) => {
          if (isCurrent() && data.details?.live === false) position.markFinalized(sessionKey)
        })
      }

      hls.on(Hls.Events.ERROR, (_event, data) => {
        if (!isCurrent() || !shouldHandlePlaybackHlsError(mode, data.fatal, data.response?.code)) return
        if (fatalCompletionStarted) return
        const finishFatalError = (handled: boolean) => {
          if (fatalCompletionStarted || !isCurrent()) return
          fatalCompletionStarted = true
          position.markReportingBlocked(sessionKey, video)
          destroyHls()
          stopStallDiagnostics?.()
          if (handled) return
          setError({
            kind: 'other',
            status: 0,
            message: errorMessages().fatalTitle,
          })
        }
        const handedOff = handOffRecordingError(video)
        void handedOff.then(finishFatalError, () => finishFatalError(false))
      })

      if (!isCurrent()) return
      hls.loadSource(url)
      hls.attachMedia(video)
      setLoading(false)
    }

    void start()

    return () => {
      cancelled = true
      controller.abort()
      endSession(session, video)
      for (const fn of teardown) fn()
      destroyHls()
      if (video) {
        video.removeAttribute('src')
        video.load()
      }
    }
  }, [renderedSessionKey, url, mode, options.recordingId, videoRef, position, recovery])

  return { error, loading, setSubtitleDisplay }
}
