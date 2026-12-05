// チャプター（CM の目盛り・自動スキップ・境界の前後再生、issue #884）の実ブラウザ判定。
//
// **jsdom では原理的に測れないものだけを見る。** 目盛りの位置は帯の実寸に対する
// 割合で決まり（jsdom の `getBoundingClientRect()` は常に 0）、自動スキップと
// 前後再生は `<video>` の実再生と `currentTime` の推移でしか観測できない。
// CLAUDE.md §テスト規律のとおり、実装より先にここで判定手段を作る。
//
// 見るのは次の 24 点:
//   ① 目盛りの位置が区間の割合と一致し、cut と ラベル付きが別の見た目で出る
//   ② 通常の再生で cut 区間の先頭に差し掛かると、その終端へ飛ぶ
//   ③ 手動のシークで区間の中に入ったときは飛ばない（cut / ラベル付きの両方）
//   ④ 境界の「前後 3 秒」が境界の手前から始まり、境界を跨いでも飛ばされない
//      （前後再生の間は自動スキップを止める）
//   ⑤ 2 倍速でも前後 3 秒が境界の 3 秒後で止まる（実時間ではなく再生位置で止める）
//   ⑥ 再生中のバー: マウスで押した後は隠れ、キーボードの Tab で届く
//   ⑦ デスクトップの設定メニューが歯車の真上の行リストで、「›」で中身を差し替える
//   ⑧ スマホの操作表示（中央の前後チャプター・右上の CC と歯車）と画面下からのシート
//   ⑨ md 未満の幅でもマウスで映像（操作の幕）を押すと再生 / 一時停止する
//   ⑩ 停止位置まで進まない場合に実時間タイマーが録画ファイルの再生を止め、編集中の再生は 33 秒を越えて続く
//   ⑪ LivePlayer の録画 HLS が境界の 3 秒後（33 秒付近）で、手で止めずに再生位置で止まる
//   ⑫ 停止位置まで進まない場合に実時間タイマーが録画 HLS を止め、編集中の再生は 33 秒を越えて続く
//   ⑬ 停止タイマー後に HLS の canplay 自動再開が復活しない（録画 HLS が再生できないときは飛ばす）
//   ⑭ 400px 幅の区間行で開始・終了を選び分けられ、開始付近から終了の前後再生を始められる
//   ⑮ 編集バーの区間名が下書きの CM 境界を越えて変わり、再生中の行が強調される
//   ⑯ フィルムストリップと概観の再生位置線が実寸の時刻位置に合う
//   ⑰ 表示範囲外へ追従し、一時停止・シーク・境界選択後も範囲を保ってズームできる
//   ⑱ 編集中の → と次の境界ボタンが 1 回だけ移動し、選んだフレームから再生できる
//   ⑲ 録画 HLS の編集中に → が 1 回だけシークし、次の境界ボタンでも次の境界を選べる
//   ⑳ 狭い画面でフィルムストリップのホバーにコマ・時刻・区間名が出て、帯の左右と境界ボタンを塞がない
//   ㉑ 要確認の帯が正しい位置に種類ごとの色と 3px 以上の太さで描かれ、N で先頭へ戻った後も次へ進める
//   ㉒ 再生位置に追従して区間一覧がスクロールしても、1280×800 と 400×667 で残件数と次の要確認ボタンが見える
//   ㉓ 概観の帯が原本の時刻位置に合い、下書きの高さを保ち、追加の帯が 3px 以上で重ならず、凡例が見切れない
//   ㉔ 材料が無いときの案内と再検出が狭い画面の操作行に収まる
//
// フィクスチャは ffmpeg で作る（再生位置の推移が判定に要る）。無い環境では
// この判定だけを skip として終了する。
//
//   cd web && corepack pnpm build
//   corepack pnpm preview --port 4173 --strictPort &
//   E2E_URL=http://localhost:4173 node e2e/run.mjs chapters
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { GetRecordingChapterReviewResponse, ListRecordingsResponseItem } from '../src/api/zod.ts'
import {
  finish,
  installApiStubs,
  launchBrowser,
  log,
  sseKeepAlive,
  validateFixturesOrExit,
  verifyBundleMatchesOrExit,
  recordingMedia,
} from './lib.mjs'

const URL_BASE = process.env.E2E_URL ?? 'http://localhost:40773'
const ng = []

async function waitForChapterEditorContent(page) {
  await page.waitForSelector('[data-testid="chapter-span-list"]', { timeout: 10_000 })
  await page.waitForFunction(() => {
    const track = document.querySelector('[data-testid="chapter-filmstrip-track"]')
    const bounds = track?.getBoundingClientRect()
    return bounds !== undefined && bounds.width > 0 && bounds.height > 0
  }, undefined, { timeout: 10_000 })
}

// 判定対象の区間。**実装から import しない**（実装がどう変わっても同じ値で比較する
// 循環になり、何も主張しなくなる）。
//   [30, 40) 切る CM、[60, 70) 切らない OP（目盛りには出るが飛ばさない）
const CM_SPAN = { startMs: 30_000, endMs: 40_000, label: 'CM', cut: true }
const OP_SPAN = { startMs: 60_000, endMs: 70_000, label: 'OP', cut: false }
const CHAPTERS = { source: 'auto', version: 'auto:detected:1', detectionPending: false, spans: [CM_SPAN, OP_SPAN] }
const CHAPTER_REVIEW = {
  materialsAvailable: true,
  logoRanges: [{ startMs: 30125, endMs: 38000 }],
  candidates: [
    { kind: 'overcut_logo', startMs: 30125, endMs: 38000 },
    { kind: 'overcut_grid', startMs: 33500, endMs: 40000 },
    { kind: 'missed_cm', startMs: 62125, endMs: 69000 },
  ],
  autoSpans: [{ startMs: 34_000, endMs: 47_000, cut: true }, OP_SPAN],
}
const CHAPTER_REVIEW_WITHOUT_MATERIALS = {
  materialsAvailable: false,
  logoRanges: [],
  candidates: [],
  autoSpans: CHAPTERS.spans,
}
let currentChapters = CHAPTERS
const chapterEditBodies = []
const seekTileRequests = []
// seek-tiles 以外に API から取りに行った画像。編集画面がシークプレビューと別の画像を
// 要求しないことを見る（docs/frontend/recordings/detail.md）。
const otherImageRequests = []
let tileResponseStatus = 200
let chapterResetCount = 0

const recording = {
  id: 1,
  site: 'default',
  source: 'manual',
  serviceName: 'ＯＨＫ',
  channelType: 'GR',
  channel: '27',
  networkId: 32678,
  serviceId: 5168,
  eventId: 1,
  title: 'チャプター確認用',
  startAt: '2026-01-01T12:00:00.000Z',
  durationMs: 120_000,
  status: 'finished',
  keepOriginal: 'always',
  media: recordingMedia(1, ['h264', 'h265']), hlsPlayback: [], cmDetection: { state: 'detected' },
  sizeBytes: 500_000_000,
  // 画質の下の階層でサイズ付きの選択肢を見るため 2 つ置く（同じ動画を配る）。
  encodedAssets: [
    { profile: 'h264', sizeBytes: 400_000_000 },
    { profile: 'h265', sizeBytes: 300_000_000 },
  ],
  createdAt: '2026-01-02T12:30:00Z',
}
const RECORDING_HLS_MASTER_URL = '/api/media/stores/media/recordings/1/hls/v1/hd/master.m3u8'
const RECORDING_HLS_SD_MASTER_URL = '/api/media/stores/media/recordings/1/hls/v1/sd/master.m3u8'
const recordingHls = {
  ...recording,
  status: 'finished',
  startedAt: '2026-01-01T12:00:00.000Z',
  endedAt: '2026-01-01T12:02:00.000Z',
  durationMs: 120_000,
  media: recordingMedia(1, [], { original: true }),
  encodedAssets: [],
  hlsPlayback: [
    { profile: 'hd', masterUrl: RECORDING_HLS_MASTER_URL },
    { profile: 'sd', masterUrl: RECORDING_HLS_SD_MASTER_URL },
  ],
  ingest: { state: 'transferring', writtenBytes: 1_000_000, observedAt: '2026-01-01T12:02:00.000Z' },
}
let activeRecording = recording

/**
 * ensureFixture は判定に使う動画を一度だけ作る。長さ（duration）が要るので実在の
 * 動画を配る。**VP8/WebM を使う** --- Playwright の Chromium は H.264 を持たない
 * 構成があり、コーデックの有無で落ちると「実装が壊れている」と区別できない。
 */
function ensureFixture() {
  const fixtureDir = path.join(os.tmpdir(), 'rokuban-e2e-chapters')
  const videoPath = path.join(fixtureDir, 'clip.webm')
  if (existsSync(videoPath) && statSync(videoPath).size > 0) return videoPath

  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' })
  } catch {
    return undefined
  }

  mkdirSync(fixtureDir, { recursive: true })
  log(`判定用の動画フィクスチャを生成中... (${videoPath})`)
  execFileSync(
    'ffmpeg',
    [
      '-y', '-f', 'lavfi', '-i', 'testsrc=size=160x90:rate=2',
      '-t', '120', '-c:v', 'libvpx', '-b:v', '30k', '-pix_fmt', 'yuv420p',
      videoPath,
    ],
    { stdio: 'ignore' },
  )
  return existsSync(videoPath) ? videoPath : undefined
}

/**
 * tileColor は秒数 `seconds` のタイルの単色（R, G, B）。**時刻ごとに違う色**にして、画素を読めば
 * 「どの時刻のタイルがそこに出ているか」が分かるようにする（色が同じ・似た絵だと、タイルが 1 枚
 * ずれても位置の判定が通ってしまう）。実装から import しない（循環になる）。
 */
function tileColor(seconds) {
  const index = Math.floor(seconds / 10)
  return [20 + index * 18, 240 - index * 18, 100]
}

/** QUAD_BLUE は 1 枚のタイルの 4 象限（左上・右上・左下・右下）の青。象限ごとに違う値にして、切り抜きのずれを読めるようにする。 */
const QUAD_BLUE = [40, 120, 200, 255]

/**
 * ensureSeekTilesFixture は 10 秒ごとの 10 列格子（1600x180、12 枚 + 黒）を作る。1 枚は 4 象限で、
 * 赤・緑が時刻（タイルの番号）、青が象限を表す。タイルの左上だけを写す切り抜きは、右・下の象限の青が違うので分かる。
 */
function ensureSeekTilesFixture(videoPath) {
  const fixturePath = path.join(path.dirname(videoPath), 'seek-tiles-quads.jpg')
  if (existsSync(fixturePath) && statSync(fixturePath).size > 0) return fixturePath
  const width = 1600
  const height = 180
  const pixels = Buffer.alloc(width * height * 3)
  for (let index = 0; index < 12; index += 1) {
    const [r, g] = tileColor(index * 10)
    const x0 = (index % 10) * 160
    const y0 = Math.floor(index / 10) * 90
    for (let y = 0; y < 90; y += 1) {
      for (let x = 0; x < 160; x += 1) {
        const offset = ((y0 + y) * width + x0 + x) * 3
        pixels[offset] = r
        pixels[offset + 1] = g
        pixels[offset + 2] = QUAD_BLUE[(y >= 45 ? 2 : 0) + (x >= 80 ? 1 : 0)]
      }
    }
  }
  const ppmPath = path.join(path.dirname(videoPath), 'seek-tiles-quads.ppm')
  writeFileSync(ppmPath, Buffer.concat([Buffer.from(`P6\n${width} ${height}\n255\n`), pixels]))
  execFileSync('ffmpeg', ['-y', '-i', ppmPath, '-q:v', '2', fixturePath], { stdio: 'ignore' })
  return existsSync(fixturePath) ? fixturePath : undefined
}

/** rangeResponse は Range に応じる（応じないと Chromium は seekable にしない）。 */
function rangeResponse(route, bytes, contentType) {
  const range = /bytes=(\d+)-(\d*)/.exec(route.request().headers().range ?? '')
  if (!range) {
    return route.fulfill({ status: 200, contentType, body: bytes, headers: { 'Accept-Ranges': 'bytes' } })
  }
  const start = Number(range[1])
  const end = range[2] ? Number(range[2]) : bytes.length - 1
  return route.fulfill({
    status: 206,
    contentType,
    body: bytes.subarray(start, end + 1),
    headers: { 'Accept-Ranges': 'bytes', 'Content-Range': `bytes ${start}-${end}/${bytes.length}` },
  })
}

let videoBytes = Buffer.alloc(0)
let tileBytes = Buffer.alloc(0)
let hlsMasterPath
let delayRecordingHlsSdMaster = false
let releaseRecordingHlsSdMaster
const recordingHlsRequests = []

/** ensureHlsFixture は LivePlayer の録画 HLS 経路で使う 120 秒の MPEG-TS VOD を作る。 */
function ensureHlsFixture(videoPath) {
  const hlsDir = path.join(path.dirname(videoPath), 'recording-hls')
  const masterPath = path.join(hlsDir, 'master.m3u8')
  const playlistPath = path.join(hlsDir, 'index.m3u8')
  if (existsSync(masterPath) && existsSync(playlistPath)) return masterPath

  mkdirSync(hlsDir, { recursive: true })
  execFileSync(
    'ffmpeg',
    [
      '-y', '-i', videoPath, '-an', '-c:v', 'libx264', '-preset', 'ultrafast',
      '-profile:v', 'baseline', '-pix_fmt', 'yuv420p', '-g', '60', '-keyint_min', '60',
      '-sc_threshold', '0', '-f', 'hls', '-hls_time', '120', '-hls_playlist_type', 'vod',
      '-hls_segment_filename', path.join(hlsDir, 'segment%03d.ts'), playlistPath,
    ],
    { stdio: 'ignore' },
  )
  writeFileSync(masterPath, '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000000\nindex.m3u8\n')
  return existsSync(playlistPath) ? masterPath : undefined
}

async function apiHandler({ path: apiPath, url, json, route }) {
  const method = route.request().method()
  if (apiPath === '/api/sites') return json(['default'])
  if (apiPath === '/api/capabilities') return json({ live: false })
  if (apiPath === '/api/breakers') return json([])
  if (apiPath === '/api/encode-profiles' || apiPath === '/api/rules') return json([])
  if (apiPath === '/api/encode-queue') return json({ queued: 0, running: 0, awaitingReview: 0 })
  if (apiPath === '/api/capacity/overages') return json([])
  if (apiPath === '/api/events') return sseKeepAlive(route)
  if (apiPath === '/api/recordings' && method === 'GET') {
    return json(url.searchParams.get('trash') === 'true' ? [] : [activeRecording])
  }
  if (/^\/api\/recordings\/1$/.test(apiPath) && method === 'GET') return json(activeRecording)
  if (/^\/api\/recordings\/1\/chapters$/.test(apiPath) && method === 'GET') return json(currentChapters)
  if (apiPath === '/api/recordings/1/chapter-review' && method === 'GET') return json(CHAPTER_REVIEW)
  if (/^\/api\/recordings\/1\/chapter-edits$/.test(apiPath) && method === 'PUT') {
    const body = route.request().postDataJSON()
    chapterEditBodies.push(body)
    currentChapters = { ...currentChapters, source: 'user', version: 'user:edited:1', spans: body.spans }
    return route.fulfill({ status: 204 })
  }
  if (/^\/api\/recordings\/1\/chapter-edits$/.test(apiPath) && method === 'DELETE') {
    chapterResetCount += 1
    currentChapters = { ...CHAPTERS, version: `auto:detected:${chapterResetCount + 1}` }
    return route.fulfill({ status: 204 })
  }
  if (/^\/api\/media\/recordings\/1\/file$/.test(apiPath)) {
    return rangeResponse(route, videoBytes, 'video/webm')
  }
  if (/^\/api\/media\/recordings\/\d+\/seek-tiles$/.test(apiPath)) {
    seekTileRequests.push(apiPath)
    return route.fulfill({ status: tileResponseStatus, contentType: 'image/jpeg', body: tileResponseStatus === 200 ? tileBytes : '' })
  }
  if (/^\/api\/media\/recordings\/\d+\/thumbnail$/.test(apiPath)) {
    return route.fulfill({ status: 404 })
  }
  const recordingHlsMatch = /^\/api\/media\/stores\/media\/recordings\/1\/hls\/v1\/(hd|sd)\/(.+)$/.exec(apiPath)
  if (recordingHlsMatch && hlsMasterPath !== undefined) {
    recordingHlsRequests.push(apiPath)
    const hlsDir = path.dirname(hlsMasterPath)
    const profile = recordingHlsMatch[1]
    const resource = recordingHlsMatch[2]
    if (profile === 'sd' && resource === 'master.m3u8' && delayRecordingHlsSdMaster) {
      delayRecordingHlsSdMaster = false
      await new Promise((resolve) => { releaseRecordingHlsSdMaster = resolve })
    }
    const file = path.resolve(hlsDir, resource)
    if (!file.startsWith(`${hlsDir}${path.sep}`)) return route.fulfill({ status: 404 })
    if (!existsSync(file)) return route.fulfill({ status: 404, body: `fixture missing: ${resource}` })
    return route.fulfill({
      status: 200,
      contentType: resource.endsWith('.ts') ? 'video/mp2t' : 'application/vnd.apple.mpegurl',
      body: readFileSync(file),
    })
  }
  return json([])
}

log(`URL: ${URL_BASE}`)
log('\n=== 契約検証: フィクスチャの zod parse ===')
await validateFixturesOrExit([
  ['recording', ListRecordingsResponseItem, recording],
  ['recording HLS', ListRecordingsResponseItem, recordingHls],
  ['chapter review', GetRecordingChapterReviewResponse, CHAPTER_REVIEW],
  ['chapter review without materials', GetRecordingChapterReviewResponse, CHAPTER_REVIEW_WITHOUT_MATERIALS],
], ng)

log('\n=== ⓪ 配っている bundle と dist/ の一致 ===')
await verifyBundleMatchesOrExit(URL_BASE, ng)

const videoPath = ensureFixture()
if (videoPath === undefined) {
  log('  ffmpeg が無いため、チャプターの実ブラウザ判定は測れない（skip）')
  await finish(ng)
}
videoBytes = readFileSync(videoPath)
const tilesPath = ensureSeekTilesFixture(videoPath)
if (tilesPath === undefined) {
  ng.push('filmstrip 判定用の seek-tile fixture を生成できない')
  await finish(ng)
}
tileBytes = readFileSync(tilesPath)
hlsMasterPath = ensureHlsFixture(videoPath)
if (hlsMasterPath === undefined) {
  ng.push('LivePlayer の録画 HLS 判定に使うフィクスチャを生成できない')
  await finish(ng)
}

// 音声トラックの無いフィクスチャでも Chromium の自動再生ポリシーは掛かる。判定は
// 「実際に再生が進むこと」に依存するので、ジェスチャ無しの再生を許す。
const browser = await launchBrowser('chromium', {
  args: ['--autoplay-policy=no-user-gesture-required'],
})
const context = await browser.newContext({
  viewport: { width: 1280, height: 900 },
  locale: 'ja-JP',
  timezoneId: 'Asia/Tokyo',
})
const page = await context.newPage()
await installApiStubs(page, apiHandler)
page.on('request', (request) => {
  const { pathname } = new URL(request.url())
  if (request.resourceType() === 'image' && pathname.startsWith('/api/') && !pathname.endsWith('/seek-tiles')) {
    otherImageRequests.push(pathname)
  }
})

const video = page.locator('video')
await page.goto(URL_BASE + '/recordings/1', { waitUntil: 'domcontentloaded' })
await video.waitFor({ timeout: 15000 })
await page.waitForFunction(
  () => Number.isFinite(document.querySelector('video')?.duration) && document.querySelector('video').duration > 0,
  undefined,
  { timeout: 15000 },
)
const duration = await video.evaluate((v) => v.duration)
if (Math.abs(duration - 120) > 5) {
  ng.push(`フィクスチャの長さが想定と違う（duration=${duration}）--- 判定の前提が崩れている`)
}
// 再生位置は localStorage に残る。前回の実行の続きから始まると判定が揺れるので消す。
await page.evaluate(() => localStorage.clear())

/**
 * seek は再生位置を動かし、seeked の後の描画までを待つ。
 * 実装は onSeeked で直前位置（previousSecondsRef）を更新するので、seeked の後に 2 フレーム待てば
 * 後段が読む状態は揃う。seeked が 5 秒で来なければ、
 * 後段の判定とは別に「seek が完了しない」を NG にする。
 */
async function seek(seconds) {
  const completed = await video.evaluate((v, s) => new Promise((resolve) => {
    // 同じ位置への seek は seeked を出さないので、その場で完了とみなす。
    if (!v.seeking && Math.abs(v.currentTime - s) < 0.01) {
      resolve(true)
      return
    }
    const finish = () => {
      if (v.seeking) return
      clearTimeout(timer)
      v.removeEventListener('seeked', finish)
      requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))
    }
    const timer = setTimeout(() => {
      v.removeEventListener('seeked', finish)
      resolve(false)
    }, 5000)
    // リスナーは代入の前に登録する。代入の後だと seeked を取りこぼす。
    v.addEventListener('seeked', finish)
    v.currentTime = s
  }), seconds)
  if (!completed) ng.push(`seek が完了しない（${seconds}s へ 5000ms 以内に seeked が来ない）`)
}

/** waitForPosition は位置（必要なら停止も）を最大 30 秒待ち、未到達を NG にする。 */
async function waitForPosition(targetVideo, seconds, label, stopped = false) {
  const state = await targetVideo.evaluate((v, { seconds, stopped }) => new Promise((resolve) => {
    const read = () => ({ seconds: v.currentTime, paused: v.paused, rate: v.playbackRate })
    const finish = (timedOut) => {
      clearTimeout(timer)
      v.removeEventListener('timeupdate', check)
      v.removeEventListener('pause', check)
      const state = { ...read(), timedOut }
      resolve(state)
    }
    const check = () => {
      if (v.currentTime >= seconds && (!stopped || v.paused)) finish(false)
    }
    const timer = setTimeout(() => finish(true), 30000)
    v.addEventListener('timeupdate', check)
    v.addEventListener('pause', check)
    check()
  }), { seconds, stopped })
  if (state.timedOut) ng.push(`${label}: 30 秒以内に ${seconds} 秒${stopped ? 'での停止' : 'への到達'}を確認できない（${JSON.stringify(state)}）`)
  return state
}

