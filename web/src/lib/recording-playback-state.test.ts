import { describe, expect, it } from 'vitest'

import {
  createPlaybackState,
  playbackResumePositionMs,
  reconcilePlaybackState,
  recordingStartPositionSeconds,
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
  hasPlaybackUrl: false,
  ...overrides,
})

const autoStart = (state: PlaybackState): Extract<PlaybackState, { kind: 'player' }> => {
  expect(state.kind).toBe('player')
  if (state.kind !== 'player') throw new Error('expected a connected playback source')
  return state
}

describe('recording playback state transitions', () => {
  it('keeps exclusive source and player phases in the state type', () => {
    const poster = createPlaybackState(availability({ hasPlaybackUrl: true }), {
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
      source: 'recording-ts',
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
    ['原本 TS', availability({ hasPlaybackUrl: true }), 'recording-ts', { kind: 'offset', seconds: 18 }],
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
    ['原本 TS のポスター', availability({ hasPlaybackUrl: true }), 'poster'],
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
    const initial = createPlaybackState(availability({ hasEncoded: true, hasNonCutEncoded: true, hasPlaybackUrl: true }), {
      autoPlay: false,
      startAtBeginning: false,
    })
    const manual = selectPlaybackSource(initial, 'recording-ts', 35, 12_500)
    const next = reconcilePlaybackState(manual, availability({ hasEncoded: true, hasNonCutEncoded: true, hasPlaybackUrl: true }), {
      startAtBeginning: false,
      resumePositionMs: 12_500,
    })

    expect(next).toBe(manual)
    expect(next).toMatchObject({ kind: 'player', source: 'recording-ts', target: { kind: 'offset', seconds: 35 } })
  })

  it('keeps a generation-gap TS selection and retries from the latest playback position', () => {
    const current = autoStart(createPlaybackState(availability({ hasPlaybackUrl: true }), {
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
      source: 'recording-ts',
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

  it('stops same-source TS retries at the existing two-attempt limit', () => {
    const selection = availability({ hasPlaybackUrl: true })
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

  it('separates the TS start target from the player start command', () => {
    const poster = createPlaybackState(availability({ hasPlaybackUrl: true }), {
      autoPlay: false,
      startAtBeginning: false,
      resumePositionMs: 12_500,
    })
    if (poster.kind !== 'poster') throw new Error('expected the TS poster')
    const resume = startPlayback(poster, 12_500)
    const beginning = startPlaybackFromBeginning(poster)

    expect(resume).toMatchObject({ kind: 'player', autoPlay: true, target: { kind: 'offset', seconds: 12.5 } })
    expect(beginning).toMatchObject({ kind: 'player', autoPlay: true, target: { kind: 'beginning' } })
    expect(playbackResumePositionMs(beginning.target, 12_500)).toBeUndefined()
    expect(recordingStartPositionSeconds(beginning.target)).toBe(0)
  })

  it.each([
    {
      name: '録画の原本 TS の再生中に encoded へ替え、再生中なら自動再生を続ける',
      current: () => autoStart(createPlaybackState(availability({ hasPlaybackUrl: true }), {
        autoPlay: true,
        startAtBeginning: false,
        resumePositionMs: 12_500,
      })),
      latest: availability({ status: 'finished', ingestState: 'committed', hasEncoded: true, hasNonCutEncoded: true }),
      positionSeconds: 40,
      wasPlaying: true,
      expected: {
        kind: 'player',
        source: 'encoded',
        target: { kind: 'offset', seconds: 40 },
        autoPlay: true,
        generation: 1,
      },
    },
    {
      name: '録画の原本 TS の再生中に encoded へ替え、停止中なら自動再生を続けない',
      current: () => autoStart(createPlaybackState(availability({ hasPlaybackUrl: true }), {
        autoPlay: true,
        startAtBeginning: false,
        resumePositionMs: 12_500,
      })),
      latest: availability({ status: 'finished', ingestState: 'committed', hasEncoded: true, hasNonCutEncoded: true }),
      positionSeconds: 40,
      wasPlaying: false,
      expected: {
        kind: 'player',
        source: 'encoded',
        target: { kind: 'offset', seconds: 40 },
        autoPlay: false,
        generation: 1,
      },
    },
    {
      name: '一度も再生していない encoded から原本 TS へ替えても、保存位置を target に固定する',
      current: () => autoStart(createPlaybackState(availability({ hasEncoded: true, hasNonCutEncoded: true }), {
        autoPlay: false,
        startAtBeginning: false,
      })),
      latest: availability({
        status: 'finished',
        ingestState: 'transferring',
        hasPlaybackUrl: true,
        hasEncoded: true,
        hasNonCutEncoded: true,
      }),
      positionSeconds: undefined,
      wasPlaying: false,
      expected: {
        kind: 'player',
        source: 'recording-ts',
        target: { kind: 'offset', seconds: 12.5 },
        autoPlay: false,
        generation: 1,
      },
    },
  ])('switches the source after an error: $name', ({ current, latest, positionSeconds, wasPlaying, expected }) => {
    const result = transitionPlaybackSourceError(current(), {
      selection: latest,
      positionSeconds,
      wasPlaying,
      allowSameSourceRetry: true,
      retry: { count: 0, position: 0 },
      resumePositionMs: 12_500,
    })

    expect(result.state).toMatchObject(expected)
    expect(result.retry).toBeUndefined()
  })

  it('keeps the same encoded player when the latest selection is still encoded', () => {
    const current = autoStart(createPlaybackState(availability({ hasEncoded: true, hasNonCutEncoded: true }), {
      autoPlay: false,
      startAtBeginning: false,
    }))
    const result = transitionPlaybackSourceError(current, {
      selection: availability({ status: 'finished', hasEncoded: true, hasNonCutEncoded: true }),
      positionSeconds: 40,
      wasPlaying: true,
      allowSameSourceRetry: true,
      retry: { count: 0, position: 0 },
    })

    expect(result.state).toBe(current)
    expect(result.retry).toBeUndefined()
  })

  const expectPoster = (state: PlaybackState): Extract<PlaybackState, { kind: 'poster' }> => {
    expect(state.kind).toBe('poster')
    if (state.kind !== 'poster') throw new Error('expected the TS poster')
    return state
  }

  const beginningPoster = () => expectPoster(createPlaybackState(availability({ hasPlaybackUrl: true }), {
    autoPlay: false,
    startAtBeginning: true,
    resumePositionMs: 12_500,
  }))

  // 最後の encoded 版が消えた後も、選ばれていた 43.25 秒の開始目標を保つポスター。
  const offsetPoster = () => {
    const encoded = selectPlaybackSource(
      createPlaybackState(availability({ hasEncoded: true, hasNonCutEncoded: true }), {
        autoPlay: false,
        startAtBeginning: false,
      }),
      'encoded',
      43.25,
      90_000,
    )
    return expectPoster(reconcilePlaybackState(encoded, availability({ hasPlaybackUrl: true }), {
      startAtBeginning: false,
      resumePositionMs: 90_000,
    }))
  }

  it.each([
    {
      name: '先頭指定のポスターは先頭から再生する',
      poster: beginningPoster,
      resumePositionMs: 12_500,
      target: { kind: 'beginning' },
    },
    {
      name: '保持した開始位置を保存位置より優先する',
      poster: offsetPoster,
      resumePositionMs: 90_000,
      target: { kind: 'offset', seconds: 43.25 },
    },
  ])('starts the TS poster from its retained target: $name', ({ poster, resumePositionMs, target }) => {
    const started = startPlayback(poster(), resumePositionMs)

    expect(started).toMatchObject({ kind: 'player', source: 'recording-ts', autoPlay: true, target })
  })

  it.each([
    {
      name: '保持した開始位置の原本 TS は、現在位置が無くても開始位置を保つ',
      current: offsetPoster,
      source: 'recording-ts',
      target: { kind: 'offset', seconds: 43.25 },
    },
    {
      name: '先頭指定の原本 TS は、現在位置が無くても先頭のまま',
      current: beginningPoster,
      source: 'recording-ts',
      target: { kind: 'beginning' },
    },
    {
      name: '再開の encoded は、現在位置が無いときに保存位置を offset へ焼かない',
      current: () => autoStart(createPlaybackState(availability({ hasEncoded: true, hasNonCutEncoded: true }), {
        autoPlay: false,
        startAtBeginning: false,
      })),
      source: 'encoded',
      target: { kind: 'resume' },
    },
  ] as const)('keeps the start target when the playback position is unknown: $name', ({ current, source, target }) => {
    const next = selectPlaybackSource(current(), source, undefined, 12_500)

    expect(next).toMatchObject({ kind: 'player', source, target })
  })
})
