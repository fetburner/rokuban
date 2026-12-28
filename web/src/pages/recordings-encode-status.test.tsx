import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { RouterProvider } from '@tanstack/react-router'
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import type { Recording } from '@/api/generated'
import { recordingMedia } from '@/test/recording-media'
import { ToastProvider } from '@/components/toaster'
import { useServerEvents } from '@/lib/events'
import { EncodeStatusBadges } from '@/components/recording-badges'
import { createLoadedAppRouter } from '@/test/app-router'

/**
 * 完了していないエンコードプロファイルの試行状態の表示（issue #316）。
 *
 * `recordings-ingest.test.tsx` と同じ構造 --- 録画単体ページ越しに見ることで
 * ヘッダーのバッジ（`EncodeStatusBadges`）と一覧の行の両方が同じコードで
 * 描かれることを担保する。
 */

class EventSourceStub {
  static last: EventSourceStub | null = null
  private listeners = new Map<string, Set<(event: Event) => void>>()

  constructor(_url: string) {
    EventSourceStub.last = this
  }

  addEventListener(type: string, listener: (event: Event) => void): void {
    const set = this.listeners.get(type) ?? new Set()
    set.add(listener)
    this.listeners.set(type, set)
  }

  removeEventListener(type: string, listener: (event: Event) => void): void {
    this.listeners.get(type)?.delete(listener)
  }

  close(): void {}

  emit(type: string, data: string): void {
    const event = new MessageEvent(type, { data })
    for (const listener of this.listeners.get(type) ?? []) listener(event)
  }
}

function ServerEvents() {
  useServerEvents()
  return null
}

function sampleRecording(overrides: Partial<Recording> = {}): Recording {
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
    title: 'エンコード状態を見る録画',
    startAt: '2026-01-01T12:00:00Z',
    durationMs: 1_800_000,
    status: 'finished',
    keepOriginal: 'always',
    media: recordingMedia(overrides.id ?? 3, overrides.encodedAssets),
    cmDetection: { state: 'disabled' },
    createdAt: '2026-01-01T12:30:00Z',
    sizeBytes: 1_000_000,
    ...overrides,
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(body === null ? null : JSON.stringify(body), {
    status,
    headers: body === null ? undefined : { 'Content-Type': 'application/json' },
  })
}

async function renderRecording(recording: Recording) {
  window.scrollTo = vi.fn()
  globalThis.EventSource = EventSourceStub as unknown as typeof EventSource
  globalThis.fetch = vi.fn((input: string | URL | Request) => {
    const url = new URL(String(input), 'http://localhost')
    if (url.pathname === '/api/breakers') return Promise.resolve(jsonResponse([]))
    if (url.pathname === '/api/sites') return Promise.resolve(jsonResponse(['default']))
    if (url.pathname === '/api/encode-profiles') return Promise.resolve(jsonResponse([]))
    if (url.pathname === `/api/recordings/${recording.id}`) {
      return Promise.resolve(jsonResponse(recording))
    }
    if (/^\/api\/recordings\/\d+\/drop-stats$/.test(url.pathname)) {
      return Promise.resolve(jsonResponse([]))
    }
    throw new Error(`unexpected fetch: ${url.pathname}`)
  }) as unknown as typeof fetch

  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const router = await createLoadedAppRouter([`/recordings/${recording.id}`])
  render(
    <QueryClientProvider client={queryClient}>
      <ServerEvents />
      <ToastProvider>
        <RouterProvider router={router as never} />
      </ToastProvider>
    </QueryClientProvider>,
  )
}

