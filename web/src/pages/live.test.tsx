import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { RouterProvider, createMemoryHistory, createRouter } from '@tanstack/react-router'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { requireValue } from '@/test/require-value'

import type { ProgramListItem, Recording, Reservation, Service, Tuner } from '@/api/generated'
import { recordingMedia } from '@/test/recording-media'
import { ToastProvider } from '@/components/toaster'
import { recordingDetailQueryKey } from '@/lib/recording-detail-cache'
import { routeTree } from '@/routes'

type PageTsRecord = { options: { follow?: boolean; openGopRecovery?: string }; sources: string[]; destroyed: boolean }

const pageTsMockState = vi.hoisted(() => ({
  instances: [] as PageTsRecord[],
}))

// TS 再生の player を偽物にする。load は実際に fetch するので、ストリームの失敗（unreachable）や
// 録画の 410 は load の reject（HTTP ステータス付き）として届く。映像は描かない。
vi.mock('@mpeg2toh264/player', () => {
  class FakeMpeg2TsPlayer extends EventTarget {
    follow: boolean
    audio: null = null
    readonly record: PageTsRecord
    readonly load = vi.fn(async (url: string) => {
      this.record.sources.push(url)
      const response = await fetch(url)
      if (!response.ok) throw new Error(`HTTP ${response.status} ${response.statusText}`)
    })
    readonly destroy = vi.fn(() => {
      this.record.destroyed = true
    })
    readonly stop = vi.fn()
    readonly selectAudio = vi.fn()
    readonly selectDualMono = vi.fn()

    constructor(_video: HTMLVideoElement, options: { follow?: boolean; openGopRecovery?: string } = {}) {
      super()
      this.follow = options.follow ?? false
      this.record = { options, sources: [], destroyed: false }
      pageTsMockState.instances.push(this.record)
    }
  }
  return { Mpeg2TsPlayer: FakeMpeg2TsPlayer }
})

function service(overrides: Partial<Service>): Service {
  const networkId = overrides.networkId ?? 1
  const serviceId = overrides.serviceId ?? 1
  return {
    id: networkId * 100_000 + serviceId,
    networkId,
    serviceId,
    name: 'サービス',
    channelType: 'GR',
    channel: '1',
    remoteControlKeyId: 1,
    hasLogoData: false,
    hasPrograms: true,
    ...overrides,
  }
}

function program(overrides: Partial<ProgramListItem>): ProgramListItem {
  return {
    programId: 1,
    networkId: 1,
    serviceId: 1,
    eventId: 1,
    startAt: new Date(Date.now() - 60_000).toISOString(),
    endAt: new Date(Date.now() + 3600_000).toISOString(),
    durationMs: 3660_000,
    name: '番組',
    description: '',
    genres: [],
    isFree: true,
    ...overrides,
  }
}

function recording(overrides: Partial<Recording> = {}): Recording {
  return {
    id: 501,
    site: 'default',
    source: 'manual',
    serviceName: 'チャンネル A',
    channelType: 'GR',
    channel: '1',
    networkId: 1,
    serviceId: 10,
    eventId: 1,
    title: '録画中の番組',
    startAt: '2026-10-02T10:00:00.000Z',
    durationMs: 60 * 60_000,
    status: 'recording',
    keepOriginal: 'always',
    hlsPlayback: [],
    media: recordingMedia(overrides.id ?? 501, overrides.encodedAssets),
    cmDetection: { state: 'disabled' },
    createdAt: '2026-10-02T10:00:00.000Z',
    ...overrides,
  }
}

function reservation(overrides: Partial<Reservation> = {}): Reservation {
  return {
    site: 'default',
    programId: 1,
    source: 'rule',
    state: 'active',
    title: '予約',
    serviceName: 'テスト局',
    channelType: 'GR',
    startAt: new Date(Date.now() + 30 * 60_000).toISOString(),
    durationMs: 3600_000,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    skip: false,
    series: null,
    ...overrides,
  }
}

function tuner(overrides: Partial<Tuner> = {}): Tuner {
  return {
    index: 0,
    name: 'chardev0',
    types: ['GR'],
    isAvailable: true,
    isFault: false,
    observedAt: new Date().toISOString(),
    ...overrides,
  }
}

/**
 * renderLive は実際の routeTree（`@/routes`）を使って `/live` を開く。
 *
 * `useSearch({ from: '/live' })` は routes.tsx が登録した `validateSearch` に
 * 依存するため、`test/router.tsx` の `renderInRouter`（validateSearch を持たない
 * 汎用の 1 ルート）ではなく、`routes.test.tsx` の `/search` テストと同じ流儀で
 * 本物のルートツリーを使う。
 */
function renderLive(initialEntry = '/live', queryGcTimeMs?: number) {
  window.scrollTo = vi.fn()

  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [initialEntry] }),
  })
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        staleTime: 0,
        ...(queryGcTimeMs === undefined ? {} : { gcTime: queryGcTimeMs }),
      },
    },
  })
  const result = render(
    <QueryClientProvider client={queryClient}>
      <ToastProvider>
        {/* 型はアプリ本体（main.tsx）の router 登録で付くため、ここでは構造だけ見る */}
        <RouterProvider router={router as never} />
      </ToastProvider>
    </QueryClientProvider>,
  )
  return { ...result, queryClient, router }
}

/**
 * interruptionSettled は中断予測（issue #235）が使う予約クエリの解決を待つ
 * （`pages/reservations.test.tsx` の `overagesSettled` と同じ考え方）。
 *
 * `queryClient.isFetching() === 0` だけでは「まだクエリが始まっていない瞬間」を
 * 「解決済み」と読んで通ってしまう（CLAUDE.md「非同期の空虚な成功」）ため、
 * `/api/reservations` が少なくとも 1 回 success になったことも要求する。
 * 「警告が出ない」ことの確認はこれを通してから行う。
 */
async function interruptionSettled(queryClient: QueryClient): Promise<void> {
  await waitFor(() => {
    expect(queryClient.isFetching()).toBe(0)
    const statuses = queryClient
      .getQueryCache()
      .findAll({ queryKey: ['/api/reservations'] })
      .map((query) => query.state.status)
    expect(statuses).toContain('success')
  })
}

/**
 * tunerStatusSettled は `TunerStatus`（issue #474）が使う `/api/sites` と
 * チューナー射影の解決を待つ（`interruptionSettled` と同じ「空虚な成功」対策
 * --- クエリが始まる前にアサーションが走って通るのを防ぐ）。クエリキーは URL
 * ではなく手書き（`['/api/tuners', site]`。`components/tuner-status.tsx`）。
 */
async function tunerStatusSettled(queryClient: QueryClient): Promise<void> {
  await waitFor(() => {
    expect(queryClient.isFetching()).toBe(0)
    const sitesStatuses = queryClient
      .getQueryCache()
      .findAll({ queryKey: ['/api/sites'] })
      .map((query) => query.state.status)
    expect(sitesStatuses).toContain('success')
    const tunerStatuses = queryClient
      .getQueryCache()
      .findAll({ queryKey: ['/api/tuners'] })
      .map((query) => query.state.status)
    expect(tunerStatuses.length).toBeGreaterThan(0)
    expect(tunerStatuses.every((s) => s === 'success')).toBe(true)
  })
}

/** bufferedEndSeconds は `video.buffered` の終端（0 なら範囲なし）。TS 再生の先読み計器に読ませる。 */
let bufferedEndSeconds = 0

