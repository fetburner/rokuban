import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { RouterProvider } from '@tanstack/react-router'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { recordingMedia } from '@/test/recording-media'
import { requireValue } from '@/test/require-value'

import {
  getGetEncodeQueueQueryKey,
  getGetStorageQueryKey,
  getListRecordingTimelineQueryKey,
  useListRecordingDropStats,
  type DropStat,
  type EncodeProfileSummary,
  type KeepRange,
  type Recording,
  type Rule,
  type Service,
} from '@/api/generated'
import { ToastProvider } from '@/components/toaster'
import { DropStatsTable } from '@/components/drop-stats-table'
import { recordingsPageSize } from '@/pages/recordings-list-query'
import { createLoadedAppRouter } from '@/test/app-router'

/**
 * Harness は DropStatsTable と同じクエリキーを共有する監視用の隣接要素を描画する。
 * 「種別が無い行に何も出ない」系の確認は、クエリが解決したあとの状態を見る必要が
 * あるため（解決前だと stats が空で通ってしまう）。
 */
function Harness({ recordingId, keepRanges }: { recordingId: number; keepRanges?: readonly KeepRange[] }) {
  const query = useListRecordingDropStats(recordingId)
  return (
    <>
      <div data-testid="query-status">{query.status}</div>
      <DropStatsTable recordingId={recordingId} keepRanges={keepRanges} />
    </>
  )
}

function renderTable(stats: DropStat[], recordingId = 7, keepRanges?: readonly KeepRange[]) {
  globalThis.fetch = vi.fn(() =>
    Promise.resolve(
      new Response(JSON.stringify(stats), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    ),
  ) as unknown as typeof fetch

  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 0 } },
  })
  return render(
    <QueryClientProvider client={queryClient}>
      <Harness recordingId={recordingId} keepRanges={keepRanges} />
    </QueryClientProvider>,
  )
}

const stat = (pid: number, pidType?: string): DropStat => ({
  pid,
  packets: 100,
  drops: 0,
  errors: 0,
  scrambled: 0,
  positions: [],
  ...(pidType === undefined ? {} : { pidType }),
})

describe('DropStatsTable', () => {
  it('PID 別統計を既定で閉じ、summary を押すと開く', async () => {
    renderTable([stat(0x100, 'video')])
    const details = (await screen.findByTestId('drop-stats-details')) as HTMLDetailsElement
    expect(details.open).toBe(false)
    fireEvent.click(details.querySelector('summary')!)
    expect(details.open).toBe(true)
    expect(details).toHaveTextContent('0x0100')
  })

  it('PID 種別が日本語のラベルで出る', async () => {
    renderTable([stat(0x100, 'video'), stat(0x110, 'audio'), stat(0x0, 'pat')])

    expect(await screen.findByText('映像')).toBeInTheDocument()
    expect(screen.getByText('音声')).toBeInTheDocument()
    expect(screen.getByText('PAT')).toBeInTheDocument()
  })

  it('種別が無い PID は空欄扱いになり、PID 自体は出る', async () => {
    renderTable([stat(0x200)])

    await screen.findByText('success')
    expect(screen.getByText('0x0200')).toBeInTheDocument()
    expect(screen.getAllByText('—')).toHaveLength(2)
    expect(screen.queryByText('映像')).not.toBeInTheDocument()
  })

  it('知らない種別はそのまま表示する（値の権威は Go 側）', async () => {
    renderTable([stat(0x300, 'ecm')])

    expect(await screen.findByText('ecm')).toBeInTheDocument()
  })

  it('ドロップ位置は録画開始からの経過と原本位置で出る', async () => {
    renderTable([
      {
        ...stat(0x100, 'video'),
        drops: 2,
        positions: [
          { byteOffset: 188, elapsedMs: 1000 },
          { byteOffset: 376 },
        ],
      },
    ])

    expect(await screen.findByText('録画開始からの経過')).toBeInTheDocument()
    expect(screen.getByText(/^0:01\.000/)).toBeInTheDocument()
    expect(screen.getByText(/byte 188/)).toBeInTheDocument()
    expect(screen.getByText(/時刻不明/)).toBeInTheDocument()
    expect(screen.queryByText(/件中/)).not.toBeInTheDocument()
  })

  it('放送時刻がある位置だけに放送時刻を添える', async () => {
    const broadcastAt = new Date(2026, 11, 23, 21, 3, 15).toISOString()
    renderTable([
      {
        ...stat(0x100, 'video'),
        drops: 2,
        positions: [
          { byteOffset: 188, elapsedMs: 1000, broadcastAt },
          { byteOffset: 376, elapsedMs: 2000 },
        ],
      },
    ])

    expect(await screen.findByText(/放送 約 21:03:15、byte 188/)).toBeInTheDocument()
    expect(screen.getByText('（byte 376）')).toBeInTheDocument()
    expect(screen.getAllByText(/放送 約/)).toHaveLength(1)
  })

  it('カット版の表示でも放送時刻を添える', async () => {
    const broadcastAt = new Date(2026, 11, 23, 21, 3, 15).toISOString()
    renderTable(
      [{ ...stat(0x100, 'video'), drops: 1, positions: [{ byteOffset: 188, elapsedMs: 1000, broadcastAt }] }],
      7,
      [{ startMs: 0, endMs: 10_000 }],
    )

    expect(await screen.findByText(/原本 0:01\.000、放送 約 21:03:15、byte 188/)).toBeInTheDocument()
  })

  it('カット版の keep 区間があれば、カット版の時刻を主に出して原本の経過時間を添え、切られた位置は「カット済み区間」にする', async () => {
    renderTable(
      [
        stat(0x0, 'pat'),
        {
          ...stat(0x100, 'video'),
          drops: 5,
          positions: [
            { byteOffset: 1, elapsedMs: 9_999 },
            { byteOffset: 2, elapsedMs: 10_000 },
            { byteOffset: 3, elapsedMs: 75_500 },
            { byteOffset: 4, elapsedMs: 100_000 },
            { byteOffset: 5 },
          ],
        },
      ],
      7,
      [{ startMs: 10_000, endMs: 100_000 }],
    )

    expect(await screen.findByText('カット版の時刻（原本の経過）')).toBeInTheDocument()
    const line = (byte: number) => screen.getByText(new RegExp(`byte ${byte}）`)).parentElement
    expect(line(1)).toHaveTextContent(/^カット済み区間 （原本 0:09\.999、byte 1）$/)
    expect(line(2)).toHaveTextContent(/^約 0:00 （原本 0:10\.000、byte 2）$/)
    expect(line(3)).toHaveTextContent(/^約 1:05 （原本 1:15\.500、byte 3）$/)
    expect(line(4)).toHaveTextContent(/^カット済み区間 （原本 1:40\.000、byte 4）$/)
    expect(line(5)).toHaveTextContent(/^時刻不明 （byte 5）$/)
    // 位置が別の行になるので、ドロップが無い PID の「—」は出さない。
    expect(screen.queryByText('—')).not.toBeInTheDocument()
  })

  it('保存上限に達した PID は真の件数と表示件数を分ける', async () => {
    renderTable([
      {
        pid: 0x100,
        packets: 100,
        drops: 214,
        errors: 0,
        scrambled: 0,
        positions: [{ byteOffset: 188, elapsedMs: 1000 }],
      },
    ])

    expect(await screen.findByText('214 件中 1 件を表示')).toBeInTheDocument()
  })

  it('この機能より前に ingest された録画は位置が 0 件でも「N 件中 0 件」を出さない', async () => {
    renderTable([
      {
        ...stat(0x100, 'video'),
        drops: 214,
        positions: [],
      },
    ])

    expect(await screen.findByText('位置は未採取')).toBeInTheDocument()
    expect(screen.queryByText(/件中/)).not.toBeInTheDocument()
  })
})

const sampleRecording = (overrides: Partial<Recording> = {}): Recording => ({
  id: 1,
  site: 'default',
  source: 'manual',
  serviceName: 'ＯＨＫ',
  channelType: 'GR',
  channel: '27',
  networkId: 32678,
  serviceId: 5168,
  eventId: 1,
  title: 'ライブラリの録画',
  startAt: '2026-01-01T12:00:00Z',
  durationMs: 1_800_000,
  status: 'finished',
  keepOriginal: 'always',
  media: recordingMedia(overrides.id ?? 1, overrides.encodedAssets),
  cmDetection: { state: 'disabled' },
  createdAt: '2026-01-01T12:30:00Z',
  ...overrides,
})

const sampleRule = (overrides: Partial<Rule> = {}): Rule => ({
  id: 5,
  name: 'サンプルルール',
  enabled: true,
  priority: 0,
  keepOriginal: 'always',
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
  ...overrides,
})

