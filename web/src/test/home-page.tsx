import type { QueryClient } from '@tanstack/react-query'
import { fireEvent, screen, within } from '@testing-library/react'
import { vi } from 'vitest'

import type { CapacityOverage, CircuitBreaker, EncodeQueueSummary, Recording, Reservation, StorageRoot } from '@/api/generated'
import { HomePage } from '@/pages/home'
import { recordingMedia } from '@/test/recording-media'
import { recordingTimelineList } from '@/test/recording-timeline'
import { renderInRouter } from '@/test/router'

/**
 * ホームの画面テストが共有する固定の時刻・録画と予約の組み立て・API の stub。
 * `pages/home.test.tsx` と `pages/home-timeline-window.integration.test.tsx` が import する。
 * 時計の固定はここでは行わず、各テストファイルが `vi.setSystemTime(nowMs)` で行う。
 */

/** 時刻はローカルの 0 時基準で組む（表示に時刻が入るのでタイムゾーンに依存させない）。 */
export const dayStart = new Date(2026, 6, 25, 0, 0, 0, 0)
export const nowMs = dayStart.getTime() + 20 * 3_600_000 // 当日 20:00 を「今」とする
export const HOUR = 3_600_000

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
export const FAILED_RECORDING_SCAN_LIMIT = 20

export function iso(offsetMsFromNow: number): string {
  return new Date(nowMs + offsetMsFromNow).toISOString()
}

export function recording(id: number, title: string, status: Recording['status'], overrides: Partial<Recording> = {}): Recording {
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

export function reservation(id: number, title: string, startOffsetMs: number, overrides: Partial<Reservation> = {}): Reservation {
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

export function breaker(name: CircuitBreaker['name'] = 'ruler_deletes'): CircuitBreaker {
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

export function overage(startOffsetMs: number, endOffsetMs: number): CapacityOverage {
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

export type Fixtures = {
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
export function stubApi(fixtures: Fixtures) {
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

export function renderHome(path = '/?mode=ops', queryClient?: QueryClient) {
  return renderInRouter(<HomePage />, { path: '/', initialEntries: [path], queryClient })
}

export async function openTimelineDetails() {
  const details = await screen.findByTestId('home-timeline-details')
  fireEvent.click(within(details).getByText('録画・予約の詳細'))
  return details
}