/** stubFetch は pathname ごとに応答を振り分ける（routes.test.tsx と同じ形）。 */
function stubFetch(options: {
  services?: Service[]
  programsByServiceId?: Record<number, ProgramListItem[]>
  /** チャンネル一覧の行用の全局取得（service 絞り込みなし）にも番組を返す。 */
  allSitePrograms?: boolean
  /** サーバーの `live.enabled`（`GET /api/capabilities`）。既定は有効。 */
  live?: boolean
  /** 能力 API のステータス。200 以外なら「有効か無効か分からない」状態になる。 */
  capabilitiesStatus?: number
  /** `GET /api/reservations`（全サイト分）。既定は空 --- 中断予測（issue #235）用。 */
  reservations?: Reservation[]
  /** サイト名一覧（`GET /api/sites`）。既定は `['default']` の単一サイト。 */
  sites?: string[]
  recording?: Recording | (() => Recording)
  recordingHlsResponse?: (path: string) => Response
  /** `GET /api/sites/{site}/tuners`。site ごとに指定しない限り空配列（issue #474）。 */
  tunersBySite?: Record<string, Tuner[]>
  tunerStatusBySite?: Record<string, number>
  pendingTunerSites?: string[]
  /**
   * ストリーム（`.../live/stream`）の応答。既定は `'unreachable'`
   * （`TypeError` で reject）で、この画面のテストがプレイヤー本体の状態遷移に
   * 踏み込まないようにしてある（状態遷移は `components/live-player.test.tsx`）。
   *
   * `'ok'` にすると読み込みが通り、プレイヤーが再生中の状態を画面の配線として確かめられる。
   */
  stream?: 'unreachable' | 'ok'
}) {
  const {
    services = [],
    programsByServiceId = {},
    allSitePrograms = false,
    live = true,
    capabilitiesStatus = 200,
    reservations = [],
    sites = ['default'],
      recording: recordingResponse,
    recordingHlsResponse,
    tunersBySite = {},
    tunerStatusBySite = {},
    pendingTunerSites = [],
    stream = 'unreachable',
  } = options
  globalThis.fetch = vi.fn((input: string | URL | Request) => {
    const url = new URL(String(input), 'http://localhost')

    const recordingMatch = /^\/api\/recordings\/(\d+)$/.exec(url.pathname)
    const currentRecording = typeof recordingResponse === 'function' ? recordingResponse() : recordingResponse
    if (recordingMatch && currentRecording?.id === Number(recordingMatch[1])) {
      return Promise.resolve(new Response(JSON.stringify(currentRecording), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }))
    }

    if (url.pathname.includes('/api/media/stores/media/recordings/') && recordingHlsResponse) {
      return Promise.resolve(recordingHlsResponse(url.pathname))
    }

    if (url.pathname === '/api/reservations') {
      return Promise.resolve(new Response(JSON.stringify(reservations), { status: 200 }))
    }

    // ページがサイトレジストリを解決する。
    // `sites` に複数渡すテストは site ごとの状態表示の再演用 ---
    // TunerStatus は全 site の tuner_sync を site ごとに表示するので、
    // 2 番目以降のサイトも独立した行になることを見る（fetch の回数は
    // 数えない）。
    if (url.pathname === '/api/sites') {
      return Promise.resolve(new Response(JSON.stringify(sites), { status: 200 }))
    }

    const tunersMatch = /^\/api\/sites\/([^/]+)\/tuners$/.exec(url.pathname)
    if (tunersMatch) {
      const site = tunersMatch[1]!
      if (pendingTunerSites.includes(site)) return new Promise<Response>(() => {})
      return Promise.resolve(
        new Response(JSON.stringify(tunersBySite[site] ?? []), {
          status: tunerStatusBySite[site] ?? 200,
        }),
      )
    }

    // ライブへの導線・画面はサーバー側の live.enabled に連動する（issue #209）。
    if (url.pathname === '/api/capabilities') {
      return Promise.resolve(
        capabilitiesStatus === 200
          ? new Response(JSON.stringify({ live }), { status: 200 })
          : new Response('boom', { status: capabilitiesStatus }),
      )
    }

    // ライブ視聴のストリームは OpenAPI 対象外の別経路（TS を直接読む）。この画面の
    // テストではプレイヤー本体を検証しない（components/live-player.test.tsx が
    // 状態遷移を担う）ので、既定は streamer 不在（unreachable）に落とす。
    // **この経路への fetch が実際に呼ばれたかどうか自体は、選択と再生の分離
    // （issue #234 M7-1）の判定に使う** ---「再生」ボタンを押すまで一度も呼ばれないことを見る。
    if (url.pathname.includes('/live/stream')) {
      if (stream === 'ok') return Promise.resolve(new Response(new Uint8Array(0), { status: 200 }))
      return Promise.reject(new TypeError('Failed to fetch'))
    }
    if (url.pathname === '/api/breakers') {
      return Promise.resolve(new Response(JSON.stringify([]), { status: 200 }))
    }
    // LivePage はレジストリの全 site からチャンネル
    // 一覧・番組を引く（issue #474 レビュー: サイト切り替え UI が無いので常に
    // sites[0]）。複数サイトを渡すテスト（他サイト混入の再演）でも先頭サイトの
    // 応答が返るようにする。
    if (url.pathname === `/api/sites/${sites[0]}/services`) {
      return Promise.resolve(new Response(JSON.stringify(services), { status: 200 }))
    }
    if (url.pathname === `/api/sites/${sites[0]}/programs`) {
      // `?service=<Service.id>` は複数指定可（orval のクエリシリアライズは
      // 同名パラメータの繰り返し）。サーバーは合成 id で厳密に絞るので、
      // ここでも同じ規則で絞る --- serviceId だけで拾うと、同じ id を持つ
      // 別 network の番組が混ざるフィクスチャ（issue #291）で実物と食い違う。
      const ids = url.searchParams.getAll('service').map(Number)
      // 絞り込みなし（チャンネル一覧の行用の全局取得）は allSitePrograms のときだけ全件を返す。
      const list = ids.length === 0 && allSitePrograms
        ? Object.values(programsByServiceId).flat()
        : ids.flatMap((id) =>
            (programsByServiceId[id % 100_000] ?? []).filter(
              (p) => p.networkId === Math.floor(id / 100_000),
            ),
          )
      return Promise.resolve(new Response(JSON.stringify(list), { status: 200 }))
    }
    return Promise.resolve(new Response(JSON.stringify([]), { status: 200 }))
  }) as unknown as typeof fetch
}

/** streamFetchCalled は stubFetch 下で `/live/stream` への fetch が実際に呼ばれたか。 */
function streamFetchCalled(): boolean {
  const calls = (globalThis.fetch as unknown as { mock: { calls: [string][] } }).mock.calls
  return calls.some(([url]) => String(url).includes('/live/stream'))
}

/** streamFetchCallCount は `/live/stream` への fetch 呼び出し回数（累積）。 */
function streamFetchCallCount(): number {
  const calls = (globalThis.fetch as unknown as { mock: { calls: [string][] } }).mock.calls
  return calls.filter(([url]) => String(url).includes('/live/stream')).length
}

/** streamFetchURLs は `/live/stream` への要求 URL（呼ばれた順）。 */
function streamFetchURLs(): string[] {
  const calls = (globalThis.fetch as unknown as { mock: { calls: [string][] } }).mock.calls
  return calls.map(([url]) => String(url)).filter((url) => url.includes('/live/stream'))
}

/** leaveHintURLs は `/live/leave` へ飛んだ宛先の一覧。TS 再生は離脱ヒントを送らないので、空であることを見る。 */
function leaveHintURLs(): string[] {
  const calls = (globalThis.fetch as unknown as { mock: { calls: [string][] } }).mock.calls
  return calls.map(([url]) => String(url)).filter((url) => url.includes('/live/leave'))
}

type LiveTestUser = ReturnType<typeof userEvent.setup>

async function startLivePlayback(user: LiveTestUser): Promise<void> {
  const previousCalls = streamFetchCallCount()
  await user.click(await screen.findByRole('button', { name: /を再生$/ }))
  await waitFor(() => expect(streamFetchCallCount()).toBeGreaterThan(previousCalls))
}

async function openLiveSettingsMenu(user: LiveTestUser) {
  // A settings submenu may still be open from the previous assertion. Escape
  // returns to the main menu, where the next setting can be opened.
  if (screen.queryByRole('menu', { name: '音声' })) {
    await user.keyboard('{Escape}')
  }
  const existing = screen.queryByRole('menu', { name: 'ライブ設定' })
  if (existing) return existing

  await user.click(await screen.findByRole('button', { name: 'ライブ設定' }))
  return screen.findByRole('menu', { name: 'ライブ設定' })
}

async function openLiveSettingsSubmenu(user: LiveTestUser, label: '音声') {
  const settings = await openLiveSettingsMenu(user)
  await user.click(within(settings).getByRole('menuitem', { name: label }))
  return screen.findByRole('menu', { name: label })
}

async function selectLiveAudio(user: LiveTestUser, label: '標準' | '主音声' | '副音声'): Promise<void> {
  const audio = await openLiveSettingsSubmenu(user, '音声')
  await user.click(within(audio).getByRole('menuitemradio', { name: label }))
}

async function expectLiveAudioSelected(user: LiveTestUser, label: '標準' | '主音声' | '副音声'): Promise<void> {
  const audio = await openLiveSettingsSubmenu(user, '音声')
  expect(within(audio).getByRole('menuitemradio', { name: label })).toHaveAttribute('aria-checked', 'true')
}

afterEach(() => {
  vi.restoreAllMocks()
  bufferedEndSeconds = 0
})

describe('LivePage / live.enabled が false のとき（issue #209）', () => {
  it('無効である旨と有効化の手がかりを出し、プレイヤーもチャンネル一覧も出さない', async () => {
    stubFetch({ live: false, services: [service({ serviceId: 1, name: 'チャンネル A' })] })
    renderLive()

    expect(await screen.findByText('この環境ではライブ視聴が無効です')).toBeInTheDocument()
    // 原因（サーバー設定）に辿り着ける文言が要る。無効だと言うだけでは、
    // 運用者は live.enabled という設定の存在を知らないままになる
    expect(screen.getByText(/live\.enabled/)).toBeInTheDocument()
    // 空白の再生エラーにしない = プレイヤーもチャンネル一覧も出さない
    expect(screen.queryByRole('navigation', { name: 'チャンネル一覧' })).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: /チャンネル A/ })).not.toBeInTheDocument()
  })

  it('ストリームを一度も取りに行かない', async () => {
    stubFetch({ live: false, services: [service({ serviceId: 1, name: 'チャンネル A' })] })
    renderLive()
    await screen.findByText('この環境ではライブ視聴が無効です')

    expect(streamFetchCalled()).toBe(false)
  })

  it('有効ならチャンネル一覧と選択画面（再生ボタン）が出る（両方向）', async () => {
    stubFetch({ live: true, services: [service({ serviceId: 1, name: 'チャンネル A' })] })
    renderLive()

    expect(await screen.findByRole('navigation', { name: 'チャンネル一覧' })).toBeInTheDocument()
    expect(screen.queryByText('この環境ではライブ視聴が無効です')).not.toBeInTheDocument()
    // 選択状態（再生ボタン）で止まる --- 有効なだけでは 読み込まない
    expect(screen.getByRole('button', { name: /再生/ })).toBeInTheDocument()
  })

  /**
   * **能力 API が失敗したときに「無効です」と言ってはならない。**
   * 導線を出さない側に倒すのは無料（ナビは黙って消えるだけ）だが、画面の文言は
   * 原因の名指しなので、聞けなかっただけの状態で「サーバーの設定が無効」と書くと
   * `live.enabled: true` のデプロイで能力 API が瞬断しただけの運用者を誤った
   * 原因へ誘導する --- issue #209 が消したかった「原因にたどり着けない」の再演
   * （レビューでの指摘）。
   */
  it('能力 API が失敗したときは「無効」と断言せず、確認できないことを出す', async () => {
    stubFetch({
      live: true,
      capabilitiesStatus: 500,
      services: [service({ serviceId: 1, name: 'チャンネル A' })],
    })
    renderLive()

    expect(
      await screen.findByText('ライブ視聴が利用できるかを確認できませんでした'),
    ).toBeInTheDocument()
    expect(screen.queryByText('この環境ではライブ視聴が無効です')).not.toBeInTheDocument()
    expect(screen.queryByText(/live\.enabled/)).not.toBeInTheDocument()
  })

  it('能力 API の解決前は「無効」と断言しない', async () => {
    // 能力 API だけ永久に未解決にする（他は即座に返す）。1 フレーム目だけでなく
    // 「解決を待っている間ずっと」断言しないことを見る
    stubFetch({ live: true, services: [service({ serviceId: 1, name: 'チャンネル A' })] })
    const settled = globalThis.fetch as unknown as (
      input: string | URL | Request,
    ) => Promise<Response>
    globalThis.fetch = vi.fn((input: string | URL | Request) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname === '/api/capabilities') return new Promise<Response>(() => {})
      return settled(input)
    }) as unknown as typeof fetch

    renderLive()
    // 画面自体は描画される（ヘッダが出る）ところまで待ってから、断言が無いことと
    // チャンネル一覧も出ていないこと（= 読み込み中の表示）を見る
    await screen.findByRole('heading', { name: 'ライブ' })
    await vi.waitFor(() => {
      expect(screen.queryByText('この環境ではライブ視聴が無効です')).not.toBeInTheDocument()
      expect(screen.queryByRole('navigation', { name: 'チャンネル一覧' })).not.toBeInTheDocument()
    })
    // **`unknown` の文言も出してはならない。** 「まだ聞いていない」と「聞けなかった」を
    // 潰すと、有効なデプロイの初回読み込みごとに「確認できませんでした」が出る ---
    // disabled の誤断言と同じクラスの、起きていない失敗の主張（再レビューでの指摘。
    // この 1 行が無いと、pending を unknown の枝に潰す変異が 527 件すべて通る）
    expect(
      screen.queryByText('ライブ視聴が利用できるかを確認できませんでした'),
    ).not.toBeInTheDocument()
  })
})

