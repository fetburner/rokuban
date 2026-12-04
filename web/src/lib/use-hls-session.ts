import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import type { LiveDiagnostics, LiveLoadError, LiveLoadErrorClassifier } from '@/lib/live'
import { probeLivePlaylist } from '@/lib/live'
import type { PlaybackErrorMessages } from '@/lib/playback-mode'
import type { PlaybackPositionSession } from '@/lib/use-playback-position'
import type { usePlaybackPosition } from '@/lib/use-playback-position'
import type { usePlaybackRecovery } from '@/lib/use-playback-recovery'
import type { HlsLike } from '@/lib/hls-player'
import { applyHlsAudioTrack, readHlsDiagnostics } from '@/lib/hls-session-decisions'

type PlaybackPositionController = ReturnType<typeof usePlaybackPosition>
type PlaybackRecoveryController = ReturnType<typeof usePlaybackRecovery>

type HlsSessionRuntime = {
  positionSession: PlaybackPositionSession
  resumePlayback: boolean
  preservedSubtitles: boolean | null
}

/**
 * useHlsSession はライブの probe、hls.js とその listener / timer の lifetime を所有する。
 *
 * `url` が空のときは何もしない。LivePlayer は live と録画の hook を両方呼ぶので（hook は条件付きで
 * 呼べない）、使わない側には空の URL を渡す。録画の原本 TS は useTsSession が扱う。
 */
export function useHlsSession(options: {
  sessionKey: string
  url: string
  videoRef: RefObject<HTMLVideoElement | null>
  position: PlaybackPositionController
  recovery: PlaybackRecoveryController
  classifyLoadError: LiveLoadErrorClassifier
  errorMessages: PlaybackErrorMessages
  audioTrackIndex: number
  onDiagnostics?: (diagnostics: LiveDiagnostics | null) => void
  onSessionStart: (sessionKey: string) => HlsSessionRuntime
  onSessionEnd: (session: HlsSessionRuntime, video: HTMLVideoElement | null) => void
}) {
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<LiveLoadError | null>(null)
  const currentHlsRef = useRef<HlsLike | null>(null)
  const audioTrackIndexRef = useRef(options.audioTrackIndex)
  const renderedSessionKeyRef = useRef(options.sessionKey)
  const { audioTrackIndex, position, recovery, sessionKey: renderedSessionKey, url, videoRef } = options

  useLayoutEffect(() => {
    renderedSessionKeyRef.current = renderedSessionKey
  }, [renderedSessionKey])

  const beginSession = useEffectEvent((sessionKey: string) => options.onSessionStart(sessionKey))
  const endSession = useEffectEvent((session: HlsSessionRuntime, video: HTMLVideoElement | null) => {
    options.onSessionEnd(session, video)
  })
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
    const isCurrent = () =>
      !cancelled &&
      !hlsDestroyed &&
      renderedSessionKeyRef.current === sessionKey &&
      recovery.isCurrent(sessionKey)
    const teardown: Array<() => void> = []
    const controller = new AbortController()
    let hls: HlsLike | null = null
    let hlsDestroyed = false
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

    let stopStallDiagnostics: (() => void) | null = null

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
        recovery.clearResumePending(sessionKey)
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
          void video.play().catch(() => {})
        }
        video.addEventListener('canplay', resume, { once: true })
        teardown.push(() => video.removeEventListener('canplay', resume))
      }

      hls = new Hls()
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

      const canDowngrade = !probe.bundlesProfiles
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

      let fatalCompletionStarted = false
      hls.on(Hls.Events.ERROR, (_event, data) => {
        if (!isCurrent() || !data.fatal) return
        if (fatalCompletionStarted) return
        fatalCompletionStarted = true
        position.markReportingBlocked(sessionKey, video)
        destroyHls()
        stopStallDiagnostics?.()
        setError({
          kind: 'other',
          status: 0,
          message: errorMessages().fatalTitle,
        })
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
  }, [renderedSessionKey, url, videoRef, position, recovery])

  return { error, loading, setSubtitleDisplay }
}
