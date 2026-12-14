import { useQueryClient } from '@tanstack/react-query'
import { useMemo } from 'react'

import { ApiError } from '@/api/client'
import type { RecordingShelf } from '@/api/generated'

/** ShelfRow は画面が描く 1 行。値の無い棚はシリーズを開けないため含めない。 */
export type ShelfRow = {
  /** 棚のキー。分類ルールの value に渡す値。 */
  value: string
  /** 見出しに出す代表の録画の生タイトル。 */
  title: string
  count: number
  playableCount: number
  latestStartAt: string
  /** 代表の録画の id。番組ハブの起点に使う。 */
  representativeId: number
  /** 代表の録画の小さいサムネイル URL（API が返す値）。 */
  thumbnailSmallUrl: string
}

/**
 * buildShelfRows は API の棚を画面の行へ変換する。
 *
 * API は件数によらず全棚を返す。値が NULL の棚だけは起点の実効シリーズが
 * NULL で番組ハブを開けないため画面から除外する。残りはサーバーが返した
 * 件数降順の並びをそのまま保つ。
 */
export function buildShelfRows(shelves: readonly RecordingShelf[]): ShelfRow[] {
  return shelves.flatMap((shelf): ShelfRow[] => {
    if (shelf.value === undefined || shelf.value === null) return []
    return [
      {
        value: shelf.value,
        title: shelf.title,
        count: shelf.count,
        playableCount: shelf.playableCount,
        latestStartAt: shelf.latestStartAt,
        representativeId: shelf.representativeId,
        thumbnailSmallUrl: shelf.thumbnailSmallUrl,
      },
    ]
  })
}

/** シリーズ一覧のクライアント側の並び。API の件数順は棚を受け取る初期順に使わない。 */
export type ShelfSort = 'latest' | 'count' | 'name'

/** sortShelfRows は入力を変更せず、同値時も表示が揺れない順序で棚を返す。 */
export function sortShelfRows(rows: readonly ShelfRow[], sort: ShelfSort): ShelfRow[] {
  return [...rows].sort((a, b) => {
    if (sort === 'latest') {
      // 文字列比較にしない。小数秒の有無やオフセットが混ざると時刻順と食い違う。
      const byLatest = Date.parse(b.latestStartAt) - Date.parse(a.latestStartAt)
      if (byLatest !== 0) return byLatest
    } else if (sort === 'count') {
      const byCount = b.count - a.count
      if (byCount !== 0) return byCount
    } else {
      const byName = a.value.localeCompare(b.value, 'ja')
      if (byName !== 0) return byName
    }
    return a.value.localeCompare(b.value, 'ja') || a.representativeId - b.representativeId
  })
}

/** shelfInputError は分類ルールの入力を検証し、問題があれば理由を返す。 */
export function shelfInputError(keyword: string, value: string): string | undefined {
  if (keyword.trim() === '') return 'キーワードを入力してください'
  if (value.trim() === '') return '棚のキーを入力してください'
  return undefined
}

/**
 * valueKeyMismatch は入力した値と実効の棚キーが食い違うときの説明を返す
 * （一致・未取得なら undefined）。
 *
 * 値にも自動キーの正規化がかかり、最初の空白などで切れる。`NHK高校講座 数学I` と
 * `NHK高校講座 化学` は同じ棚キー `NHK高校講座` になり、割るつもりのルールが
 * 同じ棚に落ちる。空文字は「正規化で空になる」（ルールは作れない）。
 */
export function valueKeyMismatch(value: string, valueKey: string | undefined): string | undefined {
  if (valueKey === undefined || value.trim() === '') return undefined
  if (valueKey === '') return 'この値は棚キーになりません（記号のみなど）'
  if (valueKey === value) return undefined
  return `この値は棚キー ${valueKey} として扱われます`
}

/**
 * isShelvesAggregating は、棚の取得がサーバーの集計待ち（503）で失敗したかを返す。
 *
 * 絞り込みの無い棚は、サーバーが集計しておいた写しから返る。写しはサーバーの起動から数秒で
 * できるので、それまでの 503 は失敗ではなく「集計中」として扱う（docs/data/series.md「棚の写し」）。
 */
export function isShelvesAggregating(error: unknown): boolean {
  return error instanceof ApiError && error.status === 503
}

/** 集計待ちの間に取り直す回数の上限。間隔と掛けて 1 分ほど待つ。 */
const shelvesAggregatingRetries = 30
/** 集計待ちの間に取り直す間隔（ms）。サーバーが Retry-After で示す秒数と同じにする。 */
const shelvesAggregatingRetryDelayMs = 2_000
/** TanStack Query が retry を指定されなかったときの回数。 */
const tanstackDefaultRetries = 3

type RetryOption = boolean | number | ((failureCount: number, error: Error) => boolean) | undefined
type RetryDelayOption = number | ((failureCount: number, error: Error) => number) | undefined

/** 集計待ち以外の失敗で、クライアントの既定の retry を TanStack Query と同じ規則で解く。 */
function fallbackRetry(retry: RetryOption, failureCount: number, error: unknown): boolean {
  if (typeof retry === 'function') return retry(failureCount, error as Error)
  if (typeof retry === 'boolean') return retry
  return failureCount < (retry ?? tanstackDefaultRetries)
}

/** 集計待ち以外の失敗で、クライアントの既定の retryDelay を TanStack Query と同じ規則で解く。 */
function fallbackRetryDelay(retryDelay: RetryDelayOption, failureCount: number, error: unknown): number {
  if (typeof retryDelay === 'function') return retryDelay(failureCount, error as Error)
  if (typeof retryDelay === 'number') return retryDelay
  return Math.min(1_000 * 2 ** failureCount, 30_000)
}

/** shelvesQueryRetry が集計待ち以外の失敗で使う、クライアントの既定の取り直し。 */
export type ShelvesRetryDefaults = { retry?: RetryOption; retryDelay?: RetryDelayOption }

/**
 * shelvesQueryRetry は棚のクエリに渡す取り直しの設定を作る。集計待ちの 503 は間隔を固定して長めに待ち、
 * ほかの失敗はクライアントの既定（defaults）どおりに扱う。取り直しの間、クエリは pending のままなので、
 * 画面は読み込み中の表示を続ける。
 */
export function shelvesQueryRetry(defaults: ShelvesRetryDefaults = {}) {
  return {
    retry: (failureCount: number, error: unknown): boolean =>
      isShelvesAggregating(error)
        ? failureCount < shelvesAggregatingRetries
        : fallbackRetry(defaults.retry, failureCount, error),
    retryDelay: (failureCount: number, error: unknown): number =>
      isShelvesAggregating(error)
        ? shelvesAggregatingRetryDelayMs
        : fallbackRetryDelay(defaults.retryDelay, failureCount, error),
  }
}

/** useShelvesQueryRetry は、いまの QueryClient の既定を引き継いだ shelvesQueryRetry を返す。 */
export function useShelvesQueryRetry() {
  const queryClient = useQueryClient()
  return useMemo(() => {
    const queries = queryClient.getDefaultOptions().queries
    return shelvesQueryRetry({
      retry: queries?.retry as RetryOption,
      retryDelay: queries?.retryDelay as RetryDelayOption,
    })
  }, [queryClient])
}