describe('LivePage', () => {
  beforeEach(() => {
    vi.spyOn(HTMLMediaElement.prototype, 'buffered', 'get').mockImplementation(() => ({
      length: bufferedEndSeconds > 0 ? 1 : 0,
      start: () => 0,
      end: () => bufferedEndSeconds,
    }) as TimeRanges)
  })

  it('チャンネル一覧が無ければ空状態を出す', async () => {
    stubFetch({ services: [] })
    renderLive()

    expect(await screen.findByText('チャンネルがありません')).toBeInTheDocument()
  })

  it('チャンネル一覧の取得に失敗したらエラー状態を出す', async () => {
    globalThis.fetch = vi.fn((input: string | URL | Request) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname === '/api/capabilities') {
        return Promise.resolve(new Response(JSON.stringify({ live: true }), { status: 200 }))
      }
      if (url.pathname === '/api/sites') {
        return Promise.resolve(new Response(JSON.stringify(['default']), { status: 200 }))
      }
      if (url.pathname === '/api/sites/default/services') {
        return Promise.resolve(new Response('boom', { status: 500 }))
      }
      return Promise.resolve(new Response(JSON.stringify([]), { status: 200 }))
    }) as unknown as typeof fetch
    renderLive()

    expect(await screen.findByText('チャンネル一覧の取得に失敗しました')).toBeInTheDocument()
  })

  it('serviceId 未指定では番組を持つ先頭チャンネルが選ばれ、いま放送中の番組が出る', async () => {
    stubFetch({
      services: [
        service({ serviceId: 1, name: 'サブサービス', hasPrograms: false, remoteControlKeyId: 1 }),
        service({ serviceId: 2, name: 'メインサービス', hasPrograms: true, remoteControlKeyId: 2 }),
      ],
      programsByServiceId: {
        2: [program({ serviceId: 2, name: '放送中の番組' })],
      },
    })
    renderLive()

    // 番組を持つ先頭（サービス 2）が選ばれる
    expect(await screen.findByText('放送中の番組')).toBeInTheDocument()
    // チャンネル一覧（`nav[aria-label="チャンネル一覧"]`）の中だけを見る ---
    // AppShell の主ナビゲーションも「ライブ」の項目に `aria-current="page"` を
    // 付けている（いま /live を開いているため）ので、document 全体から探すと
    // 別の意味の "current" と衝突する
    const channelNav = screen.getByRole('navigation', { name: 'チャンネル一覧' })
    const currentLinks = within(channelNav)
      .getAllByRole('link')
      .filter((el) => el.getAttribute('aria-current') === 'page')
    expect(currentLinks).toHaveLength(1)
    expect(currentLinks[0]).toHaveTextContent('メインサービス')
  })

  it('?service=<Service.id> で指定したチャンネルを選ぶ', async () => {
    stubFetch({
      services: [
        service({ serviceId: 10, name: 'チャンネル A' }),
        service({ serviceId: 20, name: 'チャンネル B' }),
      ],
      programsByServiceId: {
        20: [program({ serviceId: 20, name: 'B の番組' })],
      },
    })
    renderLive('/live?service=100020')

    expect(await screen.findByText('B の番組')).toBeInTheDocument()
  })

  it('視聴中チャンネルの「この局の番組表」は ?service=<Service.id> で厳密な一局へ遷移する', async () => {
    stubFetch({
      services: [
        service({ serviceId: 10, name: 'チャンネル A' }),
        service({ serviceId: 20, name: 'チャンネル B' }),
      ],
      programsByServiceId: {
        20: [program({ serviceId: 20, name: 'B の番組' })],
      },
    })
    renderLive('/live?service=100020')

    expect(await screen.findByText('B の番組')).toBeInTheDocument()

    const link = screen.getByRole('link', { name: 'この局の番組表' })
    // 1 局の導線も番組表と同じ `Service.id` で表す。配列は既定の
    // シリアライズ（JSON.stringify）で 1 パラメータに載る。
    expect(link).toHaveAttribute('href', '/programs?service=%5B100020%5D')
  })

  it('一覧に無い service（未知の id）を指定すると番組を持つ先頭にフォールバックする', async () => {
    stubFetch({
      services: [
        service({ serviceId: 10, name: 'チャンネル A' }),
        service({ serviceId: 20, name: 'チャンネル B' }),
      ],
      programsByServiceId: {
        10: [program({ serviceId: 10, name: 'A の番組' })],
      },
    })
    renderLive('/live?service=999999')

    expect(await screen.findByText('A の番組')).toBeInTheDocument()
  })

  /**
   * issue #438: 旧 `?networkId=&serviceId=`（SI 2 値）の後方互換は持たない
   * （`5ab06f8` と同じ判断）。`LivePageSearch` はそのキーを持たないので
   * `service` は常に undefined になり、`pickInitialService` の既定（番組を
   * 持つ先頭）へ落ちる --- 旧リンクが指していたチャンネル（A）ではなく、
   * 番組を持つ先頭（B）が選ばれることで無視されたことを固定する。
   */
  it('旧 ?networkId=&serviceId= の直開きは無視され、既定（番組を持つ先頭）サービスが選ばれる', async () => {
    stubFetch({
      services: [
        service({ serviceId: 10, name: 'チャンネル A', hasPrograms: false }),
        service({ serviceId: 20, name: 'チャンネル B', hasPrograms: true }),
      ],
      programsByServiceId: {
        10: [program({ serviceId: 10, name: 'A の番組' })],
        20: [program({ serviceId: 20, name: 'B の番組' })],
      },
    })
    renderLive('/live?networkId=1&serviceId=10')

    expect(await screen.findByText('B の番組')).toBeInTheDocument()
    expect(screen.queryByText('A の番組')).not.toBeInTheDocument()
  })

  /**
   * issue #291: SI の `serviceId` は network をまたぐと一意でない（Mirakurun が
   * `networkId * 100000 + serviceId` の合成 id を発明した理由そのもの）。
   * `GET /api/sites/{site}/services` が GR/BS 混在で同じ `serviceId` を持つ
   * サービスを 2 つ返す構成のフィクスチャで、`?service=<Service.id>` を指定した
   * ときに正しい network のチャンネルが選ばれることを固定する（issue #438 で
   * `?networkId=&serviceId=` から統一した後も、合成 id 自体が network をまたいで
   * 一意なのでこの区別は自動的に効く）。
   */
  describe('同じ serviceId を持つサービスが複数 network に存在するとき（issue #291）', () => {
    function crossNetworkServices() {
      return [
        service({ networkId: 1, serviceId: 100, name: 'GR の局', channelType: 'GR' }),
        service({ networkId: 2, serviceId: 100, name: 'BS の局', channelType: 'BS' }),
      ]
    }
    function crossNetworkPrograms() {
      return {
        100: [
          program({ networkId: 1, serviceId: 100, name: 'GR の番組' }),
          program({ networkId: 2, serviceId: 100, name: 'BS の番組' }),
        ],
      }
    }

    it('?service=<Service.id> を指定すると、その network のチャンネルだけが選ばれる（network 1 側）', async () => {
      const services = crossNetworkServices()
      stubFetch({ services, programsByServiceId: crossNetworkPrograms() })
      renderLive(`/live?service=${requireValue(services[0]).id}`)

      expect(await screen.findByText('GR の番組')).toBeInTheDocument()
      expect(screen.queryByText('BS の番組')).not.toBeInTheDocument()
      const nav = screen.getByRole('navigation', { name: 'チャンネル一覧' })
      const current = within(nav)
        .getAllByRole('link')
        .filter((el) => el.getAttribute('aria-current') === 'page')
      expect(current).toHaveLength(1)
      expect(current[0]).toHaveTextContent('GR の局')
    })

    it('?service=<Service.id> を指定すると、その network のチャンネルだけが選ばれる（network 2 側）', async () => {
      const services = crossNetworkServices()
      stubFetch({ services, programsByServiceId: crossNetworkPrograms() })
      renderLive(`/live?service=${requireValue(services[1]).id}`)

      expect(await screen.findByText('BS の番組')).toBeInTheDocument()
      expect(screen.queryByText('GR の番組')).not.toBeInTheDocument()
      const nav = screen.getByRole('navigation', { name: 'チャンネル一覧' })
      const current = within(nav)
        .getAllByRole('link')
        .filter((el) => el.getAttribute('aria-current') === 'page')
      expect(current).toHaveLength(1)
      expect(current[0]).toHaveTextContent('BS の局')
      // `web/e2e/live.mjs` ⓪ は「選択中リンクの href に要求した id が載っている」
      // ことで実ブラウザで効いたと判定する。その前提をここでも固定しておく ---
      // 載らなくなれば e2e は落ちるが、それはブラウザとサーバーを用意しないと
      // 分からない
      const href = requireValue(current[0]).getAttribute('href') ?? ''
      expect(href).toContain(`service=${requireValue(services[1]).id}`)
    })

    it('「再生」を押すと、選んだ network の (networkId, serviceId) でストリームを取りに行く', async () => {
      const user = userEvent.setup()
      const services = crossNetworkServices()
      stubFetch({ services, programsByServiceId: crossNetworkPrograms() })
      renderLive(`/live?service=${requireValue(services[1]).id}`)
      await screen.findByText('BS の番組')

      await user.click(screen.getByRole('button', { name: /再生/ }))

      await waitFor(() => expect(streamFetchCalled()).toBe(true))
      const calls = (globalThis.fetch as unknown as { mock: { calls: [string][] } }).mock.calls
      const streamCall = calls.find(([url]) => String(url).includes('/live/stream'))
      expect(streamCall?.[0]).toContain('/networks/2/services/100/')
    })

    /**
     * `playingKey`（再生状態の同定）も `Service.id`（`networkId` と `serviceId`
     * の合成）で判定する（`pages/live.tsx` の `playingKey` 定義部のコメント）。
     * `serviceId` 単独で判定すると、GR（network 1）を再生中に同じ `serviceId` の
     * BS（network 2）へ切り替えたとき「同じチャンネル」と誤認し、GR 向けの
     * `LivePlayer`（接続できません、のエラー表示）を押していない BS へそのまま
     * 引き継いでしまう --- これは選択（`aria-current`）とは別の判定なので、
     * `aria-current` 側だけを固定した上のテストでは捕まらない。
     */
    it('再生中に同じ serviceId の別 network へ切り替えると選択状態に戻る', async () => {
      const user = userEvent.setup()
      const services = crossNetworkServices()
      stubFetch({ services, programsByServiceId: crossNetworkPrograms() })
      renderLive(`/live?service=${requireValue(services[0]).id}`)
      await screen.findByText('GR の番組')

      await user.click(screen.getByRole('button', { name: /再生/ }))
      await screen.findByText(/接続できません/)
      const callsAfterGr = streamFetchCallCount()
      expect(callsAfterGr).toBeGreaterThan(0)

      await user.click(screen.getByRole('link', { name: /BS の局/ }))
      await waitFor(() => expect(screen.getByText('BS の番組')).toBeInTheDocument())

      // BS へ切り替わったら選択状態（再生ボタン）に戻り、GR のエラー表示は消える
      expect(screen.getByRole('button', { name: /再生/ })).toBeInTheDocument()
      expect(screen.queryByText(/接続できません/)).not.toBeInTheDocument()
      // 押していない BS のストリームを一度も取りに行かない（引き継いでいれば
      // GR のときと同様に読み込みが飛び、この件数が増える）
      expect(streamFetchCallCount()).toBe(callsAfterGr)
    })
  })

  it('いま放送中の番組が無いときは代わりの文言を出す', async () => {
    stubFetch({ services: [service({ serviceId: 1, name: 'チャンネル A' })] })
    renderLive()

    expect(await screen.findByText('いま放送中の番組の情報はありません')).toBeInTheDocument()
    // ON AIR は「いま電波に乗っている」を示すバッジ（走査線の 2 箇所のうち 1 つ。
    // docs/frontend/design.md）。放送中の番組が無いときは出ない
    expect(screen.queryByText('ON AIR')).not.toBeInTheDocument()
  })

  it('いま放送中の番組があるときだけ ON AIR バッジ（走査線）を出す', async () => {
    stubFetch({
      services: [service({ serviceId: 1, name: 'チャンネル A' })],
      programsByServiceId: { 1: [program({ serviceId: 1, name: '放送中の番組' })] },
    })
    renderLive()

    const badge = await screen.findByText('ON AIR')
    expect(badge.className.split(' ')).toContain('tally-scanlines')
  })

  /**
   * 遅延・バッファの計器（issue #476）は `LivePlayer` の `onDiagnostics`
   * コールバックから値を受け取り、ライブ視聴中は操作バーの「ライブ」印の横に表示する
   * （`LivePlayer` 自身は計測値を描画しない）。TS 再生は放送からの遅れを測らないので
   * 「放送から—」、先読みは `video.buffered` から読む。この画面のテストは通常ストリームを
   * unreachable に落とす（`stubFetch` の コメント参照）ため、ここだけ 200 にして
   * 計器の値が操作バーへ渡ることを見る。
   */
  it('計器（issue #476/#1022）: EPG がなくても再生中はライブ印の横に出る', async () => {
    const user = userEvent.setup()
    // ストリーム応答を保留し、計器を描画する前にページを準備する。
    let resolveStream!: (response: Response) => void
    const streamResponse = new Promise<Response>((r) => {
      resolveStream = r
    })
    globalThis.fetch = vi.fn((input: string | URL | Request) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname === '/api/capabilities') {
        return Promise.resolve(new Response(JSON.stringify({ live: true }), { status: 200 }))
      }
      if (url.pathname === '/api/sites') {
        return Promise.resolve(new Response(JSON.stringify(['default']), { status: 200 }))
      }
      if (url.pathname === '/api/sites/default/services') {
        return Promise.resolve(
          new Response(JSON.stringify([service({ serviceId: 1, name: 'チャンネル A' })]), {
            status: 200,
          }),
        )
      }
      if (url.pathname.includes('/live/stream')) {
        return streamResponse
      }
      return Promise.resolve(new Response(JSON.stringify([]), { status: 200 }))
    }) as unknown as typeof fetch
    renderLive()

    await user.click(await screen.findByRole('button', { name: /チャンネル Aを再生/ }))
    resolveStream(new Response('', { status: 200 }))

    const gauge = await screen.findByTestId('live-diagnostics')
    // 遅延は測らないので「—」。buffered が空の jsdom では先読みは 0 秒。
    expect(gauge).toHaveTextContent('先読み0秒')
    expect(gauge).toHaveTextContent('放送から—')
    expect(gauge.textContent).not.toMatch(/\bNaN\b/)
    const controlsRow = screen.getByTestId('player-controls-row')
    expect(gauge.closest('[data-testid="player-controls-row"]')).toBe(controlsRow)
    expect(within(controlsRow).getByTestId('live-source-label')).toBeInTheDocument()
  })

  it('ライブから録画へ替えて戻ると、前回の計器の値を出さない', async () => {
    const user = userEvent.setup()
    const now = Date.now()
    const startAt = new Date(now - 30 * 60_000).toISOString()
    const endAt = new Date(now + 30 * 60_000).toISOString()
    const startedAt = new Date(Date.parse(startAt) + 5 * 60_000).toISOString()
    const airing = program({
      serviceId: 10,
      startAt,
      endAt,
      durationMs: 60 * 60_000,
      recordingId: 501,
    })
    const playbackUrl = '/api/media/stores/media/recordings/501/ts/v1'
    stubFetch({
      services: [service({ serviceId: 10, name: 'チャンネル A' })],
      programsByServiceId: { 10: [airing] },
      // ライブのストリームを 200 にして、計器を出す。
      stream: 'ok',
      recording: recording({
        startAt: new Date(Date.parse(startAt) - 60_000).toISOString(),
        durationMs: 61 * 60_000,
        startedAt,
        media: { ...recordingMedia(501), playbackUrl: playbackUrl },
      }),
    })
    renderLive('/live?service=100010')
    bufferedEndSeconds = 7
    await startLivePlayback(user)
    expect(await screen.findByTestId('live-diagnostics')).toHaveTextContent('先読み7秒')

    const slider = await screen.findByRole('slider', { name: '番組の時間軸' })
    await waitFor(() => expect(slider).toHaveAttribute('aria-disabled', 'false'))
    Object.defineProperty(slider, 'getBoundingClientRect', {
      value: () => ({ x: 0, y: 0, left: 0, top: 0, right: 600, bottom: 24, width: 600, height: 24, toJSON: () => ({}) }),
    })
    fireEvent.pointerDown(slider, { pointerId: 1, pointerType: 'mouse', clientX: 100, clientY: 12 })
    fireEvent.pointerUp(slider, { pointerId: 1, pointerType: 'mouse', clientX: 100, clientY: 12 })
    await screen.findByTestId('live-recording-source-label')
    bufferedEndSeconds = 2

    // 「ライブへ戻る」の直前から、挿入された計器の表示を記録する。
    // 取り外されたノードにも textContent は残るので、あとから読める。
    const DIAGNOSTICS = '[data-testid="live-diagnostics"]'
    const inserted: Element[] = []
    const collect = (records: MutationRecord[]) => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (!(node instanceof Element)) continue
          inserted.push(...(node.matches(DIAGNOSTICS) ? [node] : Array.from(node.querySelectorAll(DIAGNOSTICS))))
        }
      }
    }
    const observer = new MutationObserver(collect)
    observer.observe(document.body, { childList: true, subtree: true })
    try {
      await user.click(screen.getByRole('button', { name: 'ライブへ戻る' }))
      await waitFor(() => expect(screen.queryByTestId('live-recording-source-label')).not.toBeInTheDocument())
      await waitFor(() => expect(screen.getByTestId('live-diagnostics')).toHaveTextContent('先読み2秒'))
      collect(observer.takeRecords())
    } finally {
      observer.disconnect()
    }

    const observed = inserted.map((gauge) => gauge.textContent ?? '')
    expect(observed.filter((text) => text.includes('先読み7秒'))).toEqual([])
    expect(observed.some((text) => text.includes('先読み2秒'))).toBe(true)
  })

  it('選択中チャンネルのチャンネル種別（GR/BS/CS）を表示する（issue #234 の含むもの 1）', async () => {
    stubFetch({
      services: [service({ serviceId: 1, name: 'チャンネル A', channelType: 'BS' })],
    })
    renderLive()

    // `screen.findByText('チャンネル A')` は情報欄（`<p>`）とチャンネル一覧の
    // 両方に一致して例外になるため、より具体的な「再生」ボタン（情報欄の直上に
    // 出る）を目印に読み込み完了を待つ
    await screen.findByRole('button', { name: /チャンネル Aを再生/ })
    // 情報欄（`.font-medium` を持つ p 要素と同じブロック）に種別バッジが出る。
    // チャンネル一覧側の見出し（`groupByChannelType` の小見出し）にも同じ文字列
    // "BS" が出るため、`getAllByText` で件数だけを見る（両方合わせて 2 件になる
    // ---見出し 1 + 情報欄バッジ 1）
    const matches = screen.getAllByText('BS')
    expect(matches).toHaveLength(2)
    // 情報欄バッジは <span>（見出しは <p>）。text-muted-foreground だと
    // bg-muted との合成後コントラストがライトで 4.5 を割る（issue #308）。
    // jsdom は色を測れないので、退行防止としてはクラス名のリテラル比較まで。
    const badge = matches.find((el) => el.tagName === 'SPAN')
    expect(badge).toBeDefined()
    expect(badge!.className).toContain('text-foreground')
    expect(badge!.className).not.toContain('text-muted-foreground')
  })

  it('チャンネル一覧のリモコン番号タグは text-foreground（issue #308。text-muted-foreground だと bg-muted との合成後コントラストがライトで 4.5 を割る）', async () => {
    stubFetch({
      services: [service({ serviceId: 1, name: 'チャンネル A', remoteControlKeyId: 3 })],
    })
    renderLive()

    const link = await screen.findByRole('link', { name: /チャンネル A/ })
    // jsdom は色を測れないので、退行防止としてはクラス名のリテラル比較まで。
    const badge = within(link).getByText('3')
    expect(badge.className).toContain('text-foreground')
    expect(badge.className).not.toContain('text-muted-foreground')
  })

  it('チャンネル一覧の「● 録画中」は tally トークンの色（生の色値を使わない）', async () => {
    stubFetch({
      services: [service({ serviceId: 1, name: 'チャンネル A' })],
      programsByServiceId: { 1: [program({ serviceId: 1, name: '放送中の番組', recordingId: 7 })] },
      allSitePrograms: true,
    })
    renderLive()

    const link = await screen.findByRole('link', { name: /チャンネル A/ })
    const mark = await within(link).findByText('● 録画中')
    expect(mark.className.split(' ')).toContain('text-tally')
    expect(mark.className).not.toMatch(/text-\[#/)
  })

  it('チャンネル一覧の別チャンネルを押すと選択が切り替わる', async () => {
    const user = userEvent.setup()
    stubFetch({
      services: [
        service({ serviceId: 10, name: 'チャンネル A' }),
        service({ serviceId: 20, name: 'チャンネル B' }),
      ],
      programsByServiceId: {
        10: [program({ serviceId: 10, name: 'A の番組' })],
        20: [program({ serviceId: 20, name: 'B の番組' })],
      },
    })
    renderLive()

    await screen.findByText('A の番組')

    await user.click(screen.getByRole('link', { name: /チャンネル B/ }))

    await waitFor(async () => {
      expect(await screen.findByText('B の番組')).toBeInTheDocument()
    })
    expect(screen.queryByText('A の番組')).not.toBeInTheDocument()
  })

  /**
   * デバウンスは M7-1（issue #234）で削除した --- 以前は「通り過ぎたチャンネル」の
   * 読み込み / セッションを起こさないための緩和として 400ms 挟んでいたが、選択自体が
   * 読み込みもセッションも起こさなくなった今、デバウンスする対象が消えた。ここでは
   * 「クリック直後に URL 側の選択（`aria-current`）が即座に切り替わる」ことで
   * デバウンスが再導入されていないことを確認する。
   */
  it('チャンネル切り替えはデバウンスせず即座にナビゲートする（issue #234 の含むもの 4）', async () => {
    const user = userEvent.setup()
    stubFetch({
      services: [
        service({ serviceId: 10, name: 'チャンネル A' }),
        service({ serviceId: 20, name: 'チャンネル B' }),
      ],
      programsByServiceId: {
        10: [program({ serviceId: 10, name: 'A の番組' })],
        20: [program({ serviceId: 20, name: 'B の番組' })],
      },
    })
    renderLive()
    await screen.findByText('A の番組')

    await user.click(screen.getByRole('link', { name: /チャンネル B/ }))

    // デバウンスを待たずに、URL 側の選択が既に B へ切り替わっている
    expect(screen.getByRole('link', { name: /チャンネル B/ })).toHaveAttribute(
      'aria-current',
      'page',
    )
  })

  it(
    'チャンネルを選んでもストリームを取りに行かず、再生ボタンを押して初めて取りに行く' +
      '（issue #234 の受け入れ「チャンネルタップではストリーム要求が飛ばない」）',
    async () => {
      const user = userEvent.setup()
      stubFetch({
        services: [service({ serviceId: 10, name: 'チャンネル A' })],
        programsByServiceId: { 10: [program({ serviceId: 10, name: 'A の番組' })] },
      })
      renderLive()

      expect(await screen.findByText('A の番組')).toBeInTheDocument()
      // 選択（チャンネル一覧の描画・now/next の取得）だけでは 読み込まない
      expect(streamFetchCalled()).toBe(false)
      // プレイヤー本体（読み込み中の表示）はまだ無く、この局のプレビュー再生ボタンだけがある
      expect(screen.queryByText('読み込み中…')).not.toBeInTheDocument()
      const previewPlay = screen.getByRole('button', { name: 'チャンネル Aを再生' })
      expect(previewPlay).toBeInTheDocument()

      await user.click(previewPlay)

      await waitFor(() => expect(streamFetchCalled()).toBe(true))
      // 選択プレビューのボタンは消え、プレイヤー本体の controls に置き換わる
      expect(screen.queryByRole('button', { name: 'チャンネル Aを再生' })).not.toBeInTheDocument()
    },
  )

  describe('選択プレビューの再生操作（issue #725）', () => {
    // 「面全体が押せる」こと自体（角を押しても当たる）は jsdom では原理的に
    // 測れないレイアウトの話なので、そちらは web/e2e/live.mjs ⓪ が実ブラウザで
    // 見る。ここで見られるのは「aria-label で取れる要素がプレビュー面
    // そのもの（中に入れ子の button が無い）」ことと、そのクリックで再生が
    // 始まることまで。
    it('aria-label で取れる要素がプレビュー面そのもので、クリックすると再生が始まる', async () => {
      const user = userEvent.setup()
      stubFetch({
        services: [service({ serviceId: 10, name: 'チャンネル A' })],
        programsByServiceId: { 10: [program({ serviceId: 10, name: 'A の番組' })] },
      })
      renderLive()

      const preview = await screen.findByRole('button', { name: 'チャンネル Aを再生' })
      // 旧実装（中央の小さい <button> が aria-label を持ち、面全体は div）では
      // この要素が aspect-video を持たない（親 div 側にある）ため落ちる
      expect(preview).toHaveClass('aspect-video')
      // 入れ子の button の再発防止（これ単独では旧実装でも通ってしまうので、
      // 上の aspect-video の assert と併せて見る）
      expect(preview.querySelector('button')).not.toBeInTheDocument()

      await user.click(preview)

      await waitFor(() => expect(streamFetchCalled()).toBe(true))
    })
  })

  it('?service= の直開きでも選択状態で止まり、再生ボタンを押すまでストリームを取りに行かない（issue #234 の含むもの 3）', async () => {
    stubFetch({
      services: [service({ serviceId: 10, name: 'チャンネル A' })],
      programsByServiceId: { 10: [program({ serviceId: 10, name: 'A の番組' })] },
    })
    renderLive('/live?service=100010')

    expect(await screen.findByText('A の番組')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'チャンネル Aを再生' })).toBeInTheDocument()
    expect(streamFetchCalled()).toBe(false)
  })

  it('再生中に別チャンネルへ切り替えると選択状態に戻る（同意はチャンネルごとに必要）', async () => {
    const user = userEvent.setup()
    stubFetch({
      services: [
        service({ serviceId: 10, name: 'チャンネル A' }),
        service({ serviceId: 20, name: 'チャンネル B' }),
      ],
      programsByServiceId: {
        10: [program({ serviceId: 10, name: 'A の番組' })],
        20: [program({ serviceId: 20, name: 'B の番組' })],
      },
    })
    renderLive('/live?service=100010')
    await screen.findByText('A の番組')

    await user.click(screen.getByRole('button', { name: 'チャンネル Aを再生' }))
    // LivePlayer がマウントされたことを、ストリームの読み込み失敗（stubFetch が
    // /live/stream を reject する）後の終端状態で確認する。「読み込み中…」は
    // reject が即座に解決すると一度も観測されない瞬間的な状態なので、判定には
    // 使わない（テスト規律「非同期の空虚な成功に注意する」の逆 --- 早すぎて
    // 見えない状態を待つと flaky になる）
    await screen.findByText(/接続できません/)
    expect(screen.queryByRole('button', { name: 'チャンネル Aを再生' })).not.toBeInTheDocument()

    // A の再生で飛んだ ストリーム要求の件数を基準値にする（0 件ではないことも確認 ---
    // 基準値が既に壊れていたら、以降の「増えていない」判定が何も守らなくなる）
    const streamCallsAfterA = streamFetchCallCount()
    expect(streamCallsAfterA).toBeGreaterThan(0)

    await user.click(screen.getByRole('link', { name: /チャンネル B/ }))

    await waitFor(() => expect(screen.getByText('B の番組')).toBeInTheDocument())
    // B に切り替わったら選択状態（再生ボタン）に戻り、プレイヤー（A のエラー表示）は消える
    expect(screen.getByRole('button', { name: 'チャンネル Bを再生' })).toBeInTheDocument()
    expect(screen.queryByText(/接続できません/)).not.toBeInTheDocument()
    // **押していない B のストリームを一度も取りに行かない。** レビューでの指摘:
    // 再生状態のリセットを `useEffect` で行うと、`selectedServiceId` が A→B に
    // 変わった直後の 1 コミットだけ古い再生中フラグが残っていて `LivePlayer` が
    // B の serviceId で透過的にマウントされ、その 1 回の読み込みが実際に飛ぶ
    // （実測: jsdom でもこの fetch モックに `/services/{B の serviceId}/live/stream` への呼び出しが記録される）。判定はレンダー中の調整で防ぐ
    // （`pages/live.tsx` の `playingKey` 参照）。件数が増えていなければ、
    // B 向けの LivePlayer が一度もマウントされなかったと言える
    expect(streamFetchCallCount()).toBe(streamCallsAfterA)
  })

  it('再生中に別チャンネルへ切り替えても離脱ヒントは飛ばない（TS 再生は離脱ヒントを送らない。issue #191 の HLS 版は廃止）', async () => {
    const user = userEvent.setup()
    stubFetch({
      services: [
        service({ serviceId: 10, name: 'チャンネル A' }),
        service({ serviceId: 20, name: 'チャンネル B' }),
      ],
      programsByServiceId: {
        10: [program({ serviceId: 10, name: 'A の番組' })],
        20: [program({ serviceId: 20, name: 'B の番組' })],
      },
    })
    renderLive('/live?service=100010')
    await screen.findByText('A の番組')

    await user.click(screen.getByRole('button', { name: /再生/ }))
    // 再生（LivePlayer のマウント）が実際に起きたことを待ってから判定する ---
    // 起きていなければ「ヒントが飛ばない」ではなく「見てすらいない」になり、
    // 以降の assertion が空虚になる
    await screen.findByText(/接続できません/)
    expect(leaveHintURLs()).toEqual([])

    await user.click(screen.getByRole('link', { name: /チャンネル B/ }))
    await waitFor(() => expect(screen.getByText('B の番組')).toBeInTheDocument())

    // 切り替え後も離脱ヒントは一度も飛ばない（以前は離れた側のチャンネルへ飛んでいた）。
    expect(leaveHintURLs()).toEqual([])
  })

  it(
    '再生中に別チャンネルへ切り替えてから元のチャンネルへ戻ると、再度「再生」を押すまで' +
      'プレイヤーが出ない（selectedServiceId が変わるたびに再生状態を落とす reset effect の検証）',
    async () => {
      const user = userEvent.setup()
      stubFetch({
        services: [
          service({ serviceId: 10, name: 'チャンネル A' }),
          service({ serviceId: 20, name: 'チャンネル B' }),
        ],
        programsByServiceId: {
          10: [program({ serviceId: 10, name: 'A の番組' })],
          20: [program({ serviceId: 20, name: 'B の番組' })],
        },
      })
      renderLive('/live?service=100010')
      await screen.findByText('A の番組')

      await user.click(screen.getByRole('button', { name: /再生/ }))
      await screen.findByText(/接続できません/)

      await user.click(screen.getByRole('link', { name: /チャンネル B/ }))
      await waitFor(() => expect(screen.getByText('B の番組')).toBeInTheDocument())

      await user.click(screen.getByRole('link', { name: /チャンネル A/ }))
      await waitFor(() => expect(screen.getByText('A の番組')).toBeInTheDocument())

      // A へ戻っても以前の「再生」は引き継がれない --- 選択状態（再生ボタン）で止まる
      expect(screen.getByRole('button', { name: /再生/ })).toBeInTheDocument()
      expect(screen.queryByText(/接続できません/)).not.toBeInTheDocument()
    },
  )
})

