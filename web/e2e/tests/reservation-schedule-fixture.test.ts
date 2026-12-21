import { describe, expect, it } from 'vitest'

import { ListReservationScheduleResponseItem } from '../../src/api/zod.ts'
import { reservationScheduleFixture } from '../lib.mjs'

/** 任意の項目をすべて持つ `GET /api/reservations` の fixture。 */
const fullReservation = {
  site: 'default',
  programId: 101,
  source: 'rule',
  ruleId: 8,
  state: 'active',
  title: '金曜アニメ 第1話',
  serviceName: 'テスト局',
  channelType: 'GR',
  startAt: '2026-12-18T18:00:00+09:00',
  durationMs: 2_700_000,
  skip: true,
  keepOriginal: 'until_encoded',
  series: '金曜アニメ',
  overrides: {},
  createdAt: '2026-12-01T00:00:00+09:00',
  updatedAt: '2026-12-01T00:00:00+09:00',
  dedupMatchRecordingId: 71,
  dedupSimilarity: 0.91,
}

describe('e2e/lib.mjs の reservationScheduleFixture', () => {
  it('任意の項目をすべて持つ fixture を、ReservationScheduleItem の項目だけに写す', () => {
    const [item] = reservationScheduleFixture([fullReservation])
    expect(Object.keys(item).sort()).toEqual(Object.keys(ListReservationScheduleResponseItem.shape).sort())
    expect(ListReservationScheduleResponseItem.safeParse(item).success).toBe(true)
    expect(item.ruleId).toBe(8)
    expect(item.dedupMatchRecordingId).toBe(71)
    expect(item.keepOriginal).toBe('until_encoded')
  })

  it('fixture に無い ruleId・dedupMatchRecordingId・keepOriginal は、null で埋めずにキーごと持たない', () => {
    const { ruleId: _ruleId, dedupMatchRecordingId: _dedup, keepOriginal: _keep, ...manual } = fullReservation
    const [item] = reservationScheduleFixture([{ ...manual, source: 'manual', skip: false }])
    expect('ruleId' in item).toBe(false)
    expect('dedupMatchRecordingId' in item).toBe(false)
    expect('keepOriginal' in item).toBe(false)
  })
})
