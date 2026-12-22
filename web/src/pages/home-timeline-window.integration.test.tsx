import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { HOME_MODE_STORAGE_KEY } from '@/lib/home-mode'
import {
  HOUR,
  dayStart,
  nowMs,
  openTimelineDetails,
  recording,
  renderHome,
  reservation,
  stubApi,
} from '@/test/home-page'

/**
 * ホーム管理モードの時間軸の窓と暦日境界を、実際の HomePage・クエリ・API の stub を通して検査する。
 *
 * - 窓: 始点は今日 0 時（今の時刻に依存しない）、終点は明後日 0 時。完了・失敗は始点の 24 時間前から取り、
 *   0 時をまたぐ録画は窓の左端で切って描く。
 * - 暦日境界: 共有時計の正時 wake で 0 時に窓と要求の範囲を進める。日付が変わってキーが進んでも、
 *   前の応答で時間軸を出し続け、窓外になった前日の項目だけを除く。
 *
 * 段の割り当て・行の組み立て・並び順・目盛りと日付の文字といった純粋な判断は `lib/home-timeline.test.ts` で局所に見る。
 * ここに残すのは、時刻から要求の範囲（`from` / `to`）・取得のキー・描画までをつなぐ配線で、壊れても
 * 純粋関数のテストでは落ちない。期待値は本番の関数から出さず、固定日時のリテラルで書く。
 * 時間軸の見出し・凡例・詳細一覧の並び、要対応、モードごとの取得条件は `home.test.tsx` に残す。
 */

/**
 * HomePage は共有時計のスナップショットを使うので、既定の時計は `nowMs` に合わせる。
 * 時刻を動かすテストは、そのテストの中で `setSystemTime` と fake timer を明示する。
 */
beforeEach(() => {
  vi.setSystemTime(nowMs)
})
afterEach(() => {
  vi.useRealTimers()
  localStorage.removeItem(HOME_MODE_STORAGE_KEY)
})

describe('ホーム管理モード: 時間軸の窓', () => {
  it('今日 0 時から明後日 0 時までの予約を表示する', async () => {
    stubApi({
      reservations: [
        reservation(1, '0 時より前', -21 * HOUR),
        reservation(2, '窓に入る予約', 3 * HOUR),
        reservation(3, '窓の終端以降', 28 * HOUR),
      ],
    })
    renderHome()

    const details = await openTimelineDetails()
    expect(within(details).getByRole('link', { name: /窓に入る予約/ })).toBeInTheDocument()
    expect(screen.queryByText('0 時より前')).not.toBeInTheDocument()
    expect(screen.queryByText('窓の終端以降')).not.toBeInTheDocument()
  })

  it('時間軸の詳細一覧は表示件数で打ち切らない', async () => {
    const reservations = Array.from({ length: 10 }, (_, i) =>
      reservation(i + 1, `予約 ${i + 1}`, (i + 1) * HOUR),
    )
    stubApi({ reservations })
    renderHome()

    const details = await openTimelineDetails()
    expect(within(details).getByRole('link', { name: /予約 1(?!\d)/ })).toBeInTheDocument()
    expect(within(details).getByRole('link', { name: /予約 10/ })).toBeInTheDocument()
  })
})

