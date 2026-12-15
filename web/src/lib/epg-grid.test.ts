import { describe, expect, it } from 'vitest'
import { requireValue } from '@/test/require-value'

import type { Service } from '@/api/generated'
import {
  axisHeightPx,
  channelTypeLabel,
  epgColumnWidthPx,
  groupByChannelType,
  groupProgramsByService,
  hasLoadingRangeToward,
  hourTicks,
  neighborProgram,
  orderServices,
  pxToTime,
  scaledScrollTopPx,
  spanToPx,
  timeToPx,
  visibleColumnRange,
  visibleTimeWindow,
  type TimeAxis,
} from '@/lib/epg-grid'

/**
 * 軸はローカル時刻の 0 時基準で作る（`hourTicks` がローカルの毎時 0 分を返すため、
 * epoch 直値で組むとテストがタイムゾーン依存になる）。
 */
const dayStart = new Date(2026, 6, 25, 0, 0, 0, 0)

const axis: TimeAxis = {
  startMs: dayStart.getTime(),
  endMs: dayStart.getTime() + 24 * 3_600_000,
  pxPerHour: 120,
}

/** at は軸の開始からの分数を epoch ms に直す。 */
function at(minutes: number): number {
  return axis.startMs + minutes * 60_000
}

describe('epgColumnWidthPx', () => {
  it('列数で割った幅を 176px から 260px の範囲に収める', () => {
    expect(epgColumnWidthPx(800, 4)).toBe(200)
    expect(epgColumnWidthPx(600, 4)).toBe(176)
    expect(epgColumnWidthPx(1200, 4)).toBe(260)
  })

  it('20 列が収まらなければ最小幅を保つ', () => {
    expect(epgColumnWidthPx(2560, 20)).toBe(176)
  })
})

describe('時間軸の写像', () => {
  it('軸の高さは 1 時間あたりの高さ x 時間数', () => {
    expect(axisHeightPx(axis)).toBe(24 * 120)
  })

  it('時刻は軸の先頭からの距離になる', () => {
    expect(timeToPx(axis, axis.startMs)).toBe(0)
    expect(timeToPx(axis, at(30))).toBe(60)
    expect(timeToPx(axis, at(19 * 60))).toBe(19 * 120)
  })

  it('軸の外の時刻もクランプせずに写す（はみ出しを呼び出し側が判定できる）', () => {
    expect(timeToPx(axis, at(-60))).toBe(-120)
    expect(timeToPx(axis, at(25 * 60))).toBe(25 * 120)
  })

  it('pxToTime は timeToPx の逆写像', () => {
    expect(pxToTime(axis, 0)).toBe(axis.startMs)
    expect(pxToTime(axis, 19 * 120)).toBe(at(19 * 60))
  })

  it('縮尺変更後もヘッダ下端に来ていた時刻を保つ scrollTop を返す', () => {
    // sticky ヘッダ（36px）はフローに高さを占めたまま貼り付くので、scrollTop は
    // ヘッダ下端に来る軸上 px とそのまま一致する（オフセット 0）。軸の 10:00
    // （起点から 10 時間）は scrollTop = 1200px でヘッダ下端に来ている。
    // 120 -> 240 では scrollTop をそのまま 2 倍する。
    expect(scaledScrollTopPx(1200, 120, 240)).toBe(2400)
    expect(scaledScrollTopPx(2400, 240, 120)).toBe(1200)
  })

  it('不正な縮尺はスクロール位置を壊さない', () => {
    expect(scaledScrollTopPx(120, 0, 240)).toBe(120)
    expect(scaledScrollTopPx(-10, 120, 240)).toBe(0)
    expect(scaledScrollTopPx(Number.NaN, 120, 240)).toBe(0)
  })
})