/** clockRunFor は時計を入れた Context の仮想時間を ms だけ進め、かかった実時間をログに出す。 */
async function clockRunFor(clockPage, ms, label) {
  const started = performance.now()
  await clockPage.clock.runFor(ms)
  log(`  ${label} clock.runFor(${ms}) 実時間 ${Math.round(performance.now() - started)} ms`)
}

/** playUntil は実時間ではなく指定位置への到達を待って止める。 */
async function playUntil(seconds, label) {
  // 到達監視を play より先に登録し、開始後の遅延中も観測する。
  const reached = waitForPosition(video, seconds, label)
  await video.evaluate((v) => {
    v.muted = true
    return v.play()
  })
  const state = await reached
  await video.evaluate((v) => v.pause())
  // 未到達の NG は上で報告済み。後段の位置比較で同じ失敗を重ねて報告しない。
  return state.timedOut ? Number.NaN : state.seconds
}

/** resumeAndRead は通常速度で再開し、停止保険の終端を越えるまで待つ。 */
async function resumeAndRead(targetVideo, label) {
  const reached = waitForPosition(targetVideo, 34, label)
  await targetVideo.evaluate((v) => {
    v.muted = true
    // 停止保険後の再開を通常速度で確認し、直前の速度設定に判定条件を依存させない。
    v.playbackRate = 1
    return v.play()
  })
  const state = await reached
  await targetVideo.evaluate((v) => v.pause())
  return state
}

log('\n=== ① 目盛りの位置 ===')
const scrub = page.locator('[data-testid="seek-scrub"]')
const scrubBox = await scrub.boundingBox()
const markers = page.locator('[data-testid="chapter-marker"]')
const markerCount = await markers.count()
if (markerCount !== CHAPTERS.spans.length) {
  ng.push(`① 目盛りの数が ${markerCount}（期待 ${CHAPTERS.spans.length}）`)
} else if (!scrubBox || scrubBox.width <= 0) {
  ng.push('① 帯の矩形が取れない（レイアウトが想定と違う）')
} else {
  for (const [index, span] of CHAPTERS.spans.entries()) {
    const box = await markers.nth(index).boundingBox()
    const wantX = scrubBox.x + scrubBox.width * (span.startMs / 1000 / duration)
    const wantWidth = scrubBox.width * ((span.endMs - span.startMs) / 1000 / duration)
    if (!box) {
      ng.push(`① 目盛り #${index} の実寸が取れない`)
      continue
    }
    // 端の丸め（rounded-full）で 1px 程度ずれるので許容する。
    if (Math.abs(box.x - wantX) > 2 || Math.abs(box.width - wantWidth) > 2) {
      ng.push(
        `① 目盛り #${index} の位置が違う（実際 x=${box.x.toFixed(1)} w=${box.width.toFixed(1)}` +
          ` / 期待 x=${wantX.toFixed(1)} w=${wantWidth.toFixed(1)}）`,
      )
    }
    const cut = await markers.nth(index).getAttribute('data-cut')
    if (cut !== String(span.cut)) {
      ng.push(`① 目盛り #${index} の data-cut が ${cut}（期待 ${span.cut}）`)
    }
  }
}

log('\n=== ①-c 目盛りはトラック上にあり、再生済みの塗りと thumb は映像上で読める固定色 ===')
for (const scheme of ['light', 'dark']) {
  await page.emulateMedia({ colorScheme: scheme })
  // `.dark` は matchMedia の change で付く。付く前に測ると dark の回が light を測ってしまう。
  const themed = await page
    .waitForFunction((dark) => document.documentElement.classList.contains('dark') === dark, scheme === 'dark', {
      timeout: 5000,
    })
    .then(() => true)
    .catch(() => false)
  if (!themed) ng.push(`①-c (${scheme}) テーマのクラスが切り替わらない --- 判定の前提が崩れている`)
  const geometry = await page.evaluate(() => {
    const track = document.querySelector('[data-testid="seek-scrub"] .bg-white\\/30')
    const fill = track?.firstElementChild
    const thumb = document.querySelector('[data-testid="seek-thumb"]')
    const marker = document.querySelector('[data-testid="chapter-marker"]')
    if (!track || !fill || !thumb || !marker) return null
    const t = track.getBoundingClientRect()
    const m = marker.getBoundingClientRect()
    const th = thumb.getBoundingClientRect()
    return {
      fill: getComputedStyle(fill).backgroundColor,
      markerCoversTrack: m.top <= t.top + 0.5 && m.bottom >= t.bottom - 0.5,
      thumbCenterOnTrack: Math.abs(th.top + th.height / 2 - (t.top + t.height / 2)) < 1,
      volume: getComputedStyle(document.querySelector('input[aria-label="音量"]')).accentColor,
    }
  })
  if (geometry === null) {
    ng.push(`①-c (${scheme}) トラック・thumb・目盛りのいずれかが見つからない`)
    continue
  }
  if (geometry.fill !== 'rgb(255, 255, 255)') ng.push(`①-c (${scheme}) 再生済みの塗りが白でない（${geometry.fill}）`)
  if (!geometry.markerCoversTrack) ng.push(`①-c (${scheme}) 目盛りがトラック上に重なっていない`)
  if (!geometry.thumbCenterOnTrack) ng.push(`①-c (${scheme}) thumb の中心がトラック上にない`)
  if (geometry.volume !== 'rgb(255, 255, 255)') ng.push(`①-c (${scheme}) 音量スライダーが白でない（${geometry.volume}）`)
}
await page.emulateMedia({ colorScheme: null })

log('\n=== ①-a native controls が無く、単一バーとチャプターナビが同じプレイヤーにある ===')
if ((await video.evaluate((node) => node.hasAttribute('controls'))) !== false) {
  ng.push('①-a encoded video に native controls が残っている')
}
if ((await page.locator('[data-testid="seek-scrub"]').count()) !== 1) {
  ng.push('①-a encoded player の seekbar が 1 本ではない')
}
if ((await page.locator('[data-testid="player-controls"] [data-testid="chapter-navigation"]').count()) !== 1) {
  ng.push('①-a 前後チャプターの操作が player toolbar にない')
}
// デスクトップの Tab 順が見た目（左から再生 → 前 → 次）と一致する（WCAG 2.4.3）。
await page.getByRole('button', { name: '再生', exact: true }).focus()
const tabOrder = []
for (let i = 0; i < 3; i += 1) {
  tabOrder.push(
    await page.evaluate(() => {
      const el = document.activeElement
      return { label: el?.getAttribute('aria-label'), left: el?.getBoundingClientRect().left ?? -1 }
    }),
  )
  await page.keyboard.press('Tab')
}
const tabLabels = tabOrder.map((item) => item.label)
const leftToRight = tabOrder.every((item, index) => index === 0 || item.left > tabOrder[index - 1].left)
if (JSON.stringify(tabLabels) !== JSON.stringify(['再生', '前のチャプター', '次のチャプター']) || !leftToRight) {
  ng.push(`①-a デスクトップの Tab 順が見た目（再生 → 前 → 次）と一致しない（${JSON.stringify(tabOrder)}）`)
}
await page.evaluate(() => document.activeElement?.blur())

log('\n=== ①-b 全画面要素に操作バーとシークバーが含まれる ===')
try {
  await page.getByRole('button', { name: '全画面表示' }).click()
  await page.waitForFunction(() => document.fullscreenElement !== null, undefined, { timeout: 5000 })
  const fullscreenContainsPlayerControls = await page.evaluate(() => {
    const fullscreen = document.fullscreenElement
    return Boolean(
      fullscreen?.matches('[data-testid="recording-playback-group"]') &&
      fullscreen.querySelector('[data-testid="player-controls"] [data-testid="seek-scrub"]'),
    )
  })
  if (!fullscreenContainsPlayerControls) {
    ng.push('①-b fullscreenElement が player frame ではないか、操作バー/seekbar を含まない')
  }
  // 全画面でも設定メニューが全画面要素の中に描かれ、画面内に見える。
  await page.getByRole('button', { name: '再生設定' }).click()
  const settingsInFullscreen = await page.evaluate(() => {
    const fullscreen = document.fullscreenElement
    const settings = document.querySelector('[data-testid="playback-settings"]')
    if (!fullscreen || !settings) return { exists: Boolean(settings), inside: false, visible: false }
    const r = settings.getBoundingClientRect()
    return {
      exists: true,
      inside: fullscreen.contains(settings),
      visible: r.width > 0 && r.height > 0 && r.bottom <= window.innerHeight && r.right <= window.innerWidth,
    }
  })
  if (!settingsInFullscreen.inside || !settingsInFullscreen.visible) {
    ng.push(`①-b 全画面で設定メニューが全画面要素の中に見えない（${JSON.stringify(settingsInFullscreen)}）`)
  }
  await page.getByRole('button', { name: '再生設定' }).click()
  await page.getByRole('button', { name: '全画面を終了' }).click()
  await page.waitForFunction(() => document.fullscreenElement === null, undefined, { timeout: 5000 })
} catch (error) {
  ng.push(`①-b 全画面遷移の実ブラウザ確認に失敗: ${String(error)}`)
  await page.keyboard.press('Escape').catch(() => {})
  // 失敗したまま全画面に残ると後続の判定が全画面の映像に遮られて崩れるので、確実に抜ける。
  await page.evaluate(() => document.fullscreenElement && document.exitFullscreen()).catch(() => {})
}

log('\n=== ② 通常の再生で cut 区間の先頭に差し掛かると終端へ飛ぶ ===')
// 区間の手前 2 秒（28 秒）から再生し、終端 40 秒への到達を待つ。
await seek(28)
const afterPlayback = await video.evaluate(async (v) => {
  const reached = new Promise((resolve) => {
    let previous = v.currentTime
    let jumped = false
    const onSeeking = () => {
      if (!v.paused && previous < 39 && v.currentTime >= 39) jumped = true
    }
    const finish = (timedOut) => {
      clearTimeout(timer)
      v.removeEventListener('seeking', onSeeking)
      v.removeEventListener('timeupdate', check)
      v.removeEventListener('seeked', check)
      resolve({ seconds: v.currentTime, jumped, timedOut })
    }
    const check = () => {
      // seeking 中はシーク前のサンプルを保持し、seeking の記録より先に完了しない。
      if (v.seeking) return
      if (v.currentTime >= 40) finish(false)
      previous = v.currentTime
    }
    const timer = setTimeout(() => finish(true), 30000)
    v.addEventListener('seeking', onSeeking)
    v.addEventListener('timeupdate', check)
    v.addEventListener('seeked', check)
  })
  v.muted = true
  await v.play()
  return reached
})
await video.evaluate((v) => v.pause())
if (afterPlayback.timedOut) {
  ng.push(`②: 30 秒以内に終端 40 秒へ到達しない（${JSON.stringify(afterPlayback)}）`)
} else if (!afterPlayback.jumped) {
  ng.push(`②: 再生中に 39 秒未満から終端付近への seeking が無い（${JSON.stringify(afterPlayback)}）`)
}

log('\n=== ③ 手動のシークで区間の中に入ったときは飛ばない ===')
// cut 内の 35 秒から 38 秒への到達を待つ。終端へ飛んでいれば上限判定で NG。
await seek(35)
const insideCut = await playUntil(38, '③ 手動シーク')
if (insideCut >= 39.5) {
  ng.push(`③ シークで入った cut 区間から追い出された（位置 ${insideCut.toFixed(1)} 秒）`)
}
// **再生したまま**（pause しない）区間の手前から中へシークしても追い出されない。
// シークの処理順は seeking → timeupdate → seeked なので、seeked で直前位置を更新する
// 実装だと、最初の timeupdate がシーク前の位置（25 秒付近）のまま「30 秒を跨いだ」と
// 判定して 40 秒へ飛ばす。
await video.evaluate((v) => {
  v.muted = true
  return v.play()
})
await video.evaluate((v) => {
  v.currentTime = 25
})
const beforeLiveSeekState = await waitForPosition(video, 26, '③ シーク前')
const beforeLiveSeek = beforeLiveSeekState.seconds
await video.evaluate((v) => {
  v.currentTime = 35
})
const liveSeekState = await waitForPosition(video, 38, '③ 再生中シーク')
const afterLiveSeek = { t: liveSeekState.seconds, paused: liveSeekState.paused }
await video.evaluate((v) => v.pause())
if (!beforeLiveSeekState.timedOut && beforeLiveSeek >= 30) {
  ng.push(`③ 再生中シークの前提が崩れている（シーク前の位置 ${beforeLiveSeek.toFixed(1)} 秒。期待 25〜30 秒）`)
} else if (!liveSeekState.timedOut && afterLiveSeek.t >= 40) {
  ng.push(`③ 再生したままのシークで cut 区間から追い出された（到達時の位置 ${afterLiveSeek.t.toFixed(1)} 秒。期待 40 秒未満）`)
} else if (!liveSeekState.timedOut && afterLiveSeek.paused) {
  ng.push(`③ 再生したままのシーク後に再生が進んでいない（位置 ${afterLiveSeek.t.toFixed(1)} 秒）--- 判定が空虚に通っている`)
}
// ラベル付き（cut でない）区間は、通常の再生で入っても飛ばない。
await seek(58)
const throughOp = await playUntil(62, '③ OP')
if (throughOp >= 70) {
  ng.push(`③ Cut でない区間（OP）で再生位置が飛んだ（到達時の位置 ${throughOp.toFixed(1)} 秒。期待 62 秒付近）`)
}

log('\n=== ④ 境界の「前後 3 秒」 ===')
// #1019 の専用編集画面で境界を選んで前後再生する。
await page.getByRole('button', { name: '再生設定' }).click()
await page.getByRole('menuitem', { name: 'チャプターを直す', exact: true }).click()
await page.waitForSelector('[data-testid="chapter-edit-layout"]', { timeout: 5000 })

log('\n=== ⑮ 編集バーの区間表示が下書きの CM 境界を越えて変わる ===')
const editChapterName = page.getByTestId('chapter-edit-current-name')
const safeClick = async (locator, label, failure) => {
  try {
    if (await locator.count({ timeout: 1500 }) !== 1 || !(await locator.isEnabled({ timeout: 1500 }))) {
      ng.push(failure)
      return false
    }
    await locator.click({ timeout: 1500 })
    return true
  } catch (error) {
    ng.push(`${failure}（${label}: ${String(error).split('\n')[0]}）`)
    return false
  }
}
const readChapterName = async () => {
  try {
    if (await editChapterName.count({ timeout: 1000 }) !== 1) return null
    return (await editChapterName.textContent({ timeout: 1000 }))?.trim() ?? null
  } catch {
    return null
  }
}
const safeSeekForChapterCheck = async (seconds, label) => {
  try {
    if (await video.count({ timeout: 1000 }) !== 1) {
      ng.push(`${label}: video 要素が無い`)
      return false
    }
    await seek(seconds)
    return true
  } catch (error) {
    ng.push(`${label}: 再生位置を設定できない（${String(error).split('\n')[0]}）`)
    return false
  }
}
let crossedDraftBoundary = { timedOut: true }
if (await safeSeekForChapterCheck(27, '⑮')) {
  const beforeEditChapterName = await readChapterName()
  if (beforeEditChapterName !== '本編') {
    ng.push(`⑮ 再生位置27秒の編集バーが「本編」を表示しない（表示=${beforeEditChapterName ?? '要素なし'}）`)
  }
  const boundary = page.locator('[data-testid="chapter-filmstrip-boundary"][data-time-ms="30000"]')
  if (await safeClick(boundary, 'CM境界選択', '⑮ CM境界ボタンが無いか操作できない')) {
    const playAround = page.getByRole('button', { name: '選択中の境界の前後3秒を再生' })
    if (await safeClick(playAround, '前後3秒再生', '⑮ 前後3秒ボタンが無いか操作できない')) {
      crossedDraftBoundary = await waitForPosition(video, 31, '⑮ CM境界の再生')
      let playingRowCount = 0
      try {
        playingRowCount = await page.locator('[data-testid="chapter-span-row"][data-playing="true"]').count()
      } catch { /* NG に集約する */ }
      if (playingRowCount !== 1) ng.push(`⑮ 再生中の区間行が 1 行強調されない（件数=${playingRowCount}）`)
      await video.evaluate((v) => v.pause()).catch(() => {})
    }
  }
  const afterEditChapterName = await readChapterName()
  if (afterEditChapterName !== 'CM') {
    ng.push(`⑮ CM境界を越えた編集バーが「CM」に変わらない（表示=${afterEditChapterName ?? '要素なし'}${crossedDraftBoundary.timedOut ? '、再生位置の到達待ちも失敗' : ''}）`)
  }
}

log('\n=== ⑮ 再生中の区間行が一覧のスクロール領域内に見える ===')
await page.setViewportSize({ width: 400, height: 600 })
await safeSeekForChapterCheck(59.5, '⑮ 一覧スクロール')
const initialRowVisibility = await page.evaluate(() => {
  const list = document.querySelector('[data-testid="chapter-span-list"]')
  const rows = list?.querySelectorAll('[data-testid="chapter-span-row"]')
  const target = rows?.[1]
  if (!list || !target) return null
  const listRect = list.getBoundingClientRect()
  const targetTop = target.getBoundingClientRect().top - listRect.top + list.scrollTop
  // 2 行目が一覧の下に隠れる高さに絞り、再生で行が切り替わったときの追従を確かめる。
  list.style.height = `${Math.max(64, targetTop - 8)}px`
  list.style.flex = 'none'
  list.scrollTop = 0
  const nextListRect = list.getBoundingClientRect()
  const nextTargetRect = target.getBoundingClientRect()
  return {
    hiddenInitially: nextTargetRect.top >= nextListRect.bottom || nextTargetRect.bottom <= nextListRect.top,
    scrollHeight: list.scrollHeight,
    clientHeight: list.clientHeight,
  }
})
if (!initialRowVisibility?.hiddenInitially || initialRowVisibility.scrollHeight <= initialRowVisibility.clientHeight) {
  ng.push(`⑮ 再生対象行を一覧の外へ置く初期状態を作れない（${JSON.stringify(initialRowVisibility)}）`)
} else {
  const listPlayButton = page.getByTestId('chapter-edit-playback-controls').getByRole('button', { name: '再生', exact: true })
  await listPlayButton.scrollIntoViewIfNeeded().catch(() => {})
  if (await safeClick(listPlayButton, '一覧スクロール再生', '⑮ 編集用再生ボタンが無いか操作できない')) {
    const reachedNextRow = await page.waitForFunction(() => document.querySelector('video')?.currentTime >= 60.5, undefined, { timeout: 10000 })
      .then(() => true).catch(() => false)
    const visiblePlayingRow = await page.waitForFunction(() => {
      const list = document.querySelector('[data-testid="chapter-span-list"]')
      const row = document.querySelector('[data-testid="chapter-span-row"][data-playing="true"]')
      if (!list || !row) return false
      const listRect = list.getBoundingClientRect()
      const rowRect = row.getBoundingClientRect()
      return rowRect.top >= listRect.top && rowRect.bottom <= listRect.bottom
    }, undefined, { timeout: 3000 }).then(() => true).catch(() => false)
    const listScrollTop = await page.getByTestId('chapter-span-list').evaluate((el) => el.scrollTop)
    if (!reachedNextRow || !visiblePlayingRow || listScrollTop <= 0) {
      ng.push(`⑮ 再生中の区間行が一覧の可視範囲へスクロールされない（到達=${reachedNextRow} 可視=${visiblePlayingRow} scrollTop=${listScrollTop}）`)
    }
    await video.evaluate((v) => v.pause()).catch(() => {})
  }
}

log('\n=== ⑯ 再生位置の線はフィルムストリップと概観の時刻位置に合う ===')
await video.evaluate((v) => v.pause()).catch(() => {})
await safeSeekForChapterCheck(55, '⑯')
const playheadGeometry = await page.evaluate(() => {
  const track = document.querySelector('[data-testid="chapter-filmstrip-track"]')
  const playhead = document.querySelector('[data-testid="chapter-filmstrip-playhead"]')
  const overview = document.querySelector('[data-testid="chapter-filmstrip-overview"]')
  const overviewPlayhead = document.querySelector('[data-testid="chapter-filmstrip-overview-playhead"]')
  const video = document.querySelector('video')
  if (!track || !playhead || !overview || !overviewPlayhead || !video) return null
  const trackRect = track.getBoundingClientRect()
  const markerRect = playhead.getBoundingClientRect()
  const overviewRect = overview.getBoundingClientRect()
  const overviewMarkerRect = overviewPlayhead.getBoundingClientRect()
  const start = Number(track.dataset.visibleStartSeconds)
  const end = Number(track.dataset.visibleEndSeconds)
  const duration = Number(track.dataset.durationSeconds)
  const seconds = video.currentTime
  return {
    trackDeltaPx: Math.abs((markerRect.left + markerRect.width / 2) - (trackRect.left + trackRect.width * (seconds - start) / (end - start))),
    overviewDeltaPx: Math.abs((overviewMarkerRect.left + overviewMarkerRect.width / 2) - (overviewRect.left + overviewRect.width * seconds / duration)),
    seconds, start, end, duration,
  }
})
if (!playheadGeometry) {
  ng.push('⑯ 再生位置線またはトラックの実寸が取れない')
} else {
  // 位置誤差は各バー上で 1.5 CSS px まで許容する。0px 幅要素でも中央位置を測る。
  if (playheadGeometry.trackDeltaPx > 1.5) ng.push(`⑯ フィルムストリップ線の時刻位置が ${playheadGeometry.trackDeltaPx.toFixed(2)}px ずれる（許容1.5px、${JSON.stringify(playheadGeometry)}）`)
  if (playheadGeometry.overviewDeltaPx > 1.5) ng.push(`⑯ 概観の線の時刻位置が ${playheadGeometry.overviewDeltaPx.toFixed(2)}px ずれる（許容1.5px、${JSON.stringify(playheadGeometry)}）`)
}

