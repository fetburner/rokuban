import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, createRouter, RouterProvider } from '@tanstack/react-router'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { requireValue } from '@/test/require-value'

import type {
  CapacityOverage,
  ProgramListItem,
  ProgramSearchMatch,
  Reservation,
  Service,
} from '@/api/generated'
import { ToastProvider } from '@/components/toaster'
import { dayOrigin } from '@/lib/day-offset'
import { programsQueryKeyPrefix } from '@/lib/events'
import { routeTree } from '@/routes'
import {
  type ApiRequest,
  type ApiRouteBodies,
  type ApiRoutes,
  stubApi,
} from '@/test/api-stub'

/**
 * 「今」を昼間の安定した瞬間に固定する（issue #274）。
 *
 * `windowOrigin()`（下）は now を **時刻境界に切り捨てる**（日境界ではない）。
 * 壁時計が現地 23 時台だと、切り捨てた起点 + 1 時間の番組（`soon`）が暦日を
 * またいでしまい、`DayStrip` の「いま見ている日」（スクロール位置からの導出。
 * `program-list.tsx` の `onVisibleDayChange`）が 1（明日）になる。すると
 * 「今日」のセル（`dayButtons[0]`）から `aria-current` が外れ、それを見ている
 * テストが壁時計依存で落ちる。
 *
 * `vi.setSystemTime` は**瞬間**を固定するだけで、そこから導かれる現地時刻は
 * プロセスの TZ 次第（`07:00 UTC` は `Asia/Tokyo` なら昼、`Etc/GMT+8` なら
 * ちょうど 23 時になる、というように offset 次第でどの瞬間を選んでも危険な
 * TZ が必ず存在する）。そのため TZ 自体をテストプロセス全体で
 * `Asia/Tokyo` に固定している（`vite.config.ts` の `test.env.TZ`）。ここでは
 * その固定された JST の上で危険域（23 時台）を避けた瞬間を選ぶだけでよい。
 *
 * `shouldAdvanceTime: true` は実時間の経過に追従してフェイクの時計も進める
 * ため、`setTimeout` に依存する `userEvent` の内部待ちや TanStack Query の
 * 解決を止めない（素の `vi.useFakeTimers()` はこのファイルの他のテストを
 * 壊すことを確認済み。CLAUDE.md のテスト規律どおり実際に壊して確かめた）。
 *
 * 深夜（23 時台）の実挙動そのものは別途固定のテストで検証する
 * （「ProgramsPage の日付ハイライト（深夜、起点 + 1 時間の暦日またぎ）」参照）。
 */
vi.useFakeTimers({ shouldAdvanceTime: true })
const pinnedNow = new Date('2026-08-14T12:00:00+09:00')
vi.setSystemTime(pinnedNow)

/**
 * ページは「今」を時刻境界に切り捨てた時刻を時間窓の起点にする。テストの番組も
 * 同じ起点から組み立てて、リスト（6 時間窓）とグリッド（24 時間窓）の違いが
 * 見えるように配置する。
 */
function windowOrigin(): number {
  const origin = new Date()
  origin.setMinutes(0, 0, 0)
  return origin.getTime()
}

const origin = windowOrigin()
const viewKey = 'rokuban:programs:view'
const gridScaleKey = 'rokuban:programs:grid-scale'

const services: Service[] = [
  {
    id: 3273601024,
    networkId: 32736,
    serviceId: 1024,
    name: 'NHK総合',
    channelType: 'GR',
    channel: '27',
    remoteControlKeyId: 1,
    hasLogoData: false,
    hasPrograms: true,
  },
  {
    id: 3273701032,
    networkId: 32737,
    serviceId: 1032,
    name: 'NHKEテレ',
    channelType: 'GR',
    channel: '26',
    remoteControlKeyId: 2,
    hasLogoData: false,
    hasPrograms: true,
  },
]

/**
 * サブサービス（マルチ編成の無い時間帯は番組を持たない）。`hasPrograms: false`
 * なので `filterableServices`（ピッカーの候補の生成元）には入らないが、
 * `GET /api/sites/default/services` には実在する（issue #231 のレビュー
 * must-fix: ピッカーの定義域テスト用）。
 */
const subService: Service = {
  id: 3273601040,
  networkId: 32736,
  serviceId: 1040,
  name: 'NHK総合サブ',
  channelType: 'GR',
  channel: '27',
  remoteControlKeyId: 1,
  hasLogoData: false,
  hasPrograms: false,
}

function program(
  programId: number,
  serviceId: number,
  startOffsetHours: number,
  name: string,
  networkId = 32736,
): ProgramListItem {
  const startAt = origin + startOffsetHours * 3_600_000
  return {
    programId,
    networkId,
    serviceId,
    eventId: programId,
    startAt: new Date(startAt).toISOString(),
    endAt: new Date(startAt + 3_600_000).toISOString(),
    durationMs: 3_600_000,
    name,
    description: '',
    genres: [0],
    isFree: true,
  }
}

/** 1 時間後の番組。リストの最初の窓（6 時間）にもグリッドの窓にも入る。 */
const soon = program(1, 1024, 1, 'ニュース7')
/** 現在放送中の番組。再生ボタンの録画詳細リンクをテストする。 */
const airingSoon: ProgramListItem = {
  ...soon,
  startAt: new Date(origin - 30 * 60_000).toISOString(),
  endAt: new Date(origin + 30 * 60_000).toISOString(),
  recordingId: 42,
}
/** 同時刻・別サービスの番組。グリッドでは横に並ぶ。 */
const alsoSoon = program(2, 1032, 1, '手話ニュース', 32737)
/** 8 時間後の番組。リストの最初の窓には入らず、グリッド（24 時間）には入る。 */
const later = program(3, 1024, 8, '深夜ドラマ')

const allPrograms = [soon, alsoSoon, later]

/** programAtAbsolute は絶対時刻を起点にした 1 時間番組を作る（日付ジャンプのテスト用）。 */
function programAtAbsolute(
  programId: number,
  serviceId: number,
  startAtMs: number,
  name: string,
): ProgramListItem {
  return {
    programId,
    networkId: 32736,
    serviceId,
    eventId: programId,
    startAt: new Date(startAtMs).toISOString(),
    endAt: new Date(startAtMs + 3_600_000).toISOString(),
    durationMs: 3_600_000,
    name,
    description: '',
    genres: [0],
    isFree: true,
  }
}

function reservation(
  programId: number,
  title: string,
  site = 'default',
  overrides: Partial<Reservation> = {},
): Reservation {
  return {
    site,
    programId,
    source: 'manual',
    state: 'active',
    title,
    serviceName: 'テスト局',
    channelType: 'GR',
    startAt: new Date(origin + 3_600_000).toISOString(),
    durationMs: 3_600_000,
    createdAt: new Date(origin).toISOString(),
    updatedAt: new Date(origin).toISOString(),
    skip: false,
    series: null,
    ...overrides,
  }
}

/** overage は origin からの時間で超過区間を作る。 */
function overage(
  startOffsetHours: number,
  endOffsetHours: number,
  options: Partial<CapacityOverage> = {},
): CapacityOverage {
  return {
    site: 'default',
    startAt: new Date(origin + startOffsetHours * 3_600_000).toISOString(),
    endAt: new Date(origin + endOffsetHours * 3_600_000).toISOString(),
    shortfall: 1,
    jammedTypes: ['BS'],
    ...options,
  }
}

function errorResponse(status: number, message: string): Response {
  return new Response(JSON.stringify({ error: message }), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

/**
 * encodeProfiles は「番組表からの予約でエンコード設定を指定する」テスト
 * （issue #132）が使うプロファイル一覧のスタブ。`GET /api/encode-profiles` は
 * `EncodeSettingsFields` が予約前の番組行を展開すると必ず叩くため、
 * それを含む全テストで解決できる必要がある。
 */
const encodeProfiles = [{ name: 'h264', container: 'mp4' as const }]

/**
 * programsRoutes は programs のテストが共通に使う応答。ページ固有の近似（局・
 * 予約・超過・プロファイルの既定値）はここに置く。
 *
 * 予約 / 取消（PUT・DELETE の intent）と overrides の PATCH は、既定では 204
 * No Content（値 undefined）を返す。失敗させるテストは同じキーを関数で上書きする。
 */
const programsRoutes = {
  'GET /api/sites': ['default'],
  'GET /api/sites/default/services': services,
  'GET /api/reservations': [],
  'GET /api/capacity/overages': [],
  'GET /api/encode-profiles': encodeProfiles,
  // AppShell が live ナビの出し分けに読む。programs のテストは live を前提にする。
  'GET /api/capabilities': { live: true, cmDetect: false },
  'POST /api/programs/search': [],
  'PATCH /api/sites/default/programs/:programId/overrides': undefined,
  'PUT /api/sites/default/programs/:programId/intent': undefined,
  'DELETE /api/sites/default/programs/:programId/intent': undefined,
  ...programRoutes(allPrograms),
} satisfies ApiRoutes

/**
 * programRoutes は番組集合 `programs` に対する一覧と単体取得の応答を作る。
 *
 * 一覧は時間窓（`start` / `end`）と serviceId（複数指定可、未指定なら絞り込み
 * なし）で実際に絞る。絞り込みをサーバーに移したあとも、クライアントの窓と局の
 * 組み立てをテストで検証できるように、近似をここに置く。`onCall` は一覧の何回目の
 * 呼び出し（1 始まり）かを受け取る。2xx は一覧の body を、非 2xx は Response を返す。
 * 返した値でその呼び出しの応答を差し替える（続きの読み込み失敗のテスト用）。
 */
function programRoutes(
  programs: ProgramListItem[],
  onCall?: (
    callIndex: number,
  ) => ProgramListItem[] | Response | Promise<ProgramListItem[] | Response> | undefined,
) {
  let callIndex = 0
  return {
    'GET /api/sites/default/programs': ({ url }: ApiRequest) => {
      const override = onCall?.(++callIndex)
      if (override) return override
      const start = new Date(url.searchParams.get('start') ?? 0).getTime()
      const end = new Date(url.searchParams.get('end') ?? 0).getTime()
      const serviceIds = url.searchParams.getAll('service').map(Number)
      return programs.filter(
        (p) =>
          new Date(p.endAt).getTime() > start &&
          new Date(p.startAt).getTime() < end &&
          (serviceIds.length === 0 || serviceIds.includes(p.networkId * 100_000 + p.serviceId)),
      )
    },
    'GET /api/sites/default/programs/:programId': ({ params }: ApiRequest) =>
      programs.find((p) => p.programId === Number(params.programId)) ??
      new Response(null, { status: 404 }),
  }
}

/**
 * searchRoute は `POST /api/programs/search` の応答。`onCall` は要求の本文と
 * 何回目の検索か（1 始まり）を受け取る。2xx は body をそのまま返し、非 2xx と
 * 遅延は Response / Promise<Response> で返す。
 */
function searchRoute(
  onCall: (
    request: unknown,
    callIndex: number,
  ) =>
    | ApiRouteBodies['POST /api/programs/search']
    | Response
    | Promise<ApiRouteBodies['POST /api/programs/search'] | Response>,
) {
  let callIndex = 0
  return ({ body }: ApiRequest) => onCall(body, ++callIndex)
}

/**
 * stubMatchMedia は画面幅の判定を差し込む。jsdom は `window.matchMedia` を
 * 実装していないため、既定（未定義）ではグリッドが出ない側に倒れる。
 *
 * 返り値の `set` で幅の変化（ウィンドウのリサイズ）を再現できる。番組表を選んだ
 * あとに幅が狭くなる経路は UI からは作れないが、実際には起きる。
 */
function stubMatchMedia(initial: boolean) {
  let matches = initial
  const listeners = new Set<() => void>()
  window.matchMedia = vi.fn((query: string) => ({
    get matches() {
      return matches
    },
    media: query,
    onchange: null,
    addEventListener: (_type: string, listener: () => void) => void listeners.add(listener),
    removeEventListener: (_type: string, listener: () => void) => void listeners.delete(listener),
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia

  return {
    set(next: boolean) {
      matches = next
      act(() => {
        for (const listener of listeners) listener()
      })
    },
  }
}

afterEach(() => {
  Reflect.deleteProperty(window, 'matchMedia')
  localStorage.clear()
})

/**
 * renderPage は本物の routeTree（`@/routes`）で `ProgramsPage`（`/programs`。
 * ホーム新設（M8-3）前は `/` だった）を描く。
 *
 * `useSearch`/`useNavigate` を使うため（issue #231。チャンネル絞り込みの
 * URL 化）、最小限のアドホックなルート木ではなく実際の `/programs` ルート定義
 * （`validateSearch` を含む）を使う必要がある --- `pages/recordings.test.tsx`
 * の `renderPage` と同じ理由・同じ形。
 */
function renderPage(path = '/programs') {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 0 } },
  })
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [path] }),
  })
  const view = render(
    <QueryClientProvider client={queryClient}>
      <ToastProvider>
        <RouterProvider router={router as never} />
      </ToastProvider>
    </QueryClientProvider>,
  )
  return { ...view, queryClient, router }
}

/**
 * overagesSettled は容量超過のクエリが成功し終わるまで待つ。
 *
 * 「帯が出ない」ことの確認はこれを通してから行う（クエリが始まる前の
 * 「まだ何も無い」状態を見て通ってしまうのを防ぐ）。
 */
async function overagesSettled(queryClient: QueryClient): Promise<void> {
  await waitFor(() => {
    const queries = queryClient
      .getQueryCache()
      .findAll({ queryKey: ['/api/capacity/overages'] })
    expect(queries).not.toHaveLength(0)
    expect(queries.map((q) => q.state.status)).toEqual(queries.map(() => 'success'))
  })
}

/**
 * reservationsSettled は予約のクエリが成功し終わるまで待つ。
 *
 * 「予約済みにならない」ことの確認はこれを通してから行う。予約は番組とは別クエリ
 * （`useListReservations`）で取り、結合はクエリ解決後なので、待たずに不在を見ると
 * 予約が届く前の「まだ未予約」状態を見て通ってしまう（クエリの解決順に依存する）。
 */
async function reservationsSettled(queryClient: QueryClient): Promise<void> {
  await waitFor(() => {
    const queries = queryClient.getQueryCache().findAll({ queryKey: ['/api/reservations'] })
    expect(queries).not.toHaveLength(0)
    expect(queries.map((q) => q.state.status)).toEqual(queries.map(() => 'success'))
  })
}

