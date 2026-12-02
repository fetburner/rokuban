import {
  createRootRoute,
  createRoute,
  HeadContent,
  lazyRouteComponent,
  Outlet,
  redirect,
} from '@tanstack/react-router'

import type { ProgramSearchRequest } from './api/generated'
import { AppShell } from './components/app-shell'
import { ErrorState, PageHeader } from './components/page'
import { pageTitle } from './lib/document-title'
import { importLazyModule } from './lib/lazy-module'
import { parseHomeMode, type HomeMode } from './lib/home-mode'
import { type LiveAudioChoice, validLiveAudio } from './lib/live'
import { parseCanonicalSearchConditions } from './lib/program-search'
import {
  parseProgramsSearch,
  serviceIdSchema,
  type ProgramsPageSearch,
} from './lib/programs-search'
import { parseReservationsSearch, type ReservationsPageSearch } from './lib/reservation-labels'
import {
  parseRecordingsSearch,
  parseSeriesSearch,
  parseRuleId,
  type RecordingsPageSearch,
} from './lib/recording-search'
import { asInteger, validValue } from './lib/url-search'

function lazyPage<TModule extends object, TExport extends keyof TModule & string>(
  importer: () => Promise<TModule>,
  exportName: TExport,
) {
  return lazyRouteComponent(importLazyModule(importer), exportName)
}

function LazyPageError() {
  return (
    <>
      <PageHeader title="画面を読み込めませんでした" />
      <ErrorState onRetry={() => window.location.reload()} retryLabel="再読み込み">
        画面の読み込みに失敗しました
      </ErrorState>
    </>
  )
}

const rootRoute = createRootRoute({
  // 子ルートの画面名が無い場合に使う製品名の既定値。
  head: () => ({ meta: [{ title: 'Rokuban' }] }),
  component: () => (
    <>
      {/* React 19 は HeadContent の <title>/<meta> を <head> へ移す。rootRoute では
          AppShell と兄弟に置く。子が例外を投げ、どの route にも errorComponent が無いと
          root も置き換わり、汎用画面に替わって <title> が消える（未処理 route の警告を実測）。
          routes.test.tsx は詳細 API に正しい応答を返し、描画後に title を再確認して
          一時的な title だけで通る偽陽性を防ぐ。 */}
      <HeadContent />
      <AppShell>
        <Outlet />
      </AppShell>
    </>
  ),
})

/**
 * `/` はホーム。起動時に録画状態・今夜の予約・視聴できる録画・異常を
 * 1 画面で把握できるようにする。番組表は `/programs` に置く。
 */
const homeRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/',
  validateSearch: (search: Record<string, unknown>): HomePageSearch => ({
    // `undefined` を明示して、不正な生の値が strict でない useSearch に残らないようにする。
    mode: parseHomeMode(search.mode),
  }),
  // ナビ（`components/app-shell.tsx` の `navItems`）・`PageHeader` と同じ
  // 「ホーム」を使う。
  head: () => ({ meta: [{ title: pageTitle('ホーム') }] }),
  component: lazyPage(() => import('./pages/home'), 'HomePage'),
  errorComponent: LazyPageError,
})

export type HomePageSearch = { mode?: HomeMode }

/**
 * 番組表のチャンネル絞り込みは `?service=<Service.id>` に持つ。壊れた
 * 値は `parseProgramsSearch` が要素ごとに落とすので、壊れたリンクでも画面は開く。
 */
const programsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/programs',
  validateSearch: (search: Record<string, unknown>): ProgramsPageSearch => ({
    ...parseProgramsSearch(search),
    cond: parseCanonicalSearchConditions(search.cond),
  }),
  // `pages/programs.tsx` の `<PageHeader title="番組">` と同じ表記。
  head: () => ({ meta: [{ title: pageTitle('番組') }] }),
  component: lazyPage(() => import('./pages/programs'), 'ProgramsPage'),
  errorComponent: LazyPageError,
})