log('\n=== ⑰ 再生位置が表示範囲外へ出るとフィルムストリップが追従する ===')
const trackLocator = page.getByTestId('chapter-filmstrip-track')
const rangeSnapshot = async () => {
  try {
    if (await trackLocator.count({ timeout: 1000 }) !== 1) return null
    return await trackLocator.evaluate((el) => ({
      start: Number(el.dataset.visibleStartSeconds), end: Number(el.dataset.visibleEndSeconds),
    }), { timeout: 1000 })
  } catch {
    return null
  }
}
const allButton = page.getByRole('button', { name: '全体', exact: true })
const zoomButton = page.getByRole('button', { name: 'フィルムストリップを拡大' })
let beforeFollow = null
let afterFollow = null
let afterPause = null
let followPosition = 0
let crossedOldRangeEnd = false
await safeSeekForChapterCheck(70, '⑰')
  // 1000px では strip の幅から決まるズーム上限が120秒未満になり、再生中に旧範囲の終端を越えられる。
  await page.setViewportSize({ width: 1000, height: 800 })
if (await safeClick(allButton, '全体表示', '⑰ 全体表示ボタンが無いか操作できない')) {
  // ズーム上限は画面幅とタイル幅から決まる。固定回数にせず、enabled が false になるまで拡大する。
  let zoomCount = 0
  while (zoomCount < 20) {
    let enabled = false
    try {
      enabled = await zoomButton.count({ timeout: 1000 }) === 1 && await zoomButton.isEnabled({ timeout: 1000 })
    } catch { /* 下の NG で扱う */ }
    if (!enabled) break
    if (!(await safeClick(zoomButton, '拡大', '⑰ 拡大操作に失敗'))) break
    zoomCount++
  }
  beforeFollow = await rangeSnapshot()
  if (!beforeFollow) {
    ng.push('⑰ フィルムストリップの表示範囲を取得できない')
  } else if (beforeFollow.end >= 120 || beforeFollow.end <= beforeFollow.start) {
    ng.push(`⑰ 再生で範囲外へ出られる表示範囲にならない（${JSON.stringify(beforeFollow)}、拡大回数=${zoomCount}）`)
  } else {
    await safeSeekForChapterCheck(beforeFollow.end - 0.6, '⑰')
    const playButton = page.getByTestId('chapter-edit-playback-controls').getByRole('button', { name: '再生', exact: true })
    if (await safeClick(playButton, '再生開始', '⑰ 編集用再生ボタンが無いか操作できない')) {
      crossedOldRangeEnd = await page.waitForFunction((oldEnd) => {
        const video = document.querySelector('video')
        return video !== null && video.currentTime > oldEnd + 0.5
      }, beforeFollow.end, { timeout: 10000 }).then(() => true).catch(() => false)
      afterFollow = await rangeSnapshot()
      followPosition = await video.evaluate((v) => v.currentTime).catch(() => 0)
      await video.evaluate((v) => v.pause()).catch(() => {})
      await page.getByRole('button', { name: '再生', exact: true }).waitFor({ state: 'visible', timeout: 3000 }).catch(() => {})
      afterPause = await rangeSnapshot()
    }
  }
}
if (!beforeFollow || !afterFollow || !crossedOldRangeEnd ||
    (afterFollow.start === beforeFollow.start && afterFollow.end === beforeFollow.end) ||
    followPosition < afterFollow.start || followPosition > afterFollow.end ||
    !afterPause || followPosition < afterPause.start || followPosition > afterPause.end) {
  ng.push(`⑰ 操作前の範囲終端を越えた再生位置を、一時停止後も表示範囲に含めない（前=${JSON.stringify(beforeFollow)} 追従後=${JSON.stringify(afterFollow)} 停止後=${JSON.stringify(afterPause)} 再生位置=${followPosition.toFixed(2)}、終端越え=${crossedOldRangeEnd}）`)
} else {
  await safeSeekForChapterCheck(followPosition, '⑰ 追従後のシーク')
  const afterSeek = await rangeSnapshot()
  const filmstripBoundary = page.locator('[data-testid="chapter-filmstrip-boundary"]')
  const boundaryCount = await filmstripBoundary.count().catch(() => 0)
  if (!afterSeek || afterSeek.start !== afterPause.start || afterSeek.end !== afterPause.end) {
    ng.push(`⑰ シーク後に追従範囲が戻る（停止後=${JSON.stringify(afterPause)} シーク後=${JSON.stringify(afterSeek)}）`)
  }
  if (boundaryCount === 0) {
    ng.push('⑰ 追従後の境界選択対象が無い')
  } else {
    // 表示範囲の外の境界は track の overflow で切れていて押せない。範囲内の境界を選んで押す。
    const visibleBoundaryMs = await page.evaluate(() => {
      const track = document.querySelector('[data-testid="chapter-filmstrip-track"]')
      const start = Number(track?.dataset.visibleStartSeconds)
      const end = Number(track?.dataset.visibleEndSeconds)
      const inRange = [...document.querySelectorAll('[data-testid="chapter-filmstrip-boundary"]')]
        .map((el) => Number(el.dataset.timeMs))
        .filter((ms) => ms / 1000 > start && ms / 1000 < end)
      return inRange[0] ?? null
    })
    if (visibleBoundaryMs === null) {
      ng.push('⑰ 追従後の表示範囲内に境界が無い')
    } else {
      const visibleBoundary = page.locator(`[data-testid="chapter-filmstrip-boundary"][data-time-ms="${visibleBoundaryMs}"]`)
      let clicked = true
      try {
        await visibleBoundary.click({ timeout: 5000 })
      } catch (error) {
        clicked = false
        ng.push(`⑰ 表示範囲内の境界を選べない（${visibleBoundaryMs}ms: ${String(error).split('\n')[0]}）`)
      }
      if (clicked) {
        const afterBoundary = await rangeSnapshot()
        if (!afterBoundary || afterBoundary.start !== afterPause.start || afterBoundary.end !== afterPause.end) {
          ng.push(`⑰ 境界選択後に追従範囲が戻る（停止後=${JSON.stringify(afterPause)} 境界選択後=${JSON.stringify(afterBoundary)}）`)
        }
      }
    }
  }
  const zoomOutButton = page.getByRole('button', { name: 'フィルムストリップを縮小' })
  if (await safeClick(zoomOutButton, '追従後のズーム', '⑰ 追従後にズームできない')) {
    const afterZoom = await rangeSnapshot()
    if (!afterZoom || afterZoom.end <= afterZoom.start || afterZoom.end - afterZoom.start <= afterPause.end - afterPause.start) {
      ng.push(`⑰ 追従後のズームで表示範囲が広がらない（停止後=${JSON.stringify(afterPause)} ズーム後=${JSON.stringify(afterZoom)}）`)
    }
  }
}

log('\n=== ⑭ 区間行から終了境界を選び、400px 幅でも前後再生する ===')
await page.setViewportSize({ width: 400, height: 800 })
await seek(31)
const narrowRow = page.getByTestId('chapter-span-row').first()
const narrowStart = narrowRow.getByRole('button', { name: '開始 0:30 の境界を選ぶ' })
const narrowEnd = narrowRow.getByRole('button', { name: '終了 0:40 の境界を選ぶ' })
if ((await narrowStart.count()) !== 1 || (await narrowEnd.count()) !== 1) {
  ng.push('⑭ 400px 幅の区間行に開始・終了の境界ボタンが揃わない')
} else {
  const rowGeometry = await page.evaluate(() => {
    const row = document.querySelector('[data-testid="chapter-span-row"]')
    const buttons = row?.querySelectorAll('button[aria-label^="開始 "], button[aria-label^="終了 "]')
    if (!row || !buttons || buttons.length !== 2) return null
    const bounds = Array.from(buttons, (button) => button.getBoundingClientRect())
    const r = row.getBoundingClientRect()
    return {
      oneLine: Math.abs(bounds[0].top - bounds[1].top) < 1 && Math.abs(bounds[0].bottom - bounds[1].bottom) < 1,
      insideRow: bounds.every((b) => b.left >= r.left && b.right <= r.right),
      overlap: Math.min(bounds[0].right, bounds[1].right) > Math.max(bounds[0].left, bounds[1].left),
    }
  })
  if (!rowGeometry?.oneLine || !rowGeometry.insideRow || rowGeometry.overlap) {
    ng.push(`⑭ 400px 幅の開始・終了ボタンが1行で重ならずに収まらない（${JSON.stringify(rowGeometry)}）`)
  }
  await narrowEnd.click()
  const selectedTime = await page.getByTestId('chapter-selected-boundary').textContent()
  if (selectedTime?.trim() !== '0:40.000') {
    ng.push(`⑭ 終了ボタンで40秒境界が選ばれない（表示=${selectedTime?.trim()}）`)
  }
  await page.getByRole('button', { name: '選択中の境界の前後3秒を再生' }).click()
  const endPlaybackStarted = await page.waitForFunction(() => {
    const current = document.querySelector('video')?.currentTime
    return current !== undefined && current >= 36.5 && current < 40
  }, undefined, { timeout: 10000 }).then(() => true).catch(() => false)
  const endPlaybackPosition = await video.evaluate((v) => v.currentTime)
  await video.evaluate((v) => v.pause())
  if (!endPlaybackStarted || endPlaybackPosition < 36.5 || endPlaybackPosition >= 40) {
    ng.push(`⑭ 区間の開始付近から「終了」の前後再生が40秒境界の3秒前に始まらない（位置=${endPlaybackPosition.toFixed(2)}秒）`)
  }
}

log('\n=== ⑱ 編集バーの境界移動と選んだ境界からの再生 ===')
if (await narrowStart.count() === 1) {
  const editBar = page.getByTestId('chapter-edit-playback-controls')
  const previousBoundaryButton = editBar.getByRole('button', { name: '前の境界', exact: true })
  const nextBoundaryButton = editBar.getByRole('button', { name: '次の境界', exact: true })
  const selectedBoundary = page.getByTestId('chapter-selected-boundary')
  await narrowStart.click()
  await seek(33)
  await page.evaluate(() => document.activeElement?.blur())
  if (!(await page.evaluate(() => document.activeElement === document.body))) {
    ng.push('⑱ → の前にフォーカスを body に戻せない')
  }

  // seeking イベントでは連続する指示がまとめられうる。ネイティブの setter に渡す値を全件記録する。
  await video.evaluate((v) => {
    const currentTime = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'currentTime')
    const capture = { seeks: [], mediaTime: null, callbackId: null }
    v.boundaryNavigationCapture = capture
    Object.defineProperty(v, 'currentTime', {
      configurable: true,
      get: () => currentTime.get.call(v),
      set: (seconds) => {
        capture.seeks.push(seconds)
        currentTime.set.call(v, seconds)
      },
    })
    const onFrame = (_now, { mediaTime }) => {
      capture.mediaTime = mediaTime
      capture.callbackId = v.requestVideoFrameCallback(onFrame)
    }
    capture.callbackId = v.requestVideoFrameCallback(onFrame)
  })
  const waitForBoundaryFrame = async (label) => {
    const reached = await page.waitForFunction(() => {
      const v = document.querySelector('video')
      return v.paused && !v.seeking && Math.abs((v.boundaryNavigationCapture.mediaTime ?? -1) - 40) < 0.01
    }, undefined, { timeout: 5000 }).then(() => true, () => false)
    const capture = await video.evaluate((v) => v.boundaryNavigationCapture)
    const selected = (await selectedBoundary.textContent())?.trim()
    // 40 秒境界の 29.97fps フレーム中央は約 40.023 秒。WebM fixture の表示フレームは 40 秒。
    if (!reached || selected !== '0:40.000' || capture.seeks.length !== 1 ||
        Math.abs(capture.seeks[0] - 40.0233166667) > 0.001) {
      ng.push(`⑱ ${label} で40秒の境界フレームへ1回だけ移動して止まらない（選択=${selected} ${JSON.stringify(capture)}）`)
    }
  }
  try {
    await page.keyboard.press('ArrowRight')
    await waitForBoundaryFrame('→')

    if (await previousBoundaryButton.count() !== 1) ng.push('⑱ 編集バーに前の境界ボタンが無い')
    await narrowStart.click()
    await seek(33)
    await video.evaluate(async (v) => {
      await v.play()
      v.boundaryNavigationCapture.seeks.length = 0
      v.boundaryNavigationCapture.mediaTime = null
    })
    if (await safeClick(nextBoundaryButton, '次の境界', '⑱ 編集バーに次の境界ボタンが無いか押せない')) {
      await waitForBoundaryFrame('次の境界')
      await video.evaluate((v) => { v.boundaryNavigationCapture.seeks.length = 0 })
      await editBar.getByRole('button', { name: '選択中の境界から再生' }).click()
      const advanced = await page.waitForFunction(() => {
        const v = document.querySelector('video')
        const frame = v.boundaryNavigationCapture.mediaTime
        return !v.paused && frame >= 40.5 && frame < 43
      }, undefined, { timeout: 5000 }).then(() => true, () => false)
      const capture = await video.evaluate((v) => v.boundaryNavigationCapture)
      if (!advanced || capture.seeks.length !== 1 || Math.abs(capture.seeks[0] - 40.0233166667) > 0.001) {
        ng.push(`⑱ 境界からの再生が選んだ40秒の境界フレームから始まらない（${JSON.stringify(capture)}）`)
      }
    }
  } finally {
    await video.evaluate((v) => {
      v.pause()
      v.cancelVideoFrameCallback(v.boundaryNavigationCapture.callbackId)
      delete v.boundaryNavigationCapture
      delete v.currentTime
    })
  }
} else {
  ng.push('⑱ 移動前に選ぶ30秒の境界が無い')
}
await page.setViewportSize({ width: 1280, height: 900 })
const firstBoundary = page.locator('[data-testid="chapter-filmstrip-boundary"][data-time-ms="30000"]')
if ((await firstBoundary.count()) !== 1) ng.push('④ 30 秒の境界が filmstrip に無い --- 判定の前提が崩れている')
else await firstBoundary.click()
await seek(100)
await page.getByRole('button', { name: '選択中の境界の前後3秒を再生' }).click()
// 28 秒への到達を待ち、開始が境界（30 秒）以降なら上限判定で区別する。
const afterOneSecond = await playUntil(28, '④ 開始位置')
if (afterOneSecond > 29.5) {
  ng.push(
    `④ 前後 3 秒が 30 秒の手前 3 秒から始まっていない（到達時の位置 ${afterOneSecond.toFixed(2)} 秒。期待 27〜29.5 秒）`,
  )
}
// 31 秒への到達を待ち、終端へ飛んでいないことを見る。
// 未解決: 編集中は chapterSpans が空なので、前後再生中のスキップ抑止を外す変異は検出しない。
const afterBoundary = await playUntil(31, '④ 境界通過')
if (afterBoundary >= 35) {
  ng.push(`④ 前後 3 秒の再生中に境界で自動スキップが働いた（位置 ${afterBoundary.toFixed(2)} 秒）`)
}

log('\n=== ⑤ 前後 3 秒は再生速度に追従して境界の 3 秒後で止まる ===')
// 32 秒以降での停止を待ち、33 秒付近で止まったことを判定する。
await video.evaluate((v) => {
  v.playbackRate = 2
})
await seek(100)
await firstBoundary.click()
await page.getByRole('button', { name: '選択中の境界の前後3秒を再生' }).click()
const fastState = await waitForPosition(video, 32, '⑤', true)
const fast = { t: fastState.seconds, paused: fastState.paused }
await video.evaluate((v) => {
  v.pause()
  v.playbackRate = 1
})
if (!fastState.timedOut && (!fast.paused || fast.t > 34.5)) {
  ng.push(
    `⑤ 2 倍速の前後 3 秒が境界の 3 秒後（33 秒）で止まっていない（位置 ${fast.t.toFixed(2)} 秒 paused=${fast.paused}）`,
  )
}

log('\n=== ⑤-b 「境界まで」「境界から」も再生位置で止まる（2 倍速） ===')
// 「境界まで」は境界の 3 秒前から始めて境界（30 秒）で、「境界から」は境界から 3 秒後（33 秒）で止まる。
// 実時間のタイマーで止める実装だと 2 倍速では境界を過ぎても止まらない（「境界まで」は 33 秒付近）。
for (const mode of [
  { name: '境界まで', button: '選択中の境界まで再生', min: 29.9, max: 30.2, want: '30 秒' },
  { name: '境界から', button: '選択中の境界から再生', min: 32, max: 34.5, want: '33 秒' },
]) {
  await video.evaluate((v) => {
    v.playbackRate = 2
  })
  await seek(100)
  await firstBoundary.click()
  await page.getByRole('button', { name: mode.button }).click()
  const fastState = await waitForPosition(video, mode.min, `⑤-b ${mode.name}`, true)
  const fastMode = { t: fastState.seconds, paused: fastState.paused }
  await video.evaluate((v) => {
    v.pause()
    v.playbackRate = 1
  })
  if (!fastState.timedOut && (!fastMode.paused || fastMode.t > mode.max)) {
    ng.push(
      `⑤-b 2 倍速の「${mode.name}」が ${mode.want}で止まっていない（位置 ${fastMode.t.toFixed(2)} 秒 paused=${fastMode.paused}）`,
    )
  }
}

// 編集に変更は加えていないので「やめる」で通常再生へ戻る。
await page.getByRole('button', { name: 'やめる', exact: true }).click()
await page.waitForSelector('[data-testid="chapter-edit-layout"]', { state: 'detached' })

log('\n=== ⑥ 再生中のバー: マウスで押した後は隠れ、キーボードの Tab で届く ===')
const controls = page.locator('[data-testid="player-controls"]')
const controlsOpacity = () => controls.evaluate((el) => getComputedStyle(el).opacity)
// バーの opacity が want になるまで待つ（自動非表示の 3 秒と 150 ms の遷移の後）。上限を越えたら待ちを捨て、
// 後段で読む opacity の判定が NG を出す。待ちの成否は後段が直接読むので飲んでよい。
const waitOpacity = (locator, want) => locator.evaluate((el, target) => new Promise((resolve) => {
  const started = performance.now()
  const tick = () => {
    if (getComputedStyle(el).opacity === target || performance.now() - started > 6000) resolve()
    else requestAnimationFrame(tick)
  }
  tick()
}), want).catch(() => {})
await seek(80)
// 6-a: バーの ▶ をマウスで押す。フォーカスが残っても 3 秒後にバーは隠れる。
await page.getByRole('button', { name: '再生', exact: true }).click()
await page.mouse.move(5, 5)
await waitOpacity(controls, '0')
const hiddenAfterClick = await controlsOpacity()
await video.evaluate((v) => v.pause())
if (hiddenAfterClick !== '0') {
  ng.push(`⑥-a バーのボタンをマウスで押して再生した後もバーが隠れない（opacity=${hiddenAfterClick}）`)
}
// 6-b: 映像クリックで再生 → バーが隠れた後に Tab でバーへ届く（隠れたバーは inert）。
await page.locator('video').click()
await page.mouse.move(5, 5)
await waitOpacity(controls, '0')
const hiddenBeforeTab = await controlsOpacity()
await page.keyboard.press('Tab')
await page.waitForTimeout(400)
const afterTab = await page.evaluate(() => ({
  inBar: Boolean(document.activeElement?.closest('[data-testid="player-controls"]')),
  active: document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.tagName,
}))
const shownAfterTab = await controlsOpacity()
await video.evaluate((v) => v.pause())
if (hiddenBeforeTab !== '0') ng.push(`⑥-b 前提: 映像クリックで再生した後にバーが隠れていない（opacity=${hiddenBeforeTab}）`)
if (!afterTab.inBar || shownAfterTab !== '1') {
  ng.push(`⑥-b 再生中に Tab を押してもバーに届かない（focus=${afterTab.active} opacity=${shownAfterTab}）`)
}

log('\n=== ⑦ デスクトップの設定メニュー: 行リストを歯車の真上に開き、› で中身を差し替える ===')
await page.mouse.move(640, 300)
/**
 * defineRgbaOf はページに `rgbaOf(color)`（[r, g, b, a]）を生やす。Tailwind v4 の不透明度
 * 修飾は `oklab(... / a)` で返るので、canvas に塗って RGBA に揃えてから比べる。
 */
const defineRgbaOf = () => {
  window.rgbaOf = (color) => {
    const ctx = document.createElement('canvas').getContext('2d')
    ctx.fillStyle = color
    ctx.fillRect(0, 0, 1, 1)
    const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data
    return [r, g, b, a / 255]
  }
}
await page.evaluate(defineRgbaOf)
const gear = page.getByRole('button', { name: '再生設定' })
const settingsMenu = page.locator('[data-testid="playback-settings"]')
/** menuShape は設定メニューの形（行の役割・フォーム部品の有無・歯車との位置）を返す。 */
const menuShape = () =>
  page.evaluate(() => {
    const menu = document.querySelector('[data-testid="playback-settings"]')
    const gearButton = document.querySelector('button[aria-label="再生設定"]')
    const frame = document.querySelector('[data-testid="recording-player-frame"]')
    if (!menu || !gearButton || !frame) return null
    const m = menu.getBoundingClientRect()
    const g = gearButton.getBoundingClientRect()
    const f = frame.getBoundingClientRect()
    const items = Array.from(menu.querySelectorAll('[role^="menuitem"]')).filter((el) => el.getClientRects().length > 0)
    return {
      role: menu.getAttribute('role'),
      formControls: menu.querySelectorAll('select, input, a[download]').length,
      text: menu.textContent ?? '',
      items: items.map((el) => ({
        role: el.getAttribute('role'),
        name: el.getAttribute('aria-label') ?? el.textContent?.trim(),
        checked: el.getAttribute('aria-checked'),
      })),
      background: rgbaOf(getComputedStyle(menu).backgroundColor),
      aboveGear: m.bottom <= g.top + 1 && m.left <= g.left + g.width / 2 && m.right >= g.left + g.width / 2,
      insideFrame: frame.contains(menu) && m.top >= f.top - 1 && m.bottom <= f.bottom + 1,
    }
  })
