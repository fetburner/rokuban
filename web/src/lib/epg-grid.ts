/**
 * 番組表グリッドの座標系。
 *
 * グリッドの存在理由は「見やすさ」ではなく**同時性を空間に符号化すること**
 * （docs/frontend.md）。したがって時刻 → px の写像がこのモジュールの本体であり、
 * React に依存しない純粋な関数として切り出してある。
 *
 * 切り出す理由はテスト可能性だけではない。M2-10 の容量超過の帯は
 * 「全チャンネル縦断の帯」として同じ縦軸の上に描かれる（番組ではなく区間に描く。
 * docs/frontend.md「容量超過は番組ではなく区間に描く」）。番組セルと帯が同じ
 * `spanToPx` を通れば、両者が同じ時刻で必ず同じ位置に来る。
 */

import type { Service } from '@/api/generated'
import { programIdentity, siteServiceKey } from '@/lib/all-sites-services'

const msPerHour = 3_600_000

/** 最小列幅。番組名を 2 行で読める現行の幅を下回らせない。 */
const epgMinColumnWidthPx = 176

/** 最大列幅。広すぎる行長を避けつつ、4 局なら広幅画面の余白を減らす。 */
const epgMaxColumnWidthPx = 260

/** epgColumnWidthPx はコンテナに収まる 1 サービス（1 列）の幅を返す。 */
export function epgColumnWidthPx(containerWidthPx: number, columnCount: number): number {
  if (columnCount <= 0) return epgMinColumnWidthPx
  return Math.min(
    epgMaxColumnWidthPx,
    Math.max(epgMinColumnWidthPx, containerWidthPx / columnCount),
  )
}

/** TimeAxis はグリッドの縦軸。`startMs` から `endMs` までを 1 時間 `pxPerHour` で線形に写す。 */
export type TimeAxis = {
  /** 軸の開始時刻（epoch ms）。 */
  startMs: number
  /** 軸の終了時刻（epoch ms）。 */
  endMs: number
  /** 1 時間あたりの高さ（px）。 */
  pxPerHour: number
}

/** axisHeightPx は軸全体の高さ（px）を返す。 */
export function axisHeightPx(axis: TimeAxis): number {
  return ((axis.endMs - axis.startMs) / msPerHour) * axis.pxPerHour
}

/**
 * timeToPx は時刻を軸上の位置（px, 軸の先頭からの距離）に写す。
 *
 * 軸の外はクランプしない（クランプすると呼び出し側が「はみ出している」ことを
 * 判定できなくなる）。矩形を得たいときは spanToPx を使う。
 */
export function timeToPx(axis: TimeAxis, ms: number): number {
  return ((ms - axis.startMs) / msPerHour) * axis.pxPerHour
}

/** pxToTime は軸上の位置から時刻（epoch ms）を返す。timeToPx の逆写像。 */
export function pxToTime(axis: TimeAxis, px: number): number {
  return axis.startMs + (px / axis.pxPerHour) * msPerHour
}

/**
 * scaledScrollTopPx は時間軸の縮尺変更後も、スクロール領域の上端に来ていた
 * 時刻を保つための新しい scrollTop を返す。
 *
 * グリッドの sticky ヘッダ（36px）はフローに高さを占めたままビューポート上端に
 * 貼り付くので、スクロール容器の `scrollTop` は「ヘッダ下端＝最初に見える行に
 * 来る軸上 px」と 1:1 で一致する（オフセット 0。実ブラウザで測定済み）。この
 * 規約は同じ effect 内の初期スクロール（`timeToPx(axis, targetMs) - ...`）や
 * `visibleTimeWindow` の `pxToTime(axis, scrollTopPx - overscanPx)` とも一致する。
 * したがってヘッダぶんを引く必要はなく、`scrollTop` へそのまま倍率を掛ける。
 */
export function scaledScrollTopPx(
  scrollTopPx: number,
  previousPxPerHour: number,
  nextPxPerHour: number,
): number {
  if (!Number.isFinite(scrollTopPx)) return 0
  if (
    !Number.isFinite(previousPxPerHour) ||
    !Number.isFinite(nextPxPerHour) ||
    previousPxPerHour <= 0 ||
    nextPxPerHour <= 0
  ) {
    return Math.max(0, scrollTopPx)
  }
  return Math.max(0, scrollTopPx * (nextPxPerHour / previousPxPerHour))
}

