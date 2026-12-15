import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'

import {
  programIdentity,
  siteServiceKey,
  type SiteProgram,
  type SiteService,
} from '@/lib/all-sites-services'
import {
  axisHeightPx,
  epgColumnWidthPx,
  groupProgramsByService,
  hasLoadingRangeToward,
  hourTicks,
  neighborProgram,
  scaledScrollTopPx,
  spanToPx,
  timeToPx,
  visibleColumnRange,
  visibleTimeWindow,
  type GridNavigationDirection,
  type PlacedProgram,
  type TimeAxis,
  type UnloadedRange,
} from '@/lib/epg-grid'
import { Skeleton } from '@/components/page'
import { Button } from '@/components/ui/button'
import { formatTime } from '@/lib/format'
import { genreLabel, genreTint } from '@/lib/genre'
import { useNow } from '@/lib/use-now'
import { cn } from '@/lib/utils'

/** 時間軸（左端の目盛り列）の幅。 */
const gutterWidthPx = 56

/** サービス名を出すヘッダ行の高さ。 */
const headerHeightPx = 36

/**
 * 画面外にも描いておく高さ。スクロール中に空白が見えないための余白で、
 * 大きくすると DOM 数が増える。
 */
const overscanPx = 400

/** 画面外にも描いておく列数（左右それぞれ）。 */
const overscanColumns = 1

/**
 * 現在時刻インジケータを動かす間隔。ずれの見た目の大きさは縮尺に依存する
 * （既定の 120px/時なら 30 秒で 1px、最大の 480px/時でも 4px）ので、30 秒で足りる。
 */
const clockIntervalMs = 30_000

/**
 * 概要を出せる最小セル高。時刻 12px + 題名 16px × 2 行 + 概要 16px × 2 行に、
 * padding・行間と予約札を避ける余白を加えた 108px。
 */
const descriptionMinHeightPx = 108

/**
 * ジャンルを出せる最小セル高。概要までの 108px にジャンル 16px と行間、
 * 下端で切れない余白を加えた 150px。
 */
const genreMinHeightPx = 150

/**
 * スキップ意図を文字の札で出せる最小セル高。これ未満ではセルの高さを超えない
 * 右端の状態マーカーに切り替える（5 分セルでも印を残し、本文は切らない）。
 */
const skipIntentBadgeMinHeightPx = 24

type Viewport = {
  top: number
  left: number
  width: number
  height: number
}

/** 初回計測までの間に使う viewport。この間は visibleServices を空にして、セルとサービス見出しを描かない。 */
const emptyViewport: Viewport = { top: 0, left: 0, width: 0, height: 0 }

/**
 * focusProgramCell は目的の番組までスクロールし、そのセルが DOM にあれば
 * フォーカスして true を返す。仮想化でまだ描かれていなければ false。
 */
function focusProgramCell(
  scroller: HTMLDivElement,
  target: PlacedProgram<SiteProgram>,
  services: readonly SiteService[],
  axis: TimeAxis,
  columnWidthPx: number,
): boolean {
  scrollProgramIntoView(scroller, target, services, axis, columnWidthPx)
  const targetCell = programCellForProgram(scroller, target.program)
  if (!targetCell) return false
  targetCell.focus({ preventScroll: true })
  return true
}

/** 未取得の区間が無いときの既定値。描画ごとに新しい配列を作ると、それに依存する effect が毎回走る。 */
const noUnloadedRanges: readonly UnloadedRange[] = []

/** フォーカス移動後に目的セルを DOM から探すための identity。 */
function programCellIdentity(program: SiteProgram): string {
  return programIdentity(program.site, program.programId)
}

/** 現在フォーカスしているセルを、仮想化前の番組データから引く。 */
function placedProgramForCell(
  placedByService: ReadonlyMap<string, readonly PlacedProgram<SiteProgram>[]>,
  cell: HTMLElement,
): PlacedProgram<SiteProgram> | null {
  const site = cell.dataset.site
  const programId = Number(cell.dataset.programId)
  if (!site || !Number.isFinite(programId)) return null
  const identity = programIdentity(site, programId)
  for (const candidates of placedByService.values()) {
    const placed = candidates.find((candidate) => programCellIdentity(candidate.program) === identity)
    if (placed) return placed
  }
  return null
}

/** 仮想化されたセルを identity で DOM から探す。 */
function programCellForProgram(root: HTMLElement, program: SiteProgram): HTMLButtonElement | null {
  const identity = programCellIdentity(program)
  for (const cell of root.querySelectorAll<HTMLButtonElement>('[data-testid="program-grid-cell"]')) {
    const site = cell.dataset.site
    const programId = Number(cell.dataset.programId)
    if (site && Number.isFinite(programId) && programIdentity(site, programId) === identity) return cell
  }
  return null
}

/**
 * 目的セルが現在の可視範囲から外れていれば、セルを出せる位置までスクロールする。
 *
 * 縦軸は sticky header の下から見えるため、セルの top は header 分を加えて判定する。
 * 横軸は sticky gutter の右側から見えるため、サービス列の座標から gutter 分を
 * 除いて判定する。ここでは DOM の存在を判定材料にせず、番組とサービスの座標だけを
 * 使うので、仮想化で目的セルがまだ無くても先にスクロールできる。
 */
