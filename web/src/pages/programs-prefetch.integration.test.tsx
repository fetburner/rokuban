import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, createRouter, RouterProvider } from '@tanstack/react-router'
import { render, screen, waitFor } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { ToastProvider } from '@/components/toaster'
import { routeTree } from '@/routes'
import { type ApiCall, stubApi } from '@/test/api-stub'
import { pinnedNow, programsRoutes, stubMatchMedia, viewKey } from '@/test/programs-page'

/**
 * 番組リストの API をルートの loader で先に取り始める配線を、本物の routeTree で確かめる。
 *
 * 先読みは画面より前に始まり、画面は同じキャッシュを使って取り直さないこと、先読みしない
 * 場合（ジャンプ先の時刻付き、広い画面のグリッド）は画面が自分で取ることを見る。
 */

beforeAll(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  vi.setSystemTime(pinnedNow)
})

afterEach(() => {
  vi.setSystemTime(pinnedNow)
  Reflect.deleteProperty(window, 'matchMedia')
  localStorage.clear()
})

afterAll(() => vi.useRealTimers())

const programsPath = '/api/sites/default/programs'

function countGets(calls: ApiCall[], pathname: string): number {
  return calls.filter((call) => call.method === 'GET' && call.url.pathname === pathname).length
}

/** loadRouter は本番（`main.tsx`）と同じく queryClient を context に渡したルーターを読み込む。 */
async function loadRouter(path: string) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 30_000 } },
  })
  const router = createRouter({
    routeTree,
    context: { queryClient },
    history: createMemoryHistory({ initialEntries: [path] }),
  })
  await router.load()
  return { queryClient, router }
}

function renderRouter({ queryClient, router }: Awaited<ReturnType<typeof loadRouter>>) {
  render(
    <QueryClientProvider client={queryClient}>
      <ToastProvider>
        <RouterProvider router={router as never} />
      </ToastProvider>
    </QueryClientProvider>,
  )
}

describe('番組リストの API の先読み', () => {
  it('画面を描く前に番組を取り始め、画面は同じ結果を使って取り直さない', async () => {
    const { calls } = stubApi(programsRoutes)
    const loaded = await loadRouter('/programs')

    await waitFor(() => expect(countGets(calls, programsPath)).toBe(1))
    expect(countGets(calls, '/api/sites')).toBe(1)
    expect(countGets(calls, '/api/reservations/schedule')).toBe(1)

    renderRouter(loaded)
    expect(await screen.findByText('ニュース7')).toBeInTheDocument()
    expect(countGets(calls, programsPath)).toBe(1)
    expect(countGets(calls, '/api/sites')).toBe(1)
  })

  it('局の絞り込みと選択日も画面と同じ条件で先読みする', async () => {
    const { calls } = stubApi(programsRoutes)
    const loaded = await loadRouter('/programs?day=2026-08-15&service=1024')

    await waitFor(() => expect(countGets(calls, programsPath)).toBe(1))
    const prefetched = calls.find((call) => call.url.pathname === programsPath)
    expect(prefetched?.url.searchParams.getAll('service')).toEqual(['1024'])

    renderRouter(loaded)
    await waitFor(() =>
      expect(screen.getByRole('group', { name: '日付' })).toBeInTheDocument(),
    )
    // 画面のクエリが先読みと同じキーなら、取り直しは起きない。
    await waitFor(() => expect(loaded.queryClient.isFetching()).toBe(0))
    expect(countGets(calls, programsPath)).toBe(1)
  })

  it('ジャンプ先の時刻付きでは先読みせず、画面が自分で取る', async () => {
    const { calls } = stubApi(programsRoutes)
    const loaded = await loadRouter(`/programs?at=${pinnedNow.getTime()}`)

    expect(countGets(calls, '/api/sites')).toBe(0)
    renderRouter(loaded)
    await waitFor(() => expect(countGets(calls, programsPath)).toBeGreaterThan(0))
  })

  it('広い画面でグリッドを選んでいると番組リストは先読みしない', async () => {
    stubMatchMedia(true)
    localStorage.setItem(viewKey, 'grid')
    const { calls } = stubApi(programsRoutes)
    await loadRouter('/programs')

    expect(countGets(calls, '/api/sites')).toBe(0)
    expect(countGets(calls, programsPath)).toBe(0)
  })
})