/** SpanRect は軸上の矩形。 */
export type SpanRect = {
  topPx: number
  heightPx: number
}

/**
 * spanToPx は時間区間 [startMs, endMs) を軸上の矩形に写す。軸の外にはみ出す分は
 * 切り落とし、まったく交差しなければ null を返す。
 *
 * 高さに下限は設けない。5 分番組が 5 分ぶんの高さになることがグリッドの主張
 * そのものなので、見やすさのために下限を入れると同時性の符号化が崩れる。
 */
export function spanToPx(axis: TimeAxis, startMs: number, endMs: number): SpanRect | null {
  const from = Math.max(startMs, axis.startMs)
  const to = Math.min(endMs, axis.endMs)
  if (to <= from) return null
  const topPx = timeToPx(axis, from)
  return { topPx, heightPx: timeToPx(axis, to) - topPx }
}

/** HourTick は時間軸の目盛り。 */
export type HourTick = {
  ms: number
  topPx: number
}

/**
 * hourTicks は軸に含まれる毎時 0 分の目盛りを返す。
 *
 * 1 時間ぶんの ms を足すのではなく `setHours(+1)` で進めるのは、夏時間のある
 * ロケールで「毎時 0 分」がずれないようにするため（位置の計算は実経過時間の
 * ままなので、軸は常に実時間に対して線形である）。
 */
export function hourTicks(axis: TimeAxis): HourTick[] {
  const ticks: HourTick[] = []
  const cursor = new Date(axis.startMs)
  cursor.setMinutes(0, 0, 0)
  if (cursor.getTime() < axis.startMs) cursor.setHours(cursor.getHours() + 1)
  while (cursor.getTime() < axis.endMs) {
    ticks.push({ ms: cursor.getTime(), topPx: timeToPx(axis, cursor.getTime()) })
    cursor.setHours(cursor.getHours() + 1)
  }
  return ticks
}

/**
 * visibleTimeWindow は縦スクロール位置から、描画すべき時間帯を返す。
 *
 * `viewportPx` が 0 以下（= まだ計測できていない）のときは軸全体を返す。
 * 「計測できていないから何も描かない」にすると、レイアウトが確定するまで
 * 空のグリッドが出るうえ、DOM 計測を持たない環境（テスト）で
 * 「何も描かれていないのに通る」テストを許してしまう。
 */
export function visibleTimeWindow(
  axis: TimeAxis,
  scrollTopPx: number,
  viewportPx: number,
  overscanPx = 0,
): { startMs: number; endMs: number } {
  if (viewportPx <= 0) return { startMs: axis.startMs, endMs: axis.endMs }
  return {
    startMs: Math.max(axis.startMs, pxToTime(axis, scrollTopPx - overscanPx)),
    endMs: Math.min(axis.endMs, pxToTime(axis, scrollTopPx + viewportPx + overscanPx)),
  }
}

/**
 * visibleColumnRange は横スクロール位置から、描画すべき列の添字範囲 [start, end) を返す。
 *
 * 列は等幅なので、可視範囲は除算 1 回で出る。`viewportPx` が 0 以下のときは
 * 全列を返す（visibleTimeWindow と同じ理由）。
 */
export function visibleColumnRange(
  columnCount: number,
  columnWidthPx: number,
  scrollLeftPx: number,
  viewportPx: number,
  overscanColumns = 0,
): { start: number; end: number } {
  if (viewportPx <= 0 || columnWidthPx <= 0) return { start: 0, end: columnCount }
  const first = Math.floor(scrollLeftPx / columnWidthPx) - overscanColumns
  const last = Math.ceil((scrollLeftPx + viewportPx) / columnWidthPx) + overscanColumns
  return {
    start: Math.min(Math.max(0, first), columnCount),
    end: Math.min(columnCount, Math.max(0, last)),
  }
}

/** PlacedProgram は開始・終了を epoch ms に解決した番組。時刻の parse を描画から追い出すための型。 */
export type PlacedProgram<P extends { startAt: string; endAt: string }> = {
  program: P
  startMs: number
  endMs: number
}

/**
 * UnloadedRange は軸のうち、まだ番組が届いていない区間（epoch ms の半開区間）。
 * 取得中なら loading、取得に失敗して再試行を待つなら error。
 */
export type UnloadedRange = {
  startMs: number
  endMs: number
  state: 'loading' | 'error'
}

