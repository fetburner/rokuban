import { describe, expect, it } from 'vitest'
import { requireValue } from '@/test/require-value'

import type { Recording, StorageRoot } from '@/api/generated'
import { recordingMedia } from '@/test/recording-media'
import {
  estimateAverageBitrate,
  encodePendingWindowMs,
  estimateStorageForecast,
  findMediaRoots,
  forecastAvailableBytes,
  isObservationStale,
  recentBitrateSamples,
  scheduleConsumption,
  upcomingReservationSchedule,
  type UpcomingReservation,
} from '@/lib/storage-forecast'

/** recording は `recentBitrateSamples` のテスト用に最小限の Recording を組む。 */
function recording(overrides: Partial<Recording> = {}): Recording {
  return {
    id: 1,
    site: 'default',
    source: 'manual',
    serviceName: 'test',
    channelType: 'GR',
    channel: '1',
    networkId: 1,
    serviceId: 1,
    eventId: 1,
    title: 'test',
    startAt: '2026-08-01T00:00:00Z',
    durationMs: 1_800_000,
    status: 'finished',
    keepOriginal: 'always',
    media: recordingMedia(overrides.id ?? 1, overrides.encodedAssets),
    cmDetection: { state: 'disabled' },
    createdAt: '2026-08-01T00:00:00Z',
    sizeBytes: 900_000_000,
    ...overrides,
  }
}

/** reservation は `upcomingReservationSchedule` のテスト用の最小限の予約。 */
function reservation(overrides: Partial<UpcomingReservation> = {}): UpcomingReservation {
  return {
    startAt: '2026-08-13T00:00:00Z',
    durationMs: 1_800_000,
    skip: false,
    ...overrides,
  }
}

describe('recentBitrateSamples', () => {
  it('finished かつ sizeBytes ありの録画だけを標本にする', () => {
    const recordings = [
      recording({ id: 1, status: 'finished', sizeBytes: 100 }),
      // 録画中: 途中経過の sizeBytes を含めると平均が偏るので除外
      recording({ id: 2, status: 'recording', sizeBytes: 50 }),
      // 失敗: durationMs（全尺）に対して sizeBytes が途中までしか無い
      recording({ id: 3, status: 'failed', sizeBytes: 20 }),
      // キャンセル: sizeBytes が無い
      recording({ id: 4, status: 'canceled', sizeBytes: undefined }),
      // 完了だが原本を取り込めていない: sizeBytes も取り込んだ原本の大きさも無い
      recording({ id: 5, status: 'finished', sizeBytes: undefined }),
      // durationMs が 0: 0 除算を避けるため除外（未文書だったガードをここで固定）
      recording({ id: 6, status: 'finished', sizeBytes: 999, durationMs: 0 }),
    ]

    const samples = recentBitrateSamples(recordings)

    expect(samples).toHaveLength(1)
    expect(samples[0]).toEqual({ sizeBytes: 100, durationMs: 1_800_000 })
  })

  it('録画が 0 件なら標本も 0 件', () => {
    expect(recentBitrateSamples([])).toEqual([])
  })

  // 原本を消す設定では、encode を待つ録画が無い間、直近の録画はどれも原本を消し終えている。
  // sizeBytes のある録画だけを使うと標本が 0 件になり、見込みそのものが出なかった。
  it('直近の録画が原本を消した録画だけでも、取り込んだ原本の大きさで標本にする', () => {
    const recordings = [
      recording({
        id: 1,
        keepOriginal: 'until_encoded',
        sizeBytes: undefined,
        ingest: { state: 'committed', committedSizeBytes: 1_000 },
        encodedAssets: [{ profile: 'h264', sizeBytes: 150 }, { profile: 'av1', sizeBytes: 50 }],
      }),
      recording({
        id: 2,
        keepOriginal: 'until_encoded',
        sizeBytes: undefined,
        ingest: { state: 'committed', committedSizeBytes: 3_000 },
        encodedAssets: [{ profile: 'h264', sizeBytes: 600 }],
      }),
    ]

    const samples = recentBitrateSamples(recordings)

    expect(samples).toEqual([
      { sizeBytes: 1_000, durationMs: 1_800_000, derivedBytes: 200 },
      { sizeBytes: 3_000, durationMs: 1_800_000, derivedBytes: 600 },
    ])
    expect(estimateAverageBitrate(samples)?.sampleSize).toBe(2)
  })

  // 派生物の比の標本は、原本を消し終えた原本を消す設定の録画だけにする。原本が残っている録画は
  // encode の途中かもしれず、比が小さく偏る。
  it('原本がまだある録画・原本を残す設定の録画は、派生物の比の標本にしない', () => {
    const recordings = [
      recording({ id: 1, keepOriginal: 'until_encoded', sizeBytes: 1_000, encodedAssets: [{ profile: 'h264', sizeBytes: 10 }] }),
      recording({
        id: 2,
        keepOriginal: 'always',
        sizeBytes: undefined,
        ingest: { state: 'committed', committedSizeBytes: 1_000 },
        encodedAssets: [{ profile: 'h264', sizeBytes: 10 }],
      }),
      recording({
        id: 3,
        keepOriginal: 'until_encoded',
        sizeBytes: undefined,
        ingest: { state: 'committed', committedSizeBytes: 1_000 },
        encodedAssets: [{ profile: 'h264' }],
      }),
    ]

    expect(recentBitrateSamples(recordings).map((sample) => sample.derivedBytes)).toEqual([undefined, undefined, undefined])
  })
})

