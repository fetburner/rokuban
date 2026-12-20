import { QueryClient } from '@tanstack/react-query'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { getListContinueWatchingQueryKey, getListRecordingsQueryKey } from '@/api/generated'
import type { CapacityOverage, CircuitBreaker, EncodeQueueSummary, Recording, Reservation, StorageRoot } from '@/api/generated'
import { HOME_RECORDING_STRIP_HERO_WAIT_MS } from '@/components/home-watch'
import { recordingMedia } from '@/test/recording-media'
import { HOME_MODE_STORAGE_KEY } from '@/lib/home-mode'
import { HomePage } from '@/pages/home'
import { renderInRouter } from '@/test/router'
import { recordingTimelineList } from '@/test/recording-timeline'

/** 時刻はローカルの 0 時基準で組む（表示に時刻が入るのでタイムゾーンに依存させない）。 */
const dayStart = new Date(2026, 6, 25, 0, 0, 0, 0)
const nowMs = dayStart.getTime() + 20 * 3_600_000 // 当日 20:00 を「今」とする
const HOUR = 3_600_000

/**
 * ホームが完了録画を取るときに送る `limit`（`pages/home-data.ts` の
 * `DROP_WARNING_SCAN_LIMIT`）。stub がこの値のリクエストだけに応えるので、
 * 実装が送る `limit` を変えるとフィクスチャが届かずテストが落ちる（意図的）。
 * 表示件数（6）の方は期待値としてリテラルで書く --- 実装の定数と比較する
 * アサーションは、定数を変えても通ってしまい何も主張しない。
 */
const DROP_WARNING_SCAN_LIMIT = 20

/**
 * ホームが失敗録画を取るときに送る `limit`（`pages/home-data.ts` の
 * `FAILED_RECORDING_SCAN_LIMIT`）。上記 `DROP_WARNING_SCAN_LIMIT` と同じ理由で
 * リテラルにしてある。
 */
const FAILED_RECORDING_SCAN_LIMIT = 20

/**
 * HomePage は共有時計のスナップショットを使う。フィクスチャの `nowMs` と
 * `setSystemTime` の時刻を一致させないと、窓判定（今夜〜明日の予約）がずれる。
 * 通常テストでは `setSystemTime` だけを使い、`waitFor`/`findBy*` の実タイマーを
 * 動かす。時計境界を進めるテストだけ fake timer を明示する。
 *
 * **例外は「実時計でのクエリキー安定性」の describe ブロック** --- そこでは
 * `vi.useRealTimers()` でこの固定を明示的に解除する。時計を止めた構成は
 * 「時計が動くことに起因する欠陥」を原理的に検出できないため（レビューで発覚。
 * web/e2e/README.md §判定を足すときの規律）。
 */
beforeEach(() => {
  vi.setSystemTime(nowMs)
})
afterEach(() => {
  vi.useRealTimers()
  localStorage.removeItem(HOME_MODE_STORAGE_KEY)
})

function iso(offsetMsFromNow: number): string {
  return new Date(nowMs + offsetMsFromNow).toISOString()
}

function recording(id: number, title: string, status: Recording['status'], overrides: Partial<Recording> = {}): Recording {
  return {
    id,
    site: 'default',
    source: 'manual',
    serviceName: 'NHK総合',
    channelType: 'GR',
    channel: '27',
    networkId: 32736,
    serviceId: 1024,
    eventId: id,
    title,
    startAt: iso(-HOUR),
    durationMs: HOUR,
    status,
    keepOriginal: 'always',
    media: recordingMedia(overrides.id ?? id, overrides.encodedAssets),
    cmDetection: { state: 'disabled' },
    createdAt: iso(-HOUR),
    ...overrides,
  }
}

function reservation(id: number, title: string, startOffsetMs: number, overrides: Partial<Reservation> = {}): Reservation {
  return {
    site: 'default',
    programId: id * 10,
    source: 'manual',
    state: 'active',
    title,
    serviceName: 'テスト局',
    channelType: 'GR',
    startAt: iso(startOffsetMs),
    durationMs: HOUR,
    createdAt: iso(-HOUR),
    updatedAt: iso(-HOUR),
    skip: false,
    series: null,
    ...overrides,
  }
}

function breaker(name: CircuitBreaker['name'] = 'ruler_deletes'): CircuitBreaker {
  return {
    site: 'default',
    store: '',
    name,
    trippedAt: iso(-HOUR),
    pending: 42,
    threshold: 20,
    detail: { total: 42 },
  }
}

