import { InfiniteQueryObserver, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { RouterProvider } from '@tanstack/react-router'
import { act, render, screen, waitFor } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { ToastProvider } from '@/components/toaster'
import { dayOrigin } from '@/lib/day-offset'
import { programsSelectableDays } from '@/lib/programs-search'
import { programsListQueryOptions } from '@/pages/programs-list-query'
import { type ApiCall, stubApi } from '@/test/api-stub'
import { createLoadedAppRouter } from '@/test/app-router'
import { origin, pinnedNow, programsRoutes, stubMatchMedia, viewKey } from '@/test/programs-page'

/**
 * 番組リストの API をルートの loader で先に取り始める配線を、本物の routeTree で確かめる。
 *
 * 先読みは画面より前に始まり、画面は同じキャッシュを使って取り直さないことを見る。
 * ジャンプ先の時刻付きと広い画面のグリッドでは、番組リストの窓は画面が自分で取り、窓に依らない
 * API（サイト一覧・サービス一覧・予約スケジュール）は先読みして画面が取り直さないことを見る。
 * 画面内で検索値を変えても、読み込み済みの窓を取り直さないことも見る。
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
  const router = await createLoadedAppRouter([path], { context: { queryClient } })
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

  it('ジャンプ先の時刻付きでは番組を先読みせず、窓に依らない API だけ先読みする', async () => {
    const { calls } = stubApi(programsRoutes)
    const loaded = await loadRouter(`/programs?at=${pinnedNow.getTime()}`)

    await waitFor(() => expect(countGets(calls, '/api/reservations/schedule')).toBe(1))
    expect(countGets(calls, '/api/sites')).toBe(1)
    expect(countGets(calls, programsPath)).toBe(0)

    renderRouter(loaded)
    await waitFor(() => expect(countGets(calls, programsPath)).toBeGreaterThan(0))
    await waitFor(() => expect(loaded.queryClient.isFetching()).toBe(0))
    expect(countGets(calls, '/api/sites')).toBe(1)
    expect(countGets(calls, '/api/reservations/schedule')).toBe(1)
  })

  it('広い画面でグリッドを選んでいると番組リストは先読みせず、窓に依らない API だけ先読みする', async () => {
    stubMatchMedia(true)
    localStorage.setItem(viewKey, 'grid')
    const { calls } = stubApi(programsRoutes)
    const loaded = await loadRouter('/programs')

    await waitFor(() => expect(countGets(calls, '/api/reservations/schedule')).toBe(1))
    expect(countGets(calls, '/api/sites')).toBe(1)
    expect(countGets(calls, programsPath)).toBe(0)

    renderRouter(loaded)
    await waitFor(() =>
      expect(screen.getByRole('group', { name: '日付' })).toBeInTheDocument(),
    )
    await waitFor(() => expect(loaded.queryClient.isFetching()).toBe(0))
    expect(countGets(calls, '/api/sites')).toBe(1)
    expect(countGets(calls, '/api/reservations/schedule')).toBe(1)
  })

  it('ホバーで preload した後にクリックで入っても、番組を先読みする', async () => {
    const { calls } = stubApi(programsRoutes)
    const { router } = await loadRouter('/')

    await router.preloadRoute({ to: '/programs' })
    expect(countGets(calls, programsPath)).toBe(0)
    await act(() => router.navigate({ to: '/programs' }))

    await waitFor(() => expect(countGets(calls, programsPath)).toBe(1))
  })

  it('画面内で条件だけ変えても、読み込み済みの窓を取り直さない', async () => {
    const { calls } = stubApi(programsRoutes)
    const loaded = await loadRouter('/programs')
    renderRouter(loaded)
    expect(await screen.findByText('ニュース7')).toBeInTheDocument()

    // リストの窓を 3 つ積む。
    const observer = new InfiniteQueryObserver(
      loaded.queryClient,
      programsListQueryOptions({
        sites: ['default'],
        originMs: origin,
        limitMs: dayOrigin(programsSelectableDays, pinnedNow.getTime()).getTime(),
      }),
    )
    await act(async () => {
      await observer.fetchNextPage()
      await observer.fetchNextPage()
    })
    await waitFor(() => expect(loaded.queryClient.isFetching()).toBe(0))
    const before = countGets(calls, programsPath)
    expect(before).toBeGreaterThanOrEqual(3)

    // staleTime（30 秒）を過ぎてから、条件だけ変える。
    vi.setSystemTime(pinnedNow.getTime() + 31_000)
    await act(async () => {
      await loaded.router.navigate({ to: '/programs', search: { cond: { genres: [7] } } })
    })
    await waitFor(() => expect(loaded.queryClient.isFetching()).toBe(0))
    expect(countGets(calls, programsPath)).toBe(before)
  })
})
