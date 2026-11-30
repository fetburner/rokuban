import type { PlaybackMode } from '@/lib/playback-mode'

/** PreservedPlaybackState は再生元の張り直しを跨いで持ち越す字幕・再生意図・録画 id。 */
export type PreservedPlaybackState = {
  subtitles: boolean | null
  playing: boolean
  recordingId?: number
}

/** shouldResumePlayback は同じ再生元の張り直しと明示的な自動再生だけを引き継ぐ。 */
export function shouldResumePlayback(input: {
  mode: PlaybackMode
  recordingId?: number
  preserved: PreservedPlaybackState | null
  autoPlay: boolean
}): boolean {
  const { mode, recordingId, preserved, autoPlay } = input
  const sameRecording = mode !== 'recording-hls' ||
    preserved?.recordingId === undefined || preserved.recordingId === recordingId
  return (preserved?.playing === true && sameRecording) || (mode === 'recording-hls' && autoPlay)
}

/** shouldHandlePlaybackHlsError は fatal と録画世代切れだけを回復対象にする。 */
export function shouldHandlePlaybackHlsError(
  mode: PlaybackMode,
  fatal: boolean,
  statusCode: number | undefined,
): boolean {
  return fatal || (mode === 'recording-hls' && statusCode === 410)
}

/** isPlaybackSessionCurrent は遅れて届いた通知の適用可否を判定する。 */
export function isPlaybackSessionCurrent(activeSessionKey: string | null, callbackSessionKey: string): boolean {
  return activeSessionKey === callbackSessionKey
}
