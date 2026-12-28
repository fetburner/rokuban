import { Link } from '@tanstack/react-router'
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject, type RefObject } from 'react'

import { cn } from '@/lib/utils'

import {
  getGetEncodeQueueQueryKey,
  getGetRecordingChaptersQueryKey,
  getRecording,
  listRecordings,
  ListRecordingsOrder,
  useDeleteRecordingChapterEdits,
  useGetRecordingChapters,
  useListEncodeProfiles,
  useListRecordingShelves,
  useListRules,
  useListSites,
  usePutRecordingChapterEdits,
  usePutRecordingWatched,
  useDeleteRecordingWatched,
  useReencodeRecordingProfile,
  type ChapterSpan,
  type Recording,
  type RecordingChapterReview,
} from '@/api/generated'
import { apiErrorMessage, unwrap } from '@/api/unwrap'
import { DropStatsTable } from '@/components/drop-stats-table'
import type { ChapterDetectionRetry, ChapterEditorCommands, ChapterEditorStatus } from '@/components/recording-chapter-editor'
import { EncodedVersionMenu, RecordingAssetControls } from '@/components/recording-actions'
import {
  DropBadges,
  EncodeStatusBadges,
  IngestBadge,
  RecordingVerdictBadge,
} from '@/components/recording-badges'
import { RecordingPlaybackPoster } from '@/components/recording-playback-poster'
import { RecordingPlayer } from '@/components/recording-player'
import { LivePlayer } from '@/components/live-player'
import { ThumbnailProgressLine } from '@/components/thumbnail-overlay'
import { useToast } from '@/components/toaster'
import { Button } from '@/components/ui/button'
import {
  formatBytes,
  formatDate,
  formatDateTime,
  formatDateTimeSeconds,
  formatDuration,
  formatPlaybackTime,
  formatTime,
  formatTimeRange,
} from '@/lib/format'
import { cmDetectStageMessage, isStationFixableCMStage } from '@/lib/cm-detect-stage'
import { ingestDisplay, type IngestDisplay } from '@/lib/ingest'
import { shouldAutoLoadNextPage, shouldShowLoadMoreButton } from '@/lib/auto-load'
import { domLayoutMeasurable } from '@/lib/list-virtualization'
import { lgMediaQuery, useMediaQuery } from '@/lib/use-media-query'
import { useNow } from '@/lib/use-now'
import { recordingDetailQueryKey, seedRecordingDetail, settleRecordingWatched } from '@/lib/recording-detail-cache'
import { isRecordingInputGrowing, isRecordingTsGenerationGap } from '@/lib/recording-playback-source'
import {
  createPlaybackState,
  playbackResumePositionMs,
  reconcilePlaybackState,
  recordingStartPositionSeconds,
  selectPlaybackSource,
  startPlayback as startPlaybackTransition,
  startPlaybackFromBeginning as startPlaybackFromBeginningTransition,
  transitionPlaybackSourceError,
  type PlaybackState,
} from '@/lib/recording-playback-state'
import type { LiveAudioChoice } from '@/lib/live'
import { recordingPlaybackDurationMs, recordingTimeline } from '@/lib/recording-timeline'
import { ruleDisambiguator } from '@/lib/rule-label'
import { shouldShowRecordingSite, sourceLabels } from '@/lib/recording-search'
import { recordingsQueryKeyPrefix } from '@/lib/events'
import { programTitle } from '@/lib/program-labels'
import { nextEpisode } from '@/lib/series'
import { rowThumbnailSrcSet } from '@/lib/thumbnail-srcset'
import { useMoveRecordingToTrash } from '@/lib/use-recording-trash'

/**
 * ingestDetailText は詳細ページの取り込み欄の文言を組み立てる。
 *
 * mirakc が record の length を返さない構成では分母が無いため、割合は出さない。
 * `originalDeleted` は原本行が存在する場合だけ表示する。`sizeBytes` の省略だけでは
 * 未取り込みと削除済み原本を区別できない。
 */
function ingestDetailText(display: IngestDisplay): string {
  switch (display.kind) {
    case 'pending':
      return '待機中（まだ原本を取り込んでいません）'
    case 'originalDeleted':
      return '完了（原本は削除済み）'
    case 'transferring': {
      const size =
        display.expectedBytes !== undefined
          ? `${formatBytes(display.writtenBytes)} / ${formatBytes(display.expectedBytes)}`
          : formatBytes(display.writtenBytes)
      const percent = display.percent !== undefined ? `（${display.percent}%）` : ''
      return `${display.stale ? '転送中・停滞' : '転送中'} ${size}${percent}`
    }
  }
}

function formatRelativeTime(deltaMs: number): string {
  const seconds = Math.round(Math.abs(deltaMs) / 1000)
  const amount = seconds >= 3600
    ? `${Math.floor(seconds / 3600)}時間${Math.floor((seconds % 3600) / 60)}分`
    : seconds >= 60
      ? `${Math.floor(seconds / 60)}分${seconds % 60 > 0 ? `${seconds % 60}秒` : ''}`
      : `${seconds}秒`
  return `${amount}${deltaMs > 0 ? '遅れて' : '早く'}`
}

function cmDetectionLabel(state: Recording['cmDetection']['state']): string {
  switch (state) {
    case 'disabled': return '無効'
    case 'detecting': return '検出中、または再試行待ち'
    case 'detected': return '検出済み'
    case 'failed': return '検出失敗'
  }
}

/**
 * RecordingDetail は録画 1 件のプレイヤー・メタデータ・操作を表示する。
 *
 * 操作の mutation 後に単体ページを再検証する契約は `recordingDetailQueryKey`
 * （`lib/recording-detail-cache.ts`）が持つ。ここへ配線用の prop を足さない。
 */
