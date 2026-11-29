import { describe, expect, it } from 'vitest'

import {
  createPlaybackState,
  playbackResumePositionMs,
  reconcilePlaybackState,
  recordingHlsStartSeconds,
  selectPlaybackSource,
  startPlayback,
  startPlaybackFromBeginning,
  transitionPlaybackSourceError,
  type PlaybackRetryState,
  type PlaybackState,
} from '@/lib/recording-playback-state'
import type { RecordingPlaybackSourceInput } from '@/lib/recording-playback-source'

const availability = (
  overrides: Partial<RecordingPlaybackSourceInput> = {},
): RecordingPlaybackSourceInput => ({
  status: 'finished',
  hasEncoded: false,
  hasNonCutEncoded: false,
  hasHlsPlayback: false,
  ...overrides,
})

const autoStart = (state: PlaybackState): Extract<PlaybackState, { kind: 'player' }> => {
  expect(state.kind).toBe('player')
  if (state.kind !== 'player') throw new Error('expected a connected playback source')
  return state
}

describe('recording playback state transitions', () => {
  it('keeps exclusive source and player phases in the state type', () => {
    const poster = createPlaybackState(availability({ hasHlsPlayback: true }), {
      autoPlay: false,
      startAtBeginning: false,
    })
    const encoded = createPlaybackState(availability({ hasEncoded: true, hasNonCutEncoded: true }), {
      autoPlay: false,
      startAtBeginning: false,
    })
    const unavailable = createPlaybackState(availability(), {
      autoPlay: true,
      startAtBeginning: false,
    })

    expect(poster).toEqual({
      kind: 'poster',
      source: 'recording-hls',
      target: { kind: 'resume' },
      generation: 0,
    })
    expect(encoded).toEqual({
      kind: 'player',
      source: 'encoded',
      target: { kind: 'resume' },
      autoPlay: false,
      generation: 0,
    })
    expect(unavailable).toEqual({
      kind: 'unavailable',
      source: 'none',
      target: { kind: 'resume' },
      autoPlay: true,
      generation: 0,
    })
  })

  it.each([
    ['encoded', availability({ hasEncoded: true, hasNonCutEncoded: true }), 'encoded', { kind: 'resume' }],
    ['HLS', availability({ hasHlsPlayback: true }), 'recording-hls', { kind: 'offset', seconds: 18 }],
  ] as const)('keeps an auto-advance request while no source is available, then starts %s', (_name, nextAvailability, source, target) => {
    const waiting = createPlaybackState(availability(), {
      autoPlay: true,
      startAtBeginning: false,
    })
    const next = reconcilePlaybackState(waiting, nextAvailability, {
      startAtBeginning: false,
      resumePositionMs: 18_000,
    })

    expect(waiting).toMatchObject({ kind: 'unavailable', autoPlay: true })
    expect(next).toMatchObject({ kind: 'player', source, autoPlay: true, target })
  })

  it.each([
    ['HLS poster', availability({ hasHlsPlayback: true }), 'poster'],
    ['no source', availability(), 'unavailable'],
  ] as const)('clears autoplay after the last encoded version disappears and retains its start target (%s)', (_name, nextAvailability, expectedKind) => {
    const initial = createPlaybackState(availability({ hasEncoded: true, hasNonCutEncoded: true }), {
      autoPlay: false,
      startAtBeginning: false,
    })
    const selected = selectPlaybackSource(initial, 'encoded', 43.25, 90_000)
    const next = reconcilePlaybackState(selected, nextAvailability, {
      startAtBeginning: false,
      resumePositionMs: 90_000,
    })

    expect(selected).toMatchObject({ kind: 'player', source: 'encoded', autoPlay: true })
    expect(next).toMatchObject({ kind: expectedKind, target: { kind: 'offset', seconds: 43.25 } })
    if (next.kind === 'unavailable') expect(next.autoPlay).toBe(false)
    expect(next.generation).toBe(selected.generation + 1)
  })

  it('does not replace an attached manual source when API availability changes', () => {
    const initial = createPlaybackState(availability({ hasEncoded: true, hasNonCutEncoded: true, hasHlsPlayback: true }), {
      autoPlay: false,
      startAtBeginning: false,
    })
    const manual = selectPlaybackSource(initial, 'recording-hls', 35, 12_500)
    const next = reconcilePlaybackState(manual, availability({ hasEncoded: true, hasNonCutEncoded: true, hasHlsPlayback: true }), {
      startAtBeginning: false,
      resumePositionMs: 12_500,
    })

    expect(next).toBe(manual)
    expect(next).toMatchObject({ kind: 'player', source: 'recording-hls', target: { kind: 'offset', seconds: 35 } })
  })

  it('keeps a generation-gap HLS selection and retries from the latest playback position', () => {
    const current = autoStart(createPlaybackState(availability({ hasHlsPlayback: true }), {
      autoPlay: true,
      startAtBeginning: false,
      resumePositionMs: 12_500,
    }))
    const gap = availability({
      status: 'finished',
      ingestState: 'pending',
      hasEncoded: true,
      hasNonCutEncoded: true,
    })
    const passiveUpdate = reconcilePlaybackState(current, gap, {
      startAtBeginning: false,
      resumePositionMs: 12_500,
    })
    const recovered = transitionPlaybackSourceError(current, {
      selection: gap,
      positionSeconds: 40,
      wasPlaying: true,
      allowSameSourceRetry: true,
      retry: { count: 0, position: 0 },
      resumePositionMs: 12_500,
    })

    expect(passiveUpdate).toBe(current)
    expect(recovered.state).toMatchObject({
      kind: 'player',
      source: 'recording-hls',
      target: { kind: 'offset', seconds: 40 },
      autoPlay: true,
      generation: current.generation + 1,
    })
    expect(recovered.retry).toEqual({ count: 1, position: 40 })

    const permanentEmpty = transitionPlaybackSourceError(current, {
      selection: availability({ status: 'finished', ingestState: 'committed' }),
      positionSeconds: 40,
      wasPlaying: true,
      allowSameSourceRetry: true,
      retry: { count: 0, position: 0 },
      resumePositionMs: 12_500,
    })
    expect(permanentEmpty.state).toBe(current)
    expect(permanentEmpty.retry).toBeUndefined()
  })

  it('stops same-source HLS retries at the existing two-attempt limit', () => {
    const selection = availability({ hasHlsPlayback: true })
    let current = autoStart(createPlaybackState(selection, {
      autoPlay: true,
      startAtBeginning: false,
    }))
    let retry: PlaybackRetryState = { count: 0, position: 0 }
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const result = transitionPlaybackSourceError(current, {
        selection,
        positionSeconds: 20 + attempt,
        wasPlaying: false,
        allowSameSourceRetry: true,
        retry,
      })
      current = autoStart(result.state)
      expect(current.autoPlay).toBe(false)
      expect(result.retry).toMatchObject({ count: attempt + 1 })
      retry = result.retry ?? retry
    }

    const exhausted = transitionPlaybackSourceError(current, {
      selection,
      positionSeconds: 22,
      wasPlaying: true,
      allowSameSourceRetry: true,
      retry,
    })
    expect(exhausted.state).toBe(current)
    expect(exhausted.retry).toBeUndefined()
  })

  it('separates the HLS start target from the player start command', () => {
    const poster = createPlaybackState(availability({ hasHlsPlayback: true }), {
      autoPlay: false,
      startAtBeginning: false,
      resumePositionMs: 12_500,
    })
    if (poster.kind !== 'poster') throw new Error('expected the HLS poster')
    const resume = startPlayback(poster, 12_500)
    const beginning = startPlaybackFromBeginning(poster)

    expect(resume).toMatchObject({ kind: 'player', autoPlay: true, target: { kind: 'offset', seconds: 12.5 } })
    expect(beginning).toMatchObject({ kind: 'player', autoPlay: true, target: { kind: 'beginning' } })
    expect(playbackResumePositionMs(beginning.target, 12_500)).toBeUndefined()
    expect(recordingHlsStartSeconds(beginning.target, 12_500)).toBe(0)
  })
})
