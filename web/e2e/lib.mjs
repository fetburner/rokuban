// e2e/*.mjs 全体で共有する前置き。docs/workflow.md §テスト「非同期の空虚な成功に
// 注意する」と同じ理由で、ここに置くのは判定の**前後**（ブラウザの起動・終了、
// 配っている bundle が dist/ の現物と一致するかの確認、`/api/**` の配線、結果の
// 集計と終了コード）だけ。各スクリプト固有の判定（何が OK/NG かの基準）は置かない
// --- そちらは README.md「判定を足すときの規律」のとおり各 *.mjs 本体にとどめる。
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'
import { chromium, firefox, webkit } from 'playwright'

const ENGINES = { chromium, firefox, webkit }
const VALIDATE_FIXTURES_ONLY = process.env.E2E_VALIDATE_FIXTURES_ONLY === '1'

/**
 * launchBrowser は指定したエンジンでブラウザを起動する。既定は chromium。
 *
 * chromium 固定にしていない --- `live.mjs` は Playwright WebKit と
 * `{ channel: 'chrome' }`（実 H.264/AAC 再生のため）も起動する。
 */
export function launchBrowser(engine = 'chromium', options) {
  return ENGINES[engine].launch(options)
}

/** log は各スクリプトの `console.log` 呼び出しの薄いラッパー。 */
export const log = (...a) => console.log(...a)

/**
 * fontsSettled は、和文 webfont の CSS が入り、画面が使う面をすべて読み終えるまで待つ。
 * 和文の CSS は最初のデータの描画の後に入る（src/lib/japanese-font.ts）。そのため
 * document.fonts.ready だけでは Geist しか待たず、待った後に和文の差し替えで寸法が変わる。
 */
export async function fontsSettled(page, timeout = 15_000) {
  await page.waitForFunction(() => [...document.fonts].some((face) => face.family.includes('Noto Sans JP')), undefined, { timeout })
  // 面が入っただけでは、使う字の読み込みは始まっていない。レイアウトを確定させてから待つ。
  await page.evaluate(() => {
    void document.body.offsetHeight
    return document.fonts.ready.then(() => {})
  })
}

/**
 * finish は判定結果（`ng`）を集計して表示し、終了コードを決めて `process.exit`
 * する（呼び出し元に戻らない）。`browser` を渡すと終了前に close する。
 */
export async function finish(ng, browser) {
  log('\n=== 結果 ===')
  if (ng.length === 0) log('  すべて期待どおり')
  else ng.forEach((f) => log('  NG: ' + f))
  if (browser) await browser.close()
  process.exit(ng.length === 0 ? 0 : 1)
}

/**
 * verifyBundleMatches は `urlBase` が実際に配っている JS bundle のファイル名
 * （`index-<hash>.js`）と、ローカルの `dist/assets/` にある現物のファイル名を
 * 比較する。
 *
 * `page.route` で `/api/**` を丸ごと差し替える判定は、古い（無関係な）ビルドを
 * 配っているサーバーに対しても静かに動いてしまう --- サーバーが何のバイナリ・
 * dist を配っているかはその判定の関心外だからこそ、一致確認をここで能動的に
 * 行う。ファイル名にコンテンツハッシュが入っているため、内容が違えばファイル名も
 * 必ず違う（vite のデフォルト）。複数の worktree を並行して触っていると、
 * `--strictPort` を付けていても別 worktree の preview が同じポートに先に
 * 居座って自分の起動が黙って失敗し、`E2E_URL` が無関係な古いビルドを指したまま
 * 判定が進んでしまう事故が実際にあった（web/e2e/README.md 参照）。
 *
 * `dist/assets/` はこのスクリプトを `web/` をカレントディレクトリにして実行する
 * ことを前提に相対パスで読む。
 */