describe('ホーム管理モード: 時間軸の読み込み', () => {
  it('0 時をまたいで再取得しても前日の項目を窓外へ除き、時間軸を読み込み中に戻さない', async () => {
    const nextDayStart = new Date(dayStart)
    nextDayStart.setDate(nextDayStart.getDate() + 1)
    vi.setSystemTime(nextDayStart.getTime() - 1_000)

    const { fetchMock, resolvePending, unresolvedCount } = stubApi({
      finished: [
        recording(501, '前日の完了', 'finished', {
          startAt: new Date(nextDayStart.getTime() - 2 * HOUR).toISOString(),
          durationMs: HOUR / 2,
        }),
        recording(504, '日またぎの完了', 'finished', {
          startAt: new Date(nextDayStart.getTime() - 30 * 60_000).toISOString(),
          durationMs: HOUR,
        }),
      ],
      failed: [
        recording(502, '日またぎの失敗', 'failed', {
          startAt: new Date(nextDayStart.getTime() - 30 * 60_000).toISOString(),
          durationMs: HOUR,
        }),
      ],
      reservations: [
        reservation(503, '翌日の予約', nextDayStart.getTime() + 30 * 60_000 - nowMs),
      ],
      pendingTimelineStatusesAfterFirstCall: new Set(['finished', 'failed']),
      // storage は timelinePending に入らないので、初回の時間軸表示を妨げない。
      pendingPaths: new Set(['/api/storage']),
    })
    renderHome()

    const initialBlocks = await screen.findAllByTestId('home-timeline-block')
    expect(initialBlocks.map((block) => block.getAttribute('title')).sort()).toEqual([
      '前日の完了',
      '日またぎの完了',
      '日またぎの失敗',
      '翌日の予約',
    ].sort())

    // 時計を進めるだけではレンダーされない。storage の解決が HomePage を ops モードの
    // まま再レンダーし、日付由来の finished / failed キーを切り替える。
    vi.setSystemTime(nextDayStart.getTime() + 1_000)
    resolvePending()
    await waitFor(() => expect(unresolvedCount('/api/recordings?status=failed')).toBe(1))

    const timelineCalls = fetchMock.mock.calls
      .map(([input]) => new URL(String(input), 'http://localhost'))
      .filter((url) => url.pathname === '/api/recordings/timeline')
    for (const status of ['finished', 'failed']) {
      const calls = timelineCalls.filter((url) => url.searchParams.get('status') === status)
      expect(calls).toHaveLength(2)
      expect(new Set(calls.map((url) => url.searchParams.get('from'))).size).toBe(2)
      expect(unresolvedCount(`/api/recordings?status=${status}`)).toBe(1)
    }

    // 日付変更後のクエリはまだ未解決。窓外の完了行は消え、窓をまたぐ finished / failed
    // 行と翌日の予約は残り、時間軸は読み込み中へ戻らない。ブロックは描画側の幅ガードでも
    // 隠れるので、窓外の行が消えたことは詳細一覧で判定する。
    expect(screen.queryByRole('status', { name: '時間軸を読み込み中' })).not.toBeInTheDocument()
    expect(screen.getByTestId('home-ops-timeline-frame')).toBeInTheDocument()
    expect(
      screen
        .getAllByTestId('home-timeline-block')
        .map((block) => block.getAttribute('title'))
        .sort(),
    ).toEqual(['日またぎの完了', '日またぎの失敗', '翌日の予約'].sort())

    const details = await openTimelineDetails()
    expect(within(details).queryByText(/前日の完了/)).not.toBeInTheDocument()
    expect(within(details).getByText(/日またぎの完了/)).toBeInTheDocument()
  })

})

describe('ホーム管理モード: 窓は常に今日 0 時から（午前に開いても）', () => {
  it('午前 9 時に開いても「いま」の線は 9 時の位置にあり、午前の録画・録画中も窓に入る', async () => {
    const morning = dayStart.getTime() + 9 * HOUR
    vi.setSystemTime(morning)
    const at = (hours: number) => new Date(dayStart.getTime() + hours * HOUR).toISOString()
    stubApi({
      finished: [recording(1, '朝の完了', 'finished', { startAt: at(7), durationMs: HOUR })],
      recording: [recording(2, '朝の録画中', 'recording', { startAt: at(8.75), durationMs: HOUR })],
    })
    renderHome()

    const titles = (await screen.findAllByTestId('home-timeline-block')).map((block) =>
      block.getAttribute('title'),
    )
    expect(titles.sort()).toEqual(['朝の完了', '朝の録画中'])
    // jsdom の window.innerWidth は 1024（desktop の 64px/h）。9 時 = 9 * 64px。
    expect(screen.getByTestId('home-timeline-now')).toHaveStyle({ left: '576px' })
    expect(screen.getByRole('heading', { name: '今日 0 時 → 明日の終わり' })).toBeInTheDocument()
  })
})

