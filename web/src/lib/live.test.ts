import { afterEach, describe, expect, it, vi } from 'vitest'
import { requireValue } from '@/test/require-value'

import type { Service } from '@/api/generated'
import {
  classifyLiveLoadError,
  currentProgramWindow,
  formatLiveDiagnostics,
  liveStreamURL,
  pickInitialService,
  remainingProgramMinutes,
  liveProgramAxis,
  scheduledProgramAt,
  programRecordingAccess,
  isRecordedProgramOffset,
  nextProgramBoundaryMs,
  nextProgramRefreshMs,
  validLiveAudio,
} from '@/lib/live'

afterEach(() => {
  vi.unstubAllGlobals()
})

function makeService(overrides: Partial<Service>): Service {
  return {
    id: (overrides.networkId ?? 1) * 100_000 + (overrides.serviceId ?? 1),
    networkId: 1,
    serviceId: 1,
    name: 'test',
    channelType: 'GR',
    channel: '1',
    remoteControlKeyId: 1,
    hasLogoData: false,
    hasPrograms: true,
    ...overrides,
  }
}

describe('pickInitialService', () => {
  it('service（Service.id）が一致するサービスを使う', () => {
    const services = [
      makeService({ networkId: 1, serviceId: 100 }),
      makeService({ networkId: 2, serviceId: 200 }),
    ]
    expect(pickInitialService(services, requireValue(services[1]).id)).toBe(services[1])
  })

  /**
   * issue #291: SI の `serviceId` は network をまたぐと一意でない
   * （Mirakurun が合成 id を発明した理由そのもの）。`Service.id` は
   * `networkId * 100000 + serviceId` の合成なので、同じ `serviceId` を 2 つの
   * network が持つ構成でも id 自体が別の値になり、正しい方を区別できることを
   * 固定する。
   */
  it('同じ serviceId を 2 network が持っていても Service.id で正しい方を選ぶ', () => {
    const services = [
      makeService({ networkId: 1, serviceId: 100, name: 'network 1 の局' }),
      makeService({ networkId: 2, serviceId: 100, name: 'network 2 の局' }),
    ]
    expect(pickInitialService(services, requireValue(services[1]).id)?.name).toBe('network 2 の局')
    expect(pickInitialService(services, requireValue(services[0]).id)?.name).toBe('network 1 の局')
  })

  it('同じ Service.id が複数 site にあるとき requestedSite で正しい方を選ぶ', () => {
    const shared = makeService({ networkId: 4, serviceId: 101, name: '共有BS' })
    const services = [
      { ...shared, site: 'tokyo' },
      { ...shared, site: 'takamatsu' },
    ]
    expect(pickInitialService(services, shared.id, 'takamatsu')).toBe(services[1])
    expect(pickInitialService(services, shared.id, 'tokyo')).toBe(services[0])
  })

  /**
   * `service` が一覧のどの `Service.id` とも一致しないとき（無効な id・
   * 未取得・EPG から消えた局を指す古いリンク）は番組を持つ先頭にフォールバック
   * する。
   *
   * **要求値は「一覧の `serviceId` と一致するが `Service.id` とは一致しない」
   * `1` にする**（`serviceId: 1` の局は `id: 100001`）--- ここを `999_999` の
   * ような「どちらにも一致しない値」にすると、`s.id === requestedId` を
   * `s.serviceId === requestedId` に緩める変異でも同じフォールバックに落ちて
   * 通ってしまう（実測でこのテストだけ通り続けた）。`1` なら変異は
   * `hasPrograms: false` の先頭を返して落ちる。
   */
  it('要求した id が一覧のどの Service.id とも一致しなければ番組を持つ先頭にフォールバックする', () => {
    const services = [
      makeService({ serviceId: 1, hasPrograms: false }),
      makeService({ serviceId: 2, hasPrograms: true }),
    ]
    expect(pickInitialService(services, 1)).toBe(services[1])
  })

  it('未指定でも番組を持つ先頭にフォールバックする', () => {
    const services = [
      makeService({ serviceId: 1, hasPrograms: false }),
      makeService({ serviceId: 2, hasPrograms: true }),
    ]
    expect(pickInitialService(services, undefined)).toBe(services[1])
  })

  it('番組を持つサービスが無ければ先頭を使う', () => {
    const services = [
      makeService({ serviceId: 5, hasPrograms: false }),
      makeService({ serviceId: 6, hasPrograms: false }),
    ]
    expect(pickInitialService(services, undefined)).toBe(services[0])
  })

  it('サービスが 1 件も無ければ undefined', () => {
    expect(pickInitialService([], 1)).toBeUndefined()
  })
})