async function verifyBundleMatches(urlBase) {
  const rootHtml = await fetch(urlBase + '/').then((r) => r.text())
  const served = /assets\/(index-[^"]+\.js)/.exec(rootHtml)?.[1]
  const distDir = path.join(process.cwd(), 'dist', 'assets')
  let local
  try {
    local = readdirSync(distDir).find((f) => /^index-.*\.js$/.test(f))
  } catch {
    local = undefined
  }
  return { served, local, matches: served !== undefined && served === local }
}

/**
 * verifyBundleMatchesOrExit は ⓪ の前提確認をまとめて行う --- `verifyBundleMatches`
 * で一致を確認し、served/local をログへ残し、不一致なら `finish` で打ち切る
 * （`browser` を渡せば終了前に close する。まだ起動していない呼び出し元は
 * 省略してよい）。一致すれば呼び出し元へ戻る。
 */
export async function verifyBundleMatchesOrExit(urlBase, ng, browser) {
  const bundleCheck = await verifyBundleMatches(urlBase)
  log(`  配っている bundle: ${bundleCheck.served ?? '(取得できない)'}`)
  log(`  dist/assets/     : ${bundleCheck.local ?? '(見つからない。web/ で実行しているか確認)'}`)
  if (!bundleCheck.matches) {
    ng.push(
      `⓪ ${urlBase} が配っている bundle（${bundleCheck.served ?? '不明'}）が dist/assets/ の現物（${bundleCheck.local ?? '不明'}）と一致しない --- 別プロセス・古いビルドを測っている可能性が高いので、これ以降の判定を打ち切る`,
    )
    await finish(ng, browser)
  }
  log('  一致（このサーバーは自分のビルドを配っている）')
}

/**
 * validateFixturesOrExit は `verifyBundleMatchesOrExit` と構造的に同じ**前提条件**
 * チェック --- スクリプト固有の OK/NG 判定ではなく、以降の全判定が依拠する土台
 * そのもの（issue #468 のレビューで design.mjs から昇格。フィクスチャが契約
 * から遅れていても「唯一の視覚オラクル」が欠損データのまま撮れて誰も気付かない、
 * という壊れ方が実際にあった）。`pairs` は `[label, schema, item]` の配列
 * （呼び出し側が `フィクスチャ配列.map(...)` で組む）。1 件でも不一致なら
 * 他の判定を一切せず `finish` で打ち切る。
 *
 * **配列そのものではなく要素のスキーマで parse する。** orval は配列スキーマ
 * （`List*Response`）と要素スキーマ（`List*ResponseItem`）を別名で出すため、
 * 呼び出し側は要素スキーマを明示して渡すこと。
 *
 * `E2E_VALIDATE_FIXTURES_ONLY=1` のときは、検証結果を出した時点でプロセスを終了する。
 * このモードは各スクリプトの検証呼び出しがブラウザ起動より前にあることを前提に、
 * ブラウザ・preview サーバー・ビルド済み bundle なしで契約だけを CI から確認する
 * --- そのため呼び出し側はまだブラウザを起動しておらず、`finish` に渡す `browser`
 * は持たない。
 */
export async function validateFixturesOrExit(pairs, ng) {
  const before = ng.length
  for (const [label, schema, item] of pairs) {
    const result = schema.safeParse(item)
    if (!result.success) {
      const detail = result.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ')
      ng.push(`契約検証: ${label} が契約と一致しない --- ${detail}`)
    }
  }
  if (ng.length > before) {
    await finish(ng)
  }
  log('  すべてのフィクスチャが契約と一致')
  // ここに到達した時点で新規の失敗は無い（あれば直前の finish が exit している）。
  if (VALIDATE_FIXTURES_ONLY) process.exit(0)
}

/**
 * recordingMedia は `Recording.media` のフィクスチャを作る（サーバーが返す URL の形）。
 * 原本・コマは置き場 `takamatsu` の URL、サムネイル・シークタイル・encoded は置き場を含まない URL。
 * `profiles` は `encodedAssets` と同じ順のプロファイル名。
 * `playbackUrl` を渡すと、原本の放送 TS の URL（`recordingTsUrl` の形）を付ける。API は原本か取り込み中の
 * temp があるときだけ返し、世代を作り直す間は省く。
 */
export function recordingMedia(id, profiles = [], { original = true, playbackUrl } = {}) {
  return {
    ...(original
      ? {
          originalUrl: `/api/media/stores/takamatsu/recordings/${id}/file`,
          frameUrl: `/api/media/stores/takamatsu/recordings/${id}/frame`,
        }
      : {}),
    ...(playbackUrl === undefined ? {} : { playbackUrl }),
    thumbnailUrl: `/api/media/recordings/${id}/thumbnail`,
    thumbnailSmallUrl: `/api/media/recordings/${id}/thumbnail?size=small`,
    thumbnailXsmallUrl: `/api/media/recordings/${id}/thumbnail?size=xsmall`,
    seekTilesUrl: `/api/media/recordings/${id}/seek-tiles`,
    encoded: profiles.map((profile) => ({
      profile,
      url: `/api/media/recordings/${id}/file?profile=${encodeURIComponent(profile)}`,
      subtitlesUrl: `/api/media/recordings/${id}/file?profile=${encodeURIComponent(profile)}&track=subtitles`,
    })),
  }
}

/**
 * recordingTsUrl は `Recording.media.playbackUrl` の形（`/api/media/stores/{store}/recordings/{id}/ts/v{gen}`）。
 * 置き場は `media` に固定する。`generation` は取り込みの世代で、temp を捨てて取り込みをやり直すと上がる。
 */
export function recordingTsUrl(id, generation = 1) {
  return `/api/media/stores/media/recordings/${id}/ts/v${generation}`
}

/**
 * fulfillRange は `bytes` を Range に応じて返す（Range に応じないと Chromium は動画を seekable にしないし、
 * `Mpeg2TsPlayer` は入力の長さも読めない）。`bytes` の長さを全長として `Content-Range` に書くので、
 * 伸びるファイルは、そのときに見える長さまで切った Buffer を渡す。範囲の先頭が全長以上なら 416 を返す
 * （`follow` の player はこれを終端と読まずに読み直す）。
 */
export function fulfillRange(route, bytes, contentType) {
  const headers = { 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store' }
  const range = /^bytes=(\d*)-(\d*)$/.exec(route.request().headers().range ?? '')
  if (!range) return route.fulfill({ status: 200, contentType, body: bytes, headers })
  const [, first, last] = range
  const start = first === '' ? Math.max(0, bytes.length - Number(last)) : Number(first)
  const end = first === '' || last === '' ? bytes.length - 1 : Math.min(Number(last), bytes.length - 1)
  if (start >= bytes.length) {
    return route.fulfill({ status: 416, contentType, body: '', headers: { ...headers, 'Content-Range': `bytes */${bytes.length}` } })
  }
  return route.fulfill({
    status: 206,
    contentType,
    body: bytes.subarray(start, end + 1),
    headers: { ...headers, 'Content-Range': `bytes ${start}-${end}/${bytes.length}` },
  })
}

/**
 * ensureBroadcastTs は放送の TS に近い判定用の動画を `file` に一度だけ作る（MPEG-2 映像 + AAC 音声、
 * 29.97 fps、320x180、`seconds` 秒）。`@mpeg2toh264/player` が読める形で、中身は意味を持たない。
 * 目印の入った fixture は Go のテストが作る（`recording-playback-timeline.mjs`）。
 */
export function ensureBroadcastTs(file, seconds) {
  if (existsSync(file) && statSync(file).size > 0) return file
  mkdirSync(path.dirname(file), { recursive: true })
  execFileSync('ffmpeg', [
    '-hide_banner', '-nostats', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=30000/1001',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
    '-t', String(seconds),
    '-c:v', 'mpeg2video', '-b:v', '500k', '-g', '15', '-bf', '2', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '64k',
    '-f', 'mpegts', file,
  ], { stdio: 'ignore' })
  return file
}

/**
 * sseKeepAlive は `/api/events` への SSE 接続を張ったまま通知を 1 通も送らず、
 * `retry: 86400000`（1 日）で「つなぎ直さずに諦めさせる」。`chip-overflow.mjs` /
 * `sse-refresh.mjs` の `openStubbed` がそれぞれ持っていた同一のフルフィルを
 * まとめたもの（`openStubbed` 自体はスクリプトごとのフィクスチャなので残す）。
 */
export function sseKeepAlive(route) {
  return route.fulfill({
    status: 200,
    headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' },
    body: 'retry: 86400000\n\n: ping\n\n',
  })
}

/**
 * installServerEvents は `EventSource` を差し替え、SSE の通知を好きな時点で起こせるようにする。
 * `page.route` の応答は一度に返り切るので、開いた後の通知を送れない。`goto` より前に呼び、
 * 返った関数にトピック名を渡すと、アプリの購読へ 1 通届く。
 */
export async function installServerEvents(page) {
  await page.addInitScript(() => {
    window.EventSource = class extends EventTarget {
      constructor() {
        super()
        window.__emitServerEvent = (topic) => this.dispatchEvent(new MessageEvent(topic, { data: '{}' }))
      }
      close() {}
    }
  })
  return (topic) => page.evaluate((name) => window.__emitServerEvent(name), topic)
}

/**
 * removeOverflowContainment は本文の列の `overflow-x: clip`（app-shell.tsx）を外す。付けたままだと、
 * はみ出しがあっても documentElement.scrollWidth が増えず、「横にはみ出さない」判定が何も見なくなる。
 * `goto` より前に呼ぶ。`installApiStubs` は既定でこれを呼ぶので、直接使うのは自前で `page.route` する
 * スクリプトだけ。clip が効いた製品のままの姿は layout-overflow.mjs が `containOverflow: true` で測る。
 */
export async function removeOverflowContainment(page) {
  await page.addInitScript(() => {
    const sheet = new CSSStyleSheet()
    sheet.replaceSync('[data-testid="app-content"] { overflow-x: visible !important; }')
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet]
  })
}

/**
 * installApiStubs は `/api/**` を丸ごとブラウザ側で差し替える配線だけを共通化
 * する。各スクリプト固有の応答（フィクスチャ）は `handler` に残す --- `handler`
 * は `{ path, url, json, route }` を受け取り、**必ず** `json(...)` か
 * `route.fulfill(...)` を呼んで応答する（total な関数であること。呼び出し元は
 * いずれも末尾に catch-all を持つので、この条件は常に満たされている）。
 *
 * **フォールバックは持たない。** `route.fulfill(...)` は解決すると `undefined`
 * を返すため、`handler` の戻り値で「応答したかどうか」を判定することはできない
 * （`return route.fulfill(...)` と「何も返さなかった」が区別できない）。以前は
 * `/api/events` への 204 既定をここに置いていたが、catch-all を持つ 7 本の
 * handler では常にその catch-all が先に応答して 204 に到達しなかった（実測:
 * `page.on('response')` で `/api/events` は常に `200 application/json`。
 * docs/workflow.md「一度も真でなかった記述」）。既定を足す代わりに handler を total に
 * する契約にした --- 204 が必要なスクリプトは自分の handler に明記する
 * （`cls.mjs` 参照）。
 */
export async function installApiStubs(page, handler, { containOverflow = false } = {}) {
  if (!containOverflow) await removeOverflowContainment(page)
  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url())
    const p = url.pathname
    const json = (body) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })
    if (p === '/api/reservations/compact') {
      // 予約画面の一覧。各スクリプトの予約 fixture は `GET /api/reservations` の形（全項目）で書かれているので、
      // handler には `/api/reservations` として渡し、返す配列を compact の形に写す。
      return handler({
        path: '/api/reservations',
        url,
        json: (body) => json(compactReservationFixture(body, url)),
        route,
      })
    }
    if (p === '/api/reservations/schedule') {
      // ホーム・番組表・検索・ライブ・ルール・容量見込みが読む予約。fixture は `GET /api/reservations` の形（全項目）で
      // 書かれているので、handler には `/api/reservations` として渡し、返す配列を schedule の項目の形に写す。
      return handler({
        path: '/api/reservations',
        url,
        json: (body) => json(reservationScheduleFixture(body)),
        route,
      })
    }
    if (p === '/api/recordings/timeline') {
      // ホームの時間軸。録画 fixture は `GET /api/recordings` の形（全項目）で書かれているので、
      // handler には `/api/recordings` として渡し、返す配列を時間軸の項目の形に写す。
      return handler({
        path: '/api/recordings',
        url,
        json: (body) => json(recordingTimelineFixture(body)),
        route,
      })
    }
    await handler({ path: p, url, json, route })
  })
}

