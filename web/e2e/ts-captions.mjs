// e2e-needs: manual
// 字幕と文字スーパー（aribb24.js）が実 Chrome で描かれることを、canvas の不透明な画素の数で判定する。
// 判定の中身と理由は checks/playback.md §字幕と文字スーパーにある。
//
// 字幕のある実録画が要るので、リポジトリには置かず CLIP で渡す。CI では回さない（e2e-needs: manual）。
// 対象は完了した録画・録画中の録画・ライブの 3 つで、それぞれ字幕と文字スーパーを入れた 60 秒（ON）と、
// 切った 60 秒（OFF）を測る。録画中とライブは、CLIP を実時間の速さで配って伸びる入力を作る。
// 測る数字は出す（イベント数・pts が null の数・canvas の画素の最大値・重ね順）。画像は残さない。
//
//   cd web && corepack pnpm build
//   corepack pnpm preview --port 4391 --strictPort &
//   E2E_URL=http://localhost:4391 CLIP=/path/to/recording.ts node e2e/run.mjs ts-captions
import { execFileSync } from 'node:child_process'
import { closeSync, existsSync, openSync, readFileSync, readSync } from 'node:fs'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { ListRecordingsResponseItem, ListServicesResponseItem } from '../src/api/zod.ts'
import {
  fulfillRange,
  finish,
  installApiStubs,
  launchBrowser,
  log,
  recordingMedia,
  recordingTsUrl,
  sseKeepAlive,
  validateFixturesOrExit,
  verifyBundleMatchesOrExit,
} from './lib.mjs'

const URL_BASE = process.env.E2E_URL ?? 'http://localhost:4173'
const CLIP = process.env.CLIP
const RELAY_PORT = Number(process.env.E2E_LIVE_RELAY_PORT ?? 18493)
const RUN_SECONDS = 60
const SAMPLE_MS = 250
const RECORDING_ID = 1
const TS_URL = recordingTsUrl(RECORDING_ID)
const SITE = 'default'
const NETWORK_ID = 1
const SERVICE_ID = 9301
const COMPOSITE_ID = NETWORK_ID * 100_000 + SERVICE_ID
const ng = []
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

if (!CLIP || !existsSync(CLIP)) {
  ng.push('CLIP に字幕のある録画の TS のパスを渡す（リポジトリには録画を置かない）')
  await finish(ng)
}

// 録画は著作物なので、中身は読むだけで、ログにもフィクスチャにも出さない。
const clipBytes = readFileSync(CLIP)
const clipFd = openSync(CLIP, 'r')
const clipDuration = Number(
  execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', CLIP]).toString().trim(),
)
// 実時間で配るときの速さ。実録画のビットレート（サイズ ÷ 長さ）に合わせる。
const BYTES_PER_SECOND = clipBytes.length / clipDuration
const HEAD_BYTES = 4_000_000

const liveService = {
  id: COMPOSITE_ID,
  networkId: NETWORK_ID,
  serviceId: SERVICE_ID,
  name: '字幕テスト局',
  channelType: 'GR',
  channel: '98',
  remoteControlKeyId: 1,
  hasLogoData: false,
  hasPrograms: false,
}

/** recordingFor は完了した録画か録画中の録画の Recording を返す（録画中は取り込みが伸びている形）。 */
function recordingFor(growing) {
  const startAt = new Date(Date.now() - 5_000).toISOString()
  const base = {
    id: RECORDING_ID,
    site: 'default',
    source: 'manual',
    serviceName: '字幕テスト局',
    channelType: 'GR',
    channel: '98',
    networkId: NETWORK_ID,
    serviceId: SERVICE_ID,
    eventId: 1,
    title: '字幕と文字スーパーの確認',
    startAt,
    startedAt: startAt,
    createdAt: startAt,
    durationMs: Math.round(clipDuration * 1000),
    keepOriginal: 'always',
    cmDetection: { state: 'disabled' },
    media: recordingMedia(RECORDING_ID, [], { playbackUrl: TS_URL }),
    encodeProfiles: [],
    encodedAssets: [],
  }
  if (growing) {
    return {
      ...base,
      status: 'recording',
      ingest: { state: 'transferring', writtenBytes: HEAD_BYTES, observedAt: new Date().toISOString() },
    }
  }
  return {
    ...base,
    endedAt: new Date(Date.now() - 1_000).toISOString(),
    status: 'finished',
    sizeBytes: clipBytes.length,
    ingest: { state: 'committed' },
  }
}

