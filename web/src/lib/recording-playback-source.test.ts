import { describe, expect, it } from 'vitest'

import {
  isRecordingInputGrowing,
  isRecordingTsGenerationGap,
  selectRecordingPlaybackSource,
} from '@/lib/recording-playback-source'

describe('selectRecordingPlaybackSource', () => {
  it('uses the original TS while a recording is in progress', () => {
    expect(selectRecordingPlaybackSource({
      status: 'recording', hasEncoded: false, hasNonCutEncoded: false, hasPlaybackUrl: true,
    })).toBe('recording-ts')
  })

  it('falls back to an encoded file when playbackUrl is not advertised', () => {
    expect(selectRecordingPlaybackSource({
      status: 'recording', hasEncoded: true, hasNonCutEncoded: true, hasPlaybackUrl: false,
    })).toBe('encoded')
    expect(selectRecordingPlaybackSource({
      status: 'finished', hasEncoded: true, hasNonCutEncoded: true, hasPlaybackUrl: false,
    })).toBe('encoded')
  })

  it('keeps a completed recording on its normal encoded version', () => {
    expect(selectRecordingPlaybackSource({
      status: 'finished', hasEncoded: true, hasNonCutEncoded: true, hasPlaybackUrl: true,
    })).toBe('encoded')
  })

  it('uses the original TS while a finished recording is still ingesting', () => {
    expect(selectRecordingPlaybackSource({
      status: 'finished', ingestState: 'transferring', hasEncoded: true,
      hasNonCutEncoded: true, hasPlaybackUrl: true,
    })).toBe('recording-ts')
  })

  it('falls back to cut encoded media when playbackUrl is unavailable', () => {
    expect(selectRecordingPlaybackSource({
      status: 'finished', hasEncoded: true, hasNonCutEncoded: false, hasPlaybackUrl: false,
    })).toBe('encoded')
  })

  it('returns no source when neither playbackUrl nor an encoded file is available', () => {
    expect(selectRecordingPlaybackSource({
      status: 'recording', hasEncoded: false, hasNonCutEncoded: false, hasPlaybackUrl: false,
    })).toBe('none')
    expect(selectRecordingPlaybackSource({
      status: 'finished', hasEncoded: false, hasNonCutEncoded: false, hasPlaybackUrl: false,
    })).toBe('none')
  })

  it.each(['failed', 'canceled'] as const)('does not play a %s recording', (status) => {
    expect(selectRecordingPlaybackSource({
      status, hasEncoded: true, hasNonCutEncoded: true, hasPlaybackUrl: true,
    })).toBe('none')
  })

  it('does not play a trashed recording', () => {
    expect(selectRecordingPlaybackSource({
      status: 'finished', hasEncoded: true, hasNonCutEncoded: true,
      hasPlaybackUrl: true, isTrashed: true,
    })).toBe('none')
  })
})

describe('isRecordingTsGenerationGap', () => {
  const empty = { hasPlaybackUrl: false }

  it.each([
    ['録画中', { status: 'recording' as const }],
    ['完了後の ingest が pending', { status: 'finished' as const, ingestState: 'pending' as const }],
    ['完了後の ingest が transferring', { status: 'finished' as const, ingestState: 'transferring' as const }],
  ])('%s で playbackUrl が空なら世代の作り直しとして待つ', (_label, input) => {
    expect(isRecordingTsGenerationGap({ ...empty, ...input })).toBe(true)
  })

  it.each([
    ['失敗', { status: 'failed' as const }],
    ['キャンセル', { status: 'canceled' as const }],
    ['取り込み済み', { status: 'finished' as const, ingestState: 'committed' as const }],
    ['ingest の行なし', { status: 'finished' as const }],
    ['ごみ箱の録画中', { status: 'recording' as const, isTrashed: true }],
  ])('%s で空なら次の世代は来ないので待たない', (_label, input) => {
    expect(isRecordingTsGenerationGap({ ...empty, ...input })).toBe(false)
  })

  it('playbackUrl があれば空き状態ではない', () => {
    expect(isRecordingTsGenerationGap({ status: 'recording', hasPlaybackUrl: true })).toBe(false)
  })
})

describe('isRecordingInputGrowing', () => {
  it.each([
    ['録画中', { status: 'recording' as const }, true],
    ['完了後の ingest が pending', { status: 'finished' as const, ingestState: 'pending' as const }, true],
    ['完了後の ingest が transferring', { status: 'finished' as const, ingestState: 'transferring' as const }, true],
    ['取り込み済み（committed）', { status: 'finished' as const, ingestState: 'committed' as const }, false],
    ['取り込みの行なし', { status: 'finished' as const }, false],
    ['失敗', { status: 'failed' as const }, false],
  ])('%s の入力は伸びる（follow）か: %s', (_label, input, expected) => {
    expect(isRecordingInputGrowing(input)).toBe(expected)
  })
})
