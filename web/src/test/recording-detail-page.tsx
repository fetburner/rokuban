// 詳細ページの責務別テストは、この共有 API/React fixture と HLS mock を使う。
// cleanup と mock の復元もここで登録し、各テストファイルが同じ境界を保つ。
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { RouterProvider, createMemoryHistory, createRouter } from '@tanstack/react-router'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, vi } from 'vitest'
import { requireValue } from '@/test/require-value'
import { recordingMedia } from '@/test/recording-media'
import type {
  EncodeProfileSummary,
  Recording,
  RecordingChapterReview,
  RecordingChapters,
  DropStat,
  Rule,
} from '@/api/generated'
import { ToastProvider } from '@/components/toaster'
import { routeTree } from '@/routes'
import { assertNoDuplicateAlertText } from '@/test/duplicate-alerts'

type RecordingTsInstance = {
  readonly video: HTMLVideoElement
  follow: boolean
  emitFatalError(): void
}

const recordingTsMockState = vi.hoisted(() => ({ instances: [] as RecordingTsInstance[] }))

// TS 再生の player を偽物にする。load は実際に fetch するので、サーバー側の 410 / 503 が
// 「load の reject（HTTP ステータス付き）」として届く。映像は描かない（jsdom は MSE を持たない）。
vi.mock('@mpeg2toh264/player', () => {
  class FakeMpeg2TsPlayer extends EventTarget implements RecordingTsInstance {
    readonly video: HTMLVideoElement
    follow: boolean
    audio: null = null
    readonly load = vi.fn(async (url: string) => {
      this.video.dataset.hlsSource = url
      const response = await fetch(url)
      if (!response.ok) throw new Error(`HTTP ${response.status} ${response.statusText}`)
    })
    readonly destroy = vi.fn()
    readonly stop = vi.fn()
    readonly selectAudio = vi.fn()
    readonly selectDualMono = vi.fn()

    constructor(video: HTMLVideoElement, options: { follow?: boolean } = {}) {
      super()
      this.video = video
      this.follow = options.follow ?? false
      recordingTsMockState.instances.push(this)
    }

    emitFatalError(): void {
      this.dispatchEvent(new CustomEvent('error', { detail: { error: new Error('recording TS failed') } }))
    }
  }
  return { Mpeg2TsPlayer: FakeMpeg2TsPlayer }
})

export function emitRecordingHlsError(media: HTMLVideoElement): void {
  const instance = [...recordingTsMockState.instances].reverse().find((player) => player.video === media)
  if (!instance) throw new Error('video に接続した TS player がありません')
  instance.emitFatalError()
}

afterEach(() => {
  try {
    assertNoDuplicateAlertText()
  } finally {
    cleanup()
    vi.restoreAllMocks()
    recordingTsMockState.instances.length = 0
  }
})

export function sampleRecording(overrides: Partial<Recording> = {}): Recording {
  return {
    id: 3,
    site: 'default',
    source: 'manual',
    serviceName: 'ＯＨＫ',
    channelType: 'GR',
    channel: '27',
    networkId: 32678,
    serviceId: 5168,
    eventId: 1,
    title: '単体ページの録画',
    startAt: '2026-01-01T12:00:00Z',
    durationMs: 1_800_000,
    status: 'finished',
    keepOriginal: 'always',
    hlsPlayback: [],
    media: recordingMedia(overrides.id ?? 3, overrides.encodedAssets),
    cmDetection: { state: 'disabled' },
    createdAt: '2026-01-01T12:30:00Z',
    ...overrides,
  }
}

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(body === null ? null : JSON.stringify(body), {
    status,
    headers: body === null ? undefined : { 'Content-Type': 'application/json' },
  })
}

export function sampleRule(overrides: Partial<Rule> = {}): Rule {
  return {
    id: 5,
    name: 'サンプルルール',
    enabled: true,
    priority: 0,
    keepOriginal: 'always',
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    ...overrides,
  }
}

/**
 * createFakeServer は `GET /api/recordings/{id}` 単体取得とその周辺
 * （削除・復元・完全削除・追加エンコード）を状態を持ってシミュレートする。
 * `recordings.test.tsx` の `createFakeRecordingsServer` は一覧
 * （`GET /api/recordings`）専用なので、単体ページのテストにそのまま使えない
 * （このページは一覧を叩かない）。
 */
