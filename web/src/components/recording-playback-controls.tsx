import { useRef, type ReactNode } from 'react'

import { PlaybackMenuLayer } from '@/components/recording-playback-menus'
import { PlaybackOperationBar, playerGhostButtonClass } from '@/components/recording-playback-operation-bar'
import { PLAYBACK_RATES } from '@/components/recording-playback-types'
import { PlaybackSeekBar, PlaybackSeekImagePreloader } from '@/components/recording-playback-seek-bar'
import {
  Pause,
  Play,
  SkipBack,
  SkipForward,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { formatPlaybackTime, formatPlaybackTimeMs } from '@/lib/format'
import { usePlaybackMenus, type PlaybackMenusConfig } from '@/lib/use-playback-menus'
import { usePlaybackSeek, type PlaybackSeekConfig } from '@/lib/use-playback-seek'
import { cn } from '@/lib/utils'

export type { PlaybackAudioOption } from '@/components/recording-playback-types'

/**
 * RecordingPlaybackControlsProps はシークとメニューの hook が受け取る項目に、操作バーと枠の項目を足したもの。
 * RecordingPlaybackControls は props をそのまま 2 つの hook に渡す。
 */
type RecordingPlaybackControlsProps = PlaybackSeekConfig & PlaybackMenusConfig & {
  liveNotice?: string
  /** 呼び出し元が再生元固有の表示を操作列へ差し込む。 */
  toolbarSlot?: ReactNode
  showCenterControls?: boolean
  mobileActionsPlacement?: 'row' | 'overlay'
  /** 次のエピソード（再生できる行だけ）。バーの右側に「次: 10/1(水)」で出す。 */
  nextEpisode?: { id: number; title: string; startAt: string }
  /** 次のエピソードのリンクを押したとき（移動先の詳細を先にキャッシュへ入れる）。 */
  onNextEpisodeNavigate?: () => void
  /** 映像の上に重ねる終端カード。 */
  endCard?: ReactNode
  className?: string
  video: ReactNode
  onPreviousBoundary?: () => void
  onNextBoundary?: () => void
  onPlayAround?: () => void
  onPlayToBoundary?: () => void
  onPlayFromBoundary?: () => void
  onPreviousChapter: () => void
  onNextChapter: () => void
  isPlaying: boolean
  muted: boolean
  volume: number
  isFullscreen: boolean
  showWatched: boolean
  watched: boolean
  watchedPending: boolean
  onPutWatched?: () => void
  onDeleteWatched?: () => void
  onTogglePlay: () => void
  onToggleMute: () => void
  onVolumeChange: (volume: number) => void
  onToggleFullscreen: () => void
  controlsVisible: boolean
  /** タッチで映像の暗い幕を叩いたとき（スマホの操作表示を閉じる）。 */
  onHideControls: () => void
  /** shell 内のキー入力（Tab を含む）。隠れたバーを出してから Tab を処理させる。 */
  onShellKeyDown: () => void
}

/**
 * RecordingPlaybackControls は再生元をまたいで共有する操作バーと時間軸を描画する。
 *
 * md 未満（スマホ）とそれ以上で同じ要素の置き場だけを CSS で変える。ボタンを
 * 2 組持たないので、状態とアクセシブル名は 1 つに保たれる。
 */
export function RecordingPlaybackControls(props: RecordingPlaybackControlsProps) {
  const seek = usePlaybackSeek(props)
  // 幕を押したポインタの種類（click には pointerType が載らないブラウザがある）。
  const scrimPointerTypeRef = useRef('')
  const pictureInPictureEnabled =
    typeof document !== 'undefined' && document.pictureInPictureEnabled === true
  const menus = usePlaybackMenus(props, { seconds: seek.seconds, pictureInPictureEnabled })
  const {
    frameRef,
    timeline,
    durationSeconds,
    liveNotice,
    toolbarSlot,
    showCenterControls = true,
    mobileActionsPlacement = 'overlay',
    nextEpisode,
    onNextEpisodeNavigate,
    endCard,
    className,
    video,
    chapterEditing = false,
    onPreviousBoundary,
    onNextBoundary,
    onPlayAround,
    onPlayToBoundary,
    onPlayFromBoundary,
    onPreviousChapter,
    onNextChapter,
    isPlaying,
    muted,
    volume,
    playbackRate,
    onRateChange,
    subtitlesEnabled,
    pictureInPicture,
    isFullscreen,
    showWatched,
    watched,
    watchedPending,
    onPutWatched,
    onDeleteWatched,
    onTogglePlay,
    onToggleMute,
    onVolumeChange,
    onToggleSubtitles,
    onTogglePictureInPicture,
    onToggleFullscreen,
    controlsVisible,
    onControlsActivity,
    onHideControls,
    onToolbarFocus,
    onToolbarBlur,
    onShellKeyDown,
  } = props
  const { seconds, formatAxisTime, liveRecordingTimeline, liveTimeline } = seek
  const { hasChapters, currentChapterName, menuOpen, chaptersOpen } = menus
  const showControls = controlsVisible || menuOpen || chaptersOpen
  const playbackTime = timeline === undefined
    ? null
    : liveTimeline
      ? `${formatPlaybackTime(liveTimeline.liveEdgeSeconds, false)} / ${formatPlaybackTime(liveTimeline.plannedEndSeconds, false)}`
      : liveRecordingTimeline
        ? <>{formatAxisTime(seconds)} / <span className="hidden md:inline">録画済み </span>{formatAxisTime(liveRecordingTimeline.recordedEndSeconds)}</>
        : `${formatPlaybackTime(seconds)} / ${formatPlaybackTime(durationSeconds)}`
  return (
    <div
      className={cn('recording-player-shell relative w-full', className)}
      data-testid="recording-player-shell"
      onPointerMove={chapterEditing ? undefined : onControlsActivity}
      onKeyDown={chapterEditing ? undefined : onShellKeyDown}
    >
      <PlaybackSeekImagePreloader model={seek} />

      <div
        ref={frameRef}
        data-testid="recording-player-frame"
        className="recording-player-frame relative aspect-video w-full overflow-hidden rounded bg-black"
        onPointerMove={onControlsActivity}
      >
        {video}
        {liveNotice && (
          <div
            data-testid="live-quality-downgraded"
            aria-live="polite"
            className="absolute top-3 left-3 z-20 max-w-[80%] rounded bg-black/75 px-3 py-2 text-sm text-white shadow"
          >
            {liveNotice}
          </div>
        )}
        {endCard}
        {chapterEditing ? (
          // 編集中は操作バーを簡素な 1 本に差し替える。**`<video>` は同じ場所に置いたままにする**
          // （別の木に描くと作り直され、再生位置が 0 に戻って止まる）。
          <div
            data-testid="chapter-edit-playback-controls"
            className="absolute inset-x-0 bottom-0 flex flex-wrap items-center gap-1 bg-gradient-to-t from-black/85 to-transparent px-2 pt-8 pb-2 text-white sm:gap-2 md:gap-3 md:px-3"
          >
            <Button type="button" variant="ghost" size="icon" className={playerGhostButtonClass} aria-label={isPlaying ? '一時停止' : '再生'} title={isPlaying ? '一時停止（Space）' : '再生（Space）'} onClick={onTogglePlay}>
              {isPlaying ? <Pause /> : <Play />}
            </Button>
            <span data-testid="chapter-edit-playhead" className="shrink-0 font-mono text-xs md:text-sm">
              {formatPlaybackTimeMs(seconds)}
              <span className="hidden md:inline"> / {formatPlaybackTime(durationSeconds)}</span>
            </span>
            {currentChapterName !== undefined && (
              <span data-testid="chapter-edit-current-name" className="shrink-0 rounded bg-white/15 px-1.5 py-0.5 text-xs" aria-label={`現在の区間: ${currentChapterName}`}>
                {currentChapterName}
              </span>
            )}
            {/* 境界移動はアイコンにして、3 つの再生型と速度と同じ行に置く。 */}
            <div data-testid="chapter-edit-playback-modes" className="ml-auto flex basis-full min-w-0 shrink-0 items-center justify-end gap-1 sm:basis-auto md:gap-2">
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className={cn(playerGhostButtonClass, 'size-8 shrink-0 md:size-9')}
                aria-label="前の境界"
                title="前の境界（←）"
                onClick={onPreviousBoundary}
                disabled={onPreviousBoundary === undefined}
              >
                <SkipBack aria-hidden="true" />
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className={cn(playerGhostButtonClass, 'size-8 shrink-0 md:size-9')}
                aria-label="次の境界"
                title="次の境界（→）"
                onClick={onNextBoundary}
                disabled={onNextBoundary === undefined}
              >
                <SkipForward aria-hidden="true" />
              </Button>
              <Button
                type="button"
                variant="secondary"
                className="h-8 shrink-0 rounded-full px-2 text-xs leading-none md:h-9 md:px-3 md:text-sm"
                aria-label="選択中の境界の前後3秒を再生"
                onClick={onPlayAround}
                disabled={onPlayAround === undefined}
              >
                <span className="md:hidden">前後3秒</span>
                <span className="hidden md:inline">前後 3 秒</span>
              </Button>
              <Button
                type="button"
                variant="secondary"
                className="h-8 shrink-0 rounded-full px-2 text-xs leading-none md:h-9 md:px-3 md:text-sm"
                aria-label="選択中の境界まで再生"
                onClick={onPlayToBoundary}
                disabled={onPlayToBoundary === undefined}
              >
                境界まで
              </Button>
              <Button
                type="button"
                variant="secondary"
                className="h-8 shrink-0 rounded-full px-2 text-xs leading-none md:h-9 md:px-3 md:text-sm"
                aria-label="選択中の境界から再生"
                onClick={onPlayFromBoundary}
                disabled={onPlayFromBoundary === undefined}
              >
                境界から
              </Button>
              <Button
                type="button"
                variant="ghost"
                data-testid="chapter-edit-playback-rate"
                aria-label={`再生速度 ${playbackRate}x。次の速度に切り替え`}
                title="押すたびに再生速度が切り替わります"
                className="h-8 shrink-0 rounded-full border border-white/25 px-1.5 font-mono text-xs text-white hover:bg-white/15 hover:text-white md:h-9 md:px-2.5"
                onClick={() => {
                  onRateChange(PLAYBACK_RATES.find((rate) => rate > playbackRate) ?? PLAYBACK_RATES[0]!)
                }}
              >
                {playbackRate}x
              </Button>
            </div>
            <span className="hidden rounded-full bg-white/15 px-3 py-2 text-sm lg:inline-flex" aria-label="CM自動スキップは編集中に停止">
              CM を飛ばさない（編集中）
            </span>
          </div>
        ) : (
        <>
        {/*
          スマホ（md 未満）では枠全体に暗い幕を敷き、中央に前後チャプターと再生、右上に CC と
          歯車、下に時刻・✓・全画面とシークバーを置く。md 以上は下端の帯 1 本にまとめる。
        */}
        <div
          data-testid="player-controls"
          className={cn(
            'absolute inset-0 z-10 flex flex-col justify-end bg-black/25 text-white transition-opacity duration-150',
            'md:top-auto md:bg-transparent md:bg-gradient-to-t md:from-black/95 md:via-black/70 md:to-transparent md:px-3 md:pt-10 md:pb-1',
            showControls ? 'opacity-100' : 'pointer-events-none opacity-0',
          )}
          aria-hidden={!showControls}
          inert={!showControls}
          onFocusCapture={onToolbarFocus}
          onBlurCapture={onToolbarBlur}
          onPointerDown={(event) => {
            scrimPointerTypeRef.current = event.pointerType
          }}
          // 幕そのものを押したときだけ（ボタンは除く）。pointerup で幕を消すと、続く click が
          // 下の <video> に落ちて再生 / 一時停止してしまうので、click で処理する。
          // タッチは操作を閉じ、マウスは映像のクリックと同じく再生 / 一時停止する。
          onClick={(event) => {
            if (event.target !== event.currentTarget) return
            if (scrimPointerTypeRef.current === 'mouse') onTogglePlay()
            else onHideControls()
          }}
        >
          <div
            data-testid="player-controls-bottom"
            className="flex flex-col bg-gradient-to-t from-black/80 to-transparent px-2.5 pt-8 pb-1 md:bg-none md:p-0"
          >
            <PlaybackSeekBar model={seek} />
            <PlaybackOperationBar
              toolbarSlot={toolbarSlot}
              transport={{
                isPlaying,
                showCenterControls,
                hasChapters,
                onTogglePlay,
                onPreviousChapter,
                onNextChapter,
              }}
              volume={{ muted, volume, onToggleMute, onVolumeChange }}
              time={playbackTime}
              chapterButton={menus.chapterButton}
              episode={{ nextEpisode, onNavigate: onNextEpisodeNavigate }}
              subtitles={onToggleSubtitles ? { enabled: subtitlesEnabled ?? false, onToggle: onToggleSubtitles } : undefined}
              watched={{
                visible: showWatched,
                value: watched,
                pending: watchedPending,
                onToggle: watched ? onDeleteWatched : onPutWatched,
              }}
              preferences={{
                mobileActionsPlacement,
                settingsButton: menus.settingsButton,
                pictureInPictureEnabled,
                pictureInPicture,
                onTogglePictureInPicture,
              }}
              fullscreen={{ active: isFullscreen, onToggleFullscreen }}
            />
          </div>
        </div>
        {/*
          メニューは常に枠（全画面要素）の内側に描く。外に描くと全画面中に設定を変えられない。
          スマホのシートは fixed なので枠の overflow には切られない。
        */}
        <PlaybackMenuLayer menus={menus} />
        </>
        )}
      </div>
    </div>
  )
}
