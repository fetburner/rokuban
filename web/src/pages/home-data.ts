import { keepPreviousData } from '@tanstack/react-query'
import { useMemo } from 'react'

import {
  useGetEncodeQueue,
  useGetStorage,
  useListCapacityOverages,
  useListCircuitBreakers,
  useListContinueWatching,
  useListRecordings,
  useListReservations,
  type CapacityOverage,
  type CircuitBreaker,
  type EncodeQueueSummary,
  type Recording,
  type Reservation,
  type StorageRoot,
} from '@/api/generated'
import { unwrap } from '@/api/unwrap'
import { dayOrigin } from '@/lib/day-offset'
import type { HomeMode } from '@/lib/home-mode'
import { chooseHomeHero, homeNewArrivals, type HomeHeroChoice } from '@/lib/home-selection'
import { buildWarnings, type WarningItem } from '@/lib/home-warnings'
import { recentRecordingSampleLimit } from '@/lib/storage-forecast'

// ドロップ検出は時間軸の窓とは独立させる。窓を変えても警告の遡り幅を変えない。
const DROP_WARNING_SCAN_LIMIT = 20
// 失敗の取得上限はドロップと別に保ち、片方の変更をもう片方へ伝播させない。
const FAILED_RECORDING_SCAN_LIMIT = 20
// 失敗だけは自然に消えないため、警告用に 7 日の recency 窓を設ける。
const FAILED_RECORDING_WARNING_WINDOW_MS = 7 * 24 * 3_600_000
// 録画 API の上限までを時間軸に使う。
const HOME_TIMELINE_RECORDING_LIMIT = 200
// 完了・失敗は窓の始点より前から取り、窓に重なる長時間録画を拾う。
const HOME_TIMELINE_LOOKBACK_MS = 24 * 3_600_000

const EMPTY_RECORDINGS: Recording[] = []
const EMPTY_RESERVATIONS: Reservation[] = []
const EMPTY_BREAKERS: CircuitBreaker[] = []
const EMPTY_OVERAGES: CapacityOverage[] = []

export type HomeWatchData = {
  heroChoice: HomeHeroChoice | null | undefined
  heroError: boolean
  arrivals: Recording[]
  recordingsInProgress: Recording[]
  recordingsPending: boolean
  recordingsError: boolean
}

export type HomeOpsData = {
  nowMs: number
  timelineWindowStartMs: number
  timelineWindowEndMs: number
  timelineRecordings: {
    recording: Recording[]
    finished: Recording[]
    failed: Recording[]
  }
  reservationsForTimeline: Reservation[]
  activeOverages: CapacityOverage[]
  timelinePending: boolean
  timelineError: boolean
  warnings: WarningItem[]
  warningsPending: boolean
  storageRoots: StorageRoot[] | undefined
  storagePending: boolean
  storageError: boolean
  finishedRecordings: Recording[] | undefined
  reservations: Reservation[] | undefined
  encodeQueue: EncodeQueueSummary | undefined
  storageRecordingsPending: boolean
  encodeQueuePending: boolean
}

/**
 * useHomeData はホームが使うクエリ購読と、画面ごとの表示用モデルを作る。
 * 表示をモード別に分けてもフックは同じ親から呼び、enabled だけを切り替える。
 * 管理の時間軸で keepPreviousData を使う購読と、両モードで共有する警告材料の
 * クエリキーを保つためである。
 */
