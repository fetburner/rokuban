/**
 * ライブ視聴の純関数群。
 *
 * URL 組み立て・エラー分類・停滞の判定・計器の値・初期チャンネル選択は DOM にも player にも
 * 依存しないので、ここに集約してテストする。`<video>` と player に触れる部分は
 * `lib/use-ts-session.ts` と `components/live-player.tsx` にとどめる。
 */

import type { Service } from '@/api/generated'
import { recordingTimeline } from '@/lib/recording-timeline'

/**
 * liveStreamURL は中継の URL を組み立てる（OpenAPI 外。
 * [docs/api/media/live.md](../../../docs/api/media/live.md)）。
 *
 * パスの `networkId` / `serviceId` は **SI の値そのもの** ---
 * `GET /api/sites/{site}/services` が返すのと同じ id 空間である。mirakc が要求する
 * 合成 id への変換は streamer 側で行う。
 */
export function liveStreamURL(site: string, networkId: number, serviceId: number): string {
  return (
    `/api/sites/${encodeURIComponent(site)}` +
    `/networks/${networkId}/services/${serviceId}/live/stream`
  )
}

/**
 * LiveAudioChoice は再生の音声（ISDB の二重音声の主 / 副）。`undefined` は標準
 * （二重音声なら主と副が左右に分かれて聞こえる、今までと同じ音声）。
 *
 * **選択は player の中だけで効き、サーバーには送らない。** 中継は放送 TS をそのまま返すので、
 * 音声の選択は `applyTsAudio` が player に写す。二重音声なら主 / 副を、そうでなく音声が
 * 2 本あれば 1 本目 / 2 本目を選ぶ。音声が 1 本だけなら、主 / 副を選んでも変わらない。
 */
export type LiveAudioChoice = 'main' | 'sub'

/** validLiveAudio は `?audio=` の値を検査する。未知の値は `undefined`（標準）に落とす。 */
export function validLiveAudio(requested: unknown): LiveAudioChoice | undefined {
  return requested === 'main' || requested === 'sub' ? requested : undefined
}

/**
 * liveStallTimeoutMs は「映像が進んでいない」と見なすまでの猶予（ミリ秒）。
 * テストから参照するので export する。
 *
 * 12 秒は、放送 TS の再生が数秒の遅れで一時的に止まるのを停滞と誤らない程度の余裕である。
 * 観測は 1 秒の刻みで行う。
 */
export const liveStallTimeoutMs = 12_000

/**
 * ProgressWatch は「映像が進んでいるか」の観測状態（issue #871）。
 *
 * `progressedAtMs` は最後に `currentTime` が動いたと判定した時刻で、
 * `currentTime` はそのときの値である。**「進んでいない時間」は持たない** ---
 * 毎回 `nowMs - progressedAtMs` で作り直せるので `stalledForMs` が導出する。
 */
export type ProgressWatch = {
  progressedAtMs: number
  currentTime: number
}

/**
 * nextProgressWatch は観測を 1 回反映した次の状態を返す。
 *
 * **`currentTime` が違えば進んだと見なす（`!==`。大小は見ない）。** ライブ同期点の
 * 補正で `currentTime` は後退しうるし、「進んだ」の判定に `>` を使うと後退の後に
 * 通常どおり再生が続いても無進捗の時計が止まらない（誤って停滞と読む）。
 *
 * `watch` が `null`（観測の基準が無い）なら、この観測を基準にして返す。
 */
export function nextProgressWatch(
  watch: ProgressWatch | null,
  nowMs: number,
  currentTime: number,
): ProgressWatch {
  if (watch === null || currentTime !== watch.currentTime) {
    return { progressedAtMs: nowMs, currentTime }
  }
  return watch
}

/**
 * stalledForMs は最後に映像が進んでからの経過（ミリ秒）。基準が無ければ 0。
 *
 * 判定する側が `liveStallTimeoutMs` と比べる（この関数は閾値を持たない）。
 */
export function stalledForMs(watch: ProgressWatch | null, nowMs: number): number {
  return watch === null ? 0 : nowMs - watch.progressedAtMs
}

