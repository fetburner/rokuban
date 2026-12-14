import type { QueryClient, QueryFilters } from '@tanstack/react-query'

import { getListContinueWatchingQueryKey, type Recording } from '@/api/generated'
import { recordingsQueryKeyPrefix, shelvesQueryKeyPrefix } from '@/lib/events'

/**
 * recordingDetailQueryKey は録画詳細ページ自身のクエリキー。
 *
 * orval が生成する `getGetRecordingQueryKey`（`['/api/recordings/{id}']`、id を埋め込んだ
 * 1 要素の文字列）は使わない。一覧側の mutater（`RecordingActions` / `AddEncodeProfilesAction`）は
 * どちらも `[recordingsQueryKeyPrefix]` で invalidate する。TanStack Query の既定の前方一致は
 * 先頭要素から比べるので、生成キーはそこに掛からない。**先頭要素を一覧と同じ
 * `recordingsQueryKeyPrefix` に揃えておけば**、今ある mutater も将来足す mutater も、
 * 単体ページへの配線（`onMutated` のような prop）なしでこのキャッシュを巻き込む
 * （通し忘れは型エラーにならず黙って抜けるため、覚える運用にしない）。
 */
export function recordingDetailQueryKey(id: number) {
  return [recordingsQueryKeyPrefix, 'detail', id] as const
}

/**
 * seedRecordingDetail は一覧で既に持っている録画を、移動先の詳細ページのキャッシュへ先に入れる。
 *
 * 次のエピソードへ移るとき、詳細の取得が終わるまで空の画面（スケルトン）にするとプレイヤーの
 * DOM ごと消え、全画面が解除される。行の中身で先に描き、`updatedAt: 0` で stale にして
 * 描画後に取り直させる（一覧の行と詳細の差は取り直しで埋まる）。
 */
export function seedRecordingDetail(queryClient: QueryClient, recording: Recording) {
  const key = recordingDetailQueryKey(recording.id)
  if (queryClient.getQueryData(key) !== undefined) return
  queryClient.setQueryData(key, { status: 200, data: recording }, { updatedAt: 0 })
}

/** RecordingWatchedTarget は視聴状態を書いた録画のうち、同じ放送イベントの行を見分けるのに使う部分。 */
export type RecordingWatchedTarget = Pick<Recording, 'id' | 'networkId' | 'serviceId' | 'startAt'>

/**
 * settleRecordingWatched は視聴状態の書き込みが**成功した後**に、録画のキャッシュを確定値へ寄せてから取り直す。
 *
 * 無効化だけだと、裏にある一覧のキャッシュは古い印のまま stale になり、一覧へ戻ると古い値を一度描いてから
 * 取り直した値に替わる。そこで、既に持っている `Recording` の `watchedAt` だけを書き換えてから無効化する。
 * 書き換えるのは印の有無だけで、行を足したり消したりはしない（絞り込みへの所属・棚の件数は取り直しで決まる）。
 * 例外は続きからで、契約で決まる行だけを外す。
 *
 * - 印は放送イベント (networkId, serviceId, startAt) で束ねて返るので、同じイベントの行を全部書き換える。
 *   PUT の応答は 204 で時刻を返さないため、印の無い行には手元の時刻を仮に置く。画面は有無しか読まず、
 *   取り直しがサーバーの時刻に置き換える。
 * - PUT は押した録画の再生位置も消すので、その行の `resumePositionMs` を外す。DELETE は位置に触れない。
 * - PUT が成功したら、続きからのキャッシュから同じイベントの行を外す。続きからは視聴済みのイベントを返さない
 *   契約なので、外した結果は確定値である。DELETE の後は続きからに戻る行がありうるので、取り直しに任せる。
 * - 書き換えの前に、録画・続きから・棚の進行中の取得を止める。書き込みより前に出た取得が、後から古い値で
 *   上書きしないようにする。
 * - 最後に必ず無効化する。キャッシュの書き換えは表示を先に寄せるだけで、正本は取り直した値である。
 *   続きからと棚はキーの先頭が `/api/recordings` と違うので、別に指定する。視聴済みの書き込みは SSE を
 *   出さないので、指定しないと 60 秒周期の取り直しまで古い値が残る。
 */