function overage(startOffsetMs: number, endOffsetMs: number): CapacityOverage {
  return {
    site: 'default',
    startAt: iso(startOffsetMs),
    endAt: iso(endOffsetMs),
    shortfall: 1,
    jammedTypes: ['BS'],
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

type Fixtures = {
  recording?: Recording[]
  /**
   * 完了録画。ドロップ警告（`status=finished&limit=20`）は全件から拾い、
   * 時間軸（`limit=200` + `from` / `to`）は開始時刻の範囲で絞って返す。
   */
  finished?: Recording[]
  /**
   * 失敗録画（`status=failed&limit=20`）。取得した全件のうち
   * `FAILED_RECORDING_WARNING_WINDOW_MS`（recency 窓）の中だけを警告セクションに
   * 出す。既定の `recording()` の `startAt` は「今」の 1 時間前なので窓には
   * 必ず収まる。
   */
  failed?: Recording[]
  reservations?: Reservation[]
  breakers?: CircuitBreaker[]
  overages?: CapacityOverage[]
  continueWatching?: Recording[]
  storage?: StorageRoot[]
  encodeQueue?: EncodeQueueSummary
  /** 特定パスの応答を意図的に遅延させ、読み込み中の状態を作るためのフック。 */
  pendingPaths?: Set<string>
  /**
   * `/api/recordings` の**特定の `status` だけ**を遅延させるフック。ホームは同じ
   * パスへ 3 本（`recording` / `finished` / `failed`）投げるので、`pendingPaths`
   * （パス単位）では 1 本だけを未解決にできない --- 「警告の材料 4 本のうち
   * 失敗録画だけが遅れている」を作るために `status` 単位の口が要る。
   */
  pendingRecordingStatuses?: Set<string>
  /**
   * 特定パスの **2 回目以降**の呼び出しだけを遅延させるフック。クエリキーが
   * 進んだ瞬間（時境界の越え際）に前のデータを見せ続けるかを、確定的に測る
   * ために使う --- 2 回目を即答させると「消えた一瞬」が assert より先に
   * 終わってしまい、壊れていても緑になる（docs/workflow.md「非同期の空虚な成功」）。
   */
  pendingAfterFirstCall?: Set<string>
  /** 時間軸の finished / failed クエリについて、2 つ目のキーの応答を遅らせる。 */
  pendingTimelineStatusesAfterFirstCall?: Set<string>
  /** 特定パスを 500 で応答させる。 */
  errorPaths?: Set<string>
}

/**
 * stubApi はホームが叩く 7 本の GET を振り分ける。`/api/recordings` は `status`
 * クエリで「いま録画中」「完了録画（表示 + ドロップ検出）」「失敗録画（警告）」を
 * 分ける（サーバーの絞り込みを模す）。
 *
 * 時間軸（`limit=200`）は名前付きの `/api/recordings/timeline` だけが受け、時間軸の
 * 項目だけに削った形で返す。遅延・失敗・呼び出し回数の鍵は `/api/recordings` と
 * 共有する（時間軸と警告は同じ録画の集合を status ごとに読む、という扱いを保つ）。
 */
function stubApi(fixtures: Fixtures) {
  const pendingResolvers: Array<{ key: string; done: boolean; run: () => void }> = []
  const callCounts = new Map<string, number>()
  const timelineStatusCallCounts = new Map<string, number>()
  const fetchMock = vi.fn((input: string | URL | Request) => {
    const url = new URL(String(input), 'http://localhost')
    const isTimelinePath = url.pathname === '/api/recordings/timeline'
    const p = isTimelinePath ? '/api/recordings' : url.pathname
    const callCount = (callCounts.get(p) ?? 0) + 1
    callCounts.set(p, callCount)
    const timelineStatus =
      p === '/api/recordings' && url.searchParams.get('limit') === '200'
        ? url.searchParams.get('status')
        : null
    const timelineStatusCallCount =
      timelineStatus === null
        ? 0
        : (timelineStatusCallCounts.get(timelineStatus) ?? 0) + 1
    if (timelineStatus !== null) timelineStatusCallCounts.set(timelineStatus, timelineStatusCallCount)

    const respond = (): Response => {
      if (fixtures.errorPaths?.has(p)) return jsonResponse({ error: 'boom' }, 500)
      if (p === '/api/recordings') {
        const status = url.searchParams.get('status')
        const limit = url.searchParams.get('limit')
        const from = url.searchParams.get('from')
        const to = url.searchParams.get('to')
        if (status === null) throw new Error('home must not fetch recordings without status')
        // サーバーと同じく `from` / `to` は開始時刻（`program_start_at`）の範囲で、
        // 付いたものだけで絞る。
        const inRange = (item: Recording) => {
          const start = new Date(item.startAt).getTime()
          return (from === null || start >= new Date(from).getTime()) &&
            (to === null || start < new Date(to).getTime())
        }
        const serverFailed = (fixtures.failed ?? []).filter(
          (item) => (item as Recording & { supersededAt?: string }).supersededAt === undefined,
        )
        if ((limit === '200') !== isTimelinePath) {
          throw new Error(`home timeline must use /api/recordings/timeline: ${url.pathname}${url.search}`)
        }
        if (isTimelinePath) {
          const source = status === 'recording'
            ? fixtures.recording
            : status === 'finished'
              ? fixtures.finished
              : status === 'failed'
                ? serverFailed
                : []
          return jsonResponse(recordingTimelineList((source ?? []).filter(inRange)))
        }
        if (status === 'recording') return jsonResponse(fixtures.recording ?? [])
        if (status === 'finished' && limit === String(DROP_WARNING_SCAN_LIMIT)) {
          return jsonResponse(fixtures.finished ?? [])
        }
        if (status === 'failed' && limit === String(FAILED_RECORDING_SCAN_LIMIT)) {
          // サーバーと同じく開始時刻の降順で上限まで返す。下限（`from`）は付いたときだけ効く。
          const newestFirst = serverFailed
            .filter(inRange)
            .toSorted((a, b) => Date.parse(b.startAt) - Date.parse(a.startAt) || b.id - a.id)
          return jsonResponse(newestFirst.slice(0, FAILED_RECORDING_SCAN_LIMIT))
        }
        return jsonResponse([])
      }
      if (p === '/api/recordings/continue-watching') return jsonResponse(fixtures.continueWatching ?? [])
      if (p === '/api/reservations/schedule') return jsonResponse(fixtures.reservations ?? [])
      if (p === '/api/breakers') return jsonResponse(fixtures.breakers ?? [])
      if (p === '/api/capacity/overages') return jsonResponse(fixtures.overages ?? [])
      if (p === '/api/storage') return jsonResponse(fixtures.storage ?? [])
      if (p === '/api/encode-queue') {
        return jsonResponse(fixtures.encodeQueue ?? { queued: 0, running: 0, awaitingReview: 0 })
      }
      throw new Error(`unexpected fetch: ${p}`)
    }

    // `/api/recordings` は 3 本（status ごと）が同じパスに来るので、遅延の識別子は
    // status まで含めた鍵にする（`unresolvedCount` もこの鍵で数える）。
    const recordingStatus = p === '/api/recordings' ? url.searchParams.get('status') : null
    const pendingKey = recordingStatus === null ? p : `${p}?status=${recordingStatus}`
    const isPending =
      fixtures.pendingPaths?.has(p) ||
      (recordingStatus !== null &&
        fixtures.pendingRecordingStatuses?.has(recordingStatus) === true) ||
      (fixtures.pendingAfterFirstCall?.has(p) === true && callCount > 1) ||
      (timelineStatus !== null &&
        fixtures.pendingTimelineStatusesAfterFirstCall?.has(timelineStatus) === true &&
        timelineStatusCallCount > 1)
    if (isPending) {
      return new Promise<Response>((resolve) => {
        pendingResolvers.push({ key: pendingKey, done: false, run: () => resolve(respond()) })
      })
    }
    return Promise.resolve(respond())
  })
  globalThis.fetch = fetchMock as unknown as typeof fetch
  return {
    fetchMock,
    resolvePending: () => {
      for (const entry of pendingResolvers) {
        if (entry.done) continue
        entry.done = true
        entry.run()
      }
    },
    /**
     * unresolvedCount は `key` 宛で**まだ解決していない**応答の数。`key` はパス
     * （`/api/reservations/schedule`）か、`/api/recordings` なら status 付き
     * （`/api/recordings?status=failed`）。
     *
     * 「未解決のまま」を前提に書いたテストが、遅延の仕掛けが静かに効かなく
     * なった（= 即答するようになった）ときに空虚な成功へ転ぶのを防ぐための
     * ガード。前提そのものを assert できるようにしておく。
     */
    unresolvedCount: (key: string) =>
      pendingResolvers.filter((e) => e.key === key && !e.done).length,
  }
}

// 再開フレームの動画は主画像の読み込み後に取りに行く。主画像の load を起こしてから動画を返す。
async function findResumeVideoAfterHeroImage() {
  const video = await screen.findByTestId('home-hero-resume-video')
  act(() => fireEvent.load(screen.getByTestId('home-hero-thumbnail-image')))
  return video
}

function renderHome(path = '/?mode=ops', queryClient?: QueryClient) {
  return renderInRouter(<HomePage />, { path: '/', initialEntries: [path], queryClient })
}

/** 「要対応」の行をタイトルで探す（時間軸の詳細一覧や title 属性と取り違えない）。 */
async function findWarningRow(title: string): Promise<HTMLElement> {
  const section = (await screen.findByRole('heading', { name: '要対応' })).closest('section')!
  const el = await within(section).findByText(title, { selector: '[data-testid="warning-title"]' })
  return el.closest('li')!
}

async function openTimelineDetails() {
  const details = await screen.findByTestId('home-timeline-details')
  fireEvent.click(within(details).getByText('録画・予約の詳細'))
  return details
}

describe('ホーム: 見る / 管理モード（issue #1020）', () => {
  it('既定は「見る」、URL が無いときだけ端末の保存値を使う', async () => {
    stubApi({})
    const defaultHome = renderHome('/')
    const toggle = await screen.findByTestId('home-mode-toggle')
    expect(within(toggle).getByRole('link', { name: '見る' })).toHaveAttribute('aria-current', 'page')
    expect(defaultHome.router.state.location.search).toMatchObject({})
    defaultHome.unmount()

    localStorage.setItem(HOME_MODE_STORAGE_KEY, 'ops')
    stubApi({})
    renderHome('/')
    const opsToggle = await screen.findByTestId('home-mode-toggle')
    expect(within(opsToggle).getByRole('link', { name: '管理' })).toHaveAttribute('aria-current', 'page')
    expect(await screen.findByText('表示できる項目がありません')).toBeInTheDocument()
  })

  it('有効な URL が保存値より優先され、選択したモードを保存する', async () => {
    localStorage.setItem(HOME_MODE_STORAGE_KEY, 'ops')
    stubApi({})
    renderHome('/?mode=watch')
    const toggle = await screen.findByTestId('home-mode-toggle')
    const watch = within(toggle).getByRole('link', { name: '見る' })
    expect(watch).toHaveAttribute('aria-current', 'page')
    fireEvent.click(within(toggle).getByRole('link', { name: '管理' }))
    await waitFor(() => expect(localStorage.getItem(HOME_MODE_STORAGE_KEY)).toBe('ops'))
    expect(await screen.findByText('表示できる項目がありません')).toBeInTheDocument()
  })

  it('未知の URL 値は無視し、保存値が無ければ見るへ戻る', async () => {
    stubApi({})
    renderHome('/?mode=unexpected')
    const toggle = await screen.findByTestId('home-mode-toggle')
    expect(within(toggle).getByRole('link', { name: '見る' })).toHaveAttribute('aria-current', 'page')
  })

  it('続きからと完了録画の両方が解決するまで主役を決めない', async () => {
    const api = stubApi({
      finished: [recording(90, '後から届く完了録画', 'finished', { sizeBytes: 100 })],
      pendingPaths: new Set(['/api/recordings/continue-watching']),
    })
    renderHome('/?mode=watch')
    await waitFor(() =>
      expect(api.unresolvedCount('/api/recordings/continue-watching')).toBe(1),
    )
    expect(screen.queryByText('後から届く完了録画')).not.toBeInTheDocument()
    expect(screen.queryByTestId('home-primary-action')).not.toBeInTheDocument()

    await act(async () => api.resolvePending())
    expect(await screen.findByText('後から届く完了録画')).toBeInTheDocument()
    const primaryAction = screen.getByTestId('home-primary-action')
    const thumbnail = screen.getByTestId('home-next-watch-thumbnail')
    expect(primaryAction).toHaveTextContent('再生')
    expect(primaryAction).toHaveAttribute('href', '/recordings/90')
    expect(thumbnail.tagName).toBe('A')
    expect(thumbnail).toHaveAttribute('href', '/recordings/90')
    expect(thumbnail).toHaveAttribute('tabindex', '-1')
    expect(thumbnail).toHaveAttribute('aria-hidden', 'true')
  })

  it('続きからを主役にし、最初からのリンクは再開位置を復元しない詳細へ向ける', async () => {
    stubApi({
      continueWatching: [
        recording(31, '続きの番組', 'finished', { resumePositionMs: 330_000 }),
        recording(32, '次の続き', 'finished', { resumePositionMs: 420_000 }),
      ],
      finished: [recording(33, 'もっと新しい未視聴', 'finished', { sizeBytes: 100 })],
    })
    renderHome('/?mode=watch')

    expect(await screen.findByRole('heading', { name: '続きの番組' })).toBeInTheDocument()
    const primaryAction = await screen.findByTestId('home-primary-action')
    expect(primaryAction).toHaveTextContent('続きから再生')
    expect(primaryAction).toHaveAttribute('href', '/recordings/31')
    const thumbnail = screen.getByTestId('home-next-watch-thumbnail')
    expect(thumbnail.tagName).toBe('A')
    expect(thumbnail).toHaveAttribute('href', '/recordings/31')
    expect(thumbnail).toHaveAttribute('tabindex', '-1')
    expect(thumbnail).toHaveAttribute('aria-hidden', 'true')
    expect(primaryAction).not.toHaveAttribute('tabindex', '-1')
    const beginning = screen.getByRole('link', { name: '最初から' })
    expect(beginning.getAttribute('href')).toContain('fromBeginning=true')
    expect(screen.queryByText(/再生元/)).not.toBeInTheDocument()
    // ラフ（#1020）: ▶ 付きの主ボタン、メタは 1 行で位置を末尾に、サムネ内に局名と進み線
    expect(screen.getByTestId('home-primary-action')).toHaveTextContent('▶')
    expect(screen.getByText(/\(.\) \d\d:\d\d · NHK総合 · 5:30 \/ 1:00:00$/)).toBeInTheDocument()
    expect(screen.getByTestId('home-hero-station')).toHaveTextContent('NHK総合')
    expect(screen.getByTestId('home-hero-progress-line')).toBeInTheDocument()
    expect(
      within(screen.getByRole('region', { name: '次に見る 1 本' })).queryByRole('progressbar'),
    ).not.toBeInTheDocument()
    // 「ほかの新着」のサムネイルには重ねない
    expect(screen.getAllByTestId('home-hero-station')).toHaveLength(1)
  })

  it('録画中の主役サムネイルは再生用ハッシュなしの録画詳細へ向ける', async () => {
    stubApi({
      continueWatching: [recording(41, '録画中の続き', 'recording', { resumePositionMs: 330_000 })],
    })
    renderHome('/?mode=watch')

    const primaryAction = await screen.findByTestId('home-primary-action')
    const thumbnail = screen.getByTestId('home-next-watch-thumbnail')
    expect(primaryAction).toHaveAttribute('href', '/recordings/41')
    expect(thumbnail).toHaveAttribute('href', '/recordings/41')
    expect(thumbnail).toHaveAttribute('tabindex', '-1')
    expect(thumbnail).toHaveAttribute('aria-hidden', 'true')
  })

  it('続きからの主役は非カット版を優先して保存位置へシークし、棚は固定画像のままにする', async () => {
    const nonCut = recording(41, '続きの主役', 'finished', {
      resumePositionMs: 330_000,
      encodedAssets: [
        {
          profile: 'cut',
          cut: true,
          keepRanges: [
            { startMs: 0, endMs: 100_000 },
            { startMs: 200_000, endMs: 600_000 },
          ],
          sizeBytes: 200,
        },
        { profile: 'h264', sizeBytes: 100 },
      ],
    })
    const nextArrival = recording(42, '次の新着', 'finished', {
      resumePositionMs: 420_000,
      encodedAssets: [{ profile: 'h264', sizeBytes: 100 }],
    })
    stubApi({ continueWatching: [nonCut, nextArrival] })
    renderHome('/?mode=watch')

    const video = await screen.findByTestId('home-hero-resume-video')
    // 主画像が読み込み終わるまで、動画は取りに行かない。
    expect(video).not.toHaveAttribute('src')
    act(() => fireEvent.load(screen.getByTestId('home-hero-thumbnail-image')))
    expect(video).toHaveAttribute('src', '/api/media/recordings/41/file?profile=h264&fixture=1')
    expect(video).toHaveProperty('muted', true)
    expect(video).toHaveProperty('playsInline', true)
    expect(video).toHaveAttribute('preload', 'metadata')
    expect(video).toHaveProperty('controls', false)
    expect(screen.getByTestId('home-hero-thumbnail-image')).toBeInTheDocument()
    expect(screen.getByTestId('home-hero-thumbnail-image')).toHaveAttribute('fetchpriority', 'high')
    expect(screen.getByTestId('home-hero-thumbnail-image')).toHaveAttribute('loading', 'eager')
    // 主画像は小さい版と本体を幅で並べ、src 属性は本体のまま（読み込みの完了は src 属性の URL で覚える）。
    expect(screen.getByTestId('home-hero-thumbnail-image')).toHaveAttribute('src', nonCut.media.thumbnailUrl)
    expect(screen.getByTestId('home-hero-thumbnail-image')).toHaveAttribute(
      'srcset',
      `${nonCut.media.thumbnailSmallUrl} 672w, ${nonCut.media.thumbnailUrl} 1920w`,
    )
    expect(screen.getByTestId('home-hero-thumbnail-image')).toHaveAttribute('sizes', '(min-width: 768px) min(64rem, 70vw), 100vw')

    let seekTarget = 0
    Object.defineProperty(video, 'duration', { configurable: true, value: 3600 })
    Object.defineProperty(video, 'readyState', { configurable: true, value: HTMLMediaElement.HAVE_METADATA })
    Object.defineProperty(video, 'currentTime', {
      configurable: true,
      get: () => seekTarget,
      set: (value: number) => { seekTarget = value },
    })
    Object.defineProperty(video, 'requestVideoFrameCallback', { configurable: true, value: () => 1 })
    act(() => fireEvent.loadedMetadata(video))
    expect(seekTarget).toBe(330)

    const continueList = screen.getByTestId('home-continue-list')
    expect(continueList.querySelector('video')).toBeNull()
  })

  it('カット版だけならその asset の keepRanges で原本の保存位置を写す', async () => {
    const continuation = recording(43, 'カット版のみの主役', 'finished', {
      resumePositionMs: 330_000,
      encodedAssets: [{
        profile: 'cut',
        cut: true,
        keepRanges: [
          { startMs: 0, endMs: 100_000 },
          { startMs: 200_000, endMs: 600_000 },
        ],
        sizeBytes: 100,
      }],
    })
    stubApi({ continueWatching: [continuation] })
    renderHome('/?mode=watch')

    const video = await findResumeVideoAfterHeroImage()
    expect(video).toHaveAttribute('src', '/api/media/recordings/43/file?profile=cut&fixture=1')
    let seekTarget = 0
    Object.defineProperty(video, 'duration', { configurable: true, value: 3600 })
    Object.defineProperty(video, 'readyState', { configurable: true, value: HTMLMediaElement.HAVE_METADATA })
    Object.defineProperty(video, 'currentTime', {
      configurable: true,
      get: () => seekTarget,
      set: (value: number) => { seekTarget = value },
    })
    Object.defineProperty(video, 'requestVideoFrameCallback', { configurable: true, value: () => 1 })
    act(() => fireEvent.loadedMetadata(video))
    expect(seekTarget).toBe(230)
  })

  it('停止中のカット版は seeked と取得済みフレームで再開位置を表示する', async () => {
    const continuation = recording(48, '停止中シークの主役', 'finished', {
      resumePositionMs: 16_432,
      encodedAssets: [{
        profile: 'cut',
        cut: true,
        keepRanges: [
          { startMs: 0, endMs: 5_400 },
          { startMs: 10_800, endMs: 22_000 },
        ],
        sizeBytes: 100,
      }],
    })
    stubApi({ continueWatching: [continuation] })
    renderHome('/?mode=watch')

    const video = await findResumeVideoAfterHeroImage()
    expect(video).toHaveProperty('paused', true)
    let seekTarget = 0
    Object.defineProperty(video, 'duration', { configurable: true, value: 16.6166 })
    Object.defineProperty(video, 'readyState', {
      configurable: true,
      value: HTMLMediaElement.HAVE_CURRENT_DATA,
    })
    Object.defineProperty(video, 'currentTime', {
      configurable: true,
      get: () => seekTarget,
      set: (value: number) => { seekTarget = value },
    })
    // 停止中に requestVideoFrameCallback のコールバックが届かない状態を再現する。
    Object.defineProperty(video, 'requestVideoFrameCallback', { configurable: true, value: () => 1 })

    act(() => fireEvent.loadedMetadata(video))
    expect(seekTarget).toBe(11.032)
    expect(video).toHaveAttribute('data-resume-state', 'waiting')

    seekTarget = 0
    act(() => fireEvent.seeked(video))
    expect(video).toHaveAttribute('data-resume-state', 'waiting')

    seekTarget = 11.032
    act(() => fireEvent.seeked(video))
    expect(video).toHaveAttribute('data-resume-state', 'ready')
    expect(video).toHaveStyle({ opacity: '1' })
  })

  it('保存位置のフレームを表示した後は timeout fallback に戻らない', async () => {
    const recordingWithResume = recording(47, '表示後も維持する', 'finished', {
      resumePositionMs: 330_000,
      encodedAssets: [{ profile: 'h264', sizeBytes: 100 }],
    })
    stubApi({ continueWatching: [recordingWithResume] })

    let fallback: { callback: () => void; cleared: boolean } | undefined
    const fallbackId = 8_047
    const originalSetTimeout = window.setTimeout.bind(window)
    const originalClearTimeout = window.clearTimeout.bind(window)
    const setTimeoutSpy = vi.spyOn(window, 'setTimeout').mockImplementation((handler, timeout, ...args) => {
      if (timeout === 8_000) {
        if (typeof handler !== 'function') throw new Error('resume timeout must use a callback')
        fallback = { callback: handler as () => void, cleared: false }
        return fallbackId
      }
      return originalSetTimeout(handler, timeout, ...args)
    })
    const clearTimeoutSpy = vi.spyOn(window, 'clearTimeout').mockImplementation((handle) => {
      if (handle === fallbackId && fallback !== undefined) {
        fallback.cleared = true
        return
      }
      originalClearTimeout(handle)
    })

    try {
      renderHome('/?mode=watch')
      const video = await findResumeVideoAfterHeroImage()
      let frameCallback: ((now: number, metadata: VideoFrameCallbackMetadata) => void) | undefined
      Object.defineProperty(video, 'duration', { configurable: true, value: 3600 })
      Object.defineProperty(video, 'readyState', {
        configurable: true,
        value: HTMLMediaElement.HAVE_CURRENT_DATA,
      })
      Object.defineProperty(video, 'requestVideoFrameCallback', {
        configurable: true,
        value: (callback: (now: number, metadata: VideoFrameCallbackMetadata) => void) => {
          frameCallback = callback
          return 1
        },
      })
      act(() => fireEvent.loadedMetadata(video))
      expect(frameCallback).toBeDefined()

      // シーク前に描かれた古いコマ（mediaTime 0）では ready にしない
      act(() => frameCallback?.(0, { mediaTime: 0 } as VideoFrameCallbackMetadata))
      expect(video).toHaveAttribute('data-resume-state', 'waiting')
      expect(video).toHaveStyle({ opacity: '0' })
      expect(fallback?.cleared).toBe(false)

      act(() => frameCallback?.(0, { mediaTime: 330 } as VideoFrameCallbackMetadata))
      expect(video).toHaveAttribute('data-resume-state', 'ready')
      expect(video).toHaveStyle({ opacity: '1' })
      expect(fallback?.cleared).toBe(true)
    } finally {
      setTimeoutSpy.mockRestore()
      clearTimeoutSpy.mockRestore()
    }
  })

  it('主画像の取得に失敗しても、再開フレームの動画は取りに行く', async () => {
    stubApi({
      continueWatching: [recording(50, '主画像が落ちる主役', 'finished', {
        resumePositionMs: 330_000,
        encodedAssets: [{ profile: 'h264', sizeBytes: 100 }],
      })],
    })
    renderHome('/?mode=watch')

    const video = await screen.findByTestId('home-hero-resume-video')
    expect(video).not.toHaveAttribute('src')
    act(() => fireEvent.error(screen.getByTestId('home-hero-thumbnail-image')))
    expect(video).toHaveAttribute('src', '/api/media/recordings/50/file?profile=h264&fixture=1')
    expect(video).toHaveAttribute('data-resume-state', 'waiting')
  })

  it('主画像が小さい版を読めなかったら、srcset を外して本体を読み直し、主役が替われば再び srcset を使う', async () => {
    const options = { resumePositionMs: 330_000, encodedAssets: [{ profile: 'h264', sizeBytes: 100 }] }
    const first = recording(56, '小さい版が無い主役', 'finished', options)
    const second = recording(57, '次の主役', 'finished', options)
    const fixtures: Fixtures = { continueWatching: [first] }
    stubApi(fixtures)
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 0 } } })
    renderHome('/?mode=watch', queryClient)

    const video = await screen.findByTestId('home-hero-resume-video')
    const image = screen.getByTestId('home-hero-thumbnail-image')
    // jsdom は画像を選ばず currentSrc が空のままなので、ブラウザが小さい版を選んだ状態を作る。
    const absolute = (url: string) => new URL(url, document.baseURI).href
    Object.defineProperty(image, 'currentSrc', { configurable: true, value: absolute(first.media.thumbnailSmallUrl) })
    act(() => fireEvent.error(image))
    // 本体の失敗とは数えない: 主画像は残り、srcset だけ外れて src は本体のまま。動画は本体を待つ。
    expect(screen.getByTestId('home-hero-thumbnail-image')).toBe(image)
    expect(image).not.toHaveAttribute('srcset')
    expect(image).toHaveAttribute('src', first.media.thumbnailUrl)
    expect(video).not.toHaveAttribute('src')

    // 主役が替わったら、新しい主画像は再び srcset を使う（失敗は URL ごとに覚える）。
    fixtures.continueWatching = [second]
    await act(() => queryClient.invalidateQueries())
    await waitFor(() => {
      expect(screen.getByTestId('home-hero-thumbnail-image')).toHaveAttribute('src', second.media.thumbnailUrl)
    })
    expect(screen.getByTestId('home-hero-thumbnail-image')).toHaveAttribute('srcset')
    fixtures.continueWatching = [first]
    await act(() => queryClient.invalidateQueries())
    await waitFor(() => {
      expect(screen.getByTestId('home-hero-thumbnail-image')).toHaveAttribute('src', first.media.thumbnailUrl)
    })

    // 本体の load で動画を取りに行く。
    const fullImage = screen.getByTestId('home-hero-thumbnail-image')
    expect(fullImage).not.toHaveAttribute('srcset')
    act(() => fireEvent.load(fullImage))
    expect(video).toHaveAttribute('src', '/api/media/recordings/56/file?profile=h264&fixture=1')
  })

  it('小さい版の失敗から読み直した本体も読めなければ、灰色の箱にして動画を取りに行く', async () => {
    stubApi({
      continueWatching: [recording(58, '本体も無い主役', 'finished', {
        resumePositionMs: 330_000,
        encodedAssets: [{ profile: 'h264', sizeBytes: 100 }],
      })],
    })
    renderHome('/?mode=watch')

    const video = await screen.findByTestId('home-hero-resume-video')
    const image = screen.getByTestId('home-hero-thumbnail-image')
    const smallUrl = new URL(image.getAttribute('srcset')!.split(' ')[0]!, document.baseURI).href
    Object.defineProperty(image, 'currentSrc', { configurable: true, value: smallUrl })
    act(() => fireEvent.error(image))
    expect(video).not.toHaveAttribute('src')

    // srcset を外した後のブラウザは本体（src）を currentSrc にする。
    Object.defineProperty(image, 'currentSrc', { configurable: true, value: (image as HTMLImageElement).src })
    act(() => fireEvent.error(image))
    expect(screen.queryByTestId('home-hero-thumbnail-image')).not.toBeInTheDocument()
    expect(video).toHaveAttribute('src', '/api/media/recordings/58/file?profile=h264&fixture=1')
  })

  it('8 秒の打ち切りは、主画像を待つ間は数えず、動画を取りに行った時から数える', async () => {
    stubApi({
      continueWatching: [recording(51, '打ち切りの起点', 'finished', {
        resumePositionMs: 330_000,
        encodedAssets: [{ profile: 'h264', sizeBytes: 100 }],
      })],
    })
    const resumeTimeouts: number[] = []
    const originalSetTimeout = window.setTimeout.bind(window)
    const setTimeoutSpy = vi.spyOn(window, 'setTimeout').mockImplementation((handler, timeout, ...args) => {
      if (timeout === 8_000) {
        resumeTimeouts.push(timeout)
        return 8_051
      }
      return originalSetTimeout(handler, timeout, ...args)
    })
    try {
      renderHome('/?mode=watch')
      const video = await screen.findByTestId('home-hero-resume-video')
      expect(video).not.toHaveAttribute('src')
      expect(resumeTimeouts).toHaveLength(0)

      act(() => fireEvent.load(screen.getByTestId('home-hero-thumbnail-image')))
      expect(video).toHaveAttribute('src', '/api/media/recordings/51/file?profile=h264&fixture=1')
      expect(resumeTimeouts).toHaveLength(1)
    } finally {
      setTimeoutSpy.mockRestore()
    }
  })

  it('主役が別の録画に替わったら、新しい主画像を待つ間は前の動画の取得を止める', async () => {
    const options = { resumePositionMs: 330_000, encodedAssets: [{ profile: 'h264', sizeBytes: 100 }] }
    const first = recording(52, '替わる前の主役', 'finished', options)
    const second = recording(53, '替わった後の主役', 'finished', options)
    const fixtures: Fixtures = { continueWatching: [first] }
    stubApi(fixtures)
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 0 } } })
    renderHome('/?mode=watch', queryClient)

    const video = await findResumeVideoAfterHeroImage()
    expect(video).toHaveAttribute('src', '/api/media/recordings/52/file?profile=h264&fixture=1')
    const load = vi.fn()
    Object.defineProperty(video, 'load', { configurable: true, value: load })

    fixtures.continueWatching = [second]
    await act(() => queryClient.invalidateQueries())
    await waitFor(() => {
      expect(screen.getByTestId('home-hero-thumbnail-image')).toHaveAttribute('src', second.media.thumbnailUrl)
    })

    // 要素の使い回しが前提。src 属性を外しただけでは取得は止まらないので、load() で止める。
    expect(screen.getByTestId('home-hero-resume-video')).toBe(video)
    expect(video).not.toHaveAttribute('src')
    expect(load).toHaveBeenCalledTimes(1)

    act(() => fireEvent.load(screen.getByTestId('home-hero-thumbnail-image')))
    expect(video).toHaveAttribute('src', '/api/media/recordings/53/file?profile=h264&fixture=1')
  })

  it('前の主役の主画像が失敗しても、次の主役の主画像は出して待つ', async () => {
    const options = { resumePositionMs: 330_000, encodedAssets: [{ profile: 'h264', sizeBytes: 100 }] }
    const first = recording(54, '主画像が落ちる主役', 'finished', options)
    const second = recording(55, '次の主役', 'finished', options)
    const fixtures: Fixtures = { continueWatching: [first] }
    stubApi(fixtures)
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 0 } } })
    renderHome('/?mode=watch', queryClient)

    const video = await screen.findByTestId('home-hero-resume-video')
    act(() => fireEvent.error(screen.getByTestId('home-hero-thumbnail-image')))
    expect(screen.queryByTestId('home-hero-thumbnail-image')).not.toBeInTheDocument()

    fixtures.continueWatching = [second]
    await act(() => queryClient.invalidateQueries())
    await waitFor(() => {
      expect(screen.getByTestId('home-hero-thumbnail-image')).toHaveAttribute('src', second.media.thumbnailUrl)
    })
    expect(screen.getByTestId('home-hero-resume-video')).toBe(video)
    expect(video).not.toHaveAttribute('src')

    act(() => fireEvent.load(screen.getByTestId('home-hero-thumbnail-image')))
    expect(video).toHaveAttribute('src', '/api/media/recordings/55/file?profile=h264&fixture=1')
  })

  it.each(['打ち切り', '動画のエラー'] as const)(
    '%sで固定画像へ戻したら取得を止め、後から届いたコマでもコマに替えない',
    async (cause) => {
      const recordingWithResume = recording(49, '打ち切る主役', 'finished', {
        resumePositionMs: 330_000,
        encodedAssets: [{ profile: 'h264', sizeBytes: 100 }],
      })
      stubApi({ continueWatching: [recordingWithResume] })

      let fallback: (() => void) | undefined
      const originalSetTimeout = window.setTimeout.bind(window)
      const setTimeoutSpy = vi.spyOn(window, 'setTimeout').mockImplementation((handler, timeout, ...args) => {
        if (timeout === 8_000) {
          if (typeof handler !== 'function') throw new Error('resume timeout must use a callback')
          fallback = handler as () => void
          return 8_049
        }
        return originalSetTimeout(handler, timeout, ...args)
      })

      try {
        renderHome('/?mode=watch')
        const video = await findResumeVideoAfterHeroImage()
        expect(video).toHaveAttribute('src', '/api/media/recordings/49/file?profile=h264&fixture=1')
        let seekTarget = 0
        let frameCallback: ((now: number, metadata: VideoFrameCallbackMetadata) => void) | undefined
        const load = vi.fn()
        Object.defineProperty(video, 'load', { configurable: true, value: load })
        Object.defineProperty(video, 'duration', { configurable: true, value: 3600 })
        Object.defineProperty(video, 'readyState', {
          configurable: true,
          value: HTMLMediaElement.HAVE_METADATA,
        })
        Object.defineProperty(video, 'currentTime', {
          configurable: true,
          get: () => seekTarget,
          set: (value: number) => { seekTarget = value },
        })
        Object.defineProperty(video, 'requestVideoFrameCallback', {
          configurable: true,
          value: (callback: (now: number, metadata: VideoFrameCallbackMetadata) => void) => {
            frameCallback = callback
            return 1
          },
        })
        act(() => fireEvent.loadedMetadata(video))
        expect(seekTarget).toBe(330)
        expect(frameCallback).toBeDefined()

        if (cause === '打ち切り') act(() => fallback?.())
        else act(() => fireEvent.error(video))

        // src 属性を外した後に load() を呼ぶと、進行中の読み込みが止まる（外すだけでは止まらない）。
        expect(video).not.toHaveAttribute('src')
        expect(load).toHaveBeenCalledTimes(1)
        expect(video).toHaveAttribute('data-resume-state', 'failed')
        expect(video).toHaveStyle({ opacity: '0' })
        expect(screen.getByTestId('home-hero-thumbnail-image')).toBeInTheDocument()

        // 打ち切った後に届いたコマ・seeked・メタデータでは ready に戻さず、seek もしない。
        Object.defineProperty(video, 'readyState', {
          configurable: true,
          value: HTMLMediaElement.HAVE_CURRENT_DATA,
        })
        act(() => frameCallback?.(0, { mediaTime: 330 } as VideoFrameCallbackMetadata))
        act(() => fireEvent.seeked(video))
        seekTarget = 0
        act(() => fireEvent.loadedMetadata(video))
        act(() => fallback?.())
        expect(seekTarget).toBe(0)
        expect(load).toHaveBeenCalledTimes(1)
        expect(video).toHaveAttribute('data-resume-state', 'failed')
        expect(video).toHaveStyle({ opacity: '0' })
      } finally {
        setTimeoutSpy.mockRestore()
      }
    },
  )

  it.each([
    {
      label: '新着の主役',
      continueWatching: [] as Recording[],
      finished: [recording(44, '新着', 'finished', {
        resumePositionMs: 60_000,
        sizeBytes: 100,
        encodedAssets: [{ profile: 'h264', sizeBytes: 100 }],
      })],
    },
    {
      label: '録画中で原本だけの主役',
      continueWatching: [recording(45, '録画中の原本のみ', 'recording', { resumePositionMs: 60_000, encodedAssets: [] })],
      finished: [] as Recording[],
    },
    {
      label: '保存位置が無い主役',
      continueWatching: [recording(46, '保存位置無し', 'finished', { encodedAssets: [{ profile: 'h264', sizeBytes: 100 }] })],
      finished: [] as Recording[],
    },
  ])('$label は video を置かず固定画像を使う', async ({ continueWatching, finished }) => {
    stubApi({ continueWatching, finished })
    renderHome('/?mode=watch')

    expect(await screen.findByTestId('home-hero-thumbnail-image')).toBeInTheDocument()
    expect(screen.queryByTestId('home-hero-resume-video')).not.toBeInTheDocument()
  })

  it('管理側は時間軸と要対応を表示し、見る側では出さない', async () => {
    stubApi({
      recording: [recording(1, '録画中', 'recording')],
      continueWatching: [recording(2, '続き', 'finished', { resumePositionMs: 1 })],
      reservations: [reservation(3, '予約', 2 * HOUR)],
      breakers: [breaker()],
      finished: [recording(4, '完了', 'finished')],
    })
    const opsHome = renderHome('/?mode=ops')
    expect(await screen.findByRole('heading', { name: '今日 0 時 → 明日の終わり' })).toBeInTheDocument()
    expect(await screen.findByRole('heading', { name: '要対応' })).toBeInTheDocument()
    opsHome.unmount()

    stubApi({ recording: [recording(5, '録画中', 'recording')] })
    const watchHome = renderHome('/?mode=watch')
    expect(await screen.findByRole('region', { name: '録画中' })).toBeInTheDocument()
    for (const heading of ['今日 0 時 → 明日の終わり', '要対応']) {
      expect(screen.queryByRole('heading', { name: heading })).not.toBeInTheDocument()
    }
    watchHome.unmount()
  })

  // 置き場が 2 つのとき、先頭の置き場だけを描く（旧 `find` の挙動）と 2 つ目の残量が消える。
  // 見込み（今後 7 日・満杯まで）は置き場を 1 つに決められないので出さない。
  it('管理側の容量は置き場ごとに 1 行ずつ出し、置き場が複数なら見込みを出さない', async () => {
    const observedAt = new Date().toISOString()
    const storageRoot = (store: string, availableBytes: number): StorageRoot => ({
      store,
      root: 'media',
      path: `/${store}`,
      totalBytes: 1_000_000_000_000,
      usedBytes: 1_000_000_000_000 - availableBytes,
      availableBytes,
      observedAt,
    })
    stubApi({
      recording: [recording(1, '録画中', 'recording')],
      storage: [storageRoot('takamatsu', 100_000_000), storageRoot('tokyo', 500_000_000_000)],
      // 残量 100MB に対して 7 日分の予約は収まらない量（単一置き場なら満杯見込みが出る）
      reservations: Array.from({ length: 7 }, (_, i) => reservation(10 + i, '予約', i * 24 * HOUR + HOUR)),
      // 実測 3.6GB / 1 時間（平均ビットレートの標本になる）
      finished: [recording(4, '完了', 'finished', { sizeBytes: 3_600_000_000 })],
    })
    renderHome('/?mode=ops')

    const rows = await screen.findAllByTestId('home-ops-storage')
    expect(rows).toHaveLength(2)
    expect(rows[0]).toHaveTextContent('takamatsu')
    expect(rows[0]).toHaveTextContent('残り')
    expect(rows[1]).toHaveTextContent('tokyo')
    expect(rows[1]).toHaveTextContent('残り')
    expect(screen.queryByText(/満杯まで/)).not.toBeInTheDocument()
    expect(screen.queryByText(/今後 7 日の予約で/)).not.toBeInTheDocument()
  })

  it('警告バッジは材料が未解決 / 0 件なら出ず、警告行数と一致する', async () => {
    // breakers だけ未解決。超過・失敗・ドロップで警告材料は既にあるので、
    // pending ガードが無ければ件数 > 0 のバッジが出てしまう。
    const api = stubApi({
      pendingPaths: new Set(['/api/breakers']),
      breakers: [breaker()],
      overages: [overage(-HOUR, HOUR)],
      finished: [recording(6, 'drop', 'finished', { dropSummary: { packets: 10, drops: 1, errors: 0, scrambled: 0 } })],
      failed: [recording(7, 'failure', 'failed')],
    })
    const pendingHome = renderHome('/?mode=ops')
    const toggle = await screen.findByTestId('home-mode-toggle')
    await waitFor(() => expect(api.unresolvedCount('/api/breakers')).toBe(1))
    await screen.findAllByText('drop')
    expect(within(toggle).queryByTestId('home-warning-count')).not.toBeInTheDocument()
    await act(async () => api.resolvePending())
    const badge = await within(toggle).findByTestId('home-warning-count')
    const warningSection = await screen.findByRole('heading', { name: '要対応' })
    const rows = within(warningSection.closest('section')!).getAllByRole('listitem')
    expect(badge).toHaveTextContent(String(rows.length))
    pendingHome.unmount()

    // 材料が 0 件ならバッジは出ない
    stubApi({})
    renderHome('/?mode=watch')
    await screen.findByTestId('home-mode-toggle')
    await waitFor(() => expect(screen.queryByRole('status')).not.toBeInTheDocument())
    expect(screen.queryByTestId('home-warning-count')).not.toBeInTheDocument()
  })

  it('警告材料の取得失敗は既存規則どおり警告なしに縮退し、帯もバッジも出さない', async () => {
    stubApi({ errorPaths: new Set(['/api/breakers', '/api/capacity/overages']) })
    renderHome('/?mode=watch')
    const toggle = await screen.findByTestId('home-mode-toggle')
    await waitFor(() => {
      expect(toggle).toBeInTheDocument()
      expect(screen.queryByTestId('home-warning-count')).not.toBeInTheDocument()
    })
    expect(screen.queryByTestId('home-watch-breaker-band')).not.toBeInTheDocument()
  })

  it('見る側の帯はブレーカーだけで出し、容量超過や失敗だけでは出さない', async () => {
    stubApi({ overages: [overage(-HOUR, HOUR)], failed: [recording(8, '失敗', 'failed')] })
    const cleanWatchHome = renderHome('/?mode=watch')
    const toggle = await screen.findByTestId('home-mode-toggle')
    await waitFor(() => expect(within(toggle).getByTestId('home-warning-count')).toBeInTheDocument())
    expect(screen.queryByTestId('home-watch-breaker-band')).not.toBeInTheDocument()
    cleanWatchHome.unmount()

    stubApi({ breakers: [breaker()] })
    renderHome('/?mode=watch')
    expect(await screen.findByTestId('home-watch-breaker-band')).toHaveTextContent('停止中')
    expect(screen.getByRole('link', { name: '管理で見る' })).toHaveAttribute('href', '/?mode=ops')
  })
})