describe('spanToPx', () => {
  it('区間の高さは放送時間に比例する', () => {
    expect(spanToPx(axis, at(19 * 60), at(20 * 60))).toEqual({ topPx: 2280, heightPx: 120 })
    // 30 分 = 60px、5 分 = 10px。下限を設けないので短い番組は本当に短い
    expect(spanToPx(axis, at(19 * 60), at(19 * 60 + 30))).toEqual({ topPx: 2280, heightPx: 60 })
    expect(spanToPx(axis, at(19 * 60), at(19 * 60 + 5))).toEqual({ topPx: 2280, heightPx: 10 })
  })

  it('同時刻に始まる区間は同じ縦位置になる（同時性の符号化）', () => {
    const a = spanToPx(axis, at(19 * 60), at(19 * 60 + 30))
    const b = spanToPx(axis, at(19 * 60), at(21 * 60))
    expect(a?.topPx).toBe(b?.topPx)
    expect(a?.heightPx).not.toBe(b?.heightPx)
  })

  it('軸の外にはみ出す分は切り落とす', () => {
    // 前日 23:00 から当日 1:00 まで（軸の手前が切られる）
    expect(spanToPx(axis, at(-60), at(60))).toEqual({ topPx: 0, heightPx: 120 })
    // 23:30 から翌 0:30 まで（軸の先が切られる）
    expect(spanToPx(axis, at(23 * 60 + 30), at(24 * 60 + 30))).toEqual({
      topPx: 23.5 * 120,
      heightPx: 60,
    })
  })

  it('軸と交差しない区間は null', () => {
    expect(spanToPx(axis, at(-120), at(-60))).toBeNull()
    expect(spanToPx(axis, at(24 * 60), at(25 * 60))).toBeNull()
    // 端で接するだけ（終了時刻 = 軸の開始）も交差ではない
    expect(spanToPx(axis, at(-60), at(0))).toBeNull()
  })
})

describe('hourTicks', () => {
  it('軸に含まれる毎時 0 分を返す', () => {
    const ticks = hourTicks(axis)
    expect(ticks).toHaveLength(24)
    expect(ticks[0]).toEqual({ ms: axis.startMs, topPx: 0 })
    expect(ticks[19]).toEqual({ ms: at(19 * 60), topPx: 19 * 120 })
    expect(new Date(requireValue(ticks[19]).ms).getHours()).toBe(19)
  })

  it('軸の開始が時刻境界でなければ次の 0 分から始まる', () => {
    const shifted: TimeAxis = {
      startMs: at(18 * 60 + 30),
      endMs: at(21 * 60),
      pxPerHour: 120,
    }
    const ticks = hourTicks(shifted)
    expect(ticks.map((t) => new Date(t.ms).getHours())).toEqual([19, 20])
    expect(requireValue(ticks[0]).topPx).toBe(60)
  })
})

describe('visibleTimeWindow', () => {
  it('未計測（高さ 0）なら軸全体を返す', () => {
    expect(visibleTimeWindow(axis, 0, 0, 400)).toEqual({
      startMs: axis.startMs,
      endMs: axis.endMs,
    })
  })

  it('スクロール位置とオーバースキャンから時間帯を出す', () => {
    // 2280px = 19:00 までスクロール、可視 600px = 5 時間、余白 120px = 1 時間
    expect(visibleTimeWindow(axis, 2280, 600, 120)).toEqual({
      startMs: at(18 * 60),
      endMs: at(25 * 60 - 60),
    })
  })

  it('軸の外へははみ出さない', () => {
    const window = visibleTimeWindow(axis, 0, 600, 400)
    expect(window.startMs).toBe(axis.startMs)

    const bottom = visibleTimeWindow(axis, axisHeightPx(axis) - 600, 600, 400)
    expect(bottom.endMs).toBe(axis.endMs)
  })
})

describe('visibleColumnRange', () => {
  it('未計測（幅 0）なら全列を返す', () => {
    expect(visibleColumnRange(40, 176, 0, 0, 1)).toEqual({ start: 0, end: 40 })
  })

  it('見えている列だけをオーバースキャンぶん広げて返す', () => {
    // 列幅 176px、左端 1760px（= 10 列目）、可視 704px（= 4 列）、余白 1 列
    expect(visibleColumnRange(40, 176, 1760, 704, 1)).toEqual({ start: 9, end: 15 })
  })

  it('列の総数と 0 を超えない', () => {
    expect(visibleColumnRange(40, 176, 0, 704, 1)).toEqual({ start: 0, end: 5 })
    expect(visibleColumnRange(6, 176, 0, 4000, 1)).toEqual({ start: 0, end: 6 })
  })
})

describe('groupProgramsByService', () => {
  const program = (programId: number, serviceId: number, startMinutes: number, networkId = 32736) => ({
    site: 'default',
    programId,
    networkId,
    serviceId,
    startAt: new Date(at(startMinutes)).toISOString(),
    endAt: new Date(at(startMinutes + 30)).toISOString(),
  })

  it('サービスごとに開始時刻の昇順で並べ、ms に解決する', () => {
    const grouped = groupProgramsByService([
      program(2, 1024, 19 * 60),
      program(1, 1024, 18 * 60),
      program(3, 2048, 18 * 60),
    ])

    expect([...grouped.keys()].sort()).toEqual(['default:32736:1024', 'default:32736:2048'])
    expect(grouped.get('default:32736:1024')?.map((p) => p.program.programId)).toEqual([1, 2])
    expect(requireValue(grouped.get('default:32736:1024')?.[0]).startMs).toBe(at(18 * 60))
    expect(requireValue(grouped.get('default:32736:1024')?.[0]).endMs).toBe(at(18 * 60 + 30))
    expect(grouped.get('default:32736:2048')?.map((p) => p.program.programId)).toEqual([3])
  })

  it('network が異なれば同じ serviceId でも別のグループにする', () => {
    const grouped = groupProgramsByService([
      program(1, 101, 18 * 60, 4),
      program(2, 101, 18 * 60, 6),
    ])

    expect([...grouped.keys()].sort()).toEqual(['default:4:101', 'default:6:101'])
    expect(grouped.get('default:4:101')?.map((p) => p.program.programId)).toEqual([1])
    expect(grouped.get('default:6:101')?.map((p) => p.program.programId)).toEqual([2])
  })
})