describe('estimateAverageBitrate', () => {
  it('標本が 0 件のときは undefined（でっち上げの既定値を置かない）', () => {
    expect(estimateAverageBitrate([])).toBeUndefined()
  })

  it('Σ sizeBytes / Σ durationMs を返す', () => {
    // 900MB/30分 + 300MB/10分 = 1200MB / 40分(2_400_000ms) = 500 bytes/ms
    const estimate = estimateAverageBitrate([
      { sizeBytes: 900_000_000, durationMs: 1_800_000 },
      { sizeBytes: 300_000_000, durationMs: 600_000 },
    ])

    expect(estimate).toBeDefined()
    expect(estimate?.bytesPerMs).toBeCloseTo(500)
    expect(estimate?.sampleSize).toBe(2)
  })
})

describe('estimateAverageBitrate の派生物の比', () => {
  it('原本を消し終えた標本だけから Σ 派生物 / Σ 原本を求める', () => {
    const estimate = estimateAverageBitrate([
      { sizeBytes: 1_000, durationMs: 1_000, derivedBytes: 200 },
      { sizeBytes: 3_000, durationMs: 1_000, derivedBytes: 600 },
      { sizeBytes: 9_000, durationMs: 1_000 },
    ])
    expect(estimate?.bytesPerMs).toBeCloseTo(13_000 / 3_000)
    expect(estimate?.derivedRatio).toBeCloseTo(800 / 4_000)
  })

  it('原本を消し終えた標本が無ければ比を出さない（既定の比を置かない）', () => {
    expect(estimateAverageBitrate([{ sizeBytes: 1_000, durationMs: 1_000 }])?.derivedRatio).toBeUndefined()
  })
})