describe('ホーム: CM 検出失敗が要対応に出る（issue #1101）', () => {
  it('局で直せる失敗は段階を問わず局ごとにまとめ、CM ロゴ画面へ局を渡す', async () => {
    const { fetchMock } = stubApi({
      finished: [
        recording(21, '失敗した番組 1', 'finished', {
          networkId: 32678,
          serviceId: 5168,
          cmDetection: { state: 'failed', stage: 'logo', error: 'technical detail' },
        }),
        recording(22, '失敗した番組 2', 'finished', {
          networkId: 32678,
          serviceId: 5168,
          cmDetection: { state: 'failed', stage: 'area' },
        }),
        recording(23, '採用待ちの番組', 'finished', {
          networkId: 32678,
          serviceId: 5168,
          cmDetection: { state: 'failed', stage: 'adopt' },
        }),
        recording(24, 'ロゴが変わった番組', 'finished', {
          networkId: 32678,
          serviceId: 5168,
          cmDetection: { state: 'failed', stage: 'match' },
        }),
        recording(25, '別解像度の番組', 'finished', {
          networkId: 32678,
          serviceId: 5168,
          cmDetection: { state: 'failed', stage: 'resolution' },
        }),
        recording(26, '処理系の失敗の番組', 'finished', {
          networkId: 32678,
          serviceId: 5168,
          cmDetection: { state: 'failed', stage: 'setup' },
        }),
      ],
    })
    renderHome()

    const section = (await screen.findByRole('heading', { name: '要対応' })).closest('section')!
    const cmRows = within(section).getAllByRole('listitem').filter(
      (row) => row.getAttribute('data-warning-kind') === 'cm-detection',
    )
    // setup は録画で直す段階なので、同じ局でも局の行に混ぜず録画ごとの行に残る。
    expect(cmRows).toHaveLength(2)
    const stationRow = cmRows.find((row) => row.querySelector('a')?.getAttribute('href') === '/cm-logos/32678/5168')!
    expect(within(stationRow).getByTestId('warning-chip')).toHaveTextContent('CM 検出失敗')
    expect(within(stationRow).getByTestId('warning-title')).toHaveTextContent('NHK総合 5 件')
    const link = within(stationRow).getByRole('link')
    expect(link).toHaveAttribute('href', '/cm-logos/32678/5168')
    expect(link).not.toHaveAttribute('href', expect.stringContaining('recording='))
    expect(section).not.toHaveTextContent('technical detail')

    // limit 等の条件に関わらず、完了録画の取得（時間軸の窓 `from` 付きを除く）が 1 本だけであること（CM 検出専用の取得を足さない）。
    const finishedScans = fetchMock.mock.calls
      .map(([input]) => new URL(String(input), 'http://localhost'))
      .filter((url) => url.pathname === '/api/recordings' && url.searchParams.get('status') === 'finished' && !url.searchParams.has('from'))
    expect(finishedScans).toHaveLength(1)
  })

  it('logo / area 以外の失敗は録画ごとに並び、detecting と disabled は除く', async () => {
    stubApi({
      finished: [
        recording(23, '解析失敗の番組', 'finished', {
          cmDetection: { state: 'failed', stage: 'parse' },
        }),
        recording(24, '段階不明の番組', 'finished', {
          cmDetection: { state: 'failed', stage: null },
        }),
        recording(25, '検出中の番組', 'finished', {
          cmDetection: { state: 'detecting', stage: 'setup' },
        }),
        recording(26, '無効な番組', 'finished', { cmDetection: { state: 'disabled' } }),
      ],
    })
    renderHome()

    const section = (await screen.findByRole('heading', { name: '要対応' })).closest('section')!
    const cmRows = within(section).getAllByRole('listitem').filter(
      (row) => row.getAttribute('data-warning-kind') === 'cm-detection',
    )
    expect(cmRows).toHaveLength(2)
    expect(within(cmRows[0]!).getByTestId('warning-title')).toHaveTextContent('解析失敗の番組')
    expect(within(cmRows[0]!).getByRole('link')).toHaveAttribute('href', '/recordings/23')
    // 副行は開始日時と局名だけ。「1 件」は録画ごとの行では冗長。
    expect(cmRows[0]).not.toHaveTextContent('1 件')
    expect(within(cmRows[1]!).getByTestId('warning-title')).toHaveTextContent('段階不明の番組')
    expect(within(cmRows[1]!).getByRole('link')).toHaveAttribute('href', '/recordings/24')
    expect(section).not.toHaveTextContent('検出中の番組')
    expect(section).not.toHaveTextContent('無効な番組')
  })

  it('見るモードの警告バッジにも、局まとめと録画ごとの CM 失敗を数える', async () => {
    stubApi({
      finished: [
        recording(27, '局まとめ 1', 'finished', {
          cmDetection: { state: 'failed', stage: 'logo' },
        }),
        recording(28, '局まとめ 2', 'finished', {
          cmDetection: { state: 'failed', stage: 'adopt' },
        }),
        recording(29, '個別の失敗', 'finished', {
          cmDetection: { state: 'failed', stage: 'parse' },
        }),
      ],
    })
    renderHome('/?mode=watch')

    const toggle = await screen.findByTestId('home-mode-toggle')
    expect(await within(toggle).findByTestId('home-warning-count')).toHaveTextContent('2')
    expect(screen.queryByRole('heading', { name: '要対応' })).not.toBeInTheDocument()
  })
})

