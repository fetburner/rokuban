import { useCallback, useEffect, useMemo, useRef } from 'react'

import type { PlaybackMode } from '@/lib/playback-mode'
import {
  playbackPositionWrite,
  persistPlaybackPosition,
} from '@/lib/playback-position'

export type PlaybackPositionSession = {
  id: number
  key: string
  recordingIdentity: string | null
  recordingId: number | undefined
  isRecordingHLS: boolean
  startAt: number | null
}

export type PlaybackPositionRecovery = {
  recordingId: number | undefined
  positionSeconds: number | undefined
}

type ActivePlaybackPositionSession = PlaybackPositionSession & {
  mode: PlaybackMode
  resumePending: number | null
  metadataLoaded: boolean
  finalized: boolean
  reportingBlocked: boolean
}

type CarryoverPosition = {
  recordingIdentity: string
  seconds: number | null
}

/** usePlaybackPosition は録画 HLS の位置、復元待ち、保存条件を所有する。 */
export function usePlaybackPosition(options: {
  onWatched?: () => void
}) {
  const activeSessionRef = useRef<ActivePlaybackPositionSession | null>(null)
  const carryoverRef = useRef<CarryoverPosition | null>(null)
  const playedRecordingIdentityRef = useRef<string | null>(null)
  const nextSessionIdRef = useRef(0)
  const watchedRequestPendingRef = useRef(false)
  const watchedRequestIdentityRef = useRef<string | null>(null)
  const onWatchedRef = useRef(options.onWatched)

  useEffect(() => {
    onWatchedRef.current = options.onWatched
  }, [options.onWatched])

  const beginSession = useCallback((input: {
    key: string
    mode: PlaybackMode
    site: string
    recordingId?: number
    initialSeconds?: number
  }): PlaybackPositionSession => {
    const isRecordingHLS = input.mode === 'recording-hls'
    const recordingIdentity = isRecordingHLS
      ? JSON.stringify([input.mode, input.site, input.recordingId ?? null])
      : null
    const carriedSeconds = recordingIdentity !== null &&
      carryoverRef.current?.recordingIdentity === recordingIdentity
      ? carryoverRef.current.seconds
      : null
    const startAt = isRecordingHLS
      ? carriedSeconds ?? input.initialSeconds ?? 0
      : null
    const session: ActivePlaybackPositionSession = {
      id: ++nextSessionIdRef.current,
      key: input.key,
      mode: input.mode,
      recordingIdentity,
      recordingId: input.recordingId,
      isRecordingHLS,
      startAt,
      resumePending: startAt,
      metadataLoaded: false,
      finalized: false,
      reportingBlocked: false,
    }
    activeSessionRef.current = session
    if (watchedRequestIdentityRef.current !== recordingIdentity) {
      watchedRequestIdentityRef.current = recordingIdentity
      watchedRequestPendingRef.current = false
    }
    return session
  }, [])

  const isCurrent = useCallback((session: PlaybackPositionSession): boolean => {
    const current = activeSessionRef.current
    return current?.id === session.id && current.key === session.key
  }, [])

  const isCurrentKey = useCallback((key: string): ActivePlaybackPositionSession | null => {
    const current = activeSessionRef.current
    return current?.key === key ? current : null
  }, [])

  const markMetadataLoaded = useCallback((key: string) => {
    const current = isCurrentKey(key)
    if (current) current.metadataLoaded = true
  }, [isCurrentKey])

  const markPlaybackStarted = useCallback((key: string) => {
    const current = isCurrentKey(key)
    if (
      current &&
      !current.reportingBlocked &&
      current.recordingIdentity !== null &&
      current.recordingIdentity !== undefined
    ) {
      playedRecordingIdentityRef.current = current.recordingIdentity
    }
  }, [isCurrentKey])

  const readRecoveryPosition = useCallback((key: string, video: HTMLVideoElement | null): number | undefined => {
    const current = isCurrentKey(key)
    if (
      !video ||
      !current?.isRecordingHLS ||
      current.resumePending !== null ||
      playedRecordingIdentityRef.current !== current.recordingIdentity
    ) return undefined
    return video.currentTime
  }, [isCurrentKey])

  const settleResumePosition = useCallback((key: string, video: HTMLVideoElement): number | null => {
    const current = isCurrentKey(key)
    if (!current?.isRecordingHLS || current.resumePending === null) return null
    const startAt = current.resumePending
    if (Math.abs(video.currentTime - startAt) > 0.5) video.currentTime = startAt
    current.resumePending = null
    return startAt
  }, [isCurrentKey])

  const clearResumePending = useCallback((key: string) => {
    const current = isCurrentKey(key)
    if (current?.isRecordingHLS) current.resumePending = null
  }, [isCurrentKey])

  const isResumePending = useCallback((key: string): boolean => {
    const current = isCurrentKey(key)
    return current !== null && current.resumePending !== null
  }, [isCurrentKey])

  const canReportPosition = useCallback((key: string): boolean => {
    const current = isCurrentKey(key)
    return current !== null && !current.reportingBlocked && current.resumePending === null
  }, [isCurrentKey])

  const markReportingBlocked = useCallback((key: string) => {
    const current = isCurrentKey(key)
    if (current) current.reportingBlocked = true
  }, [isCurrentKey])

  const markFinalized = useCallback((key: string) => {
    const current = isCurrentKey(key)
    if (current?.isRecordingHLS) current.finalized = true
  }, [isCurrentKey])

  const isFinalized = useCallback((key: string): boolean => {
    return isCurrentKey(key)?.finalized ?? false
  }, [isCurrentKey])

  const saveCurrentPosition = useCallback((
    key: string,
    video: HTMLVideoElement,
    durationSeconds: number,
    keepalive = false,
  ) => {
    const current = isCurrentKey(key)
    if (!current || current.mode === 'live' || current.recordingId === undefined || !canReportPosition(key)) return
    const write = playbackPositionWrite(
      video.currentTime,
      current.finalized ? durationSeconds || video.duration : video.duration,
      current.isRecordingHLS && current.finalized,
    )
    if (write.kind === 'watched') {
      if (watchedRequestPendingRef.current) return
      watchedRequestPendingRef.current = true
      void persistPlaybackPosition(current.recordingId, write, keepalive).then((saved) => {
        if (saved && activeSessionRef.current?.recordingId === current.recordingId) onWatchedRef.current?.()
        if (!saved) watchedRequestPendingRef.current = false
      })
      return
    }
    void persistPlaybackPosition(current.recordingId, write, keepalive)
  }, [canReportPosition, isCurrentKey])

  const finishSession = useCallback((
    session: PlaybackPositionSession,
    video: HTMLVideoElement | null,
    recovery: PlaybackPositionRecovery | null,
  ) => {
    if (!isCurrent(session)) return
    const current = activeSessionRef.current!
    if (current.recordingIdentity !== null) {
      const recoveredPosition = recovery !== null && recovery.recordingId === current.recordingId
        ? recovery.positionSeconds
        : undefined
      const seconds = recoveredPosition ?? current.resumePending ??
        (current.metadataLoaded && video ? video.currentTime : null)
      carryoverRef.current = { recordingIdentity: current.recordingIdentity, seconds }
    } else {
      carryoverRef.current = null
    }
    activeSessionRef.current = null
  }, [isCurrent])

  return useMemo(() => ({
    beginSession,
    canReportPosition,
    clearResumePending,
    finishSession,
    isCurrent,
    isFinalized,
    isResumePending,
    markFinalized,
    markMetadataLoaded,
    markPlaybackStarted,
    markReportingBlocked,
    readRecoveryPosition,
    saveCurrentPosition,
    settleResumePosition,
  }), [
    beginSession,
    canReportPosition,
    clearResumePending,
    finishSession,
    isCurrent,
    isFinalized,
    isResumePending,
    markFinalized,
    markMetadataLoaded,
    markPlaybackStarted,
    markReportingBlocked,
    readRecoveryPosition,
    saveCurrentPosition,
    settleResumePosition,
  ])
}