describe('ProgramsPage の表示形式', () => {
  it('条件なし・空 cond では全件検索 API を呼ばない', async () => {
    const { calls } = stubApi(programsRoutes)
    renderPage(`/programs?cond=${encodeURIComponent('{}')}`)

    await screen.findByText(soon.name)
    expect(calls.filter((call) => call.url.pathname === '/api/programs/search')).toHaveLength(0)
  })

  it('条件チップを解除すると URL の cond を消し、その後は一致検索を追加しない', async () => {
    const searchRequests: unknown[] = []
    const { calls } = stubApi({
      ...programsRoutes,
      'POST /api/programs/search': searchRoute((request) => {
        searchRequests.push(request)
        return []
      }),
    })
    const { router } = renderPage(
      `/programs?cond=${encodeURIComponent(JSON.stringify({ genres: [7] }))}`,
    )

    await screen.findByText('0 件一致')
    await userEvent.click(screen.getByRole('button', { name: '条件を解除' }))
    await waitFor(() => expect(router.state.location.search.cond).toBeUndefined())

    expect(searchRequests).toEqual([{ genres: [7] }])
    expect(screen.queryByTestId('condition-lens')).not.toBeInTheDocument()
    expect(calls.filter((call) => call.url.pathname === '/api/programs/search')).toHaveLength(1)
  })

  it('凡例のジャンルは URL 条件になり、API 応答だけが一致セルを決める', async () => {
    const animeFromApi = { ...program(109801, 1024, 1, 'API が返すアニメ'), genres: [7] }
    const animeOmittedByApi = { ...program(109802, 1032, 1, 'API が返さないアニメ', 32737), genres: [7] }
    const match: ProgramSearchMatch = {
      site: 'default',
      programId: animeFromApi.programId,
      networkId: animeFromApi.networkId,
      serviceId: animeFromApi.serviceId,
      startAt: animeFromApi.startAt,
      durationMs: animeFromApi.durationMs,
      name: animeFromApi.name,
      isFree: true,
    }
    const searchRequests: unknown[] = []
    stubApi({
      ...programsRoutes,
      ...programRoutes([animeFromApi, animeOmittedByApi]),
      'POST /api/programs/search': searchRoute((request) => {
        searchRequests.push(request)
        return [match]
      }),
    })
    stubMatchMedia(true)
    const { router } = renderPage('/programs?view=grid')

    await screen.findByTestId('program-grid')
    await userEvent.click(screen.getByRole('button', { name: 'アニメ・特撮' }))
    await screen.findByText('1 件一致')

    expect(router.state.location.search.cond).toEqual({ genres: [7] })
    expect(searchRequests).toEqual([{ genres: [7] }])
    const cells = screen.getAllByTestId('program-grid-cell')
    const matched = cells.find((cell) => cell.getAttribute('data-program-id') === '109801')
    const omitted = cells.find((cell) => cell.getAttribute('data-program-id') === '109802')
    expect(matched).toHaveAttribute('data-condition-match', 'true')
    expect(matched).toHaveAttribute('aria-label', expect.stringContaining('条件に一致'))
    expect(omitted).toHaveAttribute('data-condition-match', 'false')
    expect(omitted).toHaveClass('bg-card')
    expect(omitted).not.toHaveClass('bg-pink-50')
  })

  it('一致 API の失敗中は全番組を保ち、再試行後に一致集合を反映する', async () => {
    const first = { ...soon, genres: [7] }
    const second = { ...alsoSoon, genres: [7] }
    const match: ProgramSearchMatch = {
      site: 'default',
      programId: first.programId,
      networkId: first.networkId,
      serviceId: first.serviceId,
      startAt: first.startAt,
      durationMs: first.durationMs,
      name: first.name,
      isFree: true,
    }
    let fail = true
    stubApi({
      ...programsRoutes,
      ...programRoutes([first, second]),
      'POST /api/programs/search': searchRoute(() => {
        if (fail) {
          fail = false
          return errorResponse(500, '検索に失敗')
        }
        return [match]
      }),
    })
    stubMatchMedia(true)
    renderPage(`/programs?view=grid&cond=${encodeURIComponent(JSON.stringify({ genres: [7] }))}`)

    const secondCell = await screen.findByRole('button', { name: /手話ニュース/ })
    expect(await screen.findByRole('alert')).toHaveTextContent('一致番組の取得に失敗しました')
    expect(secondCell).not.toHaveAttribute('data-condition-match')
    expect(secondCell).toHaveClass('bg-pink-50')

    await userEvent.click(screen.getByRole('button', { name: '再試行' }))
    await screen.findByText('1 件一致')
    expect(secondCell).toHaveAttribute('data-condition-match', 'false')
    expect(secondCell).toHaveClass('bg-card')
  })

  it('バックグラウンド再取得中も、確定済みの一致表示（グリッド）を保つ', async () => {
    const first = { ...soon, genres: [7] }
    const second = { ...alsoSoon, genres: [7] }
    const match: ProgramSearchMatch = {
      site: 'default',
      programId: first.programId,
      networkId: first.networkId,
      serviceId: first.serviceId,
      startAt: first.startAt,
      durationMs: first.durationMs,
      name: first.name,
      isFree: true,
    }
    let release: (body: ProgramSearchMatch[]) => void = () => {}
    stubApi({
      ...programsRoutes,
      ...programRoutes([first, second]),
      'POST /api/programs/search': searchRoute((_request, callIndex) =>
        callIndex === 1
          ? [match]
          : new Promise<ProgramSearchMatch[]>((resolve) => {
              release = resolve
            }),
      ),
    })
    stubMatchMedia(true)
    const { queryClient } = renderPage(
      `/programs?view=grid&cond=${encodeURIComponent(JSON.stringify({ genres: [7] }))}`,
    )

    const secondCell = await screen.findByRole('button', { name: /手話ニュース/ })
    await screen.findByText('1 件一致')
    expect(secondCell).toHaveAttribute('data-condition-match', 'false')

    void queryClient.invalidateQueries({ queryKey: ['/api/programs'] })
    await waitFor(() =>
      expect(
        queryClient.isFetching({ queryKey: ['/api/programs', 'condition-lens'] }),
      ).toBeGreaterThan(0),
    )
    expect(secondCell).toHaveAttribute('data-condition-match', 'false')
    expect(screen.getByText('1 件一致')).toBeInTheDocument()
    release([match])
  })

  it('バックグラウンド再取得中も、リストは非一致番組を再表示しない', async () => {
    const first = { ...soon, genres: [7] }
    const second = { ...alsoSoon, genres: [7] }
    const match: ProgramSearchMatch = {
      site: 'default',
      programId: first.programId,
      networkId: first.networkId,
      serviceId: first.serviceId,
      startAt: first.startAt,
      durationMs: first.durationMs,
      name: first.name,
      isFree: true,
    }
    let release: (body: ProgramSearchMatch[]) => void = () => {}
    stubApi({
      ...programsRoutes,
      ...programRoutes([first, second]),
      'POST /api/programs/search': searchRoute((_request, callIndex) =>
        callIndex === 1
          ? [match]
          : new Promise<ProgramSearchMatch[]>((resolve) => {
              release = resolve
            }),
      ),
    })
    const { queryClient } = renderPage(
      `/programs?cond=${encodeURIComponent(JSON.stringify({ genres: [7] }))}`,
    )
    await screen.findByText('1 件一致')
    expect(screen.queryByText('手話ニュース')).not.toBeInTheDocument()

    void queryClient.invalidateQueries({ queryKey: ['/api/programs'] })
    await waitFor(() =>
      expect(
        queryClient.isFetching({ queryKey: ['/api/programs', 'condition-lens'] }),
      ).toBeGreaterThan(0),
    )
    expect(screen.queryByText('手話ニュース')).not.toBeInTheDocument()
    expect(screen.getByText('1 件一致')).toBeInTheDocument()
    release([match])
  })

  it('一致件数はチャンネル絞り込みの外の番組を数えない', async () => {
    const first = { ...soon, genres: [7] }
    const second = { ...alsoSoon, genres: [7] }
    const toMatch = (p: ProgramListItem): ProgramSearchMatch => ({
      site: 'default',
      programId: p.programId,
      networkId: p.networkId,
      serviceId: p.serviceId,
      startAt: p.startAt,
      durationMs: p.durationMs,
      name: p.name,
      isFree: true,
    })
    const cond = encodeURIComponent(JSON.stringify({ genres: [7] }))
    stubApi({
      ...programsRoutes,
      ...programRoutes([first, second]),
      'POST /api/programs/search': searchRoute(() => [toMatch(first), toMatch(second)]),
    })
    stubMatchMedia(true)
    const narrowed = renderPage(`/programs?view=grid&service=3273601024&cond=${cond}`)
    await screen.findByText('1 件一致')
    expect(screen.getAllByTestId('day-match-count')[0]).toHaveTextContent('1件')
    narrowed.unmount()

    renderPage(`/programs?view=grid&cond=${cond}`)
    await screen.findByText('2 件一致')
    expect(screen.getAllByTestId('day-match-count')[0]).toHaveTextContent('2件')
  })

  it('サービス一覧が未取得・失敗でも、チャンネル絞り込み中の一致件数は 0 件にならない', async () => {
    const first = { ...soon, genres: [7] }
    const match: ProgramSearchMatch = {
      site: 'default',
      programId: first.programId,
      networkId: first.networkId,
      serviceId: first.serviceId,
      startAt: first.startAt,
      durationMs: first.durationMs,
      name: first.name,
      isFree: true,
    }
    const cond = encodeURIComponent(JSON.stringify({ genres: [7] }))
    for (const servicesResponse of [
      () => new Promise<Response>(() => {}),
      () => errorResponse(500, 'サービス一覧に失敗'),
    ]) {
      stubApi({
        ...programsRoutes,
        ...programRoutes([first]),
        'POST /api/programs/search': searchRoute(() => [match]),
        'GET /api/sites/default/services': servicesResponse,
      })
      const view = renderPage(`/programs?service=3273601024&cond=${cond}`)
      await screen.findByText('1 件一致')
      expect(screen.getAllByTestId('day-match-count')[0]).toHaveTextContent('1件')
      view.unmount()
    }
  })

  it('リストでは条件検索が成功した後にだけ非一致番組を隠す', async () => {
    const animeFromApi = { ...program(109801, 1024, 1, '一致するアニメ'), genres: [7] }
    const animeOmittedByApi = { ...program(109802, 1032, 1, '一致しないアニメ', 32737), genres: [7] }
    const match: ProgramSearchMatch = {
      site: 'default',
      programId: animeFromApi.programId,
      networkId: animeFromApi.networkId,
      serviceId: animeFromApi.serviceId,
      startAt: animeFromApi.startAt,
      durationMs: animeFromApi.durationMs,
      name: animeFromApi.name,
      isFree: true,
    }
    stubApi({
      ...programsRoutes,
      ...programRoutes([animeFromApi, animeOmittedByApi]),
      'POST /api/programs/search': searchRoute(() => [match]),
    })
    renderPage(`/programs?cond=${encodeURIComponent(JSON.stringify({ genres: [7] }))}`)

    expect(await screen.findByText('一致するアニメ')).toBeInTheDocument()
    await screen.findByText('1 件一致')
    expect(screen.queryByText('一致しないアニメ')).not.toBeInTheDocument()
  })

  it('一致番組が後の時間窓にあるとき、空の条件窓から手動で進める', async () => {
    const first = { ...soon, genres: [7] }
    const second = { ...alsoSoon, genres: [7] }
    const laterMatch = { ...program(109804, 1024, 8, '後の時間窓にある一致番組'), genres: [7] }
    const match: ProgramSearchMatch = {
      site: 'default',
      programId: laterMatch.programId,
      networkId: laterMatch.networkId,
      serviceId: laterMatch.serviceId,
      startAt: laterMatch.startAt,
      durationMs: laterMatch.durationMs,
      name: laterMatch.name,
      isFree: true,
    }
    stubApi({
      ...programsRoutes,
      ...programRoutes([first, second, laterMatch]),
      'POST /api/programs/search': searchRoute(() => [match]),
    })
    renderPage(`/programs?cond=${encodeURIComponent(JSON.stringify({ genres: [7] }))}`)

    expect(
      await screen.findByText('この時間帯に条件に一致する番組がありません'),
    ).toBeInTheDocument()
    expect(screen.queryByTestId('program-list-sentinel')).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: '次の時間帯を見る' }))
    expect(await screen.findByText(laterMatch.name)).toBeInTheDocument()
  })

  it('番組リストの録画中番組から対応する録画詳細を開ける', async () => {
    const { calls } = stubApi({
      ...programsRoutes,
      ...programRoutes([airingSoon]),
    })
    renderPage()

    const row = await screen.findByTestId('program-row')
    const link = await within(row).findByRole('link', { name: 'ニュース7の録画を開く' })
    expect(link).toHaveAttribute('href', '/recordings/42')
    expect(calls.some((call) => call.url.pathname === '/api/recordings')).toBe(false)
  })

  it('番組表の番組ダイアログからも対応する録画詳細を開ける', async () => {
    stubApi({
      ...programsRoutes,
      ...programRoutes([airingSoon]),
    })
    stubMatchMedia(true)
    renderPage('/programs?view=grid')

    await screen.findByTestId('program-grid')
    const cell = document.querySelector(`[data-program-id="${airingSoon.programId}"]`)
    await userEvent.click(cell as HTMLElement)

    const dialog = await screen.findByRole('dialog', { name: airingSoon.name })
    const link = await within(dialog).findByRole('link', { name: 'ニュース7の録画を開く' })
    expect(link).toHaveAttribute('href', '/recordings/42')
  })

  it('予約一覧から重なり警告を導出し、番組別 overlaps API を取得しない', async () => {
    const { calls } = stubApi({
      ...programsRoutes,
      'GET /api/reservations': [
        reservation(soon.programId, 'ニュース7'),
        reservation(alsoSoon.programId, '手話ニュース'),
      ],
    })
    const { queryClient } = renderPage()

    await reservationsSettled(queryClient)
    const reservedRow = screen
      .getAllByTestId('program-row')
      .find((row) => within(row).queryByText('ニュース7'))
    expect(reservedRow).toBeDefined()
    if (!reservedRow) throw new Error('予約済みのニュース7行が見つからない')
    expect(within(reservedRow).getByRole('button', { name: '取消' })).toBeInTheDocument()
    expect(
      within(reservedRow).getByText(/同じ時間帯に1件の予約があります（.*手話ニュース/),
    ).toBeInTheDocument()

    expect(calls.filter((call) => call.url.pathname.endsWith('/overlaps'))).toHaveLength(0)
  })

  it('取消後は reservations の invalidate によって重なり警告も更新される', async () => {
    const reservations = [reservation(alsoSoon.programId, '手話ニュース')]
    const { calls } = stubApi({
      ...programsRoutes,
      'GET /api/reservations': reservations,
      'PUT /api/sites/default/programs/:programId/intent': () => {
        reservations.length = 0
      },
    })
    const { queryClient } = renderPage()

    await reservationsSettled(queryClient)
    expect(screen.getByText(/同じ時間帯に1件の予約があります（.*手話ニュース/)).toBeInTheDocument()

    await userEvent.click(await screen.findByRole('button', { name: '取消' }))
    await screen.findByText('予約を取消しました')

    await waitFor(() => {
      expect(screen.queryByText(/同じ時間帯に1件の予約があります/)).not.toBeInTheDocument()
    })
    expect(calls.filter((call) => call.url.pathname.endsWith('/overlaps'))).toHaveLength(0)
  })

  it('予約一覧が未取得の間は重なり警告を出さない', async () => {
    // 未取得と重なり 0 件は同じ「描かない」に潰すため、`overlapsFor` は
    // 区別しない（docs/frontend/programs.md）。ここで固定したいのは実際に
    // 保証していること --- 未取得の間は（後で重なりが分かるとしても）
    // 警告を描かない、という 1 点。
    let resolveReservations!: (body: Reservation[]) => void
    const pending = new Promise<Reservation[]>((resolve) => {
      resolveReservations = resolve
    })
    let reservationCalls = 0
    stubApi({
      ...programsRoutes,
      'GET /api/reservations': () => (++reservationCalls === 1 ? pending : []),
    })
    renderPage()

    // 番組は表示されるが、予約一覧の解決前（=クエリが確定していない状態）
    // であることをバナーで確認してから、警告が無いことを見る --- クエリが
    // 解決する前にアサーションが走って空虚に通るのを避けるため
    // （CLAUDE.md「非同期の空虚な成功に注意する」）。
    await screen.findByText('ニュース7')
    expect(screen.getByText('予約状態を確認中…')).toBeInTheDocument()
    expect(screen.queryByText(/同じ時間帯に.*件の予約があります/)).not.toBeInTheDocument()

    resolveReservations([reservation(alsoSoon.programId, '手話ニュース')])

    // 予約一覧が届けば、同じ画面のまま警告が現れる（未取得を恒久的に
    // 「描かない」へ倒したわけではないことの確認）。
    expect(
      await screen.findByText(/同じ時間帯に1件の予約があります（.*手話ニュース/),
    ).toBeInTheDocument()
  })

  it('予約一覧の取得に失敗すると状態を知らせ、再試行まで未予約行を操作できない', async () => {
    let reservationCalls = 0
    const { calls } = stubApi({
      ...programsRoutes,
      'GET /api/reservations': () =>
        ++reservationCalls === 1 ? errorResponse(500, 'reservations unavailable') : [],
    })
    renderPage()

    expect(await screen.findByText('予約状態の取得に失敗しました')).toBeInTheDocument()
    const reserveButtons = await screen.findAllByRole('button', { name: '予約' })
    const reserveButton = reserveButtons[0]!
    expect(reserveButton).toBeDisabled()

    await userEvent.click(reserveButton)
    expect(
      calls.filter((call) => call.url.pathname.endsWith('/intent') && call.method === 'PUT'),
    ).toHaveLength(0)

    await userEvent.click(screen.getByRole('button', { name: '再試行' }))
    await waitFor(() =>
      expect(screen.queryByText('予約状態の取得に失敗しました')).not.toBeInTheDocument(),
    )
    await userEvent.click((await screen.findAllByRole('button', { name: '予約' }))[0]!)
    await waitFor(() => {
      expect(
        calls.some((call) => call.url.pathname.endsWith('/intent') && call.method === 'PUT'),
      ).toBe(true)
    })
  })

  it('/api/sites の失敗を永久スケルトンにせず、再試行で一覧を復旧する', async () => {
    let sitesCalls = 0
    stubApi({
      ...programsRoutes,
      'GET /api/sites': () =>
        ++sitesCalls === 1 ? errorResponse(500, 'registry down') : ['default'],
    })
    renderPage()

    expect(await screen.findByText('番組の取得に失敗しました')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: '再試行' }))
    expect(await screen.findByText('ニュース7')).toBeInTheDocument()
    expect(sitesCalls).toBeGreaterThanOrEqual(2)
  })

  it('/api/sites が空配列に解決したとき永久スケルトンにせず説明を出す（レビュー指摘）', async () => {
    // `enabled: sites.length > 0` でクエリが無効化されたまま `isPending: true`
    // が続くので、`isError` に畳まないと ListSkeleton が永久に出続ける
    // （旧 site-gate.tsx が持っていた「空配列を弾く」分岐の再発）。
    stubApi({ ...programsRoutes, 'GET /api/sites': [] })
    renderPage()

    expect(await screen.findByText('番組の取得に失敗しました')).toBeInTheDocument()
    expect(screen.queryByText('ニュース7')).not.toBeInTheDocument()
  })

  it('グリッドの再試行は services の失敗も取り直す', async () => {
    let serviceCalls = 0
    stubApi({
      ...programsRoutes,
      'GET /api/sites/default/services': () =>
        ++serviceCalls === 1 ? errorResponse(500, 'services down') : services,
    })
    stubMatchMedia(true)
    renderPage('/programs?view=grid')

    expect(await screen.findByText('番組の取得に失敗しました')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: '再試行' }))
    expect(await screen.findByTestId('program-grid')).toBeInTheDocument()
    expect(serviceCalls).toBeGreaterThanOrEqual(2)
  })

  it('lg 未満ではグリッドを出さず、切り替えも見せない', async () => {
    stubApi(programsRoutes)
    stubMatchMedia(false)
    renderPage()

    // リストが出揃うまで待つ。待たずに不在を確認すると、クエリが解決する前の
    // 「まだ何も無い」状態を見て通ってしまう
    expect(await screen.findByText('ニュース7')).toBeInTheDocument()
    expect(screen.queryByTestId('program-grid')).not.toBeInTheDocument()
    expect(screen.queryByRole('group', { name: '表示形式' })).not.toBeInTheDocument()
  })

  it('localStorage に保存済みの表示形式（grid）を、URL に view が無い素の /programs で復元する', async () => {
    localStorage.setItem(viewKey, 'grid')
    stubApi(programsRoutes)
    stubMatchMedia(true)
    renderPage()

    // 初回フレームがリストで一瞬描かれないかは jsdom の act 内 effect flush では
    // 観測できない（RTL の render は commit 後の状態しか見せない）。ここで見て
    // いるのは「保存値からグリッドへ最終的に復元される」ことだけで、初回フレーム
    // のちらつき有無は E2E の担当にする。
    expect(await screen.findByTestId('program-grid')).toBeInTheDocument()
  })

  it('リストを選んだ後にナビの /programs へ戻っても保存値どおりリストのまま', async () => {
    localStorage.setItem(viewKey, 'grid')
    stubApi(programsRoutes)
    stubMatchMedia(true)
    const { router } = renderPage()

    expect(await screen.findByTestId('program-grid')).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'リスト' }))
    await waitFor(() => expect(screen.queryByTestId('program-grid')).not.toBeInTheDocument())
    expect(localStorage.getItem(viewKey)).toBe('list')

    // app-shell.tsx の nav item は `{ to: '/programs' }`（search 無し）なので
    // URL から view が消える。localStorage は list なのでリストのままであるべき。
    await act(async () => {
      await router.navigate({ to: '/programs', search: {} })
    })

    expect(screen.queryByTestId('program-grid')).not.toBeInTheDocument()
  })

  it('URL の view=list は保存済みの番組表より優先される', async () => {
    localStorage.setItem(viewKey, 'grid')
    stubApi(programsRoutes)
    stubMatchMedia(true)
    renderPage('/programs?view=list')

    expect(await screen.findByText('ニュース7')).toBeInTheDocument()
    expect(screen.queryByTestId('program-grid')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'リスト' })).toHaveAttribute('aria-pressed', 'true')
  })

  it('lg 以上では切り替えが出て、番組表を選ぶとグリッドになる', async () => {
    stubApi(programsRoutes)
    stubMatchMedia(true)
    renderPage()

    expect(await screen.findByText('ニュース7')).toBeInTheDocument()
    expect(screen.getByRole('group', { name: '表示形式' })).toBeInTheDocument()
    expect(screen.queryByTestId('program-grid')).not.toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: '番組表' }))

    expect(await screen.findByTestId('program-grid')).toBeInTheDocument()
    expect(localStorage.getItem(viewKey)).toBe('grid')
    // リスト側の「予約」ボタン（行右端）は消える
    expect(screen.queryByRole('button', { name: 'さらに読み込む' })).not.toBeInTheDocument()
  })

  it('グリッドの時間軸を 3 段階で拡大し、セルの高さも同じ倍率になる', async () => {
    stubApi(programsRoutes)
    stubMatchMedia(true)
    renderPage('/programs?view=grid')

    await screen.findByTestId('program-grid')
    const scaleGroup = screen.getByRole('group', { name: '時間軸の縮尺' })
    expect(within(scaleGroup).getByRole('button', { name: '120 px/時' })).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    const cell = document.querySelector(`[data-testid="program-grid-cell"][data-program-id="${soon.programId}"]`)
    expect(cell).toHaveStyle({ height: '120px' })

    await userEvent.click(within(scaleGroup).getByRole('button', { name: '240 px/時' }))
    await waitFor(() => expect(cell).toHaveStyle({ height: '240px' }))
    expect(localStorage.getItem(gridScaleKey)).toBe('240')
    expect(within(scaleGroup).getByRole('button', { name: '240 px/時' })).toHaveAttribute(
      'aria-pressed',
      'true',
    )

    await userEvent.click(within(scaleGroup).getByRole('button', { name: '480 px/時' }))
    await waitFor(() => expect(cell).toHaveStyle({ height: '480px' }))
  })

  it('保存済みの時間軸の縮尺をグリッドの初期値として復元する', async () => {
    localStorage.setItem(gridScaleKey, '480')
    stubApi(programsRoutes)
    stubMatchMedia(true)
    renderPage('/programs?view=grid')

    await screen.findByTestId('program-grid')
    const scaleGroup = screen.getByRole('group', { name: '時間軸の縮尺' })
    expect(within(scaleGroup).getByRole('button', { name: '480 px/時' })).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    const cell = document.querySelector(`[data-testid="program-grid-cell"][data-program-id="${soon.programId}"]`)
    expect(cell).toHaveStyle({ height: '480px' })
  })

  it('ジャンル凡例はグリッドだけに出て、リストへ戻すと消える', async () => {
    stubApi(programsRoutes)
    stubMatchMedia(true)
    renderPage()

    expect(await screen.findByText('ニュース7')).toBeInTheDocument()
    expect(screen.queryByRole('list', { name: 'ジャンル凡例' })).not.toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: '番組表' }))

    const legend = await screen.findByRole('list', { name: 'ジャンル凡例' })
    expect(within(legend).getAllByRole('listitem')).toHaveLength(12)
    expect(within(legend).getByText('ニュース・報道')).toBeInTheDocument()
    expect(within(legend).getByText('福祉')).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'リスト' }))

    expect(screen.queryByRole('list', { name: 'ジャンル凡例' })).not.toBeInTheDocument()
  })

  it('番組表を選んだあとに画面が狭くなるとリストへ戻る', async () => {
    stubApi(programsRoutes)
    const media = stubMatchMedia(true)
    renderPage()

    expect(await screen.findByText('ニュース7')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: '番組表' }))
    expect(await screen.findByTestId('program-grid')).toBeInTheDocument()

    // モバイル幅ではグリッドを出さない（docs/frontend.md の決定）。
    // 画面幅で view を捨てないので、広げれば番組表に戻る
    media.set(false)
    expect(screen.queryByTestId('program-grid')).not.toBeInTheDocument()
    expect(await screen.findByRole('button', { name: 'さらに読み込む' })).toBeInTheDocument()
    expect(screen.queryByRole('group', { name: '表示形式' })).not.toBeInTheDocument()

    media.set(true)
    expect(await screen.findByTestId('program-grid')).toBeInTheDocument()
  })

  it('グリッドは 24 時間ぶんを 1 回で取る（リストの窓では見えない番組が出る）', async () => {
    stubApi(programsRoutes)
    stubMatchMedia(true)
    renderPage()

    // リストの最初の窓は 6 時間なので 8 時間後の番組は出ない
    expect(await screen.findByText('ニュース7')).toBeInTheDocument()
    expect(screen.queryByText('深夜ドラマ')).not.toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: '番組表' }))

    await screen.findByTestId('program-grid')
    expect(screen.getByText('深夜ドラマ')).toBeInTheDocument()
  })

  it('日付・サービスの選択は表示形式を切り替えても保持される', async () => {
    stubApi(programsRoutes)
    stubMatchMedia(true)
    renderPage()

    expect(await screen.findByText('ニュース7')).toBeInTheDocument()
    // サービスの選択はポップオーバーの中。開いてから選ぶ
    await userEvent.click(screen.getByRole('button', { name: 'チャンネル: すべて' }))
    const dialog = await screen.findByRole('dialog', { name: 'チャンネル' })
    await userEvent.click(within(dialog).getByRole('checkbox', { name: 'すべて' }))
    await userEvent.click(within(dialog).getByText('NHKEテレ'))
    // 項目を押しただけでは閉じない。Esc で閉じる
    await userEvent.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())

    // トリガーに現在値が出ていることで選択を確認する（閉じた状態でも現在値が
    // 読めることそのものが単一選択のときからの主目的）
    expect(screen.getByRole('button', { name: 'チャンネル: NHKEテレ' })).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: '番組表' }))
    await screen.findByTestId('program-grid')

    // トリガーの選択が残っている
    expect(screen.getByRole('button', { name: 'チャンネル: NHKEテレ' })).toBeInTheDocument()
    // 選択はサーバーへの問い合わせ（`serviceId`）を経てグリッドの列にも効く。
    // 実際に `serviceId` が付くことの確認は別テスト
    // 「チャンネルを選ぶと API に serviceId が付く」の役目
    await waitFor(() => {
      const columns = screen.getAllByTestId('program-grid-column')
      expect(columns).toHaveLength(1)
      expect(columns[0]).toHaveAttribute('data-service-id', '1032')
    })
    // 絞り込んだサービスの番組だけが出る
    expect(screen.getByText('手話ニュース')).toBeInTheDocument()
    expect(screen.queryByText('ニュース7')).not.toBeInTheDocument()
  })

  it('予約状態がリストとグリッドで一致する', async () => {
    stubApi({
      ...programsRoutes,
      'GET /api/reservations': [reservation(soon.programId, 'ニュース7')],
    })
    stubMatchMedia(true)
    renderPage()

    // リストでは行右端が「取消」になる
    expect(await screen.findByRole('button', { name: '取消' })).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: '番組表' }))
    await screen.findByTestId('program-grid')

    const reserved = document.querySelector(`[data-program-id="${soon.programId}"]`)
    const notReserved = document.querySelector(`[data-program-id="${later.programId}"]`)
    expect(reserved).toHaveAttribute('data-reserved', 'true')
    expect(notReserved).not.toHaveAttribute('data-reserved')
  })

  it('予約行が消えた skip 意図を番組リストから解除できる', async () => {
    const skipped = { ...soon, name: 'スキップ中の番組', intent: 'skip' as const }
    const { calls } = stubApi({
      ...programsRoutes,
      ...programRoutes([skipped]),
    })
    const { queryClient } = renderPage()

    await reservationsSettled(queryClient)
    const row = (await screen.findAllByTestId('program-row')).find((candidate) =>
      within(candidate).queryByText(skipped.name),
    )
    expect(row).toBeDefined()
    if (!row) throw new Error('スキップ中の番組行が見つからない')
    expect(within(row).getByTestId('program-skip-intent-badge')).toHaveTextContent('スキップ中')

    await userEvent.click(within(row).getByRole('button', { name: '解除' }))
    await waitFor(() => {
      expect(
        calls.some((call) => {
          return (
            call.url.pathname === `/api/sites/default/programs/${skipped.programId}/intent` &&
            call.method === 'DELETE'
          )
        }),
      ).toBe(true)
    })
  })

  it('グリッドでも予約状態が不明なら予約ボタンを押せない', async () => {
    // レビュー指摘: `ProgramGridView` の選択済み番組行（`ProgramRow`）が
    // `actions.reservationStateUnknown` を渡していないと、この行だけボタンの
    // 既定値（false）で描かれ、予約状態不明でも PUT .../intent が飛ぶ
    // （issue #710 の穴の再発防止）。
    let reservationCalls = 0
    const { calls } = stubApi({
      ...programsRoutes,
      'GET /api/reservations': () =>
        ++reservationCalls === 1 ? errorResponse(500, 'reservations unavailable') : [],
    })
    stubMatchMedia(true)
    renderPage('/programs?view=grid')

    expect(await screen.findByText('予約状態の取得に失敗しました')).toBeInTheDocument()
    await screen.findByTestId('program-grid')
    const cell = document.querySelector(`[data-program-id="${soon.programId}"]`)
    await userEvent.click(cell as HTMLElement)
    const button = await screen.findByRole('button', { name: '予約' })
    expect(button).toBeDisabled()

    await userEvent.click(button)
    expect(
      calls.filter((call) => call.url.pathname.endsWith('/intent') && call.method === 'PUT'),
    ).toHaveLength(0)
  })

  it('初回取得後の再取得が失敗しても、予約ボタンは押せる（古いが既知の値を使う）', async () => {
    // TanStack Query v5 は初回成功後の再取得失敗でも直前の data を保持する。
    // `isPending || isError` で止めていた旧実装だと、この 1 回の再取得失敗で
    // 全行の予約が止まっていた（レビュー指摘）。
    let reservationCalls = 0
    const { calls } = stubApi({
      ...programsRoutes,
      'GET /api/reservations': () =>
        ++reservationCalls === 2 ? errorResponse(500, 'reservations unavailable') : [],
    })
    const { queryClient } = renderPage()

    const reserveButtonBefore = (await screen.findAllByRole('button', { name: '予約' }))[0]!
    expect(reserveButtonBefore).not.toBeDisabled()

    // 2 回目の /api/reservations（再取得）を失敗させる
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: ['/api/reservations'] })
    })
    expect(await screen.findByText('予約状態の取得に失敗しました')).toBeInTheDocument()

    // 失敗バナーは出るが、古い（1 回目の成功）データが残っているのでボタンは押せる
    const reserveButtonAfter = (await screen.findAllByRole('button', { name: '予約' }))[0]!
    expect(reserveButtonAfter).not.toBeDisabled()

    await userEvent.click(reserveButtonAfter)
    await waitFor(() => {
      expect(
        calls.some((call) => call.url.pathname.endsWith('/intent') && call.method === 'PUT'),
      ).toBe(true)
    })
  })

  it('別サイトにしか予約が無い番組は「予約済み」にならない（issue #324）', async () => {
    // 現在サイト（default）には予約が無く、同じ programId の予約は別サイト
    // （other）にだけある。programId は放送イベントから決まるので 2 サイトで
    // 一致するが、別サイトの予約を現在サイトの番組表に重ねてはいけない。
    stubApi({
      ...programsRoutes,
      'GET /api/reservations': [reservation(soon.programId, 'ニュース7', 'other')],
    })
    stubMatchMedia(false)
    const { queryClient } = renderPage()
    await reservationsSettled(queryClient)

    // 現在サイトの予約は無いので「予約」ボタンのまま（「取消」にならない）
    expect((await screen.findAllByRole('button', { name: '予約' })).length).toBeGreaterThan(0)
    expect(screen.queryByRole('button', { name: '取消' })).not.toBeInTheDocument()
  })

  it('グリッドのセルを押すと、リスト chrome の無い予約パネルから予約できる', async () => {
    const { calls } = stubApi(programsRoutes)
    stubMatchMedia(true)
    renderPage()

    expect(await screen.findByText('ニュース7')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: '番組表' }))
    await screen.findByTestId('program-grid')

    // グリッドには予約ボタンが無い（セルの高さは放送時間なので操作は置かない）
    expect(screen.queryByRole('button', { name: '予約' })).not.toBeInTheDocument()

    const cell = document.querySelector(`[data-program-id="${soon.programId}"]`)
    await userEvent.click(cell as HTMLElement)

    const dialog = await screen.findByRole('dialog', { name: soon.name })
    expect(cell).toHaveAttribute('aria-pressed', 'true')
    // ダイアログは ProgramRow をマウントせず、折りたたみトグルも持たない。
    expect(within(dialog).queryByTestId('program-row')).not.toBeInTheDocument()
    expect(within(dialog).queryByRole('button', { expanded: true })).not.toBeInTheDocument()
    expect(within(dialog).getByRole('heading', { name: soon.name })).toBeInTheDocument()
    expect(within(dialog).getByTestId('program-dialog-actions')).toBeInTheDocument()
    expect(within(dialog).getByText('エンコードプロファイル')).toBeInTheDocument()

    const reserveButton = within(dialog).getByRole('button', { name: '予約' })
    expect(reserveButton).toBeInTheDocument()

    await userEvent.click(reserveButton)
    await waitFor(() => {
      expect(
        calls.some((call) => call.url.pathname.endsWith('/intent') && call.method === 'PUT'),
      ).toBe(true)
    })
  })

  it('モーダルを Escape で閉じると、クリック元のセルへフォーカスを戻す', async () => {
    stubApi(programsRoutes)
    stubMatchMedia(true)
    renderPage('/programs?view=grid')

    await screen.findByTestId('program-grid')
    const cell = document.querySelector<HTMLElement>(`[data-program-id="${soon.programId}"]`)
    if (!cell) throw new Error('選択対象のセルが見つからない')
    await userEvent.click(cell)
    expect(await screen.findByRole('dialog', { name: soon.name })).toBeInTheDocument()

    await userEvent.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog', { name: soon.name })).not.toBeInTheDocument())
    expect(document.activeElement).toBe(cell)
    expect(cell).toHaveAttribute('aria-pressed', 'false')
  })

  it('モーダルの overlay をクリックすると閉じる', async () => {
    stubApi(programsRoutes)
    stubMatchMedia(true)
    renderPage('/programs?view=grid')

    await screen.findByTestId('program-grid')
    const cell = document.querySelector<HTMLElement>(`[data-program-id="${soon.programId}"]`)
    if (!cell) throw new Error('選択対象のセルが見つからない')
    await userEvent.click(cell)
    expect(await screen.findByRole('dialog', { name: soon.name })).toBeInTheDocument()

    const overlay = document.querySelector('[data-slot="dialog-overlay"]')
    if (!overlay) throw new Error('Dialog overlay が見つからない')
    await userEvent.click(overlay)
    await waitFor(() => expect(screen.queryByRole('dialog', { name: soon.name })).not.toBeInTheDocument())
  })

  it('選択中の番組が一覧から消えて戻ってきても、モーダルは再度開かない（レビュー指摘）', async () => {
    // `open` は `programs.find(...)` からの導出。選択中の番組が一時的に
    // 一覧から消える（背景の invalidate が欠けた一覧を返す等）と、ダイアログは
    // `onOpenChange` を発火せずただ閉じるだけなので `selectedProgramId` が
    // 古いまま残る。番組が一覧へ戻ってきたときに、そのままではモーダルが
    // 勝手に再オープンしてフォーカスを閉じ込めてしまう。
    stubApi({
      ...programsRoutes,
      ...programRoutes(allPrograms, (callIndex) =>
        callIndex === 2 ? allPrograms.filter((p) => p.programId !== soon.programId) : undefined,
      ),
    })
    stubMatchMedia(true)
    const { queryClient } = renderPage('/programs?view=grid')

    await screen.findByTestId('program-grid')
    const cell = document.querySelector<HTMLElement>(`[data-program-id="${soon.programId}"]`)
    if (!cell) throw new Error('選択対象のセルが見つからない')
    await userEvent.click(cell)
    expect(await screen.findByRole('dialog', { name: soon.name })).toBeInTheDocument()

    // 1 回目の invalidate: 選択中の番組が一覧から消える
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: [programsQueryKeyPrefix] })
    })
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    // 番組が消えると、そのセルもグリッドから消える。
    await waitFor(() =>
      expect(document.querySelector(`[data-program-id="${soon.programId}"]`)).toBeNull(),
    )

    // 2 回目の invalidate: 番組が一覧へ戻る。「fetch が発行された」のような
    // 間接シグナルで判定すると、復帰前にアサートが走って通ってしまう
    // 空虚な成功になりうる（CLAUDE.md のテスト規律）。セルが実際に DOM へ
    // 戻ってきたこと自体を陽性のシグナルとして待ってから判定する。
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: [programsQueryKeyPrefix] })
    })
    await waitFor(() =>
      expect(document.querySelector(`[data-program-id="${soon.programId}"]`)).not.toBeNull(),
    )
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('グリッド表示で選んだ番組にも、予約一覧から導出した重なり警告が出る', async () => {
    // 修正前はグリッド側（`ProgramGridView` の選択行）だけが `overlaps` prop を
    // 渡し忘れても検出できなかった（リスト表示のテストしかなかった）。
    // リスト側のテスト（「予約一覧から重なり警告を導出し…」）と同じ組み合わせ
    // （soon と alsoSoon の両方が予約済みの状態で soon を選択）をグリッド経由で確認する。
    stubApi({
      ...programsRoutes,
      'GET /api/reservations': [
        reservation(soon.programId, 'ニュース7'),
        reservation(alsoSoon.programId, '手話ニュース'),
      ],
    })
    stubMatchMedia(true)
    renderPage()

    expect(await screen.findByText('ニュース7')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: '番組表' }))
    await screen.findByTestId('program-grid')

    const cell = document.querySelector(`[data-program-id="${soon.programId}"]`)
    await userEvent.click(cell as HTMLElement)

    const dialog = await screen.findByRole('dialog', { name: soon.name })
    expect(within(dialog).getByRole('button', { name: '取消' })).toBeInTheDocument()
    expect(
      within(dialog).getByText(/同じ時間帯に1件の予約があります（.*手話ニュース/),
    ).toBeInTheDocument()
  })
})