/**
 * recordingTimelineFixture は `GET /api/recordings` の fixture を、`GET /api/recordings/timeline` の応答の形に写す。
 * dropSummary は計測済みの行（一覧と同じく項目がある行）にだけ入れる（サーバーと同じ）。
 */
function recordingTimelineFixture(body) {
  if (!Array.isArray(body)) throw new TypeError('recording fixtures must be arrays')
  return body.map((recording) => ({
    id: recording.id,
    site: recording.site,
    channelType: recording.channelType,
    title: recording.title,
    startAt: recording.startAt,
    durationMs: recording.durationMs,
    status: recording.status,
    ...(recording.dropSummary == null ? {} : { dropSummary: recording.dropSummary }),
  }))
}

/**
 * reservationScheduleFixture は `GET /api/reservations` の fixture を、`GET /api/reservations/schedule` の応答の形に写す。
 * 実効シリーズ・上書き・作成時刻と更新時刻・重複排除の類似度は項目ごと持たない。`ruleId` と `dedupMatchRecordingId` は fixture にあるときだけ写す（サーバーと同じ）。
 * 実効の保持の方針（`keepOriginal`）は `Reservation` に無いので、fixture が書いたときだけ写す（省くと容量見込みは原本を残す設定として数える）。
 */
export function reservationScheduleFixture(body) {
  if (!Array.isArray(body)) throw new TypeError('reservation fixtures must be arrays')
  return body.map((reservation) => ({
    site: reservation.site,
    programId: reservation.programId,
    source: reservation.source,
    ...(reservation.ruleId == null ? {} : { ruleId: reservation.ruleId }),
    state: reservation.state,
    title: reservation.title,
    serviceName: reservation.serviceName,
    channelType: reservation.channelType,
    startAt: reservation.startAt,
    durationMs: reservation.durationMs,
    skip: reservation.skip,
    ...(reservation.keepOriginal == null ? {} : { keepOriginal: reservation.keepOriginal }),
    ...(reservation.dedupMatchRecordingId == null
      ? {}
      : { dedupMatchRecordingId: reservation.dedupMatchRecordingId }),
  }))
}