export function createFakeServer(options: {
  recording: Recording | null
  sites?: string[]
  encodeProfiles?: EncodeProfileSummary[]
  rules?: Rule[]
  /** cmDetectCapability は `GET /api/capabilities` の cmDetect（cm_detect.enabled）。既定は無効。 */
  cmDetectCapability?: boolean
  /** rulesResponse はルール一覧の解決を遅延させるテスト用。 */
  rulesResponse?: () => Promise<Response>
  // deleteResponse / restoreResponse / purgeResponse / encodePostResponse は
  // 各操作の応答を差し替える（既定は成功）。失敗トーストや 409 翻訳の確認用。
  deleteResponse?: () => Response
  restoreResponse?: () => Response
  purgeResponse?: () => Response
  encodePostResponse?: () => Response
  /** encodedRemoveResponse は `DELETE …/encoded/{profile}` の応答を差し替える（409 翻訳の確認用）。 */
  encodedRemoveResponse?: () => Response
  chapterDeleteResponse?: () => Response
  // encodePolicyResponse は Promise 版も許す --- PATCH が解決する前の中間状態
  // （保存中…の表示）を確認するテストが、呼び出し側で自分の Promise を渡して
  // 解決タイミングを制御できるようにするため。
  encodePolicyResponse?: () => Response | Promise<Response>
  /** playbackState は別ページをまたぐサーバー再開位置を共有するテスト用。 */
  playbackState?: { positionMs?: number }
  /** recordingReadResponse は単体取得の REST 応答タイミングを制御する。 */
  recordingReadResponse?: (recording: Recording) => Promise<Response>
  chapters?: RecordingChapters
  chaptersResponse?: () => Promise<Response>
  chapterReview?: RecordingChapterReview
  chapterReviewResponse?: () => Response
  dropStats?: DropStat[]
  /**
   * seriesRecordings は `GET /api/recordings?seriesOf=` に返す行（「次の
   * エピソード」の探索。M8-6）。既定は空。
   */
  seriesRecordings?: Recording[]
}) {
  let recording = options.recording
  let recordingHLSFailures = 0
  const sites = options.sites ?? ['default']
  const encodeProfiles = options.encodeProfiles ?? []
  const rules = options.rules ?? []
  const rulesResponse = options.rulesResponse
  const deleteResponse = options.deleteResponse
  const restoreResponse = options.restoreResponse
  const purgeResponse = options.purgeResponse
  const encodePostResponse = options.encodePostResponse
  const chapterDeleteResponse = options.chapterDeleteResponse
  const encodePolicyResponse = options.encodePolicyResponse
  const recordingReadResponse = options.recordingReadResponse
  const playbackState = options.playbackState ?? {}
  let currentChapters: RecordingChapters = options.chapters ?? {
    version: 'chapters-v1',
    detectionPending: false,
    source: 'auto' as const,
    spans: [],
  }

  const fetchMock = vi.fn((input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input), 'http://localhost')
    const method = init?.method ?? 'GET'

    if (url.pathname === '/api/breakers') return Promise.resolve(jsonResponse([]))
    if (url.pathname === '/api/capabilities') return Promise.resolve(jsonResponse({ cmDetect: options.cmDetectCapability ?? false }))
    // サイトレジストリを先に解決する。
    if (url.pathname === '/api/sites') return Promise.resolve(jsonResponse(sites))
    if (url.pathname === '/api/encode-profiles') return Promise.resolve(jsonResponse(encodeProfiles))
    if (url.pathname === '/api/rules' && method === 'GET') {
      return rulesResponse ? rulesResponse() : Promise.resolve(jsonResponse(rules))
    }

    // 「次のエピソード」の探索（`?seriesOf=`）。他の経路がこの一覧を叩かないので、
    // ハンドラを足しても既存のテストの「unexpected fetch」は変わらない。
    if (url.pathname === '/api/recordings' && method === 'GET') {
      return Promise.resolve(jsonResponse(options.seriesRecordings ?? []))
    }

    const getMatch = /^\/api\/recordings\/(\d+)$/.exec(url.pathname)
    if (getMatch && method === 'GET') {
      const id = Number(getMatch[1])
      const requested = recording?.id === id
        ? recording
        : options.seriesRecordings?.find((item) => item.id === id)
      if (!requested) {
        return Promise.resolve(jsonResponse({ error: 'not found' }, 404))
      }
      if (recordingReadResponse) return recordingReadResponse(requested)
      return Promise.resolve(
        jsonResponse(
          playbackState.positionMs === undefined
            ? requested
            : { ...requested, resumePositionMs: playbackState.positionMs },
        ),
      )
    }

    const deleteMatch = /^\/api\/recordings\/(\d+)$/.exec(url.pathname)
    if (deleteMatch && method === 'DELETE') {
      if (deleteResponse) return Promise.resolve(deleteResponse())
      const id = Number(deleteMatch[1])
      if (!recording || recording.id !== id) {
        return Promise.resolve(jsonResponse({ error: 'not found' }, 404))
      }
      recording = { ...recording, deletedAt: '2026-01-05T00:00:00Z' }
      return Promise.resolve(jsonResponse(null, 204))
    }

    const restoreMatch = /^\/api\/recordings\/(\d+)\/restore$/.exec(url.pathname)
    if (restoreMatch && method === 'POST') {
      if (restoreResponse) return Promise.resolve(restoreResponse())
      const id = Number(restoreMatch[1])
      if (!recording || recording.id !== id) {
        return Promise.resolve(jsonResponse({ error: 'not found' }, 404))
      }
      const { deletedAt: _deletedAt, ...rest } = recording
      recording = rest
      return Promise.resolve(jsonResponse(null, 204))
    }

    const purgeMatch = /^\/api\/recordings\/(\d+)\/purge$/.exec(url.pathname)
    if (purgeMatch && method === 'POST') {
      if (purgeResponse) return Promise.resolve(purgeResponse())
      const id = Number(purgeMatch[1])
      if (!recording || recording.id !== id) {
        return Promise.resolve(jsonResponse({ error: 'not found' }, 404))
      }
      // 完全削除予約後の再取得では tombstone が 404 になる API 契約を模す。
      recording = null
      return Promise.resolve(jsonResponse(null, 204))
    }

    const encodeMatch = /^\/api\/recordings\/(\d+)\/encode-profiles$/.exec(url.pathname)
    if (encodeMatch && method === 'POST') {
      if (encodePostResponse) return Promise.resolve(encodePostResponse())
      const id = Number(encodeMatch[1])
      if (!recording || recording.id !== id) {
        return Promise.resolve(jsonResponse({ error: 'not found' }, 404))
      }
      const body: { profiles?: string[] } = init?.body ? JSON.parse(String(init.body)) : {}
      recording = {
        ...recording,
        encodeProfiles: [...(recording.encodeProfiles ?? []), ...(body.profiles ?? [])],
      }
      return Promise.resolve(jsonResponse(null, 204))
    }

    const encodedRemoveMatch = /^\/api\/recordings\/(\d+)\/encoded\/([^/]+)$/.exec(url.pathname)
    if (encodedRemoveMatch && method === 'DELETE') {
      if (options.encodedRemoveResponse) return Promise.resolve(options.encodedRemoveResponse())
      const id = Number(encodedRemoveMatch[1])
      const profile = decodeURIComponent(requireValue(encodedRemoveMatch[2]))
      if (!recording || recording.id !== id) {
        return Promise.resolve(jsonResponse({ error: 'not found' }, 404))
      }
      // 外した版は応答直後の取得から出ない API 契約を模す。
      recording = {
        ...recording,
        encodeProfiles: (recording.encodeProfiles ?? []).filter((p) => p !== profile),
        encodedAssets: (recording.encodedAssets ?? []).filter((a) => a.profile !== profile),
      }
      return Promise.resolve(jsonResponse(null, 204))
    }

    const policyMatch = /^\/api\/recordings\/(\d+)\/encode-policy$/.exec(url.pathname)
    if (policyMatch && method === 'PATCH') {
      if (encodePolicyResponse) return Promise.resolve(encodePolicyResponse())
      const id = Number(policyMatch[1])
      if (!recording || recording.id !== id) {
        return Promise.resolve(jsonResponse({ error: 'not found' }, 404))
      }
      const body: { keepOriginal?: Recording['keepOriginal'] } = init?.body
        ? JSON.parse(String(init.body))
        : {}
      if (body.keepOriginal !== undefined) {
        recording = { ...recording, keepOriginal: body.keepOriginal }
      }
      return Promise.resolve(jsonResponse(null, 204))
    }

    if (/^\/api\/recordings\/\d+\/drop-stats$/.test(url.pathname)) {
      return Promise.resolve(jsonResponse(options.dropStats ?? []))
    }
    if (/^\/api\/recordings\/\d+\/chapters$/.test(url.pathname) && method === 'GET') {
      return options.chaptersResponse
        ? options.chaptersResponse()
        : Promise.resolve(jsonResponse(currentChapters))
    }
    if (/^\/api\/recordings\/\d+\/chapter-review$/.test(url.pathname) && method === 'GET') {
      if (options.chapterReviewResponse) return Promise.resolve(options.chapterReviewResponse())
      return Promise.resolve(jsonResponse(options.chapterReview ?? {
        materialsAvailable: false, logoRanges: [], candidates: [], autoSpans: [],
      }))
    }
    if (/^\/api\/recordings\/\d+\/cm-detection\/retry$/.test(url.pathname) && method === 'POST' && recording) {
      recording = { ...recording, cmDetection: { state: 'detecting' } }
      if (currentChapters.source === 'auto') {
        currentChapters = { source: 'auto', detectionPending: true, version: 'detecting', spans: [] }
      }
      return Promise.resolve(jsonResponse(null, 204))
    }
    const chapterEditsMatch = /^\/api\/recordings\/(\d+)\/chapter-edits$/.exec(url.pathname)
    if (chapterEditsMatch && method === 'DELETE') {
      if (chapterDeleteResponse) return Promise.resolve(chapterDeleteResponse())
      currentChapters = { ...currentChapters, source: 'auto', version: 'chapters-reset-v1' }
      return Promise.resolve(jsonResponse(null, 204))
    }
    if (chapterEditsMatch && method === 'PUT') {
      const body = init?.body
        ? (JSON.parse(String(init.body)) as { version: string; spans: RecordingChapters['spans'] })
        : { version: '', spans: [] }
      currentChapters = {
        ...currentChapters,
        source: 'user',
        version: `user:${body.version}`,
        spans: body.spans,
      }
      return Promise.resolve(jsonResponse(null, 204))
    }
    const playbackPositionMatch = /^\/api\/recordings\/(\d+)\/playback-position$/.exec(url.pathname)
    if (playbackPositionMatch && (method === 'PUT' || method === 'DELETE')) {
      playbackState.positionMs =
        method === 'PUT' && init?.body
          ? (JSON.parse(String(init.body)) as { positionMs: number }).positionMs
          : undefined
      return Promise.resolve(jsonResponse(null, 204))
    }
    const watchedMatch = /^\/api\/recordings\/(\d+)\/watched$/.exec(url.pathname)
    if (watchedMatch && (method === 'PUT' || method === 'DELETE')) {
      const id = Number(watchedMatch[1])
      if (recording?.id === id) {
        recording = {
          ...recording,
          watchedAt: method === 'PUT' ? '2026-10-01T00:00:00Z' : undefined,
        }
      }
      return Promise.resolve(jsonResponse(null, 204))
    }
    if (/^\/api\/media\/stores\/[^/]+\/recordings\/\d+\/ts\/v\d+$/.test(url.pathname)) {
      if (recordingHLSFailures > 0) {
        recordingHLSFailures -= 1
        return Promise.resolve(new Response('expired generation\n', { status: 410 }))
      }
      return Promise.resolve(new Response('ts', { status: 200 }))
    }

    throw new Error(`unexpected fetch: ${method} ${url.pathname}`)
  })

  globalThis.fetch = fetchMock as unknown as typeof fetch
  return {
    fetchMock,
    /** setRecording はサーバー側の録画を差し替える（取り直しは呼び出し側が invalidate する）。 */
    setRecording: (next: Recording) => {
      recording = next
    },
    /** setChapters はサーバー側の層を差し替える（再取得は呼び出し側が invalidate する）。 */
    setChapters: (next: RecordingChapters) => {
      currentChapters = next
    },
    /** failRecordingHLS は録画の TS（`ts/v{gen}`）を次の count 回だけ 410 にする。 */
    failRecordingHLS: (count: number) => {
      recordingHLSFailures = count
    },
  }
}

export function renderAt(path: string) {
  window.scrollTo = vi.fn()
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [path] }),
  })
  render(
    <QueryClientProvider client={queryClient}>
      <ToastProvider>
        <RouterProvider router={router as never} />
      </ToastProvider>
    </QueryClientProvider>,
  )
  return { queryClient, router }
}

export async function selectDetailTab(name: '番組' | '版' | '記録') {
  const tab = await screen.findByRole('tab', { name })
  fireEvent.click(tab)
  return tab
}

export async function openRecordingMenu() {
  fireEvent.click(await screen.findByRole('button', { name: '録画のその他の操作' }))
  return screen.findByRole('menu')
}

export async function expandKeepOriginalEditor() {
  fireEvent.click(await screen.findByRole('button', { name: 'この回だけ変える' }))
  return screen.findByLabelText('原本の保持')
}

/** jsdom の video 要素は再生位置と長さを自動更新しないので、テストから設定する。 */
export function setMediaProps(video: HTMLVideoElement, props: { currentTime?: number; duration?: number }) {
  for (const [key, value] of Object.entries(props)) {
    Object.defineProperty(video, key, { value, writable: true, configurable: true })
  }
}
