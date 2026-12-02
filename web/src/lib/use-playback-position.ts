import { useCallback, useEffect, useMemo, useRef } from 'react'

import type { PlaybackMode } from '@/lib/playback-mode'
import {
  playbackPositionWrite,
  persistPlaybackPosition,
} from '@/lib/playback-position'

/** PlaybackPositionSession は 1 回の再生元の寿命に対応する位置の状態。 */
export type PlaybackPositionSession = {
  id: number
  key: string
  recordingIdentity: string | null
  recordingId: number | undefined
  isRecordingHLS: boolean
  startAt: number | null
}

/** PlaybackPositionRecovery は、録画の世代切れからの回復に渡す録画先頭からの位置。 */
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
  blockedSeconds: number | null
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
  const confirmedRecordingIdentityRef = useRef<string | null>(null)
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
      blockedSeconds: null,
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

  // 録画 identity の位置を確定済みにする。報告を止めたセッションは確定しない。
  const confirmIdentity = useCallback((current: ActivePlaybackPositionSession) => {
    if (
      !current.reportingBlocked &&
      current.recordingIdentity !== null &&
      current.recordingIdentity !== undefined
    ) {
      confirmedRecordingIdentityRef.current = current.recordingIdentity
    }
  }, [])

  const markPlaybackStarted = useCallback((key: string) => {
    const current = isCurrentKey(key)
    if (current) confirmIdentity(current)
  }, [confirmIdentity, isCurrentKey])

  /** readRecoveryPosition は復帰に渡す位置を返す。`seconds` は呼び出し側が観測した録画先頭からの秒。 */
  const readRecoveryPosition = useCallback((key: string, seconds: number | null): number | undefined => {
    const current = isCurrentKey(key)
    if (
      seconds === null ||
      !current?.isRecordingHLS ||
      current.resumePending !== null ||
      confirmedRecordingIdentityRef.current !== current.recordingIdentity
    ) return undefined
    return seconds
  }, [isCurrentKey])

  const settleResumePosition = useCallback((key: string, video: HTMLVideoElement): number | null => {
    const current = isCurrentKey(key)
    if (!current?.isRecordingHLS || current.resumePending === null) return null
    const startAt = current.resumePending
    if (Math.abs(video.currentTime - startAt) > 0.5) video.currentTime = startAt
    current.resumePending = null
    return startAt
  }, [isCurrentKey])

  /**
   * confirmRecordingPosition は、再生を始めたか録画内で位置を移した後に呼ぶ。
   * 利用者の操作・チャプター移動・自動スキップのどれから来ても同じ。復元待ちを解き、位置を確定する。
   */
  const confirmRecordingPosition = useCallback((key: string) => {
    const current = isCurrentKey(key)
    if (!current?.isRecordingHLS) return
    current.resumePending = null
    confirmIdentity(current)
  }, [confirmIdentity, isCurrentKey])

  const isResumePending = useCallback((key: string): boolean => {
    const current = isCurrentKey(key)
    return current !== null && current.resumePending !== null
  }, [isCurrentKey])

  const canReportPosition = useCallback((key: string): boolean => {
    const current = isCurrentKey(key)
    return current !== null && !current.reportingBlocked && current.resumePending === null
  }, [isCurrentKey])

  // 報告を止める時点の位置を保持する。destroy 後の video.currentTime は 0 に戻るため、後から読まない。
  const markReportingBlocked = useCallback((key: string, video: HTMLVideoElement | null) => {
    const current = isCurrentKey(key)
    if (!current) return
    current.reportingBlocked = true
    current.blockedSeconds = current.metadataLoaded && video ? video.currentTime : null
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
        if (saved) onWatchedRef.current?.()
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
      const currentSeconds = current.reportingBlocked
        ? current.blockedSeconds
        : current.metadataLoaded && video ? video.currentTime : null
      const seconds = recoveredPosition ?? current.resumePending ?? currentSeconds
      carryoverRef.current = { recordingIdentity: current.recordingIdentity, seconds }
    } else {
      carryoverRef.current = null
    }
    activeSessionRef.current = null
  }, [isCurrent])

  return useMemo(() => ({
    beginSession,
    canReportPosition,
    confirmRecordingPosition,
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
    confirmRecordingPosition,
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
