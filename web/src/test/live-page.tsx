// ライブ画面のページテストが共有する fixture。画面全体の検査（live.test.tsx）と番組境界の再取得
// （live-program-boundary.test.tsx）の両方が使う。hls.js の fake・API の応答（stubFetch）・描画（renderLive）・後始末を置く。
// 責務ごとの検査は各スイートに残す。
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { RouterProvider, createMemoryHistory, createRouter } from '@tanstack/react-router'
import { render } from '@testing-library/react'
import { afterEach, vi } from 'vitest'
import type Hls from 'hls.js'

import type { LiveProfileSummary, ProgramListItem, Recording, Reservation, Service, Tuner } from '@/api/generated'
import { ToastProvider } from '@/components/toaster'
import type { HlsLike } from '@/lib/hls-player'
// routeTree の遅延画面は、テスト本体の findBy の待ち時間の外で読み込んでおく。
// 読み込みを先頭のテストが既定の 1 秒の中で払うと、遅い環境で落ちる。
import '@/pages/live'
import { routeTree } from '@/routes'

type HlsOptions = ConstructorParameters<typeof Hls>[0]
type PageHlsRecord = { options: HlsOptions; sources: string[] }

const pageHlsMockState = vi.hoisted(() => ({
  instances: [] as PageHlsRecord[],
  /** フェイク hls.js が読ませる同期点の遅延（秒）。テストごとに既定へ戻す。 */
  latency: 0,
}))

/** pageHlsMockState は fake hls.js が作ったインスタンスの記録と、読ませる遅延の状態。 */
export { pageHlsMockState }

vi.mock('hls.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('hls.js')>()
  class FakeHls implements HlsLike {
    static Events = original.Events
    static isSupported = () => true
    on = vi.fn<HlsLike['on']>()
    loadSource = vi.fn<HlsLike['loadSource']>((source) => this.record.sources.push(source))
    attachMedia = vi.fn<HlsLike['attachMedia']>()
    destroy = vi.fn<HlsLike['destroy']>()
    subtitleDisplay = true
    audioTrack = 0
    audioTracks: HlsLike['audioTracks'] = []
    get latency(): number {
      return pageHlsMockState.latency
    }
    mainForwardBufferInfo: HlsLike['mainForwardBufferInfo'] = null
    private record: PageHlsRecord
    constructor(options?: HlsOptions) {
      this.record = { options, sources: [] }
      pageHlsMockState.instances.push(this.record)
    }
  }
  return { ...original, default: FakeHls }
})

export function service(overrides: Partial<Service>): Service {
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

export function program(overrides: Partial<ProgramListItem>): ProgramListItem {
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

/**
 * renderLive は実際の routeTree（`@/routes`）を使って `/live` を開く。
 *
 * `useSearch({ from: '/live' })` は routes.tsx が登録した `validateSearch` に
 * 依存するため、`test/router.tsx` の `renderInRouter`（validateSearch を持たない
 * 汎用の 1 ルート）ではなく、`routes.test.tsx` の `/search` テストと同じ流儀で
 * 本物のルートツリーを使う。
 */
export function renderLive(initialEntry = '/live', queryGcTimeMs?: number) {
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
 * liveProfilesHold.release は `stubFetch({ pendingLiveProfiles: true })` で保留した
 * `GET /api/live-profiles` を解放する（解放するまで一覧が届かない状況を作る）。
 */
export const liveProfilesHold: { release: (() => void) | null } = { release: null }

/** stubFetch は pathname ごとに応答を振り分ける（routes.test.tsx と同じ形）。 */
export function stubFetch(options: {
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
  /**
   * `GET /api/live-profiles`（issue #869）。**既定は空配列** --- 既存のテストは
   * 「一覧が無いデプロイ」の挙動（設定メニューに画質項目を出さない）をそのまま見る。
   */
  liveProfiles?: LiveProfileSummary[]
  recording?: Recording | (() => Recording)
  recordingHlsResponse?: (path: string) => Response
  /** `GET /api/sites/{site}/tuners`。site ごとに指定しない限り空配列（issue #474）。 */
  tunersBySite?: Record<string, Tuner[]>
  tunerStatusBySite?: Record<string, number>
  pendingTunerSites?: string[]
  /**
   * `GET /api/live-profiles` を未解決のまま保持する（レビュー指摘の再演用）。
   * 解放するまで一覧が届かない状況を作る。
   */
  pendingLiveProfiles?: boolean
  /**
   * プレイリスト（`.../live/playlist.m3u8`）の応答。既定は `'unreachable'`
   * （`TypeError` で reject）で、この画面のテストがプレイヤー本体の状態遷移に
   * 踏み込まないようにしてある（状態遷移は `components/live-player.test.tsx`）。
   *
   * `'ok'` にすると probe が通って hls.js が初期化され、進捗監視による
   * **停滞時の自動降格**（issue #871）を画面の配線として確かめられる。
   */
  playlist?: 'unreachable' | 'ok'
}) {
  const {
    services = [],
    programsByServiceId = {},
    allSitePrograms = false,
    live = true,
    capabilitiesStatus = 200,
    reservations = [],
    sites = ['default'],
    liveProfiles = [],
    recording: recordingResponse,
    recordingHlsResponse,
    tunersBySite = {},
    tunerStatusBySite = {},
    pendingTunerSites = [],
    pendingLiveProfiles = false,
    playlist = 'unreachable',
  } = options
  globalThis.fetch = vi.fn((input: string | URL | Request) => {
    const url = new URL(String(input), 'http://localhost')

    if (url.pathname === '/api/live-profiles') {
      const body = JSON.stringify(liveProfiles)
      if (pendingLiveProfiles) {
        return new Promise<Response>((resolve) => {
          liveProfilesHold.release = () =>
            resolve(new Response(body, { status: 200 }))
        })
      }
      return Promise.resolve(new Response(body, { status: 200 }))
    }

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

    // ライブ視聴の HLS プレイリストは OpenAPI 対象外の別経路。この画面の
    // テストではプレイヤー本体を検証しない（components/live-player.test.tsx が
    // 状態遷移を担う）ので、streamer 不在（unreachable）に落として hls.js の
    // 動的 import を誘発しない。**この経路への fetch が実際に呼ばれたかどうか
    // 自体は、選択と再生の分離（issue #234 M7-1）の判定に使う**
    // ---「再生」ボタンを押すまで一度も呼ばれないことを見る
    if (url.pathname.includes('/live/playlist.m3u8')) {
      if (playlist === 'ok') {
        // media playlist。全プロファイルを束ねた master（`#EXT-X-STREAM-INF` が
        // 2 行以上）にすると `LivePlayer` が自動降格を止める（issue #871）
        return Promise.resolve(new Response('#EXTM3U\n#EXTINF:2,\nsegments/0.ts', { status: 200 }))
      }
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

afterEach(() => {
  vi.restoreAllMocks()
  liveProfilesHold.release = null
  pageHlsMockState.latency = 0
})