describe('neighborProgram', () => {
  const services = [
    { site: 'default', networkId: 32736, serviceId: 1024 },
    { site: 'default', networkId: 32736, serviceId: 1032 },
    { site: 'default', networkId: 32736, serviceId: 1040 },
  ]

  const program = (programId: number, serviceId: number, startMinutes: number, durationMinutes: number) => ({
    site: 'default',
    programId,
    networkId: 32736,
    serviceId,
    startAt: new Date(at(startMinutes)).toISOString(),
    endAt: new Date(at(startMinutes + durationMinutes)).toISOString(),
  })

  type TestPlacedProgram = {
    program: ReturnType<typeof program>
    startMs: number
    endMs: number
  }

  const current = (
    grouped: ReadonlyMap<string, readonly TestPlacedProgram[]>,
    programId: number,
  ): TestPlacedProgram => {
    for (const candidates of grouped.values()) {
      const found = candidates.find((candidate) => candidate.program.programId === programId)
      if (found) return found
    }
    throw new Error(`program ${programId} not found`)
  }

  it('上下は同列の前後へ移り、空き時間を飛ばす', () => {
    const grouped = groupProgramsByService([
      program(1, 1024, 19 * 60, 30),
      program(2, 1024, 21 * 60, 30),
    ])

    expect(neighborProgram(grouped, services, current(grouped, 1), 'down')?.program.programId).toBe(2)
    expect(neighborProgram(grouped, services, current(grouped, 2), 'up')?.program.programId).toBe(1)
  })

  it('上下は同列で重なる番組も開始時刻順の前後として扱う', () => {
    const grouped = groupProgramsByService([
      program(1, 1024, 19 * 60, 90),
      program(2, 1024, 19 * 60 + 30, 90),
    ])

    expect(neighborProgram(grouped, services, current(grouped, 1), 'down')?.program.programId).toBe(2)
    expect(neighborProgram(grouped, services, current(grouped, 2), 'up')?.program.programId).toBe(1)
  })

  it('上下左右の端では null を返す', () => {
    const grouped = groupProgramsByService([program(1, 1024, 19 * 60, 30)])
    const first = current(grouped, 1)

    expect(neighborProgram(grouped, services, first, 'up')).toBeNull()
    expect(neighborProgram(grouped, services, first, 'down')).toBeNull()
    expect(neighborProgram(grouped, services, first, 'left')).toBeNull()
  })

  it('左右は隣列で開始時刻を含む番組を優先する', () => {
    const grouped = groupProgramsByService([
      program(1, 1024, 19 * 60, 60),
      program(2, 1032, 19 * 60 + 30, 30),
      program(3, 1032, 20 * 60, 30),
    ])

    expect(neighborProgram(grouped, services, current(grouped, 1), 'right')?.program.programId).toBe(2)
    expect(neighborProgram(grouped, services, current(grouped, 2), 'left')?.program.programId).toBe(1)
  })

  it('左右で時刻を含む番組が無ければ開始時刻が近い番組を選ぶ（同距離は早い方）', () => {
    const grouped = groupProgramsByService([
      program(1, 1024, 19 * 60 + 30, 10),
      program(2, 1032, 18 * 60, 30),
      program(3, 1032, 21 * 60, 30),
    ])

    expect(neighborProgram(grouped, services, current(grouped, 1), 'right')?.program.programId).toBe(2)
  })

  it('左右の隣列に番組が無ければ null を返す', () => {
    const grouped = groupProgramsByService([
      program(1, 1024, 19 * 60, 30),
      program(3, 1040, 19 * 60, 30),
    ])

    expect(neighborProgram(grouped, services, current(grouped, 1), 'right')).toBeNull()
  })
})