await gear.click()
await settingsMenu.waitFor({ timeout: 5000 })
const desktopMenu = await menuShape()
if (desktopMenu === null) {
  ng.push('⑦ 設定メニューが開かない')
} else {
  if (desktopMenu.role !== 'menu') ng.push(`⑦ 設定メニューが role="menu" でない（${desktopMenu.role}）`)
  if (desktopMenu.formControls !== 0) {
    ng.push(`⑦ 設定メニューにプルダウン・チェックボックス・ダウンロード等のフォーム部品が ${desktopMenu.formControls} 個ある`)
  }
  const names = desktopMenu.items.map((item) => `${item.role}:${item.name}`)
  const wantRows = [
    'menuitemcheckbox:CM を飛ばす',
    'menuitemcheckbox:字幕',
    'menuitem:再生速度',
    'menuitem:画質',
    'menuitem:チャプターを直す',
  ]
  if (JSON.stringify(names) !== JSON.stringify(wantRows)) {
    ng.push(`⑦ 行リストが「CM を飛ばす / 字幕 / 再生速度 / 画質」でない（${JSON.stringify(names)}）`)
  }
  if (!/標準/.test(desktopMenu.text) || !/h264/.test(desktopMenu.text)) {
    ng.push(`⑦ 行に現在値（標準 / h264）が出ていない（${desktopMenu.text}）`)
  }
  if (/ダウンロード/.test(desktopMenu.text)) ng.push('⑦ 設定メニューにダウンロードが残っている')
  const [red, , , alpha] = desktopMenu.background
  if (alpha >= 1 || alpha === 0 || red > 60) {
    ng.push(`⑦ メニューが半透明の黒い小窓でない（background=${desktopMenu.background}）`)
  }
  if (!desktopMenu.aboveGear) ng.push('⑦ メニューが歯車の真上に開いていない')
  if (!desktopMenu.insideFrame) ng.push('⑦ メニューが映像の枠の中に収まっていない')
}
// › で下の階層へ: 同じ枠の中身が「‹ 画質」と選択肢（✓・サイズ）に替わる。
await settingsMenu.evaluate((node) => {
  node.dataset.e2eIdentity = 'settings-before-submenu'
}).catch(() => {})
await page.getByRole('menuitem', { name: '画質' }).click({ timeout: 3000 }).catch(() => {})
const qualityMenu = await page.evaluate(() => {
  const menu = document.querySelector('[data-testid="playback-settings"]')
  if (!menu) return null
  const options = Array.from(menu.querySelectorAll('[role="menuitemradio"]'))
  return {
    sameElement: menu.dataset.e2eIdentity === 'settings-before-submenu',
    back: Array.from(menu.querySelectorAll('[role="menuitem"]')).some((el) =>
      (el.getAttribute('aria-label') ?? el.textContent ?? '').includes('画質'),
    ),
    mainRowsGone: !Array.from(menu.querySelectorAll('[role^="menuitem"]')).some((el) =>
      (el.textContent ?? '').includes('再生速度'),
    ),
    options: options.map((el) => ({ text: el.textContent?.trim() ?? '', checked: el.getAttribute('aria-checked') })),
  }
})
if (qualityMenu === null) {
  ng.push('⑦ 画質を押したらメニューが閉じた')
} else {
  if (!qualityMenu.sameElement) ng.push('⑦ 画質の下の階層が同じ枠の中身の差し替えでない（別の要素になった）')
  if (!qualityMenu.back || !qualityMenu.mainRowsGone) {
    ng.push(`⑦ 画質の下の階層が「‹ 画質」+ 選択肢に差し替わっていない（back=${qualityMenu.back} mainRowsGone=${qualityMenu.mainRowsGone}）`)
  }
  const sized = qualityMenu.options.filter((option) => /\d+(\.\d+)?\s?(B|KB|MB|GB)/.test(option.text))
  if (qualityMenu.options.length !== 2 || sized.length !== 2) {
    ng.push(`⑦ 画質の選択肢 2 つにサイズが付いていない（${JSON.stringify(qualityMenu.options)}）`)
  }
  if (qualityMenu.options.filter((option) => option.checked === 'true').length !== 1) {
    ng.push(`⑦ 画質の選択中が 1 つだけ ✓（aria-checked）になっていない（${JSON.stringify(qualityMenu.options)}）`)
  }
}
// Esc で 1 段戻り、矢印キーで行を移り、もう一度 Esc で閉じて歯車にフォーカスが戻る。
await page.keyboard.press('Escape')
const afterFirstEscape = await page.evaluate(() => ({
  open: Boolean(document.querySelector('[data-testid="playback-settings"]')),
  speedRow: Array.from(document.querySelectorAll('[data-testid="playback-settings"] [role="menuitem"]')).some((el) =>
    (el.textContent ?? '').includes('再生速度'),
  ),
}))
if (!afterFirstEscape.open || !afterFirstEscape.speedRow) {
  ng.push(`⑦ 下の階層で Esc を押しても元の行リストに戻らない（${JSON.stringify(afterFirstEscape)}）`)
}
await page.keyboard.press('ArrowUp')
const afterArrow = await page.evaluate(() => document.activeElement?.getAttribute('role') ?? document.activeElement?.tagName)
if (!String(afterArrow).startsWith('menuitem')) ng.push(`⑦ 矢印キーで行を移れない（focus=${afterArrow}）`)
await page.keyboard.press('Escape')
const afterSecondEscape = await page.evaluate(() => ({
  open: Boolean(document.querySelector('[data-testid="playback-settings"]')),
  focus: document.activeElement?.getAttribute('aria-label'),
}))
if (afterSecondEscape.open || afterSecondEscape.focus !== '再生設定') {
  ng.push(`⑦ Esc でメニューが閉じて歯車にフォーカスが戻らない（${JSON.stringify(afterSecondEscape)}）`)
}
if (afterSecondEscape.open) await gear.click()
// バーの CC はメニューの字幕スイッチと同じ状態を持つ。
const ccButton = page.locator('[data-testid="player-controls"] button[aria-label="字幕"]')
if ((await ccButton.count()) !== 1) {
  ng.push('⑦ バーに字幕（CC）ボタンが無い')
} else {
  await ccButton.click()
  const ccPressed = await ccButton.getAttribute('aria-pressed')
  await gear.click()
  const subtitleSwitch = await page
    .getByRole('menuitemcheckbox', { name: '字幕' })
    .getAttribute('aria-checked', { timeout: 3000 })
    .catch(() => null)
  if (ccPressed !== 'true' || subtitleSwitch !== 'true') {
    ng.push(`⑦ CC を押してもバーとメニューの字幕が揃ってオンにならない（cc=${ccPressed} menu=${subtitleSwitch}）`)
  }
  await page.keyboard.press('Escape')
  await ccButton.click()
}
// 時刻の横にいまのチャプター名。
await seek(65)
const chapterName = await page
  .locator('[data-testid="playback-chapter"]')
  .textContent({ timeout: 3000 })
  .catch(() => null)
if (!chapterName?.includes('OP')) ng.push(`⑦ 時刻の横にいまのチャプター名（OP）が出ない（${chapterName}）`)
// 全画面でも歯車の真上に、全画面要素の中で開く。
try {
  await page.getByRole('button', { name: '全画面表示' }).click()
  await page.waitForFunction(() => document.fullscreenElement !== null, undefined, { timeout: 5000 })
  await gear.click()
  const fullscreenMenu = await menuShape()
  if (!fullscreenMenu?.aboveGear || !fullscreenMenu.insideFrame || fullscreenMenu.formControls !== 0) {
    ng.push(`⑦ 全画面で設定メニューが歯車の真上の行リストにならない（${JSON.stringify(fullscreenMenu)}）`)
  }
  // Esc はブラウザが全画面の解除に使うので、歯車で閉じる。
  await gear.click()
  // 時刻の横のチャプター名: 全画面のまま、枠の中に見るためのチャプター一覧を出し、行で飛ぶ。
  // ④ で閉じた編集モードへ誤って入らないことも確かめる。
  await page.locator('[data-testid="playback-chapter"]').click({ timeout: 3000 })
  await page.waitForTimeout(300)
  const chapterList = await page.evaluate(() => {
    const frame = document.querySelector('[data-testid="recording-player-frame"]')
    const fullscreenContainer = document.querySelector('[data-testid="recording-playback-group"]')
    const list = document.querySelector('[data-testid="chapter-list"]')
    const editorOpened = Boolean(document.querySelector('[data-testid="chapter-edit-layout"]'))
    if (!list) return { fullscreen: document.fullscreenElement === fullscreenContainer, exists: false, editorOpened }
    const r = list.getBoundingClientRect()
    return {
      editorOpened,
      fullscreen: document.fullscreenElement === fullscreenContainer,
      exists: true,
      inside: frame.contains(list),
      visible: r.width > 0 && r.height > 0 && r.bottom <= window.innerHeight,
      role: list.getAttribute('role'),
      rows: Array.from(list.querySelectorAll('[role^="menuitem"]')).map((el) => ({
        text: el.textContent?.trim() ?? '',
        checked: el.getAttribute('aria-checked'),
      })),
      editControls: list.querySelectorAll('input, select, textarea, details, [data-testid="chapter-boundary"]').length,
      editText: /保存|変更を破棄|削除|前後3秒|秒/.test(
        Array.from(list.querySelectorAll('button')).map((el) => el.textContent ?? '').join(' ').replace(/\d+:\d+/g, ''),
      ),
    }
  })
  if (!chapterList.fullscreen) ng.push('⑦ チャプター名を押すと全画面が解除された')
  if (chapterList.editorOpened) ng.push('⑦ チャプター名を押すとチャプター編集モードが開いた')
  if (!chapterList.exists || !chapterList.inside || !chapterList.visible || chapterList.role !== 'menu') {
    ng.push(`⑦ 全画面でチャプター名を押しても枠の中にチャプター一覧（role="menu"）が出ない（${JSON.stringify(chapterList)}）`)
  } else {
    const labels = chapterList.rows.map((row) => row.text)
    if (!labels.some((text) => /0:30.*CM/.test(text)) || !labels.some((text) => /1:00.*OP/.test(text))) {
      ng.push(`⑦ チャプター一覧に「時刻・チャプター名」が並んでいない（${JSON.stringify(labels)}）`)
    }
    const current = chapterList.rows.filter((row) => row.checked === 'true')
    if (current.length !== 1 || !current[0].text.includes('OP')) {
      ng.push(`⑦ いまのチャプター（OP、65 秒）に印が付いていない（${JSON.stringify(chapterList.rows)}）`)
    }
    if (chapterList.editControls !== 0 || chapterList.editText) {
      ng.push(`⑦ チャプター一覧に編集の操作がある（controls=${chapterList.editControls} text=${chapterList.editText}）`)
    }
    await page.locator('[data-testid="chapter-list"] [role^="menuitem"]', { hasText: 'CM' }).first().click()
    await page.waitForTimeout(400)
    const afterJump = await page.evaluate(() => ({
      time: document.querySelector('video').currentTime,
      fullscreen: document.fullscreenElement !== null,
      listOpen: Boolean(document.querySelector('[data-testid="chapter-list"]')),
    }))
    if (Math.abs(afterJump.time - 30) > 1 || !afterJump.fullscreen || afterJump.listOpen) {
      ng.push(`⑦ 一覧の CM の行を押しても全画面のまま 30 秒へ飛んで閉じない（${JSON.stringify(afterJump)}）`)
    }
  }
  await page.getByRole('button', { name: '全画面を終了' }).click()
  await page.waitForFunction(() => document.fullscreenElement === null, undefined, { timeout: 5000 })
} catch (error) {
  ng.push(`⑦ 全画面の設定メニューを確かめられない: ${String(error)}`)
  await page.keyboard.press('Escape').catch(() => {})
  // 失敗したまま全画面に残ると後続の判定が全画面の映像に遮られて崩れるので、確実に抜ける。
  await page.evaluate(() => document.fullscreenElement && document.exitFullscreen()).catch(() => {})
}

log('\n=== ⑧ スマホ: 中央に前後チャプター、右上に CC と歯車、歯車は画面下からのシート ===')
const phoneContext = await browser.newContext({
  viewport: { width: 390, height: 844 },
  hasTouch: true,
  isMobile: true,
  locale: 'ja-JP',
  timezoneId: 'Asia/Tokyo',
})
await phoneContext.addInitScript(defineRgbaOf)
const phone = await phoneContext.newPage()
await installApiStubs(phone, apiHandler)
await phone.goto(URL_BASE + '/recordings/1', { waitUntil: 'domcontentloaded' })
await phone.waitForFunction(
  () => Number.isFinite(document.querySelector('video')?.duration) && document.querySelector('video').duration > 0,
  undefined,
  { timeout: 15000 },
)
const phoneLayout = await phone.evaluate(() => {
  const frame = document.querySelector('[data-testid="recording-player-frame"]')?.getBoundingClientRect()
  const visible = (selector) =>
    Array.from(document.querySelectorAll(selector)).filter((el) => {
      const r = el.getBoundingClientRect()
      return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden'
    })
  const box = (selector) => {
    const r = visible(selector)[0]?.getBoundingClientRect()
    return r ? { top: r.top, left: r.left, width: r.width, height: r.height } : null
  }
  return {
    frame: frame ? { top: frame.top, bottom: frame.bottom, left: frame.left, right: frame.right } : null,
    prev: box('button[aria-label="前のチャプター"]'),
    play: box('[data-testid="player-controls"] button[aria-label="再生"]'),
    next: box('button[aria-label="次のチャプター"]'),
    cc: box('[data-testid="player-controls"] button[aria-label="字幕"]'),
    gear: box('button[aria-label="再生設定"]'),
    volume: visible('input[aria-label="音量"], button[aria-label="ミュート"], button[aria-label="ミュート解除"]').length,
  }
})
const middle = (r) => r.top + r.height / 2
if (!phoneLayout.frame || !phoneLayout.prev || !phoneLayout.play || !phoneLayout.next) {
  ng.push(`⑧ スマホに前後チャプター・再生が見えない（${JSON.stringify(phoneLayout)}）`)
} else {
  const f = phoneLayout.frame
  const third = (f.bottom - f.top) / 3
  // 縦は枠の中段、横は再生ボタンが枠の中心に来る（下端の行に並んでいるだけだと左に寄る）。
  const playCenterX = phoneLayout.play.left + phoneLayout.play.width / 2
  const centered =
    [phoneLayout.prev, phoneLayout.play, phoneLayout.next].every(
      (r) => middle(r) > f.top + third && middle(r) < f.bottom - third,
    ) && Math.abs(playCenterX - (f.left + f.right) / 2) < 4
  if (!centered || !(phoneLayout.prev.left < phoneLayout.play.left && phoneLayout.play.left < phoneLayout.next.left)) {
    ng.push(`⑧ 前のチャプター / 再生 / 次のチャプターが映像の中央に並んでいない（${JSON.stringify(phoneLayout)}）`)
  }
  if (!phoneLayout.cc || !phoneLayout.gear || middle(phoneLayout.gear) > f.top + third || middle(phoneLayout.cc) > f.top + third) {
    ng.push(`⑧ CC と歯車が映像の右上にない（cc=${JSON.stringify(phoneLayout.cc)} gear=${JSON.stringify(phoneLayout.gear)}）`)
  }
}
if (phoneLayout.volume !== 0) ng.push(`⑧ スマホにミュート / 音量が ${phoneLayout.volume} 個見えている`)
// 中央の次のチャプター / 前のチャプターが実際に動く。
const tapVisible = async (selector) => {
  const box = await phone.evaluate((sel) => {
    const el = Array.from(document.querySelectorAll(sel)).find((node) => node.getBoundingClientRect().width > 0)
    const r = el?.getBoundingClientRect()
    return r ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null
  }, selector)
  if (box) await phone.touchscreen.tap(box.x, box.y)
  await phone.waitForTimeout(400)
}
await tapVisible('button[aria-label="次のチャプター"]')
const phoneJump = await phone.locator('video').evaluate((v) => v.currentTime)
if (Math.abs(phoneJump - 30) > 1) ng.push(`⑧ 中央の次のチャプターで 30 秒へ飛ばない（currentTime=${phoneJump.toFixed(1)}）`)
// 境界は区間の端だけ（先頭 0 秒は境界でない）。CM の終端 40 秒まで進めてから 30 秒へ戻す。
await tapVisible('button[aria-label="次のチャプター"]')
await tapVisible('button[aria-label="前のチャプター"]')
const phoneBack = await phone.locator('video').evaluate((v) => v.currentTime)
if (Math.abs(phoneBack - 30) > 1) ng.push(`⑧ 中央の前のチャプターで 30 秒へ戻らない（currentTime=${phoneBack.toFixed(1)}）`)
// 再生中: 映像のタップで操作が出て、暗い幕のタップで隠れる。どちらのタップでも再生は止まらない。
// 幕が pointerup で消えると、続く click が下の <video> に落ちて再生 / 一時停止してしまう。
await phone.locator('video').evaluate((v) => {
  v.muted = true
  return v.play()
})
const phoneControls = phone.locator('[data-testid="player-controls"]')
await waitOpacity(phoneControls, '0')
const phoneControlsOpacity = () =>
  phone.locator('[data-testid="player-controls"]').evaluate((el) => getComputedStyle(el).opacity)
const hiddenWhilePlaying = await phoneControlsOpacity()
// 左上（CC・歯車・中央のボタンが無いところ）を叩く。
const frameBox = await phone.locator('[data-testid="recording-player-frame"]').boundingBox()
const emptySpot = { x: frameBox.x + 30, y: frameBox.y + 30 }
await phone.touchscreen.tap(emptySpot.x, emptySpot.y)
await phone.waitForTimeout(400)
const afterVideoTap = {
  opacity: await phoneControlsOpacity(),
  paused: await phone.locator('video').evaluate((v) => v.paused),
}
await phone.touchscreen.tap(emptySpot.x, emptySpot.y)
await phone.waitForTimeout(400)
const afterScrimTap = {
  opacity: await phoneControlsOpacity(),
  paused: await phone.locator('video').evaluate((v) => v.paused),
}
await phone.locator('video').evaluate((v) => v.pause())
if (hiddenWhilePlaying !== '0') {
  ng.push(`⑧ 前提: 再生中に操作が隠れていない（opacity=${hiddenWhilePlaying}）`)
} else {
  if (afterVideoTap.opacity !== '1' || afterVideoTap.paused) {
    ng.push(`⑧ 再生中に映像をタップしても操作が出ないか、再生が止まった（${JSON.stringify(afterVideoTap)}）`)
  }
  if (afterScrimTap.opacity !== '0' || afterScrimTap.paused) {
    ng.push(`⑧ 再生中に暗い幕をタップしても操作が隠れないか、再生が止まった（${JSON.stringify(afterScrimTap)}）`)
  }
}
// 歯車 → 画面の下からモーダルのシート。背後を暗くし、シートは下半分に収まる。
await tapVisible('button[aria-label="再生設定"]')
const sheet = await phone.evaluate(() => {
  const menu = document.querySelector('[data-testid="playback-settings"]')
  if (!menu) return null
  const scrim = document.querySelector('[data-testid="playback-settings-scrim"]')
  const r = menu.getBoundingClientRect()
  const s = scrim?.getBoundingClientRect()
  const items = Array.from(menu.querySelectorAll('[role^="menuitem"]')).filter((el) => el.getClientRects().length > 0)
  return {
    top: r.top,
    bottom: r.bottom,
    left: r.left,
    right: r.right,
    innerHeight: window.innerHeight,
    innerWidth: window.innerWidth,
    formControls: menu.querySelectorAll('select, input, a[download]').length,
    volume: menu.querySelectorAll('[aria-label="音量"], [aria-label="ミュート"], [aria-label="ミュート解除"]').length,
    items: items
      .slice()
      .sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top)
      .map((el) => (el.getAttribute('aria-label') ?? el.textContent?.trim() ?? '').slice(0, 20)),
    scrimCovers: Boolean(s && s.top <= 0 && s.bottom >= window.innerHeight && s.width >= window.innerWidth),
    scrimBackground: scrim ? rgbaOf(getComputedStyle(scrim).backgroundColor) : null,
  }
})
if (sheet === null) {
  ng.push('⑧ 歯車を押しても設定が開かない')
} else {
  if (Math.abs(sheet.bottom - sheet.innerHeight) > 2 || sheet.left > 1 || sheet.right < sheet.innerWidth - 1) {
    ng.push(`⑧ 設定が画面の下端に幅いっぱいのシートで開かない（${JSON.stringify(sheet)}）`)
  }
  if (sheet.top < sheet.innerHeight / 2 - 2) {
    ng.push(`⑧ シートが画面の下半分に収まっていない（top=${sheet.top} / ${sheet.innerHeight}）`)
  }
  if (!sheet.scrimCovers || !sheet.scrimBackground || sheet.scrimBackground[0] > 40 || sheet.scrimBackground[3] < 0.1) {
    ng.push(`⑧ シートの背後が暗くならない（scrim=${sheet.scrimBackground} covers=${sheet.scrimCovers}）`)
  }
  if (sheet.formControls !== 0) ng.push(`⑧ シートにプルダウン・チェックボックス等が ${sheet.formControls} 個ある`)
  if (sheet.volume !== 0) ng.push('⑧ シートにミュート / 音量がある')
  if (!/画質/.test(sheet.items[0] ?? '') || !sheet.items.some((name) => /ピクチャー/.test(name))) {
    ng.push(`⑧ シートの行が画質から始まり PiP を含む行リストでない（${JSON.stringify(sheet.items)}）`)
  }
  await tapVisible('[data-testid="playback-settings"] [role="menuitem"][aria-label="画質"]')
  const phoneQuality = await phone.evaluate(() =>
    Array.from(document.querySelectorAll('[data-testid="playback-settings"] [role="menuitemradio"]')).map(
      (el) => el.textContent?.trim() ?? '',
    ),
  )
  if (phoneQuality.length !== 2 || !phoneQuality.every((text) => /\d+(\.\d+)?\s?(B|KB|MB|GB)/.test(text))) {
    ng.push(`⑧ シートの画質の下の階層にサイズ付きの選択肢が出ない（${JSON.stringify(phoneQuality)}）`)
  }
}
// スマホのチャプター一覧も画面下からのシートで出る。背後の幕を叩くと設定のシートは閉じる。
await phone.touchscreen.tap(195, 40)
await phone.waitForTimeout(300)
if (await phone.locator('[data-testid="playback-settings"]').count()) ng.push('⑧ 背後の幕を叩いても設定のシートが閉じない')
await tapVisible('[data-testid="playback-chapter"]')
const phoneChapters = await phone.evaluate(() => {
  const list = document.querySelector('[data-testid="chapter-list"]')
  if (!list) return null
  const r = list.getBoundingClientRect()
  return { bottom: r.bottom, top: r.top, innerHeight: window.innerHeight, rows: list.querySelectorAll('[role^="menuitem"]').length }
})
if (!phoneChapters || Math.abs(phoneChapters.bottom - phoneChapters.innerHeight) > 2 || phoneChapters.top < phoneChapters.innerHeight / 2 - 2 || phoneChapters.rows === 0) {
  ng.push(`⑧ スマホでチャプター名を押しても画面下からのシートでチャプター一覧が出ない（${JSON.stringify(phoneChapters)}）`)
}
await phoneContext.close()

