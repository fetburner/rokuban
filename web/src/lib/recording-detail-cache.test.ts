import { QueryClient } from '@tanstack/react-query'
import { describe, expect, it } from 'vitest'

import { getListContinueWatchingQueryKey, type Recording } from '@/api/generated'
import { recordingsQueryKeyPrefix, shelvesQueryKeyPrefix } from '@/lib/events'
import { recordingDetailQueryKey, settleRecordingWatched } from '@/lib/recording-detail-cache'
import { requireValue } from '@/test/require-value'

// 契約に効く項目だけを持つ録画。書き換えが他の項目に触れないことは参照の同一性で見る。
function at<T>(rows: readonly T[], index: number): T {
  return requireValue(rows[index], `row ${index}`)
}

function recording(id: number, startAt: string, extra: Partial<Recording> = {}): Recording {
  return { id, networkId: 1, serviceId: 101, eventId: id, startAt, title: `録画${id}`, ...extra } as Recording
}

const startAt = '2026-10-01T12:00:00Z'
const target = recording(3, startAt, { resumePositionMs: 60_000 })
// 同じ放送イベントの別の行（別サイトや再録画）。印は束ねて返るが、再生位置は行ごと。
const sibling = recording(4, '2026-10-01T12:00:00.000Z', { resumePositionMs: 30_000 })
const other = recording(5, '2026-10-01T13:00:00Z', { resumePositionMs: 10_000 })

const ok = <T,>(data: T) => ({ status: 200 as const, data, headers: new Headers() })

const listKey = [recordingsQueryKeyPrefix, { limit: 50 }] as const
const infiniteKey = [recordingsQueryKeyPrefix, { limit: 50, q: 'x' }] as const
const homeKey = [recordingsQueryKeyPrefix, { status: 'finished' }] as const
const continueKey = getListContinueWatchingQueryKey()

function seed(watchedAt?: string) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const withWatched = (r: Recording) => (watchedAt === undefined ? r : { ...r, watchedAt })
  queryClient.setQueryData(recordingDetailQueryKey(target.id), ok(withWatched(target)))
  queryClient.setQueryData(listKey, ok([withWatched(target), withWatched(sibling), other]))
  queryClient.setQueryData(infiniteKey, { pages: [ok([other]), ok([withWatched(sibling)])], pageParams: [{}, {}] })
  queryClient.setQueryData(homeKey, { status: 500, data: { message: 'x' }, headers: new Headers() })
  queryClient.setQueryData([shelvesQueryKeyPrefix], ok([{ title: '作品', unwatchedCount: 2 }]))
  queryClient.setQueryData(continueKey, ok([target, sibling, other]))
  return queryClient
}

type Page = { status: number; data: Recording[] }

