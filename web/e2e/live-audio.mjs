// 音声の主 / 副の切替（issue #870）の受け入れ判定。フィクスチャは音声 2 本で、二重音声（1 本の中の主 / 副）の切替は見ない。jsdom では測れないものだけを
// ここで見る（e2e/README.md）。放送 TS の中継（`/live/stream`）を実時間の速度で配り、実 Chrome で
// 「アプリのセレクタに従って音声トラックが本当に替わること」を WebAudio の周波数で見る。
//
// フィクスチャ: 映像 MPEG-2 + 音声 AAC 2 本の TS。1 本目は 440 Hz、2 本目は 880 Hz で、どちらも
// 左右同じ音。標準と主は 1 本目（440）、副は 2 本目（880）を聴く。
//
// 判定:
//   ① 主 → 副 → 標準 → 主 と選び、それぞれ左右の周波数が 440 / 880 / 440 / 440 に届くこと
//      （期待の周波数になるまで待つ。上限は数秒）。切替の後 3 秒聴いても保たれること
//   ② 切替の間に中継の要求が増えないこと（切替はトラックの選択だけで、中継を開き直さない）
//
// 使い方（サーバーも DB も要らない。API は page.route で差し替える）:
//   E2E_URL=http://localhost:4173 node e2e/run.mjs live-audio
import { execFileSync } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, openSync, readSync, statSync } from 'node:fs'
import { createServer } from 'node:http'
import { once } from 'node:events'
import os from 'node:os'
import path from 'node:path'
import { ListServicesResponseItem } from '../src/api/zod.ts'
import {
  finish,
  installApiStubs,
  launchBrowser,
  log,
  validateFixturesOrExit,
  verifyBundleMatchesOrExit,
} from './lib.mjs'

const URL_BASE = process.env.E2E_URL ?? 'http://localhost:4173'
const SITE = 'default'
const NETWORK_ID = 1
const SERVICE_ID = 9201
const COMPOSITE_ID = NETWORK_ID * 100_000 + SERVICE_ID
const RELAY_PORT = Number(process.env.E2E_LIVE_AUDIO_RELAY_PORT ?? 18492)
const DWELL_MS = 3000
const ng = []
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const liveService = {
  id: COMPOSITE_ID,
  networkId: NETWORK_ID,
  serviceId: SERVICE_ID,
  name: '二重音声テスト局',
  channelType: 'GR',
  channel: '99',
  remoteControlKeyId: 1,
  hasLogoData: false,
  hasPrograms: false,
}

log('\n=== 契約検証: フィクスチャの zod parse ===')
await validateFixturesOrExit([['service', ListServicesResponseItem, liveService]], ng)
await verifyBundleMatchesOrExit(URL_BASE, ng)

// フィクスチャ: 映像 + 音声 2 本（440 / 880 Hz、左右同じ）。キャッシュする。
const FIXTURE_DIR = path.join(os.tmpdir(), 'rokuban-e2e-live-audio')
const FIXTURE = path.join(FIXTURE_DIR, 'dual-audio-120s.ts')
if (!existsSync(FIXTURE) || statSync(FIXTURE).size === 0) {
  mkdirSync(FIXTURE_DIR, { recursive: true })
  execFileSync('ffmpeg', [
    '-hide_banner', '-nostats', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=30000/1001',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
    '-f', 'lavfi', '-i', 'sine=frequency=880:sample_rate=48000',
    '-map', '0:v', '-map', '1:a', '-map', '2:a',
    '-t', '120',
    '-c:v', 'mpeg2video', '-b:v', '500k', '-g', '15', '-bf', '2', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '64k', '-ac', '2',
    '-f', 'mpegts', FIXTURE,
  ], { stdio: 'ignore' })
}
const FIXTURE_BYTES = statSync(FIXTURE).size
const FIXTURE_FD = openSync(FIXTURE, 'r')
const CHUNK = 47000
const BYTES_PER_MS = FIXTURE_BYTES / 120_000

// 中継: 実時間の速度で配り、最後まで行っても閉じない。要求は数える。
const requests = []
const relay = createServer(async (req, res) => {
  requests.push({ path: req.url.split('?')[0], closed: false })
  const entry = requests.at(-1)
  res.on('close', () => { entry.closed = true })
  res.writeHead(200, { 'content-type': 'video/MP2T', 'cache-control': 'no-store' })
  const start = Date.now()
  for (let off = 0; off < FIXTURE_BYTES && !res.destroyed; off += CHUNK) {
    const wait = start + off / BYTES_PER_MS - Date.now()
    if (wait > 0) await sleep(wait)
    // 後始末で接続を閉じたあとは、ファイルを読まずに抜ける（閉じた fd の読み出しを防ぐ）
    if (res.destroyed) break
    const len = Math.min(CHUNK, FIXTURE_BYTES - off)
    const buf = Buffer.alloc(len)
    readSync(FIXTURE_FD, buf, 0, len, off)
    if (!res.write(buf)) await once(res, 'drain')
  }
})
await new Promise((resolve) => relay.listen(RELAY_PORT, '127.0.0.1', resolve))

const liveBase = `/api/sites/${SITE}/networks/${NETWORK_ID}/services/${SERVICE_ID}/live`