const finishedRecording = recordingFor(false)
const growingRecording = recordingFor(true)
await validateFixturesOrExit(
  [
    ['recording (finished)', ListRecordingsResponseItem, finishedRecording],
    ['recording (growing)', ListRecordingsResponseItem, growingRecording],
    ['service', ListServicesResponseItem, liveService],
  ],
  ng,
)
await verifyBundleMatchesOrExit(URL_BASE, ng)

// 録画中の録画: 開始からの経過に応じて、CLIP の先頭から実時間の速さで見える長さを増やす。
let growStartedAt = Date.now()
const grownLength = () =>
  Math.min(clipBytes.length, HEAD_BYTES + Math.floor(((Date.now() - growStartedAt) / 1000) * BYTES_PER_SECOND))

// ライブ: CLIP を実時間の速さで中継し、最後まで行っても閉じない。
const relay = createServer(async (req, res) => {
  res.writeHead(200, { 'content-type': 'video/MP2T', 'cache-control': 'no-store' })
  const start = Date.now()
  const CHUNK = 47_000
  for (let off = 0; off < clipBytes.length && !res.destroyed; off += CHUNK) {
    const wait = start + off / BYTES_PER_SECOND * 1000 - Date.now()
    if (wait > 0) await sleep(wait)
    if (res.destroyed) break
    const len = Math.min(CHUNK, clipBytes.length - off)
    const buf = Buffer.alloc(len)
    readSync(clipFd, buf, 0, len, off)
    if (!res.write(buf)) await once(res, 'drain')
  }
})
await new Promise((resolve) => relay.listen(RELAY_PORT, '127.0.0.1', resolve))

// 字幕と文字スーパーの PES のイベントを、ページの読み込みより前に数える。pts が null のものも数える。
const COUNT_PES = `(() => {
  const counts = {
    private_stream_1: { events: 0, nullPts: 0 },
    private_stream_2: { events: 0, nullPts: 0 },
  }
  window.__pesCounts = counts
  const dispatch = EventTarget.prototype.dispatchEvent
  EventTarget.prototype.dispatchEvent = function (event) {
    if (Object.hasOwn(counts, event.type)) {
      counts[event.type].events++
      if (event.detail && event.detail.pts === null) counts[event.type].nullPts++
    }
    return dispatch.call(this, event)
  }
})()`

/** probe は現在の映像の時刻と、字幕・文字スーパーの canvas の不透明な画素の数を返す。 */
const PROBE = `(() => {
  // 隠れた canvas は描かれていないので数えない（隠した後も内容は残るため、中身だけでは判定できない）。
  const count = (canvas) => {
    if (!(canvas instanceof HTMLCanvasElement) || canvas.width === 0 || canvas.height === 0) return 0
    const style = getComputedStyle(canvas)
    if (canvas.getClientRects().length === 0 || style.display === 'none' || style.visibility !== 'visible') return 0
    const ctx = canvas.getContext('2d')
    if (!ctx) return 0
    const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height)
    let n = 0
    for (let i = 3; i < data.length; i += 4) if (data[i] > 0) n++
    return n
  }
  const deint = document.querySelector('[data-testid="recording-player-frame"] canvas:not([data-testid])')
  return {
    t: document.querySelector('video')?.currentTime ?? null,
    captions: count(document.querySelector('canvas[data-testid="ts-captions"]')),
    superimpose: count(document.querySelector('canvas[data-testid="ts-superimpose"]')),
    deintVisible: deint instanceof HTMLElement && deint.getBoundingClientRect().width > 0 &&
      getComputedStyle(deint).visibility === 'visible',
  }
})()`

