import { describe, expect, it } from 'vitest'

import type { Recording } from '@/api/generated'
import { recordingMedia } from '@/test/recording-media'
import {
  chooseHomeHero,
  continueRowsToShow,
  homeContinueRest,
  homeNewArrivals,
  type HeroSource,
} from '@/lib/home-selection'

function recording(
  id: number,
  startAt: string,
  overrides: Partial<Recording> = {},
): Recording {
  return {
    id,
    site: 'default',
    source: 'manual',
    serviceName: 'テスト局',
    channelType: 'GR',
    channel: '27',
    networkId: 1,
    serviceId: 2,
    eventId: id,
    title: `録画 ${id}`,
    startAt,
    durationMs: 60_000,
    status: 'finished',
    keepOriginal: 'always',
    media: recordingMedia(overrides.id ?? id, overrides.encodedAssets),
    cmDetection: { state: 'disabled' },
    createdAt: startAt,
    sizeBytes: 100,
    ...overrides,
  }
}

const ok = (items: Recording[]): HeroSource => ({ pending: false, error: false, items })
const pending: HeroSource = { pending: true, error: false, items: [] }
const failed: HeroSource = { pending: false, error: true, items: [] }

describe('ホームの「次に見る 1 本」', () => {
  it('続きからの先頭を完了録画より優先する', () => {
    const continuation = recording(1, '2026-09-01T00:00:00Z', { resumePositionMs: 120_000 })
    const newest = recording(2, '2026-10-01T00:00:00Z')
    expect(chooseHomeHero(ok([continuation]), ok([newest]))).toEqual({
      recording: continuation,
      kind: 'continue',
    })
  })

  it('再生可能で未視聴のうち放送日時が最新の完了録画へフォールバックする', () => {
    const old = recording(1, '2026-09-01T00:00:00Z')
    const watched = recording(2, '2026-10-03T00:00:00Z', { watchedAt: '2026-10-04T00:00:00Z' })
    const latest = recording(3, '2026-10-02T00:00:00Z')
    const unavailable = recording(4, '2026-10-05T00:00:00Z', { sizeBytes: undefined })

    expect(chooseHomeHero(ok([]), ok([old, watched, latest, unavailable]))).toEqual({
      recording: latest,
      kind: 'unwatched',
    })
  })

  it('両クエリが解決するまで決めず、候補が無い場合は null にする', () => {
    expect(chooseHomeHero(pending, ok([]))).toBeUndefined()
    expect(chooseHomeHero(ok([]), pending)).toBeUndefined()
    expect(chooseHomeHero(ok([]), ok([]))).toBeNull()
  })

  it('取得失敗: 続きからがあれば完了側の失敗に依らず選び、確認できなければフォールバックしない', () => {
    const continuation = recording(1, '2026-09-01T00:00:00Z')
    const newest = recording(2, '2026-10-01T00:00:00Z')
    expect(chooseHomeHero(ok([continuation]), failed)).toEqual({ recording: continuation, kind: 'continue' })
    expect(chooseHomeHero(ok([]), failed)).toBeNull()
    expect(chooseHomeHero(failed, ok([newest]))).toBeNull()
  })

  it('ほかの新着は未視聴で再生できる完了録画を放送日時の新しい順に並べ、続きからの録画を混ぜない', () => {
    const hero = recording(1, '2026-10-01T00:00:00Z')
    const continuation = recording(2, '2026-09-01T00:00:00Z')
    const newest = recording(3, '2026-10-03T00:00:00Z')
    const rest = recording(4, '2026-10-02T00:00:00Z')
    const watched = recording(5, '2026-10-04T00:00:00Z', { watchedAt: '2026-10-05T00:00:00Z' })

    // 続きからの録画は完了録画の一覧にも入るので、主役と続きからの 2 件目を除く
    expect(homeNewArrivals([hero, continuation], [hero, continuation, newest, rest, watched], hero.id, 6)).toEqual([
      newest,
      rest,
    ])
    expect(homeNewArrivals([hero, continuation], [newest, rest], hero.id, 1)).toEqual([newest])
  })

  it('ほかの新着は重複を除き、limit で切る', () => {
    const hero = recording(1, '2026-10-01T00:00:00Z')
    const first = recording(2, '2026-10-03T00:00:00Z')
    const second = recording(3, '2026-10-02T00:00:00Z')

    expect(homeNewArrivals([hero], [first, second, first], hero.id, 6)).toEqual([first, second])
    expect(homeNewArrivals([hero], [first, second], hero.id, 1)).toEqual([first])
  })

  it('ほかの続きからは続きからのうち主役を除き、API の順を保つ', () => {
    const hero = recording(1, '2026-10-01T00:00:00Z')
    const second = recording(2, '2026-09-01T00:00:00Z')
    const third = recording(3, '2026-08-01T00:00:00Z')

    expect(homeContinueRest([second, hero, third], hero.id)).toEqual([second, third])
    expect(homeContinueRest([hero], hero.id)).toEqual([])
  })

  it('ほかの続きからの行数は、縦積みなら 3 行まで、幅があれば入る行を出す', () => {
    // 縦積み（phone）は 3 行まで。残りは「あと N 本」で開く
    expect(continueRowsToShow(5, null, 40)).toBe(3)
    expect(continueRowsToShow(2, null, 40)).toBe(2)
    // 全部入るなら全部
    expect(continueRowsToShow(3, 200, 40)).toBe(3)
    // 一部だけなら、「あと N 本」の行の分を空けて入る行を出す（floor(180/40) - 1 = 3）
    expect(continueRowsToShow(5, 180, 40)).toBe(3)
    expect(continueRowsToShow(10, 200, 40)).toBe(4)
    // ほぼ入らなくても 1 行は出す
    expect(continueRowsToShow(5, 50, 40)).toBe(1)
    expect(continueRowsToShow(5, 0, 40)).toBe(1)
  })
})