describe('upcomingReservationSchedule', () => {
  const windowStart = new Date('2026-08-13T00:00:00Z').getTime()
  const windowEnd = new Date('2026-08-20T00:00:00Z').getTime()

  it('skip=true の予約は含めない（reconciler が mirakc に同期しない予約）', () => {
    const reservations = [
      reservation({ durationMs: 1_000_000, skip: false }),
      reservation({ durationMs: 2_000_000, skip: true }),
    ]

    const schedule = upcomingReservationSchedule(reservations, windowStart, windowEnd)

    expect(schedule).toHaveLength(1)
    expect(requireValue(schedule[0]).durationMs).toBe(1_000_000)
  })

  it('窓の外の予約は含めない（半開区間: 開始側は含む、終了側は含まない）', () => {
    const reservations = [
      reservation({ startAt: new Date(windowStart).toISOString(), durationMs: 111 }), // 窓の開始そのもの: 含む
      reservation({ startAt: new Date(windowEnd).toISOString(), durationMs: 222 }), // 窓の終了そのもの: 含まない
      reservation({ startAt: new Date(windowStart - 1).toISOString(), durationMs: 333 }), // 窓の直前: 含まない
      reservation({ startAt: new Date(windowEnd - 1).toISOString(), durationMs: 444 }), // 窓の直前(終了側): 含む
    ]

    const schedule = upcomingReservationSchedule(reservations, windowStart, windowEnd)

    expect(schedule.map((e) => e.durationMs).sort((a, b) => a - b)).toEqual([111, 444])
  })

  it('予約が 0 件なら空配列', () => {
    expect(upcomingReservationSchedule([], windowStart, windowEnd)).toEqual([])
  })

  it('startMs 昇順に整列する（入力の順序に依存しない）', () => {
    const reservations = [
      reservation({ startAt: new Date(windowStart + 5000).toISOString(), durationMs: 5 }),
      reservation({ startAt: new Date(windowStart + 1000).toISOString(), durationMs: 1 }),
      reservation({ startAt: new Date(windowStart + 3000).toISOString(), durationMs: 3 }),
    ]

    const schedule = upcomingReservationSchedule(reservations, windowStart, windowEnd)

    expect(schedule.map((e) => e.durationMs)).toEqual([1, 3, 5])
    expect(schedule.map((e) => e.startMs)).toEqual([
      windowStart + 1000,
      windowStart + 3000,
      windowStart + 5000,
    ])
  })
})

describe('upcomingReservationSchedule の保持の方針', () => {
  it('原本を消す設定の予約に印を付ける。方針の無い予約は原本を残す設定と同じに扱う', () => {
    const windowStartMs = new Date('2026-08-13T00:00:00Z').getTime()
    const events = upcomingReservationSchedule(
      [
        reservation({ startAt: '2026-08-13T01:00:00Z', keepOriginal: 'until_encoded' }),
        reservation({ startAt: '2026-08-13T02:00:00Z', keepOriginal: 'always' }),
        reservation({ startAt: '2026-08-13T03:00:00Z' }),
      ],
      windowStartMs,
      windowStartMs + 7 * 24 * 60 * 60 * 1000,
    )
    expect(events.map((event) => event.untilEncoded ?? false)).toEqual([true, false, false])
  })
})

