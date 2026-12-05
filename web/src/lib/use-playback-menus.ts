import { useEffect, useRef, useState, type FocusEvent as ReactFocusEvent, type RefObject } from 'react'

import type { ChapterSpan, EncodedAsset } from '@/api/generated'
import type { LiveAudioChoice } from '@/lib/live'
import { chapterEntries, chapterEntryIndexAtSeconds } from '@/lib/chapters'
import type { PlaybackAudioOption } from '@/components/recording-playback-types'

/** 設定メニューの階層。`main` が行リストで、残りは「›」で入る下の階層。 */
export type MenuView = 'main' | 'speed' | 'quality' | 'audio'

/** PlaybackMenusConfig は usePlaybackMenus に渡す、メニューに出す現在値と、選んだときに呼ぶ処理。 */
export type PlaybackMenusConfig = {
  frameRef: RefObject<HTMLDivElement | null>
  recordingId?: number
  chapters: ChapterSpan[]
  durationSeconds: number
  playingCut: boolean
  chapterEditing?: boolean
  canEditChapters?: boolean
  onEnterChapterEditing?: () => void
  profile?: string
  encodedAssets: EncodedAsset[]
  audioOptions?: readonly PlaybackAudioOption[]
  audioChoice?: LiveAudioChoice
  onSelectAudio?: (choice: LiveAudioChoice | undefined) => void
  canChangePlaybackRate: boolean
  settingsLabel?: string
  playbackRate: number
  /** 字幕の操作を出すときだけ渡す。省略すると字幕の行を出さない。 */
  subtitlesEnabled?: boolean
  skipEnabled: boolean
  pictureInPicture: boolean
  onSelectProfile?: (profile: string) => void
  onRateChange: (rate: number) => void
  onToggleSubtitles?: () => void
  /** 文字スーパーの操作を出すときだけ渡す。省略すると文字スーパーの行を出さない（encoded の再生）。 */
  superimposeEnabled?: boolean
  onToggleSuperimpose?: () => void
  onToggleSkip: (enabled: boolean) => void
  onTogglePictureInPicture: () => void
  onSeek: (seconds: number) => void
  onControlsActivity: () => void
  onToolbarFocus: (event: ReactFocusEvent<HTMLElement>) => void
  onToolbarBlur: (event: ReactFocusEvent<HTMLElement>) => void
}

/** PlaybackMenuButtonProps は設定の歯車とチャプター名のボタンに付ける ref、aria 属性、押したときの処理。 */
type PlaybackMenuButtonProps = {
  ref: RefObject<HTMLButtonElement | null>
  'aria-label': string
  'aria-haspopup': 'menu'
  'aria-expanded': boolean
  'aria-controls': string
  onClick: () => void
}

/** usePlaybackMenus は設定メニューとチャプター一覧の開閉と、閉じたときにフォーカスを戻すボタンを持つ。 */
export function usePlaybackMenus(
  config: PlaybackMenusConfig,
  { seconds, pictureInPictureEnabled }: { seconds: number; pictureInPictureEnabled: boolean },
) {
  const {
    frameRef,
    recordingId,
    chapters,
    durationSeconds,
    playingCut,
    chapterEditing,
    canEditChapters = false,
    settingsLabel = '再生設定',
    onControlsActivity,
  } = config
  const [menuView, setMenuView] = useState<MenuView | null>(null)
  const [chaptersOpen, setChaptersOpen] = useState(false)
  const menuOpen = menuView !== null
  // 設定メニューとチャプター一覧は同じ置き場（小窓 / シート）を使うので、同時には開かない。
  const popoverOpen = menuOpen || chaptersOpen
  const gearRef = useRef<HTMLButtonElement>(null)
  const chapterButtonRef = useRef<HTMLButtonElement>(null)
  const playerId: number | 'live' = recordingId ?? 'live'
  const settingsId = `playback-settings-${playerId}`
  const chapterListId = `chapter-list-${playerId}`
  const hasChapters = !playingCut && chapters.length > 0
  // 区間の隙間が本編（chapters は本編の区間を持たない。recording-player.tsx の props 注記）。
  const entries = hasChapters ? chapterEntries(chapters, durationSeconds) : []
  const currentIndex = chapterEntryIndexAtSeconds(entries, seconds)
  const currentChapterName = hasChapters || chapterEditing
    ? (entries[currentIndex]?.label ?? '本編')
    : undefined
  const closeMenu = (focusGear: boolean) => {
    setMenuView(null)
    if (focusGear) gearRef.current?.focus()
  }
  const closeChapters = (focusButton: boolean) => {
    setChaptersOpen(false)
    if (focusButton) chapterButtonRef.current?.focus()
  }

  // 開いている小窓の外を押したら閉じる（開いた本人のボタンは自分で開閉するので除く）。
  // スマホの幕もここで閉じる。
  useEffect(() => {
    if (!popoverOpen) return
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node
      const popover = frameRef.current?.querySelector('[data-player-popover]')
      if (popover?.contains(target) || gearRef.current?.contains(target) || chapterButtonRef.current?.contains(target)) {
        return
      }
      setMenuView(null)
      setChaptersOpen(false)
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    return () => document.removeEventListener('pointerdown', onPointerDown, true)
  }, [popoverOpen, frameRef])

  const chapterButton = currentChapterName === undefined ? undefined : {
    name: currentChapterName,
    props: {
      ref: chapterButtonRef,
      'aria-label': `チャプター: ${currentChapterName}`,
      'aria-haspopup': 'menu',
      'aria-expanded': chaptersOpen,
      'aria-controls': chapterListId,
      onClick: () => {
        onControlsActivity()
        setMenuView(null)
        setChaptersOpen((open) => !open)
      },
    } satisfies PlaybackMenuButtonProps,
  }
  const settingsButton: PlaybackMenuButtonProps = {
    ref: gearRef,
    'aria-label': settingsLabel,
    'aria-haspopup': 'menu',
    'aria-expanded': menuOpen,
    'aria-controls': settingsId,
    onClick: () => {
      onControlsActivity()
      setChaptersOpen(false)
      setMenuView((view) => (view === null ? 'main' : null))
    },
  }

  return {
    config: { ...config, canEditChapters, settingsLabel },
    pictureInPictureEnabled,
    menuView,
    setMenuView,
    menuOpen,
    chaptersOpen,
    hasChapters,
    entries,
    currentIndex,
    currentChapterName,
    chapterButton,
    settingsButton,
    settingsId,
    chapterListId,
    closeMenu,
    closeChapters,
  }
}
