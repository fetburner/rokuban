import {
  useEffect,
  lazy,
  useRef,
  useState,
  type MutableRefObject,
  type RefObject,
} from 'react'

import type { ChapterSpan, RecordingChapterReview, RecordingChaptersSource } from '@/api/generated'
import { Button } from '@/components/ui/button'
import { LazyModuleBoundary } from '@/components/lazy-module-boundary'
import {
  type ChapterBoundaryNavigation,
  type ChapterDetectionRetry,
  type ChapterEditorCommands,
  type ChapterEditorStatus,
} from '@/components/recording-chapter-editor'
import {
  RecordingPlaybackControls,
  type PlaybackAudioOption,
} from '@/components/recording-playback-controls'
import { Pause, Play, SkipBack } from 'lucide-react'
import {
  autoSkipSeekSeconds,
  chapterBoundaryMsToSeekSeconds,
  chapterJumpTarget,
  loadChapterSkip,
  saveChapterSkip,
  skipTarget,
} from '@/lib/chapters'
import { useChapterPlayback } from '@/lib/chapter-playback'
import type {
  LiveAudioChoice,
  LiveDiagnostics,
  StallHandling,
} from '@/lib/live'
import {
  liveAudioTrackIndex,
  liveLeaveURL,
  livePlaylistURL,
} from '@/lib/live'
import {
  applyPlaybackRate,
  loadChapterEditPlaybackRate,
  clearLegacyPlaybackPositions,
  effectivePlaybackRate,
  loadPlaybackRate,
  saveChapterEditPlaybackRate,
  savePlaybackRate,
} from '@/lib/playback-position'
import { useDisplayedFrameSeconds } from '@/lib/use-displayed-frame'
import { usePlayerFrame } from '@/lib/use-player-frame'
import { usePlaybackLeave } from '@/lib/use-playback-leave'
import { formatPlaybackTime } from '@/lib/format'
import { cn } from '@/lib/utils'
import { playbackStrategy, recordingDurationSeconds } from '@/lib/playback-mode'
import type { PlaybackMode } from '@/lib/playback-mode'
import type { LiveRecordingSource } from '@/lib/playback-timeline'
import { createPlaybackSessionKey } from '@/lib/playback-session'
import { useHlsSession } from '@/lib/use-hls-session'
import { usePlaybackPosition } from '@/lib/use-playback-position'
import { usePlaybackRecovery } from '@/lib/use-playback-recovery'
import { LiveErrorMessage } from '@/components/live-error-message'
import { importLazyModule } from '@/lib/lazy-module'

const LazyRecordingChapterEditor = lazy(async () => {
  const module = await importLazyModule(() => import('@/components/recording-chapter-editor'))()
  return { default: module.RecordingChapterEditor }
})

const hlsSubtitleTracks = (video: HTMLVideoElement) =>
  Array.from(video.textTracks).filter((track) => track.kind === 'subtitles')

function mediaSeekableEndSeconds(video: HTMLVideoElement): number | undefined {
  try {
    const seekable = video.seekable
    if (seekable.length > 0) {
      const end = seekable.end(seekable.length - 1)
      if (Number.isFinite(end)) return end
    }
  } catch {
    // Some media implementations throw while the source is being replaced.
  }
  return undefined
}

const playbackAudioOptions: readonly PlaybackAudioOption[] = [
  { value: undefined, label: '標準' },
  { value: 'main', label: '主音声' },
  { value: 'sub', label: '副音声' },
]

type PlaybackAxisState = {
  identity: string
  positionSeconds: number
  previewSeconds: number | null
  hoverSeconds: number | null
}

function patchPlaybackAxisState(
  current: PlaybackAxisState,
  identity: string,
  initialPositionSeconds: number,
  patch: Partial<Omit<PlaybackAxisState, 'identity'>>,
): PlaybackAxisState {
  const base = current.identity === identity
    ? current
    : {
        identity,
        positionSeconds: initialPositionSeconds,
        previewSeconds: null,
        hoverSeconds: null,
      }
  return { ...base, ...patch, identity }
}

function createPlaybackAxisIdentity(
  mode: PlaybackMode,
  site: string,
  networkId: number | undefined,
  serviceId: number | undefined,
  recordingId: number | undefined,
): string {
  return JSON.stringify([mode, site, networkId, serviceId, recordingId])
}