export async function settleRecordingWatched(
  queryClient: QueryClient,
  target: RecordingWatchedTarget,
  watched: boolean,
  now: Date = new Date(),
) {
  const recordings = { queryKey: [recordingsQueryKeyPrefix] }
  const continueWatching = { queryKey: getListContinueWatchingQueryKey() }
  const dependents: QueryFilters[] = [recordings, continueWatching, { queryKey: [shelvesQueryKeyPrefix] }]
  await Promise.all(dependents.map((filters) => queryClient.cancelQueries(filters)))
  queryClient.setQueriesData(recordings, (data: unknown) => patchWatchedData(data, target, watched, now.toISOString()))
  if (watched) queryClient.setQueriesData(continueWatching, (data: unknown) => dropWatchedEvent(data, target))
  await Promise.all(dependents.map((filters) => queryClient.invalidateQueries(filters)))
}

/** dropWatchedEvent は続きからの応答のうち、視聴済みにした放送イベントの行を外す。エラー応答と形の違う応答には触れない。 */
function dropWatchedEvent(data: unknown, target: RecordingWatchedTarget): unknown {
  if (data === null || typeof data !== 'object' || !('status' in data) || data.status !== 200 || !('data' in data)) {
    return data
  }
  const body = data.data
  if (!Array.isArray(body)) return data
  const kept = body.filter(
    (item: unknown) => !isRecordingLike(item) || (item.id !== target.id && !sameBroadcastEvent(item, target)),
  )
  return kept.length === body.length ? data : { ...data, data: kept }
}

function patchWatchedData(data: unknown, target: RecordingWatchedTarget, watched: boolean, nowIso: string): unknown {
  if (data === null || typeof data !== 'object') return data
  if ('pages' in data && Array.isArray(data.pages)) {
    const pages = data.pages.map((page: unknown) => patchWatchedData(page, target, watched, nowIso))
    return pages.some((page, index) => page !== (data.pages as unknown[])[index]) ? { ...data, pages } : data
  }
  if (!('status' in data) || data.status !== 200 || !('data' in data)) return data
  const body = data.data
  if (Array.isArray(body)) {
    const next = body.map((item: unknown) => patchWatchedRecording(item, target, watched, nowIso))
    return next.some((item, index) => item !== body[index]) ? { ...data, data: next } : data
  }
  const next = patchWatchedRecording(body, target, watched, nowIso)
  return next === body ? data : { ...data, data: next }
}

function patchWatchedRecording(item: unknown, target: RecordingWatchedTarget, watched: boolean, nowIso: string): unknown {
  if (!isRecordingLike(item)) return item
  const self = item.id === target.id
  if (!self && !sameBroadcastEvent(item, target)) return item
  if (!watched) {
    if (item.watchedAt === undefined) return item
    const { watchedAt: _cleared, ...rest } = item
    return rest
  }
  const clearsPosition = self && item.resumePositionMs !== undefined
  if (item.watchedAt !== undefined && !clearsPosition) return item
  const next = { ...item, watchedAt: item.watchedAt ?? nowIso }
  if (clearsPosition) delete next.resumePositionMs
  return next
}

function isRecordingLike(item: unknown): item is Recording {
  return (
    item !== null &&
    typeof item === 'object' &&
    'id' in item &&
    typeof item.id === 'number' &&
    'networkId' in item &&
    'serviceId' in item &&
    'startAt' in item
  )
}

function sameBroadcastEvent(item: Recording, target: RecordingWatchedTarget) {
  return (
    item.networkId === target.networkId &&
    item.serviceId === target.serviceId &&
    Date.parse(item.startAt) === Date.parse(target.startAt)
  )
}