export function RecordingDetail({
  recording,
  trash,
  audio,
  startAtBeginning = false,
  chapterEditing = false,
  chapterReview,
  chapterRetry,
  onEnterChapterEditing,
  chapterEditorCommandsRef,
  onChapterEditorStatusChange,
  onSelectAudio,
  onNavigateToRecording,
}: {
  recording: Recording
  trash: boolean
  /** ホームの「最初から」から来た場合は保存位置を復元しない。 */
  startAtBeginning?: boolean
  chapterEditing?: boolean
  chapterReview?: RecordingChapterReview | 'error'
  chapterRetry?: ChapterDetectionRetry
  onEnterChapterEditing?: () => void
  chapterEditorCommandsRef?: MutableRefObject<ChapterEditorCommands | null>
  onChapterEditorStatusChange?: (status: ChapterEditorStatus) => void
  /** 録画の音声（`?audio=`。省略時は標準）。 */
  audio?: LiveAudioChoice
  onSelectAudio?: (choice: LiveAudioChoice | undefined) => void
  onNavigateToRecording: (id: number) => void
}) {
  const queryClient = useQueryClient()
  const toast = useToast()
  const { moveToTrash } = useMoveRecordingToTrash(recording.id)
  const [selectedTab, setSelectedTab] = useState<DetailTab>(defaultDetailTab)
  const [descriptionExpanded, setDescriptionExpanded] = useState(false)
  const encodedAssets = recording.encodedAssets ?? []
  const hasOriginal = recording.sizeBytes !== undefined
  // 原本の URL は API が返す。active な原本のコピーが無ければ省略される（このとき原本は再生・取得できない）。
  const originalUrl = recording.media.originalUrl
  const hasNonCutEncoded = encodedAssets.some((asset) => asset.cut !== true)
  const playbackSelectionFor = (candidate: Recording, isTrashed = candidate.deletedAt != null) => {
    const candidateEncodedAssets = candidate.encodedAssets ?? []
    return {
      status: candidate.status,
      ingestState: candidate.ingest?.state,
      hasEncoded: candidateEncodedAssets.length > 0,
      hasNonCutEncoded: candidateEncodedAssets.some((asset) => asset.cut !== true),
      hasPlaybackUrl: candidate.media.playbackUrl !== undefined,
      isTrashed,
    }
  }
  const playbackSelection = playbackSelectionFor(recording, trash)
  const initialPlaybackState = (autoPlay = false): PlaybackState => createPlaybackState(playbackSelection, {
    autoPlay,
    startAtBeginning,
    resumePositionMs: recording.resumePositionMs,
  })
  const [playbackState, setPlaybackState] = useState(initialPlaybackState)
  // 録画遷移をまたぐ自動再生要求は移動先 id に結び、移動先の初期化で一度だけ消費する。
  const [autoPlayNextRecordingId, setAutoPlayNextRecordingId] = useState<number | null>(null)
  // REST の再生元再選択では id/source/generation を照合する。操作ハンドラはこの ref も同期更新する。
  const playbackStateRef = useRef(playbackState)
  const currentRecordingIdRef = useRef(recording.id)
  useLayoutEffect(() => {
    playbackStateRef.current = playbackState
  }, [playbackState])
  useLayoutEffect(() => {
    currentRecordingIdRef.current = recording.id
  }, [recording.id])
  // 再生位置は高頻度に変わるので state にせず、同期的な error callback で最新値を読む。
  const recordingPositionSecondsRef = useRef<number | undefined>(undefined)
  // 同じ再生元を張り直して続ける回数の上限管理（idle GC で消えたセッションの再試行が続かないように）。
  const sourceRetryRef = useRef({ count: 0, position: 0 })
  useLayoutEffect(() => {
    recordingPositionSecondsRef.current = undefined
    sourceRetryRef.current = { count: 0, position: 0 }
  }, [recording.id])
  const [selectedPlaybackProfile, setSelectedPlaybackProfile] = useState<string | undefined>(undefined)
  // player の key が替わっても全画面要素は同じ親に残し、ブラウザの全画面対象を保つ。
  const playbackFullscreenContainerRef = useRef<HTMLElement>(null)
  // 次のエピソードへ移るときページは作り直さず（全画面を保つため）、同じ部品に別の録画が来る。
  // 録画ごとの state（タブ・再生位置・選んだ画質・説明の展開）はここで戻す。
  const [shownRecordingId, setShownRecordingId] = useState(recording.id)
  if (shownRecordingId !== recording.id) {
    const shouldAutoPlay = autoPlayNextRecordingId === recording.id
    setShownRecordingId(recording.id)
    if (autoPlayNextRecordingId !== null) setAutoPlayNextRecordingId(null)
    setSelectedTab(defaultDetailTab())
    setDescriptionExpanded(false)
    setSelectedPlaybackProfile(undefined)
    setPlaybackState(initialPlaybackState(shouldAutoPlay))
  } else {
    // 録画を切り替えたレンダーでは上の初期化が選び直すので、前の録画の state で上書きしない（else にする理由）。
    // プレイヤーを載せる前の選択は録画 API の更新に追従する。接続後は版削除と
    // エラー回復だけが再生元を替える。録画の世代を作り直す間（playbackUrl が省略される間）は最後の URL を別に保つ。
    const next = reconcilePlaybackState(playbackState, playbackSelection, {
      startAtBeginning,
      resumePositionMs: recording.resumePositionMs,
    })
    if (next !== playbackState) setPlaybackState(next)
  }
  const [lastPlaybackUrl, setLastPlaybackUrl] = useState({
    recordingId: recording.id,
    url: recording.media.playbackUrl,
  })
  if (
    recording.media.playbackUrl !== undefined
      ? lastPlaybackUrl.url !== recording.media.playbackUrl
      : lastPlaybackUrl.recordingId !== recording.id
  ) {
    setLastPlaybackUrl({ recordingId: recording.id, url: recording.media.playbackUrl })
  }
  const showRecordingTS = playbackState.source === 'recording-ts'
  const showEncoded = playbackState.source === 'encoded'
  const showLiveSource = showRecordingTS
  const playbackStarted = playbackState.kind === 'player'
  const updatePlaybackState = (next: PlaybackState) => {
    playbackStateRef.current = next
    setPlaybackState(next)
  }
  const startPlayback = () => {
    const current = playbackStateRef.current
    if (current.kind !== 'poster') return
    updatePlaybackState(startPlaybackTransition(current, recording.resumePositionMs))
  }
  const startPlaybackFromBeginning = () => {
    const current = playbackStateRef.current
    if (current.kind !== 'poster') return
    updatePlaybackState(startPlaybackFromBeginningTransition(current))
  }
  const startPlaybackSource = (source: 'encoded' | 'recording-ts', profile?: string) => {
    const current = playbackStateRef.current
    if (source === 'encoded' && profile !== undefined) setSelectedPlaybackProfile(profile)
    updatePlaybackState(selectPlaybackSource(
      current,
      source,
      recordingPositionSecondsRef.current,
      recording.resumePositionMs,
    ))
  }
  // 録画中の時間軸を 1 秒ごとに進める。
  const now = useNow({ intervalMs: 1000, active: showRecordingTS && recording.status === 'recording' })
  const ingestNow = useNow({ intervalMs: 10_000, active: recording.ingest?.state === 'transferring' })
  const timeline = recordingTimeline(recording, recording.status === 'recording' ? { nowMs: now } : {})
  const recordingDisplayDurationMs = recordingPlaybackDurationMs(recording, now)
  /**
   * source-error の REST 応答からだけ再生元を切り替える。video の実際の再生状態は
   * 各プレイヤー（LivePlayer / RecordingPlayer）が持ち、この遷移にはエラー時点の `wasPlaying` を入力する。
   */
  const applyPlaybackSourceError = (
    positionSeconds: number | undefined,
    wasPlaying: boolean,
    selection: ReturnType<typeof playbackSelectionFor>,
    resumePositionMs = recording.resumePositionMs,
  ) => {
    const current = playbackStateRef.current
    if (current.kind !== 'player') return false
    const result = transitionPlaybackSourceError(current, {
      selection,
      positionSeconds: positionSeconds ?? recordingPositionSecondsRef.current,
      wasPlaying,
      retry: sourceRetryRef.current,
      resumePositionMs,
    })
    if (result.retry !== undefined) sourceRetryRef.current = result.retry
    if (result.state === current) return false
    updatePlaybackState(result.state)
    return true
  }
  const reselectPlaybackSource = (
    positionSeconds: number | undefined,
    wasPlaying: boolean,
  ): boolean | Promise<boolean> => {
    const requestedRecordingId = recording.id
    const requestedPlayback = playbackStateRef.current
    if (requestedPlayback.kind !== 'player') return false
    // SSE/NOTIFY はヒントなので、purge 後の再生元選択は必ず REST の最新状態で行う。
    // `getRecording` は query cache を使わず要求し、その応答を通常の詳細 cache に反映する。
    return getRecording(requestedRecordingId)
      .then((response) => {
        const latest = unwrap(response)
        if (!latest || latest.id !== requestedRecordingId) return false
        queryClient.setQueryData(recordingDetailQueryKey(requestedRecordingId), response)
        // エラーの REST 往復中に別録画へ移動したり、別の版を選んだ結果は上書きしない。
        if (
          currentRecordingIdRef.current !== requestedRecordingId ||
          playbackStateRef.current.generation !== requestedPlayback.generation ||
          playbackStateRef.current.source !== requestedPlayback.source
        ) return false
        return applyPlaybackSourceError(
          positionSeconds,
          wasPlaying,
          playbackSelectionFor(latest),
          latest.resumePositionMs,
        )
      })
      .catch(() => false)
  }
  const reportRecordingPosition = (seconds: number) => {
    recordingPositionSecondsRef.current = seconds
    const retry = sourceRetryRef.current
    if (retry.count > 0 && seconds - retry.position > 5) sourceRetryRef.current = { count: 0, position: 0 }
  }
  const resumePosition = playbackResumePositionMs(playbackState.target, recording.resumePositionMs)
  // 世代を替える間（temp を捨てて取り込みをやり直す間）は playbackUrl が省略され、進捗行の削除が
  // recordings SSE を送る（`TestRecordingIngestProgressNotify`）。
  // 空の間は最後の URL を持ち続ける。持たずに LivePlayer を外すと、次の世代で作り直したときに
  // 位置がセッション開始へ戻る（recording-detail.test.tsx の「世代の切り替え中」）。
  const recordingTsUrl = lastPlaybackUrl.recordingId === recording.id &&
    isRecordingTsGenerationGap(playbackSelection)
    ? lastPlaybackUrl.url
    : recording.media.playbackUrl
  const recordingStartMs = timeline.recordingFileStartAtMs ?? Number.NaN
  const programStartMs = timeline.programmeStartMs
  // チャプター（CM とユーザー区間）。**ごみ箱では取らない** --- ごみ箱では
  // プレイヤーを出さず、配信経路も 404 になる（配信 3 クエリと同じ契約）。
  //
  // 編集 UI は、cut でない encoded があるか原本を再生できる（playbackUrl がある）
  // ときに出す。cut だけの encoded と原本の両方があるときは再生元選択で原本を
  // 優先する。cut でない encoded がある場合はこれまでどおり encoded を優先し、実際に
  // cut 版を選んだときはプレイヤーが `playingCut` で編集を止める。
  // 録画の TS の配信は再生ボタンを押してから始める。chapters は再生開始前に読んでも配信を要求しない。
  const canEditChapters = !trash && (hasNonCutEncoded || (recording.media.playbackUrl !== undefined && hasOriginal))
  const chaptersQuery = useGetRecordingChapters(recording.id, {
    query: { enabled: canEditChapters || showRecordingTS },
  })
  const chapters = unwrap(chaptersQuery.data)
  const putChapters = usePutRecordingChapterEdits()
  const deleteChapters = useDeleteRecordingChapterEdits()
  const putWatchedMutation = usePutRecordingWatched()
  const deleteWatchedMutation = useDeleteRecordingWatched()
  const updateWatched = async (watched: boolean) => {
    try {
      if (watched) await putWatchedMutation.mutateAsync({ id: recording.id })
      else await deleteWatchedMutation.mutateAsync({ id: recording.id })
      toast({ message: watched ? '視聴済みにしました' : '未視聴に戻しました' })
      void settleRecordingWatched(queryClient, recording, watched)
    } catch (error) {
      toast({ message: apiErrorMessage(error) ?? '視聴状態の更新に失敗しました', kind: 'error' })
    }
  }
  const invalidateChapters = () => {
    void queryClient.invalidateQueries({ queryKey: getGetRecordingChaptersQueryKey(recording.id) })
    void queryClient.invalidateQueries({ queryKey: getGetEncodeQueueQueryKey() })
    void queryClient.invalidateQueries({ queryKey: [recordingsQueryKeyPrefix] })
  }
  const saveChapters = (spans: ChapterSpan[], version: string) =>
    putChapters
      .mutateAsync({ id: recording.id, data: { version, spans } })
      .then(
        () => {
          invalidateChapters()
          toast({ message: 'チャプターを保存しました' })
        },
        (error: unknown) => {
          // 409（版不一致）はサーバー側の層が変わった合図。再取得して、エディタに
          // 「サーバー側の内容が変わりました」を出させる。
          invalidateChapters()
          toast({ message: apiErrorMessage(error) ?? 'チャプターの保存に失敗しました', kind: 'error' })
          // エディタに失敗を伝える（成功時の「次の値を採用」の印を立てさせない）。
          throw error
        },
      )
  const resetChapters = async () => {
    try {
      await deleteChapters.mutateAsync({ id: recording.id })
      invalidateChapters()
      toast({ message: '自動検出の結果に戻しました' })
      return true
    } catch (error) {
      toast({ message: apiErrorMessage(error) ?? '自動に戻せませんでした', kind: 'error' })
      return false
    }
  }
  // カット版の作り直し（`encodedAssets[].cutStale`）。**自動では起きない**ので、
  // ユーザーが押したときだけジョブを積む。新しい世代のパスに置き換わるので、
  // 一覧を invalidate して新しい rel_path / cutStale を取り直す。
  const reencode = useReencodeRecordingProfile()
  const reencodeCut = (profile: string) => {
    reencode.mutate(
      { id: recording.id, profile },
      {
        onSuccess: () => {
          invalidateChapters()
          toast({ message: 'カット版の作り直しを依頼しました' })
        },
        onError: (error) =>
          toast({ message: apiErrorMessage(error) ?? '作り直しを依頼できませんでした', kind: 'error' }),
      },
    )
  }

  // 録画中の再生は原本 TS の経路で、完了後の VOD プロファイル
  // （encode.profiles）とは別なので、URL用の profile を共有しない。再生位置だけ
  // VODの既定プロファイル名に寄せる。active asset が既にあればその実在する先頭を
  // 優先し、録画中でまだ無ければ凍結済み desired の先頭を使う。
  // **cut でない版を優先する。** 確認（チャプターの修正）はカット版ではできない
  // （境界は原本の ms で、カット版の軸には当てられない）ので、既定でカット版を
  // 開くと「再生できるのに編集できない」画面になる。cut のプロファイルだけの
  // 録画は凍結できない（config 検証）ので、ここで cut だけになることはない。
  const preferredPlaybackProfile =
    (encodedAssets.find((a) => a.cut !== true) ?? encodedAssets[0])?.profile ??
    recording.encodeProfiles?.[0]
  const activePlaybackProfile =
    selectedPlaybackProfile !== undefined && encodedAssets.some((asset) => asset.profile === selectedPlaybackProfile)
      ? selectedPlaybackProfile
      : preferredPlaybackProfile
  // ドロップ位置をカット版の時刻で出すための keep 区間。いま読み込んでいるカット版に
  // 凍結された値を使う（現在のチャプターから導出すると、直した後に再生中のファイルと食い違う）。
  const playingAsset = showEncoded && playbackState.kind === 'player'
    ? encodedAssets.find((asset) => asset.profile === activePlaybackProfile)
    : undefined
  const playingKeepRanges = playingAsset?.cut === true && (playingAsset.keepRanges?.length ?? 0) > 0
    ? playingAsset.keepRanges
    : undefined
  const showAddEncodePrompt =
    !trash &&
    recording.status === 'finished' &&
    hasOriginal &&
    encodedAssets.length === 0 &&
    (recording.encodeProfiles ?? []).length === 0
  const encodeProfilesQuery = useListEncodeProfiles({ query: { enabled: showAddEncodePrompt } })
  const configuredEncodeProfiles = unwrap(encodeProfilesQuery.data) ?? []
  const rawCMRanges = recording.cmDetection.state === 'detected' ? recording.cmDetection.ranges ?? [] : []
  const showCMDetectorResults =
    recording.cmDetection.state === 'detected' &&
    rawCMRanges.length > 0 &&
    (!canEditChapters ||
      chaptersQuery.isError ||
      (!chaptersQuery.isPending &&
        chapters !== undefined &&
        (chapters.source === 'user' || chapters.spans.length === 0)))
  // 0 の要約は「異常なし」を書くことになるので節ごと出さない（docs/frontend/recordings.md）。
  const hasDrops =
    recording.dropSummary != null &&
    recording.dropSummary.drops + recording.dropSummary.errors + recording.dropSummary.scrambled > 0
  const ingestState = ingestDisplay(recording, ingestNow)
  const registeredSites = unwrap(useListSites().data) ?? []
  const showSite = shouldShowRecordingSite(registeredSites, [recording.site])
  const seriesQuery = useQuery({
    queryKey: [recordingsQueryKeyPrefix, 'series-next', recording.id] as const,
    enabled: !trash && recording.series != null,
    queryFn: () =>
      listRecordings({
        seriesOf: recording.id,
        order: 'asc',
        from: recording.startAt,
        limit: seriesNextPageSize,
      }),
  })
  const seriesRecordings = useMemo(() => unwrap(seriesQuery.data) ?? [], [seriesQuery.data])
  const next = useMemo(() => nextEpisode(seriesRecordings, recording), [seriesRecordings, recording])
  // 棚は開いている回を起点に、新しい側と古い側を別々に 15 件ずつ読む（`seriesShelfPageSize`）。
  // 「次のエピソード」の窓（`seriesQuery`）とは条件が違う（あちらの `from` は同じ時刻の別拠点の行を含む）
  // ので使い回さない。棚の DOM は CSS で出し分けるが、取得は lg 以上のときだけ走らせる
  // （スマホでは使わない行とサムネイルを引かない）。
  const isLargeScreen = useMediaQuery(lgMediaQuery)
  const shelfEnabled = !trash && recording.series != null && isLargeScreen
  // 新しい順の 1 ページ目に開いている回が入らない（2 クール目以降の回や、毎日の番組の古い回）場合でも
  // 前後が出るよう、カーソル（`before` / `beforeId`）の初期値に開いている回そのものを渡す。
  // カーソルは「並び順でこの位置より後」を返し、開いている回自身は返さない。
  const shelfOptions = (order: ListRecordingsOrder) => ({
    queryKey: [recordingsQueryKeyPrefix, 'series-shelf', order, recording.id] as const,
    enabled: shelfEnabled,
    queryFn: ({ pageParam }: { pageParam: ShelfPageParam }) =>
      listRecordings({ seriesOf: recording.id, order, limit: seriesShelfPageSize, ...pageParam }),
    initialPageParam: { before: recording.startAt, beforeId: recording.id } as ShelfPageParam,
    // 15 件に満たなければ、その側の続きは無い。
    getNextPageParam: (lastPage: Awaited<ReturnType<typeof listRecordings>>): ShelfPageParam | undefined => {
      const data = unwrap(lastPage) ?? []
      if (data.length < seriesShelfPageSize) return undefined
      const last = data.at(-1)
      return last ? { before: last.startAt, beforeId: last.id } : undefined
    },
  })
  const olderQuery = useInfiniteQuery(shelfOptions(ListRecordingsOrder.desc))
  // 昇順なので、開いている回より新しい回が古い順に返る。
  const newerQuery = useInfiniteQuery(shelfOptions(ListRecordingsOrder.asc))
  const olderRows = useMemo(
    () => olderQuery.data?.pages.flatMap((page) => unwrap(page) ?? []) ?? [],
    [olderQuery.data],
  )
  const newerRows = useMemo(
    () => newerQuery.data?.pages.flatMap((page) => unwrap(page) ?? []) ?? [],
    [newerQuery.data],
  )
  const shelfRecordings = useMemo(() => {
    if (recording.series == null) return []
    // 並びは今と同じ新しい順。新しい側は昇順で届くので逆順にして、開いている回の上に置く。
    // 開いている回はカーソルで返らないので、開いている最新の状態（再取得で変わる視聴状態など）を足す。
    // 同じ回が両側に入っても一度だけ出す。開いている回は `recording` だけを使う。
    const seen = new Set<number>()
    const rows: Recording[] = []
    for (const item of [...[...newerRows].reverse(), recording, ...olderRows]) {
      if ((item.id === recording.id && item !== recording) || seen.has(item.id)) continue
      seen.add(item.id)
      if (item.series === recording.series && item.deletedAt === undefined) rows.push(item)
    }
    return rows
  }, [recording, newerRows, olderRows])
  const shelfTotalBytes = shelfRecordings.reduce(
    (sum, item) =>
      sum +
      (item.sizeBytes ?? 0) +
      (item.encodedAssets ?? []).reduce((assetSum, asset) => assetSum + (asset.sizeBytes ?? 0), 0),
    0,
  )
  const shelfSettled = newerQuery.isSuccess && olderQuery.isSuccess
  const shelfHasMore = newerQuery.hasNextPage || olderQuery.hasNextPage
  // 続きがあるときの本数は `GET /api/recording-shelves` の `count` で出す。`count` は生きている
  // （`deleted_at IS NULL AND superseded_at IS NULL`）録画の数で、`seriesOf` の一覧（ごみ箱と
  // supersede 済みを除く）と数え方が同じ。同じ数え方なので、続きを読み進めて全件が揃っても本数は変わらない。
  // 続きが無いときは棚の行から数えるので、取得しない。取れるまでは本数を出さない。
  const shelvesQuery = useListRecordingShelves(undefined, { query: { enabled: shelfEnabled && shelfSettled && shelfHasMore } })
  const shelfCount = unwrap(shelvesQuery.data)?.find((shelf) => shelf.value === recording.series)?.count
  const shelfSummary = !shelfSettled
    ? undefined
    : shelfHasMore
      ? shelfCount === undefined
        ? undefined
        : `${shelfCount} 本`
      : `${shelfRecordings.length} 本 · ${formatBytes(shelfTotalBytes)}`
  const shelfScrollRef = useRef<HTMLDivElement>(null)
  const shelfNewerEdgeRef = useRef<HTMLDivElement>(null)
  const shelfOlderEdgeRef = useRef<HTMLDivElement>(null)
  useShelfEdgeAutoLoad({ rootRef: shelfScrollRef, edgeRef: shelfNewerEdgeRef, active: shelfSettled, rowCount: shelfRecordings.length, query: newerQuery })
  useShelfEdgeAutoLoad({ rootRef: shelfScrollRef, edgeRef: shelfOlderEdgeRef, active: shelfSettled, rowCount: shelfRecordings.length, query: olderQuery })
  useShelfScroll({ rootRef: shelfScrollRef, recordingId: recording.id, settled: shelfSettled, rows: shelfRecordings })
  // 移動先の詳細を先にキャッシュへ入れてから移る（全画面を保つ。`seedRecordingDetail`）。
  const openRecording = (id: number, autoPlay = false) => {
    setAutoPlayNextRecordingId(autoPlay ? id : null)
    const target = [...seriesRecordings, ...newerRows, ...olderRows].find((item) => item.id === id)
    if (target !== undefined) seedRecordingDetail(queryClient, target)
    onNavigateToRecording(id)
  }
  // 操作バー（encoded のプレイヤー）が無い状態では、次のエピソードへの導線をシリーズの行に出す。
  const hasPlayerBar = !trash && showEncoded
  // 棚（lg 以上だけで見える）を描く条件。シリーズの導線と表示を current layout に残す。
  const hasShelf = !trash && recording.series != null

  const hasVersions = !trash && (
    encodedAssets.length > 0 || hasOriginal || recording.media.playbackUrl !== undefined || recording.status === 'recording' ||
    (recording.encodeProfiles?.length ?? 0) > 0
  )
  const hasRecord = !trash
  const tabs: Array<{ id: 'programme' | 'versions' | 'record'; label: string }> = [
    { id: 'programme', label: '番組' },
    ...(hasVersions ? [{ id: 'versions' as const, label: '版' }] : []),
    ...(hasRecord ? [{ id: 'record' as const, label: '記録' }] : []),
  ]
  const activeTab = tabs.some((tab) => tab.id === selectedTab) ? selectedTab : 'programme'
  const programEndAt = timeline.programmeEndAt
  const startLabel = `${formatDate(recording.startAt)} ${formatTime(recording.startAt)}`
  const actualTimeLabels = [
    Number.isFinite(recordingStartMs) && recordingStartMs !== programStartMs
      ? `${formatRelativeTime(recordingStartMs - programStartMs)}開始`
      : undefined,
    timeline.recordingEndAtMs !== null && timeline.recordingEndAtMs !== timeline.programmeEndMs
      ? `${formatRelativeTime(timeline.recordingEndAtMs - timeline.programmeEndMs)}終了`
      : undefined,
  ].filter((label): label is string => label !== undefined)
  const outsideProgramSegments = timeline.recordedAfterProgramStartPercent === null
    ? undefined
    : { afterStartPercent: timeline.recordedAfterProgramStartPercent }

  return (
    <div
      data-testid="recording-detail-body"
      className={cn(
        // 18rem は 16:9 の映像の上下に置くものの高さの見積もり（上: ページ見出し、
        // 下: チャプター要約・タイトル・説明の先頭二行）。本文全体を映像の上限幅に揃えて中央に置く。
        // recording-detail-layout.mjs が実測する。編集モードは映像の横に区間一覧を置くので、
        // 映像が全幅を占める前提の上限は掛けない（chapters.mjs が測る）。
        'w-full text-sm',
        !chapterEditing && 'mx-auto max-w-[calc((100dvh-18rem)*16/9)]',
        !trash && 'flex flex-col gap-8',
        !trash && recording.series != null && 'lg:grid lg:grid-cols-[minmax(0,1fr)_18rem]',
      )}
    >
      {!trash && (
        <section
          ref={playbackFullscreenContainerRef}
          data-testid="recording-playback-group"
          className="recording-playback-fullscreen-container col-span-full flex flex-col gap-3"
        >
          {showLiveSource && playbackState.kind === 'poster' && (
            <RecordingPlaybackPoster
              thumbnailUrl={recording.media.thumbnailUrl}
              resumeSeconds={recording.resumePositionMs === undefined ? undefined : recording.resumePositionMs / 1000}
              onStart={startPlayback}
              onStartFromBeginning={showRecordingTS ? startPlaybackFromBeginning : undefined}
              watched={showRecordingTS && recording.status === 'finished'
                ? {
                    value: recording.watchedAt !== undefined,
                    pending: putWatchedMutation.isPending || deleteWatchedMutation.isPending,
                    onToggle: () => void updateWatched(recording.watchedAt === undefined),
                  }
                : undefined}
            />
          )}

          {showRecordingTS && playbackState.kind === 'player' && recordingTsUrl !== undefined && (
            <LivePlayer
              key={`${playbackState.source}:${playbackState.generation}`}
              mode="recording-ts"
              site={recording.site}
              recordingId={recording.id}
              recordingTsUrl={recordingTsUrl}
              recordingInputGrowing={isRecordingInputGrowing(playbackSelection)}
              recordingStartPositionSeconds={recordingStartPositionSeconds(playbackState.target)}
              recordingSeekTilesUrl={recording.media.seekTilesUrl}
              chapters={chapters?.spans}
              chapterSource={chapters?.source}
              chapterVersion={chapters?.version}
              chapterDetectionPending={chapters?.detectionPending}
              chapterEditing={chapterEditing}
              chapterReview={chapterReview}
              chapterRetry={chapterRetry}
              onEnterChapterEditing={onEnterChapterEditing}
              chapterEditorCommandsRef={chapterEditorCommandsRef}
              onChapterEditorStatusChange={onChapterEditorStatusChange}
              onSaveChapters={canEditChapters ? saveChapters : undefined}
              onResetChapters={canEditChapters ? resetChapters : undefined}
              chapterSavePending={putChapters.isPending || deleteChapters.isPending}
              watched={recording.watchedAt !== undefined}
              watchedPending={putWatchedMutation.isPending || deleteWatchedMutation.isPending}
              onPutWatched={() => void updateWatched(true)}
              onDeleteWatched={() => void updateWatched(false)}
              onWatched={() => void settleRecordingWatched(queryClient, recording, true)}
              autoPlay={playbackState.autoPlay}
              fullscreenContainerRef={playbackFullscreenContainerRef}
              recordingDurationMs={recordingDisplayDurationMs}
              showWatched={recording.status === 'finished'}
              audio={audio}
              onAudioChange={onSelectAudio}
              onRecordingPositionChange={reportRecordingPosition}
              onRecordingPlaybackError={reselectPlaybackSource}
            />
          )}

          {showEncoded && playbackState.kind === 'player' && (
            <RecordingPlayer
              key={`${playbackState.source}:${playbackState.generation}`}
              recordingId={recording.id}
              media={recording.media}
              resumePositionMs={resumePosition}
              onWatched={() => void settleRecordingWatched(queryClient, recording, true)}
              showWatched={recording.status === 'finished'}
              watched={recording.watchedAt !== undefined}
              watchedPending={putWatchedMutation.isPending || deleteWatchedMutation.isPending}
              putWatched={() => void updateWatched(true)}
              deleteWatched={() => void updateWatched(false)}
              preferredProfile={activePlaybackProfile}
              fullscreenContainerRef={playbackFullscreenContainerRef}
              nextEpisode={next ? { id: next.id, title: next.title, startAt: next.startAt, thumbnailUrl: next.media.thumbnailUrl } : undefined}
              onNextEpisodeNavigate={next ? () => seedRecordingDetail(queryClient, next) : undefined}
              outsideProgramSegments={outsideProgramSegments}
              onNavigateToRecording={openRecording}
              onTrash={moveToTrash}
              onProfileChange={setSelectedPlaybackProfile}
              encodedAssets={encodedAssets}
              chapters={chapters?.spans}
              chapterSource={chapters?.source}
              chapterVersion={chapters?.version}
              chapterDetectionPending={chapters?.detectionPending}
              chapterEditing={chapterEditing}
              chapterReview={chapterReview}
              chapterRetry={chapterRetry}
              onEnterChapterEditing={onEnterChapterEditing}
              chapterEditorCommandsRef={chapterEditorCommandsRef}
              onChapterEditorStatusChange={onChapterEditorStatusChange}
              onSaveChapters={canEditChapters ? saveChapters : undefined}
              onResetChapters={canEditChapters ? resetChapters : undefined}
              chapterSavePending={putChapters.isPending || deleteChapters.isPending}
              onReencode={trash || !hasOriginal ? undefined : reencodeCut}
              reencodePending={reencode.isPending}
              autoPlay={playbackState.autoPlay}
              onRecordingPositionChange={reportRecordingPosition}
              onRecordingPlaybackError={reselectPlaybackSource}
            />
          )}

          {playbackState.source === 'none' && (
            <div className="text-muted-foreground">
              {hasOriginal && originalUrl !== undefined ? (
                <p>
                  ブラウザ再生用のエンコードがまだありません。原本は{' '}
                  <a
                    href={originalUrl}
                    className="inline-flex min-h-6 pointer-coarse:min-h-11 items-center text-primary underline-offset-2 hover:underline"
                  >
                    VLC 等で開く
                  </a>
                  ことができます。
                </p>
              ) : (
                <p>再生可能なファイルがありません。</p>
              )}
            </div>
          )}

          {/* 操作バーを持つプレイヤー以外では、視聴済みの操作をここに残す。
              再生できない原本のみ・資産なしでも完了録画の操作口になる。 */}
          {!trash && recording.status === 'finished' && !showEncoded &&
            !showRecordingTS && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={putWatchedMutation.isPending || deleteWatchedMutation.isPending}
              onClick={() => void updateWatched(recording.watchedAt === undefined)}
            >
              {recording.watchedAt !== undefined ? '未視聴に戻す' : '視聴済みにする'}
            </Button>
          )}

        </section>
      )}

      {!chapterEditing && (
      <>
      <div data-testid="recording-player-column" className="min-w-0 flex flex-col gap-4">
        <section data-testid="recording-title-row" className="flex flex-col gap-2">
          <h2 className="text-xl font-semibold leading-tight">{programTitle(recording.title)}</h2>
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground *:max-w-full">
            <RecordingVerdictBadge
              recording={recording}
              isTrashed={trash}
              onClick={() => setSelectedTab('record')}
            />
            {recording.ingest && (
              <button type="button" className="inline-flex min-h-6 pointer-coarse:min-h-11 items-center" aria-label="取り込み状態を記録タブで見る" onClick={() => setSelectedTab('record')}>
                <IngestBadge recording={recording} />
              </button>
            )}
            {(recording.encodeStatus?.length ?? 0) > 0 && (
              <button type="button" className="inline-flex min-h-6 max-w-full flex-wrap pointer-coarse:min-h-11 items-center gap-x-2 gap-y-1" aria-label="エンコード状態を記録タブで見る" onClick={() => setSelectedTab('record')}>
                <EncodeStatusBadges recording={recording} />
              </button>
            )}
            {hasDrops && recording.dropSummary && (
              <button type="button" className="inline-flex min-h-6 pointer-coarse:min-h-11 items-center" aria-label="ドロップ状態を記録タブで見る" onClick={() => setSelectedTab('record')}>
                <DropBadges summary={recording.dropSummary} />
              </button>
            )}
            {showSite && <span className="rounded bg-muted px-1.5 py-0.5 text-foreground">{recording.site}</span>}
            <span>{recording.serviceName}</span>
            <span>
              {programEndAt === null ? startLabel : formatTimeRange(startLabel, formatTime(programEndAt))}
            </span>
            <span>{formatDuration(recording.durationMs)}</span>
            {actualTimeLabels.length > 0 && (
              <span data-testid="recording-actual-time-difference" className="text-foreground">
                {actualTimeLabels.join('・')}
              </span>
            )}
            {trash && recording.deletedAt && (
              <span>ごみ箱（削除 {formatDateTime(recording.deletedAt)}）</span>
            )}
          </div>
          {recording.series != null && (
            <div
              data-testid="recording-series-links"
              className={cn(
                'flex flex-wrap items-center gap-x-4 gap-y-1 text-sm wrap-anywhere *:max-w-full',
                // 棚がある幅では、行の中身がシリーズのリンクだけなら行ごと出さない（空の余白を残さない）。
                hasShelf && !(next !== undefined && !hasPlayerBar) && 'lg:hidden',
              )}
            >
              {/* シリーズの導線はどの状態でも、どちらかの幅で 1 つ見える。棚がある幅（lg 以上）では
                  棚の見出しが受け持つので、ここは棚が無い幅とごみ箱（棚が無い）だけで出す。
                  回のタイトルとシリーズ名が同じ録画でタイトルの繰り返しに見えないよう、
                  「シリーズ」の見出し語と下線を付ける。 */}
              <span className={cn('inline-flex items-center gap-1.5', hasShelf && 'lg:hidden')}>
                <span className="shrink-0 text-muted-foreground">シリーズ</span>
                <Link
                  to="/recordings/$id/series"
                  params={{ id: String(recording.id) }}
                  aria-label={`このシリーズへ: ${recording.series}`}
                  className="inline-flex min-h-6 pointer-coarse:min-h-11 pointer-coarse:min-w-11 items-center text-primary underline underline-offset-4"
                >
                  {recording.series} <span aria-hidden className="ml-1">›</span>
                </Link>
              </span>
              {/* **再生できる行だけを「次」にする。** 開始時刻がずれて supersede されなかった
                  failed 行を指すと、押した先の再生が 404 になる（`lib/series.ts`）。 */}
              {next !== undefined && !hasPlayerBar && (
                <Link
                  to="/recordings/$id"
                  params={{ id: String(next.id) }}
                  className="inline-flex min-h-6 pointer-coarse:min-h-11 items-center text-muted-foreground underline-offset-2 hover:underline"
                  onClick={() => seedRecordingDetail(queryClient, next)}
                >
                  次のエピソード: {programTitle(next.title)}
                </Link>
              )}
            </div>
          )}
          {recording.description && (
            // 説明はここだけに置く（番組タブには繰り返さない）。2 行で切り、押すと全文を開く。
            <button
              type="button"
              data-testid="recording-description"
              aria-expanded={descriptionExpanded}
              title={descriptionExpanded ? '説明を 2 行に戻す' : '説明の全文を開く'}
              className={cn(
                'text-left text-base whitespace-pre-wrap text-muted-foreground',
                !descriptionExpanded && 'line-clamp-2',
              )}
              onClick={() => setDescriptionExpanded((open) => !open)}
            >
              {recording.description}
            </button>
          )}
        </section>

        <section data-testid="recording-detail-tabs" className="min-w-0">
          <div role="tablist" aria-label="録画詳細" className="flex min-h-10 items-center gap-6 border-b border-border">
            {tabs.map((tab, index) => (
              <button
                key={tab.id}
                id={`recording-tab-${tab.id}`}
                type="button"
                role="tab"
                aria-selected={activeTab === tab.id}
                aria-controls="recording-detail-tab-panel"
                tabIndex={activeTab === tab.id ? 0 : -1}
                className={`min-h-10 min-w-6 pointer-coarse:min-h-11 pointer-coarse:min-w-11 border-b-2 px-1.5 text-sm ${activeTab === tab.id ? 'border-foreground font-medium text-foreground' : 'border-transparent text-muted-foreground hover:text-foreground'}`}
                onClick={() => setSelectedTab(tab.id)}
                onKeyDown={(event) => {
                  if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
                  event.preventDefault()
                  const direction = event.key === 'ArrowRight' ? 1 : -1
                  const nextIndex = (index + direction + tabs.length) % tabs.length
                  const nextTab = tabs[nextIndex]
                  if (!nextTab) return
                  setSelectedTab(nextTab.id)
                  document.getElementById(`recording-tab-${nextTab.id}`)?.focus()
                }}
              >
                {tab.label}
              </button>
            ))}
          </div>

          <div
            id="recording-detail-tab-panel"
            role="tabpanel"
            aria-labelledby={`recording-tab-${activeTab}`}
            data-testid="recording-detail-tab-panel"
            tabIndex={0}
            className="min-w-0 pt-4 focus-visible:outline-2 focus-visible:outline-ring"
          >
            {activeTab === 'programme' && (
              <section data-testid="recording-program-group" aria-label="番組" className="flex flex-col gap-4">
                <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-2 text-sm wrap-anywhere">
                  <dt className="text-muted-foreground">チャンネル</dt>
                  <dd>{recording.serviceName}（{recording.channelType} {recording.channel}）{showSite ? ` · ${recording.site}` : ''}</dd>
                  {Number.isFinite(recordingStartMs) && recordingStartMs !== timeline.programmeStartMs && (
                    <>
                      <dt className="text-muted-foreground">実録画開始</dt>
                      <dd>{formatDateTimeSeconds(new Date(recordingStartMs).toISOString())}</dd>
                    </>
                  )}
                  {timeline.recordingEndAtMs !== null && timeline.recordingEndAtMs !== timeline.programmeEndMs && (
                    <>
                      <dt className="text-muted-foreground">実録画終了</dt>
                      <dd>{formatDateTimeSeconds(new Date(timeline.recordingEndAtMs).toISOString())}</dd>
                    </>
                  )}
                  {trash && recording.deletedAt && (
                    <>
                      <dt className="text-muted-foreground">削除日時</dt>
                      <dd>{formatDateTime(recording.deletedAt)}</dd>
                    </>
                  )}
                  <dt className="text-muted-foreground">録画のしかた</dt>
                  <dd>{recording.ruleId !== undefined ? <RuleSection ruleId={recording.ruleId} /> : recording.source === 'manual' ? '手動予約' : sourceLabels[recording.source]}</dd>
                </dl>
              </section>
            )}

            {activeTab === 'versions' && !trash && (
              <section data-testid="recording-assets-group" aria-label="版" className="flex flex-col gap-3">
                {(encodedAssets.length > 0 || hasOriginal || recording.status === 'recording') && (
                  <div role="list" aria-label="録画の版" className="divide-y divide-border rounded-md border border-border px-3">
                    {encodedAssets.map((asset) => (
                      <div
                        key={asset.profile}
                        role="listitem"
                        data-testid="recording-version-row"
                        className="flex min-h-14 flex-wrap items-center gap-x-3 gap-y-1 py-2 text-sm"
                      >
                        <span className="min-w-0 font-medium wrap-anywhere">{asset.cut ? `カット版 (${asset.profile})` : asset.profile}</span>
                        {showEncoded && asset.profile === activePlaybackProfile && <span className="rounded bg-foreground px-1.5 py-0.5 text-xs text-background">再生中</span>}
                        {/* 値札から ⋯ までを 1 つにまとめる。狭い幅では一緒に次の行の右端へ折り返す（⋯ だけが行頭に落ちない）。 */}
                        <div className="ml-auto flex items-center gap-3">
                        <span className="text-muted-foreground">{asset.sizeBytes === undefined ? 'サイズ不明' : formatBytes(asset.sizeBytes)}</span>
                        {recording.status === 'finished' && (
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            aria-label={`${asset.cut ? `カット版 (${asset.profile})` : asset.profile}を再生`}
                            disabled={showEncoded && asset.profile === activePlaybackProfile}
                            onClick={() => startPlaybackSource('encoded', asset.profile)}
                          >
                            再生
                          </Button>
                        )}
                        <a href={recording.media.encoded.find((m) => m.profile === asset.profile)?.url} download className="inline-flex min-h-6 pointer-coarse:min-h-11 items-center text-primary underline-offset-2 hover:underline">ダウンロード</a>
                        <EncodedVersionMenu recording={recording} asset={asset} />
                        </div>
                      </div>
                    ))}
                    {hasOriginal ? (
                      <div role="listitem" data-testid="recording-original-row" className="flex min-h-14 flex-wrap items-center gap-3 py-2 text-sm">
                        <span className="font-medium">原本 TS</span>
                        {showRecordingTS && playbackStarted && <span className="rounded bg-foreground px-1.5 py-0.5 text-xs text-background">再生中</span>}
                        <span className="ml-auto text-muted-foreground">{formatBytes(recording.sizeBytes!)}</span>
                        {recording.media.playbackUrl !== undefined && (
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            aria-label="原本 TS を再生"
                            disabled={showRecordingTS}
                            onClick={() => startPlaybackSource('recording-ts')}
                          >
                            TS で再生
                          </Button>
                        )}
                        {originalUrl !== undefined && <a href={originalUrl} className="inline-flex min-h-6 pointer-coarse:min-h-11 items-center text-primary underline-offset-2 hover:underline">ダウンロード / VLC</a>}
                      </div>
                    ) : recording.status === 'recording' ? (
                      <div role="listitem" data-testid="recording-original-row" className="flex min-h-14 flex-wrap items-center gap-3 py-2 text-sm">
                        <span className="font-medium">原本 TS</span>
                        <span className="ml-auto text-muted-foreground">{ingestState ? ingestDetailText(ingestState) : '取り込み中'}</span>
                      </div>
                    ) : null}
                  </div>
                )}
                {showAddEncodePrompt && !encodeProfilesQuery.isPending && !encodeProfilesQuery.isError &&
                  configuredEncodeProfiles.length === 0 && (
                    <p className="text-muted-foreground">エンコードプロファイルが設定されていません</p>
                  )}
                <RecordingAssetControls key={recording.id} recording={recording} />
              </section>
            )}

            {activeTab === 'record' && !trash && (
              <section data-testid="recording-observations" aria-label="記録" className="flex flex-col gap-3 text-sm">
                {ingestState !== undefined && (
                  <div data-testid="recording-diagnostic-row" className="flex flex-wrap items-center gap-2">
                    <span className="text-muted-foreground">取り込み</span>
                    <span>{ingestDetailText(ingestState)}</span>
                  </div>
                )}
                {(recording.encodeStatus?.length ?? 0) > 0 && (
                  <div data-testid="recording-diagnostic-row" className="flex flex-wrap items-center gap-2">
                    <span className="text-muted-foreground">エンコード</span>
                    <EncodeStatusBadges recording={recording} fullProfile />
                  </div>
                )}
                <div data-testid="recording-diagnostic-row" className="flex flex-wrap items-center gap-2">
                  <span className="text-muted-foreground">CM 検出</span>
                  <span>{cmDetectionLabel(recording.cmDetection.state)}</span>
                  {recording.cmDetection.state === 'detected' && recording.cmDetection.ranges && (
                    <span>{recording.cmDetection.ranges.length} 区間</span>
                  )}
                  {recording.cmDetection.state === 'failed' && <span>{cmDetectStageMessage(recording.cmDetection.stage)}</span>}
                  {/* 局の画面で直せる段階なら、記録の明細からその局へ行けるようにする。 */}
                  {recording.cmDetection.state === 'failed' &&
                    isStationFixableCMStage(recording.cmDetection.stage) && (
                      <Link
                        to="/cm-logos/$networkId/$serviceId"
                        params={{
                          networkId: String(recording.networkId),
                          serviceId: String(recording.serviceId),
                        }}
                        search={{ recording: recording.id }}
                        className="text-primary underline underline-offset-4"
                      >
                        {recording.cmDetection.stage === 'adopt' ? 'ロゴ候補を確認して採用する' : 'CM 検出のロゴを教える'}
                      </Link>
                    )}
                </div>
                {showCMDetectorResults && (
                  <details data-testid="cm-detector-results-details" className="text-muted-foreground">
                    <summary className="pointer-coarse:min-h-11 cursor-pointer">検出器の結果</summary>
                    <ul className="flex flex-col gap-1 py-1">
                      {rawCMRanges.map((range) => (
                        <li key={`${range.startMs}-${range.endMs}`}>
                          {formatTimeRange(
                            formatPlaybackTime(range.startMs / 1000),
                            formatPlaybackTime(range.endMs / 1000),
                          )}
                        </li>
                      ))}
                    </ul>
                  </details>
                )}
                {recording.cmDetection.state === 'failed' && recording.cmDetection.error && (
                  <details data-testid="cm-detection-technical-details" className="text-muted-foreground">
                    <summary className="pointer-coarse:min-h-11 cursor-pointer">技術的な詳細</summary>
                    <pre className="max-h-40 overflow-auto whitespace-pre-wrap font-mono text-xs">{recording.cmDetection.error}</pre>
                  </details>
                )}
                {hasDrops && recording.dropSummary && (
                  <div data-testid="recording-diagnostic-row" className="flex flex-wrap items-center gap-3">
                    <span className="text-muted-foreground">ドロップ</span>
                    <span>パケット {recording.dropSummary.packets.toLocaleString()}</span>
                    <span>ドロップ {recording.dropSummary.drops.toLocaleString()}</span>
                    <span>エラー {recording.dropSummary.errors.toLocaleString()}</span>
                    <span>スクランブル {recording.dropSummary.scrambled.toLocaleString()}</span>
                  </div>
                )}
                {hasDrops && <DropStatsTable recordingId={recording.id} keepRanges={playingKeepRanges} />}
                {(recording.qualityEvents?.length ?? 0) > 0 && (
                  <details data-testid="recording-quality-events-details" className="text-muted-foreground">
                    <summary className="pointer-coarse:min-h-11 cursor-pointer">品質イベント {recording.qualityEvents?.length} 件</summary>
                    <ul className="flex flex-col gap-1 py-1">
                      {recording.qualityEvents?.map((event, index) => (
                        <li key={index} className="break-all">{String(event.event ?? 'unknown')}{event.reason ? `: ${JSON.stringify(event.reason)}` : ''}</li>
                      ))}
                    </ul>
                  </details>
                )}
              </section>
            )}
          </div>
        </section>
      </div>

      {hasShelf && (
        // 棚のパネルは sticky にし、高さは行が多いとき「画面の高さ − sticky なヘッダーとバナー − 余白」にする。
        // 左列の高さやタブの切り替え（番組・版・記録）では変えない。行が少なければ中身の高さで止まる。
        // ページの縦の長さは、行数が増えても「棚の上端 + 上の高さ」を超えない（左列より長くなるのは許す）。
        // 左列の高さに合わせる案は採らない: 左列が短いと見える行が 3〜4 行になり、タブで高さも揺れる。
        // 高さの上限を持たない案も採らない: 行数に比例してページが伸びる。sticky にするのは、左列が
        // 画面より長いときもパネルを画面の中に居続けさせるため。
        <aside
          data-testid="recording-series-shelf"
          aria-label="シリーズの録画"
          className="hidden min-w-0 border-l border-border pl-5 lg:block"
        >
          <div
            data-testid="series-shelf-panel"
            className="flex flex-col lg:sticky lg:top-[calc(var(--sticky-banners-height,0px)+var(--page-header-height,0px)+1rem)] lg:max-h-[calc(100dvh-var(--sticky-banners-height,0px)-var(--page-header-height,0px)-2rem)]"
          >
            <div className="mb-3 flex shrink-0 items-baseline justify-between gap-2">
              {/* 棚がある幅では、見出しのシリーズ名がシリーズ画面への導線を受け持つ。 */}
              <h3 className="min-w-0 font-semibold">
                <Link
                  to="/recordings/$id/series"
                  params={{ id: String(recording.id) }}
                  aria-label={`このシリーズへ: ${recording.series}`}
                  className="inline-flex min-h-6 pointer-coarse:min-h-11 max-w-full items-center gap-1 underline underline-offset-4"
                >
                  <span className="truncate">{recording.series}</span>
                  <span aria-hidden>›</span>
                </Link>
              </h3>
              {shelfSummary !== undefined && (
                <span data-testid="series-shelf-summary" className="shrink-0 text-xs text-muted-foreground">
                  {shelfSummary}
                </span>
              )}
            </div>
            <div
              ref={shelfScrollRef}
              data-testid="series-shelf-scroll"
              // `overflow-anchor: none` はスクロール位置の補正を `useShelfScroll` に一本化するため。
              className="relative min-h-0 flex-1 overflow-y-auto overscroll-contain p-0.5 [overflow-anchor:none]"
            >
              <ShelfEdge edgeRef={shelfNewerEdgeRef} query={newerQuery} testId="series-shelf-newer-edge" label="新しい回をさらに読み込む" />
              <ul className="flex flex-col gap-2">
              {shelfRecordings.map((item) => {
                const current = item.id === recording.id
                const parts = current
                  ? [item.status === 'recording' ? '録画中' : '再生中']
                  : [
                      item.status === 'recording'
                        ? '録画中'
                        : item.watchedAt
                          ? '視聴済み'
                          : item.status === 'finished'
                            ? '未視聴'
                            : undefined,
                      formatDuration(item.durationMs),
                      item.sizeBytes === undefined && (item.encodedAssets?.length ?? 0) > 0 ? '原本なし' : undefined,
                    ].filter((part): part is string => part !== undefined)
                const progress = shelfWatchProgress(item)
                return (
                  <li key={item.id}>
                    <Link
                      to="/recordings/$id"
                      params={{ id: String(item.id) }}
                      aria-current={current ? 'page' : undefined}
                      className={cn(
                        'flex min-w-0 items-center gap-3 rounded-md p-2 hover:bg-muted',
                        current && 'ring-1 ring-foreground',
                      )}
                      onClick={() => seedRecordingDetail(queryClient, item)}
                    >
                      <span className="relative aspect-video w-20 shrink-0 overflow-hidden rounded bg-muted">
                        <img
                          src={item.media.thumbnailSmallUrl}
                          srcSet={rowThumbnailSrcSet(item.media)}
                          sizes="80px"
                          alt=""
                          loading="lazy"
                          className="size-full object-cover"
                          onError={(event) => event.currentTarget.remove()}
                        />
                        {progress !== undefined && (
                          <ThumbnailProgressLine progress={progress} testId="series-shelf-progress-line" />
                        )}
                      </span>
                      <span className="min-w-0">
                        <span className="block truncate text-sm font-medium">{formatDate(item.startAt)}</span>
                        <span className="block truncate text-xs text-muted-foreground">{parts.join(' · ')}</span>
                      </span>
                    </Link>
                  </li>
                )
              })}
              </ul>
              <ShelfEdge edgeRef={shelfOlderEdgeRef} query={olderQuery} testId="series-shelf-older-edge" label="古い回をさらに読み込む" />
            </div>
            <p className="mt-3 shrink-0 text-xs text-muted-foreground">行を押すと、その録画の詳細へ移ります。まとめて操作する場合はシリーズ画面を使います。</p>
          </div>
        </aside>
      )}
      </>
      )}
    </div>
  )
}