/** 番組表でフォーカスを移す方向。 */
export type GridNavigationDirection = 'up' | 'down' | 'left' | 'right'

/**
 * hasLoadingRangeToward は、番組 `current` から `direction` へ動いた先がまだ
 * 読み込み中の区間に入りうるかを返す。上下は同じ列の前後、左右は隣の列の
 * 同じ時刻を見るので、左右は `current` の放送時間と重なる区間だけを数える。
 * 失敗した区間は届く見込みが無いので数えない。
 */
export function hasLoadingRangeToward(
  current: { startMs: number; endMs: number },
  direction: GridNavigationDirection,
  ranges: readonly UnloadedRange[],
): boolean {
  return ranges.some((range) => {
    if (range.state !== 'loading') return false
    switch (direction) {
      case 'down':
        return range.endMs > current.endMs
      case 'up':
        return range.startMs < current.startMs
      case 'left':
      case 'right':
        return range.startMs < current.endMs && range.endMs > current.startMs
    }
  })
}

/**
 * groupProgramsByService はサービスごとに番組を開始時刻の昇順で並べて返す。
 *
 * 時刻の parse をここで一度だけ行う。描画のたびに `new Date(...)` を呼ぶと
 * 可視判定が番組数 x 再描画回数の parse になる。
 */
export function groupProgramsByService<
  P extends { site: string; networkId: number; serviceId: number; startAt: string; endAt: string },
>(programs: readonly P[]): Map<string, PlacedProgram<P>[]> {
  const byService = new Map<string, PlacedProgram<P>[]>()
  for (const program of programs) {
    const placed: PlacedProgram<P> = {
      program,
      startMs: new Date(program.startAt).getTime(),
      endMs: new Date(program.endAt).getTime(),
    }
    const key = siteServiceKey(program.site, program.networkId, program.serviceId)
    const list = byService.get(key)
    if (list) list.push(placed)
    else byService.set(key, [placed])
  }
  for (const list of byService.values()) list.sort((a, b) => a.startMs - b.startMs)
  return byService
}

/**
 * neighborProgram はフォーカス中の番組から空間的な隣の番組を返す。
 *
 * 規則は DOM の形からではなく、番組表の時間区間から定める。上下は同じ
 * サービスで開始時刻順に並ぶ前後の番組へ移るので、番組の間の空き時間は飛ばす。
 * 左右は隣のサービスだけを対象にし、フォーカス中の番組の開始時刻を半開区間
 * [startMs, endMs) に含む番組を優先する。該当する番組が無ければ開始時刻の差が
 * 最小の番組を選ぶ。`groupProgramsByService` が各サービスを開始時刻の昇順で
 * 返すため、reduce は常に早く始まる方を先に見つけて保持する ---
 * 同距離の tie-break は入力の並び順そのものが決めており、比較式の中には表れない。
 * 隣にサービスが無い、または
 * そのサービスに番組が無い場合は端として null を返す。
 *
 * `placedByService` は `groupProgramsByService` の結果を受け取る。可視範囲外の
 * 番組もここには残すことで、仮想化の境界で DOM の存在を探索の判定にしない。
 * 目的のセルを DOM に出すこととフォーカスを当てることは呼び出し側が行う。
 */
export function neighborProgram<
  P extends {
    site: string
    programId: number
    startAt: string
    endAt: string
  },
  S extends { site: string; networkId: number; serviceId: number },
>(
  placedByService: ReadonlyMap<string, readonly PlacedProgram<P>[]>,
  orderedServices: readonly S[],
  current: PlacedProgram<P>,
  direction: GridNavigationDirection,
): PlacedProgram<P> | null {
  const currentIdentity = programIdentity(current.program.site, current.program.programId)
  let currentServiceKey: string | undefined
  let currentServicePrograms: readonly PlacedProgram<P>[] | undefined
  let currentIndex = -1

  for (const [serviceKey, candidates] of placedByService) {
    const index = candidates.findIndex(
      (candidate) =>
        programIdentity(candidate.program.site, candidate.program.programId) === currentIdentity,
    )
    if (index < 0) continue
    currentServiceKey = serviceKey
    currentServicePrograms = candidates
    currentIndex = index
    break
  }

  if (!currentServiceKey || !currentServicePrograms || currentIndex < 0) return null

  if (direction === 'up' || direction === 'down') {
    const targetIndex = currentIndex + (direction === 'up' ? -1 : 1)
    return currentServicePrograms[targetIndex] ?? null
  }

  const serviceIndex = orderedServices.findIndex(
    (service) =>
      siteServiceKey(service.site, service.networkId, service.serviceId) === currentServiceKey,
  )
  if (serviceIndex < 0) return null

  const targetService = orderedServices[serviceIndex + (direction === 'left' ? -1 : 1)]
  if (!targetService) return null
  const targetPrograms = placedByService.get(
    siteServiceKey(targetService.site, targetService.networkId, targetService.serviceId),
  )
  if (!targetPrograms || targetPrograms.length === 0) return null

  const containing = targetPrograms.find(
    (candidate) => candidate.startMs <= current.startMs && current.startMs < candidate.endMs,
  )
  if (containing) return containing

  return targetPrograms.reduce((closest, candidate) => {
    const candidateDistance = Math.abs(candidate.startMs - current.startMs)
    const closestDistance = Math.abs(closest.startMs - current.startMs)
    return candidateDistance < closestDistance ? candidate : closest
  })
}