describe('scheduleConsumption', () => {
  const hour = 60 * 60 * 1000
  const nowMs = new Date('2026-08-13T00:00:00Z').getTime()
  const average = { bytesPerMs: 1, sampleSize: 1, derivedRatio: 0.25 }

  it('原本を残す設定の予約は原本を全部数える（変更前と同じ）', () => {
    const consumption = scheduleConsumption([{ startMs: nowMs, durationMs: 1_000 }], average)
    expect(consumption).toEqual([{ startMs: nowMs, durationMs: 1_000, bytes: 1_000 }])
  })

  // 窓に収まる 2 本は同時に原本が残るので山は 2 本分、窓の外の 3 本目は山を高くしない。
  it('原本を消す設定の予約は、派生物と encode を待つ原本の一時的な山で数える', () => {
    const consumption = scheduleConsumption(
      [
        { startMs: nowMs, durationMs: 1_000, untilEncoded: true },
        { startMs: nowMs + hour, durationMs: 1_000, untilEncoded: true },
        { startMs: nowMs + encodePendingWindowMs, durationMs: 1_000, untilEncoded: true },
      ],
      average,
    )
    expect(consumption.map((event) => event.bytes)).toEqual([250 + 1_000, 250 + 1_000, 250])
    // 和は「派生物の和 + 山」（模擬の peakOriginals と同じ定義）。原本の全量 3_000 より小さい。
    expect(consumption.reduce((sum, event) => sum + event.bytes, 0)).toBe(3 * 250 + 2_000)
  })

  // 窓は半開区間 (開始 - 窓, 開始]。ちょうど窓の長さだけ前の予約の原本は山に入らない（上のテストの 3 本目）。
  it('窓の長さより 1ms 短い間隔の予約は、同じ山に入る（境界）', () => {
    const justInside = scheduleConsumption(
      [
        { startMs: nowMs, durationMs: 1_000, untilEncoded: true },
        { startMs: nowMs + encodePendingWindowMs - 1, durationMs: 1_000, untilEncoded: true },
      ],
      average,
    )
    expect(justInside.map((event) => event.bytes)).toEqual([1_250, 1_250])
  })

  it('原本を残す設定の予約は山に入らない', () => {
    const consumption = scheduleConsumption(
      [
        { startMs: nowMs, durationMs: 1_000 },
        { startMs: nowMs + hour, durationMs: 1_000, untilEncoded: true },
      ],
      average,
    )
    expect(consumption.map((event) => event.bytes)).toEqual([1_000, 1_250])
  })

  it('派生物の比が無ければ、原本を消す設定の予約も原本を全部数える', () => {
    const consumption = scheduleConsumption(
      [{ startMs: nowMs, durationMs: 1_000, untilEncoded: true }],
      { bytesPerMs: 1, sampleSize: 1 },
    )
    expect(consumption.map((event) => event.bytes)).toEqual([1_000])
  })
})

describe('forecastAvailableBytes', () => {
  const nowMs = new Date('2026-08-13T12:00:00Z').getTime()
  const root = (observedAgoMs: number, written?: number) => ({
    availableBytes: 1_000,
    observedAt: new Date(nowMs - observedAgoMs).toISOString(),
    ...(written === undefined ? {} : { writtenBytesSinceObservedAt: written }),
  })

  it('観測が新しいときは観測の空きのまま（変更前の見込みと同じ）', () => {
    expect(forecastAvailableBytes(root(60 * 60 * 1000, 300), nowMs)).toBe(1_000)
  })

  it('観測が古いときは、観測の後に書いた量を引く', () => {
    expect(forecastAvailableBytes(root(60 * 60 * 1000 + 1, 300), nowMs)).toBe(700)
  })

  it('観測の後に消した量の方が多ければ空きが増える', () => {
    expect(forecastAvailableBytes(root(2 * 60 * 60 * 1000, -200), nowMs)).toBe(1_200)
  })

  it('書いた量が省かれた応答では観測の空きのまま', () => {
    expect(forecastAvailableBytes(root(2 * 60 * 60 * 1000), nowMs)).toBe(1_000)
  })
})

describe('isObservationStale', () => {
  const observedAt = '2026-08-13T00:00:00Z'
  const observedAtMs = new Date(observedAt).getTime()

  it('しきい値以内なら古くない', () => {
    expect(isObservationStale(observedAt, observedAtMs + 1000, 60_000)).toBe(false)
  })

  it('しきい値ちょうどは古いとしない（境界値。> であって >= ではない）', () => {
    expect(isObservationStale(observedAt, observedAtMs + 60_000, 60_000)).toBe(false)
  })

  it('しきい値を 1ms でも超えたら古い', () => {
    expect(isObservationStale(observedAt, observedAtMs + 60_001, 60_000)).toBe(true)
  })
})