/**
 * shelfWatchProgress は棚のサムネイルに重ねる進み線の割合（0〜100）。視聴済みは全幅、
 * 途中まで見た回は保存位置の割合、まだ見ていない回は線を出さない（undefined）。
 */
function shelfWatchProgress(item: Pick<Recording, 'watchedAt' | 'resumePositionMs' | 'durationMs'>): number | undefined {
  if (item.watchedAt !== undefined) return 100
  if (item.resumePositionMs === undefined || item.durationMs <= 0) return undefined
  return Math.max(0, Math.min(100, (item.resumePositionMs / item.durationMs) * 100))
}

/**
 * seriesNextPageSize は「次のエピソード」を探すときに引く件数（API の既定と同じ）。
 *
 * 引き方は `?seriesOf=<id>&order=asc&from=<起点の startAt>` で、返るページは
 * **起点の時刻から始まる昇順の窓**である。起点より後の回はこのページの
 * 先頭側に入るので、通常は 1 ページで足りる。再生できない行が 49 件以上続くと
 * はみ出し、その場合は「次のエピソード」が出ない（`lib/series.ts` の `nextEpisode`）。
 */
const seriesNextPageSize = 50

/**
 * seriesShelfPageSize は棚が 1 回で引く件数（開いている回の前後それぞれ）。
 *
 * 1 クール（12〜13 話）の話数に余裕を持たせた数で、1 クールなら 1 回で全話が入り、
 * 見出しの本数と合計サイズを正確に出せる。
 */