describe('LivePage / 録画時間軸', () => {
  it('番組軸の位置を録画 TS の開始位置に変換する', async () => {
    const user = userEvent.setup()
    const now = Date.now()
    const startAt = new Date(now - 30 * 60_000).toISOString()
    const endAt = new Date(now + 30 * 60_000).toISOString()
    const startedAt = new Date(Date.parse(startAt) + 5 * 60_000).toISOString()
    const airing = program({
      serviceId: 10,
      startAt,
      endAt,
      durationMs: 60 * 60_000,
      recordingId: 501,
    })
    const playbackUrl = '/api/media/stores/media/recordings/501/ts/v1'
    stubFetch({
      services: [service({ serviceId: 10, name: 'チャンネル A' })],
      programsByServiceId: { 10: [airing] },
      // 録画時 snapshot は現行 EPG より古くても、ライブ側の軸は現行番組に合わせる。
      recording: recording({
        startAt: new Date(Date.parse(startAt) - 60_000).toISOString(),
        durationMs: 61 * 60_000,
        startedAt,
        media: { ...recordingMedia(501), playbackUrl: playbackUrl },
      }),
    })
    renderLive('/live?service=100010')

    await startLivePlayback(user)
    await screen.findByText(/接続できません/)
    const slider = await screen.findByRole('slider', { name: '番組の時間軸' })
    await waitFor(() => expect(slider).toHaveAttribute('aria-disabled', 'false'))
    Object.defineProperty(slider, 'getBoundingClientRect', {
      value: () => ({ x: 0, y: 0, left: 0, top: 0, right: 600, bottom: 24, width: 600, height: 24, toJSON: () => ({}) }),
    })

    // 10 分の位置は、5 分遅く始まった録画では offset 300 秒に当たる。
    fireEvent.pointerDown(slider, { pointerId: 1, pointerType: 'mouse', clientX: 100, clientY: 12 })
    fireEvent.pointerUp(slider, { pointerId: 1, pointerType: 'mouse', clientX: 100, clientY: 12 })

    await waitFor(() => expect(pageTsMockState.instances).toContainEqual(
      expect.objectContaining({ sources: [playbackUrl] }),
    ))
    // 開始位置は loadedmetadata で映像の現在位置へ写す（TS player の生成オプションには載せない）。
    const video = document.querySelector('video')!
    fireEvent(video, new Event('loadedmetadata'))
    expect(video.currentTime).toBe(300)
    expect(screen.getByTestId('live-recording-source-label')).toHaveTextContent('● 録画から再生中')
    // 軸は番組基準のまま（右端は番組の予定 60 分）。録画の長さではない。
    expect(await screen.findByRole('slider', { name: 'シークバー' })).toHaveAttribute('aria-valuemax', '3600')

    // 軸のライブ位置の印を押すとライブへ戻る。別のボタンは置かない。
    await user.click(screen.getByRole('button', { name: 'ライブへ戻る' }))
    await waitFor(() => expect(screen.queryByTestId('live-recording-source-label')).not.toBeInTheDocument())
    expect(screen.getByTestId('live-source-label')).toBeInTheDocument()
  })

  it('410 後に録画詳細を再取得し、新しい世代と実際の録画済み尺を使う', async () => {
    const user = userEvent.setup()
    const now = Date.now()
    const startAt = new Date(now - 30 * 60_000).toISOString()
    const endAt = new Date(now + 30 * 60_000).toISOString()
    const playbackV1 = '/api/media/stores/media/recordings/501/ts/v1'
    const playbackV2 = '/api/media/stores/media/recordings/501/ts/v2'
    const airing = program({
      serviceId: 10,
      startAt,
      endAt,
      durationMs: 60 * 60_000,
      recordingId: 501,
    })
    let currentRecording = recording({
      startAt,
      durationMs: 60 * 60_000,
      status: 'recording',
      startedAt: startAt,
      media: { ...recordingMedia(501), playbackUrl: playbackV1 },
    })
    const recordingHlsRequests: string[] = []
    stubFetch({
      services: [service({ serviceId: 10, name: 'チャンネル A' })],
      programsByServiceId: { 10: [airing] },
      recording: () => currentRecording,
      recordingHlsResponse: (path) => {
        recordingHlsRequests.push(path)
        if (path === playbackV1) {
          currentRecording = {
            ...currentRecording,
            media: { ...recordingMedia(501), playbackUrl: playbackV2 },
          }
          return new Response('generation expired', { status: 410 })
        }
        return path === playbackV2
          ? new Response('#EXTM3U\n#EXTINF:2,\nsegments/0.ts', { status: 200 })
          : new Response('not found', { status: 404 })
      },
    })
    const initialInstanceCount = pageTsMockState.instances.length
    renderLive('/live?service=100010')

    await startLivePlayback(user)
    await screen.findByText(/接続できません/)
    await user.click(await screen.findByRole('button', { name: '最初から' }))

    await waitFor(() => expect(recordingHlsRequests).toEqual([playbackV1, playbackV2]))
    const slider = await screen.findByRole('slider', { name: 'シークバー' })
    // 録画済みの尺は軸のライブ位置（番組開始から約 30 分）に出る。軸の右端は番組の予定 60 分のまま。
    expect(slider).toHaveAttribute('aria-valuemax', '3600')
    expect(screen.getByRole('button', { name: 'ライブへ戻る' }).getAttribute('title'))
      .toMatch(/^ライブ 30:0\d（押すとライブへ戻る）$/)
    expect(pageTsMockState.instances.slice(initialInstanceCount)).toContainEqual(
      expect.objectContaining({ sources: [playbackV2] }),
    )
    expect(screen.getByTestId('live-recording-source-label')).toBeInTheDocument()
  })

  // 410 の後の再取得で再生元（media.playbackUrl）が無いとき、待つのは世代の作り直し（録画中）だけ。
  // 失敗した録画で待ち続けると、エラーも再試行も出ないまま止まる。
  describe.each([
    ['録画中の世代切替は待つ（エラーを出さない）', { status: 'recording' as const }, false],
    ['失敗した録画は待たずにプレイヤーを外す', { status: 'failed' as const }, true],
  ])('410 後に再生元（playbackUrl）が無い: %s', (_label, emptyOverrides, showsError) => {
    it(showsError ? '選択状態へ戻る' : 'エラーを出さず、プレイヤーを保つ', async () => {
      const user = userEvent.setup()
      const now = Date.now()
      const startAt = new Date(now - 30 * 60_000).toISOString()
      const endAt = new Date(now + 30 * 60_000).toISOString()
      const playbackV1 = '/api/media/stores/media/recordings/501/ts/v1'
      const airing = program({ serviceId: 10, startAt, endAt, durationMs: 60 * 60_000, recordingId: 501 })
      const withHls = recording({
        startAt,
        durationMs: 60 * 60_000,
        status: 'recording',
        startedAt: startAt,
        media: { ...recordingMedia(501), playbackUrl: playbackV1 },
      })
      let currentRecording = withHls
      let recordingFetches = 0
      let fetchesAtExpiry = -1
      stubFetch({
        services: [service({ serviceId: 10, name: 'チャンネル A' })],
        programsByServiceId: { 10: [airing] },
        recording: () => {
          recordingFetches += 1
          return currentRecording
        },
        recordingHlsResponse: (path) => {
          if (path !== playbackV1) return new Response('not found', { status: 404 })
          // 410 を返すと同時に、再生元が無い状態へ切り替える。
          currentRecording = { ...withHls, ...emptyOverrides, media: recordingMedia(501) }
          fetchesAtExpiry = recordingFetches
          return new Response('generation expired', { status: 410 })
        },
      })
      renderLive('/live?service=100010')

      await startLivePlayback(user)
      await screen.findByText(/接続できません/)
      await user.click(await screen.findByRole('button', { name: '最初から' }))
      await waitFor(() => expect(fetchesAtExpiry).toBeGreaterThanOrEqual(0))
      // 410 の後の REST 再取得が起きたことを待ってから判定する（待たないと空虚に通る）。
      await waitFor(() => expect(recordingFetches).toBeGreaterThan(fetchesAtExpiry))

      if (showsError) {
        // 次の世代は来ないので、古い URL を保たずプレイヤーを外して選択状態へ戻る。
        await waitFor(() => expect(screen.queryByTestId('live-recording-source-label')).not.toBeInTheDocument())
        expect(screen.getByRole('button', { name: /再生/ })).toBeInTheDocument()
      } else {
        await new Promise((resolve) => setTimeout(resolve, 100))
        expect(screen.queryByRole('button', { name: '再読み込み' })).not.toBeInTheDocument()
        expect(screen.getByTestId('live-recording-source-label')).toBeInTheDocument()
      }
    })
  })

  it('世代の空きを待っている間に録画が失敗したら、古い URL を保たずプレイヤーを外して選択状態に戻る', async () => {
    const user = userEvent.setup()
    const now = Date.now()
    const startAt = new Date(now - 30 * 60_000).toISOString()
    const endAt = new Date(now + 30 * 60_000).toISOString()
    const playbackV1 = '/api/media/stores/media/recordings/501/ts/v1'
    const airing = program({ serviceId: 10, startAt, endAt, durationMs: 60 * 60_000, recordingId: 501 })
    const withHls = recording({
      startAt,
      durationMs: 60 * 60_000,
      status: 'recording',
      startedAt: startAt,
      media: { ...recordingMedia(501), playbackUrl: playbackV1 },
    })
    let currentRecording = withHls
    let recordingFetches = 0
    let fetchesAtExpiry = -1
    stubFetch({
      services: [service({ serviceId: 10, name: 'チャンネル A' })],
      programsByServiceId: { 10: [airing] },
      recording: () => {
        recordingFetches += 1
        return currentRecording
      },
      recordingHlsResponse: (path) => {
        if (path !== playbackV1) return new Response('not found', { status: 404 })
        currentRecording = { ...withHls, media: recordingMedia(501) }
        fetchesAtExpiry = recordingFetches
        return new Response('generation expired', { status: 410 })
      },
    })
    const { queryClient } = renderLive('/live?service=100010')

    await startLivePlayback(user)
    await screen.findByText(/接続できません/)
    await user.click(await screen.findByRole('button', { name: '最初から' }))
    await waitFor(() => expect(fetchesAtExpiry).toBeGreaterThanOrEqual(0))
    await waitFor(() => expect(recordingFetches).toBeGreaterThan(fetchesAtExpiry))
    // 録画中の空きは待つ（プレイヤーは残る）。
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(screen.getByTestId('live-recording-source-label')).toBeInTheDocument()

    currentRecording = { ...withHls, status: 'failed', media: recordingMedia(501) }
    await queryClient.invalidateQueries({ queryKey: recordingDetailQueryKey(501) })

    await waitFor(() => expect(screen.queryByTestId('live-recording-source-label')).not.toBeInTheDocument())
    expect(screen.getByRole('button', { name: /再生/ })).toBeInTheDocument()
  })
})

