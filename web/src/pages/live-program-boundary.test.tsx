// ライブ画面の番組境界の再取得（予定の終わりで次の番組へ切り替える、窓の先読み・遅延・表示の確定）を検査する。
//
// この suite が検査するもの: 画面を通した窓の取得の順番と回数、境界ちょうどの表示切り替え、
// 遅延した tick・旧窓のフォールバック、チャンネル切り替え直後の番組の出し分け。
// 検査しないもの: LivePlayer 内部の HLS セッション・回復・録画位置（components/live-player.test.tsx）、
// 窓と境界の純粋な計算（lib/live.test.ts の currentProgramWindow / nextProgramBoundaryMs /
// nextProgramRefreshMs）、レイアウトと実ブラウザの再生（web/e2e/live*.mjs）。
// 番組境界は時計・窓の取得・query cache が絡むため、画面全体の suite（live.test.tsx）から分けた。
// 10 ケースはどれも要求の開始時刻・DOM・query cache・timer の効果を見ているので、lib の純粋関数テストへは移さず画面の統合テストとして残した。
// 共有 fixture（renderLive・stubFetch・service・program）は test/live-page.tsx を使う。
import { act, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ProgramListItem } from '@/api/generated'
import { program, renderLive, service, stubFetch } from '@/test/live-page'