const seriesShelfPageSize = 15

/** ShelfPageParam は棚のキーセットカーソル（`GET /api/recordings` の `before` / `beforeId`）。 */
type ShelfPageParam = { before: string; beforeId: number }

/**
 * shelfPrefetchMargin は番兵を、棚のスクロール領域の縁から手前に何px広げて見るか。
 * 1 行は約 70px なので 3 行分ほど手前から読み始め、縁に着く前に次のページを用意する。
 */
const shelfPrefetchMargin = '210px 0px'

/**
 * useShelfEdgeAutoLoad は棚の縁の番兵が見えたら、その側の次のページを読む。
 *
 * `IntersectionObserver` の root は棚のスクロール領域で、判定は `lib/auto-load.ts` に従う
 * （失敗後はボタンだけ、計測できない環境でも観測しない）。行数が変わるたびに observer を作り直すのは、
 * 読み込み後も番兵が見えたままだと交差の変化が起きず、次のページが読まれなくなるため。
 */
function useShelfEdgeAutoLoad(params: {
  rootRef: RefObject<HTMLElement | null>
  edgeRef: RefObject<HTMLElement | null>
  active: boolean
  rowCount: number
  query: ShelfQueryState
}) {
  const { rootRef, edgeRef, active, rowCount, query } = params
  const stateRef = useRef(query)
  useEffect(() => {
    stateRef.current = query
  })
  const mounted = active && query.hasNextPage
  useEffect(() => {
    if (!mounted || !domLayoutMeasurable()) return
    const root = rootRef.current
    const node = edgeRef.current
    if (!root || !node) return
    const observer = new IntersectionObserver(
      (entries) => {
        const state = stateRef.current
        if (
          shouldAutoLoadNextPage({
            isIntersecting: entries.some((entry) => entry.isIntersecting),
            autoLoadAvailable: true,
            autoLoadFailed: state.isFetchNextPageError,
            hasNextPage: state.hasNextPage,
            isFetchingNextPage: state.isFetchingNextPage,
          })
        ) {
          void state.fetchNextPage()
        }
      },
      { root, rootMargin: shelfPrefetchMargin },
    )
    observer.observe(node)
    return () => observer.disconnect()
  }, [mounted, rowCount, rootRef, edgeRef])
}