describe('LivePage / 録画予約による中断予測（issue #235 M7-2）', () => {
  it('同じチャンネル種別の近い録画予約があるとき、値札（選択状態）にも視聴中画面にも警告が出る', async () => {
    const user = userEvent.setup()
    const startAt = new Date(Date.now() + 30 * 60_000).toISOString()
    stubFetch({
      services: [service({ serviceId: 10, name: 'チャンネル A', channelType: 'GR' })],
      programsByServiceId: {
        10: [
          program({
            programId: 5,
            serviceId: 10,
            startAt,
            endAt: new Date(Date.now() + 90 * 60_000).toISOString(),
          }),
        ],
      },
      reservations: [reservation({ programId: 5, site: 'default', startAt, skip: false })],
    })
    renderLive()

    // 選択状態（値札）
    await screen.findByRole('button', { name: /再生/ })
    expect(await screen.findByText(/から録画予約があります/)).toBeInTheDocument()
    // 「不足すると中断されます」という条件付きの文言（断言しない。issue #235 の「罠」）
    expect(screen.getByText(/チューナーが不足すると視聴は中断されます/)).toBeInTheDocument()

    // 視聴中の画面でも同じ情報欄が出る（LivePlayer / LiveSelectionPreview の外の
    // 共通ブロックに置いたことの検証。`pages/live.tsx` の配置コメント参照）
    await user.click(screen.getByRole('button', { name: /再生/ }))
    await screen.findByText(/接続できません/)
    expect(screen.getByText(/から録画予約があります/)).toBeInTheDocument()
  })

  /**
   * `nowPlayingRefetchMs`（30 秒）の tick を跨いでも警告が消えないことを見る。
   *
   * 判定は `reservation.channelType` と選択中サービスの `channelType` の直接
   * 比較（issue #440）で、EPG への第 2 クエリを経由しない。以前は同種別全
   * サービス × 2 時間の EPG を別クエリで引いて programId 集合を作っており、
   * tick のたびにこのクエリのキーが割れて警告が一時的に消えていた（実測: jsdom
   * で 30038ms 後・実 Chromium で 28258ms 後に消失。10 分グリッド丸めで
   * 抑えていた）。第 2 クエリ自体が無くなったので、判定に使う値
   * （`reservations` / `selectedService.channelType`）は tick で変わらない
   * --- 実時間で 32 秒ポーリングし続けて確かめる必要はもう無い（レビューでの
   * 指摘。消えた失敗モードのために時間を買わない）。
   *
   * `channelType` 比較を無効化する変異（`reservation.channelType !==
   * channelType` に反転する）を当てると `findByText` の時点で落ちることを
   * 確認済み。
   */
  it('予約クエリが解決し切った後も警告が残る（tick で消えない）', async () => {
    const startAt = new Date(Date.now() + 30 * 60_000).toISOString()
    stubFetch({
      services: [service({ serviceId: 10, name: 'チャンネル A', channelType: 'GR' })],
      programsByServiceId: {
        10: [
          program({
            programId: 5,
            serviceId: 10,
            startAt,
            endAt: new Date(Date.now() + 90 * 60_000).toISOString(),
          }),
        ],
      },
      reservations: [
        reservation({ programId: 5, site: 'default', startAt, skip: false, channelType: 'GR' }),
      ],
    })

    const { queryClient } = renderLive()

    expect(await screen.findByText(/から録画予約があります/)).toBeInTheDocument()
    await interruptionSettled(queryClient)
    expect(screen.getByText(/から録画予約があります/)).toBeInTheDocument()
  })

  it('近い録画予約が無いときは何も出さない（沈黙。「安全に見られます」等の肯定文言は無い）', async () => {
    stubFetch({ services: [service({ serviceId: 1, name: 'チャンネル A', channelType: 'GR' })] })
    const { queryClient } = renderLive()

    await screen.findByRole('button', { name: /再生/ })
    // 問い合わせが解決し切るまで待ってから確かめる（非同期の空虚な成功を避ける。
    // `interruptionSettled` 参照）
    await interruptionSettled(queryClient)
    expect(screen.queryByText(/録画予約/)).not.toBeInTheDocument()
  })

  it('skip の予約では警告が出ない（サーバーの需要計算と同じ除外規則）', async () => {
    const startAt = new Date(Date.now() + 30 * 60_000).toISOString()
    stubFetch({
      services: [service({ serviceId: 10, name: 'チャンネル A', channelType: 'GR' })],
      programsByServiceId: {
        10: [
          program({
            programId: 5,
            serviceId: 10,
            startAt,
            endAt: new Date(Date.now() + 90 * 60_000).toISOString(),
          }),
        ],
      },
      reservations: [reservation({ programId: 5, site: 'default', startAt, skip: true })],
    })
    const { queryClient } = renderLive()

    await screen.findByRole('button', { name: /再生/ })
    await interruptionSettled(queryClient)
    expect(screen.queryByText(/録画予約/)).not.toBeInTheDocument()
  })

  it('別チャンネル種別の録画予約では警告が出ない', async () => {
    const startAt = new Date(Date.now() + 30 * 60_000).toISOString()
    stubFetch({
      services: [
        service({ serviceId: 10, name: 'チャンネル A', channelType: 'GR' }),
        service({ serviceId: 20, name: 'チャンネル B', channelType: 'BS' }),
      ],
      // 判定は reservation.channelType と選択中サービスの channelType の直接比較
      // なので（issue #440）、EPG 応答の中身は判定に関与しない --- 予約側の
      // channelType を選択中（GR）と違える（BS）だけで除外されることを見る
      reservations: [
        reservation({ programId: 6, site: 'default', startAt, skip: false, channelType: 'BS' }),
      ],
    })
    const { queryClient } = renderLive('/live?service=100010')

    await screen.findByRole('button', { name: /再生/ })
    await interruptionSettled(queryClient)
    expect(screen.queryByText(/録画予約/)).not.toBeInTheDocument()
  })
})