describe('ProgramsPage の容量超過の帯', () => {
  /** showGrid にしてグリッドが出るまで待つ。 */
  async function openGrid() {
    expect(await screen.findByText('ニュース7')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: '番組表' }))
    await screen.findByTestId('program-grid')
  }

  it('超過区間を同時刻の番組セルと同じ位置に描く', async () => {
    // 1 時間後から 2 時間後（同じ時間帯に soon / alsoSoon がある）
    stubApi({
      ...programsRoutes,
      'GET /api/capacity/overages': [overage(1, 2)],
    })
    stubMatchMedia(true)
    renderPage()
    await openGrid()

    const band = await screen.findByTestId('capacity-band')
    const cell = document.querySelector<HTMLElement>(`[data-program-id="${soon.programId}"]`)
    // 帯とセルが同じ spanToPx を通っていることの唯一の観測可能な帰結
    expect(band.style.top).toBe(cell?.style.top)
    expect(band.style.height).toBe(cell?.style.height)
    // 不足本数と詰まった種別まで出す（時間軸列の短い形。全文は sr-only 側）
    expect(screen.getByText('BS-1')).toBeInTheDocument()
  })

  it('表示中の列に存在しない site の超過区間は別 site の列へ描かない', async () => {
    stubApi({
      ...programsRoutes,
      'GET /api/capacity/overages': [overage(1, 2, { site: 'other' })],
    })
    stubMatchMedia(true)
    const { queryClient } = renderPage()
    await openGrid()
    await overagesSettled(queryClient)

    expect(screen.queryByTestId('capacity-band')).not.toBeInTheDocument()
  })

  it('超過区間が無ければ帯を出さない（沈黙を肯定にしない）', async () => {
    stubApi(programsRoutes)
    stubMatchMedia(true)
    const { queryClient } = renderPage()
    await openGrid()
    await overagesSettled(queryClient)

    expect(screen.queryByTestId('capacity-band')).not.toBeInTheDocument()
    // 「収まります」「競合なし」に相当する肯定的な表示は出さない
    expect(screen.queryByText(/チューナー/)).toBeNull()
  })

  it('グリッドの窓と同じ範囲を問い合わせる', async () => {
    const { calls } = stubApi({
      ...programsRoutes,
      'GET /api/capacity/overages': [overage(1, 2)],
    })
    stubMatchMedia(true)
    const { queryClient } = renderPage()
    await openGrid()
    await overagesSettled(queryClient)

    const asked = calls
      .map((call) => call.url)
      .filter((url) => url.pathname === '/api/capacity/overages')
    // 軸の外の区間を持っていても帯にできないので、窓は軸と一致させる
    expect(asked.at(-1)?.searchParams.get('start')).toBe(new Date(origin).toISOString())
    expect(asked.at(-1)?.searchParams.get('end')).toBe(
      new Date(origin + 24 * 3_600_000).toISOString(),
    )
  })

  it('購読者 0 の間に時間が経ってから開いても、古い時刻の窓を要求しない', async () => {
    const { calls } = stubApi(programsRoutes)
    stubMatchMedia(true)
    vi.setSystemTime(origin - 2 * 3_600_000)
    const first = renderPage('/programs?view=grid')
    await screen.findByTestId('program-grid')
    first.unmount()

    // 時計の購読者がいない画面に 2 時間いてから、番組表を開き直す。
    vi.setSystemTime(origin)
    // ここまでの記録を捨てる（以前の `fetchMock.mockClear()` と同じ）
    calls.splice(0)
    renderPage('/programs?view=grid')
    await screen.findByTestId('program-grid')

    const windowsOf = (pathname: string) =>
      calls
        .map((call) => call.url)
        .filter((url) => url.pathname === pathname)
        .map((url) => `${url.searchParams.get('start')}|${url.searchParams.get('end')}`)
    const freshWindow = `${new Date(origin).toISOString()}|${new Date(origin + 24 * 3_600_000).toISOString()}`
    await waitFor(() => expect(windowsOf('/api/capacity/overages')).not.toHaveLength(0))
    expect(windowsOf('/api/sites/default/programs')).toEqual([freshWindow])
    expect(windowsOf('/api/capacity/overages')).toEqual([freshWindow])
  })

  it('正時後の再取得中も番組・超過帯を保ち、現在時刻で表示を更新する', async () => {
    const nextOrigin = origin + 3_600_000
    const nextOriginISO = new Date(nextOrigin).toISOString()
    const midnightOrigin = new Date(nextOrigin)
    midnightOrigin.setDate(midnightOrigin.getDate() + 1)
    midnightOrigin.setHours(0, 0, 0, 0)
    const midnightOriginISO = midnightOrigin.toISOString()
    const boundaryProgram = programAtAbsolute(
      9001,
      1024,
      nextOrigin - 15 * 60_000,
      '境界後の番組',
    )
    boundaryProgram.endAt = new Date(nextOrigin + 15 * 60_000).toISOString()
    boundaryProgram.durationMs = 30 * 60_000
    const currentOverage = {
      site: 'default',
      startAt: new Date(nextOrigin + 2.5 * 3_600_000).toISOString(),
      endAt: new Date(nextOrigin + 3.5 * 3_600_000).toISOString(),
      shortfall: 1,
      jammedTypes: ['BS'] as CapacityOverage['jammedTypes'],
    }
    const pendingPrograms = deferred<ProgramListItem[]>()
    const pendingOverages = deferred<CapacityOverage[]>()
    const pendingMidnightPrograms = deferred<ProgramListItem[]>()
    const pendingMidnightOverages = deferred<CapacityOverage[]>()
    let programsPending = false
    let overagesPending = false
    let midnightProgramsPending = false
    let midnightOveragesPending = false
    const boundary = programRoutes([boundaryProgram])
    stubApi({
      ...programsRoutes,
      ...boundary,
      'GET /api/sites/default/programs': (req) => {
        const start = req.url.searchParams.get('start')
        if (start === midnightOriginISO) {
          midnightProgramsPending = true
          return pendingMidnightPrograms.promise
        }
        if (start === nextOriginISO) {
          programsPending = true
          return pendingPrograms.promise
        }
        return boundary['GET /api/sites/default/programs'](req)
      },
      'GET /api/capacity/overages': (req) => {
        const start = req.url.searchParams.get('start')
        if (start === midnightOriginISO) {
          midnightOveragesPending = true
          return pendingMidnightOverages.promise
        }
        if (start === nextOriginISO) {
          overagesPending = true
          return pendingOverages.promise
        }
        return [currentOverage]
      },
    })

    stubMatchMedia(true)
    vi.setSystemTime(origin)
    const { queryClient } = renderPage('/programs?view=grid')
    try {
      await screen.findByTestId('program-grid')
      await waitFor(() => {
        const initialOverageQuery = queryClient
          .getQueryCache()
          .findAll({ queryKey: ['/api/capacity/overages'] })
          .find(
            (query) =>
              (query.queryKey[1] as { start?: string } | undefined)?.start ===
              new Date(origin).toISOString(),
          )
        expect(initialOverageQuery?.state.status).toBe('success')
      })
      expect(screen.getByTestId('capacity-band')).toBeInTheDocument()

      // 操作や再取得を待たず、次の正時にページの取得窓とグリッド時計が進む。
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_600_000)
      })
      await waitFor(() => {
        expect(programsPending).toBe(true)
        expect(overagesPending).toBe(true)
      })
      // グリッドの現在線は 30 秒 clock で動き、ページの取得窓は次の正時まで固定される。
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20 * 60_000)
      })

      // placeholder 中は旧キーの絶対時刻データを新しい軸へ投影する。
      // 日付目盛りと現在時刻・放送終了判定は新しいレンダー時刻へ追従させる。
      expect(screen.getByTestId('program-grid')).toBeInTheDocument()
      expect(screen.queryByText('読み込み中')).not.toBeInTheDocument()
      expect(screen.getAllByTestId('program-grid-tick')[0]).toHaveTextContent('13:00')
      expect(screen.getByTestId('program-grid-now-line')).toBeInTheDocument()
      expect(screen.getByTestId('program-grid-now-time')).toHaveTextContent('13:20')
      const nowLineTop = Number.parseFloat(screen.getByTestId('program-grid-now-line').style.top)
      expect(nowLineTop).toBeGreaterThanOrEqual(40)
      expect(nowLineTop).toBeLessThan(42)
      expect(
        document.querySelector(
          `[data-testid="program-grid-cell"][data-program-id="${boundaryProgram.programId}"]`,
        ),
      ).toHaveAttribute('data-ended', 'true')
      expect(screen.getByTestId('capacity-band')).toBeInTheDocument()

      pendingPrograms.resolve([boundaryProgram])
      pendingOverages.resolve([currentOverage])
      await waitFor(() => {
        const gridQuery = queryClient
          .getQueryCache()
          .findAll({ queryKey: [programsQueryKeyPrefix, 'grid'] })
          .find((query) => query.queryKey[3] === nextOrigin)
        const overageQuery = queryClient
          .getQueryCache()
          .findAll({ queryKey: ['/api/capacity/overages'] })
          .find(
            (query) =>
              (query.queryKey[1] as { start?: string } | undefined)?.start === nextOriginISO,
          )
        expect(gridQuery?.state.status).toBe('success')
        expect(overageQuery?.state.status).toBe('success')
      })

      const dayGroup = screen.getByRole('group', { name: '日付' })
      const currentDay = dayGroup.querySelector('button[aria-current="date"]')
      expect(currentDay?.getAttribute('aria-label')).toMatch(/^8月14日\(金\)(?:,|$)/)

      // 次の暦日へ時計を進めても、ページは操作を待たず新しい窓を取得する。
      // setSystemTime は timer を発火しないので、共有グリッド時計の次 tick を進める。
      vi.setSystemTime(midnightOrigin.getTime() + 20 * 60_000)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000)
      })
      await waitFor(() => {
        expect(midnightProgramsPending).toBe(true)
        expect(midnightOveragesPending).toBe(true)
      })
      expect(screen.getByTestId('program-grid')).toBeInTheDocument()
      expect(screen.getAllByTestId('program-grid-tick')[0]).toHaveTextContent('00:00')
      expect(screen.getByTestId('program-grid-now-time')).toHaveTextContent('00:20')
      const midnightNowLineTop = Number.parseFloat(
        screen.getByTestId('program-grid-now-line').style.top,
      )
      expect(midnightNowLineTop).toBeGreaterThanOrEqual(40)
      expect(midnightNowLineTop).toBeLessThan(42)
      expect(
        dayGroup
          .querySelector('button[aria-current="date"]')
          ?.getAttribute('aria-label'),
      ).toMatch(/^8月15日\(土\)(?:,|$)/)

      pendingMidnightPrograms.resolve([])
      pendingMidnightOverages.resolve([])
      await waitFor(() => {
        const gridQuery = queryClient
          .getQueryCache()
          .findAll({ queryKey: [programsQueryKeyPrefix, 'grid'] })
          .find((query) => query.queryKey[3] === midnightOrigin.getTime())
        const overageQuery = queryClient
          .getQueryCache()
          .findAll({ queryKey: ['/api/capacity/overages'] })
          .find(
            (query) =>
              (query.queryKey[1] as { start?: string } | undefined)?.start === midnightOriginISO,
          )
        expect(gridQuery?.state.status).toBe('success')
        expect(overageQuery?.state.status).toBe('success')
      })
    } finally {
      pendingPrograms.resolve([boundaryProgram])
      pendingOverages.resolve([currentOverage])
      pendingMidnightPrograms.resolve([])
      pendingMidnightOverages.resolve([])
      vi.setSystemTime(pinnedNow)
    }
  })

  it('予約すると超過を取り直す（帯は予約集合からの導出値）', async () => {
    const { calls } = stubApi(programsRoutes)
    stubMatchMedia(true)
    const { queryClient } = renderPage()
    await openGrid()
    await waitFor(() => {
      const currentOverageQuery = queryClient
        .getQueryCache()
        .findAll({ queryKey: ['/api/capacity/overages'] })
        .find(
          (query) =>
            (query.queryKey[1] as { start?: string } | undefined)?.start ===
            new Date(origin).toISOString(),
        )
      expect(currentOverageQuery?.state.status).toBe('success')
    })

    const before = calls.filter((call) => call.url.pathname === '/api/capacity/overages').length

    const cell = document.querySelector(`[data-program-id="${soon.programId}"]`)
    await userEvent.click(cell as HTMLElement)
    await userEvent.click(await screen.findByRole('button', { name: '予約' }))

    // 取り直さないと「予約したのに不足が出ない / 消えない」状態が残る
    await waitFor(() => {
      const after = calls.filter((call) => call.url.pathname === '/api/capacity/overages').length
      expect(after).toBeGreaterThan(before)
    })
  })

  it('リストのままなら超過を問い合わせない（帯を描く場所がない）', async () => {
    const { calls } = stubApi({
      ...programsRoutes,
      'GET /api/capacity/overages': [overage(1, 2)],
    })
    stubMatchMedia(false)
    renderPage()

    expect(await screen.findByText('ニュース7')).toBeInTheDocument()
    await waitFor(() => expect(calls.length).toBeGreaterThan(0))

    const asked = calls
      .map((call) => call.url)
      .filter((url) => url.pathname === '/api/capacity/overages')
    expect(asked).toHaveLength(0)
  })
})

