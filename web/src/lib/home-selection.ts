import type { Recording } from '@/api/generated'
import { isPlayableRecording } from '@/lib/series'

export type HomeHeroChoice = {
  recording: Recording
  kind: 'continue' | 'unwatched'
}

/** 主役選定に使う一覧の状態。`items` は未解決・失敗のとき意味を持たない。 */
export type HeroSource = { pending: boolean; error: boolean; items: readonly Recording[] }

/**
 * 両方の問い合わせが解決するまで主役を決めない（`undefined`）。続きからが空であることを
 * 確認できなければ完了録画へフォールバックしない。続きからに先頭があれば完了側の失敗に
 * 依らずそれを選ぶ。候補が無い・取得失敗は `null`。
 */
export function chooseHomeHero(
  continueWatching: HeroSource,
  finished: HeroSource,
): HomeHeroChoice | null | undefined {
  if (continueWatching.pending || finished.pending) return undefined
  if (continueWatching.error) return null
  const continuation = continueWatching.items[0]
  if (continuation !== undefined) return { recording: continuation, kind: 'continue' }
  if (finished.error) return null

  const recentUnwatched = finished.items
    .filter((recording) => recording.watchedAt === undefined && isPlayableRecording(recording))
    .sort((a, b) => Date.parse(b.startAt) - Date.parse(a.startAt))
  const recording = recentUnwatched[0]
  return recording === undefined ? null : { recording, kind: 'unwatched' }
}

/**
 * 「ほかの新着」は未視聴で再生できる完了録画を放送日時の新しい順に並べる。
 * 続きからの録画（主役を含む全件）は「ほかの続きから」に出すので除く。完了録画の一覧に
 * 同じ録画があっても、ここでは混ぜない。
 */
export function homeNewArrivals(
  continueWatching: readonly Recording[],
  finished: readonly Recording[],
  heroRecordingId: number,
  limit: number,
): Recording[] {
  const candidates = finished
    .filter((recording) => recording.watchedAt === undefined && isPlayableRecording(recording))
    .sort((a, b) => Date.parse(b.startAt) - Date.parse(a.startAt))
  const seen = new Set<number>([heroRecordingId, ...continueWatching.map((recording) => recording.id)])
  const result: Recording[] = []
  for (const recording of candidates) {
    if (seen.has(recording.id)) continue
    seen.add(recording.id)
    result.push(recording)
    if (result.length >= limit) break
  }
  return result
}

/** 「ほかの続きから」は続きからのうち先頭に出す 1 本を除いたもの。並びは API の順（位置の更新が新しい順）。 */
export function homeContinueRest(continueWatching: readonly Recording[], heroRecordingId: number): Recording[] {
  return continueWatching.filter((recording) => recording.id !== heroRecordingId)
}

/** phone（主役と文字の列が縦に積まれる幅）で「ほかの続きから」に出す行数。 */
export const HOME_CONTINUE_STACKED_ROWS = 3

/**
 * 「ほかの続きから」に最初から出す行数を返す。残りは「あと N 本」で開く。
 * availablePx は一覧の先頭から主役サムネイルの下端までの高さで、縦積みのときは null。
 * 全部は入らないときは「あと N 本」の行の分（rowPx）を空ける。1 行も入らなくても 1 行は出す。
 */
export function continueRowsToShow(total: number, availablePx: number | null, rowPx: number): number {
  if (availablePx === null) return Math.min(total, HOME_CONTINUE_STACKED_ROWS)
  if (total * rowPx <= availablePx) return total
  return Math.min(total, Math.max(1, Math.floor(availablePx / rowPx) - 1))
}