/** チャンネル種別の並び順。リモコン番号の意味が種別ごとに違うので、まず種別で束ねる。 */
const channelTypeOrder: Record<Service['channelType'], number> = {
  GR: 0,
  BS: 1,
  CS: 2,
  SKY: 3,
}

/**
 * orderServices はグリッドの列順にサービスを並べる。
 *
 * 種別（GR → BS → CS → SKY）→ site → リモコン番号 → serviceId → networkId の全順序。API の返す順
 * （networkId, serviceId）に任せると地上波のリモコン番号順にならず、視聴者の
 * 知っている並びと食い違う。同値のない全順序なので、再描画で列が入れ替わらない。
 *
 * **site をリモコン番号より上に置く。** 実在の複数 site（東京・高松）では
 * NHK 総合(1)・NHK E(2) のように地上波のリモコン番号が site をまたいで一致する
 * ため、リモコン番号を先に比べると同じ番号の局が site ごとに 1 列おきへ交互に
 * 並んでしまい、`ProgramGrid` の `siteColumnRanges`（同じ site の連続走を検出する
 * ロジック）が 1 列ごとの走を大量に作る。site を先に比べれば、種別の中で
 * 同じ site のチャンネルがひとまとまりになる（1 site あたり種別の数だけの走に
 * 収まる）。
 */
export function orderServices<S extends Service>(services: readonly S[]): S[] {
  return [...services].sort(
    (a, b) =>
      channelTypeOrder[a.channelType] - channelTypeOrder[b.channelType] ||
      ('site' in a && 'site' in b ? String(a.site).localeCompare(String(b.site)) : 0) ||
      a.remoteControlKeyId - b.remoteControlKeyId ||
      a.serviceId - b.serviceId ||
      a.networkId - b.networkId,
  )
}

/**
 * channelTypeLabels は channelType の日本語表記。
 *
 * 未知の種別が来てもコードをそのまま出す（lib/genre.ts と同じ規律 —
 * 分類の失敗を分類済みに見せない。「その他」に丸めない）。
 */
const channelTypeLabels: Record<string, string> = {
  GR: '地上波',
  BS: 'BS',
  CS: 'CS',
  SKY: 'SKY',
}

/** channelTypeLabel は channelType の日本語表記を返す（未知の種別はコードのまま）。 */
export function channelTypeLabel(channelType: string): string {
  return channelTypeLabels[channelType] ?? channelType
}

/** ChannelGroup は同じ channelType の連続した塊。 */
export type ChannelGroup<S extends Service = Service> = {
  channelType: string
  services: S[]
}

/**
 * groupByChannelType は種別ごとの連続した塊にまとめる。
 *
 * 入力は orderServices ですでに種別順（GR → BS → CS → SKY）に並んでいる前提なので、
 * 独自の並び替えはせず、隣接する要素の channelType が変わったところで区切るだけでよい。
 * これによりグリッドの列順と食い違う 2 つ目の並び順を作らずに済む。
 */
export function groupByChannelType<S extends Service>(ordered: readonly S[]): ChannelGroup<S>[] {
  const groups: ChannelGroup<S>[] = []
  for (const service of ordered) {
    const last = groups[groups.length - 1]
    if (last && last.channelType === service.channelType) {
      last.services.push(service)
    } else {
      groups.push({ channelType: service.channelType, services: [service] })
    }
  }
  return groups
}