describe('ProgramsPage のリスト（回帰）', () => {
  it('日付の選択、チャンネル絞り込みのトリガー、続きの読み込みが出る', async () => {
    stubApi(programsRoutes)
    renderPage()

    expect(await screen.findByText('ニュース7')).toBeInTheDocument()
    // 「今」という別枠の選択肢は無い。今日のセルが aria-current="date" で
    // ハイライトされる（ジャンプ先・可視範囲ともに初期値は今日 = offset 0）
    const dayGroup = screen.getByRole('group', { name: '日付' })
    const dayButtons = within(dayGroup).getAllByRole('button')
    expect(dayButtons).toHaveLength(8)
    expect(dayButtons.filter((b) => b.getAttribute('aria-current') === 'date')).toHaveLength(1)
    expect(screen.getByRole('button', { name: 'チャンネル: すべて' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'さらに読み込む' })).toBeInTheDocument()
  })

  it('続きを読み込むと次の窓の番組が増える', async () => {
    stubApi(programsRoutes)
    renderPage()

    expect(await screen.findByText('ニュース7')).toBeInTheDocument()
    expect(screen.queryByText('深夜ドラマ')).not.toBeInTheDocument()

    // 6 時間窓を 2 回継ぎ足すと 8 時間後の番組に届く
    await userEvent.click(screen.getByRole('button', { name: 'さらに読み込む' }))
    await userEvent.click(await screen.findByRole('button', { name: 'さらに読み込む' }))

    expect(await screen.findByText('深夜ドラマ')).toBeInTheDocument()
  })

  it('日付の選択肢は横スクロールする容器に入っていない', async () => {
    stubApi(programsRoutes)
    renderPage()

    expect(await screen.findByText('ニュース7')).toBeInTheDocument()
    const group = screen.getByRole('group', { name: '日付' })
    expect(group.className).not.toMatch(/overflow-x-auto/)
  })

  it('チャンネルを選ぶとトリガーにその名前が出る（項目を押しただけでは閉じない）', async () => {
    stubApi(programsRoutes)
    renderPage()

    expect(await screen.findByText('ニュース7')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'チャンネル: すべて' }))
    const dialog = await screen.findByRole('dialog', { name: 'チャンネル' })
    await userEvent.click(within(dialog).getByRole('checkbox', { name: 'すべて' }))
    await userEvent.click(within(dialog).getByText('NHK総合'))

    // 項目を押しただけではシートは閉じない（複数選ぶため）。
    expect(screen.getByRole('dialog', { name: 'チャンネル' })).toBeInTheDocument()
    // 選択状態はシート内で即座に更新される。モーダル表示中は背後のトリガーを
    // アクセスできないため、閉じてからその表示を確認する。
    expect(within(dialog).getByRole('checkbox', { name: /NHK総合/ })).toHaveAttribute(
      'aria-checked',
      'true',
    )

    // Esc で閉じた状態でも現在値が読める
    await userEvent.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(screen.getByRole('button', { name: 'チャンネル: NHK総合' })).toBeInTheDocument()
  })

  it('チャンネル絞り込みのトリガーはリスト表示でもグリッド表示でも存在する', async () => {
    stubApi(programsRoutes)
    stubMatchMedia(true)
    renderPage()

    expect(await screen.findByText('ニュース7')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'チャンネル: すべて' })).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: '番組表' }))
    await screen.findByTestId('program-grid')

    expect(screen.getByRole('button', { name: 'チャンネル: すべて' })).toBeInTheDocument()
  })
})

