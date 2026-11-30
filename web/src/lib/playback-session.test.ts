import { describe, expect, it } from 'vitest'

import { shouldHandlePlaybackHlsError, shouldResumePlayback } from '@/lib/playback-recovery'
import { createPlaybackSessionKey } from '@/lib/playback-session'

describe('playback session identity', () => {
  const base = {
    mode: 'live' as const,
    site: 'default',
    networkId: 1,
    serviceId: 2,
    sourceUrl: '/api/live/default/1/2/index.m3u8',
    retryGeneration: 0,
  }

  it('source and retry generation changes create a different resource lifetime', () => {
    const first = createPlaybackSessionKey(base)
    expect(createPlaybackSessionKey({ ...base, sourceUrl: `${base.sourceUrl}?profile=sd` })).not.toBe(first)
    expect(createPlaybackSessionKey({ ...base, retryGeneration: 1 })).not.toBe(first)
    expect(createPlaybackSessionKey({ ...base, serviceId: 3 })).not.toBe(first)
  })

  it('resumes a carried recording only for that recording and handles 410 only for recording HLS', () => {
    const preserved = { subtitles: false, playing: true, recordingId: 42 }
    expect(shouldResumePlayback({ mode: 'recording-hls', recordingId: 42, preserved, autoPlay: false })).toBe(true)
    expect(shouldResumePlayback({ mode: 'recording-hls', recordingId: 43, preserved, autoPlay: false })).toBe(false)
    expect(shouldResumePlayback({
      mode: 'recording-hls',
      recordingId: 42,
      preserved: { ...preserved, playing: false },
      autoPlay: false,
    })).toBe(false)
    expect(shouldResumePlayback({ mode: 'recording-hls', recordingId: 43, preserved: null, autoPlay: true })).toBe(true)
    expect(shouldHandlePlaybackHlsError('live', false, 410)).toBe(false)
    expect(shouldHandlePlaybackHlsError('recording-hls', false, 410)).toBe(true)
    expect(shouldHandlePlaybackHlsError('live', true, 503)).toBe(true)
  })
})