type LivePlayerCommonProps = {
  site: string
  /**
   * live playlist の画質（`live.profiles` の名前）。省略時は
   * streamer の先頭プロファイル（既定）。
   *
   * 再開位置とは独立している。画質切替でも同じ再生位置を引き継ぐ。
   *
   * ライブの切替はセッションを共有したまま playlist URL だけを替える。録画 HLS は
   * 選んだ generation の profile URL を読み直し、現在位置を持ち越す。
   */
  profile?: string
  /**
   * 音声（二重音声の主 / 副）。省略時は標準トラック。
   *
   * **`profile` と違って HLS playlist の URL を変えない。** streamer が live と
   * recording HLS に 3 本の音声レンディションを出すので、切替はプレイヤーが取る
   * トラックを替えるだけで、playlist の取り直しもセッションの作り直しも起きない。
   */
  audio?: LiveAudioChoice
  /** 各モードの画質メニュー。1 件以下ならセレクタを隠す。 */
  availableProfiles?: readonly { name: string; height?: number; label?: string }[]
  onProfileChange?: (profile: string) => void
  onAudioChange?: (audio: LiveAudioChoice | undefined) => void
  /**
   * 最初の読み込みが終わったら再生を始める（ポスターの ▶ や再生元を替えて続きを
   * 見る、など利用者が再生を求めた後に作られるプレイヤー用）。最初のセッションにだけ効き、
   * その後の画質切替では利用者が止めた状態を保つ。
   */
  autoPlay?: boolean
  /** 詳細ページで再生元の種類が変わっても残る、共有の全画面コンテナ。 */
  fullscreenContainerRef?: RefObject<HTMLElement | null>
  className?: string
  /**
   * onDiagnostics は遅延・バッファの計器の値を 1 秒ごとに
   * 呼び出し側へ渡す。表示位置は ON AIR バッジと同じ情報欄（`pages/live.tsx`）
   * なので、値そのものは `LivePlayer` の内部に閉じず親へ渡す。
   *
   * 再生の停止・張り直し・アンマウントでは、その時点のコールバックへ `null` を渡す
   * （`live-player.test.tsx`「再生の張り直しとアンマウントでは、その時点の onDiagnostics に null を届ける」）。
   * コールバックを外す commit の cleanup で `null` が届くとは限らないので、外す側が手元の値を自分で捨てる。
   */
  onDiagnostics?: (diagnostics: LiveDiagnostics | null) => void
  /**
   * onStalled は「このプロファイルでは映像が `liveStallTimeoutMs` 進まなかった」を
   * 呼び出し側へ伝える。**`true` を返したら「呼び出し側が
   * 引き取った」**と見なし、`LivePlayer` はエラー表示に落ちない。
   *
   * **下げるかどうかを決めるのは呼び出し側である**（`pages/live.tsx`）。画質の
   * 一覧と明示選択（`?profile=`）を持っているのがあちらで、こちらは
   * 「進んでいない」という観測しか持たない --- ここでプロファイルを選ぶと、
   * `LivePlayer` が URL の意味（明示選択かどうか）を知ることになる。
   *
   * **`live.captions: true` のデプロイでは呼ばない**（probe が読んだ本文が
   * 全プロファイルを束ねた master かどうかで判断する。`lib/live.ts` の `bundlesProfiles`）。
   * そのとき `?profile=` は何も選ばないので、呼んでも嘘の「下げました」になる。
   *
   * **`'wait'` は「今は判断できない」**（呼び出し側の画質一覧がまだ届いていない）。
   * この再生では下げない、という `false` と同じ扱いにすると、一覧が遅れて届いた
   * 場合に**その再生では二度と試さない**（hls.js 経路の観測は一度判定すると
   * 止まる）ので、`'wait'` のときだけ観測を初期化して次の刻みで再判定する。
   */
  onStalled?: () => StallHandling
}

type RecordingPlaybackProps = {
  /** recordings.id。録画 HLS の録画。 */
  recordingId: number
  /** true のあいだ、チャプター編集用の再生速度で再生する。 */
  chapterEditing?: boolean
  /** 録画先頭からの現在位置（秒）。再生元を選び直すとき親が持ち越す。 */
  onRecordingPositionChange?: (seconds: number) => void
  /**
   * 再生元がエラーを返した。位置は、この録画で再生を始めたか、シーク（利用者の操作・
   * チャプター移動・自動スキップ）で位置を移した後だけ渡す。それ以外は undefined
   * （0 秒を「明示の位置」として渡さない）。true なら親が切替を引き受けた（世代の一時 gap を
   * 含む。エラー表示に落ちず、次の URL まで位置と再生意図を保持する）。
   */
  onRecordingPlaybackError?: (
    recordingPositionSeconds: number | undefined,
    wasPlaying: boolean,
    allowSameSourceRetry?: boolean,
  ) => boolean | Promise<boolean>
  recordingDurationMs: number
  chapters?: ChapterSpan[]
  /** 録画 HLS のチャプター状態と編集操作。 */
  chapterSource?: RecordingChaptersSource
  chapterVersion?: string
  chapterReview?: RecordingChapterReview | 'error'
  chapterRetry?: ChapterDetectionRetry
  chapterDetectionPending?: boolean
  onEnterChapterEditing?: () => void
  chapterEditorCommandsRef?: MutableRefObject<ChapterEditorCommands | null>
  onChapterEditorStatusChange?: (status: ChapterEditorStatus) => void
  onSaveChapters?: (spans: ChapterSpan[], version: string) => Promise<unknown>
  onResetChapters?: () => Promise<unknown> | void
  chapterSavePending?: boolean
  watched?: boolean
  watchedPending?: boolean
  onPutWatched?: () => void
  onDeleteWatched?: () => void
  onWatched?: () => void
}

type RecordingHLSProps = {
  /** recordings.hlsPlayback の選択中プロファイルが返した master playlist URL。 */
  recordingHlsUrl: string
  /** 初回再生位置。profile 切替後は現在の currentTime を優先する。 */
  recordingHlsStartSeconds: number
  /** `Recording.media.seekTilesUrl`。シークタイルの URL をここから組み立てない。 */
  recordingSeekTilesUrl: string
  /** 録画中は視聴済み操作を出さない。 */
  showWatched?: boolean
  /**
   * ライブ画面が録画 HLS を再生しているときだけ渡す。軸が番組基準（左端が番組開始）になり、
   * 軸上の位置は録画ファイル先頭の位置（headSeconds）に media の秒を足したものになる。
   */
  liveRecording?: LiveRecordingSource
  /**
   * ライブ画面から録画 HLS へ切り替えているときに、ライブへ戻る操作を出す。渡すと軸の
   * ライブ位置の印が「ライブへ戻る」になり、操作バーに「● 録画から再生中」を出す。
   * 録画詳細は渡さないので、どちらも出ない。
   */
  onReturnLive?: () => void
}