describe('ProgramsPage のチャンネル複数選択', () => {
  it('残りの局を加えると全候補へ正規化され、両方の番組が出る', async () => {
    stubApi(programsRoutes)
    renderPage()

    expect(await screen.findByText('ニュース7')).toBeInTheDocument()
    expect(screen.getByText('手話ニュース')).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'チャンネル: すべて' }))
    const dialog = await screen.findByRole('dialog', { name: 'チャンネル' })
    await userEvent.click(within(dialog).getByRole('checkbox', { name: 'すべて' }))
    await userEvent.click(within(dialog).getByText('NHK総合'))

    // NHK総合 だけに絞ったので、NHKEテレ の番組（手話ニュース）は消える
    expect(within(dialog).getByRole('checkbox', { name: /NHK総合/ })).toHaveAttribute(
      'aria-checked',
      'true',
    )
    expect(screen.queryByText('手話ニュース')).not.toBeInTheDocument()
    expect(screen.getByText('ニュース7')).toBeInTheDocument()

    // 2 局目を加えると全候補と一致するため、空集合に正規化される
    expect(screen.getByRole('dialog', { name: 'チャンネル' })).toBeInTheDocument()
    await userEvent.click(within(dialog).getByText('NHKEテレ'))

    expect(within(dialog).getByRole('checkbox', { name: /NHKEテレ/ })).toHaveAttribute(
      'aria-checked',
      'true',
    )
    await userEvent.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(await screen.findByRole('button', { name: 'チャンネル: すべて' })).toBeInTheDocument()
    expect(screen.getByText('ニュース7')).toBeInTheDocument()
    expect(screen.getByText('手話ニュース')).toBeInTheDocument()
  })

  it('1 局を選んだ状態でもピッカーの候補が減らない（filterableServices の回帰）', async () => {
    stubApi(programsRoutes)
    renderPage()

    expect(await screen.findByText('ニュース7')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'チャンネル: すべて' }))
    const dialog = await screen.findByRole('dialog', { name: 'チャンネル' })
    await userEvent.click(within(dialog).getByRole('checkbox', { name: 'すべて' }))
    await userEvent.click(within(dialog).getByText('NHK総合'))

    // NHK総合 に絞ると NHKEテレ の番組は一覧から消える
    expect(within(dialog).getByRole('checkbox', { name: /NHK総合/ })).toHaveAttribute(
      'aria-checked',
      'true',
    )
    expect(screen.queryByText('手話ニュース')).not.toBeInTheDocument()

    // にもかかわらず、絞り込み候補には NHKEテレ が残ったまま出ている。
    // 候補は `hasPrograms`（EPG プロジェクション全体で 1 件でも番組を持つか）
    // から導いており、表示中の（サーバー側で絞り込んだ後の）番組から候補を
    // 導くと、1 局に絞った瞬間に候補がその 1 局だけになり、他局へ直接
    // 切り替えられなくなる。この設計では候補が絞り込みから独立しているので
    // 構造的に守られるが、回帰しないことを確認する意味でテストは残す
    expect(within(dialog).getByText('NHKEテレ')).toBeInTheDocument()
  })

  it('「すべて」を押すと選択が空に戻り、全局の番組が出る', async () => {
    stubApi(programsRoutes)
    renderPage()

    expect(await screen.findByText('ニュース7')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'チャンネル: すべて' }))
    const dialog = await screen.findByRole('dialog', { name: 'チャンネル' })
    // 空集合は全局なので、1局に絞るには先に「すべて」を外す
    await userEvent.click(within(dialog).getByRole('checkbox', { name: 'すべて' }))
    await userEvent.click(within(dialog).getByText('NHK総合'))

    expect(within(dialog).getByRole('checkbox', { name: /NHK総合/ })).toHaveAttribute(
      'aria-checked',
      'true',
    )
    expect(screen.queryByText('手話ニュース')).not.toBeInTheDocument()

    await userEvent.click(within(dialog).getByText('すべて'))

    await userEvent.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(await screen.findByRole('button', { name: 'チャンネル: すべて' })).toBeInTheDocument()
    expect(screen.getByText('ニュース7')).toBeInTheDocument()
    expect(screen.getByText('手話ニュース')).toBeInTheDocument()
  })

  it('チャンネルを選ぶと API に service（合成 id）が付く', async () => {
    const { calls } = stubApi(programsRoutes)
    stubMatchMedia(true)
    renderPage()

    expect(await screen.findByText('ニュース7')).toBeInTheDocument()

    const callsBeforeSelection = calls.length

    await userEvent.click(screen.getByRole('button', { name: 'チャンネル: すべて' }))
    const dialog = await screen.findByRole('dialog', { name: 'チャンネル' })
    await userEvent.click(within(dialog).getByRole('checkbox', { name: 'すべて' }))
    await userEvent.click(within(dialog).getByText('NHK総合'))

    expect(within(dialog).getByRole('checkbox', { name: /NHK総合/ })).toHaveAttribute(
      'aria-checked',
      'true',
    )
    await waitFor(() => expect(screen.queryByText('手話ニュース')).not.toBeInTheDocument())

    // グリッドのクエリは選択済みの状態で初めて有効になる。選択を変えてから
    // グリッドへ切り替え、リスト・グリッドとも厳密な service だけを送ることを見る。
    await userEvent.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(screen.getByRole('button', { name: 'チャンネル: NHK総合' })).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: '番組表' }))
    await screen.findByTestId('program-grid')

    // 選択より前のリクエスト（初期表示時の絞り込みなし取得）を含めると
    // `.every` が必ず失敗するので、選択後のリクエストだけを見る
    const requestsAfterSelection = calls
      .slice(callsBeforeSelection)
      .map((call) => call.url)
      .filter((url) => url.pathname === '/api/sites/default/programs')
    expect(requestsAfterSelection.length).toBeGreaterThan(0)
    expect(
      requestsAfterSelection.every(
        (url) =>
          url.searchParams.getAll('service').includes('3273601024'),
      ),
    ).toBe(true)
  })

  it('別 network の同じ serviceId は別列・別名で描く', async () => {
    const bs: Service = {
      ...requireValue(services[0]),
      id: 400101,
      networkId: 4,
      serviceId: 101,
      name: 'BS 101',
      channelType: 'BS',
    }
    const cs: Service = {
      ...requireValue(services[0]),
      id: 600101,
      networkId: 6,
      serviceId: 101,
      name: 'CS 101',
      channelType: 'CS',
    }
    stubApi({
      ...programsRoutes,
      ...programRoutes([
        program(101, 101, 1, 'BS の番組', 4),
        program(102, 101, 1, 'CS の番組', 6),
      ]),
      'GET /api/sites/default/services': [...services, bs, cs],
    })
    stubMatchMedia(true)
    renderPage('/programs?service=400101&service=600101')

    expect(await screen.findByRole('button', { name: 'チャンネル: 2 局を選択中' })).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: '番組表' }))
    await screen.findByTestId('program-grid')

    expect(screen.getByText('BS 101')).toBeInTheDocument()
    expect(screen.getByText('CS 101')).toBeInTheDocument()
    expect(screen.getAllByText('BS の番組')).toHaveLength(1)
    expect(screen.getAllByText('CS の番組')).toHaveLength(1)
    expect(screen.getAllByTestId('program-grid-column')).toHaveLength(2)
  })

  it('グリッド表示で、選んだ局だけが列になる', async () => {
    stubApi(programsRoutes)
    stubMatchMedia(true)
    renderPage()

    expect(await screen.findByText('ニュース7')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: '番組表' }))
    await screen.findByTestId('program-grid')

    // 絞り込み前は両方の局が列になる
    expect(
      screen.getAllByTestId('program-grid-column').map((el) => el.getAttribute('data-service-id')),
    ).toEqual(expect.arrayContaining(['1024', '1032']))

    await userEvent.click(screen.getByRole('button', { name: 'チャンネル: すべて' }))
    const dialog = await screen.findByRole('dialog', { name: 'チャンネル' })
    await userEvent.click(within(dialog).getByRole('checkbox', { name: 'すべて' }))
    await userEvent.click(within(dialog).getByText('NHK総合'))
    await userEvent.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())

    await waitFor(() => {
      const columns = screen.getAllByTestId('program-grid-column')
      expect(columns).toHaveLength(1)
      expect(columns[0]).toHaveAttribute('data-service-id', '1024')
    })
  })
})

/**
 * チャンネル絞り込みの URL 化（issue #231）。「サーバー側で絞り込む」ことの
 * 確認は上の「ProgramsPage のチャンネル複数選択」が既に持っているので、
 * ここでは URL との往復（深いリンクで開く / 選択が URL に反映される）だけを見る。
 */
describe('ProgramsPage のチャンネル絞り込みの URL 化（issue #231）', () => {
  it('?service= 付きの URL で開くと、絞り込み済みの番組表がピッカーの表示と一致して開く', async () => {
    stubApi(programsRoutes)
    renderPage('/programs?service=3273601024')

    // NHK総合（1024）に絞り込んだ状態で開く。ピッカーのラベルは URL の解決だけで
    // 決まる（データ取得を待たない）ので、先に番組の取得完了（データ取得の完了を
    // 待ってから見る --- CLAUDE.md「非同期の空虚な成功に注意する」）を待ってから
    // 両方を見る
    expect(await screen.findByText('ニュース7')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'チャンネル: NHK総合' })).toBeInTheDocument()
    expect(screen.queryByText('手話ニュース')).not.toBeInTheDocument()
  })

  it('チャンネルを選ぶと URL の厳密な ?service= に反映される（history を汚さず replace）', async () => {
    stubApi(programsRoutes)
    const { router } = renderPage()

    expect(await screen.findByText('ニュース7')).toBeInTheDocument()
    expect(router.state.location.search.service).toBeUndefined()

    await userEvent.click(screen.getByRole('button', { name: 'チャンネル: すべて' }))
    const dialog = await screen.findByRole('dialog', { name: 'チャンネル' })
    await userEvent.click(within(dialog).getByRole('checkbox', { name: 'すべて' }))
    await userEvent.click(within(dialog).getByText('NHK総合'))

    await waitFor(() => {
      expect(router.state.location.search.service).toEqual([3273601024])
    })

    // history を汚さない（replace）。積んだままだと「戻る」で絞り込み変更が
    // 1 手ずつ再生されてしまう
    expect(router.history.length).toBe(1)
  })

  it('選択済み URL に残りの候補を足すと全局に正規化する', async () => {
    stubApi(programsRoutes)
    const { router } = renderPage('/programs?service=3273601024')

    expect(await screen.findByText('ニュース7')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'チャンネル: NHK総合' }))
    const dialog = await screen.findByRole('dialog', { name: 'チャンネル' })
    await userEvent.click(within(dialog).getByText('NHKEテレ'))

    await waitFor(() => {
      expect(router.state.location.search.service).toBeUndefined()
    })
  })

  it('不正な値（?service=abc）は絞り込みなしに落ちて開ける（壊れたリンクを踏んでも画面は開く）', async () => {
    stubApi(programsRoutes)
    renderPage('/programs?service=abc')

    expect(await screen.findByRole('button', { name: 'チャンネル: すべて' })).toBeInTheDocument()
    // 絞り込みなしなので両局の番組が出る（データ取得の完了を待ってから見る ---
    // CLAUDE.md「非同期の空虚な成功に注意する」）
    expect(await screen.findByText('ニュース7')).toBeInTheDocument()
    expect(screen.getByText('手話ニュース')).toBeInTheDocument()
  })
})

/**
 * ピッカーの定義域（issue #231 のレビュー must-fix）。
 *
 * 絞り込みが URL 化された時点で、選択（`selectedServiceIds`）は「外から入る値」
 * になる。この PR 以前は選択の唯一の生成元がピッカー自身だったため
 * `selected ⊆ filterableServices` が構造的に成り立っていたが、URL 化すると
 * この前提が消える（閉世界 → 開世界）。`filterableServices`（`hasPrograms`
 * から作る候補の生成元）に無い serviceId への深いリンクで、ピッカーが
 * 「0 件選択（＝すべて）」に見えてはならない --- 「絞り込みで全部隠れている」
 * ことと「絞り込みなしで番組が無い」ことは区別できる必要がある。
 */
describe('ProgramsPage のピッカーの定義域（issue #231 のレビュー must-fix）', () => {
  it('filterableServices に無い局（hasPrograms: false）への深いリンクでも「すべて」に見えず、個別に解除できる', async () => {
    stubApi({
      ...programsRoutes,
      'GET /api/sites/default/services': [...services, subService],
    })
    renderPage('/programs?service=3273601040')

    // サブサービスは番組を持たないので一覧は空になる。だが「絞り込みで全部
    // 隠れている」ことがトリガーから読める必要がある
    expect(await screen.findByText('この時間帯の番組がありません')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'チャンネル: NHK総合サブ' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'チャンネル: すべて' })).not.toBeInTheDocument()

    // 候補にも出ていて、個別に解除できる（「すべて」で全解除する以外の手段がある）
    await userEvent.click(screen.getByRole('button', { name: 'チャンネル: NHK総合サブ' }))
    const dialog = await screen.findByRole('dialog', { name: 'チャンネル' })
    await userEvent.click(within(dialog).getByText('NHK総合サブ'))
    // 最後の 1 局を外した状態は URL に書けないため、閉じると全局へ戻る
    await userEvent.keyboard('{Escape}')
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'チャンネル: すべて' })).toBeInTheDocument(),
    )
  })

  it('services にも実在しない id への深いリンク（削除された局・壊れた共有リンク）は「チャンネル #<id>」で示され、個別に解除できる', async () => {
    stubApi(programsRoutes)
    renderPage('/programs?service=3273609999')

    expect(await screen.findByText('この時間帯の番組がありません')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'チャンネル: チャンネル #3273609999' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'チャンネル: すべて' })).not.toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'チャンネル: チャンネル #3273609999' }))
    const dialog = await screen.findByRole('dialog', { name: 'チャンネル' })
    await userEvent.click(within(dialog).getByText('チャンネル #3273609999'))
    await userEvent.keyboard('{Escape}')
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'チャンネル: すべて' })).toBeInTheDocument(),
    )
  })
})