describe('currentProgramWindow', () => {
  it('start は now、end は windowMs 後', () => {
    const nowMs = new Date('2026-08-08T10:00:00.000Z').getTime()
    expect(currentProgramWindow(nowMs, 60_000)).toEqual({
      start: '2026-08-08T10:00:00.000Z',
      end: '2026-08-08T10:01:00.000Z',
    })
  })

  it('windowMs を省略すると 60 秒幅になる', () => {
    const nowMs = new Date('2026-08-08T10:00:00.000Z').getTime()
    const { start, end } = currentProgramWindow(nowMs)
    expect(new Date(end).getTime() - new Date(start).getTime()).toBe(60_000)
  })
})

describe('live program axis and boundaries', () => {
  const start = '2026-10-02T10:00:00.000Z'
  const recordingLate = '2026-10-02T10:03:00.000Z'

  it('shows a positive textual remainder until the scheduled end, rounded up', () => {
    const end = '2026-10-02T10:45:00.000Z'
    expect(remainingProgramMinutes(end, Date.parse('2026-10-02T10:20:00.001Z'))).toBe(25)
    expect(remainingProgramMinutes(end, Date.parse('2026-10-02T10:44:59.999Z'))).toBe(1)
    expect(remainingProgramMinutes(end, Date.parse('2026-10-02T10:46:00.000Z'))).toBe(0)
    expect(remainingProgramMinutes('not-a-date', 0)).toBeNull()
  })

  it('hides start-over and disables the axis when the programme has no recording', () => {
    const access = programRecordingAccess(undefined, start, undefined)
    expect(access).toEqual({ canStartOver: false, canSeek: false, recordingHeadSeconds: null })
    expect(isRecordedProgramOffset(60, access.recordingHeadSeconds, 1200)).toBe(false)
  })

  it('gives no access without throwing when the programme start cannot be parsed', () => {
    expect(programRecordingAccess(1, '', recordingLate))
      .toEqual({ canStartOver: false, canSeek: false, recordingHeadSeconds: null })
  })

  it('does not make the unrecorded programme head selectable when recording starts late', () => {
    const access = programRecordingAccess(42, start, recordingLate)
    expect(access).toEqual({ canStartOver: true, canSeek: true, recordingHeadSeconds: 180 })
    expect(isRecordedProgramOffset(179, access.recordingHeadSeconds, 1200)).toBe(false)
    expect(isRecordedProgramOffset(180, access.recordingHeadSeconds, 1200)).toBe(true)
    expect(isRecordedProgramOffset(600, access.recordingHeadSeconds, 1200)).toBe(true)
    expect(isRecordedProgramOffset(1201, access.recordingHeadSeconds, 1200)).toBe(false)
  })

  it('returns only the nearest future scheduled start or end boundary', () => {
    const now = Date.parse('2026-10-02T10:20:00.000Z')
    expect(nextProgramBoundaryMs([
      { startAt: start, endAt: '2026-10-02T10:45:00.000Z' },
      { startAt: '2026-10-02T10:45:00.000Z', endAt: '2026-10-02T11:30:00.000Z' },
      { startAt: '2026-10-02T09:00:00.000Z', endAt: '2026-10-02T10:10:00.000Z' },
    ], now)).toBe(Date.parse('2026-10-02T10:45:00.000Z'))
    expect(nextProgramBoundaryMs([], now)).toBeNull()
  })

  it('extends the live edge past the planned end and has no axis without valid EPG times', () => {
    const startMs = Date.parse(start)
    const end = '2026-10-02T10:45:00.000Z'
    expect(liveProgramAxis(start, end, Date.parse('2026-10-02T10:20:00.000Z'))).toEqual({
      plannedSeconds: 2700,
      liveEdgeSeconds: 1200,
      maxSeconds: 2700,
    })
    expect(liveProgramAxis(start, end, startMs + 48 * 60_000)).toEqual({
      plannedSeconds: 2700,
      liveEdgeSeconds: 2880,
      maxSeconds: 2880,
    })
    expect(liveProgramAxis('', end, startMs)).toBeNull()
  })

  it('keeps the last EPG schedule visible as an overrun while the EPG has no later schedule', () => {
    const currentProgram = { startAt: start, endAt: '2026-10-02T10:45:00.000Z', name: '予定中' }
    const futureProgram = { startAt: '2026-10-02T11:15:00.000Z', endAt: '2026-10-02T11:45:00.000Z', name: '次番組' }
    expect(scheduledProgramAt([currentProgram, futureProgram], Date.parse('2026-10-02T10:20:00.000Z')))
      .toEqual({ program: currentProgram, overrun: false })
    expect(scheduledProgramAt([currentProgram], Date.parse('2026-10-02T10:48:00.000Z')))
      .toEqual({ program: currentProgram, overrun: true })
    expect(scheduledProgramAt([], Date.parse('2026-10-02T10:48:00.000Z'))).toBeNull()
  })

  it('does not treat a broadcast gap or a long-finished programme as an overrun', () => {
    const finished = { startAt: start, endAt: '2026-10-02T10:45:00.000Z', name: '終了済み' }
    const later = { startAt: '2026-10-02T14:00:00.000Z', endAt: '2026-10-02T14:30:00.000Z', name: '数時間後' }
    // 予定終了の後に始まる番組がある = 空き時間。延長ではない。
    expect(scheduledProgramAt([finished, later], Date.parse('2026-10-02T10:48:00.000Z'))).toBeNull()
    // 後続が無くても、予定終了から 1 時間を超えたら番組情報なし。
    expect(scheduledProgramAt([finished], Date.parse('2026-10-02T11:45:01.000Z'))).toBeNull()
    expect(scheduledProgramAt([finished], Date.parse('2026-10-02T11:44:59.000Z')))
      .toEqual({ program: finished, overrun: true })
  })

  it('refreshes at a known programme boundary or the short-window expiry during a gap', () => {
    const now = Date.parse('2026-10-02T10:20:00.000Z')
    const windowEnd = now + 60_000
    expect(nextProgramRefreshMs([], now, windowEnd)).toBe(windowEnd)
    expect(nextProgramRefreshMs([{ startAt: start, endAt: '2026-10-02T10:45:00.000Z' }], now, windowEnd))
      .toBe(Date.parse('2026-10-02T10:45:00.000Z'))
  })
})

