import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Link } from '@tanstack/react-router'

import type {
  CapacityOverage,
  EncodeQueueSummary,
  Recording,
  RecordingTimelineItem,
  ReservationScheduleItem,
  StorageRoot,
} from '@/api/generated'
import { EmptyState, ListSkeleton, PageContent } from '@/components/page'
import {
  formatBytes,
  formatDateTime,
  formatTime,
} from '@/lib/format'
import {
  buildHomeTimelineRows,
  homeTimelineChannelLabel,
  homeTimelineDayLabel,
  homeTimelineKindLabel,
  homeTimelineTickLabel,
  sortHomeTimelineEvents,
  type HomeTimelineEvent,
  type HomeTimelineKind,
} from '@/lib/home-timeline'
import type { WarningItem } from '@/lib/home-warnings'
import { programTitle } from '@/lib/program-labels'
import {
  estimateAverageBitrate,
  estimateStorageForecast,
  findMediaRoots,
  forecastWindowDays,
  isObservationStale,
  recentBitrateSamples,
  upcomingReservationSchedule,
} from '@/lib/storage-forecast'
import { cn } from '@/lib/utils'

const HOME_TIMELINE_HOUR_PX_DESKTOP = 64
const HOME_TIMELINE_HOUR_PX_PHONE = 30
const HOME_TIMELINE_TRACK_HEIGHT_PX = 20
const HOME_TIMELINE_TRACK_GAP_PX = 3
const HOME_TIMELINE_PAST_CONTEXT_MS = 3 * 3_600_000

/**
 * HomeOpsData は「管理」の本文が描く材料で、useHomeData が作る。
 * reservations は取得失敗で undefined になり保存見込みを止める。
 * reservationsForTimeline は未取得・失敗とも空配列にし、
 * 時間軸の失敗は timelineError で出す。
 */
export type HomeOpsData = {
  nowMs: number
  timelineWindowStartMs: number
  timelineWindowEndMs: number
  /** 時間軸の録画。`GET /api/recordings/timeline` の項目で、`Recording` の全項目は持たない。 */
  timelineRecordings: {
    recording: RecordingTimelineItem[]
    finished: RecordingTimelineItem[]
    failed: RecordingTimelineItem[]
  }
  reservationsForTimeline: ReservationScheduleItem[]
  activeOverages: CapacityOverage[]
  timelinePending: boolean
  timelineError: boolean
  warnings: WarningItem[]
  warningsPending: boolean
  storageRoots: StorageRoot[] | undefined
  storagePending: boolean
  storageError: boolean
  /** 保存見込みの母数（完了録画の取得結果）。 */
  storageSampleRecordings: Recording[] | undefined
  reservations: ReservationScheduleItem[] | undefined
  encodeQueue: EncodeQueueSummary | undefined
  storageRecordingsPending: boolean
  encodeQueuePending: boolean
}

