// 放送 TS のブラウザ再生でインターレースが解除されているかを実 Chrome で判定する。
//
// jsdom には WebGL2 も requestVideoFrameCallback も無く、解除の結果は画素でしか見えない。
// fixture は ffmpeg で作る合成のインターレース MPEG-2 TS。地上波と同じく 1440×1080・SAR 4:3
// （表示は 1920×1080）で、色の記述も BT.709 にする。上半分は縦縞が横に流れ（59.94p を
// フィールドに織り込んで 29.97i にする）、動く縦縞の縁は解除しなければ 1 行おきの縞になる。
// 下半分は止まった横の濃淡。
//
// 見るのは次の 4 点:
//   ① 解除の canvas が映像の上に、映像と同じ矩形で出る
//   ② 素の映像（canvas を隠した画面）は縞が出ている（fixture が縞を作れていることの確認）
//   ③ canvas が見えている画面の縞は、素の映像の 1/3 未満
//   ④ 下半分の濃淡の列ごとの明るさが、素の映像と揃う（絵が横に縮んだりずれたりしない）
//
// 縞の量は、上半分の中央を写した輝度の「上下の行の平均との差」の平均で測る。
// ffmpeg が無い環境ではこの判定だけを skip として終了する。
//
//   cd web && corepack pnpm build
//   corepack pnpm preview --port 4173 --strictPort &
//   E2E_URL=http://localhost:4173 node e2e/run.mjs ts-deinterlace
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { ListRecordingsResponseItem } from '../src/api/zod.ts'
import {
  finish,
  installApiStubs,
  launchBrowser,
  log,
  recordingMedia,
  sseKeepAlive,
  validateFixturesOrExit,
  verifyBundleMatchesOrExit,
} from './lib.mjs'

const URL_BASE = process.env.E2E_URL ?? 'http://localhost:4173'
const RECORDING_ID = 1
const TS_URL = `/api/media/stores/takamatsu/recordings/${RECORDING_ID}/ts/v1`
// ③ の上限。素の映像に対する比。
const MAX_COMB_RATIO = 1 / 3
// ② の下限。これより小さいと fixture が縞を作れておらず、③ が空虚に通る。
const MIN_RAW_COMB = 8
// ④ の上限（0〜255）。列ごとの明るさの差の平均。横に 3/4 に縮むと 30 を超える。
const MAX_PROFILE_DIFF = 4
const ng = []

const startedAt = new Date(Date.now() - 60_000).toISOString()
const recording = {
  id: RECORDING_ID,
  site: 'default',
  source: 'manual',
  serviceName: 'テスト局',
  channelType: 'GR',
  channel: '27',
  networkId: 32678,
  serviceId: 5168,
  eventId: 1,
  title: 'インターレース解除の確認',
  startAt: startedAt,
  startedAt,
  endedAt: new Date(Date.now() - 50_000).toISOString(),
  createdAt: startedAt,
  durationMs: 10_000,
  status: 'finished',
  keepOriginal: 'always',
  cmDetection: { state: 'disabled' },
  media: { ...recordingMedia(RECORDING_ID), playbackUrl: TS_URL },
  encodeProfiles: [],
  encodedAssets: [],
  sizeBytes: 1_000_000,
}

function makeFixture() {
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' })
  } catch {
    return undefined
  }
  const out = path.join(mkdtempSync(path.join(os.tmpdir(), 'ts-deinterlace-')), 'interlaced.ts')
  execFileSync(
    'ffmpeg',
    [
      '-y',
      '-f', 'lavfi', '-i', 'color=c=black:s=1440x1080:r=60000/1001',
      '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo',
      '-t', '10',
      '-vf', "format=yuv420p,geq=lum='if(lt(Y\\,H/2)\\,if(gt(mod(X+T*600\\,40)\\,20)\\,235\\,16)\\,16+219*X/W)':cb=128:cr=128,tinterlace=mode=interleave_top,setfield=tff,setsar=4/3",
      '-c:v', 'mpeg2video', '-b:v', '15M', '-flags', '+ilme+ildct', '-g', '15',
      '-bsf:v', 'mpeg2_metadata=colour_primaries=1:transfer_characteristics=1:matrix_coefficients=1:display_aspect_ratio=16/9',
      '-c:a', 'aac', '-b:a', '128k',
      '-f', 'mpegts', out,
    ],
    { stdio: 'ignore' },
  )
  return existsSync(out) ? out : undefined
}