describe('ホーム: 全セクションが空のときの単一の空状態', () => {
  it('時間軸と要対応が空なら単一の空状態だけを出す', async () => {
    stubApi({})
    renderHome()

    expect(await screen.findByText('表示できる項目がありません')).toBeInTheDocument()
    for (const heading of ['今日 0 時 → 明日の終わり', '要対応']) {
      expect(screen.queryByRole('heading', { name: heading })).not.toBeInTheDocument()
    }
    // 「異常なし」「予約がありません」のような肯定/報告の文言を書いていない
    expect(screen.queryByText(/異常/)).not.toBeInTheDocument()
  })

  it('予約が時間軸にあれば単一の空状態は出ない', async () => {
    stubApi({ reservations: [reservation(1, '予約の番組', HOUR)] })
    renderHome()

    expect(await screen.findByRole('heading', { name: '今日 0 時 → 明日の終わり' })).toBeInTheDocument()
    expect(screen.queryByText('表示できる項目がありません')).not.toBeInTheDocument()
  })
})

describe('ホーム管理モード: 時間軸から詳細へ移る', () => {
  it('録画ブロックは非対話のまま、詳細一覧に 24px 以上の導線を置く', async () => {
    stubApi({ finished: [recording(9, '完了した番組', 'finished')] })
    renderHome()

    const block = await screen.findByTestId('home-timeline-block')
    expect(block).toHaveAttribute('data-kind', 'finished')
    expect(block.closest('a')).toBeNull()
    const details = await openTimelineDetails()
    const link = within(details).getByRole('link', { name: /完了した番組/ })
    expect(link).toHaveAttribute('href', '/recordings/9')
    expect(link.className).toContain('min-h-6')
  })

  it('時間軸用の完了録画取得に失敗したときはエラーを出す', async () => {
    stubApi({ errorPaths: new Set(['/api/recordings']) })
    renderHome()

    expect(await screen.findByText('時間軸の取得に失敗しました')).toBeInTheDocument()
  })
})

describe('ホーム: 続きから', () => {
  it('再開対象を表示し、録画の再開操作から詳細を開く', async () => {
    stubApi({
      continueWatching: [
        recording(31, '再開する録画', 'finished', { resumePositionMs: 12_000 }),
        recording(32, '録画中の再開対象', 'recording', { resumePositionMs: 24_000 }),
      ],
    })
    renderHome('/?mode=watch')

    expect(await screen.findByRole('heading', { name: '再開する録画' })).toBeInTheDocument()
    expect(screen.getByTestId('home-primary-action')).toHaveAttribute('href', '/recordings/31')
    expect(screen.getByRole('link', { name: '最初から' }).getAttribute('href')).toContain('fromBeginning=true')
  })

  it('2 件目以降は「ほかの続きから」に題名と残り時間で出し、ほかの新着には混ぜない', async () => {
    const hero = recording(51, '主役の続き', 'finished', { resumePositionMs: 330_000 })
    const rest = [52, 53, 54].map((id) =>
      recording(id, `続き ${id}`, 'finished', { resumePositionMs: 600_000 }),
    )
    const arrival = recording(60, '未視聴の新着', 'finished', { sizeBytes: 100 })
    // 完了録画の一覧にも続きからの録画が入っていても、新着には並ばない
    stubApi({ continueWatching: [hero, ...rest], finished: [hero, ...rest, arrival] })
    renderHome('/?mode=watch')

    // jsdom では寸法が 0 なので縦積み扱いの 3 行が最初から出る
    const list = await screen.findByTestId('home-continue-list')
    for (const id of [52, 53, 54]) {
      expect(within(list).getByRole('link', { name: new RegExp(`続き ${id}`) })).toHaveAttribute('href', `/recordings/${id}`)
    }
    expect(within(list).getAllByText(/残り\s*50分/)).toHaveLength(3)
    expect(within(list).queryByRole('link', { name: /主役の続き/ })).not.toBeInTheDocument()
    const grid = screen.getByTestId('home-new-arrivals-grid')
    expect(within(grid).getAllByRole('link')).toHaveLength(1)
    expect(within(grid).getByRole('link', { name: /未視聴の新着/ })).toHaveAttribute('href', '/recordings/60')
  })

  it('取得失敗を空として隠さない', async () => {
    stubApi({ errorPaths: new Set(['/api/recordings/continue-watching']) })
    renderHome('/?mode=watch')
    expect(await screen.findByText('次に見る録画の取得に失敗しました')).toBeInTheDocument()
  })
})