/**
 * observeStall は観測を 1 回反映し、**停滞と見なすかどうか**を返す。
 * `true` を返したら呼び出し側はエラー表示に落とす（この関数は表示を持たない）。
 *
 * **DOM を読まない。** 判定に要るのは「一時停止しているか」「タブが見えているか」
 * 「いまの再生位置」「いまの時刻」だけなので、呼び出し側（`lib/use-ts-session.ts`）
 * が読んで `sample` として渡す。こうすると閾値（`liveStallTimeoutMs`）を含む
 * 判定の本体がここに来て、実時間を使わずにテストできる
 * （jsdom のタイマーで 12 秒を作る必要が無い）。
 *
 * **`paused` の間と非表示タブでは数えず、基準を捨てる（`watch = null`）。**
 * `<video>` に `autoPlay` は無いので、再生を押す前は `currentTime` が進まないのが
 * 正常である。非表示タブでは `setInterval` が間引かれるので、捨てないと復帰した
 * 瞬間の巨大な差分で誤発火する。
 */
/** StallTracker は `observeStall` の観測の状態。 */
export type StallTracker = { watch: ProgressWatch | null }

/** createStallTracker は観測の初期状態を返す。 */
export function createStallTracker(): StallTracker {
  return { watch: null }
}

export function observeStall(
  tracker: StallTracker,
  sample: { paused: boolean; hidden: boolean; currentTime: number },
  nowMs: number,
): boolean {
  if (sample.paused || sample.hidden) {
    tracker.watch = null
    return false
  }
  tracker.watch = nextProgressWatch(tracker.watch, nowMs, sample.currentTime)
  return stalledForMs(tracker.watch, nowMs) >= liveStallTimeoutMs
}

/**
 * pickInitialService は `?service=<Service.id>` から初期選択チャンネル（`Service`）を
 * 決める。
 *
 * `requestedId` と `requestedSite` に一致するサービスがあればそれを使う。
 * site が未指定なら従来どおり id の一致だけを見る。一致しない（未指定・無効な id・
 * 一覧に無い id/site）ときは番組を持つ先頭のサービスへフォールバックする
 * --- マルチ編成のないサブサービス（`hasPrograms: false`）を既定にしても、今放送中の
 * 番組を出せず「いま放送中」欄が常に空になる。番組を持つサービスが 1 つも無ければ
 * 先頭のサービスを使う。サービス自体が 1 件も無ければ undefined（まだ取得できて
 * いない、または EPG プロジェクションが空）。
 */
export function pickInitialService<S extends Service & { site?: string }>(
  services: readonly S[],
  requestedId: number | undefined,
  requestedSite?: string,
): S | undefined {
  if (requestedId !== undefined) {
    const exact = services.find(
      (s) => s.id === requestedId && (requestedSite === undefined || s.site === requestedSite),
    )
    if (exact !== undefined) return exact
  }
  return services.find((s) => s.hasPrograms) ?? services[0]
}

/**
 * currentProgramWindow は「いま放送中」を取得するための時間窓を返す。
 *
 * 零幅の窓（`start === end`）は EPG の重なり判定（`start_at < end AND end_at > start`）
 * に対する境界ケースを避けるため、`windowMs`（既定 60 秒）ぶんの幅を持たせる。幅を
 * 持たせても、いま放送中の番組（開始が `nowMs` 以前・終了が `nowMs` より後）は
 * `end_at > start` かつ `start_at < end` を常に満たすので取得結果は変わらない。
 */
export function currentProgramWindow(
  nowMs: number,
  windowMs = 60_000,
): { start: string; end: string } {
  return {
    start: new Date(nowMs).toISOString(),
    end: new Date(nowMs + windowMs).toISOString(),
  }
}

/**
 * remainingProgramMinutes rounds up so a program with any time left still says
 * “残り 1 分”; an expired scheduled slot is kept at zero until EPG refreshes.
 */
export function remainingProgramMinutes(endAt: string, nowMs: number): number | null {
  const endMs = Date.parse(endAt)
  if (!Number.isFinite(endMs) || !Number.isFinite(nowMs)) return null
  return Math.max(0, Math.ceil((endMs - nowMs) / 60_000))
}

/** 番組表の予定終了を過ぎても「延長中」と見なす最長の時間。これを超えたら番組情報なしにする。 */
export const PROGRAM_OVERRUN_LIMIT_MS = 60 * 60_000

