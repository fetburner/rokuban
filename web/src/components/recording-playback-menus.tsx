import {
  useEffect,
  useRef,
  useState,
  type FocusEvent as ReactFocusEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type RefObject,
} from 'react'

import type { ChapterSpan, EncodedAsset } from '@/api/generated'
import type { LiveAudioChoice } from '@/lib/live'
import {
  Activity,
  Captions,
  Check,
  ChevronLeft,
  ChevronRight,
  Gauge,
  PictureInPicture2,
  Scissors,
  Settings,
  SlidersHorizontal,
  Volume2,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { chapterBoundaryMsToSeekSeconds, chapterEntries, chapterEntryIndexAtSeconds } from '@/lib/chapters'
import { formatBytes, formatPlaybackTime } from '@/lib/format'
import { cn } from '@/lib/utils'
import { PLAYBACK_RATES, type PlaybackAudioOption } from '@/components/recording-playback-types'

export type MenuView = 'main' | 'speed' | 'quality' | 'audio'

type ChapterEntry = ReturnType<typeof chapterEntries>[number]

export type PlaybackMenuCoordinatorConfig = {
  frameRef: RefObject<HTMLDivElement | null>
  recordingId?: number
  mobileActionsPlacement: 'row' | 'overlay'
  chapters: ChapterSpan[]
  durationSeconds: number
  currentSeconds: number
  playingCut: boolean
  chapterEditing: boolean
  settings: {
    profile: string
    encodedAssets: EncodedAsset[]
    profileOptions?: readonly { name: string; label?: string }[]
    audioOptions?: readonly PlaybackAudioOption[]
    audioChoice?: LiveAudioChoice
    canChangePlaybackRate: boolean
    settingsLabel: string
    playbackRate: number
    subtitlesEnabled: boolean
    skipEnabled: boolean
    canEditChapters: boolean
    pictureInPictureEnabled: boolean
    pictureInPicture: boolean
  }
  actions: {
    onSelectAudio?: (choice: LiveAudioChoice | undefined) => void
    onSelectProfile: (profile: string) => void
    onRateChange: (rate: number) => void
    onToggleSubtitles: () => void
    onToggleSkip: (enabled: boolean) => void
    onTogglePictureInPicture: () => void
    onEnterChapterEditing?: () => void
    onSeek: (seconds: number) => void
    onControlsActivity: () => void
  }
  onToolbarFocus: (event: ReactFocusEvent<HTMLElement>) => void
  onToolbarBlur: (event: ReactFocusEvent<HTMLElement>) => void
}

type PlaybackMenuSlots = {
  chapterButton: ReactNode
  settingsButton: ReactNode
  hasChapters: boolean
  currentChapterName?: string
  menuLayer: ReactNode
  menuOpen: boolean
  chaptersOpen: boolean
}

/** popoverClass は設定メニューとチャプター一覧が共有する置き場（md 以上は小窓、md 未満は画面下のシート）。 */
function popoverClass(align: 'left' | 'right') {
  return cn(
    'fixed inset-x-0 bottom-0 z-50 max-h-[50dvh] overflow-y-auto rounded-t-2xl bg-card pt-2 pb-[max(1.5rem,env(safe-area-inset-bottom))] text-sm text-foreground shadow-lg',
    'md:absolute md:bottom-18 md:z-30 md:max-h-[calc(100%-5.5rem)] md:w-75 md:rounded-xl md:bg-black/85 md:py-2 md:text-sm md:text-white md:backdrop-blur-sm',
    align === 'right' ? 'md:right-3.5 md:left-auto' : 'md:right-auto md:left-3.5',
  )
}

/** PlaybackMenuCoordinator は両メニューの排他・外側クリック・開いたボタンへのフォーカス復帰を持つ。 */
export function PlaybackMenuCoordinator({
  config,
  children,
}: {
  config: PlaybackMenuCoordinatorConfig
  children: (slots: PlaybackMenuSlots) => ReactNode
}) {
  const {
    frameRef,
    recordingId,
    chapters,
    durationSeconds,
    currentSeconds,
    playingCut,
    chapterEditing,
    settings,
    actions,
    onToolbarFocus,
    onToolbarBlur,
  } = config
  const [menuView, setMenuView] = useState<MenuView | null>(null)
  const [chaptersOpen, setChaptersOpen] = useState(false)
  const menuOpen = menuView !== null
  // 設定メニューとチャプター一覧は同じ置き場（小窓 / シート）を使うので、同時には開かない。
  const popoverOpen = menuOpen || chaptersOpen
  const gearRef = useRef<HTMLButtonElement>(null)
  const chapterButtonRef = useRef<HTMLButtonElement>(null)
  const playerId: number | 'live' = recordingId ?? 'live'
  const hasChapters = !playingCut && chapters.length > 0
  const entries = hasChapters ? chapterEntries(chapters, durationSeconds) : []
  const currentIndex = chapterEntryIndexAtSeconds(entries, currentSeconds)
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

  const chapterButton = currentChapterName !== undefined && (
    <button
      ref={chapterButtonRef}
      type="button"
      data-testid="playback-chapter"
      className="flex min-h-8 pointer-coarse:min-h-11 min-w-0 pointer-coarse:min-w-11 items-center gap-0.5 rounded px-1 text-xs text-white/85 outline-none hover:text-white focus-visible:ring-2 focus-visible:ring-white md:text-sm"
      aria-label={`チャプター: ${currentChapterName}`}
      aria-haspopup="menu"
      aria-expanded={chaptersOpen}
      aria-controls={`chapter-list-${recordingId}`}
      onClick={() => {
        actions.onControlsActivity()
        setMenuView(null)
        setChaptersOpen((open) => !open)
      }}
    >
      <span className="truncate">· {currentChapterName}</span>
      <ChevronRight className="hidden size-3.5 shrink-0 md:block" />
    </button>
  )
  const settingsButton = (
    <Button
      ref={gearRef}
      type="button"
      variant="ghost"
      size="icon"
      className={cn(
        'text-white hover:bg-white/15 hover:text-white',
        config.mobileActionsPlacement === 'row'
          ? 'shrink-0'
          : 'absolute top-1.5 right-1.5 md:static',
        'aria-expanded:bg-white/20 aria-expanded:text-white',
      )}
      aria-label={settings.settingsLabel}
      aria-haspopup="menu"
      aria-expanded={menuOpen}
      aria-controls={`playback-settings-${playerId}`}
      onClick={() => {
        actions.onControlsActivity()
        setChaptersOpen(false)
        setMenuView((view) => (view === null ? 'main' : null))
      }}
    >
      <Settings />
    </Button>
  )
  const menuLayer = (
    <>
      {menuView !== null && (
        <PlaybackSettingsMenu
          id={`playback-settings-${playerId}`}
          view={menuView}
          onViewChange={setMenuView}
          onClose={closeMenu}
          profile={settings.profile}
          encodedAssets={settings.encodedAssets}
          profileOptions={settings.profileOptions}
          audioOptions={settings.audioOptions}
          audioChoice={settings.audioChoice}
          onSelectAudio={actions.onSelectAudio}
          canChangePlaybackRate={settings.canChangePlaybackRate}
          settingsLabel={settings.settingsLabel}
          playbackRate={settings.playbackRate}
          subtitlesEnabled={settings.subtitlesEnabled}
          skipEnabled={settings.skipEnabled}
          showSkip={hasChapters}
          canEditChapters={settings.canEditChapters}
          onEnterChapterEditing={actions.onEnterChapterEditing}
          pictureInPictureEnabled={settings.pictureInPictureEnabled}
          pictureInPicture={settings.pictureInPicture}
          onSelectProfile={actions.onSelectProfile}
          onRateChange={actions.onRateChange}
          onToggleSubtitles={actions.onToggleSubtitles}
          onToggleSkip={actions.onToggleSkip}
          onTogglePictureInPicture={actions.onTogglePictureInPicture}
          onFocusCapture={onToolbarFocus}
          onBlurCapture={onToolbarBlur}
        />
      )}
      {chaptersOpen && hasChapters && (
        <ChapterListMenu
          id={`chapter-list-${playerId}`}
          entries={entries}
          currentIndex={currentIndex}
          onJump={(start) => {
            actions.onSeek(chapterBoundaryMsToSeekSeconds(Math.round(start * 1000)))
            closeChapters(true)
          }}
          onClose={closeChapters}
          onFocusCapture={onToolbarFocus}
          onBlurCapture={onToolbarBlur}
        />
      )}
    </>
  )

  return children({ chapterButton, settingsButton, hasChapters, currentChapterName, menuLayer, menuOpen, chaptersOpen })
}

/** moveMenuFocus は ↑ / ↓ / Home / End で見た目の順に項目を移る。扱ったキーなら true。 */
function moveMenuFocus(key: string, menu: HTMLElement): boolean {
  const items = orderedMenuItems(menu)
  const index = items.indexOf(document.activeElement as HTMLElement)
  const focusAt = (i: number) => items[(i + items.length) % items.length]?.focus()
  switch (key) {
    case 'ArrowDown':
      focusAt(index + 1)
      return true
    case 'ArrowUp':
      focusAt(index < 0 ? -1 : index - 1)
      return true
    case 'Home':
      focusAt(0)
      return true
    case 'End':
      focusAt(-1)
      return true
    default:
      return false
  }
}

type ChapterListMenuProps = {
  id: string
  entries: ChapterEntry[]
  currentIndex: number
  onJump: (start: number) => void
  onClose: (focusButton: boolean) => void
  onFocusCapture: (event: ReactFocusEvent<HTMLElement>) => void
  onBlurCapture: (event: ReactFocusEvent<HTMLElement>) => void
}

/**
 * ChapterListMenu は時刻の横のチャプター名から開く、見るためのチャプター一覧。設定メニューと同じ
 * 置き場に「時刻・チャプター名」を時刻順に並べ、いまのチャプターに ✓ を付ける。行を押すとその位置へ
 * 飛ぶ。編集の操作は置かない（チャプターを直す入口は別に持つ）。
 */
export function ChapterListMenu({ id, entries, currentIndex, onJump, onClose, onFocusCapture, onBlurCapture }: ChapterListMenuProps) {
  const menuRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const menu = menuRef.current
    if (!menu) return
    ;(menu.querySelector<HTMLElement>('[aria-checked="true"]') ?? orderedMenuItems(menu)[0])?.focus()
  }, [])
  return (
    <>
      <div data-testid="playback-settings-scrim" aria-hidden className="fixed inset-0 z-40 bg-black/45 md:hidden" />
      <div
        ref={menuRef}
        id={id}
        role="menu"
        aria-label="チャプター"
        data-testid="chapter-list"
        data-player-popover
        className={popoverClass('left')}
        onKeyDown={(event) => {
          const menu = menuRef.current
          if (!menu) return
          if (event.key === 'Escape') onClose(true)
          else if (!moveMenuFocus(event.key, menu)) return
          event.preventDefault()
          event.stopPropagation()
        }}
        onFocusCapture={onFocusCapture}
        onBlurCapture={onBlurCapture}
      >
        <div aria-hidden className="mx-auto mt-1 mb-2 h-1 w-9 rounded-full bg-border md:hidden" />
        {entries.map((entry, index) => (
          <button
            key={`${entry.start}-${entry.end}`}
            type="button"
            role="menuitemradio"
            aria-checked={index === currentIndex}
            className="flex min-h-12 w-full items-center gap-3 px-5 text-left outline-none active:bg-muted focus-visible:bg-muted md:min-h-10 md:px-4 md:hover:bg-white/10 md:focus-visible:bg-white/15 md:active:bg-white/15"
            onClick={() => onJump(entry.start)}
          >
            <span className="flex w-5 shrink-0 justify-center">
              {index === currentIndex && <Check className="size-5" aria-hidden />}
            </span>
            <span className="w-14 shrink-0 font-mono text-xs text-muted-foreground md:text-white/70">
              {formatPlaybackTime(entry.start)}
            </span>
            <span className="flex-1 truncate">{entry.label}</span>
          </button>
        ))}
      </div>
    </>
  )
}

