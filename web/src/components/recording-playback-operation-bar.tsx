import type { ReactNode } from 'react'

import { Link } from '@tanstack/react-router'

import {
  Captions,
  Check,
  ChevronRight,
  FastForward,
  Maximize,
  Minimize,
  Pause,
  PictureInPicture2,
  Play,
  Settings,
  SkipBack,
  SkipForward,
  Volume2,
  VolumeX,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { formatDate } from '@/lib/format'
import type { usePlaybackMenus } from '@/lib/use-playback-menus'
import { cn } from '@/lib/utils'

type PlaybackMenusModel = ReturnType<typeof usePlaybackMenus>

/**
 * playerGhostButtonClass は映像の上に置く背景の無いボタンの文字色とホバー時の色。
 * チャプター編集の帯と再生操作の行で使う。
 */
export const playerGhostButtonClass = 'text-white hover:bg-white/15 hover:text-white'

type PlaybackOperationBarProps = {
  toolbarSlot?: ReactNode
  transport: {
    isPlaying: boolean
    showCenterControls: boolean
    hasChapters: boolean
    onTogglePlay: () => void
    onPreviousChapter: () => void
    onNextChapter: () => void
  }
  volume: {
    muted: boolean
    volume: number
    onToggleMute: () => void
    onVolumeChange: (volume: number) => void
  }
  time: ReactNode | null
  chapterButton: PlaybackMenusModel['chapterButton']
  episode: {
    nextEpisode?: { id: number; title: string; startAt: string }
    onNavigate?: () => void
  }
  /** 字幕を出すモードだけ渡す。省略時は字幕ボタンを出さない。 */
  subtitles?: {
    enabled: boolean
    onToggle: () => void
  }
  watched: {
    visible: boolean
    value: boolean
    pending: boolean
    onToggle?: () => void
  }
  preferences: {
    mobileActionsPlacement: 'row' | 'overlay'
    settingsButton: PlaybackMenusModel['settingsButton']
    pictureInPictureEnabled: boolean
    pictureInPicture: boolean
    onTogglePictureInPicture: () => void
  }
  fullscreen: {
    active: boolean
    onToggleFullscreen: () => void
  }
}

/** PlaybackOperationBar はプレイヤーの再生操作と表示用の操作行を描画する。 */
export function PlaybackOperationBar({
  toolbarSlot,
  transport,
  volume,
  time,
  chapterButton,
  episode,
  subtitles,
  watched,
  preferences,
  fullscreen,
}: PlaybackOperationBarProps) {
  const {
    isPlaying,
    showCenterControls,
    hasChapters,
    onTogglePlay,
    onPreviousChapter,
    onNextChapter,
  } = transport
  const { muted, volume: volumeLevel, onToggleMute, onVolumeChange } = volume
  const { nextEpisode, onNavigate: onNextEpisodeNavigate } = episode
  const subtitlesEnabled = subtitles?.enabled ?? false
  const onToggleSubtitles = subtitles?.onToggle
  const {
    visible: showWatched,
    value: watchedValue,
    pending: watchedPending,
    onToggle: onWatchedAction,
  } = watched
  const {
    mobileActionsPlacement,
    settingsButton,
    pictureInPictureEnabled,
    pictureInPicture,
    onTogglePictureInPicture,
  } = preferences
  const { active: isFullscreen, onToggleFullscreen } = fullscreen
  const volumeValue = muted ? 0 : volumeLevel

  return (
    <div data-testid="player-controls-row" className="flex min-h-9 items-center gap-0.5 md:min-h-10 md:gap-1">
      {toolbarSlot}
      {/*
        DOM 順はデスクトップの見た目（再生 → 前 → 次）にそろえ、Tab 順を見た目と一致させる。
        スマホは枠の中央に前 → 再生 → 次で大きく出すため、order で並べ替える。
      */}
      {showCenterControls && (
        <div
          data-testid={hasChapters ? 'chapter-navigation' : undefined}
          className="pointer-events-none absolute inset-x-0 top-1/2 flex -translate-y-1/2 items-center justify-center gap-10 md:pointer-events-auto md:static md:translate-y-0 md:gap-0">
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className={cn(playerGhostButtonClass, 'pointer-events-auto order-1 size-14 rounded-full bg-black/45 md:order-none md:size-8 md:rounded-lg md:bg-transparent')}
            aria-label={isPlaying ? '一時停止' : '再生'}
            onClick={onTogglePlay}
          >
            {isPlaying ? <Pause className="size-7 md:size-4" /> : <Play className="size-7 md:size-4" />}
          </Button>
          {hasChapters && (
            <>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className={cn(playerGhostButtonClass, 'pointer-events-auto size-11 rounded-full bg-black/35 md:size-8 md:rounded-lg md:bg-transparent')}
                aria-label="前のチャプター"
                onClick={onPreviousChapter}
              >
                <SkipBack className="size-5 md:size-4" />
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className={cn(playerGhostButtonClass, 'pointer-events-auto order-2 size-11 rounded-full bg-black/35 md:order-none md:size-8 md:rounded-lg md:bg-transparent')}
                aria-label="次のチャプター"
                onClick={onNextChapter}
              >
                <SkipForward className="size-5 md:size-4" />
              </Button>
            </>
          )}
        </div>
      )}
      {/* 端末の音量ボタンで足りるので、スマホにはミュート / 音量を置かない。 */}
      <div className="group/volume hidden items-center md:flex">
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className={playerGhostButtonClass}
          aria-label={muted || volumeLevel === 0 ? 'ミュート解除' : 'ミュート'}
          onClick={onToggleMute}
        >
          {muted || volumeLevel === 0 ? <VolumeX /> : <Volume2 />}
        </Button>
        <input
          aria-label="音量"
          type="range"
          min={0}
          max={1}
          step={0.05}
          value={volumeValue}
          onChange={(event) => onVolumeChange(Number(event.target.value))}
          className="h-6 w-0 opacity-0 transition-all focus-visible:w-16 focus-visible:opacity-100 group-hover/volume:w-16 group-hover/volume:opacity-100 accent-white"
        />
      </div>
      {time !== null && (
        <span data-testid="playback-time" className="shrink-0 px-1 font-mono text-xs whitespace-nowrap md:px-2 md:text-sm">
          {time}
        </span>
      )}
      {/*
        チャプターがある録画だけ名前を出し、押すとプレイヤー内のチャプター一覧（見るだけ）を開く。
        チャプターが無い録画（カット版を含む）は名前も「›」も出さない。
      */}
      {chapterButton !== undefined && (
        <button
          type="button"
          data-testid="playback-chapter"
          className="flex min-h-8 pointer-coarse:min-h-11 min-w-0 pointer-coarse:min-w-11 items-center gap-0.5 rounded px-1 text-xs text-white/85 outline-none hover:text-white focus-visible:ring-2 focus-visible:ring-white md:text-sm"
          {...chapterButton.props}
        >
          <span className="truncate">· {chapterButton.name}</span>
          <ChevronRight className="hidden size-3.5 shrink-0 md:block" />
        </button>
      )}
      <div className="flex-1" />
      {nextEpisode && (
        <Link
          to="/recordings/$id"
          params={{ id: String(nextEpisode.id) }}
          data-testid="next-episode-link"
          aria-label={`次のエピソード: ${nextEpisode.title}`}
          className="inline-flex min-h-9 pointer-coarse:min-h-11 pointer-coarse:min-w-11 shrink-0 items-center gap-1.5 rounded-full px-2 text-xs text-white outline-none hover:bg-white/15 focus-visible:ring-2 focus-visible:ring-white md:bg-white/10 md:px-3"
          onClick={onNextEpisodeNavigate}
        >
          <FastForward className="size-4" aria-hidden />
          <span className="hidden md:inline">次: {formatDate(nextEpisode.startAt)}</span>
        </Link>
      )}
      {onToggleSubtitles && (
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className={cn(
            playerGhostButtonClass,
            mobileActionsPlacement === 'row'
              ? 'shrink-0'
              : 'absolute top-1.5 right-11 pointer-coarse:right-14 md:relative md:top-auto md:right-auto',
            subtitlesEnabled &&
              'after:absolute after:inset-x-2 after:bottom-1 after:h-0.5 after:rounded-full after:bg-orange-400',
          )}
          aria-label="字幕"
          aria-pressed={subtitlesEnabled}
          onClick={onToggleSubtitles}
        >
          <Captions />
        </Button>
      )}
      {showWatched && (
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className={cn(playerGhostButtonClass, watchedValue && 'bg-white/20')}
          // トグルは固定の名前 + aria-pressed で状態を伝える（名前も入れ替えると
          // 「押されている・未視聴に戻す」のように状態が二重に読まれる）。
          aria-label="視聴済み"
          aria-pressed={watchedValue}
          title={watchedValue ? '未視聴に戻す' : '視聴済みにする'}
          disabled={watchedPending || onWatchedAction === undefined}
          onClick={onWatchedAction}
        >
          <Check />
        </Button>
      )}
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className={cn(
          playerGhostButtonClass,
          mobileActionsPlacement === 'row'
            ? 'shrink-0'
            : 'absolute top-1.5 right-1.5 md:static',
          'aria-expanded:bg-white/20 aria-expanded:text-white',
        )}
        {...settingsButton}
      >
        <Settings />
      </Button>
      {pictureInPictureEnabled && (
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className={cn(playerGhostButtonClass, 'hidden md:inline-flex')}
          aria-label={pictureInPicture ? 'ピクチャーインピクチャーを終了' : 'ピクチャーインピクチャー'}
          onClick={onTogglePictureInPicture}
        >
          <PictureInPicture2 />
        </Button>
      )}
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className={playerGhostButtonClass}
        aria-label={isFullscreen ? '全画面を終了' : '全画面表示'}
        onClick={onToggleFullscreen}
      >
        {isFullscreen ? <Minimize /> : <Maximize />}
      </Button>
    </div>
  )
}