describe('ホーム: 0 件のセクションは文言も出さず消える', () => {
  it('予約があれば時間軸を出し、録画中が 0 件でも空の状態文言を足さない', async () => {
    stubApi({ reservations: [reservation(1, '今夜の予約', 2 * HOUR)] })
    renderHome()

    expect(await screen.findByRole('heading', { name: '今日 0 時 → 明日の終わり' })).toBeInTheDocument()
    expect(screen.queryByText('録画中の番組がありません')).not.toBeInTheDocument()
  })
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

describe('ホーム管理モード: site × channelType の行', () => {
  it('サイト別・種別別に行を分ける', async () => {
    stubApi({
      reservations: [
        reservation(1, '同じ番組名', 2 * HOUR, { serviceName: 'NHK総合' }),
        reservation(2, '別サイトの番組', 4 * HOUR, { site: 'sub', channelType: 'BS', serviceName: 'NHK Eテレ' }),
      ],
    })
    renderHome()

    const labels = await screen.findAllByTestId('home-timeline-row-label')
    expect(labels.map((label) => label.textContent)).toEqual(['default · 地デジ', 'sub · BS'])
  })
})

describe('ホーム管理モード: 失敗/ドロップの timeline rendering', () => {
  it('drop block は destructive の下端線を持ち、drop数は要対応にだけ表示する', async () => {
    stubApi({
      finished: [
        recording(9, 'ドロップのある録画', 'finished', {
          dropSummary: { packets: 1000, drops: 12, errors: 0, scrambled: 3 },
        }),
      ],
    })
    renderHome()

    expect(await screen.findByRole('heading', { name: '今日 0 時 → 明日の終わり' })).toBeInTheDocument()
    expect(await screen.findByRole('heading', { name: '要対応' })).toBeInTheDocument()
    // 警告セクションのテキストとしては出るが、行自体には drop バッジ（DropBadges
    // 由来の「ドロップ」ラベル）を重ねない
    expect(within(await findWarningRow('ドロップのある録画')).getByText('ドロップ 12 / スクランブル 3')).toBeInTheDocument()
    const details = await openTimelineDetails()
    const link = within(details).getByRole('link', { name: /ドロップのある録画/ })
    const block = screen.getByTestId('home-timeline-block')
    expect(block.className).toContain('shadow-[inset_0_-3px_0_var(--destructive)]')
    expect(link.textContent).not.toMatch(/ドロップ 12/)
  })

  it('未計測の録画はドロップ 0 の警告にも timeline の信号色にもならない', async () => {
    stubApi({
      breakers: [breaker()],
      finished: [recording(10, '未計測の録画', 'finished', { sizeBytes: 1234 })],
    })
    renderHome()

    // この見出しは警告材料の読み込みがすべて終わってから出る。
    expect(await screen.findByRole('heading', { name: '要対応' })).toBeInTheDocument()
    const breakerRow = await findWarningRow('ルール評価による予約の削除')
    const warningSection = breakerRow.closest('section')!
    expect(within(warningSection).queryByText('未計測の録画')).not.toBeInTheDocument()
    expect(within(warningSection).queryByText(/ドロップ 0/)).not.toBeInTheDocument()

    const details = await openTimelineDetails()
    expect(within(details).getByRole('link', { name: /未計測の録画/ })).toBeInTheDocument()
    expect(screen.getByTestId('home-timeline-block').className).not.toContain(
      'shadow-[inset_0_-3px_0_var(--destructive)]',
    )
  })
})

describe('ホーム: 警告セクション', () => {
  it('orphaned 予約を「録画されず」で詳細へ案内し、管理の警告件数に加える', async () => {
    stubApi({
      reservations: [reservation(22, '開始されなかった番組', -3 * HOUR, { state: 'orphaned' })],
    })
    renderHome()

    const row = await findWarningRow('開始されなかった番組')
    expect(within(row).getByText('録画されず')).toBeInTheDocument()
    expect(within(row).getByRole('link')).toHaveAttribute('href', '/reservations/default/220')
    expect(screen.getByTestId('home-warning-count')).toHaveTextContent('1')
  })

  it('予約一覧の取得が未解決なら要対応と管理の警告件数を確定しない', async () => {
    const { resolvePending, unresolvedCount } = stubApi({
      reservations: [reservation(23, '遅れて届く録画されず', -3 * HOUR, { state: 'orphaned' })],
      pendingPaths: new Set(['/api/reservations/schedule']),
    })
    renderHome()

    await waitFor(() => expect(unresolvedCount('/api/reservations/schedule')).toBe(1))
    expect(screen.queryByRole('heading', { name: '要対応' })).not.toBeInTheDocument()
    expect(screen.queryByTestId('home-warning-count')).not.toBeInTheDocument()

    resolvePending()

    expect(await findWarningRow('遅れて届く録画されず')).toBeInTheDocument()
    expect(screen.getByTestId('home-warning-count')).toHaveTextContent('1')
  })

  it('サーキットブレーカー・チューナー不足・直近完了のドロップを集約する', async () => {
    stubApi({
      breakers: [breaker('ruler_deletes')],
      overages: [overage(2 * HOUR, 3 * HOUR)],
      finished: [
        recording(9, 'ドロップのある録画', 'finished', {
          dropSummary: { packets: 1000, drops: 12, errors: 0, scrambled: 3 },
        }),
      ],
    })
    renderHome()

    expect(await screen.findByRole('heading', { name: '要対応' })).toBeInTheDocument()
    expect(screen.getByText(/ルール評価による予約の削除/)).toBeInTheDocument()
    expect(screen.getByText(/BSが 1 本不足しています/)).toBeInTheDocument()
    expect(within(await findWarningRow('ドロップのある録画')).getByText('ドロップ 12 / スクランブル 3')).toBeInTheDocument()
  })

  it('チューナー不足の項目は番組表のその時間帯への導線を持つ', async () => {
    const shortage = overage(2 * HOUR, 3 * HOUR)
    stubApi({ overages: [shortage] })
    renderHome()

    const link = await screen.findByRole('link', { name: /BSが 1 本不足しています/ })
    const expectedAtMs = new Date(shortage.startAt).getTime()
    expect(link).toHaveAttribute('href', `/programs?at=${expectedAtMs}`)
  })

  /**
   * 容量超過クエリの `start` は時境界へ量子化してある（`pages/home-data.ts`）ので、
   * サーバーは「最大 59 分前に始まって既に終わった超過区間」まで返しうる
   * （`openapi.yaml` の `start` は「この時刻より後に終わる区間が対象」）。それを
   * `activeOverages` の `endAt > now` が落として、量子化前と同じ主張の強さに
   * 戻している --- **その回収を実際に測る両方向の判定**（レビュー指摘: 以前は
   * この 1 行を `filter(() => true)` に変えても 17 件全部が緑だった。消すと
   * 「もう終わったチューナー不足」が最大 59 分ぶん警告に出続ける）。
   *
   * 「今」を時境界の 30 分後（20:30）に置くので、量子化された `start` は 20:00。
   * サーバー役の stub は `start` を見ずに返すので、ここで測るのは「時頭より後に
   * 終わった区間（= 量子化で新たに入ってくる分）をクライアントが落とすか」。
   */
  const halfPastNowMs = nowMs + 30 * 60_000

  it('既に終わった超過区間は警告に出さない（量子化で広げた窓の回収）', async () => {
    vi.setSystemTime(halfPastNowMs)
    // 20:00〜20:15 = 時頭より後に終わっており、量子化した `start`（20:00）では
    // サーバーの対象に入るが、実際の「今」（20:30）にはもう終わっている。
    stubApi({ overages: [overage(0, 15 * 60_000)] })
    renderHome()

    // 全クエリが解決したことを、単一の空状態が出ることで確かめてから不在を見る
    // （非同期の空虚な成功を避ける）。
    expect(await screen.findByText('表示できる項目がありません')).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: '要対応' })).not.toBeInTheDocument()
    expect(screen.queryByText(/BSが 1 本不足しています/)).not.toBeInTheDocument()
  })

  it('正時前に期限切れになる超過区間を共有時計で警告から除く', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    vi.setSystemTime(nowMs)
    const { fetchMock } = stubApi({ overages: [overage(0, 10 * 60_000)] })
    renderHome()

    expect(await screen.findByText(/BSが 1 本不足しています/)).toBeInTheDocument()

    // 取得キーは 20:00 のまま、共有時計だけ 20:20 まで進める。SSE 再描画などを
    // 待たず、正時をまたがない間に終わった区間が警告から消えることを測る。
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20 * 60_000)
    })

    await waitFor(() => {
      expect(screen.queryByText(/BSが 1 本不足しています/)).not.toBeInTheDocument()
    })
    expect(screen.getByText('表示できる項目がありません')).toBeInTheDocument()
    const starts = fetchMock.mock.calls
      .map(([input]) => new URL(String(input), 'http://localhost'))
      .filter((url) => url.pathname === '/api/capacity/overages')
      .map((url) => url.searchParams.get('start'))
    expect(starts).toContain(new Date(2026, 6, 25, 20, 0, 0, 0).toISOString())
    expect(starts).not.toContain(new Date(2026, 6, 25, 21, 0, 0, 0).toISOString())
  })

  it('時境界より前に始まり進行中の超過区間は警告に出す（回収が広すぎない）', async () => {
    vi.setSystemTime(halfPastNowMs)
    // 18:00〜21:00 = 量子化した `start`（20:00）より前に始まっているが進行中。
    // 量子化の回収が「開始時刻」を見る実装になっていると、これを取り落とす。
    stubApi({ overages: [overage(-2 * HOUR, HOUR)] })
    renderHome()

    expect(await screen.findByRole('heading', { name: '要対応' })).toBeInTheDocument()
    expect(screen.getByText(/BSが 1 本不足しています/)).toBeInTheDocument()
  })

  it('直近完了にドロップが無く、ブレーカー・チューナー不足も無ければ警告は出ない（両方向）', async () => {
    stubApi({
      finished: [recording(9, 'きれいな録画', 'finished')],
    })
    renderHome()

    expect(await screen.findByRole('heading', { name: '今日 0 時 → 明日の終わり' })).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: '要対応' })).not.toBeInTheDocument()
  })

  it('警告項目は種別ごとに固定の色クラスを持つ（チューナー不足=warning、失われた録画/失敗録画/ドロップ=destructive）', async () => {
    // jsdom は実描画色を計算しないので、当たっているクラスだけを見る
    // （実画素は e2e/design-home.mjs が見る。`pages/reservations.test.tsx` の
    // 「警告の信号色」と同じ流儀）。文字列 key の前方一致で種別を推測する
    // 実装は、key の書式を変えただけで色が黙って壊れる（レビュー指摘）ので、
    // `WarningItem.kind` を経由していることをここで固定する。
    //
    // 失敗録画と未開始の録画も同じ契約に入れる（レビュー指摘: `WarningKind` に
    // 'failed' を
    // 足したのに色 × 種別の主張が無く、`amber` の条件に 'failed' を混ぜても
    // 全テストが緑だった）。録画が失われたことは取り返しがつかないので
    // destructive 側（`docs/frontend/design.md`「色は信号のみ」の表が
    // destructive を「失敗・ドロップ・…」と定めている）。
    stubApi({
      breakers: [breaker('ruler_deletes')],
      overages: [overage(2 * HOUR, 3 * HOUR)],
      finished: [
        recording(9, 'ドロップのある録画', 'finished', {
          dropSummary: { packets: 1000, drops: 12, errors: 0, scrambled: 3 },
        }),
        recording(11, 'CM 検出失敗の録画', 'finished', {
          cmDetection: { state: 'failed', stage: 'parse' },
        }),
      ],
      failed: [recording(10, '失敗した録画', 'failed')],
      reservations: [reservation(12, '開始されなかった録画', -3 * HOUR, { state: 'orphaned' })],
    })
    renderHome()

    const overageRow = (await screen.findByText(/BSが 1 本不足しています/)).closest('li')
    const breakerRow = await findWarningRow('ルール評価による予約の削除')
    const dropRow = await findWarningRow('ドロップのある録画')
    const failedRow = await findWarningRow('失敗した録画')
    const notRecordedRow = await findWarningRow('開始されなかった録画')
    const cmDetectionRow = await findWarningRow('CM 検出失敗の録画')
    const warningSection = screen.getByRole('heading', { name: '要対応' }).closest('section')!
    expect(
      within(warningSection)
        .getAllByRole('listitem')
        .map((row) => row.getAttribute('data-warning-kind')),
    ).toEqual(['breaker', 'failed', 'not-recorded', 'overage', 'drop', 'cm-detection'])

    // 色は種別チップだけが持つ（`WarningRow` の実装どおり）。
    const chipOf = (row: HTMLElement | null) => within(row!).getByTestId('warning-chip')
    expect(chipOf(overageRow).className).toMatch(/bg-warning\/15/)
    expect(chipOf(overageRow).className).toMatch(/text-warning/)
    for (const row of [breakerRow, dropRow, failedRow, notRecordedRow, cmDetectionRow]) {
      const el = chipOf(row)
      expect(el.className).toMatch(/text-destructive/)
      expect(el.className).not.toMatch(/bg-warning/)
    }
  })
})