log('\n=== ⑨ md 未満の幅でもマウスで映像（操作の幕）を押すと再生 / 一時停止する ===')
await page.setViewportSize({ width: 600, height: 900 })
await page.waitForTimeout(300)
await video.evaluate((v) => v.pause())
const narrowFrame = await page.locator('[data-testid="recording-player-frame"]').boundingBox()
await page.mouse.click(narrowFrame.x + 30, narrowFrame.y + 30)
await page.waitForTimeout(400)
const narrowPaused = await video.evaluate((v) => v.paused)
await video.evaluate((v) => v.pause())
if (narrowPaused) ng.push('⑨ md 未満の幅でマウスで映像を押しても再生が始まらない')
await page.setViewportSize({ width: 1280, height: 900 })

log('\n=== #1019 編集モード: 入り口・<video> を作り直さず再生位置と再生状態を保つ ===')
const otherImagesBeforeEdit = otherImageRequests.length
await page.setViewportSize({ width: 1280, height: 800 })
// 通常速度を 1.5x にしてから編集へ入り、編集用 2x と保存先が分かれていることも見る。
await video.evaluate((v) => {
  v.defaultPlaybackRate = 1.5
  v.playbackRate = 1.5
})
await page.waitForFunction(() => localStorage.getItem('rokuban:playback-rate') === '1.5', undefined, { timeout: 3000 })
await seek(51.5)
await video.evaluate((v) => {
  v.muted = true
  window.__editVideo = v
  return v.play()
})
await page.waitForTimeout(300)
await page.getByRole('button', { name: '再生設定' }).click()
const enterEdit = page.getByRole('menuitem', { name: 'チャプターを直す', exact: true })
let editModeAvailable = (await enterEdit.count()) === 1
if (!editModeAvailable) {
  ng.push('#1019: 設定メニューに「チャプターを直す」が無い')
} else {
  await enterEdit.click()
  await page.waitForSelector('[data-testid="chapter-edit-layout"]', { timeout: 5000 })
}
const afterEnter = await page.evaluate(() => {
  const v = document.querySelector('video')
  return { same: v === window.__editVideo, time: v?.currentTime ?? -1, paused: v?.paused ?? true }
})
log(`  入った直後: ${JSON.stringify(afterEnter)}`)
if (!afterEnter.same) ng.push('#1019: 編集モードに入ると <video> が作り直される')
if (afterEnter.time < 51.5) ng.push(`#1019: 編集モードに入ると再生位置が戻る（currentTime=${afterEnter.time}）`)
if (afterEnter.paused) ng.push('#1019: 編集モードに入ると再生が止まる')
await video.evaluate((v) => v.pause())
log('\n=== #1123 編集速度: 2x 再生、通常速度の保護、400px 幅 ===')
const editRateButton = page.getByTestId('chapter-edit-playback-rate')
for (let index = 0; index < 7 && (await editRateButton.textContent())?.trim() !== '2x'; index += 1) {
  await editRateButton.click()
}
const editRate = await video.evaluate((v) => v.playbackRate)
await page.waitForFunction(
  () => localStorage.getItem('rokuban:chapter-edit-playback-rate') === '2',
  undefined,
  { timeout: 3000 },
)
const ratesWhileEditing = await page.evaluate(() => ({
  normal: localStorage.getItem('rokuban:playback-rate'),
  editing: localStorage.getItem('rokuban:chapter-edit-playback-rate'),
}))
if (editRate !== 2) ng.push(`#1123: 編集帯の速度操作で video が 2x にならない（${editRate}x）`)
if (ratesWhileEditing.normal !== '1.5' || ratesWhileEditing.editing !== '2') {
  ng.push(`#1123: 編集中の速度保存先が分離されていない（${JSON.stringify(ratesWhileEditing)}）`)
}
await seek(15)
// timeupdate の連続した進行サンプル間だけを積算する。開始待ち・停止・seek は除く。
const editRateProgress = await video.evaluate(async (v) => {
  const measurement = new Promise((resolve) => {
    let previous
    let elapsed = 0
    let progress = 0
    const reset = () => { previous = undefined }
    const finish = (timedOut) => {
      clearTimeout(timer)
      v.removeEventListener('timeupdate', sample)
      for (const event of ['waiting', 'seeking', 'pause']) v.removeEventListener(event, reset)
      resolve({ ratio: progress / elapsed, elapsed, progress, timedOut })
      v.pause()
    }
    const sample = () => {
      const now = { wall: performance.now() / 1000, media: v.currentTime }
      if (v.seeking || v.paused) { reset(); return }
      if (previous && now.media > previous.media) {
        elapsed += now.wall - previous.wall
        progress += now.media - previous.media
      }
      previous = now
      if (elapsed >= 1.2) finish(false)
    }
    const timer = setTimeout(() => finish(true), 30000)
    v.addEventListener('timeupdate', sample)
    for (const event of ['waiting', 'seeking', 'pause']) v.addEventListener(event, reset)
  })
  v.muted = true
  await v.play()
  return measurement
})
// 期待 2.0 に ±20% の余裕。1x を除外しつつサンプル通知時刻の揺れを許容する。
// ローカル Chromium: 通常 3 回と CPU 4 倍スロットリング 2 回で比 1.99996〜2.00033（elapsed 1.328 秒）。
// 再生速度を 1.5 倍にする変異は比 1.5002 で NG。
if (editRateProgress.timedOut || editRateProgress.ratio < 1.6 || editRateProgress.ratio > 2.4) {
  ng.push(`#1123: 編集中の 2x で再生位置が 2 倍に進まない（30 秒以内に進行区間 1.2 秒を測定: ${JSON.stringify(editRateProgress)}）`)
}
await seek(51.5)
const editHeader = page.locator('header h1').last()
const resetButton = page.getByRole('button', { name: '自動に戻す', exact: true })
const initialHeader = await editHeader.textContent()
if (!initialHeader?.includes('チャプターを直す') || !initialHeader.includes('チャプター確認用') || !initialHeader.includes('自動検出（未確認）')) {
  ng.push(`#1019: 編集ヘッダーに編集名/番組名/未確認状態が無い（${initialHeader}）`)
}
if (!(await page.getByRole('button', { name: '編集をやめる' }).isVisible())) {
  ng.push('#1019 desktop: roughにある編集用の戻る矢印がない')
}

/** shot は E2E_SHOT_DIR があるときだけ、いまの画面を保存する。 */
async function shot(name) {
  const dir = process.env.E2E_SHOT_DIR
  if (!dir) return
  mkdirSync(dir, { recursive: true })
  await page.screenshot({ path: path.join(dir, `${name}.png`) })
}

/** shotBoth は同じ状態をデスクトップ (1280x800) とスマホ (400x800) の両方で保存する。 */
async function shotBoth(name) {
  if (!process.env.E2E_SHOT_DIR) return
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.waitForTimeout(150)
  await shot(`${name}-desktop`)
  await page.setViewportSize({ width: 400, height: 800 })
  await page.waitForTimeout(150)
  await shot(`${name}-phone`)
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.waitForTimeout(150)
}

/**
 * readPixels は PNG (base64) を別ページの canvas に描いて、指定点の画素を返す。
 * **ブラウザが実際に描いた画素を読む**（DOM の矩形ではなく画像の中身を見る）。
 */
const auxPage = await context.newPage()
async function readPixels(png, points) {
  return auxPage.evaluate(
    async ({ b64, points }) => {
      const img = new Image()
      img.src = `data:image/png;base64,${b64}`
      await img.decode()
      const canvas = document.createElement('canvas')
      canvas.width = img.width
      canvas.height = img.height
      const ctx = canvas.getContext('2d')
      ctx.drawImage(img, 0, 0)
      return points.map(([x, y]) => Array.from(ctx.getImageData(x, y, 1, 1).data.slice(0, 3)))
    },
    { b64: png.toString('base64'), points },
  )
}

// clip の小数座標の丸めと帯の縁のアンチエイリアスを見込み、画素と帯の矩形を各辺で 1px 広げる。
const TILE_PIXEL_OVERLAP_PADDING = 1

/**
 * checkTilePixels は表示中の各マスの四隅寄りの画素が、その時刻のタイルの色か
 * を見る。時刻→x だけでは「そのマスにどのフレームが出ているか」は分からない。
 */
async function checkTilePixels(label) {
  const { trackBox, cells, reviewBands } = await page.evaluate(() => {
    const track = document.querySelector('[data-testid="chapter-filmstrip-track"]')
    const cells = Array.from(track?.querySelectorAll('[data-testid="chapter-filmstrip-tile"]') ?? [], (el) => {
      const r = el.getBoundingClientRect()
      return { seconds: Number(el.getAttribute('data-time-seconds')), x: r.x, y: r.y, width: r.width, height: r.height }
    })
    const reviewBands = Array.from(track?.querySelectorAll('[data-testid="chapter-review-candidate"]') ?? [],
      (el) => el.getBoundingClientRect().toJSON(),
    ).filter(({ width, height }) => width > 0 && height > 0)
    return { trackBox: track?.getBoundingClientRect().toJSON(), cells, reviewBands }
  })
  if (!trackBox || cells.length === 0) {
    ng.push(`${label}: タイルのマスが取れない`)
    return
  }
  const png = await page.screenshot({ clip: { x: trackBox.x, y: trackBox.y, width: trackBox.width, height: trackBox.height } })
  let checked = 0
  let readPoints = 0
  let expectedPoints = 0
  let excludedPoints = 0
  for (const cell of cells) {
    // 切る区間（CM）のマスは橙の幕が重なって画素が混ざる。幕のないマスで見る。
    const covered = cell.seconds >= CM_SPAN.startMs / 1000 && cell.seconds < CM_SPAN.endMs / 1000
    // 四隅を読むので、帯に全体が入っているマスだけを見る。
    const inside = cell.x >= trackBox.x - 0.5 && cell.x + cell.width <= trackBox.x + trackBox.width + 0.5
    if (!inside || cell.seconds >= 120 || covered) continue
    // 1 枚が収まっている: マスの縦横比は 16:9。
    if (Math.abs(cell.width / cell.height - 16 / 9) > 0.05) {
      ng.push(`${label}: ${cell.seconds}秒のマスが 16:9 でない（${cell.width.toFixed(1)}x${cell.height.toFixed(1)}）`)
    }
    expectedPoints += 4
    // 四隅寄り（横・縦とも 20% / 80%）の 4 点。象限ごとに青が違うので、タイル全体が縮んで入っているかが分かる。
    const points = []
    const corners = []
    for (const fy of [0.2, 0.8]) {
      for (const fx of [0.2, 0.8]) {
        const x = Math.round(cell.x + cell.width * fx - trackBox.x)
        const y = Math.round(cell.y + cell.height * fy - trackBox.y)
        // スクリーンショットで読む画素の左上を、帯と同じビューポート座標に戻す。
        const viewportX = trackBox.x + x
        const viewportY = trackBox.y + y
        const pixelLeft = viewportX - TILE_PIXEL_OVERLAP_PADDING
        const pixelRight = viewportX + 1 + TILE_PIXEL_OVERLAP_PADDING
        const pixelTop = viewportY - TILE_PIXEL_OVERLAP_PADDING
        const pixelBottom = viewportY + 1 + TILE_PIXEL_OVERLAP_PADDING
        if (reviewBands.some(({ left, right, top, bottom }) =>
          pixelLeft < right + TILE_PIXEL_OVERLAP_PADDING && pixelRight > left - TILE_PIXEL_OVERLAP_PADDING &&
          pixelTop < bottom + TILE_PIXEL_OVERLAP_PADDING && pixelBottom > top - TILE_PIXEL_OVERLAP_PADDING,
        )) {
          excludedPoints += 1
          continue
        }
        points.push([x, y])
        corners.push((fy === 0.8 ? 2 : 0) + (fx === 0.8 ? 1 : 0))
      }
    }
    if (points.length === 0) continue
    const pixels = await readPixels(png, points)
    readPoints += pixels.length
    const [wantR, wantG] = tileColor(cell.seconds)
    for (const [i, px] of pixels.entries()) {
      const corner = corners[i]
      const want = [wantR, wantG, QUAD_BLUE[corner]]
      if (px.some((value, channel) => Math.abs(value - want[channel]) > 14)) {
        ng.push(`${label}: ${cell.seconds}秒のマスの画素が違う（隅${corner} 実際 rgb(${px}) / 期待 rgb(${want})）`)
        break
      }
    }
    checked += 1
  }
  log(`  ${label}: ${checked} マスの ${readPoints} 点を確認（要確認候補の帯による除外 ${excludedPoints} 点）`)
  if (checked < 3) ng.push(`${label}: 画素を確認できたマスが ${checked} 個しかない`)
  if (reviewBands.length === 0 && readPoints !== expectedPoints) {
    ng.push(`${label}: 帯が無い状態で ${expectedPoints} 点のうち ${readPoints} 点しか読めない`)
  }
}

async function editLayoutMetrics(viewport) {
  await page.setViewportSize(viewport)
  await page.waitForTimeout(200)
  return page.evaluate(() => {
    const box = (selector) => {
      const element = document.querySelector(selector)
      if (!element) return null
      const rect = element.getBoundingClientRect()
      return { x: rect.x, y: rect.y, width: rect.width, height: rect.height, bottom: rect.bottom }
    }
    const list = document.querySelector('[data-testid="chapter-span-list"]')
    const nav = document.querySelector('[data-testid="bottom-nav"]')
    const navRect = nav && getComputedStyle(nav).display !== 'none' ? nav.getBoundingClientRect() : null
    return {
      viewport: { width: window.innerWidth, height: window.innerHeight },
      body: box('[data-testid="recording-detail-body"]'),
      editing: box('[data-testid="chapter-edit-layout"]'),
      player: box('[data-testid="chapter-edit-player"]'),
      spans: box('[data-testid="chapter-span-list"]'),
      strip: box('[data-testid="chapter-filmstrip"]'),
      tuning: box('[data-testid="chapter-tuning-controls"]'),
      editBar: box('[data-testid="chapter-edit-playback-controls"]'),
      editModeButtonsOneLine: (() => {
        const buttons = document.querySelectorAll('[data-testid="chapter-edit-playback-modes"] button')
        const bounds = Array.from(buttons, (button) => button.getBoundingClientRect())
        return bounds.length === 6 && bounds.every((rect) =>
          rect.width > 0 && rect.height > 0 && Math.abs(rect.top - bounds[0].top) < 1 &&
          Math.abs(rect.bottom - bounds[0].bottom) < 1 && rect.left >= 0 && rect.right <= window.innerWidth)
      })(),
      editBarOverflow: (() => {
        const bar = document.querySelector('[data-testid="chapter-edit-playback-controls"]')
        if (!bar) return true
        const bounds = bar.getBoundingClientRect()
        return Array.from(bar.querySelectorAll('button, [data-testid="chapter-edit-playhead"]')).filter((el) => el.getBoundingClientRect().width > 0).some((child) => {
          const rect = child.getBoundingClientRect()
          return rect.left < bounds.left - 0.5 || rect.right > bounds.right + 0.5
        })
      })(),
      // 帯の中の要素（再生・時刻・前後の境界・3 つの再生型・速度）同士が重ならない。
      editBarOverlaps: (() => {
        const bar = document.querySelector('[data-testid="chapter-edit-playback-controls"]')
        if (!bar) return ['帯が無い']
        const items = Array.from(bar.querySelectorAll('button, [data-testid="chapter-edit-playhead"]'))
          .map((el) => ({ name: el.getAttribute('aria-label') ?? el.textContent?.trim() ?? '', rect: el.getBoundingClientRect() }))
          .filter((item) => item.rect.width > 0)
        const out = []
        for (let i = 0; i < items.length; i += 1) {
          for (let j = i + 1; j < items.length; j += 1) {
            const a = items[i].rect
            const b = items[j].rect
            if (a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1) out.push(`${items[i].name} と ${items[j].name}`)
          }
        }
        return out
      })(),
      navTop: navRect ? navRect.top : null,
      documentOverflow: document.documentElement.scrollHeight - window.innerHeight,
      listOverflowY: list ? getComputedStyle(list).overflowY : null,
      listClientHeight: list?.clientHeight ?? 0,
      listScrollHeight: list?.scrollHeight ?? 0,
    }
  })
}

for (const viewport of [{ width: 1280, height: 800 }, { width: 400, height: 800 }, { width: 400, height: 667 }]) {
  const phone = viewport.width <= 400
  const metrics = await editLayoutMetrics(viewport)
  log(`  ${viewport.width}×${viewport.height}: ${JSON.stringify(metrics)}`)
  if (!metrics.editing || !metrics.player || !metrics.spans || !metrics.strip || !metrics.tuning) {
    ng.push(`#1019 ${viewport.width}px: player・区間一覧・filmstrip・境界調整を同じ編集画面に出していない`)
  } else {
    const floor = metrics.navTop ?? viewport.height
    for (const [name, rect] of [['player', metrics.player], ['spans', metrics.spans], ['strip', metrics.strip], ['tuning', metrics.tuning]]) {
      if (rect.y < 0 || rect.bottom > floor + 0.5) {
        ng.push(`#1019 ${viewport.width}x${viewport.height}: ${name} が最初の画面（下部ナビの上端 ${floor}）に収まらない（bottom=${rect.bottom}）`)
      }
    }
    if (!phone) {
      if (!(metrics.player.x < metrics.spans.x && metrics.strip.width > metrics.spans.width)) {
        ng.push(`#1019 desktop: player左・区間一覧右・全幅filmstripの配置がroughと異なる（${JSON.stringify(metrics)}）`)
      }
      if (metrics.strip.y - metrics.player.bottom > 40) {
        ng.push(`#1019 desktop: プレイヤーの下に ${(metrics.strip.y - metrics.player.bottom).toFixed(0)}px の空きがある`)
      }
    } else {
      if (metrics.editBarOverlaps.length > 0) {
        ng.push(`#1123: 編集帯の要素が ${viewport.width}px 幅で重なる（${metrics.editBarOverlaps.join(', ')}）`)
      }
      if (!metrics.editBar || metrics.editBarOverflow) {
        ng.push(`#1123: 編集帯の要素が ${viewport.width}px 幅に収まらない（${JSON.stringify(metrics.editBar)} overflow=${metrics.editBarOverflow}）`)
      }
      if (!metrics.editModeButtonsOneLine) {
        ng.push(`⑱ 前後の境界、3 つの再生型と速度が ${viewport.width}px 幅で同じ行に収まらない`)
      }
      if (!(metrics.player.y < metrics.strip.y && metrics.strip.y < metrics.tuning.y && metrics.tuning.y < metrics.spans.y)) {
        ng.push(`#1019 mobile: player→filmstrip→tuning→区間一覧の順がroughと異なる（${JSON.stringify(metrics)}）`)
      }
      if (metrics.listOverflowY !== 'auto' && metrics.listOverflowY !== 'scroll') {
        ng.push('#1019 mobile: 区間一覧以外を固定し、一覧だけスクロールできる構造になっていない')
      }
      if (metrics.documentOverflow > 1) {
        ng.push(`#1019 ${viewport.width}x${viewport.height}: ページ自体が ${metrics.documentOverflow}px スクロールできる（一覧だけがスクロールするはず）`)
      }
      if (metrics.tuning.height > 56) {
        ng.push(`#1019 mobile: 調整欄が 1 行に収まらない（height=${metrics.tuning.height}）`)
      }
      if (await resetButton.isVisible()) ng.push('#1019 mobile: 自動に戻すが編集ヘッダーに出ている')
      // 一覧の末尾まで送ると、最後の要素（「ここから区間を足す」）が下部ナビの上に出る。
      const listEnd = await page.evaluate(() => {
        const list = document.querySelector('[data-testid="chapter-span-list"]')
        list.scrollTop = list.scrollHeight
        const add = Array.from(list.querySelectorAll('button')).find((b) => b.textContent?.includes('ここから区間を足す'))
        const nav = document.querySelector('[data-testid="bottom-nav"]')
        return {
          addBottom: add?.getBoundingClientRect().bottom ?? null,
          addTop: add?.getBoundingClientRect().top ?? null,
          navTop: nav?.getBoundingClientRect().top ?? null,
          listBottom: list.getBoundingClientRect().bottom,
        }
      })
      if (listEnd.addBottom === null || listEnd.navTop === null || listEnd.addBottom > listEnd.navTop - 2) {
        ng.push(`#1019 ${viewport.width}x${viewport.height}: 一覧の末尾が下部ナビに隠れる（${JSON.stringify(listEnd)}）`)
      }
      if (viewport.height === 800) {
        await shot('list-end-phone')
        await page.evaluate(() => {
          document.querySelector('[data-testid="chapter-span-list"]').scrollTop = 0
        })
      }
    }
  }
  if (!phone) {
    const initialRange = await page.locator('[data-testid="chapter-filmstrip-track"]').evaluate((el) => ({
      start: Number(el.dataset.visibleStartSeconds),
      end: Number(el.dataset.visibleEndSeconds),
    }))
    if (initialRange.start > 51.5 || initialRange.end < 51.5) {
      ng.push(`#1019 desktop: ストリップの初期範囲が入る前の位置 51.5 秒を含まない（${JSON.stringify(initialRange)}）`)
    }
  } else if (viewport.height === 800) {
    // 400px では範囲が動画より短くなる。入る前の位置 (51.5 秒) の周りで開く。
    const initialRange = await page.locator('[data-testid="chapter-filmstrip-track"]').evaluate((el) => ({
      start: Number(el.dataset.visibleStartSeconds),
      end: Number(el.dataset.visibleEndSeconds),
    }))
    const center = (initialRange.start + initialRange.end) / 2
    if (Math.abs(center - 51.5) > 6 || initialRange.end - initialRange.start > 100) {
      ng.push(`#1019 mobile: ストリップの初期範囲が入る前の位置の周りでない（${JSON.stringify(initialRange)}）`)
    }
    log(`  400px の初期範囲: ${JSON.stringify(initialRange)}`)
  }
  if (viewport.height === 800) {
    await checkTilePixels(`#1019 タイルの画素 ${viewport.width}px`)
    await shot(`entered-${phone ? 'phone' : 'desktop'}`)
  }
}