const sampleService = (overrides: Partial<Service> = {}): Service => ({
  id: (overrides.networkId ?? 32736) * 100_000 + (overrides.serviceId ?? 5168),
  networkId: 32736,
  serviceId: 5168,
  name: 'ＯＨＫ',
  channelType: 'GR',
  channel: '27',
  remoteControlKeyId: 1,
  hasLogoData: false,
  hasPrograms: true,
  ...overrides,
})

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(body === null ? null : JSON.stringify(body), {
    status,
    headers: body === null ? undefined : { 'Content-Type': 'application/json' },
  })
}

/**
 * FakeRecordingsServer は `/api/recordings` 周りの一連の操作を状態を持って
 * シミュレートする。invalidate 経由の再取得（削除・復元・完全削除の後に
 * 一覧が変わること）を「トーストが出た」ではなく「一覧が実際に変わった」で
 * 確かめるために、GET のたびに現在の状態を返す必要がある。
 *
 * 絞り込みは `q`（title 部分一致）・`status`・`source`・`ruleId` だけを実際に
 * 反映する。`genre` / `serviceId` / `from` / `to` は Recording 型に無い
 * （または実サーバーの絞り込みロジックを複製する価値が無い）ため、
 * リクエストの URL パラメータを見て「正しく送られたか」だけを確認する
 * （録画一覧側のテストで実施）。
 */
function createFakeRecordingsServer(options: {
  library?: Recording[]
  trash?: Recording[]
  sites?: string[]
  services?: Service[]
  encodeProfiles?: EncodeProfileSummary[]
  encodeQueue?: { queued: number; running: number; awaitingReview: number }
  rules?: Rule[]
  // encodePostResponse は POST /api/recordings/{id}/encode-profiles の応答を
  // 差し替える（既定は 204 成功）。409 のときサーバーの英語文字列を UI が
  // そのまま出さないことを確認するテスト用。
  encodePostResponse?: () => Response
  // deleteResponse / restoreResponse / purgeResponse は各 mutation の応答を ID ごとに
  // 差し替える（既定は成功）。一括操作の部分成功を確認するため ID を渡す。
  deleteResponse?: (id: number) => Response | undefined
  restoreResponse?: (id: number) => Response | undefined
  purgeResponse?: (id: number) => Response | undefined
}) {
  let library = [...(options.library ?? [])]
  let trash = [...(options.trash ?? [])]
  const sites = options.sites ?? ['default']
  const services = options.services ?? [sampleService()]
  const encodeProfiles = options.encodeProfiles ?? []
  const encodeQueue = options.encodeQueue ?? { queued: 0, running: 0, awaitingReview: 0 }
  const rules = options.rules ?? []
  const encodePostResponse = options.encodePostResponse
  const deleteResponse = options.deleteResponse
  const restoreResponse = options.restoreResponse
  const purgeResponse = options.purgeResponse

  function paginate(url: URL, all: Recording[]): Recording[] {
    const q = url.searchParams.get('q')
    const status = url.searchParams.get('status')
    const source = url.searchParams.get('source')
    const ruleId = url.searchParams.get('ruleId')
    const order = url.searchParams.get('order') ?? 'desc'
    const limit = Number(url.searchParams.get('limit') ?? '50')
    const before = url.searchParams.get('before')
    const beforeId = url.searchParams.get('beforeId')

    let items = all.filter((r) => {
      if (q !== null && !r.title.includes(q)) return false
      if (status !== null && r.status !== status) return false
      if (source !== null && r.source !== source) return false
      if (ruleId !== null && String(r.ruleId ?? '') !== ruleId) return false
      return true
    })

    items = [...items].sort((a, b) => {
      const diff = new Date(a.startAt).getTime() - new Date(b.startAt).getTime()
      const primary = order === 'asc' ? diff : -diff
      if (primary !== 0) return primary
      return order === 'asc' ? a.id - b.id : b.id - a.id
    })

    if (before !== null && beforeId !== null) {
      const beforeTime = new Date(before).getTime()
      const beforeIdNum = Number(beforeId)
      items = items.filter((r) => {
        const t = new Date(r.startAt).getTime()
        if (order === 'asc') return t > beforeTime || (t === beforeTime && r.id > beforeIdNum)
        return t < beforeTime || (t === beforeTime && r.id < beforeIdNum)
      })
    }

    return items.slice(0, limit)
  }

  const fetchMock = vi.fn((input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input), 'http://localhost')
    const method = init?.method ?? 'GET'

    if (url.pathname === '/api/breakers') return Promise.resolve(jsonResponse([]))
    if (url.pathname === '/api/capabilities') return Promise.resolve(jsonResponse({ live: true, cmDetect: false }))
    // サイトレジストリを先に解決する。
    if (url.pathname === '/api/sites') return Promise.resolve(jsonResponse(sites))
    if (/^\/api\/sites\/[^/]+\/services$/.test(url.pathname)) {
      return Promise.resolve(jsonResponse(services))
    }
    if (url.pathname === '/api/encode-profiles') return Promise.resolve(jsonResponse(encodeProfiles))
    if (url.pathname === '/api/encode-queue') return Promise.resolve(jsonResponse(encodeQueue))
    if (url.pathname === '/api/rules' && method === 'GET') return Promise.resolve(jsonResponse(rules))

    if (url.pathname === '/api/recordings' && method === 'GET') {
      const trashParam = url.searchParams.get('trash') === 'true'
      const page = paginate(url, trashParam ? trash : library)
      return Promise.resolve(jsonResponse(page))
    }

    const deleteMatch = /^\/api\/recordings\/(\d+)$/.exec(url.pathname)
    if (deleteMatch && method === 'DELETE') {
      const id = Number(deleteMatch[1])
      const overridden = deleteResponse?.(id)
      if (overridden) return Promise.resolve(overridden)
      const idx = library.findIndex((r) => r.id === id)
      if (idx === -1) return Promise.resolve(jsonResponse({ error: 'not found' }, 404))
      const moved = requireValue(library.splice(idx, 1).at(0))
      trash = [...trash, { ...moved, deletedAt: '2026-01-05T00:00:00Z' }]
      return Promise.resolve(jsonResponse(null, 204))
    }

    const restoreMatch = /^\/api\/recordings\/(\d+)\/restore$/.exec(url.pathname)
    if (restoreMatch && method === 'POST') {
      const id = Number(restoreMatch[1])
      const overridden = restoreResponse?.(id)
      if (overridden) return Promise.resolve(overridden)
      const idx = trash.findIndex((r) => r.id === id)
      if (idx === -1) return Promise.resolve(jsonResponse({ error: 'not found' }, 404))
      const moved = requireValue(trash.splice(idx, 1).at(0))
      const { deletedAt: _deletedAt, ...rest } = moved
      library = [...library, rest]
      return Promise.resolve(jsonResponse(null, 204))
    }

    const purgeMatch = /^\/api\/recordings\/(\d+)\/purge$/.exec(url.pathname)
    if (purgeMatch && method === 'POST') {
      const id = Number(purgeMatch[1])
      const overridden = purgeResponse?.(id)
      if (overridden) return Promise.resolve(overridden)
      trash = trash.filter((r) => r.id !== id)
      return Promise.resolve(jsonResponse(null, 204))
    }

    const encodeMatch = /^\/api\/recordings\/(\d+)\/encode-profiles$/.exec(url.pathname)
    if (encodeMatch && method === 'POST') {
      if (encodePostResponse) return Promise.resolve(encodePostResponse())
      const id = Number(encodeMatch[1])
      const body: { profiles?: string[] } = init?.body ? JSON.parse(String(init.body)) : {}
      library = library.map((r) =>
        r.id === id
          ? { ...r, encodeProfiles: [...(r.encodeProfiles ?? []), ...(body.profiles ?? [])] }
          : r,
      )
      return Promise.resolve(jsonResponse(null, 204))
    }

    if (/^\/api\/recordings\/\d+\/drop-stats$/.test(url.pathname)) {
      return Promise.resolve(jsonResponse([]))
    }

    throw new Error(`unexpected fetch: ${method} ${url.pathname}`)
  })

  globalThis.fetch = fetchMock as unknown as typeof fetch

  return {
    fetchMock,
    get library() {
      return library
    },
    get trash() {
      return trash
    },
  }
}

/**
 * renderPage は本物の routeTree（`@/routes`）で `RecordingsPage` を描く。
 *
 * `useSearch` / `useNavigate` / `Link` を使うため、`renderInRouter`
 * （最小限のアドホックなルート木）ではなく実際の `/recordings` ルート定義
 * （`validateSearch` を含む）を使う必要がある --- 検索条件の URL 往復を
 * 検証したいので、検証ロジックそのものを持たないルートでは意味がない。
 */