/**
 * scheduledProgramAt は nowMs に放送中の番組を返す。予定どおりの番組が無いときだけ、直前の番組の
 * 延長（overrun）と見なす。ただし予定終了の後に始まる番組が番組表にあれば、いまは放送の空き時間で
 * 延長ではないので null。延長は予定終了から {@link PROGRAM_OVERRUN_LIMIT_MS} までで、超えたら null。
 */
export function scheduledProgramAt<T extends { startAt: string; endAt: string }>(
  programs: readonly T[],
  nowMs: number,
): { program: T; overrun: boolean } | null {
  const spans = programs
    .map((program) => ({ program, start: Date.parse(program.startAt), end: Date.parse(program.endAt) }))
    .filter(({ start, end }) => Number.isFinite(start) && Number.isFinite(end))
  const current = spans.find(({ start, end }) => start <= nowMs && nowMs < end)
  if (current) return { program: current.program, overrun: false }
  const last = spans
    .filter(({ start, end }) => start <= nowMs && end <= nowMs)
    .sort((a, b) => b.end - a.end)[0]
  if (!last || nowMs - last.end > PROGRAM_OVERRUN_LIMIT_MS) return null
  if (spans.some(({ start }) => start >= last.end)) return null
  return { program: last.program, overrun: true }
}

export type LiveProgramAxis = {
  plannedSeconds: number
  liveEdgeSeconds: number
  maxSeconds: number
}

/** Keep the planned end visible while letting the live edge move past it. */
export function liveProgramAxis(
  startAt: string,
  endAt: string,
  nowMs: number,
): LiveProgramAxis | null {
  const startMs = Date.parse(startAt)
  const endMs = Date.parse(endAt)
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || !Number.isFinite(nowMs) || endMs <= startMs) {
    return null
  }
  const plannedSeconds = (endMs - startMs) / 1000
  const liveEdgeSeconds = Math.max(0, (nowMs - startMs) / 1000)
  return {
    plannedSeconds,
    liveEdgeSeconds,
    maxSeconds: Math.max(plannedSeconds, liveEdgeSeconds),
  }
}

export type ProgramRecordingAccess = {
  canStartOver: boolean
  canSeek: boolean
  recordingHeadSeconds: number | null
}

/** Resolve which part of a scheduled programme has an associated recording. */
export function programRecordingAccess(
  recordingId: number | null | undefined,
  programStartAt: string,
  recordingStartedAt: string | null | undefined,
): ProgramRecordingAccess {
  const hasRecording = recordingId !== null && recordingId !== undefined
  const head = hasRecording && recordingStartedAt
    ? recordingTimeline({ startAt: programStartAt, durationMs: 0, startedAt: recordingStartedAt }).recordingHeadSeconds
    : null
  return {
    canStartOver: hasRecording && head !== null,
    canSeek: hasRecording && head !== null,
    recordingHeadSeconds: head,
  }
}

/** A picked point is usable only when it is inside both the recorded and live portions. */
export function isRecordedProgramOffset(
  targetSeconds: number,
  recordingHeadSeconds: number | null,
  liveEdgeSeconds: number,
): boolean {
  return (
    Number.isFinite(targetSeconds) &&
    Number.isFinite(liveEdgeSeconds) &&
    recordingHeadSeconds !== null &&
    Number.isFinite(recordingHeadSeconds) &&
    targetSeconds >= recordingHeadSeconds &&
    targetSeconds <= liveEdgeSeconds
  )
}

/** Return the next scheduled boundary (start or end), without inventing polling. */
export function nextProgramBoundaryMs(
  programs: readonly { startAt: string; endAt: string }[],
  nowMs: number,
): number | null {
  let next: number | null = null
  for (const program of programs) {
    for (const value of [program.startAt, program.endAt]) {
      const time = Date.parse(value)
      if (Number.isFinite(time) && time > nowMs && (next === null || time < next)) next = time
    }
  }
  return next
}

/** Refresh at a known schedule boundary, or when an empty short query window expires. */
export function nextProgramRefreshMs(
  programs: readonly { startAt: string; endAt: string }[],
  nowMs: number,
  windowEndMs: number,
): number {
  return nextProgramBoundaryMs(programs, nowMs) ?? Math.max(nowMs, windowEndMs)
}