function rangeResponse(route, bytes, contentType) {
  const range = /bytes=(\d+)-(\d*)/.exec(route.request().headers().range ?? '')
  if (!range) return route.fulfill({ status: 200, contentType, body: bytes, headers: { 'Accept-Ranges': 'bytes' } })
  const start = Number(range[1])
  if (start >= bytes.length) {
    return route.fulfill({ status: 416, headers: { 'Content-Range': `bytes */${bytes.length}` } })
  }
  const end = Math.min(range[2] ? Number(range[2]) : bytes.length - 1, bytes.length - 1)
  return route.fulfill({
    status: 206,
    contentType,
    body: bytes.subarray(start, end + 1),
    headers: { 'Accept-Ranges': 'bytes', 'Content-Range': `bytes ${start}-${end}/${bytes.length}` },
  })
}

/** combOf は PNG の輝度について、上下の行の平均との差の平均を返す（0〜255）。 */
async function combOf(page, png) {
  return page.evaluate(async (base64) => {
    const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))
    const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }))
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height)
    const ctx = canvas.getContext('2d')
    ctx.drawImage(bitmap, 0, 0)
    const { data, width, height } = ctx.getImageData(0, 0, bitmap.width, bitmap.height)
    const luma = (x, y) => {
      const i = (y * width + x) * 4
      return 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2]
    }
    let sum = 0
    let count = 0
    for (let y = 1; y < height - 1; y++) {
      for (let x = 0; x < width; x++) {
        sum += Math.abs(luma(x, y) - (luma(x, y - 1) + luma(x, y + 1)) / 2)
        count++
      }
    }
    return sum / count
  }, png.toString('base64'))
}

/** profileOf は PNG の輝度を列ごとに平均した配列を返す。 */
async function profileOf(page, png) {
  return page.evaluate(async (base64) => {
    const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))
    const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }))
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height)
    const ctx = canvas.getContext('2d')
    ctx.drawImage(bitmap, 0, 0)
    const { data, width, height } = ctx.getImageData(0, 0, bitmap.width, bitmap.height)
    const columns = []
    for (let x = 0; x < width; x++) {
      let sum = 0
      for (let y = 0; y < height; y++) {
        const i = (y * width + x) * 4
        sum += 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2]
      }
      columns.push(sum / height)
    }
    return columns
  }, png.toString('base64'))
}

async function apiHandler({ path: apiPath, json, route }) {
  if (apiPath === '/api/sites') return json(['default'])
  if (apiPath === '/api/capabilities') return json({ live: false })
  if (apiPath === '/api/breakers' || apiPath === '/api/encode-profiles' || apiPath === '/api/rules') return json([])
  if (apiPath === '/api/events') return sseKeepAlive(route)
  if (apiPath === '/api/recordings') return json([recording])
  if (apiPath === `/api/recordings/${RECORDING_ID}`) return json(recording)
  if (apiPath === `/api/recordings/${RECORDING_ID}/chapters`) {
    return json({ source: 'auto', version: 'v1', detectionPending: false, spans: [] })
  }
  if (apiPath === TS_URL) return rangeResponse(route, tsBytes, 'video/MP2T')
  if (apiPath.startsWith('/api/media/')) return route.fulfill({ status: 404 })
  if (route.request().method() !== 'GET') return route.fulfill({ status: 204 })
  return json([])
}

log(`URL: ${URL_BASE}`)
await validateFixturesOrExit([['recording', ListRecordingsResponseItem, recording]], ng)
await verifyBundleMatchesOrExit(URL_BASE, ng)