describe('classifyLiveLoadError', () => {
  it('network は unreachable になる', () => {
    expect(classifyLiveLoadError({ kind: 'network' })).toEqual({ kind: 'unreachable' })
  })

  it('503 は capacity になり、本文をそのまま運ぶ', () => {
    expect(
      classifyLiveLoadError({
        kind: 'http',
        status: 503,
        body: 'too many concurrent live sessions on this process\n',
      }),
    ).toEqual({ kind: 'capacity', message: 'too many concurrent live sessions on this process' })
  })

  it('502 に Retry-After があっても共通分類では other になる', () => {
    expect(classifyLiveLoadError({
      kind: 'http',
      status: 502,
      body: '<html>Bad Gateway</html>',
    })).toEqual({ kind: 'other', status: 502, message: '<html>Bad Gateway</html>' })
  })

  it('503 以外は other になり、status と本文を運ぶ', () => {
    expect(
      classifyLiveLoadError({ kind: 'http', status: 500, body: 'boom' }),
    ).toEqual({ kind: 'other', status: 500, message: 'boom' })
  })
})

describe('formatLiveDiagnostics', () => {
  it('hls 経路は「放送から」と「先読み」の両方を出す', () => {
    expect(formatLiveDiagnostics({ latencySec: 3, bufferSec: 5 })).toBe(
      '放送から約3秒 / 先読み5秒',
    )
  })

  it('null は欠損表示（—）', () => {
    expect(formatLiveDiagnostics({ latencySec: null, bufferSec: null })).toBe(
      '放送から— / 先読み—',
    )
  })

  // hls.latency は自身では NaN を返さない（node_modules/hls.js 1.7.1 の
  // LatencyController.get latency() は `this._latency || 0`）が、呼び出し側
  // （readHlsDiagnostics）の正規化をすり抜けた場合の保険として NaN も欠損に
  // 丸める --- 画面に「NaN」という文字列を出さないための直接の保証
  it('NaN も欠損として扱う（NaN を描かない）', () => {
    const label = formatLiveDiagnostics({ latencySec: NaN, bufferSec: NaN })
    expect(label).toBe('放送から— / 先読み—')
    expect(label).not.toMatch(/\bNaN\b/)
  })

  it('数値は四捨五入する', () => {
    expect(formatLiveDiagnostics({ latencySec: 3.4, bufferSec: 5.6 })).toBe(
      '放送から約3秒 / 先読み6秒',
    )
  })


})

describe('validLiveAudio（issue #870）', () => {
  it('主 / 副だけを通し、それ以外は標準（undefined）に落とす', () => {
    expect(validLiveAudio('main')).toBe('main')
    expect(validLiveAudio('sub')).toBe('sub')
    for (const v of ['', 'MAIN', 'both', 1, undefined, null]) expect(validLiveAudio(v)).toBeUndefined()
  })
})

describe('liveStreamURL', () => {
  it('SI の networkId / serviceId をそのまま載せ、離脱の宛先を持たないパスにする', () => {
    expect(liveStreamURL('default', 1, 2)).toBe('/api/sites/default/networks/1/services/2/live/stream')
  })

  it('site をエスケープする', () => {
    expect(liveStreamURL('a/b', 3, 4)).toBe('/api/sites/a%2Fb/networks/3/services/4/live/stream')
  })
})