describe('ProgramsPage の進行方向の無限スクロール', () => {
  it('計測できない環境（jsdom）では IntersectionObserver を作らず、ボタンだけを受け皿にする', async () => {
    stubApi(programsRoutes)
    // jsdom には IntersectionObserver が無い。もし実装が `domLayoutMeasurable()`
    // のガードを外して常に IntersectionObserver を作るようになったら、
    // ここで検知する（このテストを「壊す」には該当ガードを消せばよい）。
    const observerCtor = vi.fn(() => ({
      observe: vi.fn(),
      unobserve: vi.fn(),
      disconnect: vi.fn(),
    }))
    const original = (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver
    ;(globalThis as unknown as { IntersectionObserver: unknown }).IntersectionObserver = observerCtor

    try {
      renderPage()
      expect(await screen.findByText('ニュース7')).toBeInTheDocument()
      // 自動が使えない環境なので、ボタンが最初から受け皿として出ている
      expect(screen.getByRole('button', { name: 'さらに読み込む' })).toBeInTheDocument()
      expect(observerCtor).not.toHaveBeenCalled()
    } finally {
      if (original === undefined) {
        Reflect.deleteProperty(globalThis, 'IntersectionObserver')
      } else {
        ;(globalThis as unknown as { IntersectionObserver: unknown }).IntersectionObserver = original
      }
    }
  })

  it('続きの読み込みが失敗すると、エラー表示のままボタンが残り、自動では再試行しない', async () => {
    const { calls } = stubApi({
      ...programsRoutes,
      ...programRoutes(allPrograms, (callIndex) =>
        callIndex === 2 ? new Response(null, { status: 500 }) : undefined,
      ),
    })
    renderPage()

    expect(await screen.findByText('ニュース7')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'さらに読み込む' }))

    expect(await screen.findByText('続きの取得に失敗しました')).toBeInTheDocument()
    // 失敗してもボタンは消えない（手動での再試行の受け皿）
    expect(screen.getByRole('button', { name: 'さらに読み込む' })).toBeInTheDocument()

    const programsCallsAfterFailure = () =>
      calls.filter((call) => call.url.pathname === '/api/sites/default/programs').length
    const callsRightAfterFailure = programsCallsAfterFailure()

    // 何もしなくても自動で再試行が走らないこと（QueryClient は retry: false
    // だが、ここでは「無限にリクエストを投げ続けない」という実装側の約束を
    // 確認したい）
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(programsCallsAfterFailure()).toBe(callsRightAfterFailure)

    // 自動を止めただけで手動の再試行は生きている
    await userEvent.click(screen.getByRole('button', { name: 'さらに読み込む' }))
    await waitFor(() => expect(screen.queryByText('続きの取得に失敗しました')).not.toBeInTheDocument())
  })

  it('空の時間窓でも次の時間帯へ進め、取得失敗後の再試行で番組へ到達できる', async () => {
    const recovery = program(683001, 1024, 13, '空窓の先の番組')
    const { calls } = stubApi({
      ...programsRoutes,
      ...programRoutes([recovery], (callIndex) => {
        if (callIndex <= 2) return []
        if (callIndex === 3) return errorResponse(500, 'window unavailable')
        return undefined
      }),
    })
    renderPage()

    const programRequests = () =>
      calls.filter((call) => call.url.pathname === '/api/sites/default/programs').length

    expect(await screen.findByText('この時間帯の番組がありません')).toBeInTheDocument()
    expect(screen.queryByTestId('program-list-sentinel')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '次の時間帯を見る' })).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: '次の時間帯を見る' }))
    await waitFor(() => expect(programRequests()).toBe(2))
    expect(screen.getByRole('button', { name: '次の時間帯を見る' })).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: '次の時間帯を見る' }))
    expect(await screen.findByText('続きの取得に失敗しました')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '次の時間帯を見る' })).toBeInTheDocument()
    expect(programRequests()).toBe(3)

    await userEvent.click(screen.getByRole('button', { name: '次の時間帯を見る' }))
    expect(await screen.findByText('空窓の先の番組')).toBeInTheDocument()
    expect(screen.queryByText('続きの取得に失敗しました')).not.toBeInTheDocument()
    expect(screen.getByTestId('program-list-sentinel')).toBeInTheDocument()
    expect(programRequests()).toBe(4)
  })

  it('番組表示後に空の時間窓へ進んだら、自動読み込みの番兵を外して手動導線に切り替える', async () => {
    const firstWindow = Array.from({ length: 24 }, (_, index) =>
      program(683100 + index, 1024, index / 4, `先に表示された番組${index}`),
    )
    const { calls } = stubApi({
      ...programsRoutes,
      ...programRoutes(firstWindow, (callIndex) => (callIndex === 2 ? [] : undefined)),
    })
    renderPage()

    const programRequests = () =>
      calls.filter((call) => call.url.pathname === '/api/sites/default/programs').length

    expect(await screen.findByText('先に表示された番組0')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'さらに読み込む' })).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'さらに読み込む' }))

    await waitFor(() => expect(programRequests()).toBe(2))
    expect(screen.getByText('先に表示された番組0')).toBeInTheDocument()
    expect(screen.queryByTestId('program-list-sentinel')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '次の時間帯を見る' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'さらに読み込む' })).not.toBeInTheDocument()
  })

  it('最終時間窓が空なら次の時間帯ボタンを消し、追加取得をしない', async () => {
    const { calls } = stubApi({
      ...programsRoutes,
      ...programRoutes([]),
    })
    renderPage('/programs?day=2026-08-21')

    const programRequests = () =>
      calls.filter((call) => call.url.pathname === '/api/sites/default/programs').length

    expect(await screen.findByText('この時間帯の番組がありません')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '次の時間帯を見る' })).toBeInTheDocument()

    for (let page = 2; page <= 4; page++) {
      await userEvent.click(screen.getByRole('button', { name: '次の時間帯を見る' }))
      await waitFor(() => expect(programRequests()).toBe(page))
      if (page < 4) {
        expect(screen.getByRole('button', { name: '次の時間帯を見る' })).toBeInTheDocument()
      }
    }

    expect(screen.queryByRole('button', { name: '次の時間帯を見る' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'さらに読み込む' })).not.toBeInTheDocument()
  })
})

describe('ProgramsPage の選択日の URL 化', () => {
  const dayTwoOriginMs = dayOrigin(2).getTime()
  const dayTwoProgram = programAtAbsolute(
    401,
    1024,
    dayTwoOriginMs + 3_600_000,
    'URL で選んだ日の番組',
  )

  it('/programs?day=2026-08-16 で選択日と取得窓を復元する', async () => {
    stubApi({
      ...programsRoutes,
      ...programRoutes([...allPrograms, dayTwoProgram]),
    })
    renderPage('/programs?day=2026-08-16')

    expect(await screen.findByText('URL で選んだ日の番組')).toBeInTheDocument()
    expect(screen.queryByText('ニュース7')).not.toBeInTheDocument()

    const dayGroup = screen.getByRole('group', { name: '日付' })
    expect(within(dayGroup).getAllByRole('button')[2]).toHaveAttribute('aria-current', 'date')
  })

  it('DayStrip の選択を URL に replace し、今日へ戻すと day を省略する', async () => {
    stubApi({
      ...programsRoutes,
      ...programRoutes([...allPrograms, dayTwoProgram]),
    })
    const { router } = renderPage('/programs?service=3273601024')

    expect(await screen.findByText('ニュース7')).toBeInTheDocument()
    const initialHistoryLength = router.history.length
    const dayGroup = screen.getByRole('group', { name: '日付' })

    await userEvent.click(requireValue(within(dayGroup).getAllByRole('button')[2]))
    await waitFor(() => {
      expect(router.state.location.search.day).toBe('2026-08-16')
      expect(router.state.location.search.service).toEqual([3273601024])
    })
    expect(await screen.findByText('URL で選んだ日の番組')).toBeInTheDocument()
    expect(router.history.length).toBe(initialHistoryLength)

    await userEvent.click(requireValue(within(dayGroup).getAllByRole('button')[0]))
    await waitFor(() => {
      expect(router.state.location.search.day).toBeUndefined()
      expect(router.state.location.search.service).toEqual([3273601024])
    })
    expect(await screen.findByText('ニュース7')).toBeInTheDocument()
    expect(router.history.length).toBe(initialHistoryLength)
  })

  it('選んだ明日は 0 時を越えても同じ暦日を指す', async () => {
    const beforeMidnight = new Date(2026, 7, 14, 23, 59, 55, 0)
    const midnight = new Date(2026, 7, 15, 0, 0, 0, 0)
    vi.setSystemTime(beforeMidnight)
    stubMatchMedia(true)
    const tomorrowProgram = programAtAbsolute(
      9_999,
      1024,
      midnight.getTime() + 3_600_000,
      '明日の番組',
    )
    const { calls } = stubApi({
      ...programsRoutes,
      ...programRoutes([...allPrograms, tomorrowProgram]),
    })
    const { router } = renderPage('/programs?view=grid')
    try {
      await screen.findByTestId('program-grid')
      const dayGroup = screen.getByRole('group', { name: '日付' })
      await userEvent.click(within(dayGroup).getByRole('button', { name: /^8月15日/ }))
      await waitFor(() => expect(router.state.location.search.day).toBe('2026-08-15'))
      expect(dayGroup.querySelector('button[aria-current="date"]')?.getAttribute('aria-label'))
        .toMatch(/^8月15日/)

      await act(async () => {
        await vi.advanceTimersByTimeAsync(midnight.getTime() - beforeMidnight.getTime())
      })

      // 選択日は offset=0 に読み替わる。相対 offset を 1 のまま持つ実装だと
      // 8 月 16 日へ進み、DayStrip の現在日がずれる。
      expect(dayGroup.querySelector('button[aria-current="date"]')?.getAttribute('aria-label'))
        .toMatch(/^8月15日/)
      expect(router.state.location.search.day).toBe('2026-08-15')

      const starts = calls
        .map((call) => call.url)
        .filter((url) => url.pathname === '/api/sites/default/programs')
        .map((url) => url.searchParams.get('start'))
      expect(starts).toContain(new Date(2026, 7, 15, 0, 0, 0, 0).toISOString())
      expect(starts).not.toContain(new Date(2026, 7, 16, 0, 0, 0, 0).toISOString())
    } finally {
      vi.setSystemTime(pinnedNow)
    }
  })

  it('day と at が矛盾するときは at の日を表示し、どちらも URL から消さない', async () => {
    const at = dayTwoOriginMs + 3_600_000
    stubApi({
      ...programsRoutes,
      ...programRoutes([...allPrograms, dayTwoProgram]),
    })
    const { router } = renderPage(`/programs?day=2026-08-15&at=${at}`)

    expect(await screen.findByText('URL で選んだ日の番組')).toBeInTheDocument()
    expect(screen.queryByText('ニュース7')).not.toBeInTheDocument()

    const dayGroup = screen.getByRole('group', { name: '日付' })
    expect(within(dayGroup).getAllByRole('button')[2]).toHaveAttribute('aria-current', 'date')
    expect(router.state.location.search.day).toBe('2026-08-15')
    expect(router.state.location.search.at).toBe(at)
  })

  it('同じルートで戻る・進むと、ジャンプ先と取得窓が URL の day に追従する', async () => {
    const aheadOne = programAtAbsolute(501, 1024, dayOrigin(1).getTime() + 3_600_000, '1日後の番組')
    const aheadTwo = programAtAbsolute(502, 1024, dayOrigin(2).getTime() + 3_600_000, '2日後の番組')
    const { calls } = stubApi({
      ...programsRoutes,
      ...programRoutes([...allPrograms, aheadOne, aheadTwo]),
    })
    const { router } = renderPage('/programs?day=2026-08-15')
    const dayGroup = await screen.findByRole('group', { name: '日付' })

    expect(await screen.findByText('1日後の番組')).toBeInTheDocument()
    await waitFor(() =>
      expect(within(dayGroup).getAllByRole('button')[1]).toHaveAttribute('aria-current', 'date'),
    )

    await act(async () => {
      await router.navigate({ to: '/programs', search: { day: '2026-08-16' } })
    })
    expect(await screen.findByText('2日後の番組')).toBeInTheDocument()
    await waitFor(() =>
      expect(within(dayGroup).getAllByRole('button')[2]).toHaveAttribute('aria-current', 'date'),
    )

    act(() => router.history.back())
    await waitFor(() => expect(router.state.location.search.day).toBe('2026-08-15'))
    expect(await screen.findByText('1日後の番組')).toBeInTheDocument()
    await waitFor(() =>
      expect(within(dayGroup).getAllByRole('button')[1]).toHaveAttribute('aria-current', 'date'),
    )

    act(() => router.history.forward())
    await waitFor(() => expect(router.state.location.search.day).toBe('2026-08-16'))
    expect(await screen.findByText('2日後の番組')).toBeInTheDocument()
    await waitFor(() =>
      expect(within(dayGroup).getAllByRole('button')[2]).toHaveAttribute('aria-current', 'date'),
    )

    expect(
      calls
        .map((call) => call.url)
        .filter((url) => url.pathname === '/api/sites/default/programs')
        .map((url) => url.searchParams.get('start')),
    ).toContain(new Date(dayOrigin(2)).toISOString())
  })

  it('未取得の日へ遷移した直後、新しい日の応答を待つ間もハイライトはジャンプ先', async () => {
    const aheadOne = programAtAbsolute(501, 1024, dayOrigin(1).getTime() + 3_600_000, '1日後の番組')
    const aheadTwo = programAtAbsolute(502, 1024, dayOrigin(2).getTime() + 3_600_000, '2日後の番組')
    const original = programRoutes([...allPrograms, aheadOne, aheadTwo])[
      'GET /api/sites/default/programs'
    ]
    const twoDaysStart = new Date(dayOrigin(2)).toISOString()
    const gate = deferred<void>()
    const { calls } = stubApi({
      ...programsRoutes,
      'GET /api/sites/default/programs': async (request: ApiRequest) => {
        if (request.url.searchParams.get('start') === twoDaysStart) await gate.promise
        return original(request)
      },
    })
    const { router } = renderPage('/programs?day=2026-08-15')
    const dayGroup = await screen.findByRole('group', { name: '日付' })

    expect(await screen.findByText('1日後の番組')).toBeInTheDocument()
    await waitFor(() =>
      expect(within(dayGroup).getAllByRole('button')[1]).toHaveAttribute('aria-current', 'date'),
    )

    await act(async () => {
      await router.navigate({ to: '/programs', search: { day: '2026-08-16' } })
    })
    // 2 日後の一覧要求は保留中。要求が出たことを確かめてから、待つ間の表示を見る
    await waitFor(() =>
      expect(
        calls
          .map((call) => call.url)
          .filter((url) => url.pathname === '/api/sites/default/programs')
          .map((url) => url.searchParams.get('start')),
      ).toContain(twoDaysStart),
    )
    expect(screen.getByText('1日後の番組')).toBeInTheDocument()
    expect(screen.queryByText('2日後の番組')).not.toBeInTheDocument()
    expect(within(dayGroup).getAllByRole('button')[2]).toHaveAttribute('aria-current', 'date')

    gate.resolve()
    expect(await screen.findByText('2日後の番組')).toBeInTheDocument()
    await waitFor(() =>
      expect(within(dayGroup).getAllByRole('button')[2]).toHaveAttribute('aria-current', 'date'),
    )
  })
})

describe('ProgramsPage の日付ジャンプ（先頭の窓に重なる前日の番組を出さない。3 回目の修正）', () => {
  it('ジャンプ先の窓と重なって返ってきた前日の番組をリストの先頭に出さず、ハイライトもジャンプ先の日のまま', async () => {
    // offset 1 ではなく 2（明後日）にする: `allPrograms` の固定オフセットとの
    // 窓の重なりを実行時刻によらず避けるため。
    const targetOriginMs = dayOrigin(2).getTime()
    // API は問い合わせた時間窓に重なる番組を返す。この番組は前日 23:30 開始・
    // ジャンプ先 0:30 終了で、ジャンプ直後の最初の窓（明後日 0 時〜6 時）にも
    // 重なって返ってくる --- 実機で踏んだ不具合そのものの構図。
    const overlapping = programAtAbsolute(
      210,
      1024,
      targetOriginMs - 1_800_000,
      '前日からの重なり番組',
    )
    // 区別のため、実際にジャンプ先の日に始まる番組も置く
    const insideWindow = programAtAbsolute(211, 1024, targetOriginMs + 1_800_000, '窓内の番組')
    stubApi({
      ...programsRoutes,
      ...programRoutes([...allPrograms, overlapping, insideWindow]),
    })
    renderPage()

    expect(await screen.findByText('ニュース7')).toBeInTheDocument()
    const dayGroup = screen.getByRole('group', { name: '日付' })
    await userEvent.click(requireValue(within(dayGroup).getAllByRole('button')[2])) // offset 2 = 明後日

    // 重なり番組は出ない。窓内の番組は出る
    expect(await screen.findByText('窓内の番組')).toBeInTheDocument()
    expect(screen.queryByText('前日からの重なり番組')).not.toBeInTheDocument()

    // ハイライトはジャンプ先の日のまま（重なり番組の日である前日にずれない）
    await waitFor(() =>
      expect(within(dayGroup).getAllByRole('button')[2]).toHaveAttribute('aria-current', 'date'),
    )
  })
})