async function openLivePage(browser) {
  const page = await browser.newPage()
  await installApiStubs(page, async ({ path: p, json }) => {
    if (p === '/api/sites') return json([SITE])
    if (p === '/api/capabilities') return json({ live: true, cmDetect: false })
    if (p === '/api/breakers') return json([])
    if (p === '/api/events') return json([])
    if (p === `/api/sites/${SITE}/services`) return json([liveService])
    return json([])
  })
  await page.route(/\/api\/sites\/[^/]+\/networks\/\d+\/services\/\d+\/live\/stream/, (route) => {
    const u = new URL(route.request().url())
    return route.continue({ url: `http://127.0.0.1:${RELAY_PORT}${u.pathname}` })
  })
  await page.goto(`${URL_BASE}/live?service=${COMPOSITE_ID}`, { waitUntil: 'networkidle' })
  return page
}

const streamRequestsOfService = () => requests.filter((r) => r.path === `${liveBase}/stream`).length

async function selectLiveAudio(page, choice) {
  const label = choice === 'main' ? '主音声' : choice === 'sub' ? '副音声' : '標準'
  // 再生中に操作しないとバーが隠れる（usePlayerFrame）。ポインタを映像に載せて出してから押す。
  await page.getByTestId('recording-player-frame').hover()
  await page.getByRole('button', { name: 'ライブ設定' }).click()
  await page.getByRole('menuitem', { name: '音声', exact: true }).click()
  await page.getByRole('menuitemradio', { name: label, exact: true }).click()
}

// startPlaybackWithAnalyser は再生を始め、<video> の音を左右別の AnalyserNode に通す。
async function startPlaybackWithAnalyser(page) {
  await page.getByRole('button', { name: /再生/ }).click()
  await page.locator('video').waitFor({ timeout: 15_000 })
  await page.evaluate(async () => {
    const video = document.querySelector('video')
    const ctx = new AudioContext()
    const src = ctx.createMediaElementSource(video)
    const split = ctx.createChannelSplitter(2)
    const l = ctx.createAnalyser()
    const r = ctx.createAnalyser()
    l.fftSize = r.fftSize = 8192
    src.connect(split)
    split.connect(l, 0)
    split.connect(r, 1)
    src.connect(ctx.destination)
    await ctx.resume()
    const peak = (an) => {
      const b = new Float32Array(an.frequencyBinCount)
      an.getFloatFrequencyData(b)
      let m = -Infinity
      let at = 0
      for (let i = 1; i < b.length; i++) if (b[i] > m) [m, at] = [b[i], i]
      return Math.round((at * ctx.sampleRate) / an.fftSize)
    }
    window.__measure = () => ({ L: peak(l), R: peak(r), t: Number(video.currentTime.toFixed(2)) })
    await video.play()
  })
}

/** waitForFrequency は左右とも期待の周波数（±12 Hz）になるまで待つ。FFT のビン幅は約 5.9 Hz。 */
async function waitForFrequency(page, want, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  let last
  while (Date.now() < deadline) {
    last = await page.evaluate(() => window.__measure())
    if (Math.abs(last.L - want) <= 12 && Math.abs(last.R - want) <= 12) return { ok: true, last }
    await sleep(250)
  }
  return { ok: false, last }
}

async function runChecks(browser) {
  const page = await openLivePage(browser)
  await startPlaybackWithAnalyser(page)
  const first = await waitForFrequency(page, 440, 20_000)
  if (!first.ok) ng.push(`再生が始まらない（標準の 440 Hz にならない）: ${JSON.stringify(first.last)}`)

  const steps = [
    { choice: 'main', want: 440 },
    { choice: 'sub', want: 880 },
    { choice: 'standard', want: 440 },
    { choice: 'main', want: 440 },
  ]
  log('\n=== ① 音声の切替（主 → 副 → 標準 → 主） ===')
  for (const step of steps) {
    await selectLiveAudio(page, step.choice)
    const reached = await waitForFrequency(page, step.want, 8_000)
    if (!reached.ok) {
      ng.push(`① ${step.choice}: ${step.want} Hz にならない（L/R = ${reached.last.L}/${reached.last.R} Hz）`)
      continue
    }
    const t0 = reached.last.t
    await sleep(DWELL_MS)
    const held = await waitForFrequency(page, step.want, 1_000)
    const after = await page.evaluate(() => window.__measure())
    if (!held.ok) ng.push(`① ${step.choice}: 切り替えた後に ${step.want} Hz が保たれない（L/R = ${after.L}/${after.R}）`)
    if (after.t - t0 < 2) ng.push(`① ${step.choice}: 切り替えの後に再生が進まない（currentTime ${t0} → ${after.t}）`)
    log(`  ${step.choice}: L/R = ${after.L}/${after.R} Hz、currentTime ${t0} → ${after.t}`)
  }

  log('\n=== ② 中継の要求（切替で開き直さない） ===')
  const count = streamRequestsOfService()
  log(`  中継の要求: ${count} 件`)
  if (count !== 1) ng.push(`② 中継の要求が ${count} 件（1 件のはず。切替で開き直している）`)
  await page.close()
}

const browser = await launchBrowser('chromium', { channel: 'chrome' })
try {
  await runChecks(browser)
} catch (err) {
  ng.push(`例外: ${err instanceof Error ? err.message : String(err)}`)
} finally {
  relay.closeAllConnections()
  relay.close()
  closeSync(FIXTURE_FD)
}
await finish(ng, browser)
