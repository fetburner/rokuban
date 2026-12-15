import { describe, expect, it } from 'vitest'

import type { SiteProgram } from '@/lib/all-sites-services'
import { mergeStagePrograms, unloadedGridRanges } from '@/pages/programs-queries'

const hourMs = 3_600_000

function program(programId: number, name: string): SiteProgram {
  return {
    site: 'default',
    programId,
    networkId: 32736,
    serviceId: 1024,
    eventId: programId,
    startAt: new Date(0).toISOString(),
    endAt: new Date(hourMs).toISOString(),
    durationMs: hourMs,
    name,
    description: '',
    genres: [],
    isFree: true,
  }
}

function stage(startHours: number, endHours: number, programs: SiteProgram[] = []) {
  return { startMs: startHours * hourMs, endMs: endHours * hourMs, programs }
}

describe('mergeStagePrograms', () => {
  it('境界をまたいで両方の段に現れた番組は、後に届いた段の版を残す', () => {
    const merged = mergeStagePrograms([
      { programs: [program(1, '先頭の版'), program(2, '先頭だけ')], updatedAt: 20 },
      { programs: [program(1, '残りの版'), program(3, '残りだけ')], updatedAt: 10 },
    ])

    expect(merged.map((p) => [p.programId, p.name])).toEqual([
      [1, '先頭の版'],
      [3, '残りだけ'],
      [2, '先頭だけ'],
    ])
  })

  it('まだ届いていない段は無視する', () => {
    expect(
      mergeStagePrograms([
        { programs: [program(1, '先頭')], updatedAt: 10 },
        { programs: undefined, updatedAt: 0 },
      ]).map((p) => p.programId),
    ).toEqual([1])
  })
})

describe('unloadedGridRanges', () => {
  it('データを持たない段の窓を読み込み中として返す', () => {
    expect(
      unloadedGridRanges([
        { window: stage(0, 6), data: stage(0, 6), isError: false },
        { window: stage(6, 24), data: undefined, isError: false },
      ]),
    ).toEqual([{ startMs: 6 * hourMs, endMs: 24 * hourMs, state: 'loading' }])
  })

  it('失敗した段は error として返す', () => {
    expect(
      unloadedGridRanges([
        { window: stage(0, 6), data: stage(0, 6), isError: false },
        { window: stage(6, 24), data: undefined, isError: true },
      ]),
    ).toEqual([{ startMs: 6 * hourMs, endMs: 24 * hourMs, state: 'error' }])
  })

  it('失敗した段は、データを持っていても error として返す', () => {
    expect(
      unloadedGridRanges([
        { window: stage(0, 6), data: stage(0, 6), isError: false },
        { window: stage(6, 24), data: stage(6, 24), isError: true },
      ]),
    ).toEqual([{ startMs: 6 * hourMs, endMs: 24 * hourMs, state: 'error' }])
  })

  it('正時で窓が 1 時間進んでも、前の窓のデータが覆う範囲は帯にしない', () => {
    // 新しい窓は [1, 25)、placeholder として残る前の窓は [0, 6) と [6, 24)。
    expect(
      unloadedGridRanges([
        { window: stage(1, 7), data: stage(0, 6), isError: false },
        { window: stage(7, 25), data: stage(6, 24), isError: false },
      ]),
    ).toEqual([{ startMs: 24 * hourMs, endMs: 25 * hourMs, state: 'loading' }])
  })

  it('日付を飛んで前の窓と重ならなければ、窓の全体を帯にする', () => {
    expect(
      unloadedGridRanges([
        { window: stage(48, 54), data: stage(0, 6), isError: false },
        { window: stage(54, 72), data: stage(6, 24), isError: false },
      ]),
    ).toEqual([
      { startMs: 48 * hourMs, endMs: 54 * hourMs, state: 'loading' },
      { startMs: 54 * hourMs, endMs: 72 * hourMs, state: 'loading' },
    ])
  })

  it('残りの段が無い窓（EPG の終端の手前）では何も返さない', () => {
    expect(
      unloadedGridRanges([
        { window: stage(0, 4), data: stage(0, 4), isError: false },
        { window: null, data: undefined, isError: false },
      ]),
    ).toEqual([])
  })
})