/**
 * チューナー状態の行（issue #474 判定 (b)）。`components/tuner-status.tsx` の
 * 表示ロジックのうち、ここでは「実際の画面に出るか」を jsdom で確かめる
 * （導出の単体レベルの分岐は `tuner-status.tsx` 自体に置かず、この画面テストで
 * 直接見る --- 表示先が 1 箇所しかないため）。
 */
describe('チューナー状態（issue #474）', () => {
  it('故障チューナーがあるとき「（故障 n）」が destructive の淡い地 + 文字で見える', async () => {
    // 3 本中 1 本だけ故障（2 対 1 の非対称）にする --- 2 対 1 だと `!isFault`
    // へ反転する変異でも表示件数が対称に入れ替わらず、変異が実際に落ちる
    // （2 対 0 だと反転しても両側とも同じ「1」を表示してしまい変異が素通りする。
    // レビュー指摘）。
    stubFetch({
      services: [service({ serviceId: 1, name: 'チャンネル A' })],
      tunersBySite: {
        default: [
          tuner({ index: 0, isFault: false }),
          tuner({ index: 1, isFault: false }),
          tuner({ index: 2, isFault: true }),
        ],
      },
    })
    const { queryClient } = renderLive()

    await screen.findByRole('button', { name: /再生/ })
    await tunerStatusSettled(queryClient)

    // n は「利用可能な本数」（isAvailable && !isFault）で、故障ぶんは含めない
    // （internal/capacity の countable と揃える。issue #474 レビュー指摘）。
    expect(screen.getByText('チューナー2本')).toBeInTheDocument()
    expect(screen.queryByText('default')).not.toBeInTheDocument()
    const badge = screen.getByText('（故障1）')
    expect(badge).toBeInTheDocument()
    expect(badge.className).toContain('text-destructive')
    expect(badge.className).toContain('bg-destructive/10')
  })

  it('故障チューナーが無いときは「（故障 n）」を出さない', async () => {
    stubFetch({
      services: [service({ serviceId: 1, name: 'チャンネル A' })],
      tunersBySite: {
        default: [tuner({ index: 0, isFault: false }), tuner({ index: 1, isFault: false })],
      },
    })
    const { queryClient } = renderLive()

    await screen.findByRole('button', { name: /再生/ })
    await tunerStatusSettled(queryClient)

    expect(screen.getByText('チューナー2本')).toBeInTheDocument()
    expect(screen.queryByText(/故障/)).not.toBeInTheDocument()
  })

  it('設定で無効化（isAvailable: false）したチューナーは n から除く', async () => {
    // capacity の countable（isAvailable && !isFault）と n を揃える regression
    // テスト --- 揃えないと、無効化した本数まで「使える本数」に見え、この行が
    // 消したかった「警告が無い = 大丈夫」の誤読が n 自体で復活する（レビュー指摘）。
    stubFetch({
      services: [service({ serviceId: 1, name: 'チャンネル A' })],
      tunersBySite: {
        default: [
          tuner({ index: 0, isAvailable: true, isFault: false }),
          tuner({ index: 1, isAvailable: false, isFault: false }),
        ],
      },
    })
    const { queryClient } = renderLive()

    await screen.findByRole('button', { name: /再生/ })
    await tunerStatusSettled(queryClient)

    expect(screen.getByText('チューナー1本')).toBeInTheDocument()
  })

  it('観測（全チューナーのうち最も古いもの）が 1 時間より新しいときは「観測が止まっています」を出さない', async () => {
    stubFetch({
      services: [service({ serviceId: 1, name: 'チャンネル A' })],
      tunersBySite: {
        default: [tuner({ index: 0, observedAt: new Date(Date.now() - 5 * 60_000).toISOString() })],
      },
    })
    const { queryClient } = renderLive()

    await screen.findByRole('button', { name: /再生/ })
    await tunerStatusSettled(queryClient)

    expect(screen.getByText('チューナー1本')).toBeInTheDocument()
    expect(screen.queryByText('観測が止まっています')).not.toBeInTheDocument()
  })

  it('観測（全チューナーのうち最も古いもの）が 1 時間より古いときは「観測が止まっています」を出す', async () => {
    stubFetch({
      services: [service({ serviceId: 1, name: 'チャンネル A' })],
      tunersBySite: {
        default: [
          // 最も古い方が判定に使われることも確かめる --- 新しい行が混ざっていても
          // 古い行 1 本があれば「止まっています」を出す
          tuner({ index: 0, observedAt: new Date(Date.now() - 5 * 60_000).toISOString() }),
          tuner({ index: 1, observedAt: new Date(Date.now() - 70 * 60_000).toISOString() }),
        ],
      },
    })
    const { queryClient } = renderLive()

    await screen.findByRole('button', { name: /再生/ })
    await tunerStatusSettled(queryClient)

    expect(screen.getByText('チューナー2本')).toBeInTheDocument()
    expect(screen.getByText('観測が止まっています')).toBeInTheDocument()
  })

  it('複数 site のチューナー状態を site ごとに本数・故障・鮮度を表示する', async () => {
    // site ごとに非対称な本数・故障・鮮度を与え、合算した 1 行ではなく各行へ
    // 混ざらず表示されることを確認する。
    stubFetch({
      services: [service({ serviceId: 1, name: 'チャンネル A' })],
      sites: ['tokyo', 'takamatsu'],
      tunersBySite: {
        tokyo: [
          tuner({ index: 0, isFault: false, observedAt: new Date(Date.now() - 70 * 60_000).toISOString() }),
          tuner({ index: 1, isFault: false }),
          tuner({ index: 2, isFault: true }),
        ],
        takamatsu: [tuner({ index: 0, isFault: false })],
      },
    })
    const { queryClient } = renderLive()

    await screen.findByRole('button', { name: /再生/ })
    await tunerStatusSettled(queryClient)

    const tokyo = screen.getByTestId('tuner-status-tokyo')
    const takamatsu = screen.getByTestId('tuner-status-takamatsu')

    expect(within(tokyo).getByText('tokyo')).toBeInTheDocument()
    expect(within(tokyo).getByText('チューナー2本')).toBeInTheDocument()
    expect(within(tokyo).getByText('（故障1）')).toBeInTheDocument()
    expect(within(tokyo).getByText('観測が止まっています')).toBeInTheDocument()

    expect(within(takamatsu).getByText('takamatsu')).toBeInTheDocument()
    expect(within(takamatsu).getByText('チューナー1本')).toBeInTheDocument()
    expect(within(takamatsu).queryByText(/故障/)).not.toBeInTheDocument()
    expect(within(takamatsu).queryByText('観測が止まっています')).not.toBeInTheDocument()
    expect(screen.getAllByTestId(/^tuner-status-/)).toHaveLength(2)
    expect(screen.queryByText('チューナー3本')).not.toBeInTheDocument()
  })

  it.each([
    ['取得失敗', { tunerStatusBySite: { takamatsu: 500 } }],
    ['取得中', { pendingTunerSites: ['takamatsu'] }],
  ])('別 site が%sでも解決済み site の行を表示する', async (_name, failure) => {
    stubFetch({
      services: [service({ serviceId: 1, name: 'チャンネル A' })],
      sites: ['tokyo', 'takamatsu'],
      tunersBySite: { tokyo: [tuner({ index: 0, isFault: true })] },
      ...failure,
    })
    renderLive()

    const tokyo = await screen.findByTestId('tuner-status-tokyo')
    expect(within(tokyo).getByText('（故障1）')).toBeInTheDocument()
    expect(screen.queryByTestId('tuner-status-takamatsu')).not.toBeInTheDocument()
  })
})