function scrollProgramIntoView(
  scroller: HTMLDivElement,
  program: PlacedProgram<SiteProgram>,
  services: readonly SiteService[],
  axis: TimeAxis,
  columnWidthPx: number,
): void {
  const programTopPx = headerHeightPx + timeToPx(axis, program.startMs)
  const programBottomPx = headerHeightPx + timeToPx(axis, program.endMs)
  const visibleTopPx = scroller.scrollTop + headerHeightPx
  const visibleBottomPx = scroller.scrollTop + scroller.clientHeight

  if (programTopPx < visibleTopPx) {
    scroller.scrollTop = Math.max(0, timeToPx(axis, program.startMs))
  } else if (programBottomPx > visibleBottomPx) {
    // 対象が可視高さより高い番組だと、下端に合わせる素朴な計算
    // （programBottomPx - clientHeight）は上端（開始時刻・番組名を描く行）を
    // header の上へ押し出してしまう。上端を header の直下に置く scrollTop
    // （timeToPx(axis, program.startMs)）を下回らないよう clamp する。
    scroller.scrollTop = Math.max(
      0,
      Math.min(programBottomPx - scroller.clientHeight, timeToPx(axis, program.startMs)),
    )
  }

  const serviceIndex = services.findIndex(
    (service) =>
      siteServiceKey(service.site, service.networkId, service.serviceId) ===
      siteServiceKey(program.program.site, program.program.networkId, program.program.serviceId),
  )
  if (serviceIndex < 0 || columnWidthPx <= 0) return

  const targetLeftPx = serviceIndex * columnWidthPx
  const targetRightPx = targetLeftPx + columnWidthPx
  const visibleColumnWidthPx = Math.max(0, scroller.clientWidth - gutterWidthPx)
  const visibleLeftPx = scroller.scrollLeft
  const visibleRightPx = visibleLeftPx + visibleColumnWidthPx
  if (targetLeftPx < visibleLeftPx) {
    scroller.scrollLeft = targetLeftPx
  } else if (targetRightPx > visibleRightPx) {
    scroller.scrollLeft = Math.max(0, targetRightPx - visibleColumnWidthPx)
  }
}

/** 凡例に出す、淡色を持つ ARIB 大分類。予備・拡張・その他は無彩色なので含めない。 */
const tintedGenreCodes = Array.from({ length: 12 }, (_, code) => code)

/** GenreLegend は番組セルの淡色とジャンル名を示し、条件レンズの入口にもなる。 */
export function GenreLegend({
  selectedGenres,
  onToggle,
}: {
  selectedGenres: ReadonlySet<number>
  onToggle: (genre: number) => void
}): React.ReactElement {
  return (
    <ul
      aria-label="ジャンル凡例"
      className="flex shrink-0 flex-wrap gap-1 border-b border-border px-4 py-2"
    >
      {tintedGenreCodes.map((code) => (
        <li key={code}>
          <button
            type="button"
            aria-pressed={selectedGenres.has(code)}
            data-testid={`genre-filter-${code}`}
            onClick={() => onToggle(code)}
            className={cn(
              'rounded-full border px-2 py-1 text-xs leading-none',
              genreTint(code),
              selectedGenres.has(code) && 'ring-1 ring-primary',
            )}
          >
            {genreLabel(code)}
          </button>
        </li>
      ))}
    </ul>
  )
}

/**
 * ProgramGrid はサービス x 時間の 2 次元番組表。
 *
 * このコンポーネントの責務は座標の写像（lib/epg-grid.ts）を DOM に置くことだけで、
 * どの番組・どのサービスを渡すかは呼び出し側が決める。
 *
 * ## 仮想化
 *
 * ライブラリを入れずに 2 軸とも自前で間引く。理由は縦軸がリストではないこと:
 * 時間軸は連続量で、番組セルは複数の目盛りをまたぐ「区間」なので、行の並びを
 * 前提とする仮想化ライブラリの模型に乗らない。可視判定は
 * `visibleTimeWindow` / `visibleColumnRange` という純関数 2 つに落ちるので、
 * ライブラリを入れるより検証しやすい。
 *
 * ## ヘッダの固定
 *
 * スクロール容器は 1 つだけにして、サービス名の行と時間軸の列を `position: sticky`
 * で固定する。スクロール位置を JS で同期させる実装（容器を 3 つに分ける方式）に
 * すると、慣性スクロール中にヘッダが遅れる経路を自前で持つことになる。
 *
 * ## 帯を重ねる余地
 *
 * M2-10 の容量超過は「番組ではなく区間」に描く（docs/frontend.md）。全チャンネルを
 * 縦断する帯を置くための層を `overlay` として開けてあり、そこに渡される軸で
 * `spanToPx` を呼べば番組セルと同じ座標系に乗る。現在時刻インジケータが
 * その最初の利用者。
 *
 * 帯の**見えるラベル**だけは別の層 `gutterOverlay` に置く。時間軸列（左端の
 * `21:00` 等が並ぶ列）は局の列とは別の DOM 部分木なので、帯の見えるラベルを
 * ここに出せば番組セルの時刻文字と重なりようがない（issue #460。局の列の中に
 * 出すと帯の上端が番組セルの上端と重なったときに衝突する）。
 */