describe('ホーム: 失敗録画が警告に出る（issue #301）', () => {
  it('失敗録画があれば警告セクションに出る', async () => {
    stubApi({
      failed: [recording(9, '失敗した番組', 'failed')],
    })
    renderHome()

    expect(await screen.findByRole('heading', { name: '要対応' })).toBeInTheDocument()
    expect(within(await findWarningRow('失敗した番組')).getByText('録画失敗')).toBeInTheDocument()
  })

  it('失敗録画が無ければ警告に出ない（両方向）', async () => {
    stubApi({
      finished: [recording(9, 'きれいな録画', 'finished')],
    })
    renderHome()

    expect(await screen.findByRole('heading', { name: '今日 0 時 → 明日の終わり' })).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: '要対応' })).not.toBeInTheDocument()
    expect(screen.queryByText(/録画失敗/)).not.toBeInTheDocument()
  })

  it('開始・終了の両方が記録されている失敗は、予定尺と実際に録れた尺を区別して出す', async () => {
    // 開始と終了が同じ秒（実際は 0 分）なのに、予定尺（5 分。issue #301 の実機
    // 観測と同じ値）だけを見ると「ほぼ予定通り録れた」ように誤読できてしまう。
    const startedAndEnded = iso(-30 * 60_000)
    stubApi({
      failed: [
        recording(9, '直後に切れた録画', 'failed', {
          durationMs: 5 * 60_000,
          startedAt: startedAndEnded,
          endedAt: startedAndEnded,
        }),
      ],
    })
    renderHome()

    // 実際尺（0 分）と予定尺（5 分）の両方が別々に出る --- 予定尺だけの表示に
    // 潰すと「実際 0分」が消え、この変異でテストが落ちる。
    expect((await findWarningRow('直後に切れた録画')).textContent).toMatch(/実際 0分・予定 5分/)
  })

  it('開始が観測されていない失敗は「未開始」と出し、実際尺は主張しない', async () => {
    stubApi({
      failed: [
        recording(9, '開始が観測されていない録画', 'failed', {
          durationMs: 5 * 60_000,
          startedAt: undefined,
          endedAt: undefined,
        }),
      ],
    })
    renderHome()

    expect((await findWarningRow('開始が観測されていない録画')).textContent).toMatch(/予定 5分・未開始/)
    // 「実際」という言葉は、開始の観測が無い以上出さない（実際尺が定義できない）
    expect(screen.queryByText(/実際/)).not.toBeInTheDocument()
  })

  it('startedAt だけが記録されている失敗は「未開始」と潰さず、実際尺も主張しない', async () => {
    // レビュー指摘: `UpdateRecordingStatus`（internal/db/queries/recordings.sql）は
    // `started_at` を無条件に、`ended_at` は非 NULL のときだけ書くので、mirakc の
    // failed record に `endTime` が無ければ `startedAt` だけが立つ行がある。
    // これを「未開始」と言うのは、開始した事実がある録画に「開始していない」と
    // 言う新しい嘘になる（issue #301 が問題にしているのと同じ種類の食い違い）。
    stubApi({
      failed: [
        recording(9, '終了未記録の録画', 'failed', {
          durationMs: 5 * 60_000,
          startedAt: iso(-30 * 60_000),
          endedAt: undefined,
        }),
      ],
    })
    renderHome()

    const row = await findWarningRow('終了未記録の録画')
    expect(row.textContent).not.toMatch(/未開始/)
    expect(row.textContent).not.toMatch(/実際/)
  })

  it('failed 理由（recording.failed。オブジェクトの type フィールド）を出す', async () => {
    // internal/watcher/watcher.go の handleRecordingFailed は
    // json.Marshal(data.Reason) で書き、data.Reason は
    // mirakc.FailedReason（{type, message?, osError?, exitCode?}）なので
    // 素の文字列にはならない。
    stubApi({
      failed: [
        recording(9, '理由ありの失敗', 'failed', {
          qualityEvents: [
            { at: iso(-HOUR), event: 'recording.failed', reason: { type: 'tuner-unavailable' } },
          ],
        }),
      ],
    })
    renderHome()

    expect(await screen.findByText(/理由: tuner-unavailable/)).toBeInTheDocument()
  })

  it('failed 理由（recording.record-broken。オブジェクトの reason フィールド）を出す', async () => {
    // internal/watcher/watcher.go の handleRecordBroken は
    // map[string]string{"reason": data.Reason} で書く。
    stubApi({
      failed: [
        recording(9, '録画中に壊れた失敗', 'failed', {
          qualityEvents: [
            { at: iso(-HOUR), event: 'recording.record-broken', reason: { reason: 'io-error' } },
          ],
        }),
      ],
    })
    renderHome()

    expect(await screen.findByText(/理由: io-error/)).toBeInTheDocument()
  })

  it('失敗系イベントが期待した形を持たない未知のケースは JSON へフォールバックする', async () => {
    stubApi({
      failed: [
        recording(9, '未知の形の失敗', 'failed', {
          qualityEvents: [{ at: iso(-HOUR), event: 'recording.failed', reason: 'unexpected' }],
        }),
      ],
    })
    renderHome()

    expect(await screen.findByText(/理由: "unexpected"/)).toBeInTheDocument()
  })

  it('quality_events の最後に記録された失敗理由を読む', async () => {
    stubApi({
      failed: [
        recording(9, '複数イベントの失敗', 'failed', {
          qualityEvents: [
            { at: iso(-2 * HOUR), event: 'recording.failed', reason: { type: 'io-error' } },
            { at: iso(-HOUR), event: 'recording.record-broken', reason: { reason: 'disk-error' } },
          ],
        }),
      ],
    })
    renderHome()

    expect(await screen.findByText(/理由: disk-error/)).toBeInTheDocument()
    expect(screen.queryByText(/理由: io-error/)).not.toBeInTheDocument()
  })

  it('失敗イベントの後ろに別種のイベントがあっても直前の失敗理由を読む', async () => {
    stubApi({
      failed: [
        recording(9, '後続イベントありの失敗', 'failed', {
          qualityEvents: [
            { at: iso(-2 * HOUR), event: 'recording.failed', reason: { type: 'io-error' } },
            { at: iso(-HOUR), event: 'recording.future-event' },
          ],
        }),
      ],
    })
    renderHome()

    expect(await screen.findByText(/理由: io-error/)).toBeInTheDocument()
  })

  it('failed 理由が無ければ「理由不明」と沈黙を区別する', async () => {
    stubApi({
      failed: [recording(9, '理由なしの失敗', 'failed', { qualityEvents: [] })],
    })
    renderHome()

    // 「理由不明」は理由そのものが言えていないので「理由:」のラベルを付けない
    // （二重表現「理由: 理由不明」にしない）。
    expect(await screen.findByText(/理由不明/)).toBeInTheDocument()
    expect(screen.queryByText(/理由: 理由不明/)).not.toBeInTheDocument()
  })

  it('失敗理由のフィールドが空文字なら JSON へ落とさず「理由不明」に寄せる', async () => {
    // レビュー指摘: mirakc.FailedReason.Type に omitempty は無いので
    // `{"type":""}` はあり得る形。JSON フォールバックに落とすと
    // 「理由: {"type":""}」になり、材料が無い（沈黙）ことと区別できる
    // 文言にならない。
    stubApi({
      failed: [
        recording(9, '空の理由の失敗', 'failed', {
          qualityEvents: [{ at: iso(-HOUR), event: 'recording.failed', reason: { type: '' } }],
        }),
      ],
    })
    renderHome()

    const row = await findWarningRow('空の理由の失敗')
    expect(row.textContent).toMatch(/理由不明/)
    expect(row.textContent).not.toMatch(/理由: 理由不明/)
    expect(row.textContent).not.toMatch(/\{/)
  })

  it('失敗録画は録画単体ページへの導線を持つ', async () => {
    stubApi({ failed: [recording(9, '失敗した番組', 'failed')] })
    renderHome()

    const links = await screen.findAllByRole('link', { name: /失敗した番組/ })
    expect(links.some((link) => link.getAttribute('href') === '/recordings/9')).toBe(true)
  })

  it('recency 窓の外にある古い失敗は警告に出ない（issue の受け入れ基準「直近の」失敗録画）', async () => {
    stubApi({
      failed: [
        recording(9, '古い失敗', 'failed', { startAt: iso(-30 * 24 * HOUR) }),
        recording(10, '直近の失敗', 'failed', { startAt: iso(-HOUR) }),
      ],
    })
    renderHome()

    await findWarningRow('直近の失敗')
    expect(screen.queryByText('古い失敗', { selector: '[data-testid="warning-title"]' })).not.toBeInTheDocument()
  })
})

/** 失敗警告の要求（時間軸ではない `status=failed`）の URL を、送った順に返す。 */
function failedWarningRequests(fetchMock: ReturnType<typeof vi.fn>): URL[] {
  return fetchMock.mock.calls
    .map((call) => new URL(String(call[0]), 'http://localhost'))
    .filter((url) => url.pathname === '/api/recordings' && url.searchParams.get('status') === 'failed')
}

function failedWarningTitles(): string[] {
  return screen
    .queryAllByTestId('warning-title')
    .map((el) => el.textContent ?? '')
}

/**
 * 失敗警告は 7 日の窓の下限を `from` に渡して取り、失敗が少ないときに古い履歴まで探させない。
 * 下限は時頭へ過去側に切り下げるので、丸めた分（最大 1 時間）だけ窓より古い失敗が返る。
 * 警告に出すかは `startAt` と実時刻で厳密に決める（docs/frontend/home.md「失敗録画の取得と警告の窓」）。
 */
describe('ホーム: 失敗警告の取得に 7 日前の下限を渡す', () => {
  const WEEK = 7 * 24 * HOUR
  // 「今」を 20:30 にずらし、時頭への切り下げで 30 分ぶん窓より古い失敗が返る条件にする。
  const halfPast = nowMs + 30 * 60_000

  it('下限を時頭に切り下げて渡し、7 日前ちょうどは出して 1 ms 前は出さない', async () => {
    vi.setSystemTime(halfPast)
    const { fetchMock } = stubApi({
      failed: [
        recording(41, '7 日前ちょうど', 'failed', { startAt: new Date(halfPast - WEEK).toISOString() }),
        recording(42, '7 日と 1 ms 前', 'failed', { startAt: new Date(halfPast - WEEK - 1).toISOString() }),
        recording(43, '下限より前', 'failed', { startAt: new Date(nowMs - WEEK - 1).toISOString() }),
        recording(44, '直近の失敗', 'failed', { startAt: new Date(halfPast - HOUR).toISOString() }),
      ],
    })
    renderHome()

    await findWarningRow('7 日前ちょうど')
    await findWarningRow('直近の失敗')
    const titles = failedWarningTitles()
    expect(titles).not.toContain('7 日と 1 ms 前')
    expect(titles).not.toContain('下限より前')
    const requests = failedWarningRequests(fetchMock)
    expect(requests.length).toBeGreaterThanOrEqual(1)
    for (const url of requests) {
      expect(url.searchParams.get('from')).toBe(new Date(nowMs - WEEK).toISOString())
      expect(url.searchParams.get('limit')).toBe(String(FAILED_RECORDING_SCAN_LIMIT))
      expect(url.searchParams.has('to')).toBe(false)
    }
  })

  it('窓の中に失敗が無ければ、下限を付けて取っても警告に出さない', async () => {
    const { fetchMock } = stubApi({
      failed: [recording(45, '下限より前の失敗', 'failed', { startAt: new Date(nowMs - WEEK - HOUR).toISOString() })],
    })
    renderHome()

    expect(await screen.findByText('表示できる項目がありません')).toBeInTheDocument()
    expect(failedWarningTitles()).not.toContain('下限より前の失敗')
    expect(failedWarningRequests(fetchMock).every((url) => url.searchParams.has('from'))).toBe(true)
  })

  it('窓の中の失敗が上限を超えても、新しい順に上限まで出す', async () => {
    const failed = Array.from({ length: FAILED_RECORDING_SCAN_LIMIT + 5 }, (_, i) =>
      recording(100 + i, `失敗 ${i + 1}`, 'failed', { startAt: new Date(nowMs - (i + 1) * HOUR).toISOString() }),
    )
    stubApi({ failed })
    renderHome()

    await findWarningRow('失敗 1')
    await findWarningRow(`失敗 ${FAILED_RECORDING_SCAN_LIMIT}`)
    expect(failedWarningTitles()).not.toContain(`失敗 ${FAILED_RECORDING_SCAN_LIMIT + 1}`)
  })

  it('見るモードでも下限を付けて取り、窓の中の失敗だけを警告の数に入れる', async () => {
    vi.setSystemTime(halfPast)
    const { fetchMock } = stubApi({
      failed: [
        recording(46, '直近の失敗', 'failed', { startAt: new Date(halfPast - HOUR).toISOString() }),
        recording(47, '丸めで返る古い失敗', 'failed', { startAt: new Date(halfPast - WEEK - 1).toISOString() }),
      ],
    })
    renderHome('/?mode=watch')

    const toggle = await screen.findByTestId('home-mode-toggle')
    expect(await within(toggle).findByTestId('home-warning-count')).toHaveTextContent('1')
    const requests = failedWarningRequests(fetchMock)
    expect(requests.length).toBeGreaterThanOrEqual(1)
    expect(requests.every((url) => url.searchParams.get('from') === new Date(nowMs - WEEK).toISOString())).toBe(true)
  })

  it.each([
    { mode: 'ops' as const, path: '/?mode=ops' },
    { mode: 'watch' as const, path: '/?mode=watch' },
  ])('$mode: 時頭を越えて下限が進み、新しい応答が遅れても、前の応答から窓の中の失敗を出し続ける', async ({ path }) => {
    // 時頭（20:00）の 2 秒前に「今」を置く。下限は 7 日前の 19:00 で、越えると 20:00 に進む。
    vi.useFakeTimers({ shouldAdvanceTime: true })
    vi.setSystemTime(nowMs - 2_000)
    const pendingFailed = new Set<string>()
    const { fetchMock, unresolvedCount } = stubApi({
      failed: [
        recording(48, '直近の失敗', 'failed', { startAt: new Date(nowMs - HOUR).toISOString() }),
        // 時頭を越えると窓から出る失敗。前の応答に入っているが、越えた後は警告に出さない。
        recording(49, '窓の端の失敗', 'failed', { startAt: new Date(nowMs - 1_000 - WEEK).toISOString() }),
      ],
      pendingAfterFirstCall: pendingFailed,
    })
    renderHome(path)

    if (path === '/?mode=ops') {
      await findWarningRow('直近の失敗')
      await findWarningRow('窓の端の失敗')
    } else {
      const toggle = await screen.findByTestId('home-mode-toggle')
      expect(await within(toggle).findByTestId('home-warning-count')).toHaveTextContent('2')
    }

    // 2 回目以降の `/api/recordings` だけを止める（失敗警告の新しい下限の要求を含む）。
    pendingFailed.add('/api/recordings')
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_100)
    })

    const froms = [...new Set(failedWarningRequests(fetchMock).map((url) => url.searchParams.get('from')))]
    expect(froms).toEqual([
      new Date(nowMs - HOUR - WEEK).toISOString(),
      new Date(nowMs - WEEK).toISOString(),
    ])
    // 新しい下限の応答がまだ届いていないことを前提として確かめる。即答すると前の応答を使わずに通ってしまう。
    expect(unresolvedCount('/api/recordings?status=failed')).toBe(1)

    if (path === '/?mode=ops') {
      await waitFor(() => expect(failedWarningTitles()).not.toContain('窓の端の失敗'))
      expect(failedWarningTitles()).toContain('直近の失敗')
    } else {
      const toggle = screen.getByTestId('home-mode-toggle')
      await waitFor(() => expect(within(toggle).getByTestId('home-warning-count')).toHaveTextContent('1'))
    }
  })
})

