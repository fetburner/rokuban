import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, createRouter, RouterProvider } from '@tanstack/react-router'
import { act, render, waitFor } from '@testing-library/react'
import { expect, vi } from 'vitest'

import type {
  CapacityOverage,
  ProgramListItem,
  Reservation,
  Service,
} from '@/api/generated'
import { ToastProvider } from '@/components/toaster'
// routeTree の遅延画面は、テスト本体の findBy の待ち時間の外で読み込んでおく。
// 読み込みを先頭のテストが既定の 1 秒の中で払うと、遅い環境で落ちる。
import '@/pages/programs'
import { routeTree } from '@/routes'
import type { ApiRequest, ApiRouteBodies, ApiRoutes } from '@/test/api-stub'

/**
 * テストが共有する、正時に揃えた固定の瞬間。番組 fixture はこの瞬間から
 * 組み立てる。時計の固定はここでは行わず、各テストファイルが
 * `vi.setSystemTime(pinnedNow)` で行う。
 */
export const pinnedNow = new Date('2026-08-14T12:00:00+09:00')

/**
 * ページは「今」を時刻境界に切り捨てた時刻を時間窓の起点にする。`pinnedNow` は
 * 正時に揃えてあり、`origin` はその起点に一致する。テストの番組も同じ起点から
 * 組み立てて、リスト（6 時間窓）とグリッド（24 時間窓）の違いが見えるように
 * 配置する。
 */
export const origin = pinnedNow.getTime()
export const viewKey = 'rokuban:programs:view'
export const gridScaleKey = 'rokuban:programs:grid-scale'

export const services: Service[] = [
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
export const subService: Service = {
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

export function program(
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
export const soon = program(1, 1024, 1, 'ニュース7')
/** 現在放送中の番組。再生ボタンの録画詳細リンクをテストする。 */
export const airingSoon: ProgramListItem = {
  ...soon,
  startAt: new Date(origin - 30 * 60_000).toISOString(),
  endAt: new Date(origin + 30 * 60_000).toISOString(),
  recordingId: 42,
}
/** 同時刻・別サービスの番組。グリッドでは横に並ぶ。 */
export const alsoSoon = program(2, 1032, 1, '手話ニュース', 32737)
/** 8 時間後の番組。リストの最初の窓には入らず、グリッド（24 時間）には入る。 */
export const later = program(3, 1024, 8, '深夜ドラマ')

export const allPrograms = [soon, alsoSoon, later]

/** programAtAbsolute は絶対時刻を起点にした 1 時間番組を作る（日付ジャンプのテスト用）。 */
export function programAtAbsolute(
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

export function reservation(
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
export function overage(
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

export function errorResponse(status: number, message: string): Response {
  return new Response(JSON.stringify({ error: message }), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

export function deferred<T>() {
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
export const encodeProfiles = [{ name: 'h264', container: 'mp4' as const }]

/**
 * programsRoutes は programs のテストが共通に使う応答。ページ固有の近似（局・
 * 予約・超過・プロファイルの既定値）はここに置く。
 *
 * 予約 / 取消（PUT・DELETE の intent）と overrides の PATCH は、既定では 204
 * No Content（値 undefined）を返す。失敗させるテストは同じキーを関数で上書きする。
 */
export const programsRoutes = {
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
export function programRoutes(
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
export function searchRoute(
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
export function stubMatchMedia(initial: boolean) {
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

/**
 * renderPage は本物の routeTree（`@/routes`）で `ProgramsPage`（`/programs`。
 * ホーム新設（M8-3）前は `/` だった）を描く。
 *
 * `useSearch`/`useNavigate` を使うため（issue #231。チャンネル絞り込みの
 * URL 化）、最小限のアドホックなルート木ではなく実際の `/programs` ルート定義
 * （`validateSearch` を含む）を使う必要がある --- `pages/recordings.test.tsx`
 * の `renderPage` と同じ理由・同じ形。
 */
export function renderPage(path = '/programs') {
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
export async function overagesSettled(queryClient: QueryClient): Promise<void> {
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
export async function reservationsSettled(queryClient: QueryClient): Promise<void> {
  await waitFor(() => {
    const queries = queryClient.getQueryCache().findAll({ queryKey: ['/api/reservations'] })
    expect(queries).not.toHaveLength(0)
    expect(queries.map((q) => q.state.status)).toEqual(queries.map(() => 'success'))
  })
}