async function renderPage(path: string | string[] = '/recordings') {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const router = await createLoadedAppRouter(typeof path === 'string' ? [path] : path)
  render(
    <QueryClientProvider client={queryClient}>
      <ToastProvider>
        <RouterProvider router={router as never} />
      </ToastProvider>
    </QueryClientProvider>,
  )
  return { queryClient, router }
}

/** recordingsRequests は `/api/recordings` への GET 呼び出しの URL 一覧を返す。 */
function recordingsRequests(fetchMock: ReturnType<typeof vi.fn>): URL[] {
  return fetchMock.mock.calls
    .map((call) => new URL(String(call[0]), 'http://localhost'))
    .filter((url) => url.pathname === '/api/recordings')
}

function mutationIds(fetchMock: ReturnType<typeof vi.fn>, suffix = '', method = 'POST'): number[] {
  const pattern = new RegExp(`^/api/recordings/(\\d+)${suffix}$`)
  return fetchMock.mock.calls.flatMap((call) => {
    const match = pattern.exec(new URL(String(call[0]), 'http://localhost').pathname)
    const init = call[1] as RequestInit | undefined
    return match && (init?.method ?? 'GET') === method ? [Number(match[1])] : []
  })
}

describe('RecordingsPage タブ', () => {
  it('/recordings?tab=trash で開くとごみ箱を表示する', async () => {
    createFakeRecordingsServer({
      library: [sampleRecording()],
      trash: [sampleRecording({ id: 2, title: '捨てた録画', deletedAt: '2026-01-02T00:00:00Z' })],
    })

    await renderPage('/recordings?tab=trash')

    expect(await screen.findByText('捨てた録画')).toBeInTheDocument()
    expect(screen.queryByText('ライブラリの録画')).not.toBeInTheDocument()
  })

  it('ライブラリとごみ箱を切り替え、ごみ箱一覧を trash=true で取る', async () => {
    const user = userEvent.setup()
    const server = createFakeRecordingsServer({
      library: [sampleRecording()],
      trash: [sampleRecording({ id: 2, title: '捨てた録画', deletedAt: '2026-01-02T00:00:00Z' })],
    })

    await renderPage()

    expect(await screen.findByText('ライブラリの録画')).toBeInTheDocument()
    expect(screen.queryByText('捨てた録画')).not.toBeInTheDocument()

    expect(screen.getByRole('button', { name: 'ライブラリ' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: 'ごみ箱' })).toHaveAttribute('aria-pressed', 'false')

    await user.click(screen.getByRole('button', { name: 'ごみ箱' }))

    expect(await screen.findByText('捨てた録画')).toBeInTheDocument()
    expect(screen.queryByText('ライブラリの録画')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'ライブラリ' })).toHaveAttribute('aria-pressed', 'false')
    expect(screen.getByRole('button', { name: 'ごみ箱' })).toHaveAttribute('aria-pressed', 'true')

    const trashCalls = recordingsRequests(server.fetchMock).filter(
      (url) => url.searchParams.get('trash') === 'true',
    )
    expect(trashCalls.length).toBeGreaterThan(0)
  })

  it('タブ切替を replace し、戻ると前の直リンクへ戻る', async () => {
    const user = userEvent.setup()
    createFakeRecordingsServer({
      library: [sampleRecording({ title: 'マッチする録画' })],
      trash: [sampleRecording({ id: 9, title: 'マッチする録画', deletedAt: '2026-01-02T00:00:00Z' })],
    })

    const { router } = await renderPage(['/recordings?genre=7', '/recordings?q=マッチ'])
    await screen.findByText('マッチする録画')
    const initialHistoryLength = router.history.length

    await user.click(screen.getByRole('button', { name: 'ごみ箱' }))
    await waitFor(() => {
      expect(router.state.location.search).toMatchObject({ q: 'マッチ', tab: 'trash' })
    })
    expect(router.history.length).toBe(initialHistoryLength)

    await user.click(screen.getByRole('button', { name: 'ライブラリ' }))
    await waitFor(() => {
      expect(router.state.location.search.q).toBe('マッチ')
      expect(router.state.location.search.tab).toBeUndefined()
    })
    expect(router.history.length).toBe(initialHistoryLength)

    await act(async () => router.history.back())
    await waitFor(() => {
      expect(router.state.location.pathname).toBe('/recordings')
      expect(router.state.location.search).toEqual({ genre: 7 })
    })
    expect(router.history.length).toBe(initialHistoryLength)
  })

  // M3-25（#137）で useInfiniteQuery に置き換えた。繋ぎの固定 limit（200、
  // M3-24/#136 の申し送り）は外れ、既定ページサイズ（50）を明示的に渡す形になる。
  it('limit は 200 に固定しない（頭打ちの繋ぎを外した後の形）', async () => {
    const server = createFakeRecordingsServer({ library: [sampleRecording()] })

    await renderPage()

    expect(await screen.findByText('ライブラリの録画')).toBeInTheDocument()

    const calls = recordingsRequests(server.fetchMock)
    expect(calls.length).toBeGreaterThan(0)
    for (const url of calls) {
      expect(url.searchParams.get('limit')).not.toBe('200')
    }
  })

  it('ごみ箱の GET が空配列を返すと「ごみ箱は空です」を出す', async () => {
    const user = userEvent.setup()
    createFakeRecordingsServer({ library: [sampleRecording()], trash: [] })

    await renderPage()

    expect(await screen.findByText('ライブラリの録画')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'ごみ箱' }))

    expect(await screen.findByText('ごみ箱は空です')).toBeInTheDocument()
    expect(screen.queryByText('ライブラリの録画')).not.toBeInTheDocument()
  })

  it('ライブラリ/ごみ箱を切り替えても検索条件は保持される', async () => {
    const user = userEvent.setup()
    createFakeRecordingsServer({
      library: [sampleRecording({ title: 'マッチする録画' })],
      trash: [sampleRecording({ id: 9, title: 'マッチする録画', deletedAt: '2026-01-02T00:00:00Z' })],
    })

    const { router } = await renderPage()
    await screen.findByText('マッチする録画')

    const input = screen.getByRole('searchbox', { name: '番組名・説明で検索' })
    await user.type(input, 'マッチ')

    await waitFor(() =>
      expect(router.state.location.search).toMatchObject({ q: 'マッチ' }),
    )

    await user.click(screen.getByRole('button', { name: 'ごみ箱' }))
    await screen.findByText('マッチする録画')

    expect(router.state.location.search).toMatchObject({ q: 'マッチ' })
  })
})

/**
 * renderPrefetchedPage は本番（`main.tsx`）と同じく queryClient を context に渡したルーターで開く。
 * ルートの loader が最初のページを先読みし、画面は同じキャッシュを使う形を確かめる。
 */
async function renderPrefetchedPage(path: string) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 30_000 } } })
  const router = await createLoadedAppRouter([path], { context: { queryClient } })
  return {
    queryClient,
    router,
    render: () =>
      render(
        <QueryClientProvider client={queryClient}>
          <ToastProvider>
            <RouterProvider router={router as never} />
          </ToastProvider>
        </QueryClientProvider>,
      ),
  }
}

/**
 * listRequests は一覧の本体（1 ページ `recordingsPageSize` 件）の GET だけを返す。殻の部品が別の条件
 * （`status=finished&limit=20`）で録画を取るので、件数で取り直しを見るときはそれを除く。
 */
function listRequests(fetchMock: ReturnType<typeof vi.fn>): URL[] {
  return recordingsRequests(fetchMock).filter((url) => url.searchParams.get('limit') === String(recordingsPageSize))
}

function rulesRequests(fetchMock: ReturnType<typeof vi.fn>): number {
  return fetchMock.mock.calls.filter((call) => {
    const url = new URL(String(call[0]), 'http://localhost')
    return url.pathname === '/api/rules' && (call[1]?.method ?? 'GET') === 'GET'
  }).length
}