describe('findMediaRoots', () => {
  const scratch: StorageRoot = {
    store: 'takamatsu',
    root: 'scratch',
    path: '/scratch',
    totalBytes: 1,
    usedBytes: 1,
    availableBytes: 1,
    observedAt: '2026-08-13T00:00:00Z',
  }
  const media: StorageRoot = {
    store: 'takamatsu',
    root: 'media',
    path: '/media',
    totalBytes: 2,
    usedBytes: 2,
    availableBytes: 2,
    observedAt: '2026-08-13T00:00:00Z',
  }
  const otherMedia: StorageRoot = { ...media, store: 'tokyo', path: '/tokyo-media', availableBytes: 3 }

  it('media root を置き場ごとに返す（先頭だけに切り詰めない）', () => {
    expect(findMediaRoots([scratch, media])).toEqual([media])
    expect(findMediaRoots([media, scratch, otherMedia])).toEqual([media, otherMedia])
  })

  it('media root が無ければ空配列（観測なしで黙る）', () => {
    expect(findMediaRoots([scratch])).toEqual([])
    expect(findMediaRoots([])).toEqual([])
  })
})

describe('estimateStorageForecast', () => {
  const nowMs = new Date('2026-08-13T00:00:00Z').getTime()

  it('録画実績が 0 件（averageBitrate が undefined）のときは見込みを出さない', () => {
    const forecast = estimateStorageForecast({
      availableBytes: 100,
      averageBitrate: undefined,
      upcomingSchedule: [{ startMs: nowMs, durationMs: 1_000_000 }],
      nowMs,
    })

    expect(forecast.hasEstimate).toBe(false)
    expect(forecast.sampleSize).toBe(0)
    expect(forecast.projectedConsumptionBytes).toBeUndefined()
    expect(forecast.exceedsAvailable).toBe(false)
    expect(forecast.fullAtMs).toBeUndefined()
  })

  // 指摘 1: 予約取得が失敗/未解決（upcomingSchedule が undefined）のときに
  // [] へフォールバックすると「+0 B の見込み」という捏造された肯定を描いてしまう
  // （実際に実ブラウザで再現した）。undefined は [] と区別して hasEstimate: false
  // に落ちることを固定する。
  it('予約の取得が未解決/失敗（upcomingSchedule が undefined）のときは見込みを出さない', () => {
    const forecast = estimateStorageForecast({
      availableBytes: 100,
      averageBitrate: { bytesPerMs: 1, sampleSize: 5 },
      upcomingSchedule: undefined,
      nowMs,
    })

    expect(forecast.hasEstimate).toBe(false)
    expect(forecast.sampleSize).toBe(0)
    expect(forecast.projectedConsumptionBytes).toBeUndefined()
    expect(forecast.exceedsAvailable).toBe(false)
    expect(forecast.fullAtMs).toBeUndefined()
  })

  // 指摘 2: 予約が正当に 0 件（upcomingSchedule が空配列。取得は成功したが窓の中に
  // 予約が無い）のときは「算出不能」ではなく「算出した結果が 0」。
  // 上のテストと区別できることをここで固定する（区別できないと指摘 1 の直し方
  // ---undefined を通す--- がここでも [] にフォールバックしてしまい退行する）。
  it('予約が正当に 0 件のときは見込み消費 0 として算出する（算出不能とは区別する）', () => {
    const forecast = estimateStorageForecast({
      availableBytes: 100,
      averageBitrate: { bytesPerMs: 1, sampleSize: 5 },
      upcomingSchedule: [],
      nowMs,
    })

    expect(forecast.hasEstimate).toBe(true)
    expect(forecast.projectedConsumptionBytes).toBe(0)
    expect(forecast.exceedsAvailable).toBe(false)
    expect(forecast.fullAtMs).toBeUndefined()
  })

  it('見込み消費が残量に収まるときは満杯見込み日を出さない（「足りる」は主張しない）', () => {
    const forecast = estimateStorageForecast({
      availableBytes: 1_000,
      averageBitrate: { bytesPerMs: 1, sampleSize: 5 }, // 1 byte/ms
      upcomingSchedule: [{ startMs: nowMs, durationMs: 500 }], // 500 bytes 消費見込み < 1000
      nowMs,
    })

    expect(forecast.hasEstimate).toBe(true)
    expect(forecast.sampleSize).toBe(5)
    expect(forecast.projectedConsumptionBytes).toBe(500)
    expect(forecast.exceedsAvailable).toBe(false)
    expect(forecast.fullAtMs).toBeUndefined()
  })

  it('見込み消費がちょうど残量と等しいときも超過とはしない（境界値）', () => {
    const forecast = estimateStorageForecast({
      availableBytes: 500,
      averageBitrate: { bytesPerMs: 1, sampleSize: 5 },
      upcomingSchedule: [{ startMs: nowMs, durationMs: 500 }], // 500 bytes 消費見込み === 500 残量
      nowMs,
    })

    expect(forecast.exceedsAvailable).toBe(false)
    expect(forecast.fullAtMs).toBeUndefined()
  })

  it('複数予約に累積し、閾値を超えた予約の途中で交差する', () => {
    // event1: 100 bytes（cumulative 0→100、まだ超えない）
    // event2: 100 bytes（cumulative 100→200、150 で交差 = event2 の 50% 地点）
    const event1Start = nowMs + 1_000
    const event2Start = nowMs + 2_000
    const forecast = estimateStorageForecast({
      availableBytes: 150,
      averageBitrate: { bytesPerMs: 1, sampleSize: 2 },
      upcomingSchedule: [
        { startMs: event1Start, durationMs: 100 },
        { startMs: event2Start, durationMs: 100 },
      ],
      nowMs,
    })

    expect(forecast.exceedsAvailable).toBe(true)
    expect(forecast.projectedConsumptionBytes).toBe(200)
    expect(forecast.fullAtMs).toBe(event2Start + 50)
  })

  // 指摘 4: 一様分布の仮定を置くと、予約が窓の後半に集中しているケースで
  // 実際より早い満杯見込み日を出してしまう（過大警告）。実際の開始時刻を辿れば、
  // 消費が始まるまでは残量が減らないので満杯見込みはその予約の中に来る。
  it('予約が窓の終盤 1 件に集中しているとき、満杯見込みはその予約の中（終盤）になる', () => {
    const sevenDaysMs = 7 * 24 * 60 * 60 * 1000
    const lateStart = nowMs + sevenDaysMs - 1_000 // 窓の終盤（残り1秒の時点）で開始
    const forecast = estimateStorageForecast({
      availableBytes: 100,
      averageBitrate: { bytesPerMs: 2, sampleSize: 1 }, // 2 bytes/ms
      upcomingSchedule: [{ startMs: lateStart, durationMs: 1_000 }], // 2_000 bytes > 100
      nowMs,
    })

    expect(forecast.exceedsAvailable).toBe(true)
    // 一様分布なら (100/2000)*7日 ≈ 0.35日後（今日〜明日）と出てしまうところ、
    // 実際の開始時刻に沿えば「窓の終盤」に来る。
    expect(forecast.fullAtMs).toBeDefined()
    expect(forecast.fullAtMs! - nowMs).toBeGreaterThan(sevenDaysMs - 2_000)
    expect(forecast.fullAtMs! - lateStart).toBeCloseTo(50) // 100/2000 = 5% × 1000ms = 50ms
  })

  // 指摘 4 の逆方向（過小警告、危険な方向）: 予約が窓の冒頭 1 件に集中している
  // とき、一様分布は「まだ何日か先」と出してしまうが、実際は今日中に満杯になる。
  it('予約が窓の冒頭 1 件に集中しているとき、満杯見込みは今日（冒頭）になる', () => {
    const forecast = estimateStorageForecast({
      availableBytes: 100,
      averageBitrate: { bytesPerMs: 2, sampleSize: 1 }, // 2 bytes/ms
      upcomingSchedule: [{ startMs: nowMs, durationMs: 1_000 }], // 2_000 bytes > 100
      nowMs,
    })

    expect(forecast.exceedsAvailable).toBe(true)
    // 一様分布なら (100/2000)*7日 ≈ 6 時間ではなく数日先と出てしまうところ、
    // 実際は開始直後（今日）に交差する。
    expect(forecast.fullAtMs! - nowMs).toBeCloseTo(50) // 100/2000 = 5% × 1000ms = 50ms
    expect(forecast.fullAtMs! - nowMs).toBeLessThan(60 * 60 * 1000) // 1 時間以内
  })

  it('availableBytes が既に負で schedule が空でも例外にせず nowMs にフォールバックする', () => {
    const forecast = estimateStorageForecast({
      availableBytes: -10,
      averageBitrate: { bytesPerMs: 1, sampleSize: 1 },
      upcomingSchedule: [],
      nowMs,
    })

    expect(forecast.exceedsAvailable).toBe(true)
    expect(forecast.fullAtMs).toBe(nowMs)
  })

  // 既知の残存近似（レビューで発見。実装は変えず、doc に近似として明記した
  // --- モジュール doc の近似 3「重なる予約を直列として扱う」参照）。
  // `projectedFullAtMs` は予約を startMs 昇順の直列として消費を積み上げるため、
  // 実際に並行して録画される予約（複数チューナー構成では普通）どうしの重なりを
  // 見ない。ここでは実装を固定するのではなく、**この近似がどちらの方向にも
  // 振れることそのもの**を固定する（一方向の保証を書かないための裏付け）。
  it('原本を消す設定の予約は、原本の全量ではなく派生物と一時的な山で満杯を判定する', () => {
    const hour = 60 * 60 * 1000
    const schedule = upcomingReservationSchedule(
      [0, 30, 60, 90].map((h) =>
        reservation({ startAt: new Date(nowMs + h * hour).toISOString(), durationMs: 1_000, keepOriginal: 'until_encoded' }),
      ),
      nowMs,
      nowMs + 7 * 24 * hour,
    )
    const withRatio = estimateStorageForecast({
      availableBytes: 3_000,
      averageBitrate: { bytesPerMs: 1, sampleSize: 4, derivedRatio: 0.2 },
      upcomingSchedule: schedule,
      nowMs,
    })
    // 派生物 4 × 200 + 山 1 本分 1_000 = 1_800 < 3_000。原本の全量（4_000）なら超えていた。
    expect(withRatio.projectedConsumptionBytes).toBe(1_800)
    expect(withRatio.exceedsAvailable).toBe(false)

    const tight = estimateStorageForecast({
      availableBytes: 1_500,
      averageBitrate: { bytesPerMs: 1, sampleSize: 4, derivedRatio: 0.2 },
      upcomingSchedule: schedule,
      nowMs,
    })
    // 1 本目で 1_200、2 本目の派生物 200 を積んで 1_400、3 本目の途中で 1_500 を超える。
    expect(tight.exceedsAvailable).toBe(true)
    expect(tight.fullAtMs).toBe(nowMs + 60 * hour + 500)
  })

  // 観測の後に書いた量を引いた空きは負になりうる（観測の停止中にディスクを増やした等）。
  // 比例配分の割合が負になり、予約の開始より前や過去の日時を出していた。
  it('空きが 0 以下なら、満杯の日時は今になる（予約の開始より前や過去にしない）', () => {
    const hour = 60 * 60 * 1000
    for (const availableBytes of [0, -40_000]) {
      const forecast = estimateStorageForecast({
        availableBytes,
        averageBitrate: { bytesPerMs: 1, sampleSize: 1 },
        upcomingSchedule: [{ startMs: nowMs + 2 * hour, durationMs: 30 * 60 * 1000 }],
        nowMs,
      })
      expect(forecast.exceedsAvailable).toBe(true)
      expect(forecast.fullAtMs).toBe(nowMs)
    }
  })

  // 観測が止まっていても、観測の後に書いた量を引いた空きで満杯の日時を出す。
  it('観測が古いとき、観測の後に書いた量を引いた空きで満杯の日時が出る', () => {
    const observedAt = new Date(nowMs - 3 * 60 * 60 * 1000).toISOString()
    const root = { availableBytes: 1_000, observedAt, writtenBytesSinceObservedAt: 700 }
    const input = {
      averageBitrate: { bytesPerMs: 1, sampleSize: 1 },
      upcomingSchedule: [{ startMs: nowMs + 1_000, durationMs: 500 }],
      nowMs,
    }

    expect(estimateStorageForecast({ ...input, availableBytes: root.availableBytes }).fullAtMs).toBeUndefined()
    const corrected = estimateStorageForecast({ ...input, availableBytes: forecastAvailableBytes(root, nowMs) })
    expect(corrected.fullAtMs).toBe(nowMs + 1_000 + 300)
  })

  it('既知の近似: 同時開始の複数予約は直列消費として扱われ、実際より遅い満杯見込みを出す（過小警告・危険な方向）', () => {
    const sixHours = 6 * 60 * 60 * 1000
    const forecast = estimateStorageForecast({
      availableBytes: 10_000_000,
      averageBitrate: { bytesPerMs: 1, sampleSize: 1 },
      // 同時開始の 6 時間予約 2 本。実際は並行録画で 2 bytes/ms の合成レートに
      // なるが、直列近似は 1 本目の 1 bytes/ms のレートのまま計算する。
      upcomingSchedule: [
        { startMs: nowMs, durationMs: sixHours },
        { startMs: nowMs, durationMs: sixHours },
      ],
      nowMs,
    })

    // 直列近似の報告値（実測: 2.7778 時間）。
    expect(forecast.fullAtMs! - nowMs).toBeCloseTo(10_000_000)
    // 真値（合成レート 2 bytes/ms で 10_000_000 / 2 = 5_000_000ms ≈ 1.3889 時間）
    // より確実に遅い --- 直列近似は実際より「まだ時間がある」と見せてしまう。
    const trueMs = 10_000_000 / 2
    expect(forecast.fullAtMs! - nowMs).toBeGreaterThan(trueMs)
  })

  it('既知の近似: 長い予約に短い予約が重なると、実際より早い満杯見込みを出す（過大警告・安全側だが不正確）', () => {
    const twentyFourHours = 24 * 60 * 60 * 1000
    const thirtyMin = 30 * 60 * 1000
    const forecast = estimateStorageForecast({
      availableBytes: 87_000_000,
      averageBitrate: { bytesPerMs: 1, sampleSize: 1 },
      // 24 時間予約の冒頭に 30 分予約が重なる。直列近似は 24 時間予約の
      // バイト数を積んだ「後」に 30 分予約のバイト数を積むため、実際の
      // 重なり（先頭 30 分だけ合成レート 2 bytes/ms）とは別の場所で交差する。
      upcomingSchedule: [
        { startMs: nowMs, durationMs: twentyFourHours },
        { startMs: nowMs, durationMs: thirtyMin },
      ],
      nowMs,
    })

    // 直列近似の報告値（実測: 0.1667 時間 = 10 分）。
    expect(forecast.fullAtMs! - nowMs).toBeCloseTo(600_000)
    // 真値: 先頭 30 分は合成レート 2 bytes/ms、以降は 24 時間予約のみの
    // 1 bytes/ms。87_000_000 バイトに達するのは
    // 1_800_000（重複区間で消費）+ 83_400_000（単独区間、レート 1）=
    // 85_200_000ms ≈ 23.6667 時間後。
    const trueMs = 1_800_000 + 83_400_000
    expect(forecast.fullAtMs! - nowMs).toBeLessThan(trueMs)
  })
})
