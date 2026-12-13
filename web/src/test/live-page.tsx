// ライブ画面のページテストが共有する fixture。画面全体の検査（live.test.tsx）と番組境界の再取得
// （live-program-boundary.test.tsx）の両方が使う。録画・ライブの player は `@/test/ts-player` の偽物で差し替える。
// API の応答（stubFetch）・描画（renderLive）・後始末を置く。責務ごとの検査は各スイートに残す。
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { RouterProvider } from '@tanstack/react-router'
import { render } from '@testing-library/react'
import { afterEach, vi } from 'vitest'

import type { ProgramListItem, Recording, Reservation, Service, Tuner } from '@/api/generated'
import { ToastProvider } from '@/components/toaster'
import { createLoadedAppRouter } from '@/test/app-router'
import { resetTsPlayerMock } from '@/test/ts-player'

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
export async function renderLive(initialEntry = '/live', queryGcTimeMs?: number) {
  window.scrollTo = vi.fn()

  const router = await createLoadedAppRouter([initialEntry])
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
  /** `GET /api/reservations/schedule`（全サイト分）。既定は空 --- 中断予測（issue #235）用。 */
  reservations?: Reservation[]
  /** サイト名一覧（`GET /api/sites`）。既定は `['default']` の単一サイト。 */
  sites?: string[]
  recording?: Recording | (() => Recording)
  /** `GET /api/sites/{site}/tuners`。site ごとに指定しない限り空配列（issue #474）。 */
  tunersBySite?: Record<string, Tuner[]>
  tunerStatusBySite?: Record<string, number>
  pendingTunerSites?: string[]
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
    tunersBySite = {},
    tunerStatusBySite = {},
    pendingTunerSites = [],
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

    if (url.pathname === '/api/reservations/schedule') {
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

    // 中継は偽の player が読むので、この経路へ fetch は来ない（再生の前に player を作らないことは pages/live.test.tsx が見る）。
    if (url.pathname.includes('/live/stream')) return Promise.reject(new TypeError('Failed to fetch'))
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
  resetTsPlayerMock()
  vi.restoreAllMocks()
})