type PlaybackSettingsMenuProps = {
  id: string
  view: MenuView
  onViewChange: (view: MenuView) => void
  onClose: (focusGear: boolean) => void
  profile: string
  encodedAssets: EncodedAsset[]
  profileOptions?: readonly { name: string; label?: string }[]
  audioOptions?: readonly PlaybackAudioOption[]
  audioChoice?: LiveAudioChoice
  onSelectAudio?: (choice: LiveAudioChoice | undefined) => void
  canChangePlaybackRate: boolean
  settingsLabel: string
  playbackRate: number
  subtitlesEnabled: boolean
  skipEnabled: boolean
  showSkip: boolean
  canEditChapters: boolean
  onEnterChapterEditing?: () => void
  pictureInPictureEnabled: boolean
  pictureInPicture: boolean
  onSelectProfile: (profile: string) => void
  onRateChange: (rate: number) => void
  onToggleSubtitles: () => void
  onToggleSkip: (enabled: boolean) => void
  onTogglePictureInPicture: () => void
  onFocusCapture: (event: ReactFocusEvent<HTMLElement>) => void
  onBlurCapture: (event: ReactFocusEvent<HTMLElement>) => void
}

/**
 * PlaybackSettingsMenu は「アイコン・項目名・現在値 ›」の行リスト。2 択はスイッチ、3 択以上は
 * 「›」で同じ枠の中身を「‹ 見出し」+ 選択肢へ差し替える。md 以上は歯車の真上の黒い小窓、
 * md 未満は画面の下からのシート（背後に幕）になる。
 */