/** ShelfQueryState は番兵とボタンが `useInfiniteQuery` の結果から使う部分。 */
type ShelfQueryState = {
  hasNextPage: boolean
  isFetchingNextPage: boolean
  isFetchNextPageError: boolean
  fetchNextPage: () => Promise<unknown>
}

/** ShelfEdge は棚のスクロール領域の縁に置く番兵と、自動読み込みが使えないときのボタン。 */
function ShelfEdge({
  edgeRef,
  query,
  testId,
  label,
}: {
  edgeRef: RefObject<HTMLDivElement | null>
  query: ShelfQueryState
  testId: string
  label: string
}) {
  if (!query.hasNextPage) return null
  const showButton = shouldShowLoadMoreButton({
    hasNextPage: query.hasNextPage,
    autoLoadAvailable: domLayoutMeasurable(),
    autoLoadFailed: query.isFetchNextPageError,
  })
  return (
    // 読み込み中の表示は高さを取らない（絶対配置）。流れの中に置くと、上の縁では表示の出入りだけで
    // 行が動き、`useShelfScroll` の補正（行の追加だけを見る）がずれる。
    // 番兵だけのときは 1px。ボタンを出すときは高さを固定しない（はみ出して隣の行に重なるため）。
    <div ref={edgeRef} data-testid={testId} className={showButton ? 'relative py-1' : 'relative h-px'}>
      {query.isFetchingNextPage && (
        <p className="absolute inset-x-0 top-0 z-10 bg-background/90 py-1 text-center text-xs text-muted-foreground">読み込み中…</p>
      )}
      {showButton && (
        <Button type="button" variant="outline" size="sm" className="w-full" onClick={() => void query.fetchNextPage()}>
          {label}
        </Button>
      )}
    </div>
  )
}