/**
 * 音声（issue #870）。選択は URL（`?audio=`）だけを変え、読み直しはさせない。
 * 実際の音声切替は `components/live-player.test.tsx` の担い。
 */
describe('LivePage / 音声（issue #870）', () => {
  it('設定メニューに標準・主音声・副音声があり、選択は URL だけを変える', async () => {
    const user = userEvent.setup()
    stubFetch({ services: [service({ serviceId: 1, name: 'チャンネル A' })] })
    const { router } = renderLive()

    await startLivePlayback(user)
    const audio = await openLiveSettingsSubmenu(user, '音声')
    expect(within(audio).getByRole('menuitemradio', { name: '標準' })).toHaveAttribute('aria-checked', 'true')
    expect(within(audio).getByRole('menuitemradio', { name: '主音声' })).toBeInTheDocument()
    expect(within(audio).getByRole('menuitemradio', { name: '副音声' })).toBeInTheDocument()

    await selectLiveAudio(user, '副音声')
    expect(router.state.location.search).toMatchObject({ audio: 'sub' })
    await selectLiveAudio(user, '標準')
    expect(router.state.location.search).not.toHaveProperty('audio')

    expect(streamFetchCallCount()).toBe(1)
    expect(streamFetchURLs()[0]).not.toContain('audio')
    expect(leaveHintURLs()).toEqual([])
  })

  it('直リンクの ?audio= が復元される', async () => {
    const user = userEvent.setup()
    stubFetch({ services: [service({ serviceId: 1, name: 'チャンネル A' })] })
    renderLive('/live?service=100001&site=default&audio=sub')

    await startLivePlayback(user)
    await expectLiveAudioSelected(user, '副音声')
  })

  it('未知の ?audio= は標準に落ちる', async () => {
    const user = userEvent.setup()
    stubFetch({ services: [service({ serviceId: 1, name: 'チャンネル A' })] })
    const { router } = renderLive('/live?service=100001&site=default&audio=both')

    await startLivePlayback(user)
    await expectLiveAudioSelected(user, '標準')
    // **ラジオの表示だけでは判定しない。** route search に無効な値が残っていても
    // 標準の選択肢は見た目上 checked になりうるため、URL から落ちたことを確認する。
    expect(router.state.location.search).not.toHaveProperty('audio')
  })

  it('チャンネルを切り替えても音声を保つ（一覧のリンクが ?audio= を運ぶ）', async () => {
    stubFetch({
      services: [
        service({ serviceId: 1, name: 'チャンネル A' }),
        service({ serviceId: 2, name: 'チャンネル B' }),
      ],
    })
    renderLive('/live?service=100001&site=default&audio=main')
    const link = await screen.findByRole('link', { name: /チャンネル B/ })
    expect(link.getAttribute('href')).toContain('audio=main')
  })
})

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

    const { queryClient } = renderLive('/live', queryGcTimeMs)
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

    renderLive('/live?service=100001&site=default')
    expect(await screen.findByText('A の番組')).toBeInTheDocument()

    await user.click(screen.getByRole('link', { name: /チャンネル B/ }))
    await waitFor(() => expect(releaseB).not.toBeNull())

    expect(screen.queryByText('A の番組')).not.toBeInTheDocument()
    expect(screen.queryByText('予定:')).not.toBeInTheDocument()
    act(() => releaseB?.())
    expect(await screen.findByText('B の番組')).toBeInTheDocument()
  })
})