export function PlaybackSettingsMenu({
  id,
  view,
  onViewChange,
  onClose,
  profile,
  encodedAssets,
  profileOptions,
  audioOptions,
  audioChoice,
  onSelectAudio,
  canChangePlaybackRate,
  settingsLabel,
  playbackRate,
  subtitlesEnabled,
  skipEnabled,
  showSkip,
  canEditChapters,
  onEnterChapterEditing,
  pictureInPictureEnabled,
  pictureInPicture,
  onSelectProfile,
  onRateChange,
  onToggleSubtitles,
  onToggleSkip,
  onTogglePictureInPicture,
  onFocusCapture,
  onBlurCapture,
}: PlaybackSettingsMenuProps) {
  const menuRef = useRef<HTMLDivElement>(null)
  // 下の階層から戻ったとき、入ったときの行にフォーカスを戻す。
  const [returnRow, setReturnRow] = useState<MenuView | null>(null)

  // 階層が替わるたびに、印の付いた項目（戻り先の行・選択中の選択肢）か見た目で先頭の項目へ。
  useEffect(() => {
    const menu = menuRef.current
    if (!menu) return
    const marked = menu.querySelector<HTMLElement>('[data-menu-focus="true"]')
    ;(marked ?? orderedMenuItems(menu)[0])?.focus()
  }, [view])

  const enter = (next: MenuView) => onViewChange(next)
  const back = () => {
    setReturnRow(view)
    onViewChange('main')
  }
  const choose = (apply: () => void) => {
    apply()
    onClose(true)
  }

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const menu = menuRef.current
    if (!menu) return
    if (moveMenuFocus(event.key, menu)) {
      event.preventDefault()
      event.stopPropagation()
      return
    }
    switch (event.key) {
      case 'Escape':
        if (view === 'main') onClose(true)
        else back()
        break
      case 'ArrowLeft':
        if (view === 'main') return
        back()
        break
      case 'ArrowRight': {
        const submenu = (document.activeElement as HTMLElement | null)?.dataset.submenu as MenuView | undefined
        if (view !== 'main' || submenu === undefined) return
        if ((document.activeElement as HTMLElement).getAttribute('aria-disabled') === 'true') break
        enter(submenu)
        break
      }
      default:
        return
    }
    event.preventDefault()
    event.stopPropagation()
  }

  const selectedAsset = encodedAssets.find((asset) => asset.profile === profile)
  const selectedLiveProfile = profileOptions?.find((option) => option.name === profile)
  const selectedProfileLabel = profileOptions !== undefined
    ? selectedLiveProfile?.label ?? profile
    : selectedAsset ? assetLabel(selectedAsset) : profile
  const showQuality = profileOptions !== undefined
    ? (profileOptions?.length ?? 0) > 1
    : encodedAssets.length > 0
  const selectedAudioLabel = audioOptions?.find((option) => option.value === audioChoice)?.label ?? '標準'
  const rates = PLAYBACK_RATES.includes(playbackRate) ? PLAYBACK_RATES : [...PLAYBACK_RATES, playbackRate].sort((a, b) => a - b)
  const row =
    'flex min-h-13 w-full items-center gap-4 px-5 text-left outline-none active:bg-muted focus-visible:bg-muted md:min-h-11 md:gap-3.5 md:px-4 md:hover:bg-white/10 md:focus-visible:bg-white/15 md:active:bg-white/15'
  const value = 'flex shrink-0 items-center gap-1 text-sm text-muted-foreground md:text-white/70'
  const header =
    'flex h-12 w-full items-center gap-2.5 border-b border-border px-3 font-semibold outline-none focus-visible:bg-muted md:mb-1 md:h-11 md:border-white/15 md:focus-visible:bg-white/15'
  const option = cn(row, 'min-h-12 md:min-h-10 md:gap-3')

  const submenuRow = (
    key: 'speed' | 'quality' | 'audio',
    icon: ReactNode,
    label: string,
    current: string,
  ) => (
    <button
      type="button"
      role="menuitem"
      aria-label={label}
      aria-describedby={`${id}-${key}-value`}
      data-submenu={key}
      data-menu-focus={returnRow === key ? 'true' : undefined}
      className={row}
      onClick={() => enter(key)}
    >
      {icon}
      <span className="flex-1">{label}</span>
      <span id={`${id}-${key}-value`} className={value}>
        {current}
        <ChevronRight className="size-4" aria-hidden />
      </span>
    </button>
  )
  const switchRow = (icon: ReactNode, label: string, checked: boolean, toggle: () => void) => (
    <button
      type="button"
      role="menuitemcheckbox"
      aria-label={label}
      aria-checked={checked}
      className={row}
      onClick={toggle}
    >
      {icon}
      <span className="flex-1">{label}</span>
      <span
        aria-hidden
        className={cn(
          'relative h-5 w-9 shrink-0 rounded-full transition-colors',
          checked ? 'bg-orange-400' : 'bg-input md:bg-white/30',
        )}
      >
        <span
          className={cn(
            'absolute top-0.5 size-4 rounded-full bg-white shadow-sm transition-[left]',
            checked ? 'left-4.5' : 'left-0.5',
          )}
        />
      </span>
    </button>
  )
  const backRow = (label: string) => (
    <button type="button" role="menuitem" aria-label={`戻る（${label}）`} className={header} onClick={back}>
      <ChevronLeft className="size-5" aria-hidden />
      {label}
    </button>
  )
  const radioRow = (key: string, label: string, selected: boolean, apply: () => void, size?: string) => (
    <button
      key={key}
      type="button"
      role="menuitemradio"
      aria-checked={selected}
      data-menu-focus={selected ? 'true' : undefined}
      className={option}
      onClick={() => choose(apply)}
    >
      <span className="flex w-5 shrink-0 justify-center">{selected && <Check className="size-5" aria-hidden />}</span>
      <span className="flex-1">{label}</span>
      {size !== undefined && <span className="shrink-0 font-mono text-xs text-muted-foreground md:text-white/60">{size}</span>}
    </button>
  )
  const icon = 'size-5 shrink-0'
  const qualityRow = showQuality && submenuRow(
    'quality',
    <SlidersHorizontal className={icon} aria-hidden />,
    '画質',
    selectedProfileLabel,
  )
  const audioRow = (audioOptions?.length ?? 0) > 0 && submenuRow(
    'audio',
    <Volume2 className={icon} aria-hidden />,
    '音声',
    selectedAudioLabel,
  )
  const speedRow = canChangePlaybackRate && submenuRow(
    'speed',
    <Gauge className={icon} aria-hidden />,
    '再生速度',
    rateLabel(playbackRate),
  )
  const subtitlesRow = switchRow(<Captions className={icon} aria-hidden />, '字幕', subtitlesEnabled, onToggleSubtitles)
  const skipRow = showSkip && switchRow(
    <Activity className={icon} aria-hidden />,
    'CM を飛ばす',
    skipEnabled,
    () => onToggleSkip(!skipEnabled),
  )
  const chapterEditRow = canEditChapters && (
    <button
      type="button"
      role="menuitem"
      aria-label="チャプターを直す"
      className={row}
      onClick={() => {
        onClose(false)
        onEnterChapterEditing?.()
      }}
    >
      <Scissors className={icon} aria-hidden />
      <span className="flex-1">チャプターを直す</span>
    </button>
  )

  return (
    <>
      <div
        data-testid="playback-settings-scrim"
        aria-hidden
        className="fixed inset-0 z-40 bg-black/45 md:hidden"
      />
      <div
        ref={menuRef}
        id={id}
        role="menu"
        aria-label={view === 'main' ? settingsLabel : view === 'speed' ? '再生速度' : view === 'quality' ? '画質' : '音声'}
        data-testid="playback-settings"
        data-player-popover
        className={popoverClass('right')}
        onKeyDown={onKeyDown}
        onFocusCapture={onFocusCapture}
        onBlurCapture={onBlurCapture}
      >
        <div aria-hidden className="mx-auto mt-1 mb-2 h-1 w-9 rounded-full bg-border md:hidden" />
        {view === 'main' && (
          <>
            {/* デスクトップは CM・字幕・再生速度・（音声）・画質の順で、画質を歯車に近い最下段に置く。
                スマホのシートは画質を一番上に置く（ラフ）。並びだけを CSS で逆にするので、音声は
                どちらでも画質の隣（デスクトップは直前、スマホは直後）に入る。 */}
            <div role="none" className="flex flex-col-reverse md:flex-col">
              {skipRow}
              {subtitlesRow}
              {speedRow}
              {audioRow}
              {qualityRow}
            </div>
            {pictureInPictureEnabled && (
              <>
                <div role="separator" className="my-1 border-t border-border md:hidden" />
                <button
                  type="button"
                  role="menuitem"
                  className={cn(row, 'md:hidden')}
                  onClick={() => choose(onTogglePictureInPicture)}
                >
                  <PictureInPicture2 className={icon} aria-hidden />
                  <span className="flex-1">
                    {pictureInPicture ? 'ピクチャー・イン・ピクチャーを終了' : 'ピクチャー・イン・ピクチャー'}
                  </span>
                </button>
              </>
            )}
            {chapterEditRow && (
              <>
                <div role="separator" className="my-1 border-t border-border" />
                {chapterEditRow}
              </>
            )}
          </>
        )}
        {view === 'speed' && (
          <>
            {backRow('再生速度')}
            {rates.map((rate) =>
              radioRow(String(rate), rateLabel(rate), rate === playbackRate, () => onRateChange(rate)),
            )}
          </>
        )}
        {view === 'quality' && (
          <>
            {backRow('画質')}
            {profileOptions !== undefined
              ? profileOptions?.map((option) =>
                  radioRow(option.name, option.label ?? option.name, option.name === profile, () => onSelectProfile(option.name)),
                )
              : encodedAssets.map((asset) =>
                  radioRow(
                    asset.profile,
                    assetLabel(asset),
                    asset.profile === profile,
                    () => onSelectProfile(asset.profile),
                    // サイズが取れない資産も選択肢は隠さず、サイズだけ省く（値札の規律）。
                    asset.sizeBytes === undefined ? undefined : formatBytes(asset.sizeBytes),
                  ),
                )}
          </>
        )}
        {view === 'audio' && (
          <>
            {backRow('音声')}
            {audioOptions?.map(({ value: choice, label }) =>
              radioRow(
                choice ?? 'standard',
                label,
                audioChoice === choice,
                () => onSelectAudio?.(choice),
              ),
            )}
          </>
        )}
      </div>
    </>
  )
}

/** orderedMenuItems は表示中のメニュー項目を見た目の上から順に返す（スマホは並びを CSS で逆にしている）。 */
function orderedMenuItems(menu: HTMLElement): HTMLElement[] {
  const all = Array.from(menu.querySelectorAll<HTMLElement>('[role^="menuitem"]'))
  const shown = all.filter((el) => el.getClientRects().length > 0)
  // レイアウトの無い環境（jsdom）では全項目が 0 矩形になるので、DOM 順のまま使う。
  if (shown.length === 0) return all
  return shown.sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top)
}

function rateLabel(rate: number): string {
  return rate === 1 ? '標準' : `${rate}x`
}

function assetLabel(asset: EncodedAsset): string {
  return asset.cut === true ? `カット版（${asset.profile}）` : asset.profile
}