log('\n=== 編集モード: 本文幅が通常表示の映像高さ上限で絞られない ===')
// 上限 (100dvh - 18rem) * 16/9 は映像が本文全幅を占める通常表示の式。編集中は映像の横に区間一覧があるので掛けない。
{
  const metrics720 = await editLayoutMetrics({ width: 1280, height: 720 })
  const cap = ((720 - 288) * 16) / 9
  log(`  1280×720 本文幅=${metrics720.body?.width} 上限=${cap}`)
  if (metrics720.body === null || !(metrics720.body.width > cap + 1)) {
    ng.push(`編集モード 1280×720: 本文幅が通常表示の上限 ${cap}px で絞られている（body=${metrics720.body?.width}）`)
  }
  await page.setViewportSize({ width: 1280, height: 800 })
}

log('\n=== #1019 zoom limit: 1 マスがタイルの実画素幅 160px を超えて引き伸ばされない ===')
await page.setViewportSize({ width: 1280, height: 800 })
const zoomIn = page.getByRole('button', { name: 'フィルムストリップを拡大' })
for (let index = 0; index < 12 && (await zoomIn.isEnabled()); index += 1) await zoomIn.click()
const maxZoom = await page.evaluate(() => {
  const track = document.querySelector('[data-testid="chapter-filmstrip-track"]')
  const tile = document.querySelector('[data-testid="chapter-filmstrip-tile"]')
  return {
    trackWidth: track.getBoundingClientRect().width,
    cellWidth: tile.getBoundingClientRect().width,
    cellHeight: tile.getBoundingClientRect().height,
    range: Number(track.dataset.visibleEndSeconds) - Number(track.dataset.visibleStartSeconds),
  }
})
log(`  最大拡大: ${JSON.stringify(maxZoom)}`)
if (!(await zoomIn.isDisabled())) ng.push('#1019: 拡大の上限で「＋」が無効にならない')
if (Math.abs(maxZoom.cellWidth - 160) > 1.5) {
  ng.push(`#1019: 最大拡大で 1 マスの幅が実画素幅 160px でない（${maxZoom.cellWidth.toFixed(1)}px）`)
}
await checkTilePixels('#1019 最大拡大のタイルの画素')
await shotBoth('max-zoom')
await page.getByRole('button', { name: '全体', exact: true }).click()

log('\n=== #1019 編集中の自動スキップ抑止 ===')
await page.setViewportSize({ width: 1280, height: 800 })
await seek(28)
const editPlayback = await playUntil(32, '#1019 編集中')
if (editPlayback >= 40) {
  ng.push(`#1019: 編集画面の再生で自動スキップが抑止されない（${editPlayback.toFixed(1)}秒）`)
}

log('\n=== #1019 filmstrip: timestamp → x ===')
const tilePosition = await page.evaluate(() => {
  const strip = document.querySelector('[data-testid="chapter-filmstrip-track"]')
  const tile = document.querySelector('[data-testid="chapter-filmstrip-tile"][data-time-seconds="30"]')
  if (!strip || !tile) return null
  const s = strip.getBoundingClientRect()
  const t = tile.getBoundingClientRect()
  const duration = Number(strip.getAttribute('data-duration-seconds'))
  const start = Number(strip.getAttribute('data-visible-start-seconds'))
  const end = Number(strip.getAttribute('data-visible-end-seconds'))
  return {
    actualX: t.left,
    expectedX: s.left + ((30 - start) / (end - start)) * s.width,
    duration,
    start,
    end,
  }
})
log(`  30秒 tile: ${JSON.stringify(tilePosition)}`)
await checkTilePixels('#1019 全体表示のタイルの画素')
// 同じ表示範囲で候補の帯を消し、対象マスの 4 点すべてを読めることも判定する。
const hiddenReviewBands = await page.addStyleTag({
  content: '[data-testid="chapter-filmstrip-track"] [data-testid="chapter-review-candidate"] { display: none !important; }',
})
try {
  await checkTilePixels('#1019 全体表示のタイルの画素（要確認候補の帯なし）')
} finally {
  await hiddenReviewBands.evaluate((style) => style.remove())
}
if (!tilePosition || Math.abs(tilePosition.actualX - tilePosition.expectedX) > 2) {
  ng.push(`#1019: 30秒tileのx位置が表示範囲の時刻→x計算と一致しない（${JSON.stringify(tilePosition)}）`)
}

log('\n=== ⑳ フィルムストリップのホバープレビュー ===')
{
  await page.setViewportSize({ width: 400, height: 800 })
  const track = page.getByTestId('chapter-filmstrip-track')
  const preview = page.getByTestId('chapter-filmstrip-preview')
  const image = preview.getByTestId('chapter-filmstrip-preview-image')
  await track.scrollIntoViewIfNeeded()
  const band = await track.evaluate((element) => {
    const { left, right, top, width, height } = element.getBoundingClientRect()
    return { left, right, top, width, height }
  })
  const y = Math.round(band.top + band.height / 2)
  // 直前に「全体」を選んだ 120 秒のフィクスチャ。両端と、区間内部の背景をホバーする。
  for (const { x, chapter } of [
    { x: Math.ceil(band.left) + 2, chapter: '本編' },
    { x: Math.round(band.left + band.width * 35 / 120), chapter: 'CM' },
    { x: Math.round(band.left + band.width * 65 / 120), chapter: 'OP' },
    { x: Math.floor(band.right) - 2, chapter: '本編' },
  ]) {
    await page.mouse.move(x, y)
    try {
      await preview.waitFor({ state: 'visible', timeout: 1000 })
    } catch {
      ng.push(`⑳ x=${x}: ホバープレビューが表示されない`)
      continue
    }
    try {
      const { width, height, left, right, bottom } = await preview.evaluate(async (el) => {
        // pointermove の連続イベントで予約した描画が済んでから測る。
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
        const rect = el.getBoundingClientRect()
        return { width: rect.width, height: rect.height, left: rect.left, right: rect.right, bottom: rect.bottom }
      }, undefined, { timeout: 1000 })
      if (width <= 0 || height <= 0 || left < 0 || right > 400 || bottom > band.top) {
        ng.push(`⑳ x=${x}: プレビューが画面の左右に収まらないか、帯に重なる（left=${left}, right=${right}, bottom=${bottom}, bandTop=${band.top}）`)
        continue
      }
    } catch (error) {
      ng.push(`⑳ x=${x}: プレビューの寸法を測れない（${error.message.split('\n')[0]}）`)
      continue
    }
    const seconds = Math.floor((x - band.left) / band.width * 120)
    const time = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
    try {
      const label = await preview.getByTestId('chapter-filmstrip-preview-label').textContent({ timeout: 1000 })
      if (label !== `${time} · ${chapter}`) ng.push(`⑳ x=${x}: 時刻・区間名が異なる（表示=${label}, 期待=${time} · ${chapter}）`)
    } catch (error) {
      ng.push(`⑳ x=${x}: 時刻・区間名を取得できない（${error.message.split('\n')[0]}）`)
      continue
    }
    try {
      const size = await image.evaluate((el) => ({ width: el.offsetWidth, height: el.offsetHeight }), undefined, { timeout: 1000 })
      if (size.width <= band.width / 12) ng.push(`⑳ x=${x}: プレビューのコマが帯のコマより大きくない（幅=${size.width}）`)
      const png = await image.screenshot({ timeout: 2000 })
      const [pixel] = await readPixels(png, [[Math.round(size.width * 0.25), Math.round(size.height * 0.25)]])
      const [r, g] = tileColor(seconds)
      if (pixel.some((value, channel) => Math.abs(value - [r, g, QUAD_BLUE[0]][channel]) > 14)) {
        ng.push(`⑳ x=${x}: ${time} の拡大コマの画素が異なる（rgb(${pixel})）`)
      }
    } catch (error) {
      ng.push(`⑳ x=${x}: ${time} の拡大コマの寸法・画素を測れない（${error.message.split('\n')[0]}）`)
    }
  }
  const boundary = page.locator('[data-testid="chapter-filmstrip-boundary"][data-time-ms="30000"]')
  await boundary.hover({ force: true, timeout: 2000 })
  if (await boundary.getAttribute('aria-pressed') === 'true') {
    // 別の境界を選んでから押すことで、クリック前から選択済みの場合も遷移を測る。
    await page.locator('[data-testid="chapter-filmstrip-boundary"][data-time-ms="40000"]').click({ timeout: 2000 })
    await boundary.hover({ force: true, timeout: 2000 })
  }
  if (!(await preview.isVisible())) ng.push('⑳ 境界ボタン上でプレビューが表示されない')
  if (await safeClick(boundary, '境界ボタン', '⑳ プレビュー表示中に境界を押せない')) {
    if (await boundary.getAttribute('aria-pressed') !== 'true') ng.push('⑳ プレビュー表示中に境界を選択できない')
  }
  await page.mouse.move(Math.round(band.left + band.width / 2), y)
  if (!(await preview.isVisible())) ng.push('⑳ 境界を選んだ後にプレビューが再表示されない')
  await page.mouse.move(0, y)
  if (await preview.isVisible()) ng.push('⑳ 帯の外へ移動してもプレビューが消えない')
}

log('\n=== ㉑ 要確認の帯の位置・色と N による移動 ===')
{
  await page.setViewportSize({ width: 1280, height: 800 })
  const candidates = CHAPTER_REVIEW.candidates
  const colorsByBand = []
  for (const bandId of ['chapter-filmstrip-overview', 'chapter-filmstrip-track']) {
    const band = page.getByTestId(bandId)
    await band.getByTestId('chapter-review-candidate').last().waitFor({ state: 'attached', timeout: 3000 }).catch(() => {})
    const geometry = await band.evaluate((element, expected) => {
      const band = element.getBoundingClientRect()
      const canvas = document.createElement('canvas')
      canvas.width = canvas.height = 1
      const ctx = canvas.getContext('2d')
      return expected.map(({ kind, startMs, endMs }) => {
        const marks = element.querySelectorAll(`[data-testid="chapter-review-candidate"][data-kind="${kind}"]`)
        const mark = marks[0]
        const rect = mark?.getBoundingClientRect()
        const style = mark && getComputedStyle(mark)
        ctx.clearRect(0, 0, 1, 1)
        if (style) {
          ctx.fillStyle = style.backgroundColor
          ctx.fillRect(0, 0, 1, 1)
        }
        return {
          kind,
          count: marks.length,
          positioned: !!rect && rect.height > 0 && rect.top >= band.top && rect.bottom <= band.bottom &&
            Math.abs(rect.left - (band.left + band.width * startMs / 120000)) < 1 &&
            Math.abs(rect.right - (band.left + band.width * endMs / 120000)) < 1,
          color: style?.backgroundColor,
          visible: style?.visibility === 'visible' && Number(style.opacity) > 0,
          top: rect?.top,
          bottom: rect?.bottom,
          point: rect && [
            Math.floor(rect.left - band.left + rect.width / 2),
            Math.floor(rect.top - band.top + rect.height / 2),
          ],
          rgba: Array.from(ctx.getImageData(0, 0, 1, 1).data),
        }
      })
    }, candidates)
    if (geometry.some(({ count, positioned, visible }) => count !== 1 || !positioned || !visible)) {
      ng.push(`㉑ ${bandId} で候補の帯が指定した区間に収まらない（${JSON.stringify(geometry)}）`)
    }
    if (geometry.some(({ top, bottom }) => !(bottom - top >= 3))) {
      ng.push(`㉑ ${bandId} で候補の帯が 3px 未満（${JSON.stringify(geometry)}）`)
    }
    const colors = geometry.map(({ color }) => color)
    if (geometry.some(({ rgba }) => rgba[3] !== 255) || new Set(colors).size !== candidates.length) {
      ng.push(`㉑ ${bandId} の候補の種類ごとの色が異ならない（${JSON.stringify(geometry)}）`)
    }
    // 計算済みの色だけでなく、他の帯や画像の上にその色が描かれているかも判定する。
    const sample = geometry.filter(({ positioned }) => positioned)
    const png = await band.screenshot({ scale: 'css' })
    const painted = await readPixels(png, sample.map(({ point }) => point))
    for (const [index, { kind, rgba }] of sample.entries()) {
      if (painted[index].some((channel, i) => Math.abs(channel - rgba[i]) > 12)) {
        ng.push(`㉑ ${bandId} の ${kind} が帯に描かれていない（画素=${painted[index]}、期待=${rgba}）`)
      }
    }
    const [logo, grid] = geometry
    if (!(logo.bottom <= grid.top || grid.bottom <= logo.top)) {
      ng.push(`㉑ ${bandId} で重なるロゴ候補と格子候補が互いの色を隠す（${JSON.stringify(geometry)}）`)
    }
    colorsByBand.push(colors)
  }
  if (colorsByBand[0].some((color, index) => color !== colorsByBand[1][index])) {
    ng.push('㉑ 同じ種類の候補の色が概観とフィルムストリップで異なる')
  }

  const resumeAt = await video.evaluate((v) => v.currentTime)
  for (const [from, expected] of [[32, 33.5], [70, 30.125], [null, 33.5]]) {
    // 最後の N はシークを挟まず、直前の N が戻した先頭候補の位置から押す。
    if (from !== null) await seek(from)
    await page.evaluate(() => document.activeElement?.blur())
    await page.keyboard.press('n')
    const reached = await page.waitForFunction((seconds) => {
      const v = document.querySelector('video')
      return v.paused && !v.seeking && Math.abs(v.currentTime - seconds) < 0.003
    }, expected, { timeout: 3000 }).then(() => true, () => false)
    if (!reached) {
      const actual = await video.evaluate((v) => v.currentTime)
      ng.push(`㉑ ${from ?? 30.125} 秒で N を押して ${expected} 秒に移らない（実際は ${actual} 秒）`)
    }
  }
  await seek(resumeAt)
}

function textFitsViewport(el) {
  const range = document.createRange()
  range.selectNodeContents(el)
  const rects = [...range.getClientRects()]
  return rects.length > 0 && rects.every(({ left, right, top, bottom, width, height }) =>
    width > 0 && height > 0 && left >= 0 && right <= innerWidth && top >= 0 && bottom <= innerHeight &&
    [left + 1, right - 1].every((x) => el.contains(document.elementFromPoint(x, (top + bottom) / 2))))
}

log('\n=== ㉒ 一覧が再生位置に追従してスクロールしても要確認の操作が見える ===')
{
  // 後ろの区間行を画面下に隠すだけの長さを、通常の編集レイアウトで作る。
  const reviewPage = await context.newPage()
  const spans = [...CHAPTERS.spans, ...[75, 85, 95, 105].map((start) => ({
    startMs: start * 1000,
    endMs: (start + 5) * 1000,
    label: '本編の目印',
    cut: false,
  }))]
  await installApiStubs(reviewPage, (request) => request.path === '/api/recordings/1/chapters'
    ? request.json({ ...CHAPTERS, spans })
    : apiHandler(request))
  await reviewPage.goto(URL_BASE + '/recordings/1', { waitUntil: 'domcontentloaded' })
  await reviewPage.getByRole('button', { name: '再生設定' }).click()
  await reviewPage.getByRole('menuitem', { name: 'チャプターを直す', exact: true }).click()

  const list = reviewPage.getByTestId('chapter-span-list')
  const reviewVideo = reviewPage.locator('video')
  const count = reviewPage.getByText('切りすぎ 2 件・見逃し 1 件', { exact: true })
  const next = reviewPage.getByRole('button', { name: '次の要確認', exact: true })
  for (const viewport of [{ width: 1280, height: 800 }, { width: 400, height: 667 }]) {
    const size = `${viewport.width}×${viewport.height}`
    await reviewPage.setViewportSize(viewport)
    try {
      await reviewPage.waitForFunction(() => document.querySelector('video')?.duration >= 110, undefined, { timeout: 5000 })
      await list.evaluate((el) => { el.scrollTop = 0 }, undefined, { timeout: 3000 })
      await reviewVideo.evaluate((v) => {
        v.pause()
        v.currentTime = 104
      }, undefined, { timeout: 3000 })
      await reviewPage.waitForFunction(() => {
        const v = document.querySelector('video')
        return v && !v.seeking && Math.abs(v.currentTime - 104) < 0.003
      }, undefined, { timeout: 5000 })
      await reviewVideo.evaluate((v) => {
        v.muted = true
        // 到達しなければ、後続のスクロール待ちが NG にする。
        void v.play().catch(() => {})
      }, undefined, { timeout: 3000 })
      await reviewPage.waitForFunction(() => {
        const list = document.querySelector('[data-testid="chapter-span-list"]')
        const last = list?.querySelector('[data-testid="chapter-span-row"]:last-child')
        return list?.scrollTop > 0 && last?.dataset.playing === 'true'
      }, undefined, { timeout: 5000 })
    } catch {
      ng.push(`㉒ ${size}: 一覧が再生位置に追従して末尾の行までスクロールしない`)
    }
    await reviewVideo.evaluate((v) => v.pause(), undefined, { timeout: 1000 }).catch(() => {})

    // 一覧の枠に切り取られる場合も、別の UI に覆われる場合も失敗させる。
    for (const [label, locator] of [['残件数', count], ['次の要確認', next]]) {
      const visible = await locator.evaluate((el) => {
        const { left, right, top, bottom, width, height } = el.getBoundingClientRect()
        if (width <= 0 || height <= 0 || left < 0 || top < 0 || right > innerWidth || bottom > innerHeight) return false
        return [[left + 1, top + height / 2], [right - 1, top + height / 2], [left + width / 2, top + 1], [left + width / 2, bottom - 1]]
          .every(([x, y]) => el.contains(document.elementFromPoint(x, y)))
      }, undefined, { timeout: 3000 }).catch(() => false)
      if (!visible) ng.push(`㉒ ${size}: ${label}が画面内に収まって見えていない`)
    }
  }

  log('\n=== ㉓ 概観のロゴ・自動検出・下書きの帯の位置と凡例 ===')
  await count.waitFor({ state: 'visible' })
  const expectedBands = [
    { id: 'chapter-overview-draft', spans: [CM_SPAN] },
    { id: 'chapter-overview-logo', spans: CHAPTER_REVIEW.logoRanges },
    { id: 'chapter-overview-auto', spans: CHAPTER_REVIEW.autoSpans.filter(({ cut }) => cut) },
  ]
  const viewports = [{ width: 1280, height: 800 }, { width: 400, height: 667 }]
  const draftHeightsWithoutMaterials = []
  const comparisonPage = await context.newPage()
  try {
    await installApiStubs(comparisonPage, (request) => {
      if (request.path === '/api/recordings/1/chapters') return request.json({ ...CHAPTERS, spans })
      if (request.path === '/api/recordings/1/chapter-review') return request.json(CHAPTER_REVIEW_WITHOUT_MATERIALS)
      return apiHandler(request)
    })
    await comparisonPage.goto(URL_BASE + '/recordings/1', { waitUntil: 'domcontentloaded' })
    await comparisonPage.getByRole('button', { name: '再生設定' }).click()
    await comparisonPage.getByRole('menuitem', { name: 'チャプターを直す', exact: true }).click()
    await comparisonPage.getByText('再検出するとロゴの区間が出ます', { exact: true }).waitFor({ state: 'visible' })
    for (const viewport of viewports) {
      await comparisonPage.setViewportSize(viewport)
      const draft = await comparisonPage.getByTestId('chapter-overview-draft').boundingBox({ timeout: 3000 })
      draftHeightsWithoutMaterials.push(draft?.height)
    }
  } finally {
    await comparisonPage.close()
  }
  for (const [index, viewport] of viewports.entries()) {
    await reviewPage.setViewportSize(viewport)
    const size = `${viewport.width}×${viewport.height}`
    const overview = reviewPage.getByTestId('chapter-filmstrip-overview')
    const durationMs = 1000 * Number(await reviewPage.getByTestId('chapter-filmstrip-track').getAttribute('data-duration-seconds'))
    const geometry = await overview.evaluate((el, { expectedBands, durationMs }) => {
      const axis = el.getBoundingClientRect()
      return expectedBands.map(({ id, spans }) => {
        const marks = [...el.querySelectorAll(`[data-testid="${id}"]`)]
        return {
          id,
          count: marks.length,
          positioned: marks.length === spans.length && marks.every((mark, i) => {
            const { startMs, endMs } = spans[i]
            const rect = mark.getBoundingClientRect()
            return rect.width > 0 && rect.height > 0 && rect.top >= axis.top && rect.bottom <= axis.bottom &&
              getComputedStyle(mark).visibility === 'visible' &&
              Math.abs(rect.left - (axis.left + axis.width * startMs / durationMs)) < 1 &&
              Math.abs(rect.right - (axis.left + axis.width * endMs / durationMs)) < 1
          }),
          rows: marks.map((mark) => {
            const { top, bottom, height } = mark.getBoundingClientRect()
            return { top, bottom, height }
          }),
        }
      })
    }, { expectedBands, durationMs })
    if (!(durationMs > 0) || geometry.some(({ positioned }) => !positioned)) {
      ng.push(`㉓ ${size}: 概観の帯が原本の時刻位置に合わない（${JSON.stringify(geometry)}）`)
    }
    const [draft, logo, auto] = geometry
    const draftHeightWithoutMaterials = draftHeightsWithoutMaterials[index]
    if (draftHeightWithoutMaterials !== 12 || draft.rows.some(({ height }) => height !== draftHeightWithoutMaterials)) {
      ng.push(`㉓ ${size}: 下書きの帯が材料の有無によらず 12px にならない（材料なし=${draftHeightWithoutMaterials}、材料あり=${JSON.stringify(draft.rows)}）`)
    }
    if ([logo, auto].some(({ rows }) => rows.some(({ height }) => height < 3))) {
      ng.push(`㉓ ${size}: ロゴまたは自動検出の帯が 3px 未満（${JSON.stringify(geometry)}）`)
    }
    if (geometry.slice(1).some(({ rows }, i) =>
      rows.some(({ top }) => geometry[i].rows.some(({ bottom }) => top < bottom)))) {
      ng.push(`㉓ ${size}: 概観の帯が下書き・ロゴ・自動検出の順に重ならずに並んでいない（${JSON.stringify(geometry)}）`)
    }

    const legendButton = reviewPage.getByRole('button', { name: '凡例', exact: true })
    try {
      await legendButton.click({ timeout: 1500 })
      for (const label of ['下書きの CM', 'ロゴが出ている区間', '最新の自動検出（「自動に戻す」の戻り先）']) {
        const visible = await reviewPage.getByText(label, { exact: true }).evaluate(textFitsViewport, undefined, { timeout: 1500 })
        if (!visible) ng.push(`㉓ ${size}: 凡例の「${label}」が見切れる`)
      }
    } catch (error) {
      ng.push(`㉓ ${size}: 凡例を表示できない（${error.message.split('\n')[0]}）`)
    } finally {
      await reviewPage.keyboard.press('Escape')
    }
  }
  await reviewPage.close()
}