/**
 * STACK は字幕の canvas がインターレース解除の canvas より上にあるかを返す。両方とも
 * pointer-events: none なので、判定の間だけ auto にして elementsFromPoint の並び（上から）を見る。
 */
const STACK = `(() => {
  const captions = document.querySelector('canvas[data-testid="ts-captions"]')
  const deint = document.querySelector('[data-testid="recording-player-frame"] canvas:not([data-testid])')
  const video = document.querySelector('video')
  if (!captions || !deint || !video) return null
  const box = video.getBoundingClientRect()
  const x = box.left + box.width / 2
  const y = box.top + box.height / 2
  const saved = [captions.style.pointerEvents, deint.style.pointerEvents]
  captions.style.pointerEvents = 'auto'
  deint.style.pointerEvents = 'auto'
  const stack = document.elementsFromPoint(x, y)
  captions.style.pointerEvents = saved[0]
  deint.style.pointerEvents = saved[1]
  return { captionsIndex: stack.indexOf(captions), deintIndex: stack.indexOf(deint) }
})()`

// 1 回の応答の本文の上限。250 MB を 1 回で渡すと、Chrome の DevTools パイプの受信上限（100 MB）を超えて
// ブラウザが閉じる（実測: `Too large read data is pending`）。Range に従い、上限で切った部分だけ返す。
const MAX_BODY_BYTES = 8_000_000

/** fulfillCapped は Range に従って bytes の一部（上限 MAX_BODY_BYTES）を 206 で返す。 */
function fulfillCapped(route, bytes) {
  const range = /^bytes=(\d*)-(\d*)$/.exec(route.request().headers().range ?? '')
  if (range && range[1] === '') return fulfillRange(route, bytes, 'video/MP2T')
  const start = range && range[1] !== '' ? Number(range[1]) : 0
  if (start >= bytes.length) return fulfillRange(route, bytes, 'video/MP2T')
  const requestedLast = range && range[2] !== '' ? Number(range[2]) : bytes.length - 1
  const last = Math.min(requestedLast, bytes.length - 1, start + MAX_BODY_BYTES - 1)
  return route.fulfill({
    status: 206,
    contentType: 'video/MP2T',
    body: bytes.subarray(start, last + 1),
    headers: {
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
      'Content-Range': `bytes ${start}-${last}/${bytes.length}`,
    },
  })
}

/** installStubs は `/api/**` を差し替える。録画の再生は録画の TS を、ライブは中継を読む。 */
async function installStubs(page, source) {
  await installApiStubs(page, async ({ path: p, json, route }) => {
    if (p === '/api/sites') return json([SITE])
    if (p === '/api/capabilities') return json({ live: source === 'live', cmDetect: false })
    if (p === '/api/breakers' || p === '/api/encode-profiles' || p === '/api/rules') return json([])
    if (p === '/api/events') return sseKeepAlive(route)
    if (p === `/api/sites/${SITE}/services`) return json([liveService])
    if (source === 'live') return json([])
    const recording = source === 'growing' ? growingRecording : finishedRecording
    if (p === '/api/recordings') return json([recording])
    if (p === `/api/recordings/${RECORDING_ID}`) return json(recording)
    if (p === `/api/recordings/${RECORDING_ID}/chapters`) {
      return json({ source: 'auto', version: 'v1', detectionPending: false, spans: [] })
    }
    if (p === TS_URL) {
      const bytes = source === 'growing' ? clipBytes.subarray(0, grownLength()) : clipBytes
      return fulfillCapped(route, bytes)
    }
    if (p.startsWith('/api/media/')) return route.fulfill({ status: 404 })
    if (route.request().method() !== 'GET') return route.fulfill({ status: 204 })
    return json([])
  })
}

