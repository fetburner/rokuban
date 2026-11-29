import {
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react'

import type { ChapterSpan } from '@/api/generated'
import type { PlaybackTimeline } from '@/lib/playback-timeline'
import { chapterLabel } from '@/lib/chapters'
import { formatPlaybackTime, formatTimeRange } from '@/lib/format'
import { seekTileBackgroundSize, seekTilePlacement } from '@/lib/seek-tiles'
import type { TilePreview } from '@/components/recording-playback-types'
import { cn } from '@/lib/utils'

export type PlaybackSeekConfig = {
  recordingId?: number
  /** `Recording.media.seekTilesUrl`. */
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
  /** HLS のように、ドラッグ中だけ操作つまみを仮表示する。 */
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
function usePlaybackSeek(config: PlaybackSeekConfig) {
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

type PlaybackSeekBarModel = ReturnType<typeof usePlaybackSeek>

type PlaybackSeekFeatureContent = {
  preloader: ReactNode
  seekBar: ReactNode
  seconds: number
}

/** PlaybackSeekFeature はシークの状態を枠の寿命で持ち、必要な表示スロットだけ親へ渡す。 */
export function PlaybackSeekFeature({
  config,
  children,
}: {
  config: PlaybackSeekConfig
  children: (content: PlaybackSeekFeatureContent) => ReactNode
}) {
  const model = usePlaybackSeek(config)
  return children({
    preloader: <PlaybackSeekImagePreloader model={model} />,
    seekBar: <PlaybackSeekBar model={model} />,
    seconds: model.seconds,
  })
}

/** PlaybackSeekImagePreloader はホバー前のタイル要求を必要なときだけ維持する。 */
function PlaybackSeekImagePreloader({ model }: { model: PlaybackSeekBarModel }) {
  const { tilesRequested, recordingId, seekTilesUrl, handleTileImageLoad, handleTileImageError } = model
  if (!tilesRequested || recordingId === undefined || seekTilesUrl === undefined) return null
  return (
    <img
      data-testid="seek-tiles-image"
      src={seekTilesUrl}
      alt=""
      className="pointer-events-none absolute left-0 top-0 size-px opacity-0"
      onLoad={handleTileImageLoad}
      onError={handleTileImageError}
    />
  )
}

function PlaybackSeekBar({ model }: { model: PlaybackSeekBarModel }) {
  const {
    timeline,
    liveRecordingTimeline,
    liveTimeline,
    isLiveTimeline,
    hasTimeline,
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
    playedFraction,
    outsideProgramSegments,
    playingCut,
    chapters,
    durationSeconds,
    hoverSpan,
    tilePreview,
    tilesAvailable,
    seekTilesUrl,
    seekByKeyboard,
    finishKeyboardSeek,
    commitPendingKeyboardSeek,
    handleSeekPointerDown,
    handleSeekPointerMove,
    handleSeekPointerUp,
    handleSeekPointerCancel,
    handleSeekPointerLeave,
    liveEdgeAction,
    onLiveEdgeSeek,
  } = model
  const axisLabelsRef = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const row = axisLabelsRef.current
    if (!row) return
    const place = () => {
      const mark = row.querySelector<HTMLElement>('[data-axis-mark]')
      const start = row.querySelector<HTMLElement>('[data-axis-start]')
      const end = row.querySelector<HTMLElement>('[data-axis-end]')
      if (!mark || !start || !end) return
      const gap = 8
      const rowWidth = row.clientWidth
      const width = mark.offsetWidth
      const pointer = mark.querySelector<HTMLElement>('[data-axis-pointer]')
      const anchor = pointer ? pointer.offsetLeft + pointer.offsetWidth / 2 : width / 2
      const rightLimit = (axisExtended ? rowWidth - end.offsetWidth - gap : rowWidth) - width
      const left = Math.max(0, Math.min(rightLimit, Number(mark.dataset.axisMark) * rowWidth - anchor))
      mark.style.left = `${left}px`
      start.style.visibility = left < start.offsetWidth + gap ? 'hidden' : ''
      end.style.visibility = !axisExtended && left + width > rowWidth - end.offsetWidth - gap ? 'hidden' : ''
    }
    place()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(place)
    observer.observe(row)
    return () => observer.disconnect()
  })

  return (
    <>
      {timeline !== undefined && (
        <div
          data-testid={liveRecordingTimeline ? 'live-recording-timeline-track' : isLiveTimeline ? 'live-program-timeline-track' : undefined}
          className={cn(
            isLiveTimeline
              ? 'order-first mt-1 md:order-none md:mt-0 md:mb-1'
              : 'order-last mt-1 md:order-none md:mt-0 md:mb-1',
            hasTimeline && 'relative',
          )}
        >
          <div
            role="slider"
            aria-label={isLiveTimeline ? '番組の時間軸' : 'シークバー'}
            aria-valuemin={rangeMin}
            aria-valuemax={Math.max(rangeMin, rangeMax)}
            aria-valuenow={seconds}
            aria-valuetext={liveRecordingTimeline
              ? `${formatAxisTime(seconds)} / 録画済み ${formatAxisTime(liveRecordingTimeline.recordedEndSeconds)}`
              : liveTimeline?.ariaValueText ?? `${formatPlaybackTime(seconds)} / ${formatPlaybackTime(durationSeconds)}`}
            aria-disabled={liveTimeline !== undefined ? !liveTimeline.canSeek : undefined}
            tabIndex={!timeline.canSeek ? -1 : 0}
            data-testid={isLiveTimeline ? 'live-program-timeline' : 'seek-scrub'}
            className={cn(
              'group relative touch-none outline-none focus-visible:ring-2 focus-visible:ring-white',
              liveTimeline !== undefined && !liveTimeline.canSeek ? 'cursor-not-allowed' : 'cursor-pointer',
              hasTimeline ? 'h-6' : 'h-4',
            )}
            onKeyDown={(event) => {
              if (!timeline.canSeek) return
              seekByKeyboard(event)
            }}
            onKeyUp={(event) => {
              if (!timeline.canSeek) return
              finishKeyboardSeek(event)
            }}
            onBlur={commitPendingKeyboardSeek}
            onPointerDown={handleSeekPointerDown}
            onPointerMove={handleSeekPointerMove}
            onPointerUp={handleSeekPointerUp}
            onPointerCancel={handleSeekPointerCancel}
            onPointerLeave={handleSeekPointerLeave}
          >
            {liveRecordingTimeline ? (
              // ライブ画面の録画軸: 録っていない部分（録画開始より前・先端より後ろ）は点線、録画済みは灰、
              // 見たところ（録画開始からつまみまで）は白。
              <div className="pointer-events-none absolute inset-x-0 top-1/2 h-1 -translate-y-1/2">
                {([
                  ['before', 0, liveRecordingTimeline.headSeconds],
                  ['after', liveRecordingTimeline.recordedEndSeconds, liveRecordingTimeline.maxSeconds],
                ] as const)
                  .filter(([, start, end]) => end > start)
                  .map(([id, start, end]) => (
                    <div
                      key={id}
                      data-testid={`live-recording-timeline-unrecorded-${id}`}
                      className="absolute inset-y-0 bg-[repeating-linear-gradient(to_right,white_0_3px,transparent_3px_6px)] opacity-40"
                      style={{
                        left: `${axisFraction(start) * 100}%`,
                        width: `${(axisFraction(end) - axisFraction(start)) * 100}%`,
                      }}
                    />
                  ))}
                <div
                  data-testid="live-recording-timeline-recorded"
                  className="absolute inset-y-0 bg-white/40"
                  style={{
                    left: `${axisFraction(liveRecordingTimeline.headSeconds) * 100}%`,
                    width: `${(axisFraction(liveRecordingTimeline.recordedEndSeconds) - axisFraction(liveRecordingTimeline.headSeconds)) * 100}%`,
                  }}
                />
                <div
                  data-testid="live-recording-timeline-played"
                  className="absolute inset-y-0 bg-white"
                  style={{
                    left: `${axisFraction(liveRecordingTimeline.headSeconds) * 100}%`,
                    width: `${Math.max(0, seekFraction - axisFraction(liveRecordingTimeline.headSeconds)) * 100}%`,
                  }}
                />
              </div>
            ) : (
              <div className="pointer-events-none absolute inset-x-0 top-1/2 h-1 -translate-y-1/2 overflow-hidden rounded-full bg-white/30">
                <div className="h-full bg-white" style={{ width: `${(hasTimeline ? seekFraction : playedFraction) * 100}%` }} />
              </div>
            )}
            {liveTimeline && range > 0 && (
              <>
                {liveTimeline.extended && (
                  <span
                    aria-hidden="true"
                    data-testid="live-program-planned-end"
                    className="pointer-events-none absolute top-1/2 z-[2] h-3 border-l border-dashed border-white/70"
                    style={{ left: `${plannedFraction * 100}%` }}
                    title={`予定終端 ${formatPlaybackTime(liveTimeline.plannedEndSeconds, false)}`}
                  />
                )}
                {liveTimeline.canSeek && (
                  <span
                    aria-hidden="true"
                    data-testid="live-recording-start"
                    className="pointer-events-none absolute top-1/2 z-[2] h-4 border-l-2 border-dashed border-white"
                    style={{ left: `${recordingStartFraction * 100}%` }}
                    title={`録画開始 ${formatPlaybackTime(liveTimeline.recordingStartSeconds, false)}`}
                  />
                )}
                <span
                  aria-hidden="true"
                  data-testid="live-program-live-edge"
                  className="pointer-events-none absolute top-1/2 z-[2] h-4 border-l-2 border-red-500"
                  style={{ left: `${liveEdgeFraction * 100}%` }}
                  title={`ライブ ${formatPlaybackTime(liveTimeline.liveEdgeSeconds, false)}`}
                />
              </>
            )}
            {liveRecordingTimeline && liveRecordingTimeline.hoverSeconds !== null && (
              <div
                data-testid="live-recording-hover-label"
                className="pointer-events-none absolute bottom-full z-20 mb-2 rounded bg-black/85 px-2 py-1 text-xs whitespace-nowrap"
                style={{
                  left: `${axisFraction(liveRecordingTimeline.hoverSeconds) * 100}%`,
                  transform: `translateX(-${axisFraction(liveRecordingTimeline.hoverSeconds) * 100}%)`,
                }}
              >
                <span className="font-mono">{formatAxisTime(liveRecordingTimeline.hoverSeconds)}</span>
                {liveRecordingTimeline.hoverLabel ? ` · ${liveRecordingTimeline.hoverLabel}` : ''}
              </div>
            )}
            {liveTimeline && liveTimeline.hoverSeconds !== null && liveTimeline.hoverLabel !== null && (
              <div
                data-testid="live-seek-preview-label"
                className="pointer-events-none absolute bottom-full z-20 mb-2 rounded bg-black/85 px-2 py-1 text-xs whitespace-nowrap"
                style={{
                  left: `${axisFraction(liveTimeline.hoverSeconds) * 100}%`,
                  transform: `translateX(-${axisFraction(liveTimeline.hoverSeconds) * 100}%)`,
                }}
              >
                <span className="font-mono">{formatAxisTime(liveTimeline.hoverSeconds)}</span> · {liveTimeline.hoverLabel}
              </div>
            )}
            {outsideProgramSegments && !playingCut && (
              <div
                data-testid="recorded-outside-program-range"
                aria-hidden="true"
                className="pointer-events-none absolute inset-x-0 top-1/2 z-10 h-1 -translate-y-1/2"
              >
                {[
                  {
                    id: 'after',
                    left: outsideProgramSegments.afterStartPercent,
                    width: 100 - outsideProgramSegments.afterStartPercent,
                  },
                ]
                  .filter((segment) => segment.width > 0)
                  .map((segment) => (
                    // 番組の外は実線のバーを破線にして「番組ではない部分」と読ませる（┄┄）。
                    <div
                      key={segment.id}
                      data-testid={`recorded-${segment.id}-program`}
                      className="absolute inset-y-0 bg-black/70 bg-[repeating-linear-gradient(to_right,white_0_3px,transparent_3px_6px)]"
                      style={{ left: `${segment.left}%`, width: `${segment.width}%` }}
                    />
                  ))}
              </div>
            )}
            {chapters.length > 0 && !playingCut && durationSeconds > 0 && (
              <div className="pointer-events-none absolute inset-x-0 top-1/2 h-1 -translate-y-1/2">
                {chapters.map((span) => {
                  const left = (span.startMs / 1000 / durationSeconds) * 100
                  const width = ((span.endMs - span.startMs) / 1000 / durationSeconds) * 100
                  return (
                    <div
                      key={`${span.startMs}-${span.endMs}`}
                      data-testid="chapter-marker"
                      data-cut={span.cut ? 'true' : 'false'}
                      title={`${chapterLabel(span)} ${formatTimeRange(
                        formatPlaybackTime(span.startMs / 1000),
                        formatPlaybackTime(span.endMs / 1000),
                      )}`}
                      className={`absolute -inset-y-0.5 min-w-0.5 rounded-sm ${span.cut ? 'bg-orange-400' : 'bg-sky-300'}`}
                      style={{ left: `${left}%`, width: `${width}%` }}
                    />
                  )
                })}
              </div>
            )}
            <div
              data-testid="seek-thumb"
              className="pointer-events-none absolute top-1/2 size-3 -translate-x-1/2 -translate-y-1/2 rounded-full bg-white shadow"
              style={{ left: `${(hasTimeline ? seekFraction : playedFraction) * 100}%` }}
            />
            {tilePreview && tilesAvailable && (
              <div
                className="pointer-events-none absolute bottom-full z-20 mb-12 md:mb-2 flex flex-col items-center gap-1"
                style={{
                  left: tilePreview.left,
                  width: tilePreview.width,
                }}
              >
                <div
                  data-testid="seek-tile-preview"
                  className="overflow-hidden rounded border border-white/30 bg-black shadow-lg"
                  style={{ width: tilePreview.width, height: tilePreview.height }}
                >
                  <div
                    className="h-full w-full bg-no-repeat"
                    style={{
                      backgroundImage: `url(${seekTilesUrl ?? ''})`,
                      backgroundPosition: `${tilePreview.x}px ${tilePreview.y}px`,
                      backgroundSize: seekTileBackgroundSize(tilePreview.width),
                    }}
                  />
                </div>
                <span data-testid="seek-tile-label" className="max-w-full truncate rounded bg-black/80 px-1.5 text-xs">
                  {formatPlaybackTime(tilePreview.seconds)}
                  {hoverSpan ? ` · ${chapterLabel(hoverSpan)}` : ''}
                </span>
              </div>
            )}
          </div>
          {liveRecordingTimeline && (
            <>
              <div
                aria-hidden="true"
                data-testid="live-recording-timeline-planned-end"
                className="pointer-events-none absolute top-1/2 z-[2] h-4 -translate-y-1/2 border-l-2 border-dashed border-white"
                style={{ left: `${axisFraction(liveRecordingTimeline.plannedEndSeconds) * 100}%` }}
              />
              <button
                type="button"
                data-testid="live-recording-live-edge"
                aria-label={liveEdgeAction?.label ?? '録画の先端へ'}
                title={liveEdgeAction?.title ?? `録画の先端 ${formatAxisTime(liveRecordingTimeline.recordedEndSeconds)}（押すと先端へ）`}
                onPointerDown={(event) => event.stopPropagation()}
                onClick={(event) => {
                  event.stopPropagation()
                  onLiveEdgeSeek?.()
                }}
                className="absolute top-1/2 z-[3] size-6 -translate-x-1/2 -translate-y-1/2 rounded-full focus-visible:outline-2 focus-visible:outline-white"
                style={{ left: `${axisFraction(liveRecordingTimeline.liveEdgeSeconds) * 100}%` }}
              >
                <span aria-hidden="true" className="mx-auto block h-4 w-0.5 bg-red-500" />
              </button>
            </>
          )}
      </div>
      )}
      {/*
        軸の目盛り（デスクトップだけ。スマホは時刻の表示で足りる）。左端と右端のほかに、通常は先端の
        時刻だけを先端の印の真下に（「押すと先端へ」の説明は印のアクセシブル名と title に置く）、
        延長中は「予定 … ¦」の ¦ を予定終端の印に合わせて置く（ラフ 7。ラフ 6 の文言は利用者の決定で時刻だけに変えた）。
        置き場は実レイアウトの幅で決める（上の `axisLabelsRef` の effect）。
      */}
      {liveRecordingTimeline && (
        <div
          ref={axisLabelsRef}
          data-testid="live-recording-timeline-labels"
          className="relative mb-1 hidden h-4 text-xs whitespace-nowrap text-white/75 md:block"
        >
          <span data-axis-start className="absolute left-0 font-mono">{formatAxisTime(rangeMin)}</span>
          {liveRecordingExtended ? (
            <>
              <span
                data-testid="live-recording-timeline-planned-label"
                data-axis-mark={axisFraction(liveRecordingTimeline.plannedEndSeconds)}
                className="absolute"
              >
                予定 <span className="font-mono">{formatAxisTime(liveRecordingTimeline.plannedEndSeconds)}</span>{' '}
                <span data-axis-pointer>¦</span>
              </span>
              <span data-testid="live-recording-timeline-end" data-axis-end className="absolute right-0 text-red-400">
                延長中 · 先端 <span className="font-mono">{formatAxisTime(liveRecordingTimeline.recordedEndSeconds)}</span>
              </span>
            </>
          ) : (
            <>
              <span
                data-testid="live-recording-live-edge-label"
                data-axis-mark={axisFraction(liveRecordingTimeline.liveEdgeSeconds)}
                className="absolute font-mono text-red-400"
              >
                {formatAxisTime(liveRecordingTimeline.recordedEndSeconds)}
              </span>
              <span data-testid="live-recording-timeline-end" data-axis-end className="absolute right-0">
                <span className="font-mono">{formatAxisTime(liveRecordingTimeline.plannedEndSeconds)}</span> まで（予定）
              </span>
            </>
          )}
        </div>
      )}
      {liveTimeline && (
        <div
          ref={axisLabelsRef}
          data-testid="live-program-timeline-labels"
          className="relative mb-1 hidden h-4 text-xs whitespace-nowrap text-white/75 md:block"
        >
          <span data-axis-start data-testid="live-program-start-label" className="absolute left-0">
            <span className="font-mono">{formatAxisTime(rangeMin)}</span>（{liveTimeline.startClock} 開始）
          </span>
          {liveExtended ? (
            <>
              <span
                data-testid="live-program-planned-label"
                data-axis-mark={axisFraction(liveTimeline.plannedEndSeconds)}
                className="absolute"
              >
                予定 <span className="font-mono">{formatAxisTime(liveTimeline.plannedEndSeconds)}</span>{' '}
                <span data-axis-pointer>¦</span>
              </span>
              <span data-testid="live-program-end-label" data-axis-end className="absolute right-0 text-red-400">
                延長中 · 先端 <span className="font-mono">{formatAxisTime(liveTimeline.liveEdgeSeconds)}</span>
              </span>
            </>
          ) : (
            <>
              <span
                data-testid="live-program-live-time"
                data-axis-mark={axisFraction(liveTimeline.liveEdgeSeconds)}
                className="absolute font-mono text-red-400"
              >
                {formatAxisTime(liveTimeline.liveEdgeSeconds)}
              </span>
              <span data-testid="live-program-end-label" data-axis-end className="absolute right-0">
                <span className="font-mono">{formatAxisTime(liveTimeline.plannedEndSeconds)}</span>（{liveTimeline.endClock} 終了）
              </span>
            </>
          )}
        </div>
      )}
    </>
  )
}