describe('RecordingsPage 最初のページの先読み', () => {
  it('画面を描く前に一覧を取り始め、画面は同じ結果を使って取り直さない', async () => {
    const server = createFakeRecordingsServer({ library: [sampleRecording()] })
    const page = await renderPrefetchedPage('/recordings')

    await waitFor(() => expect(listRequests(server.fetchMock)).toHaveLength(1))

    page.render()
    expect(await screen.findByText('ライブラリの録画')).toBeInTheDocument()
    await waitFor(() => expect(page.queryClient.isFetching()).toBe(0))
    expect(listRequests(server.fetchMock)).toHaveLength(1)
  })

  it('検索条件とごみ箱のタブも画面と同じ条件で先読みする', async () => {
    const server = createFakeRecordingsServer({
      trash: [sampleRecording({ id: 2, title: '捨てた録画', deletedAt: '2026-01-02T00:00:00Z' })],
    })
    const page = await renderPrefetchedPage('/recordings?tab=trash&q=' + encodeURIComponent('捨て'))

    await waitFor(() => expect(listRequests(server.fetchMock)).toHaveLength(1))
    const [prefetched] = listRequests(server.fetchMock)
    expect(prefetched?.searchParams.get('trash')).toBe('true')
    expect(prefetched?.searchParams.get('q')).toBe('捨て')

    page.render()
    expect(await screen.findByText('捨てた録画')).toBeInTheDocument()
    await waitFor(() => expect(page.queryClient.isFetching()).toBe(0))
    expect(listRequests(server.fetchMock)).toHaveLength(1)
  })

  it('ルールで絞るときはルール一覧も先読みし、一覧が出たときにはチップがルール名で出る', async () => {
    const server = createFakeRecordingsServer({
      library: [sampleRecording({ ruleId: 8 })],
      rules: [sampleRule({ id: 8, name: '先読みのルール' })],
    })
    const page = await renderPrefetchedPage('/recordings?ruleId=8')

    await waitFor(() => expect(rulesRequests(server.fetchMock)).toBe(1))
    page.render()
    expect(await screen.findByText('ライブラリの録画')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'ルール: 先読みのルール' })).toBeInTheDocument()
    await waitFor(() => expect(page.queryClient.isFetching()).toBe(0))
    expect(rulesRequests(server.fetchMock)).toBe(1)
  })

  it('画面の中で検索を変えても、loader からは取り直さない', async () => {
    createFakeRecordingsServer({ library: [sampleRecording()] })
    const page = await renderPrefetchedPage('/recordings')
    page.render()
    expect(await screen.findByText('ライブラリの録画')).toBeInTheDocument()

    const prefetch = vi.spyOn(page.queryClient, 'prefetchInfiniteQuery')
    await act(() => page.router.navigate({ to: '/recordings', search: { q: 'ライブラリ' } }))
    await waitFor(() => expect(page.router.state.status).toBe('idle'))
    expect(prefetch).not.toHaveBeenCalled()
  })

  it('ホバーの先読み（preload）では一覧を取らない', async () => {
    const server = createFakeRecordingsServer({ library: [sampleRecording()] })
    const page = await renderPrefetchedPage('/')
    server.fetchMock.mockClear()

    await page.router.preloadRoute({ to: '/recordings' })
    expect(listRequests(server.fetchMock)).toHaveLength(0)
  })

  it('ホバーで preload した後にクリックで入っても、一覧を先読みする', async () => {
    const server = createFakeRecordingsServer({ library: [sampleRecording()] })
    const page = await renderPrefetchedPage('/')
    server.fetchMock.mockClear()

    await page.router.preloadRoute({ to: '/recordings' })
    expect(listRequests(server.fetchMock)).toHaveLength(0)
    const prefetch = vi.spyOn(page.queryClient, 'prefetchInfiniteQuery')
    await act(() => page.router.navigate({ to: '/recordings' }))

    expect(prefetch).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(listRequests(server.fetchMock)).toHaveLength(1))
  })
})

// issue #311: 録画一覧の常時「再生」列をやめ、行本体を詳細（/recordings/$id）への
// リンクにする。視聴・削除・エンコードは詳細ページに寄せる（一覧はインライン展開も
// プレイヤーも持たない）。詳細ページ側の同等の挙動は recording-detail.test.tsx。
describe('RecordingsPage 行は詳細へのリンク (issue #311)', () => {
  it('再生可能な行は常時の再生ボタンを持たず、/recordings/$id へのリンクになる', async () => {
    createFakeRecordingsServer({
      library: [
        sampleRecording({
          id: 3,
          title: '再生できる録画',
          encodedAssets: [{ profile: 'web', sizeBytes: 500_000 }],
          sizeBytes: 1_000_000,
        }),
      ],
    })

    await renderPage()

    const link = await screen.findByRole('link', { name: '再生できる録画' })
    expect(link).toHaveAttribute('href', '/recordings/3')
    // 常時の「再生」列（`${title}を再生`）は無い
    expect(screen.queryByRole('button', { name: /を再生$/ })).not.toBeInTheDocument()
    // 一覧はプレイヤーを抱えない（詳細に寄せる。.play() 相当も走らない）
    expect(document.querySelector('video')).not.toBeInTheDocument()
  })

  it('ごみ箱の行も詳細へリンクする', async () => {
    const user = userEvent.setup()
    createFakeRecordingsServer({
      trash: [sampleRecording({ id: 9, title: '捨てた録画', deletedAt: '2026-01-02T00:00:00Z' })],
    })

    await renderPage()

    await user.click(await screen.findByRole('button', { name: 'ごみ箱' }))

    const link = await screen.findByRole('link', { name: '捨てた録画' })
    expect(link).toHaveAttribute('href', '/recordings/9')
  })

  it('encoded が無い行も詳細へリンクする（原本だけでも）', async () => {
    createFakeRecordingsServer({
      library: [
        sampleRecording({ id: 32, title: 'エンコード無し録画', encodedAssets: [], sizeBytes: 1_000_000 }),
      ],
    })

    await renderPage()

    const link = await screen.findByRole('link', { name: 'エンコード無し録画' })
    expect(link).toHaveAttribute('href', '/recordings/32')
  })
})