type LivePlayerProps =
  | (LivePlayerCommonProps & {
      mode: 'live'
      /** SI の networkId。mirakc 合成 service id の組み立てに使う。 */
      networkId: number
      /** SI の serviceId。パスに載る前に networkId と合成する。 */
      serviceId: number
      liveProgram?: {
        startAt: string
        endAt: string
        nowMs: number
        recordingId?: number
        recordingStartedAt?: string
      }
      onLiveProgramSeek?: (programSeconds: number) => void
      onStartOver?: () => void
      onReturnLive?: never
      liveRecording?: never
      liveDiagnostics?: string
      liveNotice?: string
      recordingId?: never
      recordingHlsUrl?: never
      recordingHlsStartSeconds?: never
      recordingSeekTilesUrl?: never
      recordingDurationMs?: never
      onRecordingPositionChange?: never
      onRecordingPlaybackError?: never
      chapterEditing?: never
      chapters?: never
      chapterSource?: never
      chapterVersion?: never
      chapterReview?: never
      chapterRetry?: never
      chapterDetectionPending?: never
      onEnterChapterEditing?: never
      chapterEditorCommandsRef?: never
      onChapterEditorStatusChange?: never
      onSaveChapters?: never
      onResetChapters?: never
      chapterSavePending?: never
      watched?: never
      watchedPending?: never
      showWatched?: never
      onPutWatched?: never
      onDeleteWatched?: never
      onWatched?: never
    })
  | (LivePlayerCommonProps & RecordingPlaybackProps & RecordingHLSProps & {
      mode: 'recording-hls'
      networkId?: never
      serviceId?: never
      liveProgram?: never
      onLiveProgramSeek?: never
      onStartOver?: never
      liveDiagnostics?: never
      liveNotice?: never
    })

/**
 * LivePlayer はライブ視聴の HLS プレイリストを再生する。
 *
 * 再生に先立ち `probeLivePlaylist` で 1 回プレイリストを取得し、成功したときだけ
 * hls.js に URL を渡す（hls.js のエラーイベントは HTTP ステータス・本文を運ばない
 * ため、事前確認でしか区別できない）。ライブラリは動的 import にして、再生画面以外の
 * 初期バンドルに含めない。
 *
 * チャンネル切り替えは呼び出し側が `serviceId` を変えて渡す（`key` での再マウントを
 * 前提にしない --- effect の cleanup で確実に破棄する）。破棄すると即座にセグメント
 * 要求が止まり、あわせて**離脱のヒント**を送る（下の effect）。ヒントはセッションを
 * 止めるのではなく idle 期限を短い猶予まで詰めるだけなので、同じチャンネルを見て
 * いる別の視聴者がいれば何も起きない（`lib/live.ts` の `sendPlaybackLeaveHint`）。
 */