describe('ホーム管理モード: 0 時をまたぐ録画は窓の左端で切って描く', () => {
  it('0 時をまたぐ録画は、録画中・録れた・失敗とも 0:20 に開いた時間軸に出て、窓の前に終わったものは出ない', async () => {
    // 翌日 00:20 に開く。窓の始点はその日の 0:00、前日 23:40 開始の 140 分の録画が録画中。
    const tomorrow = new Date(dayStart)
    tomorrow.setDate(tomorrow.getDate() + 1)
    const after = tomorrow.getTime() + 20 * 60_000
    vi.setSystemTime(after)
    const at = (minutes: number) => new Date(tomorrow.getTime() + minutes * 60_000).toISOString()
    stubApi({
      recording: [recording(1, '日またぎの映画', 'recording', { startAt: at(-20), durationMs: 140 * 60_000 })],
      finished: [
        recording(2, '日またぎの完了', 'finished', { startAt: at(-30), durationMs: 40 * 60_000 }),
        recording(3, '前日に終わった完了', 'finished', { startAt: at(-90), durationMs: 60 * 60_000 }),
      ],
      failed: [recording(4, '日またぎの失敗', 'failed', { startAt: at(-10), durationMs: 20 * 60_000 })],
    })
    renderHome()

    const blocks = await screen.findAllByTestId('home-timeline-block')
    expect(blocks.map((block) => `${block.dataset.kind}:${block.getAttribute('title')}`).sort()).toEqual([
      'failed:日またぎの失敗',
      'finished:日またぎの完了',
      'recording:日またぎの映画',
    ])
    // 左端で切る: 開始は窓の始点（0px）、幅は 0:00〜2:00 の 2 時間（jsdom は 64px/h）。
    const movie = blocks.find((block) => block.getAttribute('title') === '日またぎの映画')!
    expect(movie).toHaveStyle({ left: '0px', width: '128px' })
    // 窓の前に終わった録画は詳細一覧にも出さない（幅 0 のブロックは描かれないので一覧で見る）。
    const details = await openTimelineDetails()
    expect(within(details).getAllByTestId('home-timeline-detail-row').map((row) => row.textContent)).toEqual([
      '7/25 23:30地デジ日またぎの完了録れた',
      '7/25 23:40地デジ日またぎの映画録画中',
      '7/25 23:50地デジ日またぎの失敗失敗',
    ])
  })
})