describe('RecordingsPage 複数選択と一括操作', () => {
  it('編集モード中だけ checkbox を出し、行と checkbox で 1 回ずつ選択を切り替える', async () => {
    const user = userEvent.setup()
    createFakeRecordingsServer({
      library: [sampleRecording(), sampleRecording({ id: 2, title: '二つ目の録画' })],
    })

    await renderPage()
    await screen.findByText('ライブラリの録画')

    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '選択' }))

    const checkbox = screen.getByRole('checkbox', { name: 'ライブラリの録画を選択' })
    const row = checkbox.closest('[role="option"]')
    expect(row).toHaveAttribute('aria-selected', 'false')
    expect(screen.queryByRole('link', { name: 'ライブラリの録画' })).not.toBeInTheDocument()

    await user.click(row as HTMLElement)
    expect(checkbox).toBeChecked()
    expect(row).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByText('1 件を選択中')).toBeInTheDocument()

    await user.click(checkbox)
    expect(checkbox).not.toBeChecked()
    expect(row).toHaveAttribute('aria-selected', 'false')
    expect(screen.getByText('0 件を選択中')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'キャンセル' }))
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'ライブラリの録画' })).toBeInTheDocument()
  })

  it('読み込み済みと明記した全選択で現在の行だけを選ぶ', async () => {
    const user = userEvent.setup()
    createFakeRecordingsServer({
      library: [sampleRecording(), sampleRecording({ id: 2, title: '二つ目の録画' })],
    })

    await renderPage()
    await screen.findByText('二つ目の録画')
    await user.click(screen.getByRole('button', { name: '選択' }))
    await user.click(screen.getByRole('button', { name: '読み込み済みの 2 件を選択' }))

    expect(screen.getByText('2 件を選択中')).toBeInTheDocument()
    expect(screen.getAllByRole('checkbox')).toHaveLength(2)
    expect(screen.getAllByRole('checkbox').every((checkbox) => (checkbox as HTMLInputElement).checked)).toBe(true)
  })

  // ホームの時間軸（/api/recordings/timeline）は一覧と別の名前付きキャッシュで、
  // 先頭要素ごとに一致する invalidate では巻き込まれない。一括で移した録画が
  // 時間軸に残らないよう、一括操作のあとに明示的に捨てていることを見る。
  it('一括でごみ箱へ移すと、ホームの時間軸のキャッシュも捨てる', async () => {
    const user = userEvent.setup()
    createFakeRecordingsServer({ library: [sampleRecording()] })

    const { queryClient } = await renderPage()
    await screen.findByText('ライブラリの録画')
    const timelineKey = getListRecordingTimelineQueryKey({ status: 'finished', limit: 200 })
    queryClient.setQueryData<unknown>(timelineKey, [])
    expect(queryClient.getQueryState(timelineKey)?.isInvalidated).toBe(false)

    await user.click(screen.getByRole('button', { name: '選択' }))
    await user.click(screen.getByRole('button', { name: '読み込み済みの 1 件を選択' }))
    await user.click(screen.getByRole('button', { name: 'ごみ箱へ' }))

    await waitFor(() => expect(queryClient.getQueryState(timelineKey)?.isInvalidated).toBe(true))
  })

  it('ごみ箱送りは全件を試し、成功分だけ Undo して失敗本文を別に出す', async () => {
    const user = userEvent.setup()
    const server = createFakeRecordingsServer({
      library: [
        sampleRecording(),
        sampleRecording({ id: 2, title: '失敗する録画' }),
        sampleRecording({ id: 3, title: '三つ目の録画' }),
      ],
      deleteResponse: (id) =>
        id === 2 ? jsonResponse({ error: 'disk busy' }, 500) : undefined,
      restoreResponse: (id) =>
        id === 3 ? jsonResponse({ error: 'recording conflict' }, 409) : undefined,
    })

    await renderPage()
    await screen.findByText('三つ目の録画')
    await user.click(screen.getByRole('button', { name: '選択' }))
    await user.click(screen.getByRole('button', { name: '読み込み済みの 3 件を選択' }))
    await user.click(screen.getByRole('button', { name: 'ごみ箱へ' }))

    await waitFor(() => expect(mutationIds(server.fetchMock, '', 'DELETE').sort()).toEqual([1, 2, 3]))
    await waitFor(() => expect(screen.queryByText('ライブラリの録画')).not.toBeInTheDocument())
    expect(screen.queryByText('三つ目の録画')).not.toBeInTheDocument()
    expect(screen.getByText('失敗する録画')).toBeInTheDocument()
    expect(screen.getByText('2 件をごみ箱へ移動')).toBeInTheDocument()
    expect(screen.getByText(/1 件をごみ箱へ移動できませんでした: disk busy/)).toBeInTheDocument()
    expect(screen.getByText('1 件を選択中')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: '元に戻す' }))

    await waitFor(() => expect(mutationIds(server.fetchMock, '/restore').sort()).toEqual([1, 3]))
    expect(await screen.findByText('ライブラリの録画')).toBeInTheDocument()
    expect(screen.queryByText('三つ目の録画')).not.toBeInTheDocument()
    expect(screen.getByText(/1 件を元に戻せませんでした: recording conflict/)).toBeInTheDocument()
  })

  it('ごみ箱の選択分をまとめて復元する', async () => {
    const user = userEvent.setup()
    const server = createFakeRecordingsServer({
      trash: [
        sampleRecording({ deletedAt: '2026-01-02T00:00:00Z' }),
        sampleRecording({ id: 2, title: '二つ目の録画', deletedAt: '2026-01-02T00:00:00Z' }),
      ],
    })

    await renderPage('/recordings?tab=trash')
    await screen.findByText('二つ目の録画')
    await user.click(screen.getByRole('button', { name: '選択' }))
    await user.click(screen.getByRole('button', { name: '読み込み済みの 2 件を選択' }))
    await user.click(screen.getByRole('button', { name: '復元' }))

    await waitFor(() => expect(mutationIds(server.fetchMock, '/restore').sort()).toEqual([1, 2]))
    expect(await screen.findByText('ごみ箱は空です')).toBeInTheDocument()
  })

  it('完全削除は件数付き dialog で確認してから全件へ送る', async () => {
    const user = userEvent.setup()
    const server = createFakeRecordingsServer({
      trash: [
        sampleRecording({ deletedAt: '2026-01-02T00:00:00Z' }),
        sampleRecording({ id: 2, title: '二つ目の録画', deletedAt: '2026-01-02T00:00:00Z' }),
      ],
    })

    await renderPage('/recordings?tab=trash')
    await screen.findByText('二つ目の録画')
    await user.click(screen.getByRole('button', { name: '選択' }))
    await user.click(screen.getByRole('button', { name: '読み込み済みの 2 件を選択' }))
    await user.click(screen.getByRole('button', { name: '完全削除' }))

    expect(await screen.findByRole('alertdialog', { name: '2 件を完全削除しますか？' })).toBeInTheDocument()
    expect(mutationIds(server.fetchMock, '/purge')).toEqual([])

    // 取り返しがつかない操作の確定は destructive（issue #467、
    // alert-dialog.tsx の規約。variant を外すと落ちる）。
    const confirmButton = screen.getByRole('button', { name: '完全削除を予約する' })
    expect(confirmButton).toHaveClass('text-destructive')

    await user.click(confirmButton)

    await waitFor(() => expect(mutationIds(server.fetchMock, '/purge').sort()).toEqual([1, 2]))
    expect(await screen.findByText('ごみ箱は空です')).toBeInTheDocument()
  })
})

// issue #283 / #577: 多サイトでは行に site を出す（同じ (networkId, serviceId) を
// 2 サイトで受けたとき、行を見分ける材料が site しか無い）。単一サイトでは
// 「default」がノイズになるだけなので出さない。レジストリから消えた site は
// 録画行自身の値を使って表示する。
describe('RecordingsPage 行の site 表示 (issue #283, #577)', () => {
  it('複数サイトのときは各行に site を出す', async () => {
    createFakeRecordingsServer({
      sites: ['default', 'site2'],
      library: [sampleRecording({ id: 5, title: 'site2 の録画', site: 'site2' })],
    })

    await renderPage()

    const row = (await screen.findByRole('link', { name: 'site2 の録画' })).closest('div')
    expect(within(row as HTMLElement).getByText('site2')).toBeInTheDocument()
  })

  it('単一サイトのときは site を出さない（default はノイズ）', async () => {
    createFakeRecordingsServer({
      sites: ['default'],
      library: [sampleRecording({ id: 6, title: '単一サイトの録画', site: 'default' })],
    })

    await renderPage()

    await screen.findByRole('link', { name: '単一サイトの録画' })
    expect(screen.queryByText('default')).not.toBeInTheDocument()
  })

  it('レジストリから消えた site の録画にも site を出す', async () => {
    createFakeRecordingsServer({
      sites: ['default'],
      library: [sampleRecording({ id: 7, title: '旧 site の録画', site: 'site2' })],
    })

    await renderPage()
    const row = (await screen.findByRole('link', { name: '旧 site の録画' })).closest('div')
    expect(within(row as HTMLElement).getByText('site2')).toBeInTheDocument()
  })

  it('2 ページ目で別 site の行が来ると、既に表示中の 1 ページ目の行にも site が生える', async () => {
    const user = userEvent.setup()
    // 1 ページ目 50 件は全部 default、2 ページ目（1 件）だけレジストリに無い
    // site2（id=1 が最古で最後のページに来る）。
    const many = Array.from({ length: 51 }, (_, i) =>
      sampleRecording({
        id: i + 1,
        title: `録画${i + 1}`,
        site: i === 0 ? 'site2' : 'default',
        startAt: new Date(Date.parse('2026-01-01T00:00:00Z') + i * 60_000).toISOString(),
      }),
    )
    createFakeRecordingsServer({ sites: ['default'], library: many })

    await renderPage()

    await screen.findByText('録画51')
    // まだ 1 ページ目しか読んでおらず site の和集合が default のみ（1 件）なので出ない。
    expect(screen.queryByText('default')).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'さらに読み込む' }))

    await screen.findByText('録画1')
    const oldRow = (await screen.findByRole('link', { name: '録画51' })).closest('div')
    expect(within(oldRow as HTMLElement).getByText('default')).toBeInTheDocument()
  })
})

describe('RecordingsPage エンコード待機列', () => {
  it('ジョブ件数を表示し、待機中・実行中で録画一覧を絞り込める', async () => {
    const user = userEvent.setup()
    const server = createFakeRecordingsServer({
      library: [sampleRecording()],
      encodeQueue: { queued: 3, running: 1, awaitingReview: 2 },
    })
    const { router } = await renderPage()

    await screen.findByText('ライブラリの録画')
    const queued = await screen.findByRole('button', { name: '待機中 3件' })
    expect(screen.getByRole('button', { name: '実行中 1件' })).toBeInTheDocument()

    await user.click(queued)

    await waitFor(() => expect(router.state.location.search).toMatchObject({ encodeState: 'queued' }))
    await waitFor(() => {
      expect(
        recordingsRequests(server.fetchMock).some(
          (url) => url.searchParams.get('encodeState') === 'queued',
        ),
      ).toBe(true)
    })

    const awaitingReview = screen.getByRole('button', { name: '確認待ち 2件' })
    await user.click(awaitingReview)

    await waitFor(() =>
      expect(router.state.location.search).toMatchObject({ encodeState: 'awaiting_review' }),
    )
    await waitFor(() => {
      expect(
        recordingsRequests(server.fetchMock).some(
          (url) => url.searchParams.get('encodeState') === 'awaiting_review',
        ),
      ).toBe(true)
    })

    await user.click(awaitingReview)
    await waitFor(() => {
      expect(router.state.location.search.encodeState).toBeUndefined()
    })
  })

  it('確認待ちは 0 件でも表示する', async () => {
    createFakeRecordingsServer({ encodeQueue: { queued: 0, running: 0, awaitingReview: 0 } })

    await renderPage()

    expect(await screen.findByRole('button', { name: '確認待ち 0件' })).toBeInTheDocument()
  })
})

