import {
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react'

import type { ChapterSpan } from '@/api/generated'
import type { PlaybackTimeline } from '@/lib/playback-timeline'
import { formatPlaybackTime } from '@/lib/format'
import { seekTilePlacement } from '@/lib/seek-tiles'
import type { TilePreview } from '@/components/recording-playback-types'

/** PlaybackSeekConfig は usePlaybackSeek に渡す時間軸の記述と、シーク操作の通知先。 */
export type PlaybackSeekConfig = {
  recordingId?: number
  /** `Recording.media.seekTilesUrl`。 */
  seekTilesUrl?: string
  timeline?: PlaybackTimeline
  currentSeconds: number
  durationSeconds: number
  playedFraction: number
  chapters: ChapterSpan[]
  playingCut: boolean
  /** 番組枠の外を録った部分（シークバー内の割合）。カット版の再生中は描かない。 */
  outsideProgramSegments?: { afterStartPercent: number }
  /**
   * 原本のシークタイルを時間軸ホバー時に表示する。タイルは最初にマウスが触れたときだけ取りに行く
   * （マウント時に先読みすると、3 時間の録画で 2 MB 程度を、ホバーしない利用者にも払わせる）。
   * プレビューはマウスだけに出す（タッチは pointerleave が来ず、タップ後にプレビューが映像を覆ったまま残る）。
   */
  seekTilesEnabled?: boolean
  /** チャプター編集のように、ホバー前からタイル画像を読み込む。 */
  requestSeekTilesOnMount?: boolean
  /** カット版の再生位置をタイルの原本時間軸へ写す。null は写せない（空の変換表など）ので問い合わせない。 */
  tileTimeAtSeconds?: (seconds: number) => number | null
  onTileImageLoad: () => void
  onTileImageError: () => void
  /** 録画ファイルのように、ドラッグ中も実際の再生位置を動かす。 */
  seekDuringDrag?: boolean
  /**
   * 時間軸がスクラブ中に伸びるとき、pointerup で最後に表示した秒を確定する。延長中は軸が毎秒伸びるので、
   * 離した時点で同じ座標を計算し直すと見せた時刻とずれうる。
   */
  commitLastDisplayedPreview?: boolean
  /** ドラッグ中は実際の位置を動かさず、操作つまみだけを仮表示する。 */
  onScrubPreview?: (seconds: number | null) => void
  /** ライブ画面の番組軸・録画軸のホバー位置を更新する。 */
  onTimelineHoverChange?: (seconds: number | null) => void
  /** ポインタによるスクラブ開始・終了を通知する。 */
  onScrubbingChange?: (scrubbing: boolean) => void
  /** スクラブ開始時の実際の位置を返す。キャンセル時の復元に使う。 */
  onScrubStart?: () => number | null
  onSeek: (seconds: number) => void
  liveEdgeAction?: { label: string; title: string }
  onLiveEdgeSeek?: () => void
  deferKeyboardSeek?: boolean
  onSeekPreview?: (seconds: number) => void
}

/** usePlaybackSeek はシーク軸の入力、プレビュー、スクラブ状態をまとめて扱う。 */
export function usePlaybackSeek(config: PlaybackSeekConfig) {
  const {
    recordingId,
    timeline,
    currentSeconds,
    durationSeconds,
    chapters,
    playingCut,
    seekTilesEnabled = false,
    requestSeekTilesOnMount = false,
    tileTimeAtSeconds,
    onTileImageLoad,
    onTileImageError,
    seekDuringDrag = false,
    commitLastDisplayedPreview = false,
    onScrubPreview,
    onTimelineHoverChange,
    onScrubbingChange,
    onScrubStart,
    onSeek,
    deferKeyboardSeek = false,
    onSeekPreview,
  } = config
  const [tileResources, setTileResources] = useState<{
    requestedFor: Set<number>
    availableFor: Set<number>
  }>(() => ({ requestedFor: new Set(), availableFor: new Set() }))
  const [tilePreviewState, setTilePreviewState] = useState<{
    playerId: number | 'live'
    preview: NonNullable<TilePreview>
  } | null>(null)
  const isScrubbingRef = useRef(false)
  const scrubStartSecondsRef = useRef<number | null>(null)
  const lastDisplayedScrubSecondsRef = useRef<number | null>(null)
  const pendingKeyboardSeek = useRef<number | null>(null)
  const liveRecordingTimeline = timeline?.kind === 'live-recording' ? timeline : undefined
  const liveTimeline = timeline?.kind === 'live-program' ? timeline : undefined
  const isLiveTimeline = liveTimeline !== undefined
  const hasTimeline = timeline !== undefined && timeline.kind !== 'fixed'
  const playerId = recordingId ?? 'live'
  const tilesRequested = recordingId !== undefined && (
    tileResources.requestedFor.has(recordingId) ||
    (requestSeekTilesOnMount && seekTilesEnabled)
  )
  const tilesAvailable = recordingId !== undefined && tileResources.availableFor.has(recordingId)
  const tilePreview = tilePreviewState?.playerId === playerId ? tilePreviewState.preview : null
  const rangeMin = timeline?.minSeconds ?? 0
  const rangeMax = timeline?.maxSeconds ?? durationSeconds
  const range = Math.max(0, rangeMax - rangeMin)
  const seconds = Math.max(rangeMin, Math.min(rangeMax, currentSeconds))
  const axisFraction = (value: number) => (range > 0 ? Math.max(0, Math.min(1, (value - rangeMin) / range)) : 0)
  const seekFraction = axisFraction(seconds)
  const recordingStartFraction = liveTimeline && range > 0 ? axisFraction(liveTimeline.recordingStartSeconds) : 0
  const plannedFraction = liveTimeline && range > 0 ? axisFraction(liveTimeline.plannedEndSeconds) : 0
  const liveEdgeFraction = liveTimeline && range > 0 ? axisFraction(liveTimeline.liveEdgeSeconds) : 0
  // ライブ画面の録画軸の時刻は番組の長さに合わせて分で数える（ラフ: 「60:00」「70:12」）。
  const formatAxisTime = (value: number) => formatPlaybackTime(value, !hasTimeline)
  const liveRecordingExtended = liveRecordingTimeline?.extended ?? false
  const liveExtended = liveTimeline?.extended ?? false
  const axisExtended = timeline?.extended ?? false
  const hoverSpan =
    tilePreview && !playingCut
      ? chapters.find((span) => tilePreview.seconds * 1000 >= span.startMs && tilePreview.seconds * 1000 < span.endMs)
      : undefined

  const setTilePreview = (preview: NonNullable<TilePreview> | null) => {
    setTilePreviewState(preview === null ? null : { playerId, preview })
  }
  const requestTiles = () => {
    if (recordingId === undefined) return
    setTileResources((current) => {
      if (current.requestedFor.has(recordingId)) return current
      const requestedFor = new Set(current.requestedFor)
      requestedFor.add(recordingId)
      return { ...current, requestedFor }
    })
  }
  const handleTileImageLoad = () => {
    if (recordingId !== undefined) {
      setTileResources((current) => {
        const requestedFor = new Set(current.requestedFor)
        requestedFor.add(recordingId)
        const availableFor = new Set(current.availableFor)
        availableFor.add(recordingId)
        return { requestedFor, availableFor }
      })
    }
    onTileImageLoad()
  }
  const handleTileImageError = () => {
    if (recordingId !== undefined) {
      setTileResources((current) => {
        const availableFor = new Set(current.availableFor)
        availableFor.delete(recordingId)
        return { ...current, availableFor }
      })
    }
    setTilePreview(null)
    onTileImageError()
  }
  const seekSecondsAtPointer = (event: ReactPointerEvent<HTMLDivElement>): number | null => {
    // 長さ未確定（maxSeconds が minSeconds 以下）の軸ではシークしない。
    if (!timeline?.canSeek || rangeMax <= rangeMin) return null
    const rect = event.currentTarget.getBoundingClientRect()
    if (rect.width <= 0) return null
    const fraction = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width))
    const target = rangeMin + fraction * (rangeMax - rangeMin)
    // 固定尺の軸は連続値のまま、延長・番組軸は秒単位。これは軸の粒度という時間軸の記述。
    return timeline.kind === 'fixed' ? target : Math.round(target)
  }
  const isSelectableTarget = (target: number | null): target is number => {
    if (target === null) return false
    const range = timeline?.selectableRange
    if (range === undefined) return true
    return range !== null && target >= range.startSeconds && target <= range.endSeconds
  }
  // ホバー位置は、掴んでいる間はポインタ種別を問わず、掴んでいなければマウスのときだけ出す。
  const updateTimelineHover = (
    event: ReactPointerEvent<HTMLDivElement>,
    target: number | null,
    scrubbing: boolean,
  ) => {
    const visible = scrubbing || event.pointerType === 'mouse'
    onTimelineHoverChange?.(visible && isSelectableTarget(target) ? target : null)
  }
  const updateTilePreview = (event: ReactPointerEvent<HTMLDivElement>, previewSeconds: number | null) => {
    if (!seekTilesEnabled || recordingId === undefined || event.pointerType !== 'mouse') {
      setTilePreview(null)
      return
    }
    if (previewSeconds === null) {
      setTilePreview(null)
      return
    }
    const tileSeconds = tileTimeAtSeconds === undefined ? previewSeconds : tileTimeAtSeconds(previewSeconds)
    if (tileSeconds === null) {
      setTilePreview(null)
      return
    }
    requestTiles()
    const rect = event.currentTarget.getBoundingClientRect()
    if (rect.width <= 0) {
      setTilePreview(null)
      return
    }
    const tile = seekTilePlacement(tileSeconds, rect.width, event.clientX - rect.left)
    if (tile === null) {
      setTilePreview(null)
      return
    }
    setTilePreview({ ...tile, seconds: previewSeconds })
  }
  const handleSeekPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    const target = seekSecondsAtPointer(event)
    if (!isSelectableTarget(target)) return
    isScrubbingRef.current = true
    scrubStartSecondsRef.current = onScrubStart?.() ?? seconds
    lastDisplayedScrubSecondsRef.current = target
    onScrubbingChange?.(true)
    event.currentTarget.setPointerCapture?.(event.pointerId)
    if (seekDuringDrag) onSeek(target)
    else onScrubPreview?.(target)
    updateTimelineHover(event, target, true)
    updateTilePreview(event, target)
  }
  const handleSeekPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!timeline?.canSeek) return
    const target = seekSecondsAtPointer(event)
    const scrubbing = isScrubbingRef.current
    if (scrubbing && isSelectableTarget(target)) {
      lastDisplayedScrubSecondsRef.current = target
      if (seekDuringDrag) onSeek(target)
      else onScrubPreview?.(target)
    }
    updateTimelineHover(event, target, scrubbing)
    updateTilePreview(event, target)
  }
  const releasePointerCapture = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture?.(event.pointerId)
    }
  }
  const handleSeekPointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!isScrubbingRef.current) return
    const target = commitLastDisplayedPreview
      ? lastDisplayedScrubSecondsRef.current
      : seekSecondsAtPointer(event)
    isScrubbingRef.current = false
    releasePointerCapture(event)
    onScrubbingChange?.(false)
    onScrubPreview?.(null)
    if (isSelectableTarget(target)) onSeek(target)
    // マウスはまだ帯の上にいるので、確定した位置のホバーとタイルは次の move / leave に任せる。
    if (!isSelectableTarget(target) || event.pointerType !== 'mouse') onTimelineHoverChange?.(null)
    scrubStartSecondsRef.current = null
    lastDisplayedScrubSecondsRef.current = null
  }
  const handleSeekPointerCancel = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!isScrubbingRef.current) return
    isScrubbingRef.current = false
    releasePointerCapture(event)
    onScrubbingChange?.(false)
    if (seekDuringDrag && scrubStartSecondsRef.current !== null) {
      onSeek(scrubStartSecondsRef.current)
    }
    onScrubPreview?.(null)
    onTimelineHoverChange?.(null)
    setTilePreview(null)
    scrubStartSecondsRef.current = null
    lastDisplayedScrubSecondsRef.current = null
  }
  const handleSeekPointerLeave = () => {
    if (isScrubbingRef.current) return
    // 掴んでいないときの leave は onScrubPreview に触らない。キー操作の遅延プレビューを消さない。
    onTimelineHoverChange?.(null)
    setTilePreview(null)
  }
  const seekByKeyboard = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    let target: number | undefined
    switch (event.key) {
      case 'ArrowLeft':
        target = (pendingKeyboardSeek.current ?? seconds) - 10
        break
      case 'ArrowRight':
        target = (pendingKeyboardSeek.current ?? seconds) + 10
        break
      case 'Home':
        target = rangeMin
        break
      case 'End':
        target = liveRecordingTimeline?.liveEdgeSeconds ?? liveTimeline?.liveEdgeSeconds ?? durationSeconds
        break
      default:
        return
    }
    event.preventDefault()
    event.stopPropagation()
    const bounded = Math.max(rangeMin, Math.min(rangeMax, target))
    // キー操作の位置はポインタと独立しているので、古いホバー画像を消す。
    setTilePreviewState(null)
    if (deferKeyboardSeek) {
      pendingKeyboardSeek.current = bounded
      onSeekPreview?.(bounded)
    } else {
      onSeek(bounded)
    }
  }
  const finishKeyboardSeek = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!deferKeyboardSeek || pendingKeyboardSeek.current === null) return
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
    event.preventDefault()
    event.stopPropagation()
    onSeek(pendingKeyboardSeek.current)
    pendingKeyboardSeek.current = null
  }
  // フォーカスが帯を離れたら、キーを離す前でも保留中のシークを確定する（捨てない）。
  const commitPendingKeyboardSeek = () => {
    if (!deferKeyboardSeek || pendingKeyboardSeek.current === null) return
    onSeek(pendingKeyboardSeek.current)
    pendingKeyboardSeek.current = null
  }

  return {
    recordingId,
    seekTilesUrl: config.seekTilesUrl,
    timeline,
    playedFraction: config.playedFraction,
    outsideProgramSegments: config.outsideProgramSegments,
    playingCut,
    chapters,
    durationSeconds,
    liveRecordingTimeline,
    liveTimeline,
    isLiveTimeline,
    hasTimeline,
    tilesRequested,
    tilesAvailable,
    tilePreview,
    rangeMin,
    rangeMax,
    range,
    seconds,
    axisFraction,
    seekFraction,
    recordingStartFraction,
    plannedFraction,
    liveEdgeFraction,
    formatAxisTime,
    liveRecordingExtended,
    liveExtended,
    axisExtended,
    liveEdgeAction: config.liveEdgeAction,
    onLiveEdgeSeek: config.onLiveEdgeSeek,
    hoverSpan,
    handleTileImageLoad,
    handleTileImageError,
    seekByKeyboard,
    finishKeyboardSeek,
    commitPendingKeyboardSeek,
    handleSeekPointerDown,
    handleSeekPointerMove,
    handleSeekPointerUp,
    handleSeekPointerCancel,
    handleSeekPointerLeave,
  }
}