/** openPage は source の画面を開く。ライブは中継の要求を、ローカルの中継へ向け直す。 */
async function openPage(browser, source) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: 'ja-JP', timezoneId: 'Asia/Tokyo' })
  const page = await context.newPage()
  await page.addInitScript(COUNT_PES)
  await installStubs(page, source)
  if (source === 'live') {
    await page.route(/\/api\/sites\/[^/]+\/networks\/\d+\/services\/\d+\/live\/stream/, (route) => {
      const u = new URL(route.request().url())
      return route.continue({ url: `http://127.0.0.1:${RELAY_PORT}${u.pathname}` })
    })
    await page.goto(`${URL_BASE}/live?service=${COMPOSITE_ID}`, { waitUntil: 'domcontentloaded' })
  } else {
    await page.goto(`${URL_BASE}/recordings/${RECORDING_ID}`, { waitUntil: 'domcontentloaded' })
  }
  return { context, page }
}

/** startPlayback は再生を始め、映像の時刻が進み始めるまで待つ。 */
async function startPlayback(page, source) {
  if (source === 'live') {
    await page.getByRole('button', { name: /再生/ }).click({ timeout: 15_000 })
    // ライブは押しただけでは再生が始まらない（live-audio と同じく play() を呼ぶ）。
    await page.locator('video').waitFor({ timeout: 15_000 })
    await page.evaluate(() => document.querySelector('video')?.play().catch(() => {}))
  } else {
    await page.getByRole('button', { name: '再生', exact: true }).first().click({ timeout: 15_000 })
  }
  await page.waitForFunction(() => {
    const video = document.querySelector('video')
    return video !== null && !video.paused && video.currentTime > 0
  }, undefined, { timeout: 30_000 })
}

/** settingsButton は設定メニューのボタン名（ライブは「ライブ設定」、録画は「再生設定」）。 */
const settingsButton = (source) => (source === 'live' ? 'ライブ設定' : '再生設定')

/** setCaptions は操作バーの「字幕」を want に揃える（押すのは状態が違うときだけ）。 */
async function setCaptions(page, want) {
  await page.getByTestId('recording-player-frame').hover()
  const button = page.getByRole('button', { name: '字幕', exact: true })
  if ((await button.getAttribute('aria-pressed')) !== String(want)) await button.click()
}

/** setSuperimpose は設定メニューの「文字スーパー」を want に揃え、メニューを閉じる。 */
async function setSuperimpose(page, source, want) {
  await page.getByTestId('recording-player-frame').hover()
  await page.getByRole('button', { name: settingsButton(source), exact: true }).click()
  const row = page.getByRole('menuitemcheckbox', { name: '文字スーパー', exact: true })
  await row.waitFor({ timeout: 10_000 })
  if ((await row.getAttribute('aria-checked')) !== String(want)) await row.click()
  await page.keyboard.press('Escape')
}

/**
 * measure は 60 秒（映像の時刻で）の標本を取る。切替は窓の先頭で済ませてから呼ぶので、
 * 最大値は切替の後の標本だけで決まる。
 */
async function measure(page) {
  const start = await page.evaluate(() => document.querySelector('video').currentTime)
  const deadline = Date.now() + (RUN_SECONDS + 30) * 1000
  const result = { captionsMax: 0, superimposeMax: 0, stack: null, samples: 0, endedAt: null }
  while (Date.now() < deadline) {
    const probe = await page.evaluate(PROBE)
    result.samples++
    result.captionsMax = Math.max(result.captionsMax, probe.captions)
    result.superimposeMax = Math.max(result.superimposeMax, probe.superimpose)
    if (result.stack === null && probe.captions > 0 && probe.deintVisible) {
      result.stack = (await page.evaluate(STACK)) ?? 'missing'
    }
    result.endedAt = probe.t
    if (probe.t - start >= RUN_SECONDS) break
    await sleep(SAMPLE_MS)
  }
  result.seconds = result.endedAt === null ? 0 : result.endedAt - start
  return result
}