describe('RecordingsPage 管理情報の初回読み込み', () => {
  it.each([
    ['/api/encode-queue', getGetEncodeQueueQueryKey(), { queued: 0, running: 0, awaitingReview: 2 }, '確認待ち 2件'],
    ['/api/storage', getGetStorageQueryKey(), [{
      store: 'default', root: 'media', path: '/media',
      totalBytes: 1000, usedBytes: 400, availableBytes: 600,
      observedAt: '2026-12-04T03:00:00Z',
    }], 'ストレージ詳細'],
  ] as const)('%s が一度失敗したら再取得中の空の帯は出さない', async (path, queryKey, recovered, message) => {
    const { fetchMock } = createFakeRecordingsServer({ library: [sampleRecording()] })
    let respondToFirst!: (value: Response) => void
    let respondToRefetch!: (value: Response) => void
    const firstResponse = new Promise<Response>((resolve) => { respondToFirst = resolve })
    const refetchResponse = new Promise<Response>((resolve) => { respondToRefetch = resolve })
    let call = 0
    globalThis.fetch = (input, init) => {
      const pathname = new URL(String(input), 'http://localhost').pathname
      if (pathname === path) return ++call === 1 ? firstResponse : refetchResponse
      if (pathname === '/api/encode-queue') return Promise.resolve(jsonResponse({ error: 'unavailable' }, 500))
      if (pathname === '/api/storage') return Promise.resolve(jsonResponse([]))
      return fetchMock(input, init)
    }
    const { queryClient } = await renderPage()
    await screen.findByRole('link', { name: 'ライブラリの録画' })
    const summary = screen.getByTestId('recordings-management-summary')
    const marker = () => summary.querySelector('[data-recordings-management-pending]')
    await waitFor(() => expect(marker()).toHaveAttribute('hidden'))

    respondToFirst(jsonResponse({ error: 'unavailable' }, 500))
    await waitFor(() => expect(queryClient.getQueryState(queryKey)?.status).toBe('error'))
    await waitFor(() => expect(summary).toBeEmptyDOMElement())

    await act(async () => { void queryClient.invalidateQueries({ queryKey }) })
    await waitFor(() => expect(call).toBe(2))
    expect(queryClient.getQueryState(queryKey)?.fetchStatus).toBe('fetching')
    expect(summary).toBeEmptyDOMElement()

    respondToRefetch(jsonResponse(recovered))
    expect(await within(summary).findByText(message)).toBeInTheDocument()
  })
})

