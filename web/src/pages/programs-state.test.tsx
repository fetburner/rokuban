import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, createRouter, RouterProvider } from '@tanstack/react-router'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { ProgramListItem, Service } from '@/api/generated'
import { ToastProvider } from '@/components/toaster'
import { routeTree } from '@/routes'
import { stubApi, type ApiRequest, type ApiRoutes } from '@/test/api-stub'

const pinnedNow = new Date('2026-08-14T12:00:00+09:00')
vi.useFakeTimers({ shouldAdvanceTime: true })
vi.setSystemTime(pinnedNow)

const service: Service = {
  id: 3273601024,
  networkId: 32736,
  serviceId: 1024,
  name: 'テスト局',
  channelType: 'GR',
  channel: '27',
  remoteControlKeyId: 1,
  hasLogoData: false,
  hasPrograms: true,
}

function programOnDay(day: number): ProgramListItem {
  const startsAt = new Date(2026, 7, day, day === 14 ? 13 : 1).getTime()
  return {
    programId: day,
    networkId: service.networkId,
    serviceId: service.serviceId,
    eventId: day,
    startAt: new Date(startsAt).toISOString(),
    endAt: new Date(startsAt + 3_600_000).toISOString(),
    durationMs: 3_600_000,
    name: `番組 ${day}日`,
    description: '',
    genres: [0],
    isFree: true,
  }
}

const programs = [14, 15, 16, 17].map(programOnDay)
const programRequests: Array<{ start: string | null; end: string | null }> = []

const routes = {
  'GET /api/sites': ['default'],
  'GET /api/sites/default/services': [service],
  'GET /api/reservations': [],
  'GET /api/capacity/overages': [],
  'GET /api/encode-profiles': [],
  'GET /api/capabilities': { live: true, cmDetect: false },
  'POST /api/programs/search': [],
  'GET /api/sites/default/programs': ({ url }: ApiRequest) => {
    const start = url.searchParams.get('start')
    const end = url.searchParams.get('end')
    programRequests.push({ start, end })
    const startMs = new Date(start ?? 0).getTime()
    const endMs = new Date(end ?? 0).getTime()
    return programs.filter(
      (program) =>
        new Date(program.endAt).getTime() > startMs &&
        new Date(program.startAt).getTime() < endMs,
    )
  },
} satisfies ApiRoutes

function renderPrograms(path: string) {
  programRequests.length = 0
  stubApi(routes)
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
  return { ...view, router, queryClient }
}

function currentDayIndex(): number {
  const dayGroup = screen.getByRole('group', { name: '日付' })
  return within(dayGroup)
    .getAllByRole('button')
    .findIndex((button) => button.getAttribute('aria-current') === 'date')
}

afterEach(() => {
  vi.setSystemTime(pinnedNow)
  vi.clearAllMocks()
  localStorage.clear()
})