export function ProgramGrid({
  services,
  programs,
  axis,
  reservationByProgramId,
  selectedProgramId,
  onSelect,
  now,
  nowSnapshot,
  preserveTimeOnAxisAdvance = false,
  scrollToMs,
  overlay,
  siteOverlay,
  gutterOverlay,
  showSite = false,
  matchedProgramIds,
  unloadedRanges = noUnloadedRanges,
  onRetryUnloaded,
}: {
  /** 列。渡された順に左から並べる（並び順は lib/epg-grid.ts の orderServices）。 */
  services: SiteService[]
  programs: SiteProgram[]
  axis: TimeAxis
  reservationByProgramId: ReadonlySet<string>
  selectedProgramId: string | null
  onSelect: (program: SiteProgram) => void
  /** 現在時刻。省略すると内部の時計を使う（テストから固定するための口）。 */
  now?: number
  /** 親の再レンダー時刻。内部時計より新しい場合、境界直後の表示に使う。 */
  nowSnapshot?: number
  /** 今日の時間窓が進むとき、同じ絶対時刻が画面に残るようスクロール位置を移す。 */
  preserveTimeOnAxisAdvance?: boolean
  /**
   * 軸が変わったときの初期スクロール先（epoch ms）。省略すると「今」に
   * スクロールする既定の挙動（下記 useLayoutEffect）のまま。容量不足バッジ
   * （`components/capacity-shortfall-badge.tsx`）から「この時間帯」への導線
   * （issue #233 M6-5）が、軸の外の時刻を渡すこともある --- その場合は「今」と
   * 同じフォールバック（先頭。`inAxis` が false になる分岐）に落ちる。
   */
  scrollToMs?: number
  /** 複数 site のとき、ヘッダへ可視の site 名を出す。 */
  showSite?: boolean
  /** 検索 API が返した site:programId。未取得・失敗・条件なしでは undefined。 */
  matchedProgramIds?: ReadonlySet<string>
  /** 全チャンネル縦断の帯を重ねる層。軸を受け取って絶対配置の要素を返す。 */
  overlay?: (axis: TimeAxis) => React.ReactNode
  /**
   * 同じ site の連続した列領域ごとにクリップして重ねる層。
   *
   * `isFirstRunForSite` は、この走がその site の中で最初に現れる走かどうか。
   * `orderServices` は種別を最外に持つので、GR + BS を両方持つ site は 2 本の
   * 走を持つ（issue #460 再レビュー）。読み上げ用の文言（`sr-only`）を走ごとに
   * 出す実装だと、その本数ぶん重複して読み上げられてしまうため、
   * 呼び出し側（`CapacityBands`）はこれを見て 1 site につき 1 回だけ出す。
   */
  siteOverlay?: (axis: TimeAxis, site: string, isFirstRunForSite: boolean) => React.ReactNode
  /**
   * 時間軸列（gutter）に重ねる層。帯の見えるラベルなど、局の列の番組セルと
   * 衝突させたくない要素をここに置く（issue #460）。軸を受け取って絶対配置の
   * 要素を返す点は `overlay` と同じ --- 座標系（`spanToPx` の top）も共有する。
   */
  gutterOverlay?: (axis: TimeAxis) => React.ReactNode
  /**
   * 軸のうちまだ番組が届いていない区間。読み込み中は骨組み表示の縞をセルの下に
   * 敷き、帯が見えている間は画面上端に「読み込み中」の札を留める。失敗した区間には
   * 再試行の札を出す。
   */
  unloadedRanges?: readonly UnloadedRange[]
  /** 失敗した区間の再試行。 */
  onRetryUnloaded?: () => void
}) {
  const scrollerRef = useRef<HTMLDivElement>(null)
  const pendingFocusRef = useRef<PlacedProgram<SiteProgram> | null>(null)
  // 未取得の区間の手前で押された矢印キー。区間が届いたら移動をやり直す。
  const deferredMoveRef = useRef<{
    from: PlacedProgram<SiteProgram>
    direction: GridNavigationDirection
  } | null>(null)
  // null は初回計測の前だけを表し、計測結果の幅や高さが 0 の場合と区別する。
  const [measuredViewport, setViewport] = useState<Viewport | null>(null)
  const viewport = measuredViewport ?? emptyViewport
  const clock = useNow({ intervalMs: clockIntervalMs, active: now === undefined })
  const currentMs = now ?? Math.max(clock, nowSnapshot ?? clock)

  const measure = useCallback(() => {
    const el = scrollerRef.current
    if (!el) return
    setViewport((prev) =>
      prev !== null &&
      prev.top === el.scrollTop &&
      prev.left === el.scrollLeft &&
      prev.width === el.clientWidth &&
      prev.height === el.clientHeight
        ? prev
        : {
            top: el.scrollTop,
            left: el.scrollLeft,
            width: el.clientWidth,
            height: el.clientHeight,
          },
    )
  }, [])

  useLayoutEffect(measure, [measure])

  useEffect(() => {
    const el = scrollerRef.current
    if (!el) return
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [measure])

  // 開いた直後は「今」（または `scrollToMs` が指す時刻）が見えている方が
  // 有用なので、そこまでスクロールしておく。日付を変えたときはやり直すが、
  // 「今日」のローリング窓が進んだときは、絶対時刻を保つため同量だけ位置を移す。
  //
  // 縮尺だけが変わったときは初期スクロールをやり直さない。現在の
  // `scrollTop` を新旧倍率で変換し、画面上端に来ていた時刻を保つ。これが無いと
  // 5 分セルを選ぶために拡大した瞬間、見ていた時間帯がずれる。
  const previousAxisRef = useRef<TimeAxis | null>(null)
  const scrolledForAxisRef = useRef<number | null>(null)
  useLayoutEffect(() => {
    const el = scrollerRef.current
    if (!el) return

    const previousAxis = previousAxisRef.current
    const startShiftMs = previousAxis ? axis.startMs - previousAxis.startMs : 0
    if (
      preserveTimeOnAxisAdvance &&
      previousAxis &&
      startShiftMs > 0 &&
      axis.endMs - previousAxis.endMs === startShiftMs
    ) {
      // Today の窓は正時ごとに 1 時間ずつ先へ滑る。軸の起点を変えた分だけ
      // 内容の座標も動くため、scrollTop を同量引いて表示中の絶対時刻を保つ。
      // 日付ジャンプは ProgramsPage がこの動作を無効にし、既定どおり現在時刻へ送る。
      scrolledForAxisRef.current = axis.startMs
      previousAxisRef.current = axis
      const scaleAdjustedScrollTop =
        previousAxis.pxPerHour === axis.pxPerHour
          ? el.scrollTop
          : scaledScrollTopPx(el.scrollTop, previousAxis.pxPerHour, axis.pxPerHour)
      el.scrollTop = Math.max(
        0,
        scaleAdjustedScrollTop - (startShiftMs / 3_600_000) * axis.pxPerHour,
      )
      measure()
      return
    }

    if (
      previousAxis &&
      previousAxis.startMs === axis.startMs &&
      previousAxis.endMs === axis.endMs &&
      previousAxis.pxPerHour !== axis.pxPerHour
    ) {
      el.scrollTop = scaledScrollTopPx(el.scrollTop, previousAxis.pxPerHour, axis.pxPerHour)
      previousAxisRef.current = axis
      measure()
      return
    }

    previousAxisRef.current = axis
    if (scrolledForAxisRef.current === axis.startMs) return
    scrolledForAxisRef.current = axis.startMs
    const targetMs = scrollToMs ?? currentMs
    const inAxis = targetMs >= axis.startMs && targetMs < axis.endMs
    // 少し上に余白を残す（対象が画面の最上端に張り付くと直前の番組が見えない）
    el.scrollTop = inAxis ? Math.max(0, timeToPx(axis, targetMs) - axis.pxPerHour / 2) : 0
    measure()
  }, [axis, currentMs, scrollToMs, measure, preserveTimeOnAxisAdvance])

  const placedByService = useMemo(() => groupProgramsByService(programs), [programs])
  const navigablePlacedByService = useMemo(() => {
    const navigable = new Map<string, PlacedProgram<SiteProgram>[]>()
    for (const [serviceKey, placed] of placedByService) {
      const inAxis = placed.filter((program) => program.endMs > axis.startMs && program.startMs < axis.endMs)
      if (inAxis.length > 0) navigable.set(serviceKey, inAxis)
    }
    return navigable
  }, [axis, placedByService])
  const ticks = useMemo(() => hourTicks(axis), [axis])

  const totalHeightPx = axisHeightPx(axis)
  const columnWidthPx = epgColumnWidthPx(
    Math.max(0, viewport.width - gutterWidthPx),
    services.length,
  )
  const columnsWidthPx = services.length * columnWidthPx
  const siteColumnRanges = services.reduce<
    { site: string; startColumn: number; columnCount: number }[]
  >((ranges, service, index) => {
    const previous = ranges.at(-1)
    if (previous?.site === service.site) {
      previous.columnCount++
    } else {
      ranges.push({ site: service.site, startColumn: index, columnCount: 1 })
    }
    return ranges
  }, [])
  const columnRange = visibleColumnRange(
    services.length,
    columnWidthPx,
    viewport.left,
    viewport.width,
    overscanColumns,
  )
  const timeWindow = visibleTimeWindow(axis, viewport.top, viewport.height, overscanPx)
  // 初期スクロール用に軸の幅と高さを保つ。描画前に領域を計測できるので、
  // 初回だけ全列のセルを作って捨てる必要はない。
  const visibleServices =
    measuredViewport === null ? [] : services.slice(columnRange.start, columnRange.end)
  const unloadedRects = unloadedRanges.flatMap((range) => {
    const rect = spanToPx(axis, range.startMs, range.endMs)
    return rect === null ? [] : [{ range, rect }]
  })
  const nowTopPx =
    currentMs >= axis.startMs && currentMs < axis.endMs ? timeToPx(axis, currentMs) : null

  // 目的セルが仮想化でまだ DOM に無い場合は、先にスクロールして次の描画で
  // フォーカスを当てる。DOM を先に探して null で終えると、画面外への矢印移動が
  // 仮想化の境界で止まってしまう。
  useLayoutEffect(() => {
    const pending = pendingFocusRef.current
    const scroller = scrollerRef.current
    if (!pending || !scroller) return
    const cell = programCellForProgram(scroller, pending.program)
    if (!cell) return
    pendingFocusRef.current = null
    cell.focus({ preventScroll: true })
  }, [placedByService, viewport])

  // 保留した矢印キーの移動を、番組が届いたところでやり直す。フォーカスが
  // 押したときのセルから離れていれば（クリック・Tab 等）、その移動はもう求められて
  // いないので捨てる。
  useLayoutEffect(() => {
    const deferred = deferredMoveRef.current
    const scroller = scrollerRef.current
    if (!deferred || !scroller) return
    const fromCell = programCellForProgram(scroller, deferred.from.program)
    if (fromCell === null || document.activeElement !== fromCell) {
      deferredMoveRef.current = null
      return
    }
    const target = neighborProgram(navigablePlacedByService, services, deferred.from, deferred.direction)
    if (!target) {
      if (!hasLoadingRangeToward(deferred.from, deferred.direction, unloadedRanges)) {
        deferredMoveRef.current = null
      }
      return
    }
    deferredMoveRef.current = null
    if (focusProgramCell(scroller, target, services, axis, columnWidthPx)) {
      pendingFocusRef.current = null
      return
    }
    pendingFocusRef.current = target
    measure()
  }, [navigablePlacedByService, services, unloadedRanges, axis, columnWidthPx, measure])

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    // 保留中の移動は、次にどのキーが押されても捨てる（押し直しを優先する）。
    deferredMoveRef.current = null
    // 修飾キー付きの矢印（Alt+←/→ の「戻る」、Cmd+←/→、Shift+↑ 等）は奪わない
    // （recording-player.tsx / live-player.tsx と同じ規約）。
    if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return
    const directionByKey: Partial<Record<string, GridNavigationDirection>> = {
      ArrowUp: 'up',
      ArrowDown: 'down',
      ArrowLeft: 'left',
      ArrowRight: 'right',
    }
    const direction = directionByKey[event.key]
    if (!direction) return

    const cell =
      event.target instanceof HTMLElement
        ? event.target.closest<HTMLElement>('[data-testid="program-grid-cell"]')
        : null
    if (!cell || !event.currentTarget.contains(cell)) return

    // region 自体にフォーカスがある場合はここへ来ない。セルにフォーカスが
    // あるときだけ矢印を空間移動へ割り当て、既存の領域スクロールを奪わない。
    event.preventDefault()
    const current = placedProgramForCell(placedByService, cell)
    if (!current) return
    const target = neighborProgram(navigablePlacedByService, services, current, direction)
    if (!target) {
      // 隣がまだ届いていない区間にあるなら、届いたときに動けるよう覚えておく。
      if (hasLoadingRangeToward(current, direction, unloadedRanges)) {
        deferredMoveRef.current = { from: current, direction }
      }
      return
    }

    if (focusProgramCell(event.currentTarget, target, services, axis, columnWidthPx)) {
      pendingFocusRef.current = null
      return
    }
    // 目的セルが仮想化でまだ DOM に無い。次の描画でフォーカスする。
    // scrollTop / scrollLeft の変更で onScroll が非同期になるブラウザでも、
    // 次の render で可視判定を確実に更新する。
    pendingFocusRef.current = target
    measure()
  }

  return (
    <div
      ref={scrollerRef}
      onScroll={measure}
      onKeyDown={handleKeyDown}
      data-testid="program-grid"
      // キーボードだけでもスクロールできるように領域として focus 可能にする。
      // 絶対配置のセルに role="grid"/"gridcell" を被せると行の構造を偽ることに
      // なるので、名前付きの領域に留める。
      tabIndex={0}
      role="region"
      aria-label="番組表"
      aria-busy={unloadedRanges.some((range) => range.state === 'loading') || undefined}
      // 高さは親から与える（h-full）。内側だけがスクロールする箱にしないと
      // ページ全体が 2880px 伸びて sticky なヘッダが効かない。高さの予算を
      // 持つのは呼び出し側（ページヘッダとバナーの高さを知っているのはそちら）。
      // 選択中の番組はダイアログで表示するので、グリッドの高さを消費しない。
      className="relative h-full overflow-auto overscroll-contain border-t border-border"
    >
      <div className="w-max">
        <div
          className="sticky top-0 z-30 flex bg-background/95 backdrop-blur"
          style={{ height: headerHeightPx }}
        >
          {/* 左上の角。縦横どちらにも固定する */}
          <div
            className="sticky left-0 z-10 shrink-0 border-r border-b border-border bg-background/95"
            style={{ width: gutterWidthPx }}
          />
          <div
            className="relative shrink-0 border-b border-border"
            style={{ width: columnsWidthPx, height: headerHeightPx }}
          >
            {visibleServices.map((service, index) => (
              <div
                key={siteServiceKey(service.site, service.networkId, service.serviceId)}
                data-testid="program-grid-header-cell"
                className="absolute top-0 flex h-full items-center gap-1.5 overflow-hidden border-r border-border px-2"
                style={{
                  left: (columnRange.start + index) * columnWidthPx,
                  width: columnWidthPx,
                }}
              >
                {service.channelType === 'GR' && service.remoteControlKeyId > 0 && (
                  /* 文字色は text-foreground（bg-muted 小バッジの合成後コントラスト
                     対策。docs/frontend/design.md「コントラストは毎回測る」）。 */
                  <span
                    data-testid="program-grid-header-remote-control-key"
                    className="shrink-0 rounded bg-muted px-1 text-[11px] text-foreground"
                  >
                    {service.remoteControlKeyId}
                  </span>
                )}
                {showSite ? (
                  <span className="flex min-w-0 flex-col">
                    <span className="truncate text-xs font-medium">{service.name}</span>
                    <span
                      data-testid="program-grid-header-site"
                      className="truncate text-[11px] text-muted-foreground"
                    >
                      {service.site}
                    </span>
                  </span>
                ) : (
                  <span className="truncate text-xs font-medium">{service.name}</span>
                )}
              </div>
            ))}
          </div>
        </div>

        <div className="flex">
          <div
            className="sticky left-0 z-20 shrink-0 border-r border-border bg-background/95"
            style={{ width: gutterWidthPx, height: totalHeightPx }}
          >
            <div className="relative h-full">
              {ticks.map((tick) => (
                <div
                  key={tick.ms}
                  data-testid="program-grid-tick"
                  // 目盛り線の下に置く（19:00 のラベルは 19 時台の帯を指す）。
                  // 線の中央に載せると、先頭の目盛りが sticky なヘッダに隠れる
                  className="absolute inset-x-0 pt-0.5 pr-1.5 text-right text-[11px] text-muted-foreground"
                  style={{ top: tick.topPx }}
                >
                  {formatTime(new Date(tick.ms).toISOString())}
                </div>
              ))}
              {nowTopPx !== null && (
                <div
                  data-testid="program-grid-now-label"
                  className="absolute inset-x-0 -translate-y-1/2 pr-1.5 text-right"
                  style={{ top: nowTopPx }}
                >
                  {/* 「いま」はタリーレッドだが、**塗りにする**（文字色にしない）。
                      11px の赤い文字はダークの地に対して 4.5 に届かない ---
                      タリーを塗りに限る規律の実体
                      （docs/frontend/design.md「タリーは塗り、destructive は文字」） */}
                  <span
                    data-testid="program-grid-now-time"
                    className="rounded-sm bg-tally px-1 py-px text-[11px] font-medium text-tally-foreground"
                  >
                    {formatTime(new Date(currentMs).toISOString())}
                  </span>
                </div>
              )}
              {/* 帯の見えるラベル層（issue #460）。局の列の overlay と対になる
                  時間軸列側の層 --- 番組セルが無い列なので、帯の上端が目盛りの
                  行と重なっても番組の文字と衝突しない。不透明な地を持たせて
                  いるので、目盛り（21:00 等）と縦位置が重なってもラベルが上に
                  乗って隠す（「現在時刻の札」が目盛りに乗るのと同じ扱い）。 */}
              {gutterOverlay?.(axis)}
            </div>
          </div>

          <div
            className="relative shrink-0"
            style={{ width: columnsWidthPx, height: totalHeightPx }}
          >
            {ticks.map((tick) => (
              <div
                key={tick.ms}
                className="pointer-events-none absolute inset-x-0 border-t border-border/60"
                style={{ top: tick.topPx }}
              />
            ))}

            {unloadedRects.map(({ range, rect }) => (
              <div
                key={`${range.startMs}:${range.endMs}`}
                data-testid="program-grid-unloaded-band"
                data-state={range.state}
                className="pointer-events-none absolute inset-x-0"
                style={{ top: rect.topPx, height: rect.heightPx }}
              >
                {range.state === 'loading' ? (
                  <Skeleton className="size-full rounded-none" />
                ) : (
                  <div className="size-full bg-muted/50" />
                )}
              </div>
            ))}

            {visibleServices.map((service, index) => (
              <ServiceColumn
                key={siteServiceKey(service.site, service.networkId, service.serviceId)}
                service={service}
                leftPx={(columnRange.start + index) * columnWidthPx}
                widthPx={columnWidthPx}
                placed={placedByService.get(siteServiceKey(service.site, service.networkId, service.serviceId)) ?? []}
                axis={axis}
                timeWindow={timeWindow}
                reservationByProgramId={reservationByProgramId}
                selectedProgramId={selectedProgramId}
                currentMs={currentMs}
                matchedProgramIds={matchedProgramIds}
                onSelect={onSelect}
              />
            ))}

            {/* 全チャンネル縦断の層。区間（帯・現在時刻）はここに置く。
                番組セルより上、ヘッダより下（docs/frontend.md「容量超過は番組ではなく区間に描く」） */}
            <div className="pointer-events-none absolute inset-0 z-[15]">
              {nowTopPx !== null && (
                <div
                  data-testid="program-grid-now-line"
                  // 現在時刻の線は ON AIR の指標なのでタリーレッド。地が無彩なので
                  // 罫線と番組セルの境界に紛れない（docs/frontend/design.md）
                  className="absolute inset-x-0 border-t-2 border-tally"
                  style={{ top: nowTopPx }}
                />
              )}
              {overlay?.(axis)}
              {siteOverlay && (() => {
                // site ごとに「最初の走か」を判定する。orderServices が種別を
                // 最外に持つため、GR + BS を両方持つ site は非隣接な複数の走に
                // 分かれる（siteColumnRanges は隣接判定なので束ねられない）。
                const seenSites = new Set<string>()
                return siteColumnRanges.map((range) => {
                  const isFirstRunForSite = !seenSites.has(range.site)
                  seenSites.add(range.site)
                  return (
                    <div
                      key={`${range.site}:${range.startColumn}`}
                      data-testid="program-grid-site-overlay"
                      data-site={range.site}
                      className="absolute inset-y-0 overflow-hidden"
                      style={{
                        left: range.startColumn * columnWidthPx,
                        width: range.columnCount * columnWidthPx,
                      }}
                    >
                      {siteOverlay(axis, range.site, isFirstRunForSite)}
                    </div>
                  )
                })
              })()}
              {/* 札は容量不足の帯より上に描くので、siteOverlay の後に置く。 */}
              {unloadedRects.map(({ range, rect }) => (
                <div
                  key={`${range.startMs}:${range.endMs}`}
                  className="absolute inset-x-0"
                  style={{ top: rect.topPx, height: rect.heightPx }}
                >
                  {/* 帯が見えている間は札を画面の上端（ヘッダの下）と左端（時間軸の右）に
                      留める。帯は数千 px になりうるので、帯の先頭に置くだけだと
                      スクロールした先で何の空白か分からない。 */}
                  <div
                    data-testid="program-grid-unloaded-status"
                    role="status"
                    className="sticky mt-2 ml-2 flex w-max items-center gap-2 rounded-md border border-border bg-background px-2 py-1 text-xs shadow-sm"
                    style={{ top: headerHeightPx + 8, left: gutterWidthPx + 8 }}
                  >
                    {range.state === 'loading' ? (
                      <span>読み込み中</span>
                    ) : (
                      <>
                        <span>取得できませんでした</span>
                        {onRetryUnloaded && (
                          <Button
                            type="button"
                            variant="outline"
                            size="xs"
                            className="pointer-events-auto"
                            onClick={onRetryUnloaded}
                          >
                            再試行
                          </Button>
                        )}
                      </>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}

function ServiceColumn({
  service,
  leftPx,
  widthPx,
  placed,
  axis,
  timeWindow,
  reservationByProgramId,
  selectedProgramId,
  currentMs,
  matchedProgramIds,
  onSelect,
}: {
  service: SiteService
  leftPx: number
  widthPx: number
  placed: PlacedProgram<SiteProgram>[]
  axis: TimeAxis
  timeWindow: { startMs: number; endMs: number }
  reservationByProgramId: ReadonlySet<string>
  selectedProgramId: string | null
  currentMs: number
  matchedProgramIds?: ReadonlySet<string>
  onSelect: (program: SiteProgram) => void
}) {
  return (
    <div
      data-testid="program-grid-column"
      data-service-id={service.serviceId}
      data-site={service.site}
      className="absolute top-0 border-r border-border"
      style={{ left: leftPx, width: widthPx, height: '100%' }}
    >
      {placed
        .filter((p) => p.endMs > timeWindow.startMs && p.startMs < timeWindow.endMs)
        .map((p) => (
          <ProgramCell
            key={programIdentity(p.program.site, p.program.programId)}
            placed={p}
            axis={axis}
            reserved={reservationByProgramId.has(programIdentity(p.program.site, p.program.programId))}
            selected={selectedProgramId === programIdentity(p.program.site, p.program.programId)}
            currentMs={currentMs}
            matchedProgramIds={matchedProgramIds}
            onSelect={onSelect}
          />
        ))}
    </div>
  )
}

function ProgramCell({
  placed,
  axis,
  reserved,
  selected,
  currentMs,
  matchedProgramIds,
  onSelect,
}: {
  placed: PlacedProgram<SiteProgram>
  axis: TimeAxis
  reserved: boolean
  selected: boolean
  currentMs: number
  matchedProgramIds?: ReadonlySet<string>
  onSelect: (program: SiteProgram) => void
}) {
  const rect = spanToPx(axis, placed.startMs, placed.endMs)
  if (!rect) return null

  const { program } = placed
  const ended = placed.endMs < currentMs
  // 5 分セルは 10px しかなく、終了の見た目を足さず読み上げだけで伝える。
  const visiblyEnded = ended && rect.heightPx > axis.pxPerHour / 12
  // 予約行が消えた後も残る除外の意図を、予約済みの表示とは分けて示す。
  const skipIntent = program.intent === 'skip' && !reserved
  const isConditionMatch = matchedProgramIds?.has(programIdentity(program.site, program.programId))
  const conditionIsResolved = matchedProgramIds !== undefined
  const showSkipIntentBadge = skipIntent && rect.heightPx >= skipIntentBadgeMinHeightPx
  const genre = genreLabel(program.genres[0])
  // 予約済みであることは色ではなく名前でも伝える（色だけの情報にしない）。
  // 読み上げ用だけでなく、セルの中にも見える「予約」を置く。
  const label = [
    formatTime(program.startAt),
    program.name,
    genre,
    reserved ? '予約済み' : undefined,
    skipIntent ? 'スキップ中' : undefined,
    isConditionMatch ? '条件に一致' : undefined,
    ended ? '放送終了' : undefined,
  ]
    .filter(Boolean)
    .join(' · ')

  return (
    <button
      type="button"
      data-testid="program-grid-cell"
      data-program-id={program.programId}
      data-site={program.site}
      data-reserved={reserved ? 'true' : undefined}
      data-skip-intent={skipIntent ? 'true' : undefined}
      data-ended={ended ? 'true' : undefined}
      data-condition-match={conditionIsResolved ? String(isConditionMatch === true) : undefined}
      aria-pressed={selected}
      aria-label={label}
      onClick={() => onSelect(program)}
      // 高さは放送時間そのものなので、内容がはみ出す側を切る
      className={cn(
        'absolute inset-x-0 overflow-hidden border-b border-l-2 border-b-border px-1.5 py-0.5 text-left hover:brightness-95 dark:hover:brightness-125',
        genreTint(conditionIsResolved && !isConditionMatch ? undefined : program.genres[0]),
        visiblyEnded &&
          'text-foreground/75 before:pointer-events-none before:absolute before:inset-0 before:bg-muted/30',
        // 輪は選択中だけ。予約済みに同じ ring-primary を足すと、差が太さだけに
        // なりジャンルの左罫と選択中の両方に紛れる。
        selected && 'ring-2 ring-primary ring-inset',
      )}
      style={{ top: rect.topPx, height: rect.heightPx }}
    >
      {reserved && (
        <>
          {/* 5 分セル（10px）でも残る印。点は高さ 6px でグリッド全体ではほぼ消える */}
          <span
            aria-hidden
            className="pointer-events-none absolute inset-y-0 right-0 z-[1] w-1 bg-foreground"
          />
          <span
            aria-hidden
            className="absolute top-0 right-1 z-[1] rounded-sm bg-foreground px-0.5 text-[11px] leading-none text-background"
            data-testid="program-grid-cell-reserved-label"
          >
            予約
          </span>
        </>
      )}
      {skipIntent &&
        (showSkipIntentBadge ? (
          <span
            data-testid="program-grid-cell-skip-intent-badge"
            className="pointer-events-none absolute top-0 right-1 z-[1] rounded-sm bg-muted px-1 py-0.5 text-[11px] font-medium leading-none text-foreground"
          >
            スキップ中
          </span>
        ) : (
          // 5 分セル（10px）では文字の札を切らず、予約印と同じく高さいっぱいの
          // 細い中立色マーカーだけを残す。意味はセルの aria-label で補う。
          <span
            aria-hidden
            data-testid="program-grid-cell-skip-intent-marker"
            className="pointer-events-none absolute inset-y-0 right-0 z-[1] w-1 bg-muted-foreground"
          />
        ))}
      <span
        data-testid="program-grid-cell-time"
        className={cn(
          'relative z-[1] block text-[11px] leading-tight',
          visiblyEnded ? 'text-foreground/75' : 'text-muted-foreground',
        )}
      >
        {formatTime(program.startAt)}
      </span>
      <span
        data-testid="program-grid-cell-name"
        className="relative z-[1] block line-clamp-2 text-xs leading-4"
      >
        {program.name}
      </span>
      {rect.heightPx >= descriptionMinHeightPx && program.description && (
        <span
          data-testid="program-grid-cell-description"
          className="relative z-[1] mt-1 block line-clamp-2 text-[11px] leading-4"
        >
          {program.description}
        </span>
      )}
      {rect.heightPx >= genreMinHeightPx && genre && (
        <span
          data-testid="program-grid-cell-genre"
          className="relative z-[1] mt-1 block text-[11px] leading-4"
        >
          {genre}
        </span>
      )}
    </button>
  )
}