describe('RecordingsPage 検索条件', () => {
  it('条件ありの 0 件と条件なしの 0 件で文言が違う', async () => {
    const user = userEvent.setup()
    createFakeRecordingsServer({ library: [sampleRecording({ title: '別の録画' })] })

    await renderPage()
    await screen.findByText('別の録画')

    const input = screen.getByRole('searchbox', { name: '番組名・説明で検索' })
    await user.type(input, 'ヒットしない語')

    expect(await screen.findByText('条件に一致する録画がありません')).toBeInTheDocument()
    expect(screen.queryByText('録画がありません')).not.toBeInTheDocument()

    // 「条件をクリア」を押すと条件が外れ、元の 1 件が戻る（空虚な成功ではなく、
    // クエリの解決を待ってから確認する）。
    await user.click(screen.getByRole('button', { name: '条件をクリア' }))
    expect(await screen.findByText('別の録画')).toBeInTheDocument()
  })

  it('条件を指定していない 0 件は「録画がありません」', async () => {
    createFakeRecordingsServer({ library: [] })

    await renderPage()

    expect(await screen.findByText('録画がありません')).toBeInTheDocument()
    expect(screen.queryByText('条件に一致する録画がありません')).not.toBeInTheDocument()
  })

  it('キーワードは 300ms 経ってから絞り込む（デバウンス）', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
      const server = createFakeRecordingsServer({
        library: [sampleRecording({ title: 'ニュース7' }), sampleRecording({ id: 2, title: 'ドラマ' })],
      })

      await renderPage()
      await screen.findByText('ニュース7')
      const initialCalls = recordingsRequests(server.fetchMock).length

      const input = screen.getByRole('searchbox', { name: '番組名・説明で検索' })
      await user.type(input, 'ニュース')

      // 300ms 経つ前は絞り込みリクエストが増えていない
      expect(recordingsRequests(server.fetchMock).length).toBe(initialCalls)

      await vi.advanceTimersByTimeAsync(300)

      await waitFor(() =>
        expect(recordingsRequests(server.fetchMock).length).toBeGreaterThan(initialCalls),
      )
      expect(await screen.findByText('ニュース7')).toBeInTheDocument()
      expect(screen.queryByText('ドラマ')).not.toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })

  // issue #137 の罠: 「キーワードの 1 文字ごとに push すると戻るボタンが使えなく
  // なる。replace を使う」。debounce の確定（キーワード）とチップ操作の両方が
  // history を積まないことを、実際の history の長さで固定する --- トーストや
  // 表示結果だけでは push/replace の違いは見えない。
  it('debounce の確定・チップ操作はいずれも履歴を積まない（push ではなく replace）', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
      const server = createFakeRecordingsServer({
        library: [sampleRecording({ title: 'ニュース7', status: 'finished' })],
      })

      const { router } = await renderPage('/recordings?genre=7&status=finished')
      await screen.findByText('ニュース7')
      const lengthAfterInitialLoad = router.history.length

      const input = screen.getByRole('searchbox', { name: '番組名・説明で検索' })
      await user.type(input, 'ニ')
      await act(async () => {
        await user.click(screen.getByText('状態: 完了'))
      })
      expect(router.state.location.search).toEqual({ genre: [7] })

      // 条件を外したあとに発火する debounce が、外す前の search snapshot を
      // 書き戻さないことも確認する。
      await vi.advanceTimersByTimeAsync(300)
      await waitFor(() =>
        expect(router.state.location.search).toEqual({ genre: [7], q: 'ニ' }),
      )
      await waitFor(() => {
        const params = recordingsRequests(server.fetchMock).at(-1)?.searchParams
        expect(params?.get('genre')).toBe('7')
        expect(params?.get('status')).toBeNull()
        expect(params?.get('q')).toBe('ニ')
      })
      expect(router.history.length).toBe(lengthAfterInitialLoad)

      // 続けて別のキーワードに確定させる（debounce をもう 1 サイクル回す）。
      // push だとここで history が積まれてしまう。
      await user.clear(input)
      await user.type(input, 'ドラマ')
      await vi.advanceTimersByTimeAsync(300)
      await waitFor(() =>
        expect(router.state.location.search).toEqual({ genre: [7], q: 'ドラマ' }),
      )
      expect(router.history.length).toBe(lengthAfterInitialLoad)
    } finally {
      vi.useRealTimers()
    }
  })

  it('絞り込みパネルの状態チップが status を反映し、チップから外せる', async () => {
    const user = userEvent.setup()
    const server = createFakeRecordingsServer({
      library: [
        sampleRecording({ title: '完了した録画', status: 'finished' }),
        sampleRecording({ id: 2, title: '失敗した録画', status: 'failed' }),
      ],
    })

    await renderPage()
    await screen.findByText('完了した録画')

    await user.click(screen.getByRole('button', { name: /絞り込み/ }))
    const panel = await screen.findByRole('dialog', { name: '絞り込み' })
    const statusGroup = within(panel).getByRole('group', { name: '状態' })
    await user.click(within(statusGroup).getByRole('button', { name: '失敗' }))

    await waitFor(() => expect(screen.queryByText('完了した録画')).not.toBeInTheDocument())
    expect(await screen.findByText('失敗した録画')).toBeInTheDocument()

    const lastStatusCall = recordingsRequests(server.fetchMock).at(-1)
    expect(lastStatusCall?.searchParams.get('status')).toBe('failed')

    // チップから外すと両方また出る
    await user.click(screen.getByText('状態: 失敗'))
    expect(await screen.findByText('完了した録画')).toBeInTheDocument()
    expect(screen.getByText('失敗した録画')).toBeInTheDocument()
  })

  it('絞り込みパネルでルールを選ぶと URL と録画取得の ruleId に反映される', async () => {
    const user = userEvent.setup()
    const server = createFakeRecordingsServer({
      rules: [sampleRule({ name: 'ニュース録画ルール' })],
      library: [
        sampleRecording({ title: 'ルールで録る録画', ruleId: 5, source: 'rule' }),
        sampleRecording({ id: 2, title: '手動で録る録画', source: 'manual' }),
      ],
    })
    const { router } = await renderPage()

    expect(await screen.findByText('ルールで録る録画')).toBeInTheDocument()
    expect(screen.getByText('手動で録る録画')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /絞り込み/ }))
    const panel = await screen.findByRole('dialog', { name: '絞り込み' })
    const ruleSelect = await within(panel).findByRole('combobox', { name: 'ルール' })
    await user.selectOptions(ruleSelect, '5')

    await waitFor(() => expect(router.state.location.search).toMatchObject({ ruleId: 5 }))
    await waitFor(() => {
      expect(
        recordingsRequests(server.fetchMock).some((url) => url.searchParams.get('ruleId') === '5'),
      ).toBe(true)
    })
    expect(await screen.findByText('ルールで録る録画')).toBeInTheDocument()
    expect(screen.queryByText('手動で録る録画')).not.toBeInTheDocument()
    // md 未満（テストの既定は matchMedia 無し）はシート = モーダルなので、閉じてからチップを読む。
    await user.keyboard('{Escape}')
    expect(await screen.findByRole('button', { name: 'ルール: ニュース録画ルール' })).toBeInTheDocument()
  })

  it('ジャンル・チャンネルの選択が GET のクエリに乗る', async () => {
    const user = userEvent.setup()
    const server = createFakeRecordingsServer({
      library: [sampleRecording()],
      services: [sampleService(), sampleService({ serviceId: 5169, name: '別局' })],
    })

    await renderPage()
    await screen.findByText('ライブラリの録画')

    await user.click(screen.getByRole('button', { name: /絞り込み/ }))
    const panel = await screen.findByRole('dialog', { name: '絞り込み' })
    await user.click(within(panel).getByRole('button', { name: 'ジャンル: 0 件' }))
    const genreMenu = await screen.findByRole('dialog', { name: 'ジャンル' })
    await user.click(within(genreMenu).getByRole('checkbox', { name: 'ドラマ' }))

    await waitFor(() => {
      const last = recordingsRequests(server.fetchMock).at(-1)
      expect(last?.searchParams.getAll('genre')).toEqual(['3'])
    })

    await user.click(within(genreMenu).getByRole('button', { name: '絞り込みに戻る' }))
    const restoredPanel = await screen.findByRole('dialog', { name: '絞り込み' })
    await user.click(within(restoredPanel).getByRole('button', { name: /チャンネル/ }))
    const channelDialog = await screen.findByRole('dialog', { name: 'チャンネル' })
    // 空の service は全局を表すため、先に「すべて」を外してから局を選ぶ。
    await user.click(within(channelDialog).getByRole('checkbox', { name: 'すべて' }))
    await user.click(within(channelDialog).getByRole('checkbox', { name: /ＯＨＫ/ }))

    await waitFor(() => {
      const last = recordingsRequests(server.fetchMock).at(-1)
      expect(last?.searchParams.getAll('service')).toEqual(['3273605168'])
    })
  })

  it('「条件をクリア」は絞り込みを全部外すが並び順は保持する', async () => {
    const user = userEvent.setup()
    const server = createFakeRecordingsServer({
      library: [sampleRecording({ title: 'ソート確認用録画', status: 'finished' })],
    })

    await renderPage()
    await screen.findByText('ソート確認用録画')

    // 並び順を「古い順」にしてから状態を絞り込む
    await user.selectOptions(screen.getByRole('combobox', { name: '並び順' }), '古い順')
    await user.click(screen.getByRole('button', { name: /絞り込み/ }))
    const panel = await screen.findByRole('dialog', { name: '絞り込み' })
    // シートの見出しの「完了」と区別するため、状態の節の中で引く。
    await user.click(within(within(panel).getByRole('group', { name: '状態' })).getByRole('button', { name: '完了' }))
    await user.keyboard('{Escape}')

    await waitFor(() => {
      const last = recordingsRequests(server.fetchMock).at(-1)
      expect(last?.searchParams.get('status')).toBe('finished')
      expect(last?.searchParams.get('order')).toBe('asc')
    })

    await user.click(screen.getByRole('button', { name: '条件をクリア' }))

    await waitFor(() => {
      const last = recordingsRequests(server.fetchMock).at(-1)
      expect(last?.searchParams.get('status')).toBeNull()
      expect(last?.searchParams.get('order')).toBe('asc')
    })
  })

  it('/recordings?ruleId=N でそのルール由来の録画だけが出て、チップから外せる', async () => {
    const user = userEvent.setup()
    createFakeRecordingsServer({
      library: [
        sampleRecording({ title: 'ルール由来', ruleId: 5, source: 'rule' }),
        sampleRecording({ id: 2, title: '手動録画', source: 'manual' }),
      ],
    })

    await renderPage('/recordings?ruleId=5')

    expect(await screen.findByText('ルール由来')).toBeInTheDocument()
    expect(screen.queryByText('手動録画')).not.toBeInTheDocument()
    expect(screen.getByText('ルール #5')).toBeInTheDocument()

    await user.click(screen.getByText('ルール #5'))

    expect(await screen.findByText('手動録画')).toBeInTheDocument()
    expect(screen.getByText('ルール由来')).toBeInTheDocument()
  })

  it('不正な検索パラメータは落として開く（例外にしない）', async () => {
    const server = createFakeRecordingsServer({ library: [sampleRecording()] })

    await renderPage('/recordings?status=bogus&genre=99&genre=1&ruleId=abc&order=sideways')

    // 有効な genre（1）だけが残ってチップになる。他は「その条件なし」に落ちる。
    expect(await screen.findByText('ジャンル: スポーツ')).toBeInTheDocument()
    expect(screen.queryByText(/状態:/)).not.toBeInTheDocument()
    expect(screen.queryByText(/ルール #/)).not.toBeInTheDocument()

    // 「その条件なし」に落ちたことをチップの有無だけで確認すると、fake server 側の
    // 絞り込み（status が残っていれば該当 0 件になり、そもそも一覧の描画が別の理由で
    // 失敗しているだけに見える）に依存してしまう。実際に送られたリクエストの
    // クエリパラメータを直接見て、無効な次元がサーバーに渡っていないことを固定する。
    await waitFor(() => expect(recordingsRequests(server.fetchMock).length).toBeGreaterThan(0))
    const last = recordingsRequests(server.fetchMock).at(-1)
    expect(last?.searchParams.get('status')).toBeNull()
    expect(last?.searchParams.getAll('genre')).toEqual(['1'])
    expect(last?.searchParams.get('ruleId')).toBeNull()
    expect(last?.searchParams.get('order')).toBeNull()
  })

  it('小数の ruleId は落とす（?ruleId=1.5 が recordings.ruleId int64 バインドで 400 にならないように）', async () => {
    const server = createFakeRecordingsServer({ library: [sampleRecording()] })

    await renderPage('/recordings?ruleId=1.5')

    await waitFor(() => expect(recordingsRequests(server.fetchMock).length).toBeGreaterThan(0))
    const last = recordingsRequests(server.fetchMock).at(-1)
    expect(last?.searchParams.get('ruleId')).toBeNull()
    expect(screen.queryByText(/ルール #/)).not.toBeInTheDocument()
  })
})

describe('RecordingsPage ページング', () => {
  it('スクロール相当の「さらに読み込む」で次ページが継ぎ足され、終端で止まる', async () => {
    const user = userEvent.setup()
    const many = Array.from({ length: 60 }, (_, i) =>
      sampleRecording({
        id: i + 1,
        title: `録画${i + 1}`,
        startAt: new Date(Date.parse('2026-01-01T00:00:00Z') + i * 60_000).toISOString(),
      }),
    )
    createFakeRecordingsServer({ library: many })

    await renderPage()

    // 既定の並びは新しい順（startAt 降順）なので、先頭ページは録画60〜録画11。
    expect(await screen.findByText('録画60')).toBeInTheDocument()
    expect(screen.queryByText('録画10')).not.toBeInTheDocument()

    const loadMore = screen.getByRole('button', { name: 'さらに読み込む' })
    await user.click(loadMore)

    expect(await screen.findByText('録画10')).toBeInTheDocument()
    expect(screen.getByText('録画1')).toBeInTheDocument()
    // 60 件しかないので、これ以上のページは無い
    expect(screen.queryByRole('button', { name: 'さらに読み込む' })).not.toBeInTheDocument()
  })
})

describe('録画の出自ラベル', () => {
  it('一覧に帰属なしを表示できる', async () => {
    createFakeRecordingsServer({
      library: [sampleRecording({ source: 'unattributed', title: '帰属なしの録画' })],
    })

    await renderPage()

    expect(await screen.findByText('帰属なしの録画')).toBeInTheDocument()
    expect(screen.getByText('帰属なし')).toBeInTheDocument()
  })
})

/**
 * 状態色の適用。**色そのものは jsdom では測れない**（Tailwind のクラスは
 * 解決されないし oklch も計算されない）ので、ここで見るのは「どのトークンの
 * クラスが当たっているか」だけ。実際の画素での判定は `web/e2e/design-appearance.mjs`
 * （`node e2e/run.mjs design-appearance`）が持つ。
 *
 * それでもここに置くのは、`bg-tally` を `bg-primary/10` に戻すような差し替えを
 * 実ブラウザを起動せずに止められるため（docs/frontend/design.md）。
 */
describe('録画の結論バッジ', () => {
  /** badgeFor は一覧の行から結論バッジの要素を引く。 */
  function badgeFor(label: string): HTMLElement {
    const badge = screen.getByText(label)
    expect(badge.tagName).toBe('SPAN')
    return badge
  }

  it('録画中はタリーレッドの「塗り」になる（destructive の淡い地と形で分かれる）', async () => {
    createFakeRecordingsServer({
      library: [sampleRecording({ id: 21, title: '進行中', status: 'recording' })],
    })

    await renderPage()
    await screen.findByText('進行中')

    const badge = badgeFor('録画中')
    expect(badge).toHaveClass('bg-tally')
    expect(badge).toHaveClass('text-tally-foreground')
    // 塗りなので淡い地の流儀（`bg-*/10` + 色付きの文字）ではない
    expect(badge.className).not.toMatch(/bg-tally\//)
    expect(badge.className).not.toMatch(/text-tally(?![-\w])/)
  })

  it('録画失敗は destructive のまま（タリーに置き換えない）', async () => {
    createFakeRecordingsServer({
      library: [sampleRecording({ id: 22, title: '落ちた録画', status: 'failed' })],
    })

    await renderPage()
    await screen.findByText('落ちた録画')

    const badge = badgeFor('録画失敗')
    expect(badge).toHaveClass('bg-destructive/10')
    expect(badge).toHaveClass('text-destructive')
    expect(badge.className).not.toMatch(/tally/)
  })

  it('取り込み中の録画は「準備中」と無彩で表示する', async () => {
    createFakeRecordingsServer({
      library: [
        sampleRecording({
          id: 23,
          title: '取り込み中の録画',
          status: 'finished',
          ingest: { state: 'pending' },
        }),
      ],
    })

    await renderPage()
    await screen.findByText('取り込み中の録画')

    const badge = badgeFor('準備中')
    expect(badge).toHaveClass('bg-muted')
    expect(badge).toHaveClass('text-foreground')
    expect(badge.className).not.toMatch(/tally|warning|destructive/)
  })

  it('再生元のない finished 録画は「再生不可」と無彩で表示する', async () => {
    createFakeRecordingsServer({
      library: [sampleRecording({ id: 24, title: '資産のない録画' })],
    })

    await renderPage()
    await screen.findByText('資産のない録画')

    const badge = await screen.findByText('再生不可')
    expect(badge).toHaveClass('bg-muted')
    expect(badge).toHaveClass('text-foreground')
  })

  it('再生できる finished 録画は無印にする', async () => {
    createFakeRecordingsServer({
      library: [
        sampleRecording({
          id: 25,
          title: '視聴できる録画',
          sizeBytes: 1_000,
          encodedAssets: [{ profile: 'web', sizeBytes: 500 }],
        }),
      ],
    })

    await renderPage()
    await screen.findByText('視聴できる録画')

    expect(screen.queryByText('完了')).not.toBeInTheDocument()
    expect(screen.queryByText('再生不可')).not.toBeInTheDocument()
    expect(screen.queryByText('準備中')).not.toBeInTheDocument()
  })
})

describe('ドロップ統計バッジは日本語ラベル（issue #454）', () => {
  it('drop / error / scrambled の英語生値ではなく日本語のラベルで出る', async () => {
    createFakeRecordingsServer({
      library: [
        sampleRecording({
          id: 24,
          title: 'ドロップのある録画',
          dropSummary: { packets: 1000, drops: 12, errors: 1, scrambled: 3 },
        }),
      ],
    })

    await renderPage()
    await screen.findByText('ドロップのある録画')

    expect(screen.getByText('ドロップ 12')).toBeInTheDocument()
    expect(screen.getByText('エラー 1')).toBeInTheDocument()
    expect(screen.getByText('スクランブル 3')).toBeInTheDocument()
    expect(screen.queryByText(/^drop /)).not.toBeInTheDocument()
    expect(screen.queryByText(/^scrambled /)).not.toBeInTheDocument()
  })
})

/**
 * 表示形式（リスト / カード）は端末ごとの好みなので localStorage に置く
 * （docs/frontend/design.md §個人化）。URL には載せない --- 共有リンクの
 * 宛先は「どの録画の一覧か」であって「どう並べるか」ではない。
 *
 * jsdom はレイアウト（列数・サムネイルの実寸）を測れないので、ここで見るのは
 * DOM の主張（トグルの押下状態・保存値・グリッドを組んでいること）だけに留める。
 */
describe('RecordingsPage の表示形式', () => {
  const viewKey = 'rokuban:recordings:view'

  afterEach(() => {
    localStorage.clear()
  })

  it('カード表示に切り替えると localStorage に残り、URL は変わらない', async () => {
    const user = userEvent.setup()
    createFakeRecordingsServer({ library: [sampleRecording()] })
    const { router } = await renderPage()

    expect(await screen.findByText('ライブラリの録画')).toBeInTheDocument()
    const toggle = screen.getByRole('button', { name: 'カード表示' })
    expect(toggle).toHaveAttribute('aria-pressed', 'false')

    await user.click(toggle)

    expect(toggle).toHaveAttribute('aria-pressed', 'true')
    expect(localStorage.getItem(viewKey)).toBe('card')
    expect(router.state.location.search).toEqual({})

    // 戻せる（片側だけ見ると反転しても気付かない）
    await user.click(toggle)
    expect(toggle).toHaveAttribute('aria-pressed', 'false')
    expect(localStorage.getItem(viewKey)).toBe('list')
  })

  it('保存済みのカード表示で開くと、一覧をグリッドで組む', async () => {
    localStorage.setItem(viewKey, 'card')
    createFakeRecordingsServer({ library: [sampleRecording()] })
    await renderPage()

    expect(await screen.findByText('ライブラリの録画')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'カード表示' })).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    const list = screen.getByText('ライブラリの録画').closest('ul')!
    expect(list.className).toContain('grid')
  })

  it('保存が無ければリスト（グリッドを組まない）', async () => {
    createFakeRecordingsServer({ library: [sampleRecording()] })
    await renderPage()

    expect(await screen.findByText('ライブラリの録画')).toBeInTheDocument()
    const list = screen.getByText('ライブラリの録画').closest('ul')!
    expect(list.className).not.toContain('grid')
  })

  it('private mode 等で getItem/setItem が例外を投げても、表示形式は既定（リスト）のまま切り替えは効く', async () => {
    const getItemSpy = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('denied')
    })
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('denied')
    })
    try {
      const user = userEvent.setup()
      createFakeRecordingsServer({ library: [sampleRecording()] })
      await renderPage()

      // loadRecordingView（getItem 例外）は既定のリストへ落ちる
      expect(await screen.findByText('ライブラリの録画')).toBeInTheDocument()
      const toggle = screen.getByRole('button', { name: 'カード表示' })
      expect(toggle).toHaveAttribute('aria-pressed', 'false')

      // toggleView（setItem 例外）も画面上の切り替え自体は落とさない
      await user.click(toggle)
      expect(toggle).toHaveAttribute('aria-pressed', 'true')
    } finally {
      getItemSpy.mockRestore()
      setItemSpy.mockRestore()
    }
  })

  /**
   * 0 件でも出すのは表示形式のトグルだけ（カード表示のまま 0 件のタブに来ると
   * 戻す手段が無くなるため）。「選択」まで一緒に出すと、選ぶものが無い編集モードに
   * 入れてしまう --- トグルを 0 件でも出す修正で実際に混入した退行。
   */
  it('カード表示のまま 0 件のタブに来ても、出るのはトグルだけで「選択」は出さない', async () => {
    localStorage.setItem(viewKey, 'card')
    createFakeRecordingsServer({ library: [] })
    await renderPage()

    expect(await screen.findByText('録画がありません')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'カード表示' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '選択' })).not.toBeInTheDocument()
  })

  it('カード表示でも同じ事実を出す（状態・チャンネル・時刻・長さ）', async () => {
    localStorage.setItem(viewKey, 'card')
    createFakeRecordingsServer({ library: [sampleRecording()] })
    await renderPage()

    expect(await screen.findByText('ライブラリの録画')).toBeInTheDocument()
    expect(await screen.findByText('再生不可')).toBeInTheDocument()
    expect(screen.queryByText('完了')).not.toBeInTheDocument()
    expect(screen.getByText('ＯＨＫ')).toBeInTheDocument()
    expect(screen.getByText('30分')).toBeInTheDocument()
  })
})