describe('ProgramsPage の日付状態と履歴', () => {
  it('同じルートの日付 entry を back / forward すると選択日と取得窓が entry に追従する', async () => {
    const { router } = renderPrograms('/programs?day=2026-08-15')

    expect(await screen.findByText('番組 15日')).toBeInTheDocument()
    expect(currentDayIndex()).toBe(1)

    await act(async () => {
      await router.navigate({ to: '/programs', search: { day: '2026-08-16' } })
    })
    expect(await screen.findByText('番組 16日')).toBeInTheDocument()
    await waitFor(() => expect(currentDayIndex()).toBe(2))

    act(() => router.history.back())
    await waitFor(() => expect(router.state.location.search.day).toBe('2026-08-15'))
    expect(await screen.findByText('番組 15日')).toBeInTheDocument()
    await waitFor(() => expect(currentDayIndex()).toBe(1))

    act(() => router.history.forward())
    await waitFor(() => expect(router.state.location.search.day).toBe('2026-08-16'))
    expect(await screen.findByText('番組 16日')).toBeInTheDocument()
    await waitFor(() => expect(currentDayIndex()).toBe(2))

    expect(programRequests.map((request) => request.start)).toContain(
      new Date(2026, 7, 16, 0, 0, 0, 0).toISOString(),
    )
  })

  it('at の日を初期表示し、手動選択は同じ履歴 entry に保って別 entry へ漏らさない', async () => {
    const at = new Date(2026, 7, 15, 2).getTime()
    const { router } = renderPrograms(`/programs?day=2026-08-14&at=${at}`)

    expect(await screen.findByText('番組 15日')).toBeInTheDocument()
    await waitFor(() => expect(currentDayIndex()).toBe(1))

    const dayGroup = screen.getByRole('group', { name: '日付' })
    await userEvent.click(within(dayGroup).getAllByRole('button')[2])
    await waitFor(() => {
      expect(router.state.location.search.day).toBe('2026-08-16')
      expect(router.state.location.search.at).toBe(at)
      expect(currentDayIndex()).toBe(2)
    })
    expect(await screen.findByText('番組 16日')).toBeInTheDocument()

    // Same URL intent values, but this is a fresh entry with no manual-day history flag.
    await act(async () => {
      await router.navigate({
        to: '/programs',
        search: { day: '2026-08-17', at },
      })
    })
    expect(await screen.findByText('番組 15日')).toBeInTheDocument()
    await waitFor(() => expect(router.state.location.search.day).toBe('2026-08-17'))
    expect(router.state.location.search.at).toBe(at)
    await waitFor(() => expect(currentDayIndex()).toBe(1))

    act(() => router.history.back())
    await waitFor(() => expect(router.state.location.search.day).toBe('2026-08-16'))
    expect(router.state.location.search.at).toBe(at)
    expect(await screen.findByText('番組 16日')).toBeInTheDocument()
    await waitFor(() => expect(currentDayIndex()).toBe(2))

    act(() => router.history.forward())
    await waitFor(() => expect(router.state.location.search.day).toBe('2026-08-17'))
    expect(router.state.location.search.at).toBe(at)
    expect(await screen.findByText('番組 15日')).toBeInTheDocument()
    await waitFor(() => expect(currentDayIndex()).toBe(1))
    expect(programRequests.map((request) => request.start)).not.toContain(
      new Date(2026, 7, 17, 0, 0, 0, 0).toISOString(),
    )
  })
})


describe('ProgramsPage の at 日付解決', () => {
  it('今日の at は URL の競合する未来 day より優先する', async () => {
    const at = new Date(2026, 7, 14, 14).getTime()
    const { router } = renderPrograms(`/programs?day=2026-08-17&at=${at}`)

    expect(await screen.findByText('番組 14日')).toBeInTheDocument()
    expect(currentDayIndex()).toBe(0)
    expect(router.state.location.search.day).toBe('2026-08-17')
    expect(router.state.location.search.at).toBe(at)
    await waitFor(() => {
      expect(programRequests.map((request) => request.start)).toContain(
        new Date(2026, 7, 14, 12, 0, 0, 0).toISOString(),
      )
    })
    expect(programRequests.map((request) => request.start)).not.toContain(
      new Date(2026, 7, 17, 0, 0, 0, 0).toISOString(),
    )
  })

  it('at 付き entry で Today を手動選択すると day 無しでも選択を保つ', async () => {
    const at = new Date(2026, 7, 15, 2).getTime()
    const { router } = renderPrograms(`/programs?at=${at}`)

    expect(await screen.findByText('番組 15日')).toBeInTheDocument()
    const dayGroup = screen.getByRole('group', { name: '日付' })
    await userEvent.click(within(dayGroup).getAllByRole('button')[0])

    await waitFor(() => {
      expect(router.state.location.search.day).toBeUndefined()
      expect(router.state.location.search.at).toBe(at)
      expect(currentDayIndex()).toBe(0)
    })
    expect(await screen.findByText('番組 14日')).toBeInTheDocument()
    expect(programRequests.map((request) => request.start)).toContain(
      new Date(2026, 7, 14, 12, 0, 0, 0).toISOString(),
    )
  })
})