/** pesCounts は読み込みからの PES のイベント数と pts が null の数。 */
const pesCounts = (page) => page.evaluate(() => window.__pesCounts)

/** verdictOf は 1 本の run の判定を書き、NG を積む。 */
function verdictOf(label, on, run) {
  if (on) {
    if (run.captionsMax === 0) ng.push(`${label} ON: 字幕の canvas の画素が 0 のまま`)
    if (run.stack === 'missing') ng.push(`${label} ON: 字幕 canvas か解除の canvas が見つからない`)
    else if (run.stack !== null) {
      const { captionsIndex, deintIndex } = run.stack
      if (captionsIndex < 0 || deintIndex < 0) ng.push(`${label} ON: 重ね順を判定できない（${JSON.stringify(run.stack)}）`)
      else if (!(captionsIndex < deintIndex)) ng.push(`${label} ON: 字幕の canvas が解除の canvas より下（${JSON.stringify(run.stack)}）`)
    }
    const pes2 = run.counts.private_stream_2
    const superimposePes = pes2.events - pes2.nullPts
    if (superimposePes > 0 && run.superimposeMax === 0) {
      ng.push(`${label} ON: 文字スーパーの PES（pts あり）が ${superimposePes} 件届いたのに、文字スーパーの画素が 0`)
    }
    if (superimposePes === 0) log(`  ${label} ON 文字スーパー: 未確認（PES が届かなかった）`)
  } else {
    if (run.captionsMax > 0) ng.push(`${label} OFF: 字幕を切ったのに、字幕の canvas の画素が ${run.captionsMax}`)
    if (run.superimposeMax > 0) ng.push(`${label} OFF: 文字スーパーを切ったのに、文字スーパーの画素が ${run.superimposeMax}`)
  }
}

function printRun(label, run) {
  const [one, two] = [run.counts.private_stream_1, run.counts.private_stream_2]
  log(
    `  ${label}: 窓 ${run.seconds.toFixed(1)} 秒 / 標本 ${run.samples} 件 / ` +
      `private_stream_1 ${one.events} 件（pts null ${one.nullPts}）/ ` +
      `private_stream_2 ${two.events} 件（pts null ${two.nullPts}）/ ` +
      `字幕の最大画素 ${run.captionsMax} / 文字スーパーの最大画素 ${run.superimposeMax} / ` +
      `重ね順 ${run.stack === null ? '未確認' : JSON.stringify(run.stack)}`,
  )
}

const SOURCES = [
  { name: '完了した録画', source: 'finished' },
  { name: '録画中の録画', source: 'growing' },
  { name: 'ライブ', source: 'live' },
]

const browser = await launchBrowser('chromium', {
  channel: 'chrome',
  args: ['--autoplay-policy=no-user-gesture-required'],
})
try {
  for (const { name, source } of SOURCES) {
    log(`\n=== ${name} ===`)
    for (const on of [true, false]) {
      if (source === 'growing') growStartedAt = Date.now()
      const label = `${name} ${on ? 'ON' : 'OFF'}`
      const { context, page } = await openPage(browser, source)
      try {
        await startPlayback(page, source)
        // 字幕（ライブは既定で切、録画は既定で入）と文字スーパー（既定で入）を、ON / OFF に揃える。
        await setCaptions(page, on)
        await setSuperimpose(page, source, on)
        const run = await measure(page)
        run.counts = await pesCounts(page)
        printRun(label, run)
        verdictOf(name, on, run)
      } catch (err) {
        ng.push(`${label}: 例外 ${err instanceof Error ? err.message : String(err)}`)
      } finally {
        // 後始末の失敗で、先に記録した判定の結果と例外を隠さない。
        await context.close().catch(() => {})
      }
    }
  }
} finally {
  relay.closeAllConnections()
  relay.close()
  closeSync(clipFd)
}
await finish(ng, browser)