log('\n=== ㉔ 材料が無いときの案内と再検出の配置 ===')
{
  const legacyPage = await context.newPage()
  try {
    await legacyPage.setViewportSize({ width: 400, height: 667 })
    await installApiStubs(legacyPage, (request) => {
      if (request.path === '/api/recordings/1/chapter-review') return request.json(CHAPTER_REVIEW_WITHOUT_MATERIALS)
      if (request.path === '/api/capabilities') return request.json({ live: false, cmDetect: true })
      return apiHandler(request)
    })
    await legacyPage.goto(URL_BASE + '/recordings/1', { waitUntil: 'domcontentloaded' })
    await legacyPage.getByRole('button', { name: '再生設定' }).click()
    await legacyPage.getByRole('menuitem', { name: 'チャプターを直す', exact: true }).click()
    const hint = legacyPage.getByText('再検出するとロゴの区間が出ます', { exact: true })
    const retry = legacyPage.getByRole('button', { name: '再検出', exact: true })
    await retry.click({ trial: true, timeout: 3000 })
    const [hintBox, retryBox] = await Promise.all([hint.boundingBox({ timeout: 3000 }), retry.boundingBox({ timeout: 3000 })])
    const visible = await hint.evaluate(textFitsViewport, undefined, { timeout: 3000 })
    if (!visible || !hintBox || !retryBox || hintBox.x + hintBox.width > retryBox.x ||
        Math.abs(hintBox.y + hintBox.height / 2 - retryBox.y - retryBox.height / 2) > 1) {
      ng.push('㉔ 400×667: 案内の全文と再検出ボタンが同じ操作行に収まらない')
    }
  } catch (error) {
    ng.push(`㉔ 400×667: 案内と再検出を確認できない（${error.message.split('\n')[0]}）`)
  } finally {
    await legacyPage.close()
  }
}

log('\n=== #1019 filmstrip: 境界選択・1 frame 調整・PUT ===')
await page.setViewportSize({ width: 1280, height: 800 })
if (await resetButton.isVisible() && await resetButton.isEnabled()) {
  ng.push('#1019: 自動検出結果のまま「自動に戻す」が有効になっている')
}
const targetBoundary = page.locator('[data-testid="chapter-filmstrip-boundary"][data-time-ms="30000"]')
if ((await targetBoundary.count()) !== 1) {
  ng.push('#1019: 30秒境界がfilmstripに無い')
} else {
  await targetBoundary.click()
  if ((await targetBoundary.getAttribute('aria-pressed')) !== 'true') {
    ng.push('#1019: filmstrip境界を押しても選択状態にならない')
  }
  await shotBoth('selected')
  const save = page.getByRole('button', { name: /^(保存|このまま確認)$/ })
  const track = page.locator('[data-testid="chapter-filmstrip-track"]')
  const trackBox = await track.boundingBox()
  const boundaryBox = await targetBoundary.boundingBox()
    if (!trackBox || !boundaryBox) {
      ng.push('#1019: coarse drag の境界/track矩形を取得できない')
    } else {
    const rangeStart = Number(await track.getAttribute('data-visible-start-seconds'))
    const rangeEnd = Number(await track.getAttribute('data-visible-end-seconds'))
    const deltaX = (4 / (rangeEnd - rangeStart)) * trackBox.width
    const cutRange = page.locator('[data-testid="chapter-filmstrip-cut-range"]').first()
    const cutRangeBefore = await cutRange.getAttribute('style')
    const originalCenterX = boundaryBox.x + boundaryBox.width / 2
    const centerY = boundaryBox.y + boundaryBox.height / 2
    await page.mouse.move(originalCenterX, centerY)
    await page.mouse.down()
    await page.mouse.move(originalCenterX + deltaX, centerY, { steps: 3 })
    const previewBoundary = await page.locator('[data-testid="chapter-filmstrip-boundary"][aria-pressed="true"]').getAttribute('data-time-ms')
    const previewCutRange = await cutRange.getAttribute('style')
    const previewStatus = await editHeader.textContent()
    if (Number(previewBoundary) <= 30_000 || previewStatus?.includes('未保存の変更があります')) {
      ng.push(`#1019: drag中にpreviewだけが動き、未releaseのdraft/保存は変わらない（preview=${previewBoundary}）`)
    }
    if (previewCutRange === cutRangeBefore) {
      ng.push('#1121: drag中の cut 区間がプレビュー形状へ更新されない')
    }
    await page.mouse.up()
    const movedBoundary = page.locator('[data-testid="chapter-filmstrip-boundary"][aria-pressed="true"]')
    const committedBoundary = await movedBoundary.getAttribute('data-time-ms')
    const committedCutRange = await page.locator('[data-testid="chapter-filmstrip-cut-range"]').first().getAttribute('style')
    if (committedBoundary !== previewBoundary) {
      ng.push(`#1019: pointer release がpreviewの境界を下書きへ commit しない（preview=${previewBoundary}, committed=${committedBoundary}）`)
    }
    if (committedCutRange !== previewCutRange) {
      ng.push(`#1121: drag中の cut 区間と離した後の形が違う（preview=${previewCutRange}, committed=${committedCutRange}）`)
    }
    const movedBox = await movedBoundary.boundingBox()
    const latestTrackBox = await track.boundingBox()
    if (!movedBox || !latestTrackBox) {
      ng.push('#1019: release後の境界位置を取得できない')
    } else {
      const movedCenterX = movedBox.x + movedBox.width / 2
      const currentRangeStart = Number(await track.getAttribute('data-visible-start-seconds'))
      const currentRangeEnd = Number(await track.getAttribute('data-visible-end-seconds'))
      const originalX = latestTrackBox.x + ((30 - currentRangeStart) / (currentRangeEnd - currentRangeStart)) * latestTrackBox.width
      await page.mouse.move(movedCenterX, movedBox.y + movedBox.height / 2)
      await page.mouse.down()
      await page.mouse.move(originalX, movedBox.y + movedBox.height / 2, { steps: 3 })
      const restorePreview = await page.locator('[data-testid="chapter-filmstrip-boundary"][aria-pressed="true"]').getAttribute('data-time-ms')
      await page.mouse.up()
      await page.waitForTimeout(100)
      const restoredBoundary = await page.locator('[data-testid="chapter-filmstrip-boundary"][aria-pressed="true"]').getAttribute('data-time-ms')
      const restoredStatus = await editHeader.textContent()
      log(`  drag ${previewBoundary} preview → ${committedBoundary} released → ${restorePreview} reverse preview → ${restoredBoundary} restored; dirty=${restoredStatus?.includes('未保存の変更があります')}`)
      if (restoredStatus?.includes('未保存の変更があります')) ng.push('#1019: coarse dragを元の境界に戻してもdirtyが解除されない')
    }
  }
  // #1121: 他の区間に重ねる。CM [30,40] の終端を OP [60,70] の内側 65 秒へ運ぶと、cut が優先して OP は [65,70] に削られる。
  // ドラッグ中のプレビューと離した後の cut 帯・境界の集合が一致することを判定する。
  {
    await page.getByRole('button', { name: '全体', exact: true }).click()
    const overlapShape = () => page.evaluate(() => ({
      cuts: [...document.querySelectorAll('[data-testid="chapter-filmstrip-cut-range"]')].map((el) => el.getAttribute('style')),
      times: [...document.querySelectorAll('[data-testid="chapter-filmstrip-boundary"]')].map((el) => el.getAttribute('data-time-ms')).sort(),
    }))
    const cmEnd = page.locator('[data-testid="chapter-filmstrip-boundary"][data-time-ms="40000"]')
    const overlapTrack = await track.boundingBox()
    const cmEndBox = await cmEnd.boundingBox()
    const start = Number(await track.getAttribute('data-visible-start-seconds'))
    const end = Number(await track.getAttribute('data-visible-end-seconds'))
    if (!overlapTrack || !cmEndBox || start > 40 || end < 70) {
      ng.push(`#1121: 重ねるドラッグの前提（40 秒境界・表示範囲 ${start}-${end}）が整わない`)
    } else {
      const y = cmEndBox.y + cmEndBox.height / 2
      await page.mouse.move(cmEndBox.x + cmEndBox.width / 2, y)
      await page.mouse.down()
      await page.mouse.move(overlapTrack.x + ((65 - start) / (end - start)) * overlapTrack.width, y, { steps: 5 })
      const overlapPreview = await overlapShape()
      await page.mouse.up()
      const overlapCommitted = await overlapShape()
      log(`  overlap drag: preview=${JSON.stringify(overlapPreview)} committed=${JSON.stringify(overlapCommitted)}`)
      if (JSON.stringify(overlapPreview) !== JSON.stringify(overlapCommitted)) {
        ng.push(`#1121: 重ねるドラッグ中の形と離した後の形が違う（preview=${JSON.stringify(overlapPreview)}, committed=${JSON.stringify(overlapCommitted)}）`)
      }
      const t = overlapCommitted.times.map(Number)
      if (overlapPreview.cuts.length !== 1 || !t.some((ms) => Math.abs(ms - 65_000) < 40) || t.includes(60_000) || t.includes(40_000)) {
        ng.push(`#1121: cut が OP を [65,70] へ削る形になっていない（${JSON.stringify(overlapCommitted)}）`)
      }
      await page.getByRole('button', { name: '元に戻す', exact: true }).click()
      const afterUndo = await overlapShape()
      if (!afterUndo.times.includes('40000') || !afterUndo.times.includes('60000')) {
        ng.push(`#1121: 重ねたドラッグを元に戻しても境界が戻らない（${JSON.stringify(afterUndo)}）`)
      }
    }
  }
  // 境界を動かす・元に戻すと映像が付いてくるので、元に戻した後の選択は再生位置に近い境界になる。
  // 重なりの検査後は 30 秒境界を選び直してから調整する。
  await targetBoundary.click()
  const nudge = page.getByRole('button', { name: '選択中の境界を 1 フレーム進める', exact: true })
  if ((await nudge.count()) !== 1) {
    ng.push('#1019: 選択境界ひとつだけの調整欄に +1 frame が無い')
  } else {
    await nudge.click()
    const selectedBoundary = page.locator('[data-testid="chapter-filmstrip-boundary"][aria-pressed="true"]')
    const adjusted = await selectedBoundary.getAttribute('data-time-ms')
  if (Number(adjusted) < 30_032 || Number(adjusted) > 30_034) {
    ng.push(`#1019: +1 frame が境界を約33ms動かさない（${adjusted}ms）`)
  }
  await page.waitForFunction(() => document.querySelector('header h1')?.textContent?.includes('未保存の変更があります'))
  // フレーム単位の調整が画面に出る（1 秒単位の表示では +1 フレームが見えない）。
  const shownBoundary = (await page.getByTestId('chapter-selected-boundary').textContent()) ?? ''
  const shownPlayhead = (await page.getByTestId('chapter-edit-playhead').textContent()) ?? ''
  if (!/^0:30\.03[2-4]$/.test(shownBoundary)) ng.push(`#1019: 選んだ境界の表示がミリ秒の 0:30.033 前後でない（${shownBoundary}）`)
  if (!/\d+:\d\d\.\d{3}/.test(shownPlayhead)) ng.push(`#1019: プレイヤーの時刻がミリ秒つきでない（${shownPlayhead}）`)
  await shotBoth('unsaved')
  // ← → は調整ボタンを押した後（フォーカスが境界ボタンにない）でも前後の境界へ移る。
  await nudge.focus()
  await page.keyboard.press('ArrowRight')
  const afterArrow = await page.locator('[data-testid="chapter-filmstrip-boundary"][aria-pressed="true"]').getAttribute('data-time-ms')
  if (afterArrow !== '40000') ng.push(`#1019: 調整ボタンにフォーカスがあると ← → で次の境界へ移らない（選択=${afterArrow}）`)
  await page.keyboard.press('ArrowLeft')
  const afterBack = await page.locator('[data-testid="chapter-filmstrip-boundary"][aria-pressed="true"]').getAttribute('data-time-ms')
  if (Number(afterBack) < 30_032 || Number(afterBack) > 30_034) ng.push(`#1019: ← で元の境界へ戻らない（選択=${afterBack}）`)
}
  if ((await save.count()) !== 1) {
    ng.push('#1019: 編集ヘッダーに保存が無い')
  } else {
    const response = page.waitForResponse((res) => res.url().includes('/chapter-edits') && res.request().method() === 'PUT')
    await save.click()
    await response
  }
  await page.waitForSelector('[data-testid="chapter-edit-layout"]', { state: 'detached', timeout: 5000 })
  const ratesAfterSave = await page.evaluate((v) => ({
    current: v.playbackRate,
    default: v.defaultPlaybackRate,
    normal: localStorage.getItem('rokuban:playback-rate'),
    editing: localStorage.getItem('rokuban:chapter-edit-playback-rate'),
  }), await video.elementHandle())
  if (ratesAfterSave.current !== 1.5 || ratesAfterSave.default !== 1.5 || ratesAfterSave.normal !== '1.5' || ratesAfterSave.editing !== '2') {
    ng.push(`#1123: 保存後に通常速度へ戻らない / 編集速度を保たない（${JSON.stringify(ratesAfterSave)}）`)
  }
  const submitted = chapterEditBodies.at(-1)
  if (!submitted || submitted.version !== 'auto:detected:1' || submitted.spans?.[0]?.startMs !== 30_033) {
    ng.push(`#1019: PUT本文にframe調整済み境界と元versionが無い（${JSON.stringify(submitted)}）`)
  }
}
// GET の回数は数えない。<img> と CSS の background-image が同じ URL の要求をまとめるかは
// Chromium のメモリキャッシュ次第で、Playwright 1.65.1 では 2 回目の GET がときどき出る。
// 設計が決めているのは「同じ格子画像を使い、別の画像は取りに行かない」までである
// （格子画像を使っていることは上のタイルの画素判定が見ている）。
const otherImagesInEdit = otherImageRequests.slice(otherImagesBeforeEdit)
if (otherImagesInEdit.length > 0) {
  ng.push(`#1019: 編集画面が seek-tile 以外の画像を取りに行った（${JSON.stringify(otherImagesInEdit)}）`)
}

log('\n=== #1019 dirty cancel: 確認中は編集を続けられ、破棄で戻る ===')
// Save は保存成功後に編集モードを閉じるので、ここからもう一度入る。
await page.getByRole('button', { name: '再生設定' }).click()
await page.getByRole('menuitem', { name: 'チャプターを直す', exact: true }).click()
await page.waitForSelector('[data-testid="chapter-edit-layout"]', { timeout: 5000 })
const resumedRate = await video.evaluate((v) => v.playbackRate)
if (resumedRate !== 2 || (await page.getByTestId('chapter-edit-playback-rate').textContent())?.trim() !== '2x') {
  ng.push(`#1123: 再編集時に保存した 2x が復元されない（${resumedRate}x）`)
}
const secondBoundary = page.locator('[data-testid="chapter-filmstrip-boundary"][data-time-ms="60000"]')
if ((await secondBoundary.count()) === 1) {
  await secondBoundary.click()
  const beforeUnloadPrevented = () =>
    page.evaluate(() => {
      const event = new Event('beforeunload', { cancelable: true })
      window.dispatchEvent(event)
      return event.defaultPrevented
    })
  if (await beforeUnloadPrevented()) ng.push('#1019: 下書きが無いのにリロード・タブを閉じる操作の確認(beforeunload)が登録されている')
  await page.getByRole('button', { name: '選択中の境界を 1 フレーム進める' }).click()
  await page.waitForFunction(() => {
    const save = [...document.querySelectorAll('button')].find((button) => button.textContent?.trim() === '保存')
    return save !== undefined && !save.disabled
  })
  await page.waitForTimeout(100)
  if (!(await beforeUnloadPrevented())) ng.push('#1019: 未保存の下書きがあるのにリロード・タブを閉じる操作でブラウザ標準の確認(beforeunload)が出ない')
  const stripTopBefore = (await page.locator('[data-testid="chapter-filmstrip"]').boundingBox())?.y
  await page.getByRole('button', { name: 'やめる', exact: true }).click()
  if ((await page.locator('[data-testid="chapter-exit-confirmation"]').count()) !== 1) {
    ng.push('#1019: dirty な「やめる」で独自の確認バーが出ない')
  }
  const stripTopWith = (await page.locator('[data-testid="chapter-filmstrip"]').boundingBox())?.y
  if (stripTopBefore === undefined || stripTopWith === undefined || Math.abs(stripTopBefore - stripTopWith) > 1) {
    ng.push(`#1019: 確認バーが出るとストリップが押し下げられる（${stripTopBefore} → ${stripTopWith}）`)
  }
  await page.getByRole('button', { name: '編集を続ける' }).click()
  if ((await page.locator('[data-testid="chapter-edit-layout"]').count()) !== 1) {
    ng.push('#1019: 「編集を続ける」でドラフトを保持していない')
  }
  await page.getByRole('button', { name: 'やめる', exact: true }).click()
  await page.getByRole('button', { name: '変更を捨てる' }).click()
  await page.waitForSelector('[data-testid="chapter-edit-layout"]', { state: 'detached' })
  const ratesAfterDiscard = await video.evaluate((v) => ({ current: v.playbackRate, default: v.defaultPlaybackRate }))
  if (ratesAfterDiscard.current !== 1.5 || ratesAfterDiscard.default !== 1.5) {
    ng.push(`#1123: 破棄後に通常速度へ戻らない（${JSON.stringify(ratesAfterDiscard)}）`)
  }
  if (await beforeUnloadPrevented()) ng.push('#1019: 下書きを捨てて編集を終えた後も beforeunload が残っている')
} else {
  ng.push('#1019: dirty cancel 確認に使う60秒境界が無い')
}

log('\n=== #1019 dirty route navigation: SPA link uses the same in-band guard ===')
await page.getByRole('button', { name: '再生設定' }).click()
await page.getByRole('menuitem', { name: 'チャプターを直す', exact: true }).click()
await page.waitForSelector('[data-testid="chapter-edit-layout"]', { timeout: 5000 })
const routeBoundary = page.locator('[data-testid="chapter-filmstrip-boundary"][data-time-ms="60000"]')
if ((await routeBoundary.count()) === 1) {
  await routeBoundary.click()
  await page.getByRole('button', { name: '選択中の境界を 1 フレーム進める' }).click()
  await page.waitForFunction(() => {
    const save = [...document.querySelectorAll('button')].find((button) => button.textContent?.trim() === '保存')
    return save !== undefined && !save.disabled
  })
  let nativeDialogSeen = false
  page.on('dialog', async (dialog) => {
    nativeDialogSeen = true
    await dialog.dismiss()
  })
  const recordingsLink = page.locator('a[href="/recordings"]:visible').first()
  if ((await recordingsLink.count()) === 0) {
    ng.push('#1019: dirty route guard を起動する録画一覧リンクが見つからない')
  } else {
    await recordingsLink.click()
    await page.waitForSelector('[data-testid="chapter-exit-confirmation"]', { timeout: 5000 })
    await page.getByRole('button', { name: '編集を続ける' }).click()
    if (!page.url().includes('/recordings/1') || (await page.locator('[data-testid="chapter-edit-layout"]').count()) !== 1) {
      ng.push('#1019: route guard の「編集を続ける」で録画ページ・下書きを保持しない')
    }
    await recordingsLink.click()
    await page.waitForSelector('[data-testid="chapter-exit-confirmation"]', { timeout: 5000 })
    await page.getByRole('button', { name: '変更を捨てる' }).click()
    await page.waitForURL('**/recordings', { timeout: 5000 })
    if (nativeDialogSeen) ng.push('#1019: dirty SPA route navigation が native confirm を開いた')
  }
} else {
  ng.push('#1019: route guard 確認に使う60秒境界が無い')
}