/** renderList は録画一覧（`/recordings`）を描画する（一覧行のバッジ確認用）。 */
async function renderList(recordings: Recording[]) {
  window.scrollTo = vi.fn()
  globalThis.EventSource = EventSourceStub as unknown as typeof EventSource
  globalThis.fetch = vi.fn((input: string | URL | Request) => {
    const url = new URL(String(input), 'http://localhost')
    if (url.pathname === '/api/sites') return Promise.resolve(jsonResponse(['default']))
    if (url.pathname === '/api/recordings') return Promise.resolve(jsonResponse(recordings))
    return Promise.resolve(jsonResponse([]))
  }) as unknown as typeof fetch

  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const router = await createLoadedAppRouter(['/recordings'])
  render(
    <QueryClientProvider client={queryClient}>
      <ServerEvents />
      <ToastProvider>
        <RouterProvider router={router as never} />
      </ToastProvider>
    </QueryClientProvider>,
  )
}

/** badgeTexts は画面に出ているエンコードのバッジの文言を、並び順のまま返す。 */
function badgeTexts(): (string | null)[] {
  return screen.queryAllByTestId('encode-status-badge').map((badge) => badge.textContent)
}

describe('エンコード試行状態の表示', () => {
  it('queued / running / failed をそれぞれ文言で出す', async () => {
    await renderRecording(
      sampleRecording({
        encodeProfiles: ['h264', 'h265', 'aac'],
        encodeStatus: [
          { profile: 'h264', state: 'queued' },
          { profile: 'h265', state: 'running' },
          { profile: 'aac', state: 'failed' },
        ],
      }),
    )

    expect(await screen.findByText('エンコード状態を見る録画')).toBeInTheDocument()
    expect(badgeTexts()).toEqual(['エンコード待ち: h264', 'エンコード中: h265', 'エンコード失敗: aac'])
  })

  it('途中参加では running を先に出し、次の SSE 進捗から百分率を出す', async () => {
    await renderRecording(
      sampleRecording({
        encodeProfiles: ['mobile'],
        encodeStatus: [{ profile: 'mobile', state: 'running' }],
      }),
    )

    expect(await screen.findByText('エンコード中:')).toBeInTheDocument()
    expect(badgeTexts()).toEqual(['エンコード中: mobile'])
    act(() => {
      EventSourceStub.last?.emit(
        'encode-progress',
        JSON.stringify({
          type: 'encode-progress',
          recordingId: 3,
          profile: 'mobile',
          progress: 0.429,
        }),
      )
    })
    expect(badgeTexts()).toEqual(['エンコード中 42%: mobile'])
  })

  it('画面未表示中に届いた値を、後から開いた running に流用しない', () => {
    globalThis.EventSource = EventSourceStub as unknown as typeof EventSource
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const view = render(
      <QueryClientProvider client={queryClient}>
        <ServerEvents />
      </QueryClientProvider>,
    )

    act(() => {
      EventSourceStub.last?.emit(
        'encode-progress',
        JSON.stringify({
          type: 'encode-progress',
          recordingId: 3,
          profile: 'mobile',
          progress: 0.5,
        }),
      )
    })
    view.rerender(
      <QueryClientProvider client={queryClient}>
        <ServerEvents />
        <EncodeStatusBadges
          recording={sampleRecording({
            encodeProfiles: ['mobile'],
            encodeStatus: [{ profile: 'mobile', state: 'running' }],
          })}
        />
      </QueryClientProvider>,
    )

    expect(badgeTexts()).toEqual(['エンコード中: mobile'])
  })

  it('durable 状態が running でなくなったら最後の進捗を破棄する', () => {
    globalThis.EventSource = EventSourceStub as unknown as typeof EventSource
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const running = sampleRecording({
      encodeProfiles: ['mobile'],
      encodeStatus: [{ profile: 'mobile', state: 'running' }],
    })
    const view = render(
      <QueryClientProvider client={queryClient}>
        <ServerEvents />
        <EncodeStatusBadges recording={running} />
      </QueryClientProvider>,
    )

    act(() => {
      EventSourceStub.last?.emit(
        'encode-progress',
        JSON.stringify({
          type: 'encode-progress',
          recordingId: 3,
          profile: 'mobile',
          progress: 0.5,
        }),
      )
    })
    expect(badgeTexts()).toEqual(['エンコード中 50%: mobile'])

    view.rerender(
      <QueryClientProvider client={queryClient}>
        <ServerEvents />
        <EncodeStatusBadges
          recording={{ ...running, encodeStatus: [{ profile: 'mobile', state: 'failed' }] }}
        />
      </QueryClientProvider>,
    )
    expect(badgeTexts()).toEqual(['エンコード失敗: mobile'])

    view.rerender(
      <QueryClientProvider client={queryClient}>
        <ServerEvents />
        <EncodeStatusBadges recording={running} />
      </QueryClientProvider>,
    )
    expect(badgeTexts()).toEqual(['エンコード中: mobile'])
  })

  it('状態と名前を別の要素にし、全文は名前の省略がない記録タブにも出す', async () => {
    const profile = 'h264_vaapi_'.repeat(12).slice(0, 128)
    await renderRecording(
      sampleRecording({
        encodeProfiles: [profile],
        encodeStatus: [{ profile, state: 'awaiting_review' }],
      }),
    )

    // 省略は CSS だけで行い、状態の要素には名前を混ぜない（幅は e2e が測る）。
    expect(await screen.findByText('チャプターの確認待ち:')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'エンコード状態を記録タブで見る' }))
    const observations = await screen.findByTestId('recording-observations')
    expect(within(observations).getByText(profile)).not.toHaveClass('truncate')
  })

  it('encodeStatus が省略されているときは何も出さない（プロファイル未設定・全完了済みの両方に使う）', async () => {
    await renderRecording(sampleRecording({ encodeStatus: undefined }))

    expect(await screen.findByText('エンコード状態を見る録画')).toBeInTheDocument()
    expect(screen.queryByText(/エンコード待ち|エンコード中|エンコード失敗/)).not.toBeInTheDocument()
  })

  it('完了済みプロファイル（encodedAssets）は encodeStatus のバッジに出ない', async () => {
    await renderRecording(
      sampleRecording({
        encodeProfiles: ['h264', 'h265'],
        encodedAssets: [{ profile: 'h264', sizeBytes: 500_000 }],
        encodeStatus: [{ profile: 'h265', state: 'queued' }],
      }),
    )

    expect(await screen.findByText('エンコード状態を見る録画')).toBeInTheDocument()
    expect(badgeTexts()).toEqual(['エンコード待ち: h265'])
  })
})