/**
 * useShelfScroll は棚のスクロール位置を 2 つの場面で決める。
 *
 * 1. 開いたとき（両側の 1 ページ目が揃ったとき）、開いている回の行をスクロール領域の中ほどに置く。
 *    最新の回は上に行が無いので、位置は 0 に収まり先頭から表示される。
 * 2. 新しい側のページが上に足されたとき、足した高さの分だけ `scrollTop` を足して見ている行を動かさない。
 *    CSS のスクロールアンカリング（`overflow-anchor`）には任せない。Safari でスクロールアンカリングが
 *    有効になったのは Safari Technology Preview 238 からで、それより前の Safari では効かないため、
 *    どの版でも同じに動く補正を自前で持ち、
 *    領域に `overflow-anchor: none` を掛けて二重に補正されないようにする。
 *
 * 補正は 1 を決める前の効果として宣言する（同じ commit では補正、位置決めの順に走り、位置決めが勝つ）。
 */
function useShelfScroll(params: {
  rootRef: RefObject<HTMLElement | null>
  recordingId: number
  settled: boolean
  rows: Recording[]
}) {
  const { rootRef, recordingId, settled, rows } = params
  const snapshotRef = useRef<{ recordingId: number; settled: boolean; scrollHeight: number; firstId: number | undefined } | null>(null)
  useLayoutEffect(() => {
    const root = rootRef.current
    if (!root) return
    const previous = snapshotRef.current
    const firstId = rows[0]?.id
    if (
      previous !== null &&
      previous.recordingId === recordingId &&
      previous.settled &&
      settled &&
      previous.firstId !== undefined &&
      previous.firstId !== firstId &&
      root.scrollHeight > previous.scrollHeight
    ) {
      root.scrollTop += root.scrollHeight - previous.scrollHeight
    }
    snapshotRef.current = { recordingId, settled, scrollHeight: root.scrollHeight, firstId }
  })
  useLayoutEffect(() => {
    if (!settled) return
    const root = rootRef.current
    const current = root?.querySelector<HTMLElement>('[aria-current="page"]')
    if (!root || !current) return
    // 行の位置は offsetTop（領域が position: relative なので領域の上端が基準）。
    root.scrollTop = Math.max(0, current.offsetTop - (root.clientHeight - current.offsetHeight) / 2)
    // 開いたときだけ置く（依存は回と「揃った」だけ）。行が増えるたびに位置を戻すと、読み進めた位置を奪う。
    // スクロール位置を変えても高さは変わらないので、補正側の記録（snapshotRef）はそのままでよい。
  }, [rootRef, recordingId, settled])
}