log('\n=== #1019 tile 404: 画像なしでも境界調整を続けられる ===')
tileResponseStatus = 404
const seekTileRequestsBefore404 = seekTileRequests.length
await page.goto(URL_BASE + '/recordings/1', { waitUntil: 'domcontentloaded' })
await video.waitFor({ timeout: 15000 })
await page.waitForFunction(
  () => Number.isFinite(document.querySelector('video')?.duration) && document.querySelector('video').duration > 0,
  undefined,
  { timeout: 15000 },
)
const missingTileResponse = page.waitForResponse((response) => response.url().includes('/seek-tiles') && response.status() === 404)
await page.getByRole('button', { name: '再生設定' }).click()
await page.getByRole('menuitem', { name: 'チャプターを直す', exact: true }).click()
await page.waitForSelector('[data-testid="seek-tiles-image"]', { timeout: 5000 })
await missingTileResponse
await waitForChapterEditorContent(page)
if ((await page.locator('[data-testid="chapter-filmstrip-boundary"]').count()) === 0) {
  ng.push('#1019: seek-tileが404だと境界が表示されない')
}
if (await page.getByRole('button', { name: '選択中の境界を 1 フレーム進める' }).isDisabled()) {
  ng.push('#1019: seek-tileが404だと境界調整が使えない')
}
// 404 の間は background-image を描かないので、要求するのは <img> の 1 回だけになる。
const seekTileRequestsOn404 = seekTileRequests.length - seekTileRequestsBefore404
if (seekTileRequestsOn404 !== 1) {
  ng.push(`#1019: tile 404 の編集画面がタイル画像をちょうど1回要求していない（GET数=${seekTileRequestsOn404}）`)
}
if (await page.getByRole('button', { name: '自動に戻す', exact: true }).isVisible()) {
  if (await page.getByRole('button', { name: '自動に戻す', exact: true }).isDisabled()) {
    ng.push('#1019: 確認済み状態で自動に戻すが無効になっている')
  } else {
    const resetResponse = page.waitForResponse((response) => response.url().includes('/chapter-edits') && response.request().method() === 'DELETE')
    await page.getByRole('button', { name: '自動に戻す', exact: true }).click()
    await resetResponse
    await page.waitForFunction(() => document.querySelector('[data-testid="chapter-edit-layout"]') === null, undefined, { timeout: 5000 }).catch(() => undefined)
    const editLayoutCountAfterReset = await page.locator('[data-testid="chapter-edit-layout"]').count()
    log(`  reset DELETE count=${chapterResetCount}; editor layout count=${editLayoutCountAfterReset}`)
    if (chapterResetCount !== 1 || editLayoutCountAfterReset !== 0) ng.push('#1019: 自動に戻すが自動層へ戻して編集を終了しない')
  }
} else {
  ng.push('#1019: 確認済み状態のヘッダーに自動に戻すがない')
}
log('\n=== ⑩ 停止位置まで進まないときは実時間タイマーが録画ファイルを止め、編集中の再生は 33 秒を越える ===')
// 時計は BrowserContext 全体に掛かる。⑤ などの速度比は実時計で測るので、時計を入れた Context は ⑩⑫⑬ だけに使う。
const clockContext = await browser.newContext({
  viewport: { width: 1280, height: 900 },
  locale: 'ja-JP',
  timezoneId: 'Asia/Tokyo',
})
await clockContext.clock.install()
const clockFilePage = await clockContext.newPage()
await installApiStubs(clockFilePage, apiHandler)
await clockFilePage.goto(URL_BASE + '/recordings/1', { waitUntil: 'domcontentloaded' })
const fileVideo = clockFilePage.locator('video')
await fileVideo.waitFor({ timeout: 15000 })
await clockFilePage.waitForFunction(
  () => Number.isFinite(document.querySelector('video')?.duration) && document.querySelector('video').duration > 0,
  undefined,
  { timeout: 15000 },
)
await clockFilePage.getByRole('button', { name: '再生設定' }).click()
await clockFilePage.getByRole('menuitem', { name: 'チャプターを直す', exact: true }).click()
await clockFilePage.waitForSelector('[data-testid="chapter-edit-layout"]', { timeout: 5000 })
await waitForChapterEditorContent(clockFilePage)
const stalledFileBoundary = clockFilePage.locator('[data-testid="chapter-filmstrip-boundary"][data-time-ms="30000"]')
if ((await stalledFileBoundary.count()) !== 1) {
  ng.push('⑩ 録画ファイルの 30 秒境界が無い --- 判定の前提が崩れている')
} else {
  await stalledFileBoundary.click()
  await clockFilePage.getByRole('button', { name: '選択中の境界の前後3秒を再生' }).click()
  const filePlaybackStarted = await clockFilePage.waitForFunction(() => {
    const video = document.querySelector('video')
    return video && !video.paused && video.currentTime >= 27 && video.currentTime < 30
  }, undefined, { timeout: 10000 }).then(() => true).catch(() => false)
  if (!filePlaybackStarted) {
    ng.push('⑩ 録画ファイルの境界再生が 27 秒台から始まらない --- 判定の前提が崩れている')
  } else {
    await fileVideo.evaluate((v) => v.pause())
    const pausedAt = await fileVideo.evaluate((v) => v.currentTime)
    // 進まない間に保険タイマー（開始から残り約 6 秒 + 2 秒）が発火する。仮想時間で 9 秒進める。
    await clockRunFor(clockFilePage, 9000, '⑩')
    const state = await fileVideo.evaluate((v) => ({ seconds: v.currentTime, paused: v.paused }))
    if (!state.paused || Math.abs(state.seconds - pausedAt) > 0.2) {
      ng.push(`⑩ 録画ファイルの一時停止中に再生位置が動いた（${pausedAt.toFixed(2)} 秒 → ${state.seconds.toFixed(2)} 秒）`)
    }
    // 編集モードのまま再生する。タイマーが状態を解除していれば 33 秒を越えて進み、残っていれば 33 秒で止まる。
    const resumedInEdit = await resumeAndRead(fileVideo, '⑩ 再開')
    log(`  ⑩ 一時停止 ${pausedAt.toFixed(2)} 秒 → 編集中の再生 ${resumedInEdit.seconds.toFixed(2)} 秒 paused=${resumedInEdit.paused} rate=${resumedInEdit.rate}`)
    if (!resumedInEdit.timedOut && resumedInEdit.paused) {
      ng.push(`⑩ 停止保険の後、編集中の録画ファイルが 33 秒を越えて再生を続けない（${JSON.stringify(resumedInEdit)}）`)
    }
  }
}
await clockFilePage.close()

log('\n=== ⑪ LivePlayer の録画 HLS は境界の 3 秒後（33 秒付近）で再生位置により止まる ===')
activeRecording = recordingHls
currentChapters = CHAPTERS
const hlsPage = await context.newPage()
await installApiStubs(hlsPage, apiHandler)
await hlsPage.goto(URL_BASE + '/recordings/1', { waitUntil: 'domcontentloaded' })
await hlsPage.getByTestId('recording-playback-start').click()
const hlsVideo = hlsPage.locator('video')
await hlsVideo.waitFor({ timeout: 15000 })
await hlsVideo.evaluate((v) => {
  v.muted = true
  v.playbackRate = 1
  v.defaultPlaybackRate = 1
})
const hlsReady = await hlsPage.waitForFunction(() => {
  const video = document.querySelector('video')
  return video && Number.isFinite(video.duration) && video.duration > 0 && video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA
}, undefined, { timeout: 20000 }).then(() => true).catch(() => false)
if (!hlsReady) {
  const state = await hlsVideo.evaluate((v) => ({ duration: v.duration, currentTime: v.currentTime, paused: v.paused, readyState: v.readyState }))
  ng.push(`⑪ LivePlayer の録画 HLS fixture が再生できない (${JSON.stringify(state)})`)
} else {
  await hlsVideo.evaluate((v) => v.pause())
  await hlsPage.getByRole('button', { name: '再生設定' }).click()
  await hlsPage.getByRole('menuitem', { name: 'チャプターを直す', exact: true }).click()
  await hlsPage.waitForSelector('[data-testid="chapter-edit-layout"]', { timeout: 5000 })
  await waitForChapterEditorContent(hlsPage)
  const hlsBoundary = hlsPage.locator('[data-testid="chapter-filmstrip-boundary"][data-time-ms="30000"]')
  if ((await hlsBoundary.count()) !== 1) {
    ng.push('⑪ LivePlayer の録画 HLS に 30 秒境界が無い --- 判定の前提が崩れている')
  } else {
    // 手で止めない。停止位置（33 秒付近）に届いて paused になるのを待つ。
    // 止める処理が無いと 35 秒付近（実時間タイマーの発火）まで進むので、範囲の外で落ちる。
    await hlsBoundary.click()
    await hlsPage.getByRole('button', { name: '選択中の境界の前後3秒を再生' }).click()
    const stoppedByPosition = await hlsPage.waitForFunction(() => {
      const video = document.querySelector('video')
      return video && video.paused && video.currentTime >= 32
    }, undefined, { timeout: 15000 }).then(() => true).catch(() => false)
    const atStop = await hlsVideo.evaluate((v) => ({ seconds: v.currentTime, paused: v.paused }))
    log(`  ⑪ 停止位置 ${atStop.seconds.toFixed(2)} 秒 paused=${atStop.paused}`)
    if (!stoppedByPosition || atStop.seconds < 32 || atStop.seconds > 34.5) {
      ng.push(`⑪ LivePlayer の録画 HLS が境界の 3 秒後（33 秒付近）で再生位置により止まらない（${JSON.stringify(atStop)}）`)
    }
  }
}

log('\n=== ⑲ LivePlayer の録画 HLS で → と次の境界ボタンが次の境界を選ぶ ===')
{
  const hlsBoundary = hlsPage.locator('[data-testid="chapter-filmstrip-boundary"][data-time-ms="30000"]')
  const readSelectedBoundary = () => hlsPage.evaluate(() =>
    document.querySelector('[data-testid="chapter-selected-boundary"]')?.textContent.trim())
  await safeClick(hlsBoundary, '→ の移動元', '⑲ 録画 HLS の 30 秒境界を選べない')
  if (await readSelectedBoundary() !== '0:30.000') ng.push('⑲ → の前に 30 秒境界が選ばれていない')
  await hlsVideo.evaluate((v) => {
    v.pause()
    v.currentTime = 33
  })
  const startSettled = await hlsPage.waitForFunction(() => {
    const v = document.querySelector('video')
    return v.paused && !v.seeking && Math.abs(v.currentTime - 33) < 0.5
  }, undefined, { timeout: 5000 }).then(() => true, () => false)
  if (!startSettled) ng.push('⑲ → の前に録画 HLS の映像を 33 秒付近で停止できない')
  await hlsPage.evaluate(() => document.activeElement?.blur())
  if (!(await hlsPage.evaluate(() => document.activeElement === document.body))) {
    ng.push('⑲ → の前にフォーカスを body に戻せない')
  }

  // ⑱ と同様に setter を記録し、seek イベントだけでは見逃す連続した書き込みを数える。
  await hlsVideo.evaluate((v) => {
    const currentTime = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'currentTime')
    const seeks = []
    v.boundaryNavigationSeeks = seeks
    Object.defineProperty(v, 'currentTime', {
      configurable: true,
      get: () => currentTime.get.call(v),
      set: (seconds) => {
        seeks.push(seconds)
        currentTime.set.call(v, seconds)
      },
    })
  })
  try {
    await hlsPage.keyboard.press('ArrowRight')
    // ⑪ と同様に HLS の位置は範囲で判定する。40 秒のフレーム中央付近に前後 0.5 秒を許し、
    // 33 秒のままの場合とページ側の 10 秒シークで 43 秒に移る場合を範囲から外す。
    const reached = await hlsPage.waitForFunction(() => {
      const v = document.querySelector('video')
      return v.paused && !v.seeking && Math.abs(v.currentTime - 40) < 0.5
    }, undefined, { timeout: 5000 }).then(() => true, () => false)
    const state = await hlsVideo.evaluate((v) => ({ seconds: v.currentTime, seeks: v.boundaryNavigationSeeks }))
    const selected = await readSelectedBoundary()
    if (!reached || selected !== '0:40.000' || state.seeks.length !== 1 || Math.abs(state.seeks[0] - 40) >= 0.5) {
      ng.push(`⑲ 録画 HLS の → で 40 秒境界へ 1 回だけシークしない（選択=${selected} ${JSON.stringify(state)}）`)
    }
  } finally {
    await hlsVideo.evaluate((v) => {
      delete v.currentTime
      delete v.boundaryNavigationSeeks
    })
  }

  await safeClick(hlsBoundary, 'ボタンの移動元', '⑲ 録画 HLS の 30 秒境界を選び直せない')
  if (await readSelectedBoundary() !== '0:30.000') ng.push('⑲ ボタンを押す前に 30 秒境界が選ばれていない')
  const nextBoundaryButton = hlsPage.getByTestId('chapter-edit-playback-controls')
    .getByRole('button', { name: '次の境界', exact: true })
  await safeClick(nextBoundaryButton, '次の境界', '⑲ 録画 HLS の編集バーで次の境界ボタンを押せない')
  const selected = await readSelectedBoundary()
  if (selected !== '0:40.000') {
    ng.push(`⑲ 録画 HLS の次の境界ボタンで 40 秒境界が選ばれない（選択=${selected}）`)
  }
}

await hlsPage.close()

log('\n=== ⑫ 停止位置まで進まないときは実時間タイマーが LivePlayer の録画 HLS を止め、編集中の再生は 33 秒を越える ===')
const clockHlsPage = await clockContext.newPage()
await installApiStubs(clockHlsPage, apiHandler)
await clockHlsPage.goto(URL_BASE + '/recordings/1', { waitUntil: 'domcontentloaded' })
await clockHlsPage.getByTestId('recording-playback-start').click()
const clockHlsVideo = clockHlsPage.locator('video')
await clockHlsVideo.waitFor({ timeout: 15000 })
await clockHlsVideo.evaluate((v) => {
  v.muted = true
  v.playbackRate = 1
  v.defaultPlaybackRate = 1
})
const clockHlsReady = await clockHlsPage.waitForFunction(() => {
  const video = document.querySelector('video')
  return video && Number.isFinite(video.duration) && video.duration > 0 && video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA
}, undefined, { timeout: 20000 }).then(() => true).catch(() => false)
if (!clockHlsReady) {
  const state = await clockHlsVideo.evaluate((v) => ({ duration: v.duration, currentTime: v.currentTime, paused: v.paused, readyState: v.readyState }))
  ng.push(`⑫ LivePlayer の録画 HLS fixture が再生できない (${JSON.stringify(state)})`)
} else {
  await clockHlsVideo.evaluate((v) => v.pause())
  await clockHlsPage.getByRole('button', { name: '再生設定' }).click()
  await clockHlsPage.getByRole('menuitem', { name: 'チャプターを直す', exact: true }).click()
  await clockHlsPage.waitForSelector('[data-testid="chapter-edit-layout"]', { timeout: 5000 })
  await waitForChapterEditorContent(clockHlsPage)
  const hlsBoundary = clockHlsPage.locator('[data-testid="chapter-filmstrip-boundary"][data-time-ms="30000"]')
  if ((await hlsBoundary.count()) !== 1) {
    ng.push('⑫ LivePlayer の録画 HLS に 30 秒境界が無い --- 判定の前提が崩れている')
  } else {
    await hlsBoundary.click()
    await clockHlsPage.getByRole('button', { name: '選択中の境界の前後3秒を再生' }).click()
    const hlsPlaybackStarted = await clockHlsPage.waitForFunction(() => {
      const video = document.querySelector('video')
      return video && !video.paused && video.currentTime >= 27 && video.currentTime < 30
    }, undefined, { timeout: 10000 }).then(() => true).catch(() => false)
    if (!hlsPlaybackStarted) {
      const state = await clockHlsVideo.evaluate((v) => ({ currentTime: v.currentTime, paused: v.paused, readyState: v.readyState }))
      ng.push(`⑫ LivePlayer の録画 HLS が 27 秒台から再生を始めない (${JSON.stringify(state)})`)
    } else {
      await clockHlsVideo.evaluate((v) => v.pause())
      const pausedAt = await clockHlsVideo.evaluate((v) => v.currentTime)
      await clockRunFor(clockHlsPage, 9000, '⑫')
      const state = await clockHlsVideo.evaluate((v) => ({ seconds: v.currentTime, paused: v.paused }))
      if (!state.paused || Math.abs(state.seconds - pausedAt) > 0.2) {
        ng.push(`⑫ LivePlayer の録画 HLS 一時停止中に再生位置が動いた（${pausedAt.toFixed(2)} 秒 → ${state.seconds.toFixed(2)} 秒）`)
      }
      const resumedInEdit = await resumeAndRead(clockHlsVideo, '⑫ 再開')
      log(`  ⑫ 一時停止 ${pausedAt.toFixed(2)} 秒 → 編集中の再生 ${resumedInEdit.seconds.toFixed(2)} 秒 paused=${resumedInEdit.paused}`)
      if (!resumedInEdit.timedOut && resumedInEdit.paused) {
        ng.push(`⑫ 停止保険の後、編集中の LivePlayer の録画 HLS が 33 秒を越えて再生を続けない（${JSON.stringify(resumedInEdit)}）`)
      }
    }
    // 再生開始の成否にかかわらず、編集モードが開いていれば閉じる（次の ⑬ は通常表示から入り直す）。
    if (await clockHlsPage.locator('[data-testid="chapter-edit-layout"]').isVisible()) {
      // 編集モードには設定歯車が無い。やめるは同じ video の再生・境界タイマーを保つ。
      await clockHlsPage.getByRole('button', { name: 'やめる', exact: true }).click()
      await clockHlsPage.waitForSelector('[data-testid="chapter-edit-layout"]', { state: 'detached' })
    }
  }
}

if (!clockHlsReady) {
  log('\n=== ⑬ skip: 録画 HLS fixture が再生できないため（⑫ で報告済み） ===')
} else {
log('\n=== ⑬ タイムアウト後の録画 HLS ソース再読込で canplay が再生を復活させない ===')
await clockHlsPage.getByRole('button', { name: '再生設定' }).click()
await clockHlsPage.getByRole('menuitem', { name: 'チャプターを直す', exact: true }).click()
await clockHlsPage.waitForSelector('[data-testid="chapter-edit-layout"]', { timeout: 5000 })
const recoveryBoundary = clockHlsPage.locator('[data-testid="chapter-filmstrip-boundary"][data-time-ms="70000"]')
if ((await recoveryBoundary.count()) !== 1) {
  ng.push('⑬ 遅延再読込判定に使う 70 秒境界が無い --- 判定の前提が崩れている')
} else {
  await recoveryBoundary.click()
  await clockHlsPage.getByRole('button', { name: '選択中の境界の前後3秒を再生' }).click()
  const recoveryPlaybackStarted = await clockHlsPage.waitForFunction(() => {
    const video = document.querySelector('video')
    return video && !video.paused && video.currentTime >= 67 && video.currentTime < 70
  }, undefined, { timeout: 10000 }).then(() => true).catch(() => false)
  if (!recoveryPlaybackStarted) {
    const state = await clockHlsVideo.evaluate((v) => ({ currentTime: v.currentTime, paused: v.paused, readyState: v.readyState }))
    ng.push(`⑬ 録画 HLS の境界再生が再読込前に始まらない (${JSON.stringify(state)})`)
  } else {
    // 編集モードには設定歯車が無い。やめるは同じ video の再生・境界タイマーを保つ。
    await clockHlsPage.getByRole('button', { name: 'やめる', exact: true }).click()
    await clockHlsPage.waitForSelector('[data-testid="chapter-edit-layout"]', { state: 'detached' })
    delayRecordingHlsSdMaster = true
    const sdMasterRequest = clockHlsPage.waitForRequest(
      (request) => new URL(request.url()).pathname === RECORDING_HLS_SD_MASTER_URL,
      { timeout: 10000 },
    ).then(() => true).catch(() => false)
    await clockHlsPage.mouse.move(640, 300)
    await clockHlsPage.getByRole('button', { name: '再生設定' }).click()
    await clockHlsPage.getByRole('menuitem', { name: '画質' }).click()
    await clockHlsPage.getByRole('menuitemradio', { name: 'sd', exact: true }).click()
    if (!(await sdMasterRequest)) {
      delayRecordingHlsSdMaster = false
      log(`⑬ profile 変更後の URL=${clockHlsPage.url()} / HLS requests=${JSON.stringify(recordingHlsRequests)}`)
      ng.push('⑬ sd master のリクエストが発生しない --- 判定の前提が崩れている')
    } else {
      const sourcePaused = await clockHlsPage.waitForFunction(() => {
        const video = document.querySelector('video')
        return video && video.paused && video.readyState === HTMLMediaElement.HAVE_NOTHING
      }, undefined, { timeout: 5000 }).then(() => true).catch(() => false)
      if (!sourcePaused) ng.push('⑬ 画質変更後の録画 HLS が新しい source の待機状態にならない')

      // 遅延させた master の応答より先に、OP 境界での停止タイマー（残り 6 秒 + 2 秒）が仮想時間で発火する。
      await clockRunFor(clockHlsPage, 9500, '⑬')
      const afterTimeout = await clockHlsVideo.evaluate((v) => ({ seconds: v.currentTime, paused: v.paused }))
      if (!afterTimeout.paused) ng.push(`⑬ 遅延 source の待機中に境界再生のタイマーが止めない (${JSON.stringify(afterTimeout)})`)

      // 解放の前から video の play の呼び出しを数え、canplay が届いたら印を立てる。
      // 印が見えた後に仮想時間を 1 秒進め、その間の再開も数える。
      await clockHlsVideo.evaluate((v) => {
        window.__rkPlayCalls = 0
        window.__rkCanPlay = false
        v.addEventListener('canplay', () => { window.__rkCanPlay = true })
        Object.defineProperty(v, 'play', {
          configurable: true,
          value: function play(...args) {
            window.__rkPlayCalls += 1
            return HTMLMediaElement.prototype.play.apply(this, args)
          },
        })
      })
      releaseRecordingHlsSdMaster?.()
      releaseRecordingHlsSdMaster = undefined
      const canPlayAfterReload = await clockHlsPage.waitForFunction(
        () => window.__rkCanPlay === true,
        undefined,
        { timeout: 20000 },
      ).then(() => true).catch(() => false)
      if (canPlayAfterReload) await clockRunFor(clockHlsPage, 1000, '⑬')
      const afterCanPlay = await clockHlsVideo.evaluate((v) => {
        const state = { seconds: v.currentTime, paused: v.paused, playCalls: window.__rkPlayCalls }
        delete v.play
        return state
      })
      if (!canPlayAfterReload) {
        ng.push('⑬ 遅延 source の解放後に録画 HLS が canplay まで復旧しない')
      } else if (afterCanPlay.playCalls !== 0 || !afterCanPlay.paused) {
        ng.push(`⑬ 停止タイマー後の canplay が録画 HLS の再生を復活させた (${JSON.stringify(afterCanPlay)})`)
      }
    }
  }
}
}
await clockHlsPage.close()
await clockContext.close()
activeRecording = recording

await finish(ng, browser)