/** HomeOpsView は「管理」の本文を描く。時間軸・要対応・ストレージを並べ、材料は data から受け取る。 */
export function HomeOpsView({
  data,
}: {
  data: HomeOpsData
}) {
  const {
    nowMs,
    timelineWindowStartMs,
    timelineWindowEndMs,
    timelineRecordings,
    reservationsForTimeline,
    activeOverages,
    timelinePending,
    timelineError,
    warnings,
    warningsPending,
    storageRoots,
    storagePending,
    storageError,
    storageSampleRecordings,
    reservations,
    encodeQueue,
    storageRecordingsPending,
    encodeQueuePending,
  } = data
  const timelineRecordingEvents = [
    ...timelineRecordings.recording.map((recording) =>
      recordingTimelineEvent(recording, 'recording'),
    ),
    ...timelineRecordings.finished.map((recording) =>
      recordingTimelineEvent(recording, 'finished'),
    ),
    ...timelineRecordings.failed.map((recording) =>
      recordingTimelineEvent(recording, 'failed'),
    ),
  ]
  const timelineEvents = [...timelineRecordingEvents, ...reservationsForTimeline.map(reservationTimelineEvent)]
    .filter(
      (event): event is HomeTimelineEvent =>
        event !== null &&
        event.endMs > timelineWindowStartMs &&
        event.startMs < timelineWindowEndMs,
    )
  const timelineRows = buildHomeTimelineRows(timelineEvents, activeOverages)
  const hasMediaRoot =
    storageRoots !== undefined && findMediaRoots(storageRoots).length > 0
  const hasVisibleOpsData =
    timelineEvents.length > 0 ||
    timelineRows.some((row) => row.overages.length > 0) ||
    (!warningsPending && warnings.length > 0) ||
    hasMediaRoot
  const allOpsSettled =
    !timelinePending &&
    !warningsPending &&
    !storagePending &&
    !storageRecordingsPending &&
    !encodeQueuePending

  return (
    <PageContent className="min-w-0 overflow-hidden">
      {allOpsSettled && !timelineError && !storageError && !hasVisibleOpsData ? (
        <EmptyState>表示できる項目がありません</EmptyState>
      ) : (
        <div className="flex min-w-0 flex-col gap-5 px-4 py-4">
          <HomeOpsTimeline
            nowMs={nowMs}
            startMs={timelineWindowStartMs}
            endMs={timelineWindowEndMs}
            rows={timelineRows}
            events={timelineEvents}
            isPending={timelinePending}
            isError={timelineError}
          />
          {!warningsPending && warnings.length > 0 && (
            <section aria-labelledby="home-action-required" className="flex min-w-0 flex-col gap-2">
              <div className="flex items-baseline justify-between gap-2">
                <h2 id="home-action-required" className="text-sm font-semibold">
                  要対応
                </h2>
                <span className="text-xs text-muted-foreground">
                  {warnings.length} 件
                </span>
              </div>
              <ul className="flex min-w-0 flex-col overflow-hidden rounded-md border border-border bg-card">
                {warnings.map((warning, index) => (
                  <WarningRow key={warning.key} warning={warning} divider={index > 0} />
                ))}
              </ul>
            </section>
          )}
          {!storagePending && !storageError && (
            <OpsStorageLine
              roots={storageRoots}
              finishedRecordings={storageSampleRecordings}
              reservations={reservations}
              encodeQueue={encodeQueue}
              nowMs={nowMs}
            />
          )}
        </div>
      )}
    </PageContent>
  )
}

function recordingTimelineEvent(
  recording: RecordingTimelineItem,
  kind: Extract<HomeTimelineKind, 'recording' | 'finished' | 'failed'>,
): HomeTimelineEvent | null {
  if (
    (kind === 'recording' && recording.status !== 'recording') ||
    (kind === 'finished' && recording.status !== 'finished') ||
    (kind === 'failed' && recording.status !== 'failed')
  ) {
    return null
  }
  const startMs = new Date(recording.startAt).getTime()
  const endMs = startMs + recording.durationMs
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return null
  const dropSummary = recording.dropSummary
  return {
    key: `recording:${recording.id}`,
    site: recording.site,
    channelType: recording.channelType,
    startMs,
    endMs,
    kind,
    title: recording.title,
    hasDrop:
      kind === 'finished' &&
      dropSummary !== undefined &&
      (dropSummary.drops > 0 || dropSummary.errors > 0 || dropSummary.scrambled > 0),
    href: { to: '/recordings/$id', id: recording.id },
  }
}

function reservationTimelineEvent(reservation: ReservationScheduleItem): HomeTimelineEvent | null {
  // A skipped reservation is retained as user intent but is not synchronized to mirakc.
  if (reservation.skip) return null
  const startMs = new Date(reservation.startAt).getTime()
  const endMs = startMs + reservation.durationMs
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return null
  return {
    key: `reservation:${reservation.site}:${reservation.programId}`,
    site: reservation.site,
    channelType: reservation.channelType,
    startMs,
    endMs,
    kind: 'reservation',
    title: reservation.title,
    hasDrop: false,
    href: {
      to: '/reservations/$site/$programId',
      site: reservation.site,
      programId: reservation.programId,
    },
  }
}

