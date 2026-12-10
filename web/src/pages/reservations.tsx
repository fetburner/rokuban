import { Link, useNavigate, useSearch as useRouteSearch } from '@tanstack/react-router'
import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query'
import { useWindowVirtualizer } from '@tanstack/react-virtual'
import { ChevronDown, ChevronRight } from 'lucide-react'
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'

import {
  getListReservationPagesQueryKey,
  ListRecordingShelvesKey,
  listReservationPages,
  useListCapacityOverages,
  useListRecordingShelves,
  useListRules,
  useListSites,
  type CapacityOverage,
  type RecordingShelf,
  type Reservation,
  type ReservationPage,
  type ReservationPageMember,
} from '@/api/generated'
import { ApiError } from '@/api/client'
import { unwrap } from '@/api/unwrap'
import { EmptyState, ErrorState, ListSkeleton, PageContent, PageHeader } from '@/components/page'
import { ReservationGroupToggle } from '@/components/reservation-group-toggle'
import { ReservationContextMenu } from '@/components/reservation-context-menu'
import { ReservationSeriesRow } from '@/components/reservation-series-row'
import { ReservationOrigin, ReservationVerdictBadge } from '@/components/reservation-row-parts'
import { Chip } from '@/components/ui/chip'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { calendarDayDiff, dayKey, formatDate, formatDuration, formatTime } from '@/lib/format'
import { programTitle } from '@/lib/program-labels'
import {
  reservationNeedsAttention,
  reservationRowLabel,
  type ReservationsPageSearch,
} from '@/lib/reservation-labels'
import { shouldShowRecordingSite } from '@/lib/recording-search'
import { makeRuleLabel } from '@/lib/rule-label'
import { useReservationActions } from '@/lib/reservation-actions'
import { programIdentity } from '@/lib/all-sites-services'
import { useMediaQuery } from '@/lib/use-media-query'
import { groupReservations } from '@/lib/reservation-groups'
import { domLayoutMeasurable } from '@/lib/list-virtualization'
import {
  loadReservationGrouping,
  saveReservationGrouping,
  type ReservationGrouping,
} from '@/lib/reservation-grouping'

const reservationPageSize = 200
const emptyReservationPages: ReservationPage[] = []
const emptyReservationMembers: ReservationPageMember[] = []

type ReservationDay = {
  key: string
  date: string
  members: ReservationPageMember[]
  reservations: Reservation[]
}