describe('録画一覧のエンコードバッジ', () => {
  it('一覧行の running も SSE 進捗で更新する', async () => {
    await renderList([
      sampleRecording({
        id: 21,
        title: '進捗がある録画',
        encodeProfiles: ['mobile'],
        encodeStatus: [{ profile: 'mobile', state: 'running' }],
      }),
    ])

    expect(await screen.findByText('エンコード中:')).toBeInTheDocument()
    expect(badgeTexts()).toEqual(['エンコード中: mobile'])
    act(() => {
      EventSourceStub.last?.emit(
        'encode-progress',
        JSON.stringify({
          type: 'encode-progress',
          recordingId: 21,
          profile: 'mobile',
          progress: 0.5,
        }),
      )
    })
    expect(badgeTexts()).toEqual(['エンコード中 50%: mobile'])
  })

  it('失敗しているプロファイルがある録画は行を展開しなくても分かる', async () => {
    await renderList([
      sampleRecording({
        id: 21,
        title: '失敗している録画',
        encodeProfiles: ['h264'],
        encodeStatus: [{ profile: 'h264', state: 'failed' }],
      }),
      sampleRecording({
        id: 22,
        title: '正常な録画',
        encodeProfiles: ['h264'],
        encodedAssets: [{ profile: 'h264', sizeBytes: 500_000 }],
      }),
    ])

    expect(await screen.findByText('失敗している録画')).toBeInTheDocument()
    expect(screen.getByText('正常な録画')).toBeInTheDocument()
    // 失敗している行にだけバッジが出る。
    expect(badgeTexts()).toEqual(['エンコード失敗: h264'])
  })
})
