import { afterEach, describe, expect, it, vi } from 'vitest'
import { requireValue } from '@/test/require-value'

import type { Service } from '@/api/generated'
import {
  classifyLiveFailure,
  classifyLiveLoadError,
  currentProgramWindow,
  formatLiveDiagnostics,
  liveBufferSeconds,
  liveStreamURL,
  nextProgressWatch,
  observeStall,
  pickInitialService,
  remainingProgramMinutes,
  liveProgramAxis,
  scheduledProgramAt,
  programRecordingAccess,
  isRecordedProgramOffset,
  nextProgramBoundaryMs,
  nextProgramRefreshMs,
  stalledForMs,
  validLiveAudio,
  type StallTracker,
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

describe('validLiveAudio（issue #870）', () => {
  it('主 / 副だけを通し、それ以外は標準（undefined）に落とす', () => {
    expect(validLiveAudio('main')).toBe('main')
    expect(validLiveAudio('sub')).toBe('sub')
    for (const v of ['', 'MAIN', 'both', 1, undefined, null]) expect(validLiveAudio(v)).toBeUndefined()
  })

})

describe('liveStreamURL', () => {
  it('SI の networkId / serviceId をそのまま載せた中継の URL 1 本になる', () => {
    expect(liveStreamURL('main', 32736, 1024)).toBe(
      '/api/sites/main/networks/32736/services/1024/live/stream',
    )
  })

  it('site をエスケープする', () => {
    expect(liveStreamURL('a/b', 1, 2)).toBe('/api/sites/a%2Fb/networks/1/services/2/live/stream')
  })
})

describe('classifyLiveFailure（player の失敗の後の取り直し）', () => {
  const url = '/api/sites/main/networks/1/services/2/live/stream'

  it('503 なら capacity になり、本文を運ぶ（mirakc はストリームを開かない）', async () => {
    const fetchMock = vi.fn(() => Promise.resolve(new Response('チューナーが空いていません\n', { status: 503 })))
    vi.stubGlobal('fetch', fetchMock)
    expect(await classifyLiveFailure(url, new AbortController().signal)).toEqual({
      kind: 'capacity',
      message: 'チューナーが空いていません',
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('200 なら本文を読まずに接続を切り、中立の other（status 0・本文なし）を返す', async () => {
    // 中継は開いたまま本文を流し続ける。読まずに abort されたことを、渡した signal で見る。
    let seen: AbortSignal | undefined
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      seen = init?.signal ?? undefined
      return Promise.resolve(new Response(new ReadableStream<Uint8Array>({ pull() {} }), { status: 200 }))
    })
    vi.stubGlobal('fetch', fetchMock)
    expect(await classifyLiveFailure(url, new AbortController().signal)).toEqual({
      kind: 'other',
      status: 0,
      message: '',
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(seen?.aborted).toBe(true)
  })

  it('fetch が reject すると unreachable', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new TypeError('Failed to fetch'))))
    expect(await classifyLiveFailure(url, new AbortController().signal)).toEqual({ kind: 'unreachable' })
  })

  it('取り直しの最中に中断されたら null（結果を捨てる）', async () => {
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      const signal = init?.signal
      return new Promise<Response>((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
      })
    })
    vi.stubGlobal('fetch', fetchMock)
    const controller = new AbortController()
    const promise = classifyLiveFailure(url, controller.signal)
    controller.abort()
    expect(await promise).toBeNull()
  })

  it('本文を読んでいる最中に中断されても null', async () => {
    // 本文は届かないまま止まる。abort されると fetch の本文が閉じる（実 fetch と同じ）。
    vi.stubGlobal('fetch', vi.fn((_url: string, init?: RequestInit) => {
      const stream = new ReadableStream<Uint8Array>({ pull() {} })
      init?.signal?.addEventListener('abort', () => void stream.cancel())
      return Promise.resolve(new Response(stream, { status: 503 }))
    }))
    const controller = new AbortController()
    const promise = classifyLiveFailure(url, controller.signal)
    controller.abort()
    expect(await promise).toBeNull()
  })
})

describe('liveBufferSeconds / formatLiveDiagnostics', () => {
  const ranges = (...pairs: [number, number][]) => ({
    length: pairs.length,
    end: (i: number) => pairs[i]![1],
  })

  it('最後の範囲の終端から再生位置を引いた先読みを返す', () => {
    expect(liveBufferSeconds(ranges([0, 2], [4, 9]), 5)).toBe(4)
  })

  it('範囲が無ければ null（先読み—）', () => {
    expect(liveBufferSeconds(ranges(), 5)).toBeNull()
    expect(formatLiveDiagnostics({ bufferSec: null })).toBe('先読み—')
  })

  it('再生位置より前で終わる範囲しか無ければ 0 にする（負にしない）', () => {
    expect(liveBufferSeconds(ranges([0, 3]), 5)).toBe(0)
  })

  it('数値は四捨五入して「先読みN秒」にする。放送からの遅延は出さない', () => {
    expect(formatLiveDiagnostics({ bufferSec: 5.6 })).toBe('先読み6秒')
    expect(formatLiveDiagnostics({ bufferSec: NaN })).toBe('先読み—')
  })
})

describe('live stall（進捗の観測）', () => {
  it('停滞の閾値は 12 秒で、境界の直前では発火しない', () => {
    const tracker: StallTracker = { watch: null }
    const sample = { paused: false, hidden: false, currentTime: 5 }
    expect(observeStall(tracker, sample, 0)).toBe(false)
    expect(observeStall(tracker, sample, 11_999)).toBe(false)
    expect(observeStall(tracker, sample, 12_000)).toBe(true)
  })

  it('paused / hidden では基準を捨て、復帰後に新しく数え直す', () => {
    const tracker: StallTracker = { watch: null }
    expect(observeStall(tracker, { paused: false, hidden: false, currentTime: 5 }, 0)).toBe(false)
    expect(observeStall(tracker, { paused: true, hidden: false, currentTime: 5 }, 20_000)).toBe(false)
    expect(observeStall(tracker, { paused: false, hidden: true, currentTime: 5 }, 40_000)).toBe(false)
    expect(observeStall(tracker, { paused: false, hidden: false, currentTime: 5 }, 40_001)).toBe(false)
    expect(observeStall(tracker, { paused: false, hidden: false, currentTime: 5 }, 52_001)).toBe(true)
  })

  it('currentTime が変われば観測基準を更新し、変わらなければ保持する', () => {
    const first = nextProgressWatch(null, 1000, 5)
    expect(nextProgressWatch(first, 2000, 5)).toEqual(first)
    expect(nextProgressWatch(first, 3000, 4)).toEqual({ progressedAtMs: 3000, currentTime: 4 })
    expect(stalledForMs(first, 7000)).toBe(6000)
  })
})
