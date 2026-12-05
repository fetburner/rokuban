import { useCallback, useLayoutEffect, useMemo, useRef } from 'react'

import type { StallHandling, StallTracker } from '@/lib/live'
import { createStallTracker, observeStall, readSubtitleVisibility } from '@/lib/live'
import type { PlaybackMode } from '@/lib/playback-mode'
import { isPlaybackSessionCurrent, shouldResumePlayback, type PreservedPlaybackState } from '@/lib/playback-recovery'

type PlaybackRecoverySession = {
  key: string
  mode: PlaybackMode
  recordingId: number | undefined
  resumePending: boolean
}

type RecordingRecovery = {
  key: string
  recordingId: number | undefined
  positionSeconds: number | undefined
  wasPlaying: boolean
}

/** usePlaybackRecovery は再生意図、表示状態、失敗からの復帰を所有する。 */
export function usePlaybackRecovery(options: {
  autoPlay: boolean
  onStalled?: () => StallHandling
  onRecordingPlaybackError?: (
    recordingPositionSeconds: number | undefined,
    wasPlaying: boolean,
    allowSameSourceRetry?: boolean,
  ) => boolean | Promise<boolean>
}) {
  const activeSessionRef = useRef<PlaybackRecoverySession | null>(null)
  const preservedStateRef = useRef<PreservedPlaybackState | null>(null)
  const autoPlayPendingRef = useRef(options.autoPlay)
  const pendingRecordingRecoveryRef = useRef<RecordingRecovery | null>(null)
  const recordingHandoffRef = useRef<{
    key: string
    recordingId: number | undefined
    sourceURL: string
    result: Promise<boolean>
  } | null>(null)
  const stallTrackersRef = useRef(new Map<string, StallTracker>())

  const onStalledRef = useRef(options.onStalled)
  const onRecordingPlaybackErrorRef = useRef(options.onRecordingPlaybackError)

  useLayoutEffect(() => {
    onStalledRef.current = options.onStalled
    onRecordingPlaybackErrorRef.current = options.onRecordingPlaybackError
  }, [options.onRecordingPlaybackError, options.onStalled])

  const beginSession = useCallback((input: {
    key: string
    mode: PlaybackMode
    recordingId?: number
  }) => {
    const preserved = preservedStateRef.current
    const autoPlayNow = input.mode === 'recording-ts' && autoPlayPendingRef.current
    autoPlayPendingRef.current = false
    const resumePending = shouldResumePlayback({
      mode: input.mode,
      recordingId: input.recordingId,
      preserved,
      autoPlay: autoPlayNow,
    })
    activeSessionRef.current = {
      key: input.key,
      mode: input.mode,
      recordingId: input.recordingId,
      resumePending,
    }
    stallTrackersRef.current.set(input.key, createStallTracker())
    return { resumePending, preservedSubtitles: preserved?.subtitles ?? null }
  }, [])

  const isCurrent = useCallback((key: string): boolean => {
    return isPlaybackSessionCurrent(activeSessionRef.current?.key ?? null, key)
  }, [])

  const finishSession = useCallback((key: string, video: HTMLVideoElement | null): RecordingRecovery | null => {
    const current = activeSessionRef.current
    if (!current || !isPlaybackSessionCurrent(current.key, key)) return null
    const recovery = pendingRecordingRecoveryRef.current?.key === key
      ? pendingRecordingRecoveryRef.current
      : null
    if (video) {
      preservedStateRef.current = {
        subtitles: readSubtitleVisibility(Array.from(video.textTracks)),
        playing: recovery?.wasPlaying ?? (!video.paused || current.resumePending),
        recordingId: current.recordingId,
      }
    }
    if (recovery) pendingRecordingRecoveryRef.current = null
    if (recordingHandoffRef.current?.key === key) recordingHandoffRef.current = null
    stallTrackersRef.current.delete(key)
    activeSessionRef.current = null
    return recovery
  }, [])

  const isResumePending = useCallback((key: string): boolean => {
    const current = activeSessionRef.current
    return current?.key === key && current.resumePending
  }, [])

  const consumeResumeOnCanPlay = useCallback((key: string): boolean => {
    const current = activeSessionRef.current
    if (!current || current.key !== key || !current.resumePending) return false
    current.resumePending = false
    return true
  }, [])

  const clearResumePending = useCallback((key: string) => {
    const current = activeSessionRef.current
    if (current?.key === key) current.resumePending = false
  }, [])

  const observePlaybackStall = useCallback((
    key: string,
    sample: { paused: boolean; hidden: boolean; currentTime: number },
    nowMs: number,
  ): boolean => {
    if (!isCurrent(key)) return false
    const tracker = stallTrackersRef.current.get(key)
    return tracker ? observeStall(tracker, sample, nowMs) : false
  }, [isCurrent])

  const notifyPlaybackStall = useCallback((key: string): StallHandling => {
    if (!isCurrent(key)) return false
    return onStalledRef.current?.() ?? false
  }, [isCurrent])

  const resetStallObservation = useCallback((key: string) => {
    if (isCurrent(key)) stallTrackersRef.current.set(key, createStallTracker())
  }, [isCurrent])

  const handoffRecordingError = useCallback((input: {
    key: string
    recordingId: number | undefined
    sourceURL: string
    media: HTMLVideoElement | null
    positionSeconds: number | undefined
    /**
     * error の前に観測した再生中だったか。渡されたときは media の現在の paused より優先する。
     * 実 Chrome では、error の時点で video が作り直されて paused が true に戻っていた（観測）。
     * media を error の後で読むと再生中でも停止中に見えるので、error の前の観測を使う。
     */
    wasPlaying?: boolean
    allowSameSourceRetry?: boolean
  }): boolean | Promise<boolean> => {
    const current = activeSessionRef.current
    if (!current || current.key !== input.key || current.mode !== 'recording-ts') return false
    const existing = recordingHandoffRef.current
    if (
      existing?.key === input.key &&
      existing.recordingId === input.recordingId &&
      existing.sourceURL === input.sourceURL
    ) return existing.result

    const wasPlaying = input.media
      ? (input.wasPlaying ?? !input.media.paused) || current.resumePending
      : true
    const recovery: RecordingRecovery = {
      key: input.key,
      recordingId: input.recordingId,
      positionSeconds: input.positionSeconds,
      wasPlaying,
    }
    pendingRecordingRecoveryRef.current = recovery
    const clearUnclaimedRecovery = (handled: boolean) => {
      if (
        !handled &&
        activeSessionRef.current?.key === input.key &&
        pendingRecordingRecoveryRef.current === recovery
      ) pendingRecordingRecoveryRef.current = null
      return handled
    }
    const handedOff = onRecordingPlaybackErrorRef.current?.(
      input.positionSeconds,
      wasPlaying,
      input.allowSameSourceRetry,
    ) ?? false
    if (typeof handedOff === 'boolean') {
      const handled = clearUnclaimedRecovery(handedOff)
      const result = Promise.resolve(handled)
      recordingHandoffRef.current = {
        key: input.key,
        recordingId: input.recordingId,
        sourceURL: input.sourceURL,
        result,
      }
      return handled
    }
    const result = handedOff.then(clearUnclaimedRecovery, (error) => {
      clearUnclaimedRecovery(false)
      throw error
    })
    recordingHandoffRef.current = {
      key: input.key,
      recordingId: input.recordingId,
      sourceURL: input.sourceURL,
      result,
    }
    return result
  }, [])

  return useMemo(() => ({
    beginSession,
    clearResumePending,
    consumeResumeOnCanPlay,
    finishSession,
    handoffRecordingError,
    isCurrent,
    isResumePending,
    notifyPlaybackStall,
    observePlaybackStall,
    resetStallObservation,
  }), [
    beginSession,
    clearResumePending,
    consumeResumeOnCanPlay,
    finishSession,
    handoffRecordingError,
    isCurrent,
    isResumePending,
    notifyPlaybackStall,
    observePlaybackStall,
    resetStallObservation,
  ])
}