/** SearchPageSearch は `/search` のクエリパラメータ。 */
export type SearchPageSearch = {
  /** ルール画面から検索画面へ条件を渡す元のルール ID。 */
  ruleId?: number
  /**
   * 検索条件そのもの（`ProgramSearchRequest`）。押した検索の結果を URL で
   * 共有・ブックマークでき、リロードと戻るで同じ結果に戻るようにするための
   * 宛先（`/recordings` の絞り込みと同じ判断）。
   *
   * **キーは `cond`。`/recordings` の `q`（キーワード 1 本）とは別物**なので
   * 同じ名前にしない。値は条件全体の JSON で、TanStack Router の既定の
   * parse / stringify がそのまま JSON として扱う。
   *
   * **`useSearch()` が返すのは URL の生の値ではない。** 下の `validateSearch` が
   * 検索画面の送る形へ畳んでから返す（`canonicalSearchConditions`）ので、
   * スキーマの既定値やフォームに無い次元は落ちている。
   *
   * 端末に残る「最後の条件」（`lib/search-storage.ts`）より**こちらが優先**
   * （docs/frontend/design.md §個人化）。
   */
  cond?: ProgramSearchRequest
}

/**
 * 検索は番組表とは別のルートに置く。番組表は EPG を時間軸で眺め、検索は
 * ruler と同じ条件コンパイラでルールの条件を試すため、役割が異なる。
 */
const searchRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/search',
  // 不正な値（数値に変換できない・非整数・NaN・Infinity）は undefined に落とす。
  // 存在しないルール id を積んだ壊れたリンクを踏んでも、検索画面は
  // 「ruleId 指定なし」の通常の検索フォームとして開ける。
  //
  // **落とす次元にも `undefined` を明示代入する**（`parseRecordingsSearch` /
  // `/live` の `service` と同じ形）。TanStack Router は非 strict
  // モードで `{ ...生の location.search, ...validateSearch の戻り値 }` の順に
  // 合成するので、キーを省略すると生の値（`/search?ruleId=abc` なら文字列
  // `"abc"`）がそのまま残り、`pages/search.tsx` が `ruleId !== undefined` を
  // 真と判断して `GET /api/rules/abc` を発火させていた。
  //
  // `parseRuleId` は `/recordings` の `ruleId`（`lib/recording-search.ts`）と
  // 同じ `rules.id` を扱うキーなので、パースの流儀をそちらと共有する。
  //
  // `cond` は openapi 由来のスキーマ（`api/zod.ts` の `SearchProgramsBody`）で
  // まるごと検証する。壊れた条件（古い共有リンク・手で書き換えた URL）は
  // `undefined` に落として、条件なしの検索フォームとして開く。
  validateSearch: (search: Record<string, unknown>): SearchPageSearch => {
    // `/programs` と同じパーサを使う。空条件・未知キーだけの条件を undefined に
    // 畳み、条件なしの全件検索を URL から起動しない。
    const cond = parseCanonicalSearchConditions(search.cond)
    return {
      ruleId: parseRuleId(search.ruleId),
      cond,
    }
  },
  // `pages/search.tsx` の `<PageHeader title="検索">` と同じ表記。
  head: () => ({ meta: [{ title: pageTitle('検索') }] }),
  component: lazyPage(() => import('./pages/search'), 'SearchPage'),
  errorComponent: LazyPageError,
})

const rulesRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/rules',
  // `pages/rules.tsx` の `<PageHeader title="ルール">` と同じ表記。
  head: () => ({ meta: [{ title: pageTitle('ルール') }] }),
  component: lazyPage(() => import('./pages/rules'), 'RulesPage'),
  errorComponent: LazyPageError,
})

/**
 * CMLogoPageSearch は `/cm-logos` のクエリパラメータ。
 *
 * 録画詳細の「CM 検出に失敗」の導線が `(networkId, serviceId, recordingId)` を
 * 載せ、その局を開いた状態・その録画のコマで開く。**どの局かは一覧から引けない**
 * ので、局の id を URL に載せる（`/shelves` の `value` と同じ判断）。
 */
export type CMLogoPageSearch = {
  network?: number
  service?: number
  /** コマを取り寄せる録画。**その録画が指定の局のものかは確かめない**（別の局の録画を渡すとその録画のコマが出る）。 */
  recording?: number
}

/** CMLogoStationPageSearch は新しい局画面のクエリパラメータ。 */
export type CMLogoStationPageSearch = {
  /** 初期表示する録画。省略時は API が返す frameRecordingId を使う。 */
  recording?: number
}