describe('orderServices', () => {
  const service = (
    serviceId: number,
    channelType: Service['channelType'],
    remoteControlKeyId: number,
  ): Service => ({
    id: 32736 * 100_000 + serviceId,
    networkId: 32736,
    serviceId,
    name: `service ${serviceId}`,
    channelType,
    channel: '27',
    remoteControlKeyId,
    hasLogoData: false,
    hasPrograms: true,
  })

  it('種別 → リモコン番号 → serviceId の全順序で並べる', () => {
    // リモコン番号と serviceId の大小が食い違うように組む（両者が一致する
    // データだと、比較キーを 1 つ落としても結果が変わらず検証にならない）
    const ordered = orderServices([
      service(400, 'BS', 4),
      service(1024, 'GR', 4),
      service(1032, 'GR', 1),
      service(1033, 'GR', 1),
      service(500, 'SKY', 1),
      service(450, 'CS', 1),
    ])

    expect(ordered.map((s) => s.serviceId)).toEqual([1032, 1033, 1024, 400, 450, 500])
  })

  it('入力を破壊しない', () => {
    const input = [service(1032, 'GR', 4), service(1024, 'GR', 1)]
    orderServices(input)
    expect(input.map((s) => s.serviceId)).toEqual([1032, 1024])
  })

  it('同一局が複数 site にあるとき site を tie-breaker にして 0 を返さない', () => {
    const shared = service(101, 'BS', 0)
    const ordered = orderServices([
      { ...shared, site: 'tokyo' },
      { ...shared, site: 'takamatsu' },
    ])
    expect(ordered.map((item) => item.site)).toEqual(['takamatsu', 'tokyo'])
  })

  it('site をリモコン番号より上位の tie-breaker にする（同じ種別の中で site ごとにまとまる）', () => {
    // 実在の東京+高松では NHK 総合(1)・NHK E(2) など両 site で同じリモコン番号の
    // GR 局が並ぶ。リモコン番号を site より先に比べると takamatsu/tokyo が
    // 1 列おきに交互した順（1032, 1024, 1033, 1025）になり、`ProgramGrid` の
    // 連続走検出が 1 列ごとの走を作ってしまう（レビュー指摘）。
    const ordered = orderServices([
      { ...service(1024, 'GR', 2), site: 'tokyo' },
      { ...service(1032, 'GR', 1), site: 'takamatsu' },
      { ...service(1025, 'GR', 2), site: 'takamatsu' },
      { ...service(1033, 'GR', 1), site: 'tokyo' },
    ])
    // site が先に効くので takamatsu の 2 局がまとまり、その後 tokyo の 2 局がまとまる。
    expect(ordered.map((item) => [item.site, item.serviceId])).toEqual([
      ['takamatsu', 1032],
      ['takamatsu', 1025],
      ['tokyo', 1033],
      ['tokyo', 1024],
    ])
  })

  it('並び替え済みのサービスを種別ごとにまとめ、表示名を返す', () => {
    const groups = groupByChannelType(
      orderServices([
        service(400, 'BS', 4),
        service(1024, 'GR', 4),
        service(1032, 'GR', 1),
      ]),
    )

    expect(groups.map((group) => [group.channelType, group.services.map((s) => s.serviceId)])).toEqual([
      ['GR', [1032, 1024]],
      ['BS', [400]],
    ])
    expect(channelTypeLabel('GR')).toBe('地上波')
    expect(channelTypeLabel('UNKNOWN')).toBe('UNKNOWN')
  })
})

describe('hasLoadingRangeToward', () => {
  const hourMs = 3_600_000
  const current = { startMs: 5 * hourMs, endMs: 6 * hourMs }
  const loading = (startHours: number, endHours: number) => ({
    startMs: startHours * hourMs,
    endMs: endHours * hourMs,
    state: 'loading' as const,
  })

  it('下は後ろ、上は前に読み込み中の区間があるときだけ true', () => {
    expect(hasLoadingRangeToward(current, 'down', [loading(6, 24)])).toBe(true)
    expect(hasLoadingRangeToward(current, 'up', [loading(6, 24)])).toBe(false)
    expect(hasLoadingRangeToward(current, 'up', [loading(0, 1)])).toBe(true)
    expect(hasLoadingRangeToward(current, 'down', [loading(0, 1)])).toBe(false)
  })

  it('左右は放送時間と重なる区間だけを数える', () => {
    expect(hasLoadingRangeToward(current, 'right', [loading(6, 24)])).toBe(false)
    expect(hasLoadingRangeToward({ ...current, endMs: 7 * hourMs }, 'left', [loading(6, 24)])).toBe(
      true,
    )
  })

  it('失敗した区間は数えない', () => {
    expect(
      hasLoadingRangeToward(current, 'down', [{ ...loading(6, 24), state: 'error' }]),
    ).toBe(false)
  })
})