export function useHomeData(mode: HomeMode, nowMs: number) {
  // 容量超過のクエリキーに渡す start は時頭へ量子化する。生の nowMs を渡すと
  // 再描画ごとにキーが変わり、取得が収束しなくなる。表示判定は下で実時刻に戻す。
  const overagesStartMs = dayOrigin(0, nowMs).getTime()
  const reservationsWindowEndMs = dayOrigin(2, nowMs).getTime()

  // 時間軸は常に今日 0 時から明日の暦日の終わりまでの 48 時間。
  const timelineWindowStartDate = new Date(nowMs)
  timelineWindowStartDate.setHours(0, 0, 0, 0)
  const timelineWindowStartMs = timelineWindowStartDate.getTime()
  const timelineWindowEndMs = reservationsWindowEndMs
  const timelineLookbackFrom = new Date(
    timelineWindowStartMs - HOME_TIMELINE_LOOKBACK_MS,
  ).toISOString()
  const timelineTo = new Date(timelineWindowEndMs).toISOString()

  // 見る専用のクエリ購読は常に mount し、モードに応じて取得を有効化する。
  const recordingQuery = useListRecordings(
    { status: 'recording' },
    { query: { enabled: mode === 'watch' } },
  )
  const continueWatchingQuery = useListContinueWatching({
    query: { enabled: mode === 'watch' },
  })

  // 完了録画の取得結果は見る側の候補と警告に使う。
  const finishedQuery = useListRecordings({
    status: 'finished',
    limit: DROP_WARNING_SCAN_LIMIT,
  })
  const failedQuery = useListRecordings({
    status: 'failed',
    limit: FAILED_RECORDING_SCAN_LIMIT,
  })

  // 管理専用のクエリ購読も同じフックに置き、モードに応じて取得だけを切り替える。
  // 録画中の取得は開始時刻の範囲で絞らないため、from を付けない。
  const timelineRecordingQuery = useListRecordings(
    {
      status: 'recording',
      limit: HOME_TIMELINE_RECORDING_LIMIT,
    },
    { query: { enabled: mode === 'ops' } },
  )
  // 時境界をまたいでも前の結果を見せ続ける。モード切替で購読を外さない。
  const timelineFinishedQuery = useListRecordings(
    {
      status: 'finished',
      from: timelineLookbackFrom,
      to: timelineTo,
      limit: HOME_TIMELINE_RECORDING_LIMIT,
    },
    { query: { enabled: mode === 'ops', placeholderData: keepPreviousData } },
  )
  const timelineFailedQuery = useListRecordings(
    {
      status: 'failed',
      from: timelineLookbackFrom,
      to: timelineTo,
      limit: HOME_TIMELINE_RECORDING_LIMIT,
    },
    { query: { enabled: mode === 'ops', placeholderData: keepPreviousData } },
  )
  const storageQuery = useGetStorage({ query: { enabled: mode === 'ops' } })
  const encodeQueueQuery = useGetEncodeQueue({ query: { enabled: mode === 'ops' } })
  // 保存見込みの母数は独立した規則を保ちつつ、同じ完了録画のクエリキーを共有する。
  const storageRecordingsQuery = useListRecordings(
    { status: 'finished', limit: recentRecordingSampleLimit },
    { query: { enabled: mode === 'ops' } },
  )

  // 予約とブレーカーは両モードで共有する。
  const reservationsQuery = useListReservations()
  const breakersQuery = useListCircuitBreakers()
  // クエリキーは時頭に量子化する。時境界の再取得中も前回の警告を表示し続ける。
  const overagesQuery = useListCapacityOverages(
    {
      start: new Date(overagesStartMs).toISOString(),
      end: new Date(reservationsWindowEndMs).toISOString(),
    },
    { query: { placeholderData: keepPreviousData } },
  )

  const recordingsInProgress = unwrap(recordingQuery.data) ?? EMPTY_RECORDINGS
  const continueWatching = unwrap(continueWatchingQuery.data) ?? EMPTY_RECORDINGS
  const finishedRecordings = unwrap(finishedQuery.data) ?? EMPTY_RECORDINGS
  const failedRecordings = unwrap(failedQuery.data) ?? EMPTY_RECORDINGS
  const breakers = unwrap(breakersQuery.data) ?? EMPTY_BREAKERS
  const reservations = unwrap(reservationsQuery.data) ?? EMPTY_RESERVATIONS
  const rawOverages = unwrap(overagesQuery.data) ?? EMPTY_OVERAGES

  // 量子化したキーが保持する終了済み区間を 30 秒ごとに除く。
  const activeOverages = rawOverages.filter(
    (item) => Date.parse(item.endAt) > nowMs,
  )
  const recentFailedRecordings = failedRecordings.filter(
    (item) => Date.parse(item.startAt) >= nowMs - FAILED_RECORDING_WARNING_WINDOW_MS,
  )
  const warnings = buildWarnings({
    breakers,
    overages: activeOverages,
    finishedCandidates: finishedRecordings,
    failedRecordings: recentFailedRecordings,
    reservations: reservationsQuery.isError ? undefined : unwrap(reservationsQuery.data),
    nowMs,
  })
  const warningsPending =
    breakersQuery.isPending ||
    overagesQuery.isPending ||
    finishedQuery.isPending ||
    failedQuery.isPending ||
    reservationsQuery.isPending
  const warningCount = warningsPending ? undefined : warnings.length

  // 主役と新着は「見る」用の一つのモデルとして計算し、未解決の候補から選ばない。
  const watch = useMemo<HomeWatchData>(() => {
    const heroChoice = chooseHomeHero(
      {
        pending: continueWatchingQuery.isPending,
        error: continueWatchingQuery.isError,
        items: continueWatching,
      },
      {
        pending: finishedQuery.isPending,
        error: finishedQuery.isError,
        items: finishedRecordings,
      },
    )
    const heroError =
      heroChoice === null && (continueWatchingQuery.isError || finishedQuery.isError)
    const arrivals =
      heroChoice !== undefined &&
      !continueWatchingQuery.isError &&
      !finishedQuery.isError &&
      heroChoice !== null
        ? homeNewArrivals(
            continueWatching,
            finishedRecordings,
            heroChoice.recording.id,
            20,
          )
        : EMPTY_RECORDINGS

    return {
      heroChoice,
      heroError,
      arrivals,
      recordingsInProgress,
      recordingsPending: recordingQuery.isPending,
      recordingsError: recordingQuery.isError,
    }
  }, [
    continueWatching,
    continueWatchingQuery.isError,
    continueWatchingQuery.isPending,
    finishedQuery.isError,
    finishedQuery.isPending,
    finishedRecordings,
    recordingQuery.isError,
    recordingQuery.isPending,
    recordingsInProgress,
  ])

  const storageRoots = unwrap(storageQuery.data)
  const ops: HomeOpsData = {
    nowMs,
    timelineWindowStartMs,
    timelineWindowEndMs,
    timelineRecordings: {
      recording: unwrap(timelineRecordingQuery.data) ?? EMPTY_RECORDINGS,
      finished: unwrap(timelineFinishedQuery.data) ?? EMPTY_RECORDINGS,
      failed: unwrap(timelineFailedQuery.data) ?? EMPTY_RECORDINGS,
    },
    reservationsForTimeline: reservations,
    activeOverages,
    timelinePending:
      timelineRecordingQuery.isPending ||
      timelineFinishedQuery.isPending ||
      timelineFailedQuery.isPending ||
      reservationsQuery.isPending ||
      overagesQuery.isPending,
    timelineError:
      timelineRecordingQuery.isError ||
      timelineFinishedQuery.isError ||
      timelineFailedQuery.isError ||
      reservationsQuery.isError ||
      overagesQuery.isError,
    warnings,
    warningsPending,
    storageRoots,
    storagePending: storageQuery.isPending,
    storageError: storageQuery.isError,
    finishedRecordings: storageRecordingsQuery.isError
      ? undefined
      : unwrap(storageRecordingsQuery.data),
    reservations: reservationsQuery.isError
      ? undefined
      : unwrap(reservationsQuery.data),
    encodeQueue: encodeQueueQuery.isError
      ? undefined
      : unwrap(encodeQueueQuery.data),
    storageRecordingsPending: storageRecordingsQuery.isPending,
    encodeQueuePending: encodeQueueQuery.isPending,
  }
  const breakersPending = breakersQuery.isPending

  return { breakers, breakersPending, warningCount, watch, ops }
}