/**
 * 容量不足バッジ（`components/capacity-shortfall-badge.tsx`）からの導線
 * （issue #233 M6-5）。バッジは番組表ルートに `?view=grid&at=<epoch ms>` を
 * 積んでリンクする（`view` の URL 化は issue #437。以前は `at` だけを積み、
 * `lg` 以上かどうかを `useMediaQuery` から推論してグリッドへ自動切替していたが、
 * `view` を URL に持つようになったのでバッジ自身が明示する）。
 *
 * グリッドの実際のスクロール位置（px）・初回フレームの出し分け（`matchMedia` の
 * 同期初期化を含む）は jsdom で測れないので e2e の担当（`web/e2e/`）。
 * ここで見るのは jsdom でも判定できる部分だけ --- (1) `lg` 未満では `view=grid`
 * があってもグリッドを出さず、「その時刻が属する日」への日付ジャンプに
 * フォールバックすること、(2) `lg` 以上では `view=grid` どおりグリッド表示に
 * なること、(3) `at` だけで `view=grid` が無ければ `lg` 以上でもグリッドに
 * ならないこと（推論をやめたことの回帰確認）、(4) グリッドからユーザーが
 * 手動でリストへ戻すと URL の `view` も `list` に更新され、画面幅の再評価
 * （resize）だけでは戻らないこと。
 */
describe('ProgramsPage の at パラメータ（容量バッジからの導線。issue #233 M6-5）', () => {
  // dayOffset 2（明後日）に属する時刻。他の日付ジャンプテストと同じ理由で
  // offset 1 ではなく 2 を使う（allPrograms の固定オフセットとの窓の重なりを
  // 避ける）。この時刻を覆う番組を明示的に置く --- 置かないと day 2 の窓が
  // 空になり、「グリッドが出る/出ない」ではなく「空状態が出る」で判定が
  // 潰れてしまう（グリッド・リストのどちらも `programs.length === 0` で同じ
  // EmptyState に落ちるため、`program-grid` の testid の有無まで見分けられない）。
  const targetMs = dayOrigin(2).getTime() + 3 * 3_600_000
  const dayTwoProgram = programAtAbsolute(220, 1024, targetMs, '容量バッジ導線の番組')

  it('lg 未満では、view=grid があってもグリッドを出さずに at が属する日へ日付ジャンプする', async () => {
    stubApi({
      ...programsRoutes,
      ...programRoutes([...allPrograms, dayTwoProgram]),
    })
    stubMatchMedia(false)
    renderPage(`/programs?view=grid&at=${targetMs}`)

    // 「ニュース7」（今日の番組）ではなく、day 2 の番組が出る ---
    // 日付ジャンプが実際に効いていることの証拠（効いていなければ今日のまま
    // 「ニュース7」が出続け、この見つけ方は失敗する）
    expect(await screen.findByText('容量バッジ導線の番組')).toBeInTheDocument()
    expect(screen.queryByText('ニュース7')).not.toBeInTheDocument()
    // グリッドは lg 未満では出ない（表示形式の切り替えごと存在しない）
    expect(screen.queryByTestId('program-grid')).not.toBeInTheDocument()

    const dayGroup = screen.getByRole('group', { name: '日付' })
    expect(within(dayGroup).getAllByRole('button')[2]).toHaveAttribute('aria-current', 'date')
  })

  it('view=grid が URL にあれば、lg 以上ではグリッド表示になる', async () => {
    stubApi({
      ...programsRoutes,
      ...programRoutes([...allPrograms, dayTwoProgram]),
    })
    stubMatchMedia(true)
    renderPage(`/programs?view=grid&at=${targetMs}`)

    // `at` の有無や画面幅からの推論を経由せず `view=grid` がそのままグリッドに
    // なる（何レンダー目でマウントされるかは jsdom では測れないので e2e の担当）。
    // グリッドの中に day 2 の番組が実際に見えることまで確認する ---
    // 単に testid が存在するだけでは「軸が day 2 に合っている」保証にならない
    // （軸がずれていても `programs.length` が非 0 なら testid 自体は出る）。
    await screen.findByTestId('program-grid')
    expect(screen.getByText('容量バッジ導線の番組')).toBeInTheDocument()

    const dayGroup = screen.getByRole('group', { name: '日付' })
    expect(within(dayGroup).getAllByRole('button')[2]).toHaveAttribute('aria-current', 'date')
  })

  it('at だけでは（view=grid が無ければ）lg 以上でもグリッドにならない', async () => {
    // `view` を URL に持つ（issue #437）ので `at` の存在からグリッド表示を
    // 推論することはしない。`at` 単独ではリストのまま。
    stubApi({
      ...programsRoutes,
      ...programRoutes([...allPrograms, dayTwoProgram]),
    })
    stubMatchMedia(true)
    renderPage(`/programs?at=${targetMs}`)

    expect(await screen.findByText('容量バッジ導線の番組')).toBeInTheDocument()
    expect(screen.queryByTestId('program-grid')).not.toBeInTheDocument()
  })

  it('グリッドからユーザーがリストへ戻すと URL の view も更新され、画面幅の再評価だけではグリッドに戻らない', async () => {
    stubApi({
      ...programsRoutes,
      ...programRoutes([...allPrograms, dayTwoProgram]),
    })
    const media = stubMatchMedia(true)
    const { router } = renderPage(`/programs?view=grid&at=${targetMs}`)

    await screen.findByTestId('program-grid')

    // ユーザーが手動でリストへ戻す（URL の `view` が `list` に replace される）
    await userEvent.click(screen.getByRole('button', { name: 'リスト' }))
    expect(screen.queryByTestId('program-grid')).not.toBeInTheDocument()

    // トグルが実際に URL を書き換えていることを見る --- グリッドの不在だけでは
    // component state に戻すだけの実装（URL を一切書かない）でも通ってしまう
    // （実測。ローカル state 変異で 898/898 全通過した）。
    await waitFor(() => {
      expect(router.state.location.search.view).toBe('list')
    })
    // history を汚さない（replace）。ピッカーの絞り込み更新と同じ規律
    expect(router.history.length).toBe(1)

    // 画面幅が狭くなって（他の画面遷移や resize で）また広くなっても、
    // URL の `view` は `list` のままなのでグリッドへ戻されない --- 推論を挟まず
    // URL だけで表示形式が決まるようになったので、専用の ref はもう要らない
    media.set(false)
    media.set(true)
    expect(screen.queryByTestId('program-grid')).not.toBeInTheDocument()
  })

  // レビュー nit 4: 素朴に「at を 1 回使ったら URL から navigate で消す」実装を
  // 試したところ、`navigate` の非同期解決がグリッドの初回スクロール確定より
  // 先に終わってしまい、肝心のスクロールが「今」にしか効かなくなる退行を
  // e2e（`web/e2e/badge-links.mjs` の②）で検出した。代わりに `scrollToMs` を
  // `dayOffset === atDayOffset` で条件付ける方式にしたので、at は URL に残る
  // （消費・削除しない）。ここで確認できるのは「別の日を選べば実際にその日へ
  // 切り替わる」こと（= at が現在地を固定してしまわないこと）まで --- 「今日へ
  // 戻したときに now へスクロールし直す」というスクロール位置そのものの主張は
  // jsdom では測れないため e2e の担当。
  it('at がある状態でも別の日を選べば、その日の内容に切り替わる（at が現在地を固定しない）', async () => {
    stubApi({
      ...programsRoutes,
      ...programRoutes([...allPrograms, dayTwoProgram]),
    })
    stubMatchMedia(true)
    const { router } = renderPage(`/programs?view=grid&at=${targetMs}`)

    await screen.findByTestId('program-grid')
    expect(screen.getByText('容量バッジ導線の番組')).toBeInTheDocument()

    // 「今日」（offset 0）を選び直す
    const dayGroup = screen.getByRole('group', { name: '日付' })
    await userEvent.click(requireValue(within(dayGroup).getAllByRole('button')[0]))

    await waitFor(() =>
      expect(within(dayGroup).getAllByRole('button')[0]).toHaveAttribute('aria-current', 'date'),
    )
    // 今日を選んだので at と day の両方が URL から消える
    expect(router.state.location.search.at).toBeUndefined()
    expect(router.state.location.search.day).toBeUndefined()
    // day 2 専用の番組はもう見えない（軸が実際に today へ切り替わった証拠）
    expect(screen.queryByText('容量バッジ導線の番組')).not.toBeInTheDocument()
  })

  // レビューの must-fix 1（実測: 実ブラウザ・jsdom の両方で `/?at=1e30` 等が
  // "Something went wrong!" になった）の回帰テスト。`parseAt`
  // （lib/programs-search.ts）が Date の time value の定義域外を落とすので、
  // ここまで来る `at` は既に安全なはずだが、実際にページ全体を描いて
  // エラー境界（TanStack Router の既定のエラーコンポーネント）に落ちて
  // いないことまで確認する --- 単体関数のテストだけでは「呼び出し側で
  // 本当に守られているか」までは分からない。
  it('Date の time value の定義域を超える at を踏んでもエラー境界に落ちない（壊れたリンクでも画面は開く）', async () => {
    stubApi(programsRoutes)
    stubMatchMedia(true)
    renderPage('/programs?at=1e30')

    // 通常表示（「今日」のまま）に落ちる。エラー境界の文言が出ていないこと
    // まで見る（`document.body.textContent` に "Something went wrong" を
    // 含めば実測どおりの回帰）
    expect(await screen.findByText('ニュース7')).toBeInTheDocument()
    expect(document.body.textContent).not.toMatch(/Something went wrong/)

    const dayGroup = screen.getByRole('group', { name: '日付' })
    // at が落とされているので、日付ジャンプは起きず「今日」のまま
    expect(within(dayGroup).getAllByRole('button')[0]).toHaveAttribute('aria-current', 'date')
  })

  it('日付ストリップで at の日と別の日を選ぶと、day を書き換えて at を URL から消す', async () => {
    const aheadOne = programAtAbsolute(221, 1024, dayOrigin(1).getTime() + 3_600_000, '1日後の番組')
    stubApi({
      ...programsRoutes,
      ...programRoutes([...allPrograms, aheadOne, dayTwoProgram]),
    })
    const { router } = renderPage(`/programs?day=2026-08-17&at=${targetMs}`)

    expect(await screen.findByText('容量バッジ導線の番組')).toBeInTheDocument()
    const dayGroup = screen.getByRole('group', { name: '日付' })
    await waitFor(() =>
      expect(within(dayGroup).getAllByRole('button')[2]).toHaveAttribute('aria-current', 'date'),
    )

    const historyLength = router.history.length
    await userEvent.click(requireValue(within(dayGroup).getAllByRole('button')[1]))
    await waitFor(() => {
      expect(router.state.location.search.day).toBe('2026-08-15')
      expect(router.state.location.search.at).toBeUndefined()
      expect(within(dayGroup).getAllByRole('button')[1]).toHaveAttribute('aria-current', 'date')
    })
    expect(await screen.findByText('1日後の番組')).toBeInTheDocument()
    // 履歴を積まない（同じ entry を書き換える）
    expect(router.history.length).toBe(historyLength)

    // 別の entry として、at と day が競合する URL を積む。at の日（2 日後）が勝つ
    await act(async () => {
      await router.navigate({ to: '/programs', search: { day: '2026-08-18', at: targetMs } })
    })
    expect(await screen.findByText('容量バッジ導線の番組')).toBeInTheDocument()
    await waitFor(() =>
      expect(within(dayGroup).getAllByRole('button')[2]).toHaveAttribute('aria-current', 'date'),
    )

    act(() => router.history.back())
    await waitFor(() => {
      expect(router.state.location.search.day).toBe('2026-08-15')
      expect(router.state.location.search.at).toBeUndefined()
      expect(within(dayGroup).getAllByRole('button')[1]).toHaveAttribute('aria-current', 'date')
    })
    expect(await screen.findByText('1日後の番組')).toBeInTheDocument()
  })

  it('at の日を選んだときは at を URL に残す', async () => {
    stubApi({
      ...programsRoutes,
      ...programRoutes([...allPrograms, dayTwoProgram]),
    })
    const { router } = renderPage(`/programs?at=${targetMs}`)

    expect(await screen.findByText('容量バッジ導線の番組')).toBeInTheDocument()
    const dayGroup = screen.getByRole('group', { name: '日付' })
    await userEvent.click(requireValue(within(dayGroup).getAllByRole('button')[2]))
    await waitFor(() => {
      expect(router.state.location.search.day).toBe('2026-08-16')
      expect(router.state.location.search.at).toBe(targetMs)
      expect(within(dayGroup).getAllByRole('button')[2]).toHaveAttribute('aria-current', 'date')
    })
  })

  it('今日の at は URL の競合する未来 day より優先する', async () => {
    const atToday = dayOrigin(0).getTime() + 2 * 3_600_000
    const { calls } = stubApi(programsRoutes)
    const { router } = renderPage(`/programs?day=2026-08-17&at=${atToday}`)

    expect(await screen.findByText('ニュース7')).toBeInTheDocument()
    const dayGroup = screen.getByRole('group', { name: '日付' })
    await waitFor(() =>
      expect(within(dayGroup).getAllByRole('button')[0]).toHaveAttribute('aria-current', 'date'),
    )
    expect(router.state.location.search.day).toBe('2026-08-17')
    expect(router.state.location.search.at).toBe(atToday)

    const starts = calls
      .map((call) => call.url)
      .filter((url) => url.pathname === '/api/sites/default/programs')
      .map((url) => url.searchParams.get('start'))
    expect(starts).toContain(new Date(dayOrigin(0)).toISOString())
    expect(starts).not.toContain(new Date(dayOrigin(3)).toISOString())
  })
})

/**
 * 深夜（JST 23 時台）に「今日」の起点 + 1 時間が暦日をまたぐことを実挙動
 * として固定する（issue #274）。
 *
 * `dayOrigin(0)`（`lib/day-offset.ts`）は「今日」の窓の起点を **now を時刻境界
 * （0 時ではない）に切り捨てた時刻**にする。現地 23 時台だとその起点 + 1 時間
 * （最初に見える番組の時刻）が暦日としては翌日になり、`ProgramList` が
 * スクロール位置から導く「いま見ている日」（`onVisibleDayChange`
 * → `programs.tsx` の `visibleDay` → `DayStrip` の `current`）が 1（明日）に
 * なる。時刻を 23:13 JST に固定して実測したところ、`aria-current="date"` は
 * 消えるのではなく **「今日」ではなく「翌日」のセルに付く**
 * （`dayButtons[0]` は null、`dayButtons[1]` が `"date"`）。これは狙った仕様
 * ではなく、`dayOrigin` が窓の連続性のために意図的に時刻境界を使うことの
 * 副作用として今後も起き続ける実挙動なので、偶然 23 時台に実行したときにだけ
 * 観測される状態から、恒久的な判定に変える。
 *
 * 「23 時台」はテストプロセスのローカルタイムゾーン（`vite.config.ts` の
 * `test.env.TZ` で `Asia/Tokyo` に固定済み）に対しての現地時刻なので、ここでは
 * `vi.setSystemTime` で瞬間を JST 23:13 に固定するだけでよい。
 */
describe('ProgramsPage の日付ハイライト（深夜、起点 + 1 時間の暦日またぎ）', () => {
  afterEach(() => {
    // 他のテストへ影響しないよう、ファイル全体で固定した昼間の瞬間へ戻す
    vi.setSystemTime(pinnedNow)
  })

  it('JST 23 時台では「いま見ている日」が翌日になり、今日のセルではなく翌日のセルに aria-current が付く', async () => {
    vi.setSystemTime(new Date('2026-08-14T23:13:00+09:00'))
    const nightOrigin = new Date()
    nightOrigin.setMinutes(0, 0, 0)
    // dayOrigin(0) と同じ切り捨て（時刻境界）で起点を作り、+1 時間の番組を置く
    // ---「最初の窓（6 時間）にも入る直近の番組」という allPrograms の soon と
    // 同じ役目。ここでは実行時刻に依存させず 23:13 JST に固定して置く。
    const nightSoon = programAtAbsolute(
      301,
      1024,
      nightOrigin.getTime() + 3_600_000,
      '深夜またぎの番組',
    )
    stubApi({
      ...programsRoutes,
      ...programRoutes([nightSoon]),
    })
    renderPage()

    expect(await screen.findByText('深夜またぎの番組')).toBeInTheDocument()
    const dayGroup = screen.getByRole('group', { name: '日付' })
    const dayButtons = within(dayGroup).getAllByRole('button')

    // 「いま見ている日」の導出（スクロール位置ベース）が確定するまで待ってから見る
    await waitFor(() => expect(dayButtons[1]).toHaveAttribute('aria-current', 'date'))
    expect(dayButtons[0]).not.toHaveAttribute('aria-current')
  })
})

/**
 * 番組表から「予約」する際に encodeProfiles / keepOriginal を指定できることの
 * 回帰テスト（issue #132）。
 *
 * 予約詳細画面（reservation-detail.tsx）へ遷移しなくても、番組表の行を展開
 * するだけで overrides を編集できることと、その値が「予約」ボタン 1 回の
 * 操作で intent の PUT と overrides の PATCH の両方に正しく渡ることを見る。
 * ダイアログの開閉・見た目の可視性は jsdom では測れない領域なので、e2e 側
 * （`web/e2e/`）の担当（issue コメント参照）。ここで固定するのは
 * fetch に飛んだ引数までとする。
 *
 * 各テストは `programRoutes([soon])` で番組を 1 件に絞る --- 複数番組が
 * 並ぶと行ごとに同じ accessible name（「予約」）のボタンが並び、どの行を
 * 押したか一意に決められなくなるため。
 */