describe('ホーム管理モード: 共有時計の暦日境界', () => {
  it('管理のクエリ購読を保って切り替えると、新しい窓の取得中も前の時間軸を表示する', async () => {
    const beforeMidnight = new Date(2026, 6, 25, 23, 59, 58, 0)
    vi.useFakeTimers({ shouldAdvanceTime: true })
    vi.setSystemTime(beforeMidnight)
    const overnight = recording(81, '日またぎの完了', 'finished', {
      startAt: new Date(2026, 6, 26, 1, 0).toISOString(),
      durationMs: HOUR,
    })
    const api = stubApi({
      finished: [overnight],
      pendingTimelineStatusesAfterFirstCall: new Set(['finished', 'failed']),
    })
    renderHome('/?mode=watch')

    fireEvent.click(within(await screen.findByTestId('home-mode-toggle')).getByRole('link', { name: '管理' }))
    await waitFor(() =>
      expect(within(screen.getByTestId('home-mode-toggle')).getByRole('link', { name: '管理' }))
        .toHaveAttribute('aria-current', 'page'),
    )
    const timeline = await screen.findByTestId('home-ops-timeline')
    await waitFor(() => {
      expect(
        [...timeline.querySelectorAll('[data-testid="home-timeline-block"]')].some(
          (block) => block.getAttribute('title') === '日またぎの完了',
        ),
      ).toBe(true)
    })

    fireEvent.click(within(screen.getByTestId('home-mode-toggle')).getByRole('link', { name: '見る' }))
    await waitFor(() =>
      expect(within(screen.getByTestId('home-mode-toggle')).getByRole('link', { name: '見る' }))
        .toHaveAttribute('aria-current', 'page'),
    )
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_100)
    })
    expect(screen.queryByTestId('home-ops-timeline')).not.toBeInTheDocument()

    fireEvent.click(within(screen.getByTestId('home-mode-toggle')).getByRole('link', { name: '管理' }))
    await waitFor(() => {
      expect(api.unresolvedCount('/api/recordings?status=finished')).toBe(1)
      expect(api.unresolvedCount('/api/recordings?status=failed')).toBe(1)
    })

    expect(screen.getByTestId('home-timeline-now-label')).toHaveTextContent('00:00')
    expect(screen.queryByRole('status', { name: '時間軸を読み込み中' })).not.toBeInTheDocument()
    expect(
      [...screen.getByTestId('home-ops-timeline').querySelectorAll('[data-testid="home-timeline-block"]')]
        .some((block) => block.getAttribute('title') === '日またぎの完了'),
    ).toBe(true)
  })

  it('購読者 0 の間に日をまたいでから開いても、古い時刻の窓を要求しない', async () => {
    const staleMs = new Date(2026, 6, 24, 23, 0, 0, 0).getTime()
    const freshMs = staleMs + 2 * HOUR // 7/25 01:00
    vi.setSystemTime(staleMs)
    // 7/25 10:00。古い窓（7/24 0 時から 48 時間）と新しい窓（7/25 0 時から）の両方に入る。
    const { fetchMock } = stubApi({ reservations: [reservation(1, '朝の予約', -10 * HOUR)] })
    const first = renderHome()
    expect(await screen.findByTestId('home-timeline-now-label')).toHaveTextContent('23:00')
    first.unmount()

    // 時計の購読者がいない画面に 2 時間いてから、ホームを開き直す。
    vi.setSystemTime(freshMs)
    fetchMock.mockClear()
    renderHome()
    expect(await screen.findByTestId('home-timeline-now-label')).toHaveTextContent('01:00')

    const urls = fetchMock.mock.calls.map(([input]) => new URL(String(input), 'http://localhost'))
    // 録画中（`status=recording`）は時間の窓を持たないので除く。
    const timelineRanges = urls
      .filter(
        (url) =>
          url.pathname === '/api/recordings/timeline' &&
          url.searchParams.get('status') !== 'recording',
      )
      .map((url) => `${url.searchParams.get('status')} ${url.searchParams.get('from')}|${url.searchParams.get('to')}`)
    const overageWindows = urls
      .filter((url) => url.pathname === '/api/capacity/overages')
      .map((url) => `${url.searchParams.get('start')}|${url.searchParams.get('end')}`)
    // 今日 0 時の 24 時間前から、明後日 0 時まで。
    const freshRange = `${new Date(2026, 6, 24).toISOString()}|${new Date(2026, 6, 27).toISOString()}`
    expect(timelineRanges).toEqual([`finished ${freshRange}`, `failed ${freshRange}`])
    // 容量超過の start は正時に揃えた今（7/25 01:00）、end は明後日 0 時。
    expect(overageWindows).toEqual([
      `${new Date(freshMs).toISOString()}|${new Date(2026, 6, 27).toISOString()}`,
    ])
  })

  it('0 時に時間軸の始点と容量・録画の窓を進める', async () => {
    const beforeMidnight = new Date(2026, 6, 25, 23, 59, 58, 0)
    vi.useFakeTimers({ shouldAdvanceTime: true })
    vi.setSystemTime(beforeMidnight)
    const { fetchMock } = stubApi({
      reservations: [reservation(1, '深夜の予約', 5 * HOUR)],
    })
    renderHome()

    expect(await screen.findByTestId('home-timeline-now-label')).toHaveTextContent('23:59')
    expect(Number.parseFloat(screen.getByTestId('home-timeline-now').style.left)).toBeGreaterThan(1)

    const timelineRanges = () => fetchMock.mock.calls
      .map(([input]) => new URL(String(input), 'http://localhost'))
      .filter(
        (url) =>
          url.pathname === '/api/recordings/timeline' &&
          url.searchParams.get('status') === 'finished',
      )
      .map((url) => `${url.searchParams.get('from')}|${url.searchParams.get('to')}`)
    expect(timelineRanges().length).toBeGreaterThan(0)

    // ユーザー操作や別 query の完了を待たず、共有時計の正時 wake だけで進める。
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_100)
    })
    await waitFor(() => expect(new Set(timelineRanges()).size).toBe(2))

    expect(screen.getByTestId('home-timeline-now-label')).toHaveTextContent('00:00')
    expect(Number.parseFloat(screen.getByTestId('home-timeline-now').style.left)).toBeLessThan(1)
  })
})
