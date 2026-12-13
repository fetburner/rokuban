import {
  useLayoutEffect,
  useRef,
} from 'react'

import { chapterLabel } from '@/lib/chapters'
import { formatPlaybackTime, formatTimeRange } from '@/lib/format'
import { seekTileBackgroundSize } from '@/lib/seek-tiles'
import type { usePlaybackSeek } from '@/lib/use-playback-seek'
import { cn } from '@/lib/utils'

type PlaybackSeekBarModel = ReturnType<typeof usePlaybackSeek>

/** PlaybackSeekImagePreloader は要求済みのシークタイル画像を見えない img で読み込み、読み込めたかどうかをシークの状態に反映する。 */
export function PlaybackSeekImagePreloader({ model }: { model: PlaybackSeekBarModel }) {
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

/** PlaybackSeekBar は時間軸と、ライブ画面の軸の目盛りを描く。 */
export function PlaybackSeekBar({ model }: { model: PlaybackSeekBarModel }) {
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
  // 目盛りの中ほどのラベル（先端 / 予定終端）を印の位置に置く。印に合わせると行からはみ出すなら
  // 行の中へ寄せ、左端の「0:00」と重なるなら左端を隠す。延長中は右端の先端ラベルを隠さず、予定の
  // ラベルをその手前まで寄せる。通常時は右端の「… まで（予定）」と重なるなら右端を隠す。
  // 幅は描画ごと（録画中は毎秒）と行の大きさが変わったとき（全画面・窓の幅）に測り直す。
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

  if (timeline === undefined) return null
  return (
    <>
      <div
        data-testid={liveRecordingTimeline ? 'live-recording-timeline-track' : isLiveTimeline ? 'live-program-timeline-track' : undefined}
        className={cn(
          isLiveTimeline
            ? 'order-first mt-1 md:order-none md:mx-3 md:mt-0 md:mb-1'
            : 'order-last mt-1 md:order-none md:mx-3 md:mt-0 md:mb-1',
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
                className="absolute inset-y-0 bg-neutral-400"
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
            // レールは不透明の灰にする。シークバーは黒帯の上の映像に直接載るので、
            // 半透明の白では明るい映像の上で見えなくなる。
            <div className="pointer-events-none absolute inset-x-0 top-1/2 h-1 -translate-y-1/2 overflow-hidden rounded-full bg-neutral-400">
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
      {/*
        軸の目盛り（デスクトップだけ。スマホは時刻の表示で足りる）。左端と右端のほかに、通常は先端の
        時刻だけを先端の印の真下に（「押すと先端へ」の説明は印のアクセシブル名と title に置く）、
        延長中は「予定 … ¦」の ¦ を予定終端の印に合わせて置く（ラフ 7。ラフ 6 の文言は利用者の決定で時刻だけに変えた）。
        置き場は実レイアウトの幅で決める（上の `axisLabelsRef` の effect）。目盛りはシークバーの下にあるので、
        操作の行と同じ黒帯に載せる。
      */}
      {(liveRecordingTimeline || liveTimeline) && (
        <div className="hidden bg-black/80 px-3 pb-1 md:block">
          {liveRecordingTimeline && (
            <div
              ref={axisLabelsRef}
              data-testid="live-recording-timeline-labels"
              className="relative h-4 text-xs whitespace-nowrap text-white/75"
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
              className="relative h-4 text-xs whitespace-nowrap text-white/75"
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
        </div>
      )}
    </>
  )
}