describe('ProgramsPage から予約時にエンコード設定を指定できる（issue #132）', () => {
  it('行を展開すると、まだ予約されていない番組にもエンコード設定欄が出る（予約詳細画面へ遷移しない）', async () => {
    stubApi({
      ...programsRoutes,
      ...programRoutes([soon]),
    })
    renderPage()

    const title = await screen.findByText('ニュース7')
    await userEvent.click(title)

    expect(await screen.findByText('エンコードプロファイル')).toBeInTheDocument()
    expect(await screen.findByRole('checkbox', { name: /h264/ })).toBeInTheDocument()
    // 「予約」を押すまで反映されない、という注意も出す（保存だけで録画される
    // という誤解を避ける。issue #132 の罠）
    expect(screen.getByText(/「予約」を押した時点で反映されます/)).toBeInTheDocument()
  })

  it('展開しても既定のまま予約すると、overrides の PATCH は送らない（意味の無い override 行を作らない。CLAUDE.md 不変条件 10）', async () => {
    const { calls } = stubApi({
      ...programsRoutes,
      ...programRoutes([soon]),
    })
    renderPage()

    const title = await screen.findByText('ニュース7')
    await userEvent.click(title) // 展開するが設定は既定のまま変えない
    await screen.findByText('エンコードプロファイル')

    await userEvent.click(screen.getByRole('button', { name: '予約' }))

    // intent の PUT が飛ぶのを待ってから、overrides の PATCH が無いことを見る
    // （クエリが解決する前に判定すると空虚な成功になるため、成功を先に待つ）
    await waitFor(() => {
      expect(
        calls.some(
          (call) =>
            call.url.pathname === `/api/sites/default/programs/${soon.programId}/intent` &&
            call.method === 'PUT',
        ),
      ).toBe(true)
    })

    expect(calls.some((call) => call.url.pathname.endsWith('/overrides'))).toBe(false)
  })

  it('エンコード設定を変えてから予約すると、intent の PUT と overrides の PATCH が正しい引数で両方飛ぶ', async () => {
    const { calls } = stubApi({
      ...programsRoutes,
      ...programRoutes([soon]),
    })
    renderPage()

    const title = await screen.findByText('ニュース7')
    await userEvent.click(title)

    const checkbox = await screen.findByRole('checkbox', { name: /h264/ })
    await userEvent.click(checkbox)

    await userEvent.click(screen.getByRole('button', { name: '予約' }))

    const overridesUrl = `/api/sites/default/programs/${soon.programId}/overrides`
    await waitFor(() => {
      expect(calls.some((call) => call.url.pathname === overridesUrl)).toBe(true)
    })

    const overridesCall = calls.find((call) => call.url.pathname === overridesUrl)
    expect(overridesCall?.method).toBe('PATCH')
    expect(overridesCall?.body).toEqual({
      keepOriginal: 'always',
      encodeProfiles: ['h264'],
    })

    // 予約作成（PUT .../intent）自体は action のみのまま変更しない（issue #29
    // の決定を維持。overrides は別リクエストのまま）
    const intentCall = calls.find(
      (call) =>
        call.url.pathname === `/api/sites/default/programs/${soon.programId}/intent` &&
        call.method === 'PUT',
    )
    expect(intentCall).toBeDefined()
    expect(intentCall?.body).toEqual({
      action: 'record',
    })
  })

  it('overrides の PATCH が失敗しても、予約（intent）自体は成立している', async () => {
    const { calls } = stubApi({
      ...programsRoutes,
      ...programRoutes([soon]),
      'PATCH /api/sites/default/programs/:programId/overrides': () =>
        errorResponse(400, 'program not found in the EPG projection'),
    })
    renderPage()

    const title = await screen.findByText('ニュース7')
    await userEvent.click(title)

    const checkbox = await screen.findByRole('checkbox', { name: /h264/ })
    await userEvent.click(checkbox)
    await userEvent.click(screen.getByRole('button', { name: '予約' }))

    // 予約に失敗した、ではなくエンコード設定の保存にだけ失敗したと分けて示す
    expect(await screen.findByText(/エンコード設定の保存に失敗しました/)).toBeInTheDocument()
    expect(screen.queryByText('予約に失敗しました')).not.toBeInTheDocument()

    // それでも intent の PUT は届いている（予約自体は成立する）
    await waitFor(() => {
      expect(
        calls.some(
          (call) =>
            call.url.pathname === `/api/sites/default/programs/${soon.programId}/intent` &&
            call.method === 'PUT',
        ),
      ).toBe(true)
    })
  })
})

// issue #457: 予約 / 予約取消（intent の PUT）が失敗したとき、サーバーの本文
// （`apiErrorMessage`）を汎用文言に付け加える。7 箇所ぶんの揃え先のうち
// `programs.tsx` の `reserve` / `cancel` を固定する。
describe('ProgramsPage の予約 / 取消失敗時のエラー本文（issue #457）', () => {
  it('予約が失敗すると、汎用文言にサーバー本文を付けたトーストが出る', async () => {
    stubApi({
      ...programsRoutes,
      'PUT /api/sites/default/programs/:programId/intent': () =>
        errorResponse(409, 'overlaps with another reservation'),
    })
    renderPage()

    await userEvent.click(requireValue((await screen.findAllByRole('button', { name: '予約' }))[0]))

    expect(
      await screen.findByText('予約に失敗しました: overlaps with another reservation'),
    ).toBeInTheDocument()
  })

  it('予約取消が失敗すると、汎用文言にサーバー本文を付けたトーストが出る', async () => {
    stubApi({
      ...programsRoutes,
      'GET /api/reservations': [reservation(soon.programId, 'ニュース7')],
      'PUT /api/sites/default/programs/:programId/intent': () =>
        errorResponse(409, 'reservation already cleared'),
    })
    renderPage()

    await userEvent.click(await screen.findByRole('button', { name: '取消' }))

    expect(
      await screen.findByText('予約の取消に失敗しました: reservation already cleared'),
    ).toBeInTheDocument()
  })

  it('本文の無い失敗（ネットワーク断相当）では末尾に「: 」を残さない', async () => {
    stubApi({
      ...programsRoutes,
      'GET /api/reservations': [reservation(soon.programId, 'ニュース7')],
      'PUT /api/sites/default/programs/:programId/intent': () =>
        new Response(null, { status: 500 }),
    })
    renderPage()

    await userEvent.click(await screen.findByRole('button', { name: '取消' }))

    expect(await screen.findByText('予約の取消に失敗しました')).toBeInTheDocument()
    expect(screen.queryByText(/予約の取消に失敗しました: /)).not.toBeInTheDocument()
  })
})

// issue #453: 取消トーストに「元に戻す」を付け、予約のワンタップ + トースト
// 「取消」と対称にする。実体は `action: 'record'`（skip の打ち消し）で、
// `reserve` と同じ楽観更新の経路を通る。
describe('ProgramsPage の取消 Undo（issue #453）', () => {
  it('取消のトーストに「元に戻す」が出て、押すと action: record で PUT が飛び、行が「取消」ボタンに復帰する（楽観状態由来）', async () => {
    // 番組を soon 1 件に絞る --- allPrograms のままだと他の番組の「予約」
    // ボタンと衝突し、取消直後の「予約」ボタンを一意に指せない。
    //
    // reservations は可変にしておく --- 取消（1 回目の PUT）成功時にサーバー
    // 側も本当に未予約になったとみなし、以降の /api/reservations を空にする。
    // Undo（2 回目の PUT）はサーバーを戻さない --- 実際にも Undo 成功後の
    // 予約行は次の ruler パスまで再生成されない（レビューで実測済み）。
    // 静的スタブ（常に予約済みを返す）のままだと、Undo 後の「取消」ボタンが
    // 楽観状態由来なのかサーバー値由来なのか区別できず、「Undo 成功時にも
    // 楽観状態を消す」退行（catch ではなく finally で消す等）を検出できない。
    const reservations = [reservation(soon.programId, 'ニュース7')]
    const { calls } = stubApi({
      ...programsRoutes,
      'GET /api/reservations': reservations,
      ...programRoutes([soon]),
      'PUT /api/sites/default/programs/:programId/intent': () => {
        reservations.length = 0
      },
    })
    renderPage()

    await userEvent.click(await screen.findByRole('button', { name: '取消' }))
    expect(await screen.findByText('予約を取消しました')).toBeInTheDocument()
    // 取消は楽観的に反映されるので、直後は「予約」ボタンに戻っている
    expect(await screen.findByRole('button', { name: '予約' })).toBeInTheDocument()

    const reservationsCallsBeforeUndo = calls.filter(
      (call) => call.url.pathname === '/api/reservations',
    ).length

    await userEvent.click(screen.getByRole('button', { name: '元に戻す' }))

    // Undo は楽観的更新（`setOptimisticReserved`）を通るので、応答を待たずに
    // 「取消」ボタンへ即座に戻る（`reserve` と同じ経路）
    expect(await screen.findByRole('button', { name: '取消' })).toBeInTheDocument()
    expect(await screen.findByText('予約を元に戻しました')).toBeInTheDocument()

    await waitFor(() => {
      const reviveCall = calls.find((call) => {
        return (
          call.url.pathname === `/api/sites/default/programs/${soon.programId}/intent` &&
          call.method === 'PUT' &&
          (call.body as { action?: string } | undefined)?.action === 'record'
        )
      })
      expect(reviveCall).toBeDefined()
    })

    // Undo 成功の invalidate による再取得（サーバーは未予約のまま）が実際に
    // 終わったあとも「取消」のままであることを見る --- ここが本題。
    // `setOptimisticReserved(programId, undefined)` を catch ではなく
    // finally（成功時にも消す）に動かすと、再取得後に一旦「予約」へ
    // ちらつき戻る退行をこの待ち合わせが捉える
    await waitFor(() => {
      const after = calls.filter((call) => call.url.pathname === '/api/reservations').length
      expect(after).toBeGreaterThan(reservationsCallsBeforeUndo)
    })
    expect(screen.getByRole('button', { name: '取消' })).toBeInTheDocument()
  })

  it('Undo が失敗すると、予約への復帰に失敗した旨のトーストが出て、行は「予約」ボタンに戻る（楽観状態の巻き戻し）', async () => {
    // reservations は可変にしておく --- 1 回目（取消）の成功を「サーバー側は
    // 本当に未予約になった」とみなし、以降の /api/reservations を空にする。
    // こうしないと（常に予約済みを返す静的スタブのままだと）Undo 失敗時に
    // `setOptimisticReserved(programId, undefined)` を消しても消しても
    // 同じ「取消」ボタンが出てしまい、巻き戻しの有無をテストが区別できない。
    const reservations = [reservation(soon.programId, 'ニュース7')]
    let putCalls = 0
    stubApi({
      ...programsRoutes,
      'GET /api/reservations': reservations,
      ...programRoutes([soon]),
      'PUT /api/sites/default/programs/:programId/intent': () => {
        putCalls++
        if (putCalls === 1) reservations.length = 0
        // 1 回目（取消）は成功させ、2 回目（Undo）だけ失敗させる
        return putCalls === 2 ? new Response(null, { status: 500 }) : undefined
      },
    })
    renderPage()

    await userEvent.click(await screen.findByRole('button', { name: '取消' }))
    await screen.findByRole('button', { name: '元に戻す' })
    await userEvent.click(screen.getByRole('button', { name: '元に戻す' }))

    expect(await screen.findByText('予約への復帰に失敗しました')).toBeInTheDocument()
    expect(screen.queryByText('予約を元に戻しました')).not.toBeInTheDocument()
    // サーバーは skip のまま（未予約）なので、楽観状態を戻さないと「取消」
    // ボタンのまま固まる（issue #453 の罠）。`setOptimisticReserved(programId,
    // undefined)` を削ると、ここが「取消」のまま残って落ちる。
    expect(await screen.findByRole('button', { name: '予約' })).toBeInTheDocument()
  })

  // レビュー指摘: `revive` が `.mutate(vars, {onSuccess, onError})` のままだと、
  // トーストは 6 秒生きる一方 busy/optimistic state はこのページ（ProgramsPage）
  // の component state でしかない。「取消 → 別ページへ移動 → まだ出ている
  // トーストの『元に戻す』を押す」で ProgramsPage がアンマウントされたあとに
  // Undo を押すと、`MutationObserver`（`@tanstack/query-core`）の
  // `hasListeners()` 判定により `onSuccess`/`onError` が一度も呼ばれず、
  // 成功も失敗も無音になる（実測で確認済み）。**この経路は遷移を挟まない
  // テストでは検出できない** --- 実際、上の 3 本は遷移を挟んでおらず、
  // `.mutate` のままでも緑のまま通っていた。ここでは実際にページを
  // アンマウントしてから Undo を押す。
  it('取消後に別ページへ遷移しても、トーストの「元に戻す」で予約が復帰する（ページをまたいだ Undo）', async () => {
    const { calls } = stubApi({
      ...programsRoutes,
      'GET /api/reservations': [reservation(soon.programId, 'ニュース7')],
      ...programRoutes([soon]),
    })
    const { router } = renderPage()

    await userEvent.click(await screen.findByRole('button', { name: '取消' }))
    expect(await screen.findByText('予約を取消しました')).toBeInTheDocument()

    // 別ページへ遷移する。ProgramsPage（と useReservationActions の
    // putIntent/deleteIntent フック）はここでアンマウントされる。
    await act(() => router.navigate({ to: '/reservations' }))
    await waitFor(() => expect(router.state.location.pathname).toBe('/reservations'))

    // トースト自体は ToastProvider（RouterProvider の外側）が持つので、
    // 遷移後も「元に戻す」は押せる。
    await userEvent.click(await screen.findByRole('button', { name: '元に戻す' }))
    expect(await screen.findByText('予約を元に戻しました')).toBeInTheDocument()

    const reviveCall = calls.find((call) => {
      return (
        call.url.pathname === `/api/sites/default/programs/${soon.programId}/intent` &&
        call.method === 'PUT' &&
        (call.body as { action?: string } | undefined)?.action === 'record'
      )
    })
    expect(reviveCall).toBeDefined()
  })

  it('予約成功トーストに「取消」と「設定」が並び、「設定」で予約詳細へ遷移する', async () => {
    stubApi({
      ...programsRoutes,
      ...programRoutes([soon]),
    })
    const { router } = renderPage()

    await userEvent.click(await screen.findByRole('button', { name: '予約' }))
    const message = await screen.findByText(`予約しました: ${soon.name}`)
    const toast = message.parentElement
    if (!toast) throw new Error('予約成功トーストが見つからない')

    expect(within(toast).getByRole('button', { name: '取消' })).toBeInTheDocument()
    await userEvent.click(within(toast).getByRole('button', { name: '設定' }))

    await waitFor(() =>
      expect(router.state.location.pathname).toBe(`/reservations/default/${soon.programId}`),
    )
  })

  // 予約成功トーストの「取消」action（`reserve` → `cancel`）も同じ
  // `MutationObserver` を共有しており、同じ無音故障を起こしうる
  // （Undo の対称性がこの issue の目的なので、片側だけ塞いで残すと
  // 「取消 → 別ページへ移動 → やっぱり戻す」だけが直って「予約 → 別ページへ
  // 移動 → やっぱり取消す」は無音のまま、という非対称が残ってしまう）。
  it('予約後に別ページへ遷移しても、トーストの「取消」で予約が取り消される（ページをまたいだ取消）', async () => {
    const { calls } = stubApi({
      ...programsRoutes,
      ...programRoutes([soon]),
    })
    const { router } = renderPage()

    await userEvent.click(await screen.findByRole('button', { name: '予約' }))
    expect(await screen.findByText(`予約しました: ${soon.name}`)).toBeInTheDocument()

    await act(() => router.navigate({ to: '/reservations' }))
    await waitFor(() => expect(router.state.location.pathname).toBe('/reservations'))

    await userEvent.click(await screen.findByRole('button', { name: '取消' }))
    expect(await screen.findByText('予約を取消しました')).toBeInTheDocument()

    const cancelCall = calls.find((call) => {
      return (
        call.url.pathname === `/api/sites/default/programs/${soon.programId}/intent` &&
        call.method === 'PUT' &&
        (call.body as { action?: string } | undefined)?.action === 'skip'
      )
    })
    expect(cancelCall).toBeDefined()
  })

  // ルール由来の予約は `PUT intent{record}` で戻すと「明示的に record を
  // 主張した予約」に変わり、以後ルールがマッチしなくなっても居座ってしまう
  // （`internal/api/handler.go` の source 導出）。厳密な逆操作は
  // `DELETE .../intent`（意見を取り下げてルール評価に戻す）。
  it('ルール由来の予約の Undo は DELETE .../intent を送る（PUT ではない）', async () => {
    const { calls } = stubApi({
      ...programsRoutes,
      'GET /api/reservations': [
        reservation(soon.programId, 'ニュース7', 'default', { source: 'rule', ruleId: 7 }),
      ],
      ...programRoutes([soon]),
    })
    renderPage()

    await userEvent.click(await screen.findByRole('button', { name: '取消' }))
    await userEvent.click(await screen.findByRole('button', { name: '元に戻す' }))
    expect(await screen.findByText('予約を元に戻しました')).toBeInTheDocument()

    await waitFor(() => {
      const intentCalls = calls.filter(
        (call) => call.url.pathname === `/api/sites/default/programs/${soon.programId}/intent`,
      )
      const reviveCall = intentCalls.find((call) => call.method === 'DELETE')
      expect(reviveCall).toBeDefined()
      expect(intentCalls.filter((call) => call.method === 'PUT')).toHaveLength(1)
    })
  })
})