describe('ホーム: 警告の検出範囲は時間軸の窓から独立している', () => {
  it('今日 0 時より前の finished drop も 20 件の警告 scan から拾う', async () => {
    const finished = Array.from({ length: 7 }, (_, i) =>
      recording(i + 1, `録画 ${i + 1}`, 'finished', {
        startAt: iso(i === 6 ? -21 * HOUR : -(i + 1) * HOUR),
      }),
    )
    finished[6] = {
      ...finished[6]!,
      dropSummary: { packets: 100, drops: 5, errors: 0, scrambled: 0 },
    }

    stubApi({ finished })
    renderHome()

    expect(await screen.findByTestId('home-ops-timeline-frame')).toBeInTheDocument()
    // 時間軸には出ないが、warning scan は timeline の窓と独立している。
    expect([...screen.queryAllByTestId('home-timeline-block')].some((block) => block.getAttribute('title') === '録画 7')).toBe(false)
    expect(within(await findWarningRow('録画 7')).getByText('ドロップ 5')).toBeInTheDocument()
  })

  it('失敗ブロックは status=failed の応答から作り、superseded 行を除く', async () => {
    const realFailed = recording(30, '現在の失敗', 'failed', { startAt: iso(-2 * HOUR) })
    const superseded = Object.assign(
      recording(31, '置き換え済み擬似失敗', 'failed', { startAt: iso(-2 * HOUR) }),
      { supersededAt: iso(-HOUR) },
    ) as Recording
    const { fetchMock } = stubApi({ failed: [realFailed, superseded] })
    renderHome()

    expect(await screen.findByTestId('home-timeline-block')).toHaveAttribute('data-kind', 'failed')
    expect(screen.queryByText('置き換え済み擬似失敗')).not.toBeInTheDocument()
    const calls = fetchMock.mock.calls
      .map(([input]) => new URL(String(input), 'http://localhost'))
      .filter((url) => url.pathname.startsWith('/api/recordings'))
      .filter((url) => url.pathname !== '/api/recordings/continue-watching')
    expect(calls.every((url) => url.searchParams.has('status'))).toBe(true)
    // 時間軸は名前付きの形でだけ読み、一覧の全項目（limit=200）は取らない。
    expect(calls.some((url) => url.pathname === '/api/recordings' && url.searchParams.get('limit') === '200')).toBe(false)
    const timelineCalls = calls.filter((url) => url.pathname === '/api/recordings/timeline')
    expect(timelineCalls.map((url) => url.searchParams.get('status')).sort()).toEqual([
      'failed', 'finished', 'recording',
    ])
    // 完了・失敗は開始時刻の範囲で絞る。録画中は開始時刻で絞らない（日またぎを落とさない）。
    expect(timelineCalls.map((url) =>
      `${url.searchParams.get('status')}:${url.searchParams.has('from')}:${url.searchParams.has('to')}`,
    ).sort()).toEqual(['failed:true:true', 'finished:true:true', 'recording:false:false'])
  })

  it('overage警告は同site・時間重複予約だけを補足し、敗者や容量保証を示さない', async () => {
    stubApi({
      overages: [{ ...overage(HOUR, 2 * HOUR), jammedTypes: ['GR', 'BS'] }],
      reservations: [
        reservation(1, '重なる予約', HOUR),
        reservation(2, '別siteの予約', HOUR, { site: 'sub' }),
        reservation(3, 'skipされた予約', HOUR, { skip: true }),
      ],
    })
    renderHome()

    const row = await screen.findByText(/地デジ・BSが 1 本不足しています/)
    const item = row.closest('li')!
    expect(within(item).getByText('この時間帯の予約: 重なる予約')).toBeInTheDocument()
    expect(item).not.toHaveTextContent(/別siteの予約|skipされた予約/)
    expect(item).not.toHaveTextContent(/重なる予約.*(?:失敗|録れない|除外)/)
    expect(item).not.toHaveTextContent(/十分|余裕|収まる/)
  })

  it('詰まっていない種別の予約は副行に並べない（GR だけの超過に重なる BS の予約）', async () => {
    stubApi({
      overages: [{ ...overage(HOUR, 2 * HOUR), jammedTypes: ['GR'] }],
      reservations: [
        reservation(1, '地デジの予約', HOUR),
        reservation(2, 'BSの予約', HOUR, { channelType: 'BS' }),
      ],
    })
    renderHome()

    const item = (await screen.findByText(/地デジが 1 本不足しています/)).closest('li')!
    expect(within(item).getByText('この時間帯の予約: 地デジの予約')).toBeInTheDocument()
    expect(item).not.toHaveTextContent('BSの予約')
  })

  it('容量超過の警告は共有の暦日差で「明日」を決め、範囲を「〜」でつなぐ', async () => {
    stubApi({ overages: [overage(5 * HOUR, 6 * HOUR)] })
    renderHome()

    expect(await screen.findByText('明日 01:00〜02:00 BSが 1 本不足しています')).toBeInTheDocument()
  })

  it('timeline窓外でも7日内の failed は警告し、時間軸のブロックにはしない', async () => {
    const outsideWindow = recording(40, '窓外だが直近の失敗', 'failed', {
      startAt: iso(-26 * HOUR),
    })
    stubApi({ failed: [outsideWindow] })
    renderHome()

    expect(within(await findWarningRow('窓外だが直近の失敗')).getByText('録画失敗')).toBeInTheDocument()
    expect(
      screen.queryAllByTestId('home-timeline-block').some(
        (block) => block.getAttribute('title') === '窓外だが直近の失敗',
      ),
    ).toBe(false)
  })
})

describe('ホーム: 取得失敗はセクションを隠さずエラー表示にする', () => {
  it('見る側の録画中取得が失敗しても、取得失敗を空件数として扱わない', async () => {
    stubApi({ errorPaths: new Set(['/api/recordings']) })
    renderHome('/?mode=watch')

    expect(await screen.findByRole('heading', { name: 'ホーム' })).toBeInTheDocument()
    expect(await screen.findByText('録画中の取得に失敗しました')).toBeInTheDocument()
  })
})

/**
 * 録画中の取得が成功で確定したかを QueryClient から読む。「主役を待つ間は行を出さない」を
 * 確かめる前に、録画中の応答が届いていないだけの空虚な成功を除くために使う。
 */
function recordingInProgressStatus(queryClient: QueryClient) {
  return queryClient.getQueryState(getListRecordingsQueryKey({ status: 'recording' }))?.status
}

describe('ホーム: 録画中の行は主役を押し下げない', () => {
  it('主役が決まるまで録画中の行を出さず、主役と同時に出す', async () => {
    const api = stubApi({
      recording: [recording(1, '録画中の番組', 'recording')],
      finished: [recording(90, '主役になる完了録画', 'finished', { sizeBytes: 100 })],
      pendingPaths: new Set(['/api/recordings/continue-watching']),
    })
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 0 } } })
    renderHome('/?mode=watch', queryClient)

    await waitFor(() => expect(recordingInProgressStatus(queryClient)).toBe('success'))
    expect(api.unresolvedCount('/api/recordings/continue-watching')).toBe(1)
    expect(screen.getByRole('status', { name: '次に見る録画を読み込み中' })).toBeInTheDocument()
    expect(screen.queryByTestId('home-recording-strip')).not.toBeInTheDocument()

    await act(async () => api.resolvePending())
    expect(await screen.findByTestId('home-primary-action')).toHaveAttribute('href', '/recordings/90')
    expect(screen.getByTestId('home-recording-strip')).toHaveTextContent('録画中 1')
  })

  it('主役が上限を越えて決まらなければ、待たずに録画中の行を出す', async () => {
    const api = stubApi({
      recording: [recording(1, '録画中の番組', 'recording')],
      pendingPaths: new Set(['/api/recordings/continue-watching']),
    })
    // 上限のタイマーだけを偽物にする。shouldAdvanceTime で実時間も進むので、waitFor と react-query は動く。
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true })
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 0 } } })
    renderHome('/?mode=watch', queryClient)
    await waitFor(() => expect(recordingInProgressStatus(queryClient)).toBe('success'))
    expect(screen.queryByTestId('home-recording-strip')).not.toBeInTheDocument()

    await act(async () => { vi.advanceTimersByTime(HOME_RECORDING_STRIP_HERO_WAIT_MS) })
    expect(screen.getByTestId('home-recording-strip')).toHaveTextContent('録画中 1')
    expect(screen.getByRole('status', { name: '次に見る録画を読み込み中' })).toBeInTheDocument()
    expect(api.unresolvedCount('/api/recordings/continue-watching')).toBe(1)
  })

  it('主役の問い合わせが 1 度失敗して再試行を待つ間も、上限までは録画中の行を出さず、上限で出す', async () => {
    stubApi({
      recording: [recording(1, '録画中の番組', 'recording')],
      errorPaths: new Set(['/api/recordings/continue-watching']),
    })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true })
    // 再試行は残したまま、間隔を上限より十分長くして、上限を進めても再試行が走らないようにする。
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: 3, retryDelay: 600_000, staleTime: 0 } },
    })
    try {
      renderHome('/?mode=watch', queryClient)
      await waitFor(() => expect(recordingInProgressStatus(queryClient)).toBe('success'))
      await waitFor(() =>
        expect(queryClient.getQueryState(getListContinueWatchingQueryKey())?.fetchFailureCount).toBe(1),
      )
      expect(screen.getByRole('status', { name: '次に見る録画を読み込み中' })).toBeInTheDocument()
      expect(screen.queryByTestId('home-recording-strip')).not.toBeInTheDocument()

      await act(async () => { vi.advanceTimersByTime(HOME_RECORDING_STRIP_HERO_WAIT_MS) })
      expect(screen.getByTestId('home-recording-strip')).toHaveTextContent('録画中 1')
      expect(screen.getByRole('status', { name: '次に見る録画を読み込み中' })).toBeInTheDocument()
      expect(screen.queryByText('次に見る録画の取得に失敗しました')).not.toBeInTheDocument()
    } finally {
      queryClient.clear()
    }
  })

  it('録画中の取得失敗は、主役を待たずに出す', async () => {
    // 主役の 2 本は保留したままにする。主役が決まれば行も出るので、決まる前に出ることを確かめるため。
    const api = stubApi({
      errorPaths: new Set(['/api/recordings']),
      pendingRecordingStatuses: new Set(['finished']),
      pendingPaths: new Set(['/api/recordings/continue-watching']),
    })
    renderHome('/?mode=watch')

    expect(await screen.findByText('録画中の取得に失敗しました')).toBeInTheDocument()
    expect(screen.getByRole('status', { name: '次に見る録画を読み込み中' })).toBeInTheDocument()
    expect(api.unresolvedCount('/api/recordings?status=finished')).toBe(1)
    expect(api.unresolvedCount('/api/recordings/continue-watching')).toBe(1)
  })
})

describe('ホーム管理モード: 時間軸の読み込み', () => {
  it('予約取得が未解決なら timeline rows を描かず、解決後に表示する', async () => {
    const { resolvePending } = stubApi({
      recording: [recording(1, '録画中の番組', 'recording')],
      reservations: [reservation(2, '今夜の予約', 2 * HOUR)],
      pendingPaths: new Set(['/api/reservations/schedule']),
    })
    renderHome()

    // 見出しは出るが、timeline data が揃うまでは chart/frame を出さない。
    expect(await screen.findByRole('heading', { name: '今日 0 時 → 明日の終わり' })).toBeInTheDocument()
    expect(screen.queryByTestId('home-ops-timeline-frame')).not.toBeInTheDocument()
    expect(screen.queryByText('表示できる項目がありません')).not.toBeInTheDocument()

    resolvePending()

    expect(await screen.findByTestId('home-ops-timeline-frame')).toBeInTheDocument()
  })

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

  it('警告は 4 本（ブレーカー・容量超過・ドロップ検出・失敗録画）すべての解決を待つ: 容量超過が遅い場合', async () => {
    // 「静かに空へ縮退させる」側（容量超過）が遅れているだけでも、既に届いた
    // ブレーカー 1 件だけで警告セクションを早出ししない（4 本の合成なので、
    // 未解決の 1 本があるうちは「まだ分からない」のまま）。
    const { resolvePending } = stubApi({
      breakers: [breaker('ruler_deletes')],
      pendingPaths: new Set(['/api/capacity/overages']),
    })
    renderHome()

    await new Promise((r) => setTimeout(r, 50))
    expect(screen.queryByRole('heading', { name: '要対応' })).not.toBeInTheDocument()

    resolvePending()

    expect(await screen.findByRole('heading', { name: '要対応' })).toBeInTheDocument()
    expect(screen.getByText(/ルール評価による予約の削除/)).toBeInTheDocument()
  })

  /**
   * 4 本目（失敗録画）も同じ網に掛ける（レビュー指摘: `failedQuery.isPending` を
   * `warningsPending` から外しても、他の 3 本を固定したこのテストは緑のままだった）。
   *
   * 守っている挙動は 2 つ: 失敗録画だけが遅れているとき (a) 既に届いたブレーカー
   * 1 件で警告セクションを早出ししない、(b) 「表示できる項目がありません」を先に
   * 出してから警告が後出しで現れることがない。どちらも `warningsPending` に
   * `failedQuery.isPending` が入っていないと壊れる。
   */
  it('警告は 4 本（ブレーカー・容量超過・ドロップ検出・失敗録画）すべての解決を待つ: 失敗録画が遅い場合', async () => {
    const { resolvePending, unresolvedCount } = stubApi({
      breakers: [breaker('ruler_deletes')],
      pendingRecordingStatuses: new Set(['failed']),
    })
    renderHome()

    await new Promise((r) => setTimeout(r, 50))
    // 遅延の仕掛けが実際に効いていることを前提として assert する（即答に
    // 戻ったら以下の不在は空虚な成功になる）。
    expect(unresolvedCount('/api/recordings?status=failed')).toBe(2)
    expect(screen.queryByRole('heading', { name: '要対応' })).not.toBeInTheDocument()

    resolvePending()

    expect(await screen.findByRole('heading', { name: '要対応' })).toBeInTheDocument()
    expect(screen.getByText(/ルール評価による予約の削除/)).toBeInTheDocument()
  })

  it('失敗録画だけが未解決のうちは、単一の空状態（表示できる項目がありません）も出さない', async () => {
    // 他の 5 本が全部 0 件で解決していても、失敗録画が未解決なら「空である」と
    // まだ言い切れない --- 言ってしまうと、空状態を出したあとに警告が後出しで
    // 現れる（`allSettled` は `warningsPending` を経由して 4 本目に依存する）。
    const { resolvePending, unresolvedCount } = stubApi({
      failed: [recording(9, '後から届いた失敗', 'failed')],
      pendingRecordingStatuses: new Set(['failed']),
    })
    renderHome()

    await new Promise((r) => setTimeout(r, 50))
    expect(unresolvedCount('/api/recordings?status=failed')).toBe(2)
    expect(screen.queryByText('表示できる項目がありません')).not.toBeInTheDocument()

    resolvePending()

    // 解決したら警告として出る（「たまたま速すぎて見えなかった」の排除）
    expect(within(await findWarningRow('後から届いた失敗')).getByText('録画失敗')).toBeInTheDocument()
    expect(screen.queryByText('表示できる項目がありません')).not.toBeInTheDocument()
  })

  it('全セクションが未解決の間は、見出しも単一の空状態も出さない', async () => {
    const { resolvePending } = stubApi({ pendingPaths: new Set(['/api/recordings']) })
    renderHome()

    // 解決前: 何も判定していないことを確認する（非同期の空虚な成功対策）。
    // 少し待っても状態が出ないことを確認してから、実際に解決させて正しい
    // 表示に切り替わることまで見る --- 「たまたま速すぎて見えなかった」を
    // 排除するため、解決後の表示が変わることも合わせて確認する。
    await new Promise((r) => setTimeout(r, 50))
    expect(screen.queryByText('表示できる項目がありません')).not.toBeInTheDocument()
    expect(screen.queryByTestId('home-ops-timeline-frame')).not.toBeInTheDocument()

    resolvePending()

    await waitFor(() =>
      expect(screen.getByText('表示できる項目がありません')).toBeInTheDocument(),
    )
  })
})

/**
 * must-fix（レビュー）: 容量超過クエリの `start` に生の `Date.now()` を渡すと、
 * レンダーごとにキャッシュキーが変わり無限に再取得し続ける（実測: stub 即答で
 * 4 秒に 37 回、実サーバー相当の遅延では
 * 4 秒間ずっと全画面スケルトンのまま収束しなかった）。
 *
 * **この describe ブロックだけ時計を止めない。** 他の全テストは
 * `beforeEach` の `vi.setSystemTime` で時計を固定しているが、時計を止めた
 * 構成では `Date.now()` が常に同じ値を返すため、この種の欠陥（レンダーごとに
 * 変わる生ミリ秒がキャッシュキーに入る）を原理的に検出できない
 * （`e2e/design-home.mjs` の `page.clock.setFixedTime` も同じ盲点を持つ ---
 * そちらには時計を止めない別の判定を足してある）。
 */