/**
 * compactReservationFixture は `GET /api/reservations` の fixture を、`GET /api/reservations/compact` の応答の形に写す。
 * series は grouping=series のときだけ実効シリーズを入れ、grouping=time は未評価の null にする（サーバーと同じ）。
 */
function compactReservationFixture(body, url) {
  if (!Array.isArray(body)) throw new TypeError('reservation fixtures must be arrays')
  const withSeries = url.searchParams.get('grouping') === 'series'
  return body.map((reservation) => ({
    site: reservation.site,
    programId: reservation.programId,
    source: reservation.source,
    ...(reservation.ruleId == null ? {} : { ruleId: reservation.ruleId }),
    state: reservation.state,
    title: reservation.title,
    serviceName: reservation.serviceName,
    startAt: reservation.startAt,
    durationMs: reservation.durationMs,
    skip: reservation.skip,
    series: withSeries ? reservation.series ?? null : null,
    ...(reservation.dedupMatchRecordingId == null
      ? {}
      : { dedupMatchRecordingId: reservation.dedupMatchRecordingId }),
  }))
}

/** 切替時の currentTime 停止の合格上限（ms）。docs/frontend/recordings.md の根拠を参照。 */
export const MAX_SOURCE_SWITCH_STALL_MS = 2000

/** beginCurrentTimeGapMeasurement は source 切替をまたぐ currentTime の最長停止時間の計測を始める（finish で結果を取る）。 */
export async function beginCurrentTimeGapMeasurement(page, name) {
  await page.evaluate((measurementName) => {
    const video = document.querySelector('video')
    const now = performance.now()
    const measurement = {
      name: measurementName,
      startedAt: now,
      lastProgressAt: now,
      previousTime: video?.currentTime ?? 0,
      maxGapMs: 0,
      advances: 0,
      seekResets: 0,
      stopped: false,
    }
    window.__currentTimeGapMeasurements ??= {}
    window.__currentTimeGapMeasurements[measurementName] = measurement
    const sample = () => {
      if (measurement.stopped) return
      const currentVideo = document.querySelector('video')
      const sampledAt = performance.now()
      const currentTime = currentVideo?.currentTime
      if (Number.isFinite(currentTime)) {
        const delta = currentTime - measurement.previousTime
        if (Math.abs(delta) > 0.5) {
          // Ignore a seek/source-reset jump; the gap ends only when playback advances again.
          measurement.previousTime = currentTime
          measurement.seekResets += 1
        } else if (delta > 0.01) {
          measurement.maxGapMs = Math.max(measurement.maxGapMs, sampledAt - measurement.lastProgressAt)
          measurement.lastProgressAt = sampledAt
          measurement.previousTime = currentTime
          measurement.advances += 1
        }
      }
      measurement.maxGapMs = Math.max(
        measurement.maxGapMs,
        sampledAt - measurement.lastProgressAt,
      )
      requestAnimationFrame(sample)
    }
    requestAnimationFrame(sample)
  }, name)
}

