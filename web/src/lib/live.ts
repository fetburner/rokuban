/**
 * ライブ視聴（M4-4）の純関数群。
 *
 * URL 組み立て・エラー分類・初期チャンネル選択は DOM にも player（`@mpeg2toh264/player`）にも
 * 依存しないので、ここに集約してテストする。実再生（`<video>` / MSE の初期化）は jsdom で測れない
 * ため `lib/use-ts-session.ts` 側にとどめ、状態遷移の判定だけをここに置く
 * （CLAUDE.md「jsdom が測れないものは実装より先に判定手段を作る」の対称形 ---
 * ここでは判定できる部分とできない部分を先に切り分けている）。
 */

import type { Service } from '@/api/generated'
import { recordingTimeline } from '@/lib/recording-timeline'

/**
 * liveStreamURL はライブの TS を配る URL を組み立てる（[docs/api.md](../../../docs/api.md) §ライブ視聴）。
 *
 * パスの `networkId` / `serviceId` は SI の値そのもの。mirakc が要求する合成 id への変換は
 * サーバー側で行う。接続を切ればサーバーも止まる（離脱の通知は無い）。
 */
export function liveStreamURL(site: string, networkId: number, serviceId: number): string {
  return `/api/sites/${encodeURIComponent(site)}/networks/${networkId}/services/${serviceId}/live/stream`
}

/**
 * LiveAudioChoice は HLS 再生の音声（ISDB の二重音声の主 / 副）。`undefined` は標準
 * （二重音声なら主と副が左右に分かれて聞こえる、今までと同じ音声）。
 *
 * **選択はプレイヤーの中だけで効き、サーバーには送らない。** streamer は標準 / 主 /
 * 副の 3 本を HLS の代替音声レンディションとして常に出しており、プレイヤーが
 * そのどれを取るかを選ぶ（docs/api/media.md §音声）。二重音声でない番組で主 / 副を
 * 選ぶと片側のチャンネルだけになる。
 */
export type LiveAudioChoice = 'main' | 'sub'

/** validLiveAudio は `?audio=` の値を検査する。未知の値は `undefined`（標準）に落とす。 */
export function validLiveAudio(requested: unknown): LiveAudioChoice | undefined {
  return requested === 'main' || requested === 'sub' ? requested : undefined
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

/** LiveDiagnostics は hls.js から読み取った遅延・バッファの計器値（issue #476）。 */
export type LiveDiagnostics = {
  latencySec: number | null
  bufferSec: number | null
}

/** liveDiagnosticsMissingLabel はまだ値が定まっていないときの表示。 */
const liveDiagnosticsMissingLabel = '—'

/**
 * missingOr は欠損値（`null` / `NaN`）なら `liveDiagnosticsMissingLabel` を、
 * そうでなければ `format` の結果を返す。
 *
 * 呼び出し側（`lib/hls-session-decisions.ts` の `readHlsDiagnostics`）が
 * 既に欠損を `null` に正規化して渡す前提だが、
 * `NaN` もここで弾く --- `hls.latency` はライブ同期点が決まる前は `NaN` では
 * なく `0` を返す（`LatencyController.get latency()` が `this._latency || 0`。
 * `node_modules/hls.js` 1.7.1 で確認済み）ため呼び出し側が `0` を欠損として
 * 弾いているが、ここでの `NaN` チェックはそれをすり抜けた場合の保険。
 */
function missingOr(value: number | null, format: (n: number) => string): string {
  return value === null || !Number.isFinite(value) ? liveDiagnosticsMissingLabel : format(value)
}

/** formatLiveDiagnostics は計器 1 行ぶんの表示文字列。 */
export function formatLiveDiagnostics(diagnostics: LiveDiagnostics): string {
  const buffer = `先読み${missingOr(diagnostics.bufferSec, (n) => `${Math.round(n)}秒`)}`
  const latency = `放送から${missingOr(diagnostics.latencySec, (n) => `約${Math.round(n)}秒`)}`
  return `${latency} / ${buffer}`
}
