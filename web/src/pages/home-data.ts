import { keepPreviousData } from '@tanstack/react-query'

import {
  useGetEncodeQueue,
  useGetStorage,
  useListCapacityOverages,
  useListCircuitBreakers,
  useListContinueWatching,
  useListRecordingTimeline,
  useListRecordings,
  useListReservationSchedule,
  type CapacityOverage,
  type CircuitBreaker,
  type Recording,
  type RecordingTimelineItem,
  type ReservationScheduleItem,
} from '@/api/generated'
import { unwrap } from '@/api/unwrap'
import type { HomeOpsData } from '@/components/home-ops'
import type { HomeWatchData } from '@/components/home-watch'
import { dayOrigin } from '@/lib/day-offset'
import type { HomeMode } from '@/lib/home-mode'
import { chooseHomeHero, homeContinueRest, homeNewArrivals } from '@/lib/home-selection'
import { buildWarnings } from '@/lib/home-warnings'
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
const EMPTY_TIMELINE_RECORDINGS: RecordingTimelineItem[] = []
const EMPTY_RESERVATIONS: ReservationScheduleItem[] = []
const EMPTY_BREAKERS: CircuitBreaker[] = []
const EMPTY_OVERAGES: CapacityOverage[] = []

/**
 * useHomeData はホームが使うクエリ購読と、画面ごとの表示用モデルを作る。
 * 本文の分割は表示側で行い、購読はこのフックに残して mode では enabled だけを切り替える。
 * 理由は docs/frontend/home.md の「取得と表示の境界」にある。
 */