const fixture = makeFixture()
if (fixture === undefined) {
  log('  ffmpeg が無いため、インターレース解除の実ブラウザ判定は測れない（skip）')
  await finish(ng)
}
const tsBytes = readFileSync(fixture)

// 放送 TS の再生は H.264 の MSE に頼るので、実 Chrome で測る。
const browser = await launchBrowser('chromium', { channel: 'chrome', args: ['--autoplay-policy=no-user-gesture-required'] })
// 1080 行を縮めて写すと縞がぼけるので、映像の行数より多い画素で写す。
const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2, locale: 'ja-JP', timezoneId: 'Asia/Tokyo' })
const page = await context.newPage()
await installApiStubs(page, apiHandler)
await page.goto(`${URL_BASE}/recordings/${RECORDING_ID}`, { waitUntil: 'domcontentloaded' })
await page.getByRole('button', { name: '再生', exact: true }).first().click({ timeout: 15000 })
await page.waitForFunction(() => {
  const video = document.querySelector('video')
  return video !== null && !video.paused && video.currentTime > 3
}, undefined, { timeout: 30000 })
await page.evaluate(() => document.querySelector('video')?.pause())
await page.waitForTimeout(500)

log('① 解除の canvas が映像と同じ矩形で上に出る')
const rects = await page.evaluate(() => {
  const video = document.querySelector('video')
  const canvas = video?.nextElementSibling
  if (!(canvas instanceof HTMLCanvasElement)) return null
  const box = (el) => {
    const r = el.getBoundingClientRect()
    return [r.left, r.top, r.width, r.height].map(Math.round)
  }
  return { video: box(video), canvas: box(canvas), visibility: getComputedStyle(canvas).visibility }
})
if (rects === null) {
  ng.push('① 映像の直後に解除の canvas が無い')
  await finish(ng, browser)
}
if (rects.visibility !== 'visible' || rects.video.join() !== rects.canvas.join()) {
  ng.push(`① canvas が映像と重なっていない: ${JSON.stringify(rects)}`)
}

// 縞は上半分の中央、濃淡は下半分の操作バーより上を写す。
const [left, top, width, height] = rects.video
const combClip = { x: left + width / 4, y: top + height / 8, width: width / 2, height: height / 4 }
const profileClip = { x: left, y: top + (height * 9) / 16, width, height: height / 8 }
const shown = await combOf(page, await page.screenshot({ clip: combClip }))
const shownProfile = await profileOf(page, await page.screenshot({ clip: profileClip }))
await page.evaluate(() => {
  const canvas = document.querySelector('video')?.nextElementSibling
  if (canvas instanceof HTMLElement) canvas.style.visibility = 'hidden'
})
const raw = await combOf(page, await page.screenshot({ clip: combClip }))
const rawProfile = await profileOf(page, await page.screenshot({ clip: profileClip }))
const profileDiff = rawProfile.reduce((sum, v, i) => sum + Math.abs(v - shownProfile[i]), 0) / rawProfile.length
log(`  縞の量: 素の映像 ${raw.toFixed(2)}、解除後 ${shown.toFixed(2)}`)

log('② 素の映像は縞が出ている')
if (raw < MIN_RAW_COMB) ng.push(`② 素の映像の縞が ${raw.toFixed(2)} で ${MIN_RAW_COMB} 未満（fixture が縞を作れていない）`)

log('③ 解除後の縞は素の映像の 1/3 未満')
if (!(shown < raw * MAX_COMB_RATIO)) ng.push(`③ 解除後の縞 ${shown.toFixed(2)} が素の映像 ${raw.toFixed(2)} の 1/3 以上`)

log(`④ 濃淡の列ごとの明るさが素の映像と揃う（差の平均 ${profileDiff.toFixed(2)}）`)
if (!(profileDiff < MAX_PROFILE_DIFF)) ng.push(`④ 濃淡の列ごとの明るさの差 ${profileDiff.toFixed(2)} が ${MAX_PROFILE_DIFF} 以上（絵が横に縮むかずれている）`)

await finish(ng, browser)