describe('settleRecordingWatched', () => {
  it('marks every row of the broadcast event watched and drops only the pressed row position', async () => {
    const queryClient = seed()
    const now = new Date('2026-10-02T00:00:00Z')
    const otherBefore = (queryClient.getQueryData(listKey) as Page).data[2]

    await settleRecordingWatched(queryClient, target, true, now)

    const detail = (queryClient.getQueryData(recordingDetailQueryKey(target.id)) as { data: Recording }).data
    expect(detail.watchedAt).toBe(now.toISOString())
    expect(detail).not.toHaveProperty('resumePositionMs')

    const list = (queryClient.getQueryData(listKey) as Page).data
    expect(at(list, 0).watchedAt).toBe(now.toISOString())
    expect(at(list, 0)).not.toHaveProperty('resumePositionMs')
    expect(at(list, 1)).toMatchObject({ watchedAt: now.toISOString(), resumePositionMs: 30_000 })
    expect(at(list, 2)).toBe(otherBefore)

    const pages = (queryClient.getQueryData(infiniteKey) as { pages: Page[] }).pages
    expect(at(at(pages, 0).data, 0).watchedAt).toBeUndefined()
    expect(at(at(pages, 1).data, 0).watchedAt).toBe(now.toISOString())
  })

  it('clears the mark on every row of the broadcast event and keeps positions', async () => {
    const queryClient = seed('2026-09-30T00:00:00Z')

    await settleRecordingWatched(queryClient, target, false)

    const list = (queryClient.getQueryData(listKey) as Page).data
    expect(at(list, 0)).not.toHaveProperty('watchedAt')
    expect(at(list, 0).resumePositionMs).toBe(60_000)
    expect(at(list, 1)).not.toHaveProperty('watchedAt')
    const pages = (queryClient.getQueryData(infiniteKey) as { pages: Page[] }).pages
    expect(at(at(pages, 1).data, 0)).not.toHaveProperty('watchedAt')
  })

  it('keeps a server time that is already there', async () => {
    const queryClient = seed('2026-09-30T00:00:00Z')
    await settleRecordingWatched(queryClient, sibling, true, new Date('2026-10-02T00:00:00Z'))
    const list = (queryClient.getQueryData(listKey) as Page).data
    expect(at(list, 1).watchedAt).toBe('2026-09-30T00:00:00Z')
  })

  it('leaves errors and other shapes alone and still marks the recordings for refetch', async () => {
    const queryClient = seed()
    const error = queryClient.getQueryData(homeKey)
    const shelves = queryClient.getQueryData([shelvesQueryKeyPrefix])

    await settleRecordingWatched(queryClient, target, true)

    expect(queryClient.getQueryData(homeKey)).toBe(error)
    expect(queryClient.getQueryData([shelvesQueryKeyPrefix])).toBe(shelves)
    for (const key of [recordingDetailQueryKey(target.id), listKey, infiniteKey, homeKey, continueKey, [shelvesQueryKeyPrefix]]) {
      expect(queryClient.getQueryState(key)?.isInvalidated).toBe(true)
    }
  })

  it('does not let a fetch that started before the write overwrite the settled value', async () => {
    const queryClient = seed()
    let resolveOld: (value: unknown) => void = () => {}
    const inFlight = queryClient
      .fetchQuery({ queryKey: listKey, queryFn: () => new Promise((resolve) => (resolveOld = resolve)) })
      .catch(() => undefined)

    await settleRecordingWatched(queryClient, target, true)
    resolveOld(ok([target, sibling, other]))
    await inFlight

    const list = (queryClient.getQueryData(listKey) as Page).data
    expect(at(list, 0).watchedAt).toBeDefined()
    expect(at(list, 1).watchedAt).toBeDefined()
  })

  it('drops every row of the broadcast event from continue watching after PUT', async () => {
    const queryClient = seed()
    const otherBefore = at((queryClient.getQueryData(continueKey) as Page).data, 2)

    await settleRecordingWatched(queryClient, target, true)

    const rows = (queryClient.getQueryData(continueKey) as Page).data
    expect(rows).toHaveLength(1)
    expect(at(rows, 0)).toEqual(otherBefore)
  })

  it('leaves continue watching to the refetch after DELETE', async () => {
    const queryClient = seed('2026-09-30T00:00:00Z')
    const before = queryClient.getQueryData(continueKey)

    await settleRecordingWatched(queryClient, target, false)

    expect(queryClient.getQueryData(continueKey)).toBe(before)
    expect(queryClient.getQueryState(continueKey)?.isInvalidated).toBe(true)
    expect(queryClient.getQueryState([shelvesQueryKeyPrefix])?.isInvalidated).toBe(true)
  })

  it('does not let a continue watching or shelves fetch that started before the write keep the old value', async () => {
    const queryClient = seed()
    const shelvesKey = [shelvesQueryKeyPrefix]
    let resolveContinue: (value: unknown) => void = () => {}
    let resolveShelves: (value: unknown) => void = () => {}
    const inFlight = Promise.all([
      queryClient
        .fetchQuery({ queryKey: continueKey, queryFn: () => new Promise((resolve) => (resolveContinue = resolve)) })
        .catch(() => undefined),
      queryClient
        .fetchQuery({ queryKey: shelvesKey, queryFn: () => new Promise((resolve) => (resolveShelves = resolve)) })
        .catch(() => undefined),
    ])

    await settleRecordingWatched(queryClient, target, true)
    resolveContinue(ok([target, sibling, other]))
    resolveShelves(ok([{ title: '作品', unwatchedCount: 2 }]))
    await inFlight

    expect((queryClient.getQueryData(continueKey) as Page).data.map((row) => row.id)).toEqual([other.id])
    expect(queryClient.getQueryState(shelvesKey)?.isInvalidated).toBe(true)
  })
})