describe('LivePage / 番組境界の再取得', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  // 既定は分ちょうどの境界。分の途中の境界を試すテストは、描画の前に代入し直す。
  let boundary = Date.parse('2026-10-11T06:10:00.000Z')
  beforeEach(() => {
    boundary = Date.parse('2026-10-11T06:10:00.000Z')
  })

  /**
   * 境界の 90.5 秒前に画面を出し、境界の 1.5 秒前まで進める。番組の応答は 50ms 遅らせる。
   * 一覧の窓は 60 秒なので、最初の窓には境界で始まる次の番組が入らない（実運用と同じ配置）。
   * 端数の 0.5 秒で、1 秒刻みの表示時計が境界の手前と後に来る（境界ちょうどに刻まない）。
   */
  async function renderBeforeBoundary({
    nextProgramStartAt = boundary,
    nextProgramName = '次の番組',
    holdBoundaryWindow = false,
    longProgramOnFirstChannel = false,
    otherChannelNextProgramStartAt,
    otherChannelNextProgramName = '他局の次の番組',
    initialNowMs = boundary - 90_500,
    queryGcTimeMs,
    holdCrossingWindow = false,
  }: {
    nextProgramStartAt?: number
    nextProgramName?: string
    holdBoundaryWindow?: boolean
    longProgramOnFirstChannel?: boolean
    otherChannelNextProgramStartAt?: number
    otherChannelNextProgramName?: string
    initialNowMs?: number
    queryGcTimeMs?: number
    holdCrossingWindow?: boolean
  } = {}) {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    vi.setSystemTime(initialNowMs)
    const hasOtherChannel = otherChannelNextProgramStartAt !== undefined
    const programsByServiceId: Record<number, ProgramListItem[]> = hasOtherChannel
      ? {
          1: [program({
            programId: 1,
            eventId: 1,
            name: '前の番組',
            startAt: new Date(boundary - 30 * 60_000).toISOString(),
            endAt: new Date(boundary + (longProgramOnFirstChannel ? 30 * 60_000 : 0)).toISOString(),
          })],
          2: [
            program({ programId: 3, serviceId: 2, eventId: 3, name: '他局の前の番組', startAt: new Date(boundary - 30 * 60_000).toISOString(), endAt: new Date(boundary).toISOString() }),
            program({ programId: 4, serviceId: 2, eventId: 4, name: otherChannelNextProgramName, startAt: new Date(otherChannelNextProgramStartAt).toISOString(), endAt: new Date(boundary + 30 * 60_000).toISOString() }),
          ],
        }
      : {
          1: [
            program({ programId: 1, eventId: 1, name: '前の番組', startAt: new Date(boundary - 30 * 60_000).toISOString(), endAt: new Date(boundary).toISOString() }),
            program({ programId: 2, eventId: 2, name: nextProgramName, startAt: new Date(nextProgramStartAt).toISOString(), endAt: new Date(boundary + 30 * 60_000).toISOString() }),
          ],
        }
    stubFetch({
      services: [
        service({ serviceId: 1, name: 'チャンネル A' }),
        ...(hasOtherChannel ? [service({ serviceId: 2, name: 'チャンネル B' })] : []),
      ],
      allSitePrograms: true,
      programsByServiceId,
    })
    // 実ネットワークの往復ぶん番組の応答を遅らせ、取り直し中の表示を観測できるようにする。
    // サーバーと同じく窓に重なる番組だけを返す --- 境界の後の窓には終わった番組が入らない。
    const stubbed = globalThis.fetch
    const releaseBoundaryWindows: (() => void)[] = []
    globalThis.fetch = vi.fn(async (input: string | URL | Request) => {
      const response = await stubbed(input)
      const url = new URL(String(input), 'http://localhost')
      if (!url.pathname.endsWith('/programs')) return response
      const start = Date.parse(url.searchParams.get('start') ?? '')
      const end = Date.parse(url.searchParams.get('end') ?? '')
      const programs = (await response.json() as ProgramListItem[])
        .filter((p) => Date.parse(p.startAt) < end && Date.parse(p.endAt) > start)
      await new Promise((resolve) => setTimeout(resolve, 50))
      // holdCrossingWindow は境界を含む 60 秒の一覧窓をすべて保留する。
      // holdBoundaryWindow は境界起点の一覧窓と、境界の 6 時間前からの詳細窓を保留する。
      if (
        (holdCrossingWindow && start <= boundary && boundary < end && end - start === 60_000)
        || (holdBoundaryWindow && (start === boundary || start === boundary - 6 * 60 * 60_000))
      ) {
        await new Promise<void>((resolve) => {
          releaseBoundaryWindows.push(resolve)
        })
      }
      return new Response(JSON.stringify(programs), { status: 200 })
    }) as unknown as typeof fetch

    const { queryClient } = await renderLive('/live', queryGcTimeMs)
    expect(await screen.findByLabelText('番組表の予定: 前の番組')).toBeInTheDocument()
    expect(screen.getByText('予定:')).toBeInTheDocument()
    await act(async () => {
      vi.advanceTimersByTime(boundary - 1_500 - Date.now())
    })
    expect(screen.getByLabelText('番組表の予定: 前の番組')).toBeInTheDocument()
    return { queryClient, releaseBoundaryWindow: () => releaseBoundaryWindows.forEach((release) => release()) }
  }

  /** boundaryWindowRequests は予定境界ちょうどのチャンネル一覧窓への要求数。 */
  function boundaryWindowRequests(): number {
    return (globalThis.fetch as unknown as { mock: { calls: [string][] } }).mock.calls
      .map(([url]) => new URL(String(url), 'http://localhost'))
      .filter((url) => url.pathname.endsWith('/programs') && !url.searchParams.has('service'))
      .filter((url) => Date.parse(url.searchParams.get('start') ?? '') === boundary)
      .length
  }

  function siteProgramWindowStartsAfterBoundary(): number[] {
    return (globalThis.fetch as unknown as { mock: { calls: [string][] } }).mock.calls
      .map(([url]) => new URL(String(url), 'http://localhost'))
      .filter((url) => url.pathname.endsWith('/programs') && !url.searchParams.has('service'))
      .map((url) => Date.parse(url.searchParams.get('start') ?? ''))
      .filter((start) => start >= boundary)
  }

  /** siteWindowStarts は全局一覧窓の要求の開始時刻を、要求順に返す。 */
  function siteWindowStarts(): number[] {
    return (globalThis.fetch as unknown as { mock: { calls: [string][] } }).mock.calls
      .map(([url]) => new URL(String(url), 'http://localhost'))
      .filter((url) => url.pathname.endsWith('/programs') && !url.searchParams.has('service'))
      .map((url) => Date.parse(url.searchParams.get('start') ?? ''))
  }

  /** 境界をまたいで 3 秒、20ms 刻みで進める。刻みごとに `check` を呼ぶ。 */
  async function crossBoundary(check: () => void = () => {}) {
    for (let i = 0; i < 150; i++) {
      await act(async () => {
        vi.advanceTimersByTime(20)
      })
      check()
    }
  }

  // 境界は 1 秒刻みの表示時計の間に来る。窓が動くたびに番組の行が空になると、行が縮んで
  // 一覧全体がずれる（実ブラウザで境界後 0.9 秒に約 60 回の再取得と行の伸縮が出た）。
  it('境界前に次の窓を取得し、境界で 1 回だけ切り替えて番組名を消さない', async () => {
    await renderBeforeBoundary()
    await waitFor(() => expect(boundaryWindowRequests()).toBe(1))
    expect(siteProgramWindowStartsAfterBoundary()).toEqual([boundary])

    await crossBoundary(() => {
      expect(screen.queryByLabelText(/^番組表の予定: /)).toBeInTheDocument()
      expect(screen.queryByText('予定:')).toBeInTheDocument()
    })

    expect(screen.getByLabelText('番組表の予定: 次の番組')).toBeInTheDocument()
    expect(boundaryWindowRequests()).toBe(1)
  })

  // 境界は分の途中に置く（分ちょうどだと、毎分に切り捨てた窓が境界の窓と同じ時刻になり、
  // 窓の選択が境界時刻のキーへ移っているか区別できない）。境界前の現在窓の cache を消し、
  // 境界の prefetch 窓だけを残す。境界の後に購読されている窓が境界時刻の窓であることで、
  // cache から窓を導出する経路を確かめる。
  it('前の窓のキャッシュが無くても、境界で窓を進め直し続けない', async () => {
    boundary = Date.parse('2026-10-11T06:10:30.000Z')
    const { queryClient } = await renderBeforeBoundary()
    await waitFor(() => expect(boundaryWindowRequests()).toBe(1))
    // 境界前の現在窓の cache だけを消す。境界の prefetch cache は残る。
    const boundaryKeyStart = new Date(boundary).toISOString()
    queryClient.removeQueries({
      predicate: (query) => {
        const params = query.queryKey[1] as { start?: string; service?: unknown } | undefined
        return query.queryKey[0] === '/api/sites/default/programs'
          && params?.service === undefined
          && params?.start !== boundaryKeyStart
      },
    })

    await crossBoundary()

    expect(screen.getByLabelText('番組表の予定: 次の番組')).toBeInTheDocument()
    expect(boundaryWindowRequests()).toBe(1)
    // 毎分に切り捨てた窓（06:10:00）へ落ちる実装では、境界の窓は購読されない。
    const boundaryQuery = queryClient.getQueryCache().find({
      queryKey: ['/api/sites/default/programs', {
        start: boundaryKeyStart,
        end: new Date(boundary + 60_000).toISOString(),
      }],
    })
    expect(boundaryQuery?.getObserversCount()).toBe(1)
  })

  it('query gcTime より先の境界でも、prefetch 窓を境界まで cache に保持する', async () => {
    const { queryClient } = await renderBeforeBoundary({
      initialNowMs: boundary - 10 * 60_000,
      queryGcTimeMs: 1_000,
    })
    const boundaryParams = {
      start: new Date(boundary).toISOString(),
      end: new Date(boundary + 60_000).toISOString(),
    }
    expect(queryClient.getQueryData(['/api/sites/default/programs', boundaryParams])).toBeDefined()
    expect(boundaryWindowRequests()).toBe(1)

    await crossBoundary()

    expect(screen.getByLabelText('番組表の予定: 次の番組')).toBeInTheDocument()
    expect(boundaryWindowRequests()).toBe(1)
  })

  it('窓より大きくタイマーが遅れても、遅延後の放送中番組を一覧に出す', async () => {
    await renderBeforeBoundary({
      nextProgramStartAt: boundary + 120_000,
      nextProgramName: '遅延後の番組',
    })
    await waitFor(() => expect(boundaryWindowRequests()).toBe(1))
    expect(siteProgramWindowStartsAfterBoundary()).toEqual([boundary])

    // setSystemTime は登録済み timeout を進めない。次の時計 callback で 3 分遅れを再現する。
    vi.setSystemTime(boundary + 180_000)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000)
    })

    expect(await screen.findByLabelText('番組表の予定: 遅延後の番組')).toBeInTheDocument()
    expect(siteProgramWindowStartsAfterBoundary()).toContain(boundary + 180_000)
  })

  it('他局に長時間番組が残っていても、遅延後の各局の放送中番組を一覧に出す', async () => {
    await renderBeforeBoundary({
      longProgramOnFirstChannel: true,
      otherChannelNextProgramStartAt: boundary + 120_000,
      otherChannelNextProgramName: '遅延後のチャンネル B 番組',
    })
    await waitFor(() => expect(boundaryWindowRequests()).toBe(1))
    expect(siteProgramWindowStartsAfterBoundary()).toEqual([boundary])

    vi.setSystemTime(boundary + 180_000)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000)
    })

    expect(await screen.findByLabelText('番組表の予定: 遅延後のチャンネル B 番組')).toBeInTheDocument()
    expect(siteProgramWindowStartsAfterBoundary()).toContain(boundary + 180_000)
  })

  // A は長時間番組が境界をまたいで続き、B は境界で番組が替わる。境界窓の応答待ちの間、
  // A の行は残り、B の終了済み番組は出ない。旧窓の時刻で判定すると B の終了済み番組が残り、
  // 全行を空にすると A の行が消える。
  it('境界窓の prefetch が間に合わない間も、続いている番組の行は残し、終了済みの番組は出さない', async () => {
    const { releaseBoundaryWindow } = await renderBeforeBoundary({
      holdBoundaryWindow: true,
      longProgramOnFirstChannel: true,
      otherChannelNextProgramStartAt: boundary,
    })
    await waitFor(() => expect(boundaryWindowRequests()).toBe(1))
    expect(screen.getByLabelText('番組表の予定: 前の番組')).toBeInTheDocument()
    expect(screen.getByLabelText('番組表の予定: 他局の前の番組')).toBeInTheDocument()

    await crossBoundary(() => {
      expect(screen.getByLabelText('番組表の予定: 前の番組')).toBeInTheDocument()
      // 選択中のチャンネル A の詳細も、自分の窓の応答待ちの間は旧窓の続いている番組を出す。
      expect(screen.getByText('予定:')).toBeInTheDocument()
    })
    expect(screen.queryByLabelText('番組表の予定: 他局の前の番組')).not.toBeInTheDocument()
    expect(screen.queryByLabelText('番組表の予定: 他局の次の番組')).not.toBeInTheDocument()
    // フォールバックの番組から次の境界を数え直しても、通り過ぎた境界を取り直し続けない。
    expect(boundaryWindowRequests()).toBe(1)

    act(() => releaseBoundaryWindow())
    expect(await screen.findByLabelText('番組表の予定: 他局の次の番組')).toBeInTheDocument()
    expect(screen.getByLabelText('番組表の予定: 前の番組')).toBeInTheDocument()
  })

  it('現在の窓の応答待ちでも旧窓の番組は境界ちょうどに消える', async () => {
    boundary = Date.parse('2026-10-11T06:10:30.000Z')
    // 起点を 06:09:00 にし、先行取得した [06:10:00, 06:11:00) が
    // 境界をまたいで保留される経路を通す。
    const { releaseBoundaryWindow } = await renderBeforeBoundary({
      initialNowMs: boundary - 89_500,
      holdCrossingWindow: true,
      longProgramOnFirstChannel: true,
      otherChannelNextProgramStartAt: boundary,
    })
    expect(screen.getByLabelText('番組表の予定: 他局の前の番組')).toBeInTheDocument()
    await act(async () => { vi.advanceTimersByTime(boundary - 100 - Date.now()) })
    await act(async () => { vi.advanceTimersByTime(100) })
    expect(screen.getByLabelText('番組表の予定: 前の番組')).toBeInTheDocument()
    expect(screen.queryByLabelText('番組表の予定: 他局の前の番組')).not.toBeInTheDocument()
    expect(screen.queryByLabelText('番組表の予定: 他局の次の番組')).not.toBeInTheDocument()
    act(() => releaseBoundaryWindow())
    expect(await screen.findByLabelText('番組表の予定: 他局の次の番組')).toBeInTheDocument()
  })

  // 窓の期限（アンカー + 60 秒）を過ぎても全局が放送中なら窓を保つ。毎回追いつくと、全 site の
  // 全局窓を毎分取り直す。
  it('窓の期限を過ぎても全局が放送中なら、次の境界まで全局窓を取り直さない', async () => {
    await renderBeforeBoundary({
      longProgramOnFirstChannel: true,
      otherChannelNextProgramStartAt: boundary,
    })
    await waitFor(() => expect(boundaryWindowRequests()).toBe(1))
    await crossBoundary()
    const requestsAtBoundary = siteWindowStarts().length

    // 窓 [境界, 境界 + 60 秒] の期限を 2 回過ぎる。次の番組境界は 30 分先にある。
    await act(async () => {
      await vi.advanceTimersByTimeAsync(150_000)
    })

    expect(screen.getByLabelText('番組表の予定: 他局の次の番組')).toBeInTheDocument()
    expect(siteWindowStarts().slice(requestsAtBoundary)).toEqual([])
  })

  // 表示 tick は境界の 0.5 秒後に来る配置（開始 90.5 秒前）。境界の予約 wake が無いと、
  // 次の番組は tick まで出ない。
  it('境界の 100ms 後には、表示 tick を待たず次の番組を出す', async () => {
    // 分の途中に置く。分ちょうどだと窓の期限（query の stale 化）も同時に境界へ来て再描画を起こし、
    // wake が無くても通ってしまう。
    boundary = Date.parse('2026-10-11T06:10:30.000Z')
    await renderBeforeBoundary()
    await waitFor(() => expect(boundaryWindowRequests()).toBe(1))

    // act の中は描画も query の通知もまとまる。境界の手前で何度か流して保留を空にしてから
    // 境界をまたぐ。まとまったままだと、wake が無くても act の終わりの描画で通ってしまう。
    await act(async () => {
      vi.advanceTimersByTime(boundary - 300 - Date.now())
    })
    for (let i = 0; i < 2; i++) {
      await act(async () => {
        vi.advanceTimersByTime(100)
      })
    }
    await act(async () => {
      vi.advanceTimersByTime(boundary - 5 - Date.now())
    })
    await act(async () => {
      vi.advanceTimersByTime(105)
    })

    expect(screen.getByLabelText('番組表の予定: 次の番組')).toBeInTheDocument()
  })

  // 応答待ちの間のフォールバックは同じ site・同じ service の旧窓だけ。切り替え先の番組が
  // 届くまで、前のチャンネルの番組を「いま放送中」として出さない。
  it('チャンネルを切り替えた直後は、前のチャンネルの番組を出さない', async () => {
    const user = userEvent.setup()
    stubFetch({
      services: [
        service({ serviceId: 1, name: 'チャンネル A' }),
        service({ serviceId: 2, name: 'チャンネル B' }),
      ],
      programsByServiceId: {
        1: [program({ serviceId: 1, name: 'A の番組' })],
        2: [program({ serviceId: 2, name: 'B の番組' })],
      },
    })
    const stubbed = globalThis.fetch
    let releaseB: (() => void) | null = null
    globalThis.fetch = vi.fn((input: string | URL | Request) => {
      const response = stubbed(input)
      if (!String(input).includes('service=100002')) return response
      return new Promise<Response>((resolve) => {
        releaseB = () => resolve(response)
      })
    }) as unknown as typeof fetch

    await renderLive('/live?service=100001&site=default')
    expect(await screen.findByText('A の番組')).toBeInTheDocument()

    await user.click(screen.getByRole('link', { name: /チャンネル B/ }))
    await waitFor(() => expect(releaseB).not.toBeNull())

    expect(screen.queryByText('A の番組')).not.toBeInTheDocument()
    expect(screen.queryByText('予定:')).not.toBeInTheDocument()
    act(() => releaseB?.())
    expect(await screen.findByText('B の番組')).toBeInTheDocument()
  })
})