export function LivePlayer(props: LivePlayerProps) {
  const {
    mode,
    onLiveProgramSeek,
    onStartOver,
    onReturnLive,
    liveDiagnostics,
    liveNotice,
    site,
    networkId,
    serviceId,
    recordingId,
    fullscreenContainerRef,
    profile,
    audio,
    autoPlay = false,
    onRecordingPositionChange,
    onRecordingPlaybackError,
    className,
    onDiagnostics,
    onStalled,
    recordingDurationMs,
    chapters,
    chapterSource = 'auto',
    chapterVersion,
    chapterReview,
    chapterRetry,
    chapterDetectionPending = false,
    chapterEditing = false,
    onEnterChapterEditing,
    chapterEditorCommandsRef,
    onChapterEditorStatusChange,
    onSaveChapters,
    onResetChapters,
    chapterSavePending = false,
    availableProfiles,
    onProfileChange,
    onAudioChange,
    watched = false,
    watchedPending = false,
    onPutWatched,
    onDeleteWatched,
    onWatched,
    recordingHlsUrl,
    recordingHlsStartSeconds,
    recordingSeekTilesUrl,
    showWatched: recordingHlsShowWatched,
  } = props
  const isRecordingHLS = mode === 'recording-hls'
  const isLive = mode === 'live'
  const recordingDuration = recordingDurationSeconds(recordingDurationMs)
  const strategy = playbackStrategy(props)
  const videoRef = useRef<HTMLVideoElement>(null)
  const frameRef = useRef<HTMLDivElement>(null)
  const isRecordingScrubbingRef = useRef(false)
  const initialRecordingPositionSeconds = recordingHlsStartSeconds ?? 0
  usePlaybackLeave(mode === 'live' ? liveLeaveURL(site, props.networkId, props.serviceId) : null)
  const [manualRetryGeneration, setManualRetryGeneration] = useState(0)
  const [playbackRate, setPlaybackRate] = useState(loadPlaybackRate)
  const [chapterEditPlaybackRate, setChapterEditPlaybackRate] = useState(loadChapterEditPlaybackRate)
  const activePlaybackRate = chapterEditing ? chapterEditPlaybackRate : playbackRate
  const saveActivePlaybackRate = chapterEditing ? saveChapterEditPlaybackRate : savePlaybackRate
  const setActivePlaybackRate = chapterEditing ? setChapterEditPlaybackRate : setPlaybackRate
  const playbackRateRef = useRef(playbackRate)
  const saveActivePlaybackRateRef = useRef(saveActivePlaybackRate)
  const setActivePlaybackRateRef = useRef(setActivePlaybackRate)
  const [recordingHLSProfileOverrideState, setRecordingHLSProfileOverrideState] = useState<{
    recordingId: number | undefined
    value: string | undefined
  }>({ recordingId, value: undefined })
  const recordingHLSProfileOverride = recordingHLSProfileOverrideState.recordingId === recordingId
    ? recordingHLSProfileOverrideState.value
    : undefined
  const [recordingHLSAudioOverrideState, setRecordingHLSAudioOverrideState] = useState<{
    recordingId: number | undefined
    set: boolean
    value: LiveAudioChoice | undefined
  }>({ recordingId, set: false, value: undefined })
  const recordingHLSAudioOverride = recordingHLSAudioOverrideState.recordingId === recordingId
    ? recordingHLSAudioOverrideState
    : { recordingId, set: false, value: undefined }
  const [liveAudioOverrideState, setLiveAudioOverrideState] = useState<{
    set: boolean
    value: LiveAudioChoice | undefined
  }>({ set: false, value: undefined })
  const playbackProfile = isRecordingHLS
    ? onProfileChange ? profile : recordingHLSProfileOverride ?? profile
    : profile
  const sessionUrl = mode === 'recording-hls'
    ? recordingHlsUrl ?? ''
    : livePlaylistURL(site, props.networkId, props.serviceId, playbackProfile)
  const sessionKey = createPlaybackSessionKey({
    mode,
    site,
    networkId,
    serviceId,
    recordingId,
    sourceUrl: sessionUrl,
    retryGeneration: manualRetryGeneration,
    startPositionSeconds: isRecordingHLS ? initialRecordingPositionSeconds : undefined,
  })
  const position = usePlaybackPosition({ onWatched })
  const recovery = usePlaybackRecovery({ autoPlay, onStalled, onRecordingPlaybackError })
  const displayedFrameVideoKey = `${recordingId}:${playbackProfile ?? ''}`
  const getDisplayedFrameSeconds = useDisplayedFrameSeconds(
    videoRef,
    chapterEditing && isRecordingHLS,
    displayedFrameVideoKey,
  )
  const [editorSelected, setEditorSelected] = useState<number | null>(null)
  const [editorBoundaryNavigation, setEditorBoundaryNavigation] = useState<ChapterBoundaryNavigation>({})
  const localChapterEditorCommandsRef = useRef<ChapterEditorCommands | null>(null)
  const resolvedChapterEditorCommandsRef = chapterEditorCommandsRef ?? localChapterEditorCommandsRef
  const playbackAudio = isRecordingHLS && !onAudioChange && recordingHLSAudioOverride.set
    ? recordingHLSAudioOverride.value
    : isLive && !onAudioChange && liveAudioOverrideState.set
      ? liveAudioOverrideState.value
      : audio
  const [playbackAxisState, setPlaybackAxisState] = useState<PlaybackAxisState>({
    identity: '',
    positionSeconds: 0,
    previewSeconds: null,
    hoverSeconds: null,
  })
  const playbackAxisIdentity = createPlaybackAxisIdentity(
    mode,
    site,
    networkId,
    serviceId,
    recordingId,
  )
  const hasCurrentPlaybackAxisState = playbackAxisState.identity === playbackAxisIdentity
  const playbackHoverSeconds = hasCurrentPlaybackAxisState ? playbackAxisState.hoverSeconds : null
  const playbackAxis = strategy.axis(playbackHoverSeconds)
  const liveTimelineBar = playbackAxis?.kind === 'live-program' ? playbackAxis : undefined
  const liveRecordingAxis = playbackAxis?.kind === 'live-recording' ? playbackAxis : undefined
  const axisHeadSeconds = liveRecordingAxis?.headSeconds ?? 0
  const axisHeadSecondsRef = useRef(axisHeadSeconds)
  useEffect(() => {
    axisHeadSecondsRef.current = axisHeadSeconds
  }, [axisHeadSeconds])
  const initialAxisPositionSeconds = axisHeadSeconds + initialRecordingPositionSeconds
  const playbackAxisForRender: PlaybackAxisState = hasCurrentPlaybackAxisState
    ? playbackAxisState
    : {
        identity: playbackAxisIdentity,
        positionSeconds: initialAxisPositionSeconds,
        previewSeconds: null,
        hoverSeconds: null,
      }
  if (!hasCurrentPlaybackAxisState) setPlaybackAxisState(playbackAxisForRender)
  const updatePlaybackAxisState = (patch: Partial<Omit<PlaybackAxisState, 'identity'>>) => {
    setPlaybackAxisState((current) => patchPlaybackAxisState(
      current,
      playbackAxisIdentity,
      initialAxisPositionSeconds,
      patch,
    ))
  }
  const [recordingTilesAvailable, setRecordingTilesAvailable] = useState(false)
  const chapterPlayback = useChapterPlayback({
    videoRef,
    seekToSeconds: (seconds) => seekRecording(seconds),
    seekToBoundary: (boundaryMs) => seekToRecordingBoundary(boundaryMs),
    onFinish: () => recovery.clearResumePending(sessionKey),
    onSelectBoundary: () => recovery.clearResumePending(sessionKey),
  })
  const clearChapterPlayback = chapterPlayback.clear
  const pendingBoundarySeekMsRef = useRef<number | null>(null)
  const [recordingSubtitlesEnabled, setRecordingSubtitlesEnabled] = useState(isRecordingHLS)
  const [chapterSkipEnabled, setChapterSkipEnabled] = useState(loadChapterSkip)
  const chapterEditorStatusChange = onChapterEditorStatusChange ?? (() => {})
  const previousRecordingSecondsRef = useRef(0)
  const saveCurrentPosition = (video: HTMLVideoElement, keepalive = false) => {
    position.saveCurrentPosition(sessionKey, video, recordingDuration, keepalive)
  }

  const editorOpen =
    isRecordingHLS && chapterEditing && chapterVersion !== undefined &&
    onSaveChapters !== undefined && onResetChapters !== undefined

  // Shared frame behavior lives here. The playback source supplies its own seek semantics and
  // HLS subtitle-track classification; live has no recording seek callbacks.
  const frame = usePlayerFrame(videoRef, frameRef, undefined, {
    fullscreenContainerRef,
    suppressArrowSeek: editorOpen,
    // commitRecordingSeek は後方の const。usePlayerFrame がコールバックを ref に入れ直し、
    // キー押下（render 後）にだけ呼ぶので、宣言前でも TDZ にならない。
    onSeekBy: strategy.recording
      ? (seconds) => {
          const video = videoRef.current
          if (!video) return
          commitRecordingSeek(axisHeadSeconds + video.currentTime + seconds)
        }
      : undefined,
    onSeekToFraction: isRecordingHLS && !liveRecordingAxis && recordingDuration > 0
      ? (fraction) => {
          seekRecording(recordingDuration * fraction)
          return true
        }
      : undefined,
    onSavePosition: isRecordingHLS ? saveCurrentPosition : undefined,
    savePositionKey: `${mode}:${recordingId}`,
    getSubtitleTracks: hlsSubtitleTracks,
    subtitleState: recordingSubtitlesEnabled,
  })
  const { setMediaPlaying } = frame

  useEffect(() => {
    clearChapterPlayback()
  }, [
    mode,
    recordingId,
    // `profile` は依存に含めない。画質切替で復元をやり直すと保存位置まで巻き戻る。
    // セッション間の位置は `usePlaybackPosition` が録画 ID ごとに持ち越す。
    site,
    networkId,
    serviceId,
    isRecordingHLS,
    clearChapterPlayback,
  ])

  useEffect(() => {
    clearLegacyPlaybackPositions()
  }, [])

  useEffect(() => {
    playbackRateRef.current = activePlaybackRate
    saveActivePlaybackRateRef.current = saveActivePlaybackRate
    setActivePlaybackRateRef.current = setActivePlaybackRate
  }, [activePlaybackRate, chapterEditing, saveActivePlaybackRate, setActivePlaybackRate])

  useEffect(() => {
    const video = videoRef.current
    if (!video) return
    const rate = effectivePlaybackRate(activePlaybackRate, isRecordingHLS)
    const appliedRate = applyPlaybackRate(video, rate, saveActivePlaybackRate)
    if (isRecordingHLS && appliedRate !== activePlaybackRate) {
      playbackRateRef.current = appliedRate
      setActivePlaybackRate(appliedRate)
    }
  }, [activePlaybackRate, chapterEditing, isRecordingHLS, saveActivePlaybackRate, setActivePlaybackRate, videoRef])

  const hlsSession = useHlsSession({
    sessionKey,
    mode,
    url: sessionUrl,
    recordingId,
    videoRef,
    position,
    recovery,
    classifyLoadError: strategy.classifyLoadError,
    errorMessages: strategy.errorMessages,
    audioTrackIndex: liveAudioTrackIndex(playbackAudio),
    onDiagnostics,
    onSessionStart: (key) => {
      const positionSession = position.beginSession({
        key,
        mode,
        site,
        recordingId,
        initialSeconds: initialRecordingPositionSeconds,
      })
      const restored = recovery.beginSession({ key, mode, recordingId })
      if (isRecordingHLS && !restored.resumePending) setMediaPlaying(false)
      return {
        positionSession,
        resumePlayback: restored.resumePending,
        preservedSubtitles: restored.preservedSubtitles,
      }
    },
    onSessionEnd: (session, video) => {
      const recordingRecovery = recovery.finishSession(session.positionSession.key, video)
      position.finishSession(session.positionSession, video, recordingRecovery)
    },
    onPositionSettled: (seconds) => {
      updatePlaybackAxisState({ positionSeconds: axisHeadSeconds + seconds })
    },
    setMediaPlaying,
  })
  const { error, loading, setSubtitleDisplay } = hlsSession

  const currentAxisSeconds = liveTimelineBar?.liveEdgeSeconds ??
    playbackAxisForRender.previewSeconds ?? playbackAxisForRender.positionSeconds
  const recordingPlayedFraction = recordingDuration > 0
    ? Math.max(0, Math.min(1, (playbackAxisForRender.positionSeconds - axisHeadSeconds) / recordingDuration))
    : 0
  // ドラッグ中・キー操作中だけ位置のプレビューでつまみと時刻を動かす。マウスのホバーは吹き出しだけ。
  const playbackDurationSeconds = liveTimelineBar?.plannedEndSeconds ?? playbackAxis?.maxSeconds ?? 0
  const updateRecordingPosition = (video: HTMLVideoElement) => {
    if (mode === 'live') return
    if (!position.canReportPosition(sessionKey)) return
    const seconds = video.currentTime
    if (isRecordingHLS) previousRecordingSecondsRef.current = seconds
    updatePlaybackAxisState({ positionSeconds: axisHeadSeconds + seconds })
    onRecordingPositionChange?.(video.currentTime)
  }
  const isSelectableLiveProgramPoint = (seconds: number | null): seconds is number => {
    const range = liveTimelineBar?.selectableRange
    return seconds !== null && range !== undefined && range !== null &&
      seconds >= range.startSeconds && seconds <= range.endSeconds
  }
  const commitLiveProgramSeek = (seconds: number) => {
    if (!isSelectableLiveProgramPoint(seconds)) return
    updatePlaybackAxisState({ hoverSeconds: null })
    onLiveProgramSeek?.(seconds)
  }
  /** seekRecording は軸上の秒を録画先頭からの秒へ直し、HLS の seekable 範囲へ丸めて移る。 */
  const seekRecording = (seconds: number) => {
    const video = videoRef.current
    const playlistEndSeconds = video ? mediaSeekableEndSeconds(video) : undefined
    if (playlistEndSeconds === undefined) return
    const target = strategy.recording?.seekTarget(seconds, playlistEndSeconds)
    if (target === undefined) return
    pendingBoundarySeekMsRef.current = null
    previousRecordingSecondsRef.current = target
    if (!video) return
    video.currentTime = target
    position.confirmRecordingPosition(sessionKey)
    updatePlaybackAxisState({ positionSeconds: axisHeadSeconds + target })
  }
  /** commitRecordingSeek はシークバー・キー操作の確定。位置のプレビューを消してから移る。 */
  const commitRecordingSeek = (seconds: number) => {
    updatePlaybackAxisState({ previewSeconds: null })
    seekRecording(seconds)
  }
  const seekToRecordingBoundary = (boundaryMs: number) => {
    const media = videoRef.current
    if (!media) return
    if (media.seeking) {
      pendingBoundarySeekMsRef.current = boundaryMs
      return
    }
    pendingBoundarySeekMsRef.current = null
    seekRecording(chapterBoundaryMsToSeekSeconds(boundaryMs))
  }
  const jumpRecordingChapter = (direction: 'next' | 'prev') => {
    const target = chapterJumpTarget(chapters ?? [], playbackAxisForRender.positionSeconds, direction)
    if (target !== undefined) seekRecording(chapterBoundaryMsToSeekSeconds(Math.round(target * 1000)))
  }
  // 再開位置は録画時間軸で API に保存する。`profile` は映像品質の選択だけに使う。
  const video = (
    <video
      ref={videoRef}
      controls={false}
      playsInline
      aria-label={isRecordingHLS ? '録画映像' : undefined}
      {...frame.video}
      className={cn(
        'absolute inset-0 size-full rounded object-contain',
        (loading || error) && 'invisible',
      )}
      onLoadedMetadata={(event) => {
        frame.onVolumeChange(event.currentTarget)
        // 録画 HLS は保存位置へ戻す前の位置を報告しない（再試行の上限が効かなくなる）。
        if (isRecordingHLS) {
          updateRecordingPosition(event.currentTarget)
        }
      }}
      onSeeked={(event) => {
        saveCurrentPosition(event.currentTarget)
        updateRecordingPosition(event.currentTarget)
        const pendingBoundaryMs = pendingBoundarySeekMsRef.current
        if (pendingBoundaryMs !== null) seekToRecordingBoundary(pendingBoundaryMs)
      }}
      onSeeking={(event) => {
        if (!isRecordingHLS) return
        // seeking → timeupdate → seeked の順に来る環境では、保存位置からの再開が
        // cut 区間の途中でも timeupdate が「0 秒から区間へ入った」と誤認しないよう
        // seek 開始時に直前位置を更新する。
        previousRecordingSecondsRef.current = event.currentTarget.currentTime
      }}
      onTimeUpdate={(event) => {
        if (mode === 'live' || position.isResumePending(sessionKey)) return
        const media = event.currentTarget
        const previousSeconds = previousRecordingSecondsRef.current
        updateRecordingPosition(media)
        if (!isRecordingHLS) return
        chapterPlayback.stopIfReached(media)
        if (chapterSkipEnabled && !chapterEditing && !isRecordingScrubbingRef.current && !media.paused) {
          const target = skipTarget(
            chapters ?? [],
            previousSeconds,
            media.currentTime,
            recordingDuration,
          )
          if (target !== undefined) {
            seekRecording(autoSkipSeekSeconds(target, recordingDuration))
            return
          }
        }
        // EVENT duration is only the current conversion edge. Auto-watch is valid
        // only after ENDLIST or `ended` finalizes the VOD.
        const finalLength = recordingDuration || media.duration
        if (
          position.isFinalized(sessionKey) &&
          finalLength > 0 &&
          media.currentTime >= finalLength * 0.9
        ) saveCurrentPosition(media)
      }}
      onPlaying={(event) => {
        position.markPlaybackStarted(sessionKey)
        if (isRecordingHLS) chapterPlayback.rescheduleStop(event.currentTarget)
      }}
      onPlay={() => frame.onPlay()}
      onPause={(event) => {
        saveCurrentPosition(event.currentTarget)
        frame.onPause()
      }}
      onVolumeChange={(event) => frame.onVolumeChange(event.currentTarget)}
      onEnded={(event) => {
        if (!isRecordingHLS || !recordingHlsShowWatched) return
        chapterPlayback.finishIfActive(event.currentTarget)
        // ended は ENDLIST 済みの終端でだけ発火する前提で位置を消す。
        position.markFinalized(sessionKey)
        saveCurrentPosition(event.currentTarget)
      }}
      onRateChange={(event) => {
        if (!isRecordingHLS) return
        const rate = event.currentTarget.playbackRate
        playbackRateRef.current = rate
        setActivePlaybackRateRef.current(rate)
        saveActivePlaybackRateRef.current(rate)
        chapterPlayback.rescheduleStop(event.currentTarget)
      }}
    />
  )

  const playerOverlay = (
    <>
      {loading && !error && (
        <div
          role="status"
          className="absolute inset-0 flex items-center justify-center text-sm text-muted-foreground"
        >
          読み込み中…
        </div>
      )}
      {error && (
        // 録画 HLS では操作の幕（z-10）より上に出す。幕の下だと 400px で「再読み込み」を押せない。
        <div
          className={cn(
            'absolute inset-0 flex flex-col items-center justify-center gap-2 px-4 text-center',
            isRecordingHLS && 'z-20 bg-black',
          )}
        >
          <LiveErrorMessage error={error} errorMessages={strategy.errorMessages} />
          <button
            type="button"
            onClick={() => {
              setManualRetryGeneration((generation) => generation + 1)
            }}
            className={cn(
              'rounded-md border px-3 py-1.5 text-sm transition-colors',
              // 録画 HLS は黒い枠の上に出すので、テーマに依らず映像の上の配色にする。
              isRecordingHLS
                ? 'border-white/40 text-white hover:bg-white/15'
                : 'border-border text-foreground hover:bg-muted',
            )}
          >
            再読み込み
          </button>
        </div>
      )}
    </>
  )

  const menuProfile = playbackProfile ?? availableProfiles?.[0]?.name ?? ''
  const profileOptions = availableProfiles?.map(({ name, height, label }) => ({
    name,
    label: label ?? (height !== undefined && height > 0 ? `${name}（${height}p）` : name),
  }))
  const toolbarSlot = isLive ? (
    <>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className="size-8 shrink-0 text-white hover:bg-white/15 hover:text-white"
        aria-label={frame.controls.isPlaying ? '一時停止' : '再生'}
        onClick={frame.controls.onTogglePlay}
      >
        {frame.controls.isPlaying ? <Pause className="size-4" /> : <Play className="size-4" />}
      </Button>
      {liveTimelineBar?.canStartOver && onStartOver && (
        <Button
          type="button"
          variant="ghost"
          size="icon"
          data-testid="live-start-over"
          aria-label="最初から"
          className="size-10 shrink-0 rounded-full bg-white/15 p-0 text-white hover:bg-white/20 md:h-8 md:w-auto md:px-3"
          onClick={onStartOver}
        >
          <SkipBack className="size-4" aria-hidden />
          <span className="hidden md:inline">最初から</span>
        </Button>
      )}
      <span data-testid="live-source-label" className="shrink-0 rounded bg-red-600 px-2 py-1 text-xs font-medium text-white">
        ● ライブ
      </span>
      {liveDiagnostics && (
        <span data-testid="live-diagnostics" className="hidden shrink-0 whitespace-nowrap text-xs text-white/80 md:inline">
          {liveDiagnostics}
        </span>
      )}
    </>
  ) : onReturnLive ? (
    <span data-testid="live-recording-source-label" className="shrink-0 rounded bg-white/15 px-2 py-1 text-xs font-medium text-white">
      ● 録画から再生中
    </span>
  ) : undefined
  const playbackControls = (
    <RecordingPlaybackControls
      recordingId={recordingId}
      seekTilesUrl={recordingSeekTilesUrl}
      profile={menuProfile}
      encodedAssets={[]}
      timeline={playbackAxis}
      className={className}
      liveNotice={isLive ? liveNotice : undefined}
      liveEdgeAction={liveRecordingAxis && onReturnLive ? {
        label: 'ライブへ戻る',
        title: `ライブ ${formatPlaybackTime(liveRecordingAxis.recordedEndSeconds, false)}（押すとライブへ戻る）`,
      } : undefined}
      toolbarSlot={toolbarSlot}
      showCenterControls={!isLive}
      mobileActionsPlacement={isLive ? 'row' : 'overlay'}
      settingsLabel={isLive ? 'ライブ設定' : '再生設定'}
      canChangePlaybackRate={!isLive}
      profileOptions={profileOptions}
      audioOptions={playbackAudioOptions}
      audioChoice={playbackAudio}
      onSelectAudio={(choice) => {
        if (onAudioChange) onAudioChange(choice)
        else if (isLive) setLiveAudioOverrideState({ set: true, value: choice })
        else if (isRecordingHLS) setRecordingHLSAudioOverrideState({ recordingId, set: true, value: choice })
      }}
      {...frame.controls}
      video={<>{video}{playerOverlay}</>}
      currentSeconds={currentAxisSeconds}
      durationSeconds={playbackDurationSeconds}
      playedFraction={recordingPlayedFraction}
      chapters={chapterEditing ? [] : (chapters ?? [])}
      playingCut={false}
      chapterEditing={chapterEditing}
      canEditChapters={
        isRecordingHLS && !chapterEditing && !chapterDetectionPending && chapterVersion !== undefined &&
        onSaveChapters !== undefined && onResetChapters !== undefined
      }
      onEnterChapterEditing={onEnterChapterEditing}
      onPreviousBoundary={editorOpen ? editorBoundaryNavigation.previous : undefined}
      onNextBoundary={editorOpen ? editorBoundaryNavigation.next : undefined}
      onPlayAround={editorSelected === null ? undefined : () => chapterPlayback.playAround(Math.round(editorSelected * 1000))}
      onPlayToBoundary={editorSelected === null ? undefined : () => chapterPlayback.playAround(Math.round(editorSelected * 1000), 'to')}
      onPlayFromBoundary={editorSelected === null ? undefined : () => chapterPlayback.playAround(Math.round(editorSelected * 1000), 'from')}
      seekTilesEnabled={isRecordingHLS}
      requestSeekTilesOnMount={chapterEditing && isRecordingHLS}
      commitLastDisplayedPreview={isRecordingHLS}
      onTileImageLoad={() => setRecordingTilesAvailable(true)}
      onTileImageError={() => {
        setRecordingTilesAvailable(false)
      }}
      onScrubPreview={(seconds) => {
        updatePlaybackAxisState({ previewSeconds: seconds })
      }}
      onTimelineHoverChange={(seconds) => {
        updatePlaybackAxisState({ hoverSeconds: seconds })
      }}
      onScrubbingChange={(scrubbing) => {
        if (isRecordingHLS) isRecordingScrubbingRef.current = scrubbing
      }}
      onSeek={(seconds) => {
        if (isLive) {
          commitLiveProgramSeek(seconds)
        } else {
          commitRecordingSeek(seconds)
        }
      }}
      onLiveEdgeSeek={liveRecordingAxis ? onReturnLive ?? (() => commitRecordingSeek(liveRecordingAxis.liveEdgeSeconds)) : undefined}
      deferKeyboardSeek
      onSeekPreview={(seconds) => {
        if (isLive) {
          updatePlaybackAxisState({ hoverSeconds: isSelectableLiveProgramPoint(seconds) ? seconds : null })
        } else updatePlaybackAxisState({ previewSeconds: seconds })
      }}
      onSelectProfile={(nextProfile) => {
        if (onProfileChange) onProfileChange(nextProfile)
        else if (isRecordingHLS) setRecordingHLSProfileOverrideState({ recordingId, value: nextProfile })
      }}
      onPreviousChapter={() => jumpRecordingChapter('prev')}
      onNextChapter={() => jumpRecordingChapter('next')}
      playbackRate={activePlaybackRate}
      subtitlesEnabled={recordingSubtitlesEnabled}
      skipEnabled={chapterSkipEnabled}
      showWatched={isRecordingHLS && recordingHlsShowWatched === true}
      watched={watched}
      watchedPending={watchedPending}
      onPutWatched={onPutWatched}
      onDeleteWatched={onDeleteWatched}
      onRateChange={(rate) => {
        const media = videoRef.current
        if (!media) return
        const applied = applyPlaybackRate(media, rate, saveActivePlaybackRate)
        playbackRateRef.current = applied
        setActivePlaybackRate(applied)
        saveActivePlaybackRate(applied)
      }}
      onToggleSubtitles={() => {
        const enabled = !recordingSubtitlesEnabled
        setSubtitleDisplay(enabled)
        setRecordingSubtitlesEnabled(enabled)
      }}
      onToggleSkip={(enabled) => {
        setChapterSkipEnabled(enabled)
        saveChapterSkip(enabled)
      }}
    />
  )
  // 元 HLS の編集では保存時刻は録画先頭からの ms、編集画面の終端も recordingDurationMs
  // に固定する。変換中に <video>.duration が伸びても、既存境界や編集可能範囲は動かない。
  // controls と video は常に同じ木の位置に置き、編集開始で HLS セッションを張り直さない。
  return (
    <section
      className={editorOpen ? 'min-w-0' : 'contents'}
      aria-label={editorOpen ? 'チャプターを直す' : '再生'}
    >
      <div
        data-testid={editorOpen ? 'chapter-edit-layout' : undefined}
        className={editorOpen
          ? 'grid h-[calc(100dvh-var(--page-header-height,72px)-var(--sticky-banners-height,0px)-var(--bottom-nav-height,0px)-1rem)] min-h-0 grid-cols-1 grid-rows-[auto_auto_minmax(0,1fr)] gap-3 overflow-hidden md:h-auto md:grid-cols-[minmax(0,1.65fr)_minmax(20rem,0.9fr)] md:grid-rows-[auto_auto] md:overflow-visible'
          : 'contents'}
      >
        <div
          data-testid={editorOpen ? 'chapter-edit-player' : undefined}
          className={editorOpen ? 'min-w-0 md:col-start-1 md:row-start-1' : 'contents'}
        >
          {playbackControls}
        </div>
        {isRecordingHLS && editorOpen && (
          <LazyModuleBoundary
            loading={<div role="status" aria-label="チャプター編集を読み込み中" className="min-w-0 md:col-start-2 md:row-span-2" />}
            failureMessage="チャプター編集を読み込めませんでした"
          >
            <LazyRecordingChapterEditor
              key={recordingId}
              spans={chapters ?? []}
              version={chapterVersion}
              chapterReview={chapterReview}
              chapterRetry={chapterRetry}
              detectionPending={false}
              source={chapterSource}
              seekTilesUrl={recordingSeekTilesUrl ?? ''}
              currentSeconds={currentAxisSeconds}
              getCurrentSeconds={() => videoRef.current ? axisHeadSeconds + videoRef.current.currentTime : currentAxisSeconds}
              getDisplayedFrameSeconds={getDisplayedFrameSeconds}
              isPlaying={frame.mediaPlaying}
              durationSeconds={recordingDuration}
              tilesAvailable={recordingTilesAvailable}
              jumpTo={seekRecording}
              onBoundaryAction={chapterPlayback.selectBoundary}
              onSelectedBoundaryChange={setEditorSelected}
              onBoundaryNavigationChange={setEditorBoundaryNavigation}
              onSave={onSaveChapters}
              onReset={async () => await onResetChapters()}
              pending={chapterSavePending}
              commandsRef={resolvedChapterEditorCommandsRef}
              onStatusChange={chapterEditorStatusChange}
            />
          </LazyModuleBoundary>
        )}
      </div>
    </section>
  )
}