function HomeOpsTimeline({
  nowMs,
  startMs,
  endMs,
  rows,
  events,
  isPending,
  isError,
}: {
  nowMs: number
  startMs: number
  endMs: number
  rows: ReturnType<typeof buildHomeTimelineRows>
  events: HomeTimelineEvent[]
  isPending: boolean
  isError: boolean
}) {
  const frameRef = useRef<HTMLDivElement>(null)
  const initialScrollLayoutRef = useRef<string | null>(null)
  // 縮尺・ラベル幅の切替は window 幅だけで決める。frame の幅から決めると、切替が
  // ラベル幅を変え、ラベル幅が frame の幅を変える帰還ループになる（実測: 単一 site
  // で window 592–598px、複数 site で 660–676px で 2 つのモードを往復した）。
  const [viewportWidth, setViewportWidth] = useState(() => window.innerWidth)
  const [frameViewport, setFrameViewport] = useState({ scrollLeft: 0, clientWidth: 0 })
  // 目盛りラベルと「いま」の pill の実幅（px）。隠す判定に使う。0 は未計測。
  const tickLabelRefs = useRef<(HTMLSpanElement | null)[]>([])
  const nowPillRef = useRef<HTMLSpanElement>(null)
  const [labelWidths, setLabelWidths] = useState<{ ticks: number[]; pill: number }>({ ticks: [], pill: 0 })
  const hourPx = viewportWidth <= 480 ? HOME_TIMELINE_HOUR_PX_PHONE : HOME_TIMELINE_HOUR_PX_DESKTOP
  const durationMs = Math.max(0, endMs - startMs)
  const axisWidth = (durationMs / 3_600_000) * hourPx
  const contentWidth = axisWidth + 64
  const nowX = Math.max(0, Math.min(axisWidth, ((nowMs - startMs) / 3_600_000) * hourPx))
  const siteCount = new Set(rows.map((row) => row.site)).size
  const labelWidth = siteCount > 1 ? (viewportWidth <= 480 ? 112 : 132) : viewportWidth <= 480 ? 44 : 52
  const rowTypes = [...new Set(rows.map((row) => homeTimelineChannelLabel(row.channelType)))]
  const tickHours = viewportWidth <= 480 ? 2 : 3
  const ticks: number[] = []
  for (let elapsedHour = 0; elapsedHour < durationMs / 3_600_000; elapsedHour += tickHours) {
    ticks.push(elapsedHour)
  }

  useEffect(() => {
    const onResize = () => setViewportWidth(window.innerWidth)
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  useLayoutEffect(() => {
    const frame = frameRef.current
    if (frame === null) return
    const resize = () => {
      setFrameViewport({ scrollLeft: frame.scrollLeft, clientWidth: frame.clientWidth })
    }
    resize()
    const observer = new ResizeObserver(resize)
    observer.observe(frame)
    return () => observer.disconnect()
  }, [isError, isPending, rows.length])

  // ラベルの文言（翌 / 時刻）と縮尺で幅が変わるので毎レンダー測り、変わったときだけ更新する。
  useLayoutEffect(() => {
    const measure = () => {
      const widths = tickLabelRefs.current.slice(0, ticks.length).map((element) => element?.offsetWidth ?? 0)
      const pill = nowPillRef.current?.offsetWidth ?? 0
      setLabelWidths((current) =>
        current.pill === pill &&
        current.ticks.length === widths.length &&
        current.ticks.every((width, index) => width === widths[index])
          ? current
          : { ticks: widths, pill },
      )
    }
    measure()
  })

  useLayoutEffect(() => {
    const frame = frameRef.current
    if (frame === null) {
      initialScrollLayoutRef.current = null
      return
    }
    // nowX can move when HomePage rerenders after an SSE/query update. Keep following
    // the current marker without taking control back from a user who scrolled manually.
    const layoutKey = `${hourPx}:${contentWidth}`
    if (initialScrollLayoutRef.current === layoutKey) return
    initialScrollLayoutRef.current = layoutKey
    const target = Math.max(0, nowX - HOME_TIMELINE_PAST_CONTEXT_MS / 3_600_000 * hourPx)
    frame.scrollLeft = Math.max(0, Math.min(target, frame.scrollWidth - frame.clientWidth))
    setFrameViewport({ scrollLeft: frame.scrollLeft, clientWidth: frame.clientWidth })
  }, [contentWidth, hourPx, isError, isPending, nowX, rows.length])

  const timelineContent = (
    <div
      className="relative flex min-w-0 flex-col gap-2"
      style={{ width: `${contentWidth}px` }}
      data-testid="home-ops-timeline-content"
    >
      <div className="relative h-[14px]" aria-hidden="true">
        {ticks.map((elapsedHour, index) => {
          const tickMs = startMs + elapsedHour * 3_600_000
          const tickX = elapsedHour * hourPx
          // 見える範囲の境界で半端に切れるラベルと、「いま」の pill（z-20）の下に
          // 隠れるラベルは隠す。ラベルの箱は実幅で測る（始端の目盛りだけは左揃え）。
          // 未計測（jsdom 等）のあいだは中心 ± 20px の箱で枠の境界だけを判定する。
          const labelWidth = labelWidths.ticks[index] || 40
          const labelStart = elapsedHour === 0 ? tickX : tickX - labelWidth / 2
          const labelEnd = labelStart + labelWidth
          const visibleStart = frameViewport.scrollLeft
          const visibleEnd = visibleStart + frameViewport.clientWidth
          const tickLabelIntersectsFrame = labelEnd > visibleStart && labelStart < visibleEnd
          const tickLabelFits = labelStart >= visibleStart && labelEnd <= visibleEnd
          // pill は nowX - 1px から実幅ぶん。左右 2px の余白を取って重なりを見る。
          const pillStart = nowX - 1
          const tickLabelUnderPill = labelWidths.pill > 0 &&
            labelEnd + 2 > pillStart && labelStart - 2 < pillStart + labelWidths.pill
          return (
            <span
              key={elapsedHour}
              ref={(element) => {
                tickLabelRefs.current[index] = element
              }}
              className={cn(
                'absolute top-0 whitespace-nowrap text-[11px] leading-[14px] text-muted-foreground',
                elapsedHour !== 0 && '-translate-x-1/2',
              )}
              style={{
                left: `${tickX}px`,
                visibility: tickLabelUnderPill ||
                  (frameViewport.clientWidth > 0 && tickLabelIntersectsFrame && !tickLabelFits)
                  ? 'hidden'
                  : undefined,
              }}
              data-testid="home-timeline-tick"
            >
              {homeTimelineTickLabel(tickMs, startMs)}
            </span>
          )
        })}
        <span
          ref={nowPillRef}
          data-testid="home-timeline-now-label"
          className="absolute top-0 z-20 -translate-x-px rounded-sm bg-tally px-1 text-[11px] font-semibold leading-[14px] text-tally-foreground"
          style={{ left: `${nowX}px` }}
        >
          いま {formatTime(new Date(nowMs).toISOString())}
        </span>
      </div>
      {rows.map((row) => {
        const height = row.trackCount * HOME_TIMELINE_TRACK_HEIGHT_PX +
          Math.max(0, row.trackCount - 1) * HOME_TIMELINE_TRACK_GAP_PX
        return (
          <div
            key={row.key}
            className="relative"
            style={{ height: `${height}px`, width: `${axisWidth}px` }}
            data-testid="home-timeline-row"
          >
            {Array.from({ length: row.trackCount }, (_, track) => (
              <div
                key={track}
                className="absolute left-0 h-5 rounded-sm bg-foreground/[0.03]"
                style={{
                  top: `${track * (HOME_TIMELINE_TRACK_HEIGHT_PX + HOME_TIMELINE_TRACK_GAP_PX)}px`,
                  width: `${axisWidth}px`,
                }}
                aria-hidden="true"
              />
            ))}
            {row.events.map((event) => {
              const left = Math.max(0, ((event.startMs - startMs) / 3_600_000) * hourPx)
              const right = Math.min(axisWidth, ((event.endMs - startMs) / 3_600_000) * hourPx)
              const width = Math.max(0, right - left)
              const kindClass = event.kind === 'recording'
                ? 'bg-tally font-semibold text-tally-foreground'
                : event.kind === 'failed'
                  ? 'border border-destructive bg-destructive/10 text-destructive'
                  : event.kind === 'reservation'
                    ? 'border border-foreground/40 bg-card'
                    : event.hasDrop
                      ? 'bg-foreground/20 shadow-[inset_0_-3px_0_var(--destructive)]'
                      : 'bg-foreground/20'
              return width > 0 ? (
                <div
                  key={event.key}
                  className={cn(
                    'absolute z-[1] box-border h-4 overflow-hidden rounded-sm px-[3px] text-[11px] leading-4 whitespace-nowrap',
                    kindClass,
                  )}
                  style={{
                    left: `${left}px`,
                    top: `${event.track * (HOME_TIMELINE_TRACK_HEIGHT_PX + HOME_TIMELINE_TRACK_GAP_PX) + 2}px`,
                    width: `${width}px`,
                  }}
                  title={programTitle(event.title)}
                  data-testid="home-timeline-block"
                  data-kind={event.kind}
                  data-duration-ms={event.endMs - event.startMs}
                  aria-hidden="true"
                >
                  {width >= 42 ? programTitle(event.title) : null}
                </div>
              ) : null
            })}
            {row.overages.map((overage) => {
              const left = Math.max(0, ((overage.startMs - startMs) / 3_600_000) * hourPx)
              const right = Math.min(axisWidth, ((overage.endMs - startMs) / 3_600_000) * hourPx)
              if (right <= left) return null
              const labelLeft = Math.max(0, Math.min(axisWidth - 92, right + 4))
              return (
                <div
                  key={overage.key}
                  className="pointer-events-none absolute inset-y-[-3px] z-10 border border-dashed border-warning bg-[repeating-linear-gradient(45deg,color-mix(in_oklch,var(--warning)_22%,transparent)_0_3px,transparent_3px_7px)]"
                  style={{ left: `${left}px`, width: `${right - left}px` }}
                  aria-hidden="true"
                >
                  <span
                    className="absolute top-0 whitespace-nowrap bg-card px-[3px] text-[11px] font-semibold leading-4 text-warning"
                    style={{ left: `${labelLeft - left}px` }}
                    data-testid="home-overage-label"
                  >
                    {overage.shortfall} 本不足
                  </span>
                </div>
              )
            })}
            <div
              className="pointer-events-none absolute inset-y-[-12px] z-[15] w-0.5 bg-tally"
              style={{ left: `${nowX}px` }}
              data-testid="home-timeline-now"
              aria-hidden="true"
            />
          </div>
        )
      })}
    </div>
  )

  return (
    <>
      <section aria-labelledby="home-ops-timeline-title" className="flex min-w-0 flex-col gap-2" data-testid="home-ops-timeline" data-hour-px={hourPx} data-viewport-width={viewportWidth}>
        <div className="flex items-baseline justify-between gap-2">
          <h2 id="home-ops-timeline-title" className="text-sm font-semibold">今日 0 時 → 明日の終わり</h2>
          {rowTypes.length > 0 && (
            <span className="text-xs text-muted-foreground">
              {siteCount > 1 ? 'サイト × ' : ''}{rowTypes.join(' / ')} ごと
            </span>
          )}
        </div>
        {isPending ? (
          <div role="status" aria-label="時間軸を読み込み中"><ListSkeleton rows={3} /></div>
        ) : isError ? (
          <p role="alert" className="text-sm text-destructive">時間軸の取得に失敗しました</p>
        ) : rows.length === 0 ? null : (
          <div className="flex min-w-0 flex-col gap-2 overflow-hidden rounded-md border border-border bg-card p-3">
            <div className="grid min-w-0 gap-2" style={{ gridTemplateColumns: `${labelWidth}px minmax(0, 1fr)` }}>
              <div className="flex flex-col gap-2" aria-hidden="true">
                <div className="h-[14px]" />
                {rows.map((row) => {
                  const height = row.trackCount * HOME_TIMELINE_TRACK_HEIGHT_PX +
                    Math.max(0, row.trackCount - 1) * HOME_TIMELINE_TRACK_GAP_PX
                  return (
                    <div
                      key={row.key}
                      className="flex items-center truncate text-xs font-semibold"
                      style={{ height: `${height}px` }}
                      data-testid="home-timeline-row-label"
                    >
                      {siteCount > 1 ? `${row.site} · ` : ''}{homeTimelineChannelLabel(row.channelType)}
                    </div>
                  )
                })}
              </div>
              {/* 目盛りの visibility と同じ描画で枠の判定値を出し、E2E はこの属性で追従を待つ。 */}
              <div
                ref={frameRef}
                className="min-w-0 overflow-x-auto overflow-y-hidden pb-3 [&::-webkit-scrollbar]:h-2 [&::-webkit-scrollbar-thumb]:rounded-full [&::-webkit-scrollbar-thumb]:bg-foreground/30"
                data-testid="home-ops-timeline-frame"
                data-tick-scroll-left={frameViewport.scrollLeft}
                data-tick-client-width={frameViewport.clientWidth}
                role="region"
                aria-label="時間軸。横にスクロールできます"
                tabIndex={0}
                onScroll={(event) => setFrameViewport({
                  scrollLeft: event.currentTarget.scrollLeft,
                  clientWidth: event.currentTarget.clientWidth,
                })}
              >
                {timelineContent}
              </div>
            </div>
            <div className="flex flex-wrap gap-x-3 gap-y-1 border-t border-border pt-2 text-xs text-muted-foreground">
              <TimelineLegend color="bg-foreground/20">録れた</TimelineLegend>
              <TimelineLegend color="bg-tally">録画中</TimelineLegend>
              <TimelineLegend color="border border-foreground/40 bg-card">予約</TimelineLegend>
              <TimelineLegend color="border border-destructive bg-destructive/10">失敗</TimelineLegend>
              <TimelineLegend color="border-b-[3px] border-destructive bg-foreground/20">ドロップあり</TimelineLegend>
              <TimelineLegend color="border border-dashed border-warning bg-warning/20">チューナー不足の区間</TimelineLegend>
              <span className="basis-full">段は重なりの表示で、チューナーの番号ではありません。枠の中を横にスクロールできます</span>
            </div>
          </div>
        )}
      </section>
      {!isPending && !isError && events.length > 0 && (
        <details className="min-w-0 rounded-md border border-border bg-card text-sm" data-testid="home-timeline-details">
          {/* min-h-11 だと実ブラウザ判定が NG（44.0px 高の下端 1/29 点が直下の ul に当たる: mobile-360/390 home-timeline-details）。min-h-12 で通る。 */}
          <summary className="min-h-6 pointer-coarse:min-h-12 cursor-pointer px-3 py-1 text-primary underline-offset-2 hover:underline">
            録画・予約の詳細
          </summary>
          <ul className="flex min-w-0 flex-col border-t border-border">
            {sortHomeTimelineEvents(events).map((event) => {
              const body = (
                <>
                  <span className="w-20 shrink-0 text-xs text-muted-foreground">
                    {homeTimelineDayLabel(event.startMs, nowMs)} {formatTime(new Date(event.startMs).toISOString())}
                  </span>
                  <span className="w-20 shrink-0 truncate text-xs text-muted-foreground sm:w-28">
                    {siteCount > 1 ? `${event.site} · ` : ''}{homeTimelineChannelLabel(event.channelType)}
                  </span>
                  <span className="min-w-0 flex-1 truncate">{programTitle(event.title)}</span>
                  <span
                    className={cn(
                      'shrink-0 text-xs',
                      event.kind === 'failed' ? 'text-destructive' : 'text-muted-foreground',
                    )}
                    data-testid="home-timeline-detail-kind"
                  >
                    {homeTimelineKindLabel(event.kind)}
                  </span>
                </>
              )
              const className = 'flex min-h-6 pointer-coarse:min-h-11 items-center gap-2 px-3 py-1 hover:bg-muted/40'
              return (
                <li key={event.key} className="border-b border-border last:border-b-0" data-testid="home-timeline-detail-row">
                  {event.href.to === '/recordings/$id' ? (
                    <Link to="/recordings/$id" params={{ id: String(event.href.id) }} className={className}>
                      {body}
                    </Link>
                  ) : (
                    <Link
                      to="/reservations/$site/$programId"
                      params={{ site: event.href.site, programId: String(event.href.programId) }}
                      className={className}
                    >
                      {body}
                    </Link>
                  )}
                </li>
              )
            })}
          </ul>
        </details>
      )}
    </>
  )
}

function TimelineLegend({ color, children }: { color: string; children: React.ReactNode }) {
  return (
    <span className="inline-flex items-center whitespace-nowrap">
      <i className={cn('mr-1 inline-block h-[9px] w-[14px] rounded-sm', color)} aria-hidden="true" />
      {children}
    </span>
  )
}

function OpsStorageLine({
  roots,
  finishedRecordings,
  reservations,
  encodeQueue,
  nowMs,
}: {
  roots: StorageRoot[] | undefined
  finishedRecordings: Recording[] | undefined
  reservations: ReservationScheduleItem[] | undefined
  encodeQueue: EncodeQueueSummary | undefined
  nowMs: number
}) {
  const mediaRoots = roots === undefined ? [] : findMediaRoots(roots)
  if (mediaRoots.length === 0) return null

  // 見込みは置き場が 1 つのときだけ出す（予約がどの置き場へ入るかは決まらない。storage-balance.tsx の規則 5）。
  const singleStore = mediaRoots.length === 1
  const averageBitrate = finishedRecordings === undefined
    ? undefined
    : estimateAverageBitrate(recentBitrateSamples(finishedRecordings))
  const upcomingSchedule = reservations === undefined
    ? undefined
    : upcomingReservationSchedule(
        reservations,
        nowMs,
        nowMs + forecastWindowDays * 24 * 60 * 60 * 1000,
      )

  return (
    <>
      {mediaRoots.map((media, index) => {
        const forecast = singleStore
          ? estimateStorageForecast({
              availableBytes: media.availableBytes,
              averageBitrate,
              upcomingSchedule,
              nowMs,
            })
          : undefined
        const projected = forecast?.projectedConsumptionBytes
        const stale = isObservationStale(media.observedAt, nowMs)

        return (
          <section
            key={media.store}
            className="flex min-w-0 flex-wrap gap-x-4 gap-y-1 border-t border-border pt-2 text-xs text-muted-foreground"
            data-testid="home-ops-storage"
          >
            {!singleStore && <span className="font-medium text-foreground">{media.store}</span>}
            <span>残り <strong className="font-semibold text-foreground">{formatBytes(media.availableBytes)}</strong></span>
            {forecast?.hasEstimate && projected !== undefined && projected > 0 && (
              <span>今後 7 日の予約で <strong className="font-semibold text-foreground">約 {formatBytes(projected)}</strong></span>
            )}
            {forecast?.exceedsAvailable && forecast.fullAtMs !== undefined && (
              <span>満杯まで <strong className="font-semibold text-foreground">約 {Math.max(1, Math.ceil((forecast.fullAtMs - nowMs) / (24 * 60 * 60 * 1000)))} 日</strong></span>
            )}
            {index === 0 && encodeQueue !== undefined && (
              <span>エンコード待ち <strong className="font-semibold text-foreground">{encodeQueue.queued}</strong></span>
            )}
            <span className={cn(stale && 'text-warning')} title={stale ? '観測ループが止まっている可能性があります' : undefined}>
              {stale ? '観測が古い' : `観測 ${formatDateTime(media.observedAt)}`}
            </span>
          </section>
        )
      })}
    </>
  )
}

function WarningRow({ warning, divider }: { warning: WarningItem; divider: boolean }) {
  const content = (
    <span className="grid min-w-0 grid-cols-[6.5rem_minmax(0,1fr)] items-start gap-x-3">
      <span
        className={cn(
          'w-fit max-w-full rounded-sm px-2 py-0.5 text-xs font-semibold',
          warning.kind === 'overage'
            ? 'bg-warning/15 text-warning'
            : 'bg-destructive/10 text-destructive',
        )}
        data-testid="warning-chip"
      >
        {warning.chip}
      </span>
      <span className="min-w-0">
        <span className="block font-semibold" data-testid="warning-title">{warning.title}</span>
        {warning.detail !== undefined && (
          <span className="mt-0.5 block text-xs text-muted-foreground">{warning.detail}</span>
        )}
      </span>
    </span>
  )
  const rowClassName = 'flex min-h-10 items-center px-3 py-2.5 text-sm text-foreground'
  const itemClassName = cn('min-w-0', divider && 'border-t border-border')

  if (warning.link === undefined) {
    return <li data-warning-kind={warning.kind} className={cn(itemClassName, rowClassName)}>{content}</li>
  }

  if (warning.link.to === '/programs') {
    return (
      <li data-warning-kind={warning.kind} className={itemClassName}>
        <Link
          to="/programs"
          search={warning.link.search}
          className={cn(rowClassName, 'hover:bg-muted/40')}
        >
          {content}
        </Link>
      </li>
    )
  }

  if (warning.link.to === '/cm-logos/$networkId/$serviceId') {
    return (
      <li data-warning-kind={warning.kind} className={itemClassName}>
        <Link
          to="/cm-logos/$networkId/$serviceId"
          params={{
            networkId: String(warning.link.networkId),
            serviceId: String(warning.link.serviceId),
          }}
          className={cn(rowClassName, 'hover:bg-muted/40')}
        >
          {content}
        </Link>
      </li>
    )
  }

  if (warning.link.to === '/reservations/$site/$programId') {
    return (
      <li data-warning-kind={warning.kind} className={itemClassName}>
        <Link
          to="/reservations/$site/$programId"
          params={{ site: warning.link.site, programId: String(warning.link.programId) }}
          className={cn(rowClassName, 'hover:bg-muted/40')}
        >
          {content}
        </Link>
      </li>
    )
  }

  return (
    <li data-warning-kind={warning.kind} className={itemClassName}>
      <Link
        to="/recordings/$id"
        params={{ id: String(warning.link.id) }}
        className={cn(rowClassName, 'hover:bg-muted/40')}
      >
        {content}
      </Link>
    </li>
  )
}