/** parseCMLogoSearch は正の整数だけを通し、他は落として undefined にする。 */
function parseCMLogoSearch(search: Record<string, unknown>): CMLogoPageSearch {
  const positive = (v: unknown): number | undefined => {
    const n = asInteger(v)
    return typeof n === 'number' && n > 0 ? n : undefined
  }
  return {
    network: positive(search.network),
    service: positive(search.service),
    recording: positive(search.recording),
  }
}

function parseCMLogoStationSearch(search: Record<string, unknown>): CMLogoStationPageSearch {
  const n = asInteger(search.recording)
  return { recording: typeof n === 'number' && n > 0 ? n : undefined }
}

/**
 * シリーズ一覧は録画一覧と同じライブラリの入口に置く。棚の値は表示に使うが、
 * タイルの宛先は代表録画 id の番組ハブである（docs/data/series.md §8）。
 * 絞り込みは録画一覧と同じ条件を URL に持ち、棚が受けない次元はパース時点で落とす
 * （`lib/recording-search.ts` の `parseSeriesSearch`）。
 */
const seriesRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/series',
  validateSearch: (search: Record<string, unknown>): RecordingsPageSearch =>
    parseSeriesSearch(search),
  head: () => ({ meta: [{ title: pageTitle('シリーズ') }] }),
  component: lazyPage(() => import('./pages/series'), 'SeriesPage'),
  errorComponent: LazyPageError,
})

/** `/shelves` は既存ブックマークをシリーズ一覧へ送る互換入口。 */
const shelvesRedirectRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/shelves',
  beforeLoad: () => {
    throw redirect({ to: '/series' })
  },
})

const cmLogosRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/cm-logos',
  validateSearch: (search: Record<string, unknown>): CMLogoPageSearch => parseCMLogoSearch(search),
  // 「CM ロゴ」だと番組表の局ロゴと読める。この画面が扱うのは CM 検出器が映像から
  // 探すロゴである（`pages/cm-logos.tsx` の `<PageHeader>` と同じ表記）。
  head: () => ({ meta: [{ title: pageTitle('CM 検出のロゴ') }] }),
  component: lazyPage(() => import('./pages/cm-logos'), 'CMLogosPage'),
  errorComponent: LazyPageError,
})

const cmLogoStationRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/cm-logos/$networkId/$serviceId',
  validateSearch: (search: Record<string, unknown>): CMLogoStationPageSearch =>
    parseCMLogoStationSearch(search),
  head: () => ({ meta: [{ title: pageTitle('CM 検出のロゴ') }] }),
  component: lazyPage(() => import('./pages/cm-logos'), 'CMLogoStationPage'),
  errorComponent: LazyPageError,
})

const reservationsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/reservations',
  validateSearch: (search: Record<string, unknown>): ReservationsPageSearch =>
    parseReservationsSearch(search),
  // `pages/reservations.tsx` の `<PageHeader title="予約">` と同じ表記。
  head: () => ({ meta: [{ title: pageTitle('予約') }] }),
  component: lazyPage(() => import('./pages/reservations'), 'ReservationsPage'),
  errorComponent: LazyPageError,
})

/**
 * 予約詳細のディープリンクは `(site, programId)` を宛先にする。
 *
 * 予約行は ruler により削除・再実体化されるため、その行 ID を URL に使うと
 * 共有リンクが 404 になる。放送側から与えられる `(site, programId)` は再実体化後も
 * 同じ予約を指す。
 */
const reservationDetailRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/reservations/$site/$programId',
  // このルートには loader がなく、番組名はコンポーネント側の react-query が
  // 取得するため `head` から読めない。タイトルは安定した画面名にし、番組名は本文に出す。
  head: () => ({ meta: [{ title: pageTitle('予約の詳細') }] }),
  component: lazyPage(() => import('./pages/reservation-detail'), 'ReservationDetailPage'),
  errorComponent: LazyPageError,
})

/**
 * 録画検索は `/recordings` に同居する（別ルートにしない）。
 * 条件は URL に載せ、リロード・共有・戻るで同じ結果になるようにする。
 * 不正な値は `/search` の `ruleId` と同じ流儀で落とし、壊れたリンクを踏んでも
 * 「その条件なし」で開ける（`lib/recording-search.ts` の `parseRecordingsSearch`）。
 */
const recordingsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/recordings',
  validateSearch: (search: Record<string, unknown>): RecordingsPageSearch =>
    parseRecordingsSearch(search),
  // `pages/recordings.tsx` の `<PageHeader title="録画">` と同じ表記。
  head: () => ({ meta: [{ title: pageTitle('録画') }] }),
  component: lazyPage(() => import('./pages/recordings'), 'RecordingsPage'),
  errorComponent: LazyPageError,
})

/** RecordingDetailSearch は `/recordings/$id` のクエリパラメータ。 */
export type RecordingDetailSearch = {
  /**
   * 録画 HLS の画質（`live.profiles` の名前）。省略時・未知の名前のときは既定
   * （サーバー側の先頭プロファイル）に落ちる。
   *
   * **`profile` という名前にしない。** この画面には `encode.profiles`（完了後の
   * VOD）と `live.profiles`（録画 HLS）の 2 軸が同居し、素の `profile` では
   * どちらを読むのかが決まらない。`liveProfile` は設定キー（`live.profiles`）と
   * 一覧 API（`GET /api/live-profiles`）の名前に一致する。
   *
   * **値域の検査はここでは書けない**（`?site=` と同じ分担）。選べる名前の一覧は
   * 録画 API の `hlsPlayback`（その録画で再生できる profile）から実行時に決まるので、
   * ここでできるのは「非空の文字列か」までである。実在の判定は一覧を読める
   * `components/recording-detail-panel.tsx` が `validLiveProfile`（`lib/live.ts`）
   * で行う。
   */
  liveProfile?: string
  /** 録画 HLS の音声。`main` / `sub` を保持し、標準は省略する（`/live` と同じ `?audio=`）。 */
  audio?: LiveAudioChoice
  /** ホームの「最初から」導線。再生位置を復元せず録画の先頭から始める。 */
  fromBeginning?: boolean
}

/**
 * 録画単体の遷移先。`recordings.id` は作成後に変わらないため URL に使える。
 * 予約 ID と異なり、導出し直すと変わる値ではない。
 */
const recordingDetailRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/recordings/$id',
  // 録画 HLS の画質。**落とすときは `undefined` を明示代入する**
  // （`parseRecordingsSearch` / `/live` と同じ形）。TanStack Router は
  // 非 strict モードで `{ ...生の location.search, ...validateSearch の戻り値 }` の
  // 順に合成するので、キーを省略すると生の値（`/recordings/1?liveProfile=` なら
  // 空文字）がそのまま残り、`RecordingDetailSearch` の型が実行時に嘘になる。
  validateSearch: (search: Record<string, unknown>): RecordingDetailSearch => ({
    liveProfile:
      typeof search.liveProfile === 'string' && search.liveProfile !== ''
        ? search.liveProfile
        : undefined,
    audio: validLiveAudio(search.audio),
    fromBeginning: search.fromBeginning === true || search.fromBeginning === 'true' ? true : undefined,
  }),
  // 録画名は `useGetRecording`（react-query。コンポーネント側で取得する）が
  // 持っていて、`loader` を持たないこのルートの `head` からは見えない
  // （`reservationDetailRoute` と同じ理由。詳細はそちらのコメント）。`pages/
  // recording-detail.tsx` の `<h1>` と同じ「録画の詳細」に留める。
  head: () => ({ meta: [{ title: pageTitle('録画の詳細') }] }),
  component: lazyPage(() => import('./pages/recording-detail'), 'RecordingDetailPage'),
  errorComponent: LazyPageError,
})

/**
 * 番組ハブ（`/recordings/$id/series`）。シリーズの棚（`/shelves`）の代表から
 * 開く着地先で、1 つのシリーズの「次回」と録画の一覧を持つ。
 *
 * **`/series/$key` のような正規化キーの URL にしない。** 規則を変えた時点で
 * 404 ではなく 0 件で黙って壊れる。起点は録画 id（watcher が作る不可逆な事実の
 * id。purge 後も tombstone が残る）。docs/data/series.md §8「資源同定: 起点は録画 id」。
 */
const seriesHubRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/recordings/$id/series',
  // `pages/series-hub.tsx` の `<PageHeader title="シリーズ">` と同じ表記。
  head: () => ({ meta: [{ title: pageTitle('シリーズ') }] }),
  component: lazyPage(() => import('./pages/series-hub'), 'SeriesHubPage'),
  errorComponent: LazyPageError,
})