type DetailTab = 'programme' | 'versions' | 'record'

/** defaultDetailTab はスマホ（md 未満）では番組、それ以外では版を最初に開く。 */
function defaultDetailTab(): DetailTab {
  return typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(max-width: 767px)').matches
    ? 'programme'
    : 'versions'
}

/**
 * RuleSection は録画のルールを共有 `useListRules` キャッシュから解決し、録画ごとの
 * 個別リクエストを増やさない。一覧に ID が届くまでは `#N` を表示し、届けば名前に
 * 差し替える（`recording-detail.test.tsx`
 * 「ルール一覧が未解決の間は #N を出し、解決後にルール名へ差し替わる」）。
 *
 * ルールを削除すると FK が `recordings.rule_id` を NULL にし、`Recording.ruleId` が
 * 省略されるため、セクションごと消える。ルール名（一覧に無い間は `#N`）を
 * リンクの文言にし、同名のルールがあるときだけ ID を名前に添える。
 */
function RuleSection({ ruleId }: { ruleId: number }) {
  const query = useListRules()
  const rules = unwrap(query.data) ?? []
  const rule = rules.find((r) => r.id === ruleId)
  const disambiguateRule = ruleDisambiguator(rules)
  const disambiguator = rule === undefined ? undefined : disambiguateRule(rule)
  const label =
    rule === undefined
      ? `#${ruleId}`
      : `${rule.name}${disambiguator === undefined ? '' : ` (${disambiguator})`}`

  return (
    <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
      <span>
        ルール「
        <Link
          to="/search"
          search={{ ruleId }}
          className="text-primary underline-offset-2 hover:underline"
        >
          {label}
        </Link>
        」
      </span>
      <Link
        to="/recordings"
        search={{ ruleId }}
        className="text-muted-foreground underline-offset-2 hover:underline"
      >
        このルールの録画で絞る
      </Link>
    </span>
  )
}