export function useHomeData(mode: HomeMode, nowMs: number) {
  // 容量超過のクエリキーに渡す start は時頭へ量子化する。生の nowMs を渡すと
  // 再描画ごとにキーが変わり、取得が収束しなくなる。表示判定は下で実時刻に戻す。
  // 測定: home.test.tsx「ホーム: 実時計でのクエリキー安定性（無限再取得の回帰検出）」。
  const overagesStartMs = dayOrigin(0, nowMs).getTime()
  const reservationsWindowEndMs = dayOrigin(2, nowMs).getTime()

  // 時間軸は常に今日 0 時から明日の暦日の終わり（予約窓と同じ終端）までの 48 時間。
  // 始点を現在時刻に依存させない（正午固定だと午前に開いたとき午前の録画が窓から
  // 落ち、「いま」の線が窓の外に張り付く。
  // 測定: home-timeline-window.integration.test.tsx「ホーム管理モード: 窓は常に今日 0 時から（午前に開いても）」）。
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
  // 警告用の失敗は 7 日の窓の下限を from に渡し、失敗が少なくても古い履歴まで探させない。
  // 下限は時頭へ過去側に切り下げ、同じ 1 時間の中ではクエリキーを変えない。丸めた分だけ
  // 窓より古い失敗も返るので、警告に出すかは下で startAt と実時刻で厳密に決める。
  // 時頭を越えてキーが進んでも、前の応答から警告を作り続ける（keepPreviousData）。
  // 測定: home.test.tsx「ホーム: 失敗警告の取得に 7 日前の下限を渡す」。
  const failedWarningFrom = new Date(
    dayOrigin(0, nowMs - FAILED_RECORDING_WARNING_WINDOW_MS).getTime(),
  ).toISOString()
  const failedQuery = useListRecordings(
    {
      status: 'failed',
      from: failedWarningFrom,
      limit: FAILED_RECORDING_SCAN_LIMIT,
    },
    { query: { placeholderData: keepPreviousData } },
  )

  // 管理専用のクエリ購読も同じフックに置き、モードに応じて取得だけを切り替える。
  // 録画中は from / to を付けない。API の from / to は番組の開始時刻の範囲なので、
  // 窓の始点を from に渡すと 0 時より前に始まった日またぎの録画が録画中でも落ちる
  // （測定: home-timeline-window.integration.test.tsx「ホーム管理モード: 0 時をまたぐ録画は窓の左端で切って描く」）。
  // 録画中の件数はチューナー数で抑えられる。
  // 時間軸の 3 本は、時間軸が描く項目だけを返す名前付きの形で取る。全項目の一覧より DB の時間と
  // 転送量が小さい（docs/api/rest.md「ホームの時間軸は名前付きの形で読む」）。全項目の一覧と
  // キャッシュを分けるが、SSE と再接続の取り直しは `/api/recordings` の前方一致で一緒に効く。
  const timelineRecordingQuery = useListRecordingTimeline(
    {
      status: 'recording',
      limit: HOME_TIMELINE_RECORDING_LIMIT,
    },
    { query: { enabled: mode === 'ops' } },
  )
  // 0 時を越えてキーが変わっても、前日の項目は HomeOpsView の窓との重なり判定で
  // 窓外へ除き、時間軸を読み込み中に戻さない。
  // 測定: home-timeline-window.integration.test.tsx「0 時をまたいで再取得しても前日の項目を窓外へ除き、時間軸を読み込み中に戻さない」。
  // モード切替で購読を外さないので、戻ったときも前の窓の結果を出せる。
  // 測定: home-timeline-window.integration.test.tsx「管理のクエリ購読を保って切り替えると、新しい窓の取得中も前の時間軸を表示する」。
  const timelineFinishedQuery = useListRecordingTimeline(
    {
      status: 'finished',
      from: timelineLookbackFrom,
      to: timelineTo,
      limit: HOME_TIMELINE_RECORDING_LIMIT,
    },
    { query: { enabled: mode === 'ops', placeholderData: keepPreviousData } },
  )
  const timelineFailedQuery = useListRecordingTimeline(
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
  // 保存見込みの母数は独立した規則を持つ。今は値がドロップ検出の上限と同じなので、
  // 同じ完了録画のクエリキーを共有する。
  const storageRecordingsQuery = useListRecordings(
    { status: 'finished', limit: recentRecordingSampleLimit },
    { query: { enabled: mode === 'ops' } },
  )

  // 予約とブレーカーは両モードで共有する。
  const reservationsQuery = useListReservationSchedule()
  const breakersQuery = useListCircuitBreakers()
  // クエリキーは時頭に量子化する。時境界を越えてキーが変わっても警告は消えない
  // （測定: home.test.tsx「ホーム: 時境界を越えてキーが変わっても警告は消えない」）。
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

  // 既に終わった超過区間は警告に出さない（量子化で広げた窓の回収）。
  // 進行中の区間は時境界より前に始まっていても残す。
  // 測定: home.test.tsx「既に終わった超過区間は警告に出さない（量子化で広げた窓の回収）」と
  // 「時境界より前に始まり進行中の超過区間は警告に出す（回収が広すぎない）」。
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
  const continueRest = heroChoice
    ? homeContinueRest(continueWatching, heroChoice.recording.id)
    : EMPTY_RECORDINGS
  const watch: HomeWatchData = {
    heroChoice,
    heroError,
    arrivals,
    continueRest,
    recordingsInProgress,
    recordingsPending: recordingQuery.isPending,
    recordingsError: recordingQuery.isError,
  }

  const storageRoots = unwrap(storageQuery.data)
  const ops: HomeOpsData = {
    nowMs,
    timelineWindowStartMs,
    timelineWindowEndMs,
    timelineRecordings: {
      recording: unwrap(timelineRecordingQuery.data) ?? EMPTY_TIMELINE_RECORDINGS,
      finished: unwrap(timelineFinishedQuery.data) ?? EMPTY_TIMELINE_RECORDINGS,
      failed: unwrap(timelineFailedQuery.data) ?? EMPTY_TIMELINE_RECORDINGS,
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
    storageSampleRecordings: storageRecordingsQuery.isError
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