/** LivePageSearch は `/live` のクエリパラメータ。 */
export type LivePageSearch = {
  /**
   * 視聴中のチャンネル（`Service.id`。省略時・一覧に無い id は番組を持つ先頭の
   * サービスに落ちる。`lib/live.ts` の `pickInitialService`）。`/programs` /
   * `/recordings` の `?service=` と同じ id 空間。
   */
  service?: number
  /** service と組になる site。異なる site の同じ Service.id を区別する。 */
  site?: string
  /**
   * 画質（`live.profiles` の名前）。省略時・未定義のときは既定
   * （サーバー側の先頭プロファイル）に落ちる。
   *
   * **値域の検査はここでは書けない。** 選べる名前の一覧は実行時に
   * `GET /api/live-profiles` から来るので、ここでできるのは「非空の文字列か」
   * までである（`?site=` と同じ分担）。実在の判定は一覧を読める
   * `pages/live.tsx` 側で `validLiveProfile`（`lib/live.ts`）が行う。
   */
  profile?: string
  /** 音声（二重音声の主 / 副）。省略時は標準。 */
  audio?: LiveAudioChoice
}

/**
 * ライブ視聴は独立したルートに置く。番組表グリッドは `lg` 以上にしか出ないため、
 * グリッド上の「いま」だけを入口にするとモバイルで視聴を始められない。
 */
const liveRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/live',
  // 壊れたリンクや旧形式のリンクは、チャンネル指定なしの通常表示へ落とす。
  // 旧クエリ形式の `networkId` / `serviceId` は受け付けず、`LivePageSearch` にも含めない。
  //
  // **落とす次元にも `undefined` を明示代入する**（`parseRecordingsSearch` と
  // 同じ形）。TanStack Router は非 strict モードで
  // `{ ...生の location.search, ...validateSearch の戻り値 }` の順に合成するので、
  // キーを省略すると生の値（`/live?service=abc` なら文字列 `"abc"`）がそのまま
  // 残り、`LivePageSearch` の `service?: number` という型が実行時に嘘になる。
  // 旧ブックマークのキーは型に無いため URL に残るが、ページは参照しない。
  // チャンネル選択で object search を置き換えると消える（実測）。消すためだけに
  // 旧キーを型へ書き足さない。落とした旧形式の知識を型に残すことになる。
  //
  // **`?service=` は `/programs` / `/recordings` と同じ生成スキーマ
  // （`serviceIdSchema`）と同じアダプタ（`validValue` + `asInteger`）で検証する。**
  // 同じ名前・同じ id 空間のパラメータを別の流儀で検証すると値域が食い違う
  // （`Service.id` の上限は openapi の `maximum` が権威。
  // `internal/api/spec_bounds_test.go`）。整数性・安全整数の判定は `asInteger`
  // が持つ（生成スキーマに `.int()` は出ない。`lib/url-search.ts`）。
  validateSearch: (search: Record<string, unknown>): LivePageSearch => ({
    service: validValue(serviceIdSchema, search.service, { coerce: asInteger }),
    site: typeof search.site === 'string' && search.site !== '' ? search.site : undefined,
    // 形だけをここで見る（非空の文字列か）。一覧との突き合わせは
    // `pages/live.tsx` の `validLiveProfile`。**落とすときは `undefined` を
    // 明示代入する** --- 省略すると生の値が残る（上のコメントと同じ理由）。
    profile:
      typeof search.profile === 'string' && search.profile !== '' ? search.profile : undefined,
    // 値域が閉じている（主 / 副）ので、ここで全部検査できる。
    audio: validLiveAudio(search.audio),
  }),
  // `pages/live.tsx` の見出しと同じ表記。TanStack Router は末端から最初に
  // 見つけた title を使うため、ここを省くと rootRoute の製品名だけになる
  // （ルールから `/live` への遷移で実測）。
  head: () => ({ meta: [{ title: pageTitle('ライブ') }] }),
  component: lazyPage(() => import('./pages/live'), 'LivePage'),
  errorComponent: LazyPageError,
})

export const routeTree = rootRoute.addChildren([
  homeRoute,
  programsRoute,
  searchRoute,
  rulesRoute,
  seriesRoute,
  shelvesRedirectRoute,
  cmLogosRoute,
  cmLogoStationRoute,
  reservationsRoute,
  reservationDetailRoute,
  recordingsRoute,
  recordingDetailRoute,
  seriesHubRoute,
  liveRoute,
])