export function ReservationsPage() {
  const search = useRouteSearch({ from: '/reservations' })
  const navigate = useNavigate({ from: '/reservations' })
  const [grouping, setGrouping] = useState(loadReservationGrouping)
  const pageParams = useMemo(
    () => ({ limit: reservationPageSize, grouping }),
    [grouping],
  )
  const pageQueryKey = useMemo(() => getListReservationPagesQueryKey(pageParams), [pageParams])
  const queryClient = useQueryClient()
  const query = useInfiniteQuery({
    // Cursor はページパラメータ。queryKey に入れると各ページが別クエリになり、
    // source 更新後に積み上がったページをまとめて破棄できなくなる。
    queryKey: pageQueryKey,
    // The global focus policy would refetch every loaded cursor page. The event
    // layer resets this query to page one on focus instead.
    refetchOnWindowFocus: false,
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam, signal }) => {
      const response = unwrap(await listReservationPages(
        { ...pageParams, cursor: pageParam },
        { signal },
      ))
      if (response === undefined) throw new Error('予約ページの応答が空です')
      return response
    },
    getNextPageParam: (lastPage) => lastPage.nextCursor,
    retry: (failureCount, error) =>
      !(error instanceof ApiError && error.status === 409) && failureCount < 2,
  })
  const rulesQuery = useListRules()
  const sitesQuery = useListSites()
  const shelvesQuery = useListRecordingShelves(
    { key: ListRecordingShelvesKey.series },
    { query: { enabled: grouping === 'series' } },
  )
  const pages = query.data?.pages ?? emptyReservationPages
  const summary = pages[0]?.summary
  const reservations = useMemo(() => pages.flatMap((page) => page.items), [pages])
  const members = summary?.members ?? emptyReservationMembers
  const rules = useMemo(() => unwrap(rulesQuery.data) ?? [], [rulesQuery.data])
  const reservedProgramIds = useMemo(
    () => new Set(members.map(({ site, programId }) => programIdentity(site, programId))),
    [members],
  )
  const sourceByProgramId = useMemo(
    () => new Map(members.map((member) => [programIdentity(member.site, member.programId), member.source])),
    [members],
  )
  const reservationActions = useReservationActions(
    reservedProgramIds,
    sourceByProgramId,
    query.isPending || query.isError,
    reservations,
  )

  // 容量超過の問い合わせは compact member 全体の開始・終了で覆う。読み込み済みの詳細行から
  // 窓を作ると、後続ページにある予約の警告が落ちる。
  const listedWindow = useMemo(() => {
    const start = summary?.capacityWindowStart
    const end = summary?.capacityWindowEnd
    if (start == null || end == null) return null
    return { startMs: Date.parse(start), endMs: Date.parse(end) }
  }, [summary?.capacityWindowEnd, summary?.capacityWindowStart])
  const overagesQuery = useListCapacityOverages(
    {
      start: new Date(listedWindow?.startMs ?? 0).toISOString(),
      end: new Date(listedWindow?.endMs ?? 0).toISOString(),
    },
    { query: { enabled: listedWindow !== null } },
  )
  const overages = useMemo(
    () => (overagesQuery.isSuccess ? (unwrap(overagesQuery.data) ?? []) : []),
    [overagesQuery.data, overagesQuery.isSuccess],
  )
  const attentionReady = listedWindow === null || !overagesQuery.isPending
  const capacityUnavailable = listedWindow !== null && overagesQuery.isError
  const capacityChecking = listedWindow !== null && overagesQuery.isPending
  const ruleFilteredMembers = useMemo(
    () => search.ruleId === undefined ? members : members.filter((member) => member.ruleId === search.ruleId),
    [members, search.ruleId],
  )
  // 失敗中は容量不足の有無を判定できない。orphaned だけを確定した下界として残し、
  // 「要確認 0 件」とは言わない。
  const attentionMembers = useMemo(
    () => ruleFilteredMembers.filter((member) =>
      capacityUnavailable ? member.state === 'orphaned' : reservationNeedsAttention(member, overages),
    ),
    [capacityUnavailable, overages, ruleFilteredMembers],
  )
  const displayedMembers = search.only === 'attention' ? attentionMembers : ruleFilteredMembers
  const groupedReservations = useMemo(
    () => grouping === 'time' ? groupByLocalDay(displayedMembers, reservations) : [],
    [displayedMembers, grouping, reservations],
  )
  const reservationGroups = useMemo(
    () => grouping === 'series' ? groupReservations(displayedMembers, reservations, overages) : [],
    [displayedMembers, grouping, overages, reservations],
  )
  const shelvesKnown = shelvesQuery.isSuccess
  const shelvesByValue = useMemo(() => {
    if (!shelvesKnown) return undefined
    const byValue = new Map<string, RecordingShelf>()
    for (const shelf of unwrap(shelvesQuery.data) ?? []) {
      if (shelf.value !== undefined && shelf.value !== null) byValue.set(shelf.value, shelf)
    }
    return byValue
  }, [shelvesKnown, shelvesQuery.data])
  const registeredSites = useMemo(() => unwrap(sitesQuery.data) ?? [], [sitesQuery.data])
  const showSite = useMemo(
    () => shouldShowRecordingSite(registeredSites, members.map((member) => member.site)),
    [members, registeredSites],
  )
  const ruleLabel = useMemo(() => makeRuleLabel(rules), [rules])
  const rulesWithReservations = useMemo(
    () => rulesWithReservationCounts(members, ruleLabel),
    [members, ruleLabel],
  )
  const attentionCountLabel = capacityChecking
    ? '要確認（確認中）'
    : capacityUnavailable
      ? attentionMembers.length > 0
        ? `要確認（少なくとも ${attentionMembers.length} 件）`
        : '要確認（判定できません）'
      : `要確認（${attentionMembers.length}）`
  const showAttentionChip = attentionMembers.length > 0 || search.only === 'attention' || capacityChecking || capacityUnavailable
  const selectSearch = (patch: Partial<ReservationsPageSearch>) => {
    void navigate({
      to: '/reservations',
      search: (previous) => ({ ...previous, ...patch }),
      replace: true,
    })
  }
  const changeGrouping = (next: ReservationGrouping) => {
    setGrouping(next)
    saveReservationGrouping(next)
  }
  const restartPages = async () => {
    await queryClient.cancelQueries({ queryKey: pageQueryKey, exact: true })
    await queryClient.resetQueries({ queryKey: pageQueryKey, exact: true })
  }
  const loadMore = () => {
    if (query.hasNextPage && !query.isFetchingNextPage) void query.fetchNextPage()
  }
  const stalePage = query.error instanceof ApiError && query.error.status === 409
  const restartedAfterStale = useRef(false)
  useEffect(() => {
    if (query.isSuccess) restartedAfterStale.current = false
    if (stalePage && !restartedAfterStale.current) {
      restartedAfterStale.current = true
      void queryClient.cancelQueries({ queryKey: pageQueryKey, exact: true }).then(() =>
        queryClient.resetQueries({ queryKey: pageQueryKey, exact: true }),
      )
    }
  }, [pageQueryKey, query.isSuccess, queryClient, stalePage])
  const loadedCount = reservations.length
  const totalCount = summary?.totalCount ?? 0

  return (
    <>
      <PageHeader
        title="予約"
        actions={<ReservationGroupToggle grouping={grouping} onChange={changeGrouping} />}
      >
        {summary !== undefined && !query.isError && (
          <div role="group" aria-label="予約の絞り込み" className="flex flex-wrap gap-2 px-4 pb-3">
            <Chip active={search.only === undefined} onClick={() => selectSearch({ only: undefined })}>
              すべて（{ruleFilteredMembers.length}）
            </Chip>
            {showAttentionChip && (
              <Chip
                active={search.only === 'attention'}
                disabled={capacityChecking}
                onClick={() => selectSearch({ only: search.only === 'attention' ? undefined : 'attention' })}
              >
                {attentionCountLabel}
              </Chip>
            )}
            {(rulesWithReservations.length > 0 || search.ruleId !== undefined) && (
              search.ruleId === undefined ? (
                <DropdownMenu>
                  <DropdownMenuTrigger
                    render={
                      <button
                        type="button"
                        aria-label="ルールで絞り込む"
                        className="flex min-h-7 pointer-coarse:min-h-11 max-w-full shrink-0 items-center gap-1 rounded-full border border-border px-3 py-1.5 text-xs text-muted-foreground transition-colors outline-none hover:bg-muted hover:text-foreground focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring"
                      />
                    }
                  >
                    ルール
                    <ChevronDown aria-hidden className="size-3.5" />
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="start" className="min-w-48">
                    {rulesWithReservations.map(({ id, label, count }) => (
                      <DropdownMenuItem
                        key={id}
                        className="min-h-6"
                        onClick={() => selectSearch({ ruleId: id })}
                      >
                        <span className="min-w-0 truncate">{label}</span>
                        <span className="ml-auto shrink-0 text-muted-foreground">{count}</span>
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuContent>
                </DropdownMenu>
              ) : (
                <>
                  <button
                    type="button"
                    aria-label={`ルール「${ruleLabel(search.ruleId)}」の絞り込みを解除`}
                    onClick={() => selectSearch({ ruleId: undefined })}
                    className="flex min-h-7 pointer-coarse:min-h-11 max-w-full shrink-0 items-center rounded-full border border-primary px-3 py-1.5 text-xs text-foreground transition-colors outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <span className="min-w-0 truncate">ルール「{ruleLabel(search.ruleId)}」 ×</span>
                  </button>
                  <Link
                    to="/search"
                    search={{ ruleId: search.ruleId }}
                    className="flex min-h-6 pointer-coarse:min-h-11 items-center rounded px-1 text-xs text-primary underline underline-offset-2"
                  >
                    ルールの条件を直す
                  </Link>
                </>
              )
            )}
          </div>
        )}
      </PageHeader>

      <PageContent>
        {query.isError && (
          <ErrorState onRetry={() => void restartPages()}>
            {stalePage ? '予約が更新されたため、一覧を先頭から読み直してください' : '予約の取得に失敗しました'}
          </ErrorState>
        )}
        {!query.isError && capacityUnavailable && (
          <ErrorState onRetry={() => void overagesQuery.refetch()}>
            容量の確認に失敗しました。要確認の判定が不完全です
          </ErrorState>
        )}
        {query.isError ? null : query.isPending || summary === undefined || (search.only === 'attention' && !attentionReady) ? (
          <ListSkeleton />
        ) : grouping === 'series' && reservationGroups.length > 0 ? (
          <VirtualizedList
            items={reservationGroups}
            ariaLabel="シリーズ別の予約"
            getKey={(group) => group.key}
            renderItem={(group, virtual) => (
              <ReservationSeriesRow
                key={group.key}
                group={group}
                overages={overages}
                shelvesKnown={shelvesByValue !== undefined}
                shelf={group.series === null ? undefined : shelvesByValue?.get(group.series)}
                ruleLabel={ruleLabel}
                showSite={showSite}
                isCancelPending={(reservation) =>
                  reservationActions.isBusy({
                    site: reservation.site,
                    programId: reservation.programId,
                    name: reservation.title,
                  })
                }
                onCancelReservation={(reservation) =>
                  reservationActions.cancel({
                    site: reservation.site,
                    programId: reservation.programId,
                    name: reservation.title,
                  })
                }
                onLoadMore={loadMore}
                hasNextPage={query.hasNextPage}
                isFetchingNextPage={query.isFetchingNextPage}
                rowIndex={virtual.index}
                measureRow={virtual.measureRow}
              />
            )}
          />
        ) : grouping === 'time' && displayedMembers.length > 0 ? (
          <TimeReservationList
            groups={groupedReservations}
            overages={overages}
            ruleLabel={ruleLabel}
            actions={reservationActions}
          />
        ) : displayedMembers.length > 0 ? (
          <EmptyState>条件に合う予約はありますが、詳細はまだ読み込まれていません</EmptyState>
        ) : capacityUnavailable && search.only === 'attention' && ruleFilteredMembers.length > 0 ? null : (
          <EmptyState>
            {search.ruleId !== undefined && ruleFilteredMembers.length === 0
              ? 'このルールの予約はありません'
              : search.only === 'attention'
                ? '確認が要る予約はありません'
                : '予約がありません'}
          </EmptyState>
        )}
        {!query.isError && query.hasNextPage && summary !== undefined && (
          <div className="flex justify-center px-4 py-6">
            <button
              type="button"
              onClick={loadMore}
              disabled={query.isFetchingNextPage}
              className="min-h-10 rounded-md border border-border px-4 text-sm hover:bg-muted disabled:opacity-50"
            >
              {query.isFetchingNextPage
                ? '読み込み中…'
                : `さらに読み込む（詳細 ${loadedCount.toLocaleString('ja-JP')} / ${totalCount.toLocaleString('ja-JP')} 件）`}
            </button>
          </div>
        )}
        {!query.isError && query.isFetchingNextPage && (
          <div role="status" className="px-4 pb-4 text-center text-sm text-muted-foreground">読み込み中</div>
        )}
      </PageContent>
    </>
  )
}

function VirtualizedList<T>({
  items,
  ariaLabel,
  getKey,
  renderItem,
}: {
  items: readonly T[]
  ariaLabel: string
  getKey: (item: T) => string
  renderItem: (item: T, virtual: { index: number; measureRow?: (node: HTMLLIElement | null) => void }) => React.ReactNode
}) {
  const listRef = useRef<HTMLUListElement>(null)
  const scrollMarginRef = useRef(0)
  // The virtualizer owns mutable measurement state; the page only uses its documented hook API.
  // oxlint-disable-next-line react-hooks/incompatible-library -- TanStack Virtual exposes this stateful hook.
  const virtualizer = useWindowVirtualizer({
    count: items.length,
    estimateSize: () => 76,
    getItemKey: (index) => {
      const item = items[index]
      return item === undefined ? index : getKey(item)
    },
    overscan: 8,
    scrollMargin: scrollMarginRef.current,
  })
  useLayoutEffect(() => {
    const measured = listRef.current?.offsetTop ?? 0
    if (measured === scrollMarginRef.current) return
    scrollMarginRef.current = measured
    virtualizer.setOptions({ ...virtualizer.options, scrollMargin: measured })
  }, [virtualizer])

  const renderAll = !domLayoutMeasurable()
  const virtualItems = renderAll ? [] : virtualizer.getVirtualItems()
  const renderedIndices = renderAll ? items.map((_, index) => index) : virtualItems.map((item) => item.index)
  const first = virtualItems.at(0)
  const last = virtualItems.at(-1)
  const paddingTop = first ? Math.max(0, first.start - scrollMarginRef.current) : 0
  const paddingBottom = last
    ? Math.max(0, virtualizer.getTotalSize() - (last.end - scrollMarginRef.current))
    : 0

  return (
    <ul ref={listRef} aria-label={ariaLabel}>
      {paddingTop > 0 && <li aria-hidden style={{ height: paddingTop }} />}
      {renderedIndices.map((index) => {
        const item = items[index]
        if (item === undefined) return null
        return (
          <Fragment key={getKey(item)}>
            {renderItem(item, {
              index,
              measureRow: renderAll ? undefined : (node) => virtualizer.measureElement(node),
            })}
          </Fragment>
        )
      })}
      {paddingBottom > 0 && <li aria-hidden style={{ height: paddingBottom }} />}
    </ul>
  )
}

function TimeReservationList({
  groups,
  overages,
  ruleLabel,
  actions,
}: {
  groups: ReservationDay[]
  overages: CapacityOverage[]
  ruleLabel: (ruleId: number) => string
  actions: ReturnType<typeof useReservationActions>
}) {
  return (
    <ul aria-label="日付別の予約">
      {groups.map((group) => (
        <li key={group.key}>
          <h2
            data-testid="reservation-date-heading"
            className="sticky z-[5] border-y border-border bg-muted/80 px-4 py-1.5 text-xs font-medium text-foreground backdrop-blur"
            style={{ top: 'calc(var(--sticky-banners-height, 0px) + var(--page-header-height, 0px))' }}
          >
            {dateHeading(group.date)}
            <span className="ml-2 font-normal text-muted-foreground">{group.members.length} 件</span>
          </h2>
          <ul>
            {group.reservations.length === 0 ? (
              <li className="px-4 py-3 text-sm text-muted-foreground">詳細は「さらに読み込む」から取得できます</li>
            ) : group.reservations.map((reservation) => (
              <ReservationRow
                key={`${reservation.site}:${reservation.programId}`}
                reservation={reservation}
                overages={overages}
                ruleLabel={ruleLabel}
                cancelPending={actions.isBusy({ site: reservation.site, programId: reservation.programId, name: reservation.title })}
                onCancel={() => actions.cancel({ site: reservation.site, programId: reservation.programId, name: reservation.title })}
              />
            ))}
          </ul>
        </li>
      ))}
    </ul>
  )
}

function ReservationRow({
  reservation,
  overages,
  ruleLabel,
  onCancel,
  cancelPending,
  rowIndex,
  measureRow,
}: {
  reservation: Reservation
  overages: CapacityOverage[]
  ruleLabel: (ruleId: number) => string
  onCancel: () => void
  cancelPending: boolean
  rowIndex?: number
  measureRow?: (node: HTMLLIElement | null) => void
}) {
  const finePointer = useMediaQuery('(pointer: fine)')
  const rowRef = useRef<HTMLLIElement>(null)

  const row = (
    <li
      ref={(node) => {
        rowRef.current = node
        measureRow?.(node)
      }}
      data-index={rowIndex}
      className="relative isolate flex min-h-14 items-center gap-3 border-b border-border px-4 py-2.5 hover:bg-muted/40"
      tabIndex={finePointer ? -1 : undefined}
    >
      <Link
        to="/reservations/$site/$programId"
        params={{ site: reservation.site, programId: String(reservation.programId) }}
        aria-label={reservationRowLabel(reservation)}
        className="absolute inset-0"
      />
      <div className="w-[4.5rem] shrink-0 self-center text-sm">
        <span className="block">{formatTime(reservation.startAt)}</span>
        <span className="block text-xs text-muted-foreground">{formatDuration(reservation.durationMs)}</span>
      </div>
      <div className="min-w-0 flex-1">
        <div className="truncate text-base">{programTitle(reservation.title)}</div>
        <div data-testid="reservation-secondary" className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-muted-foreground">
          <span className="shrink-0">{reservation.serviceName}</span>
          <ReservationOrigin reservation={reservation} ruleLabel={ruleLabel} />
          <ReservationVerdictBadge reservation={reservation} overages={overages} />
        </div>
      </div>
      <ChevronRight data-testid="reservation-chevron" className="size-4 shrink-0 text-muted-foreground" />
    </li>
  )

  return (
    <ReservationContextMenu reservation={reservation} rowRef={rowRef} onCancel={onCancel} cancelPending={cancelPending}>
      {row}
    </ReservationContextMenu>
  )
}

function groupByLocalDay(
  members: readonly ReservationPageMember[],
  reservations: readonly Reservation[],
): ReservationDay[] {
  const loadedByProgram = new Map(
    reservations.map((reservation) => [programIdentity(reservation.site, reservation.programId), reservation]),
  )
  const groups = new Map<string, ReservationDay>()
  for (const member of members) {
    const key = dayKey(member.startAt)
    let group = groups.get(key)
    if (group === undefined) {
      group = { key, date: member.startAt, members: [], reservations: [] }
      groups.set(key, group)
    }
    group.members.push(member)
    const loaded = loadedByProgram.get(programIdentity(member.site, member.programId))
    if (loaded !== undefined) group.reservations.push(loaded)
  }
  return [...groups.values()]
}

function dateHeading(iso: string): string {
  const date = new Date(iso)
  const dayDifference = calendarDayDiff(date.getTime(), Date.now())
  const prefix = dayDifference === 0 ? '今日 ' : dayDifference === 1 ? '明日 ' : ''
  return `${prefix}${formatDate(iso)}`
}

function rulesWithReservationCounts(
  members: readonly ReservationPageMember[],
  ruleLabel: (ruleId: number) => string,
): { id: number; label: string; count: number }[] {
  const counts = new Map<number, number>()
  for (const member of members) {
    if (member.ruleId !== undefined) counts.set(member.ruleId, (counts.get(member.ruleId) ?? 0) + 1)
  }
  return [...counts]
    .map(([id, count]) => ({ id, label: ruleLabel(id), count }))
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label, 'ja') || a.id - b.id)
}