describe('ホーム: 実時計でのクエリキー安定性（無限再取得の回帰検出）', () => {
  it('容量超過クエリへの問い合わせが実質 1 回に収束する（レンダーごとに新しいキーにならない）', async () => {
    vi.useRealTimers()

    const { fetchMock } = stubApi({})
    renderHome()

    // 実時計で 1.5 秒待つ。`start` に生の Date.now() を渡す実装に戻すと、
    // レンダー → 新キー → 未解決 → 即解決（stub は同期的）→ 再レンダー →
    // また新キー…のループがこの間に数十回発生する。
    await new Promise((resolve) => setTimeout(resolve, 1500))

    const overagesCalls = fetchMock.mock.calls.filter(
      (call) =>
        new URL(String(call[0]), 'http://localhost').pathname === '/api/capacity/overages',
    )
    // **下限も見る。** 上限だけの判定は「クエリを消した」「`enabled: false` に
    // した」「ページが起動しない」のいずれでも 0 回で緑になり、何も判定して
    // いない（レビュー指摘）。
    expect(overagesCalls.length).toBeGreaterThanOrEqual(1)
    expect(overagesCalls.length).toBeLessThanOrEqual(2)
  })

  it('失敗警告の問い合わせも、同じ 1 時間の中では実質 1 回に収束する（下限を生の時刻にしない）', async () => {
    vi.useRealTimers()

    const { fetchMock } = stubApi({})
    renderHome()

    // 上と同じく実時計で待つ。下限に生の Date.now() から引いた値を渡すと、レンダーごとにキーが変わる。
    await new Promise((resolve) => setTimeout(resolve, 1500))

    const failedCalls = failedWarningRequests(fetchMock)
    expect(failedCalls.length).toBeGreaterThanOrEqual(1)
    expect(failedCalls.length).toBeLessThanOrEqual(2)
  })
})

/**
 * should-fix（レビュー）: `start` の量子化により、キーは毎時 0 分に 1 回変わる。
 * 新しいキーにはまだデータが無いので、素のままだと `isPending` → 警告セクションが
 * 1 RTT だけ消える（警告だけが可視だった場合はページ全体がスケルトンに戻る）。
 * この画面の主題は「セクションが理由なく消えないこと」なので
 * `placeholderData: keepPreviousData` を置いた。**それが効いていることの判定。**
 */
describe('ホーム: 時境界を越えてキーが変わっても警告は消えない', () => {
  it('容量超過クエリのキーが進み、新キーが未解決のままでも警告セクションは残る', async () => {
    // 時境界（20:00）の 2 秒前に「今」を置く。量子化された `start` は 19:00。
    vi.useFakeTimers({ shouldAdvanceTime: true })
    vi.setSystemTime(nowMs - 2_000)
    const pendingOverages = new Set<string>()
    const { fetchMock, resolvePending, unresolvedCount } = stubApi({
      breakers: [breaker('ruler_deletes')],
      reservations: [reservation(1, '今夜の予約', 2 * HOUR)],
      // 初回の時間軸録画 query を保留しても、時計境界で容量キーが進むことを測る。
      pendingRecordingStatuses: new Set(['recording']),
      // 2 回目（= 新しいキー）の容量超過だけ未解決にする。即答させると
      // 「消えた一瞬」が assert より先に終わってしまい、壊れていても緑になる。
      pendingAfterFirstCall: pendingOverages,
    })
    renderHome()

    expect(await screen.findByRole('heading', { name: '要対応' })).toBeInTheDocument()

    // 初回の録画 query だけ先に解決する。時計境界より前のまま。
    act(() => resolvePending())
    const details = await openTimelineDetails()
    expect(await within(details).findByRole('link', { name: /今夜の予約/ })).toBeInTheDocument()

    // 操作や query の完了を待たず、共有時計が正時で容量窓を進める。
    pendingOverages.add('/api/capacity/overages')
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_100)
    })
    await waitFor(() => expect(screen.getByRole('heading', { name: '要対応' })).toBeInTheDocument())
    const startsAfterWake = fetchMock.mock.calls
      .map((call) => new URL(String(call[0]), 'http://localhost'))
      .filter((url) => url.pathname === '/api/capacity/overages')
      .map((url) => url.searchParams.get('start'))
    expect(startsAfterWake).toEqual(expect.arrayContaining([
      new Date(dayStart.getTime() + 19 * HOUR).toISOString(),
      new Date(dayStart.getTime() + 20 * HOUR).toISOString(),
    ]))

    // キーが実際に進んだこと（`start` の違う 2 回目の要求が出たこと）を確かめる。
    // これが無いと「キーが変わらなかったので消えなかった」でも通ってしまう。
    const starts = fetchMock.mock.calls
      .map((call) => new URL(String(call[0]), 'http://localhost'))
      .filter((url) => url.pathname === '/api/capacity/overages')
      .map((url) => url.searchParams.get('start'))
    expect(starts).toEqual(expect.arrayContaining([
      new Date(dayStart.getTime() + 19 * HOUR).toISOString(),
      new Date(dayStart.getTime() + 20 * HOUR).toISOString(),
    ]))

    // **2 回目がこの時点でまだ未解決であること自体を assert する。**
    // `pendingAfterFirstCall` の仕掛けが静かに効かなくなって 2 回目も即答する
    // ようになると、`placeholderData` が無くても警告は戻ってきてしまい、
    // 下の 2 行が通る（このテストが測っているつもりのものを測らなくなる）。
    expect(unresolvedCount('/api/capacity/overages')).toBe(1)

    // 新しいキーは未解決のままだが、警告は消えていない
    expect(screen.getByRole('heading', { name: '要対応' })).toBeInTheDocument()
    expect(screen.getByText(/ルール評価による予約の削除/)).toBeInTheDocument()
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

describe('ホーム管理モード: 容量超過は個々の予約ブロックに印を付けない', () => {
  it('超過区間に重なる予約ブロックは、区間の外の予約ブロックと位置・題名以外が同じ', async () => {
    stubApi({
      overages: [{ ...overage(2 * HOUR, 3 * HOUR), jammedTypes: ['GR'] }],
      reservations: [
        reservation(1, '区間の中', 2 * HOUR + 10 * 60_000, { durationMs: 30 * 60_000 }),
        reservation(2, '区間の外', 5 * HOUR, { durationMs: 30 * 60_000 }),
      ],
    })
    renderHome()

    const blocks = await screen.findAllByTestId('home-timeline-block')
    const inside = blocks.find((block) => block.getAttribute('title') === '区間の中')!
    const outside = blocks.find((block) => block.getAttribute('title') === '区間の外')!
    // 印はクラスだけでなく子要素・data-*・style でも付けられるので、ブロックの
    // 属性と子要素の全体を比べる。違ってよいのは位置（left）と題名だけ。
    const signature = (block: HTMLElement) => {
      const title = block.getAttribute('title')!
      const clone = block.cloneNode(true) as HTMLElement
      clone.removeAttribute('title')
      clone.style.removeProperty('left')
      clone.innerHTML = clone.innerHTML.replaceAll(title, '{title}')
      return clone.outerHTML
    }
    expect(signature(inside)).toBe(signature(outside))
    expect(inside.className).not.toMatch(/warning/)
  })
})

describe('ホーム管理モード: 時間軸の見出しと凡例', () => {
  it('時間軸の行が無く要対応だけあるときは、見出しの右側に種別を出さない', async () => {
    stubApi({ breakers: [breaker()] })
    renderHome()

    const heading = await screen.findByRole('heading', { name: '今日 0 時 → 明日の終わり' })
    await screen.findByRole('heading', { name: '要対応' })
    expect(heading.parentElement).toHaveTextContent(/^今日 0 時 → 明日の終わり$/)
  })

  it('窓・行の種別を見出しに、スクロールの案内とチューナー不足の区間を凡例に出す', async () => {
    stubApi({
      reservations: [
        reservation(1, 'GR 番組', 2 * HOUR),
        reservation(2, 'BS 番組', 2 * HOUR, { channelType: 'BS' }),
      ],
    })
    renderHome()

    await screen.findAllByTestId('home-timeline-block')
    const section = screen.getByTestId('home-ops-timeline')
    expect(within(section).getByRole('heading')).toHaveTextContent('今日 0 時 → 明日の終わり')
    expect(section).toHaveTextContent('地デジ / BS ごと')
    expect(section).toHaveTextContent('チューナー不足の区間')
    expect(section).toHaveTextContent('枠の中を横にスクロールできます')
    expect(section).not.toHaveTextContent('容量不足')
  })

  it('目盛りは日の境界が読める（翌日は「翌」を付ける）', async () => {
    stubApi({ reservations: [reservation(1, '番組', 2 * HOUR)] })
    renderHome()

    await screen.findAllByTestId('home-timeline-block')
    const labels = screen.getAllByTestId('home-timeline-tick').map((tick) => tick.textContent)
    expect(labels).toContain('18時')
    expect(labels).toContain('翌0時')
    expect(labels).toContain('翌3時')
    expect(labels.filter((label) => label === '0時')).toHaveLength(1)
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

describe('ホーム管理モード: 詳細一覧は時刻順で、日・種別・状態を出す', () => {
  it('状態ごとの連結ではなく開始時刻順に並べ、日・種別 / site・状態を各行に出す', async () => {
    stubApi({
      reservations: [
        reservation(1, '明日の予約', 13 * HOUR, { channelType: 'BS' }), // 明日 09:00
        reservation(2, '今夜の予約', 2 * HOUR), // 22:00
      ],
      finished: [recording(3, '昼の完了', 'finished', { startAt: iso(-8 * HOUR) })], // 12:00
      failed: [recording(4, '夕方の失敗', 'failed', { startAt: iso(-3 * HOUR) })], // 17:00
      recording: [recording(5, '録画中の番組', 'recording', { startAt: iso(-30 * 60_000) })], // 19:30
    })
    renderHome()

    const details = await openTimelineDetails()
    const rows = within(details).getAllByTestId('home-timeline-detail-row')
    expect(rows.map((row) => row.textContent)).toEqual([
      '今日 12:00地デジ昼の完了録れた',
      '今日 17:00地デジ夕方の失敗失敗',
      '今日 19:30地デジ録画中の番組録画中',
      '今日 22:00地デジ今夜の予約予約',
      '明日 09:00BS明日の予約予約',
    ])
  })

  it('複数 site のときは種別の前に site を出す', async () => {
    stubApi({
      reservations: [
        reservation(1, 'A', 2 * HOUR),
        reservation(2, 'B', 3 * HOUR, { site: 'sub' }),
      ],
    })
    renderHome()

    const details = await openTimelineDetails()
    expect(
      within(details).getAllByTestId('home-timeline-detail-row').map((row) => row.textContent),
    ).toEqual(['今日 22:00default · 地デジA予約', '今日 23:00sub · 地デジB予約'])
  })
})

/** 要求した URL を、stub の fetch 呼び出しから取り出す。 */
function requestedUrls(fetchMock: ReturnType<typeof stubApi>['fetchMock']): URL[] {
  return fetchMock.mock.calls.map(([input]) => new URL(String(input), 'http://localhost'))
}

describe('ホーム管理モード: 見るモードだけの取得はしない', () => {
  it('録画中の無条件一覧と続きからを取らない（見るモードでは取る）', async () => {
    const ops = stubApi({})
    const opsHome = renderHome('/?mode=ops')
    await screen.findByText('表示できる項目がありません')
    expect(requestedUrls(ops.fetchMock).some((url) => url.pathname === '/api/recordings/continue-watching')).toBe(false)
    expect(
      requestedUrls(ops.fetchMock).some(
        (url) => url.pathname === '/api/recordings' && url.searchParams.get('status') === 'recording' && !url.searchParams.has('limit'),
      ),
    ).toBe(false)
    opsHome.unmount()

    const watch = stubApi({})
    renderHome('/?mode=watch')
    await waitFor(() => {
      const urls = requestedUrls(watch.fetchMock)
      expect(urls.some((url) => url.pathname === '/api/recordings/continue-watching')).toBe(true)
      expect(
        urls.some(
          (url) =>
            url.pathname === '/api/recordings' &&
            url.searchParams.get('status') === 'recording' &&
            !url.searchParams.has('limit'),
        ),
      ).toBe(true)
    })
  })
})

/**
 * 要求した URL を、管理モードだけが要求する取得の種類に分ける。
 * 種類は `storage` / `encode-queue` / `timeline-recording` / `timeline-finished` /
 * `timeline-failed`。どれにも当たらない要求は null（見るモードと共有する取得）。
 */
function managementRequestKind(url: URL): string | null {
  if (url.pathname === '/api/storage') return 'storage'
  if (url.pathname === '/api/encode-queue') return 'encode-queue'
  if (url.pathname !== '/api/recordings/timeline') return null
  return `timeline-${url.searchParams.get('status')}`
}

function managementRequestKinds(urls: URL[]): string[] {
  return urls
    .map(managementRequestKind)
    .filter((kind): kind is string => kind !== null)
}

describe('ホーム見るモード: 管理だけの取得はしない', () => {
  it('時間軸・ストレージ・エンコード待ちを取らない（管理モードでは取る）', async () => {
    const watch = stubApi({
      finished: [recording(10, '見る用の完了録画', 'finished', { sizeBytes: 100 })],
    })
    const watchHome = renderHome('/?mode=watch')
    // 見る側の取得が済んでから「要求していない」を見る。済む前に見ると、
    // 取得がまだ届いていないだけで空虚に通る。
    expect(await screen.findByTestId('home-primary-action')).toBeInTheDocument()
    await waitFor(() => {
      const urls = requestedUrls(watch.fetchMock)
      expect(urls.some((url) => url.pathname === '/api/recordings/continue-watching')).toBe(true)
      expect(
        urls.some(
          (url) =>
            url.pathname === '/api/recordings' &&
            url.searchParams.get('status') === 'recording' &&
            !url.searchParams.has('limit'),
        ),
      ).toBe(true)
    })
    expect(managementRequestKinds(requestedUrls(watch.fetchMock))).toEqual([])
    watchHome.unmount()

    const ops = stubApi({})
    renderHome('/?mode=ops')
    // 管理側は全セクションの取得が済んでから要求を見る（単一の空状態は全件解決後にだけ出る）。
    await screen.findByText('表示できる項目がありません')
    expect(managementRequestKinds(requestedUrls(ops.fetchMock))).toEqual(
      expect.arrayContaining([
        'storage',
        'encode-queue',
        'timeline-recording',
        'timeline-finished',
        'timeline-failed',
      ]),
    )
  })
})