export async function finishCurrentTimeGapMeasurement(page, name) {
  return page.evaluate((measurementName) => {
    const measurement = window.__currentTimeGapMeasurements?.[measurementName]
    if (!measurement) return undefined
    measurement.maxGapMs = Math.max(
      measurement.maxGapMs,
      performance.now() - measurement.lastProgressAt,
    )
    measurement.stopped = true
    return {
      maxGapMs: measurement.maxGapMs,
      advances: measurement.advances,
      seekResets: measurement.seekResets,
      elapsedMs: performance.now() - measurement.startedAt,
    }
  }, name)
}

/**
 * landingTime は再生が始まって 0.5 秒進むのを待ち、始まったときの `video.currentTime`（セッション相対）を
 * 返す。始まらなければ null。録画軸の着地位置は offset の起点 + この値で読む。aria-valuenow は最初の
 * timeupdate までは props から導いた値（offset + 開始位置）で、映像の実位置ではないので使わない。
 */
export async function landingTime(target, timeout = 15000) {
  const landing = await target.waitForFunction(() => {
    const video = document.querySelector('video')
    if (!video || video.paused || video.readyState < 2) return null
    window.__e2eLandingTime ??= video.currentTime
    return video.currentTime > window.__e2eLandingTime + 0.5 ? { time: window.__e2eLandingTime } : null
  }, undefined, { timeout }).then(async (handle) => (await handle.jsonValue()).time).catch(() => null)
  await target.evaluate(() => { delete window.__e2eLandingTime })
  return landing
}

/**
 * streamerSeekSeconds は fixture の seek 入力を 29.97 fps のフレーム境界へ丸める。
 */
export function streamerSeekSeconds(offset) {
  return offset > 0 ? Math.floor(offset * 30_000 / 1_001) * 1_001 / 30_000 : 0
}

/**
 * createPlaywrightAdapter は実 Chrome（`engine === 'chrome'`）か Playwright の WebKit を起動する。
 */
export async function createPlaywrightAdapter(engine) {
  const browser = engine === 'chrome'
    ? await launchBrowser('chromium', { channel: 'chrome', args: ['--autoplay-policy=no-user-gesture-required'] })
    : await launchBrowser('webkit')
  const page = await browser.newPage({ viewport: { width: 960, height: 640 } })
  return {
    version: browser.version(),
    navigate: (url) => page.goto(url, { waitUntil: 'domcontentloaded' }),
    click: (selector) => page.locator(selector).click(),
    evaluate: (fn, arg) => page.evaluate(fn, arg),
    close: () => browser.close(),
  }
}