/** LiveLoadError はプレイリスト読み込み失敗の分類。 */
export type LiveLoadError =
  // streamer に到達できない（fetch 自体が reject）。ハイブリッド構成では
  // 自宅側が落ちているときに起きる正常状態（docs/overview.md §サーバーレスデプロイ）
  | { kind: 'unreachable' }
  // 503。同時セッション上限 / チューナー枯渇 / シャットダウン中のいずれか。
  // 本文（プレーンテキスト）はそのまま運ぶ
  | { kind: 'capacity'; message: string }
  // 想定外のステータス
  | { kind: 'other'; status: number; message: string }

/** LiveLoadErrorInput はプレイリスト取得に失敗したときの HTTP / network 情報。 */
export type LiveLoadErrorInput =
  | { kind: 'network' }
  | { kind: 'http'; status: number; body: string }

/** LiveLoadErrorClassifier は再生方式に応じて取得失敗を分類する関数。 */
export type LiveLoadErrorClassifier = (result: LiveLoadErrorInput) => LiveLoadError

/**
 * classifyLiveLoadError はプレイリスト取得の結果をエラー種別に分類する。
 *
 * 503 は `capacity` に分類する。
 * 本文は必ずそのまま運ぶ（docs/frontend.md「エラーの本文も UI まで運ぶ」）。
 */
export function classifyLiveLoadError(result: LiveLoadErrorInput): LiveLoadError {
  if (result.kind === 'network') return { kind: 'unreachable' }
  if (result.status === 503) return { kind: 'capacity', message: result.body.trim() }
  return { kind: 'other', status: result.status, message: result.body.trim() }
}

/**
 * LiveDiagnostics は再生の計器の値。先読み（現在位置より先に溜まっている秒数）だけを持つ。
 *
 * 「放送から」は持たない。player は放送の時刻も受信の端も公開していない（`player.d.ts` の
 * イベントに無い）。値が無いときは `null`。
 */
export type LiveDiagnostics = {
  bufferSec: number | null
}

/**
 * liveBufferAheadSeconds は現在位置を含む buffered 範囲の終端までの秒数を返す。
 * 範囲が無ければ `null`（計器は「—」を出す）。
 *
 * 引数を `TimeRanges` 相当の形と `currentTime` にするのは、jsdom の `<video>` に依らずテストするため。
 */
export function liveBufferAheadSeconds(
  buffered: { readonly length: number; start(index: number): number; end(index: number): number },
  currentTime: number,
): number | null {
  for (let i = 0; i < buffered.length; i++) {
    const start = buffered.start(i)
    const end = buffered.end(i)
    if (start <= currentTime && currentTime <= end) return Math.max(0, end - currentTime)
  }
  return null
}

/** formatLiveDiagnostics は計器 1 行ぶんの表示文字列。値が無いときは「—」。 */
export function formatLiveDiagnostics(diagnostics: LiveDiagnostics): string {
  const { bufferSec } = diagnostics
  const value = bufferSec === null || !Number.isFinite(bufferSec) ? '—' : `${Math.round(bufferSec)}秒`
  return `先読み${value}`
}

/**
 * retryLiveFailure は player の失敗の後に、同じ URL を 1 回だけ取り直して失敗の種類を分類する。
 *
 * player の `error` は HTTP の状態も本文も運ばない。失敗の後に取り直すのは、今の状態を見るためで、
 * 最初の失敗の原因とは限らない。取り直しが 200 なら中継はいま開けているので、要求を中断して
 * 再試行を案内する中立のエラーにする（`other` で本文は空）。503 は容量エラー、その他は status と本文。
 * fetch が reject したら `unreachable`。
 *
 * 503 のときは mirakc がストリームを開かないので、チューナーは使わない。
 */
export async function retryLiveFailure(
  url: string,
  signal?: AbortSignal,
  classifyError: LiveLoadErrorClassifier = classifyLiveLoadError,
): Promise<LiveLoadError> {
  let response: Response
  try {
    response = await fetch(url, { signal })
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') throw err
    return classifyError({ kind: 'network' })
  }
  if (response.ok) {
    // 200 の本文は読まない。伸び続けるストリームを受け取り続けないよう、ここで中断する。
    await response.body?.cancel().catch(() => {})
    return { kind: 'other', status: response.status, message: '' }
  }
  const body = await response.text().catch(() => '')
  return classifyError({ kind: 'http', status: response.status, body })
}

