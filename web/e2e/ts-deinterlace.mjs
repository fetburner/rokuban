// 放送 TS のインターレース解除を、合成のインターレース TS を実 Chrome で再生して画素で判定する。
// 判定の中身と fixture の形の理由は checks/playback.md §放送 TS のインターレース解除にある。
// ffmpeg が無い環境ではこの判定だけを skip として終了する。
//   cd web && pnpm build
//   pnpm preview --port 4391 --strictPort &
//   E2E_URL=http://localhost:4391 node e2e/run.mjs ts-deinterlace
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { ListRecordingsResponseItem } from '../src/api/zod.ts'
import {
  finish,
  fulfillRange,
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
const RECORDING_ID = 1
const TS_URL = recordingTsUrl(RECORDING_ID)
// ③ の上限。素の映像に対する比。
const MAX_COMB_RATIO = 1 / 3
// ② の下限。これより小さいと fixture が縞を作れておらず、③ が空虚に通る。
const MIN_RAW_COMB = 8
// ④ の上限（0〜255）。列ごとの明るさの差の平均。横に 3/4 に縮むと 30 を超える。
const MAX_PROFILE_DIFF = 4
// ⑤ で通知を渡した回数の下限。1 回しか描かないと、前のフレームとの比較が起きない。
const MIN_GAP_DELIVERIES = 2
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
  media: recordingMedia(RECORDING_ID, [], { playbackUrl: TS_URL }),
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

/**
 * dropEvenFrameNotifications は init script で動かす。requestVideoFrameCallback の通知のうち presentedFrames が
 * 偶数のものを呼び出し元へ渡さず、次の通知を待ち直す。渡る通知の間隔は常に偶数フレームになる。
 * fixture の縞は 2 フレームで元の絵に戻る（フレームごとに 20 px 動き、周期は 40 px）ので、偶数フレーム前の絵と
 * 比べると動きが 0 に見える。CI の Linux では実際に、通知が数フレーム飛ぶ。
 */
function dropEvenFrameNotifications() {
  const proto = HTMLVideoElement.prototype
  const request = proto.requestVideoFrameCallback
  const cancel = proto.cancelVideoFrameCallback
  // 呼び出し元に返した id から、今待っている本物の id へ。
  const waiting = new Map()
  // 呼び出し元の関数ごとに、通知を渡した回数。
  const delivered = new Map()
  let issued = 0
  window.__frameNotifications = {
    swallowed: 0,
    mostDelivered: () => Math.max(0, ...delivered.values()),
  }
  proto.requestVideoFrameCallback = function (callback) {
    const id = ++issued
    const wait = () => waiting.set(id, request.call(this, (now, metadata) => {
      if (metadata.presentedFrames % 2 === 0) {
        window.__frameNotifications.swallowed++
        wait()
        return
      }
      waiting.delete(id)
      delivered.set(callback, (delivered.get(callback) ?? 0) + 1)
      callback(now, metadata)
    }))
    wait()
    return id
  }
  proto.cancelVideoFrameCallback = function (id) {
    cancel.call(this, waiting.get(id) ?? id)
    waiting.delete(id)
  }
}

/** boxesOf は映像と、その直後にある解除の canvas の矩形と表示状態を返す。canvas が無ければ null。 */
function boxesOf(page) {
  return page.evaluate(() => {
    const video = document.querySelector('video')
    const canvas = video?.nextElementSibling
    if (!(canvas instanceof HTMLCanvasElement)) return null
    const box = (el) => {
      const r = el.getBoundingClientRect()
      return [r.left, r.top, r.width, r.height].map(Math.round)
    }
    return { video: box(video), canvas: box(canvas), visibility: getComputedStyle(canvas).visibility }
  })
}

/** hideCanvas は解除の canvas を隠し、素の映像を見せる。 */
function hideCanvas(page) {
  return page.evaluate(() => {
    const canvas = document.querySelector('video')?.nextElementSibling
    if (canvas instanceof HTMLElement) canvas.style.visibility = 'hidden'
  })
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
  if (apiPath === TS_URL) return fulfillRange(route, tsBytes, 'video/MP2T')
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
/**
 * openPaused は録画の詳細を開いて再生し、映像が止まった後で一時停止した page を返す。
 * 1080 行を縮めて写すと縞がぼけるので、映像の行数より多い画素で写す。
 */
async function openPaused(initScript) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2, locale: 'ja-JP', timezoneId: 'Asia/Tokyo' })
  const page = await context.newPage()
  if (initScript) await page.addInitScript(initScript)
  await installApiStubs(page, apiHandler)
  await page.goto(`${URL_BASE}/recordings/${RECORDING_ID}`, { waitUntil: 'domcontentloaded' })
  await page.getByRole('button', { name: '再生', exact: true }).first().click({ timeout: 15000 })
  await page.waitForFunction(() => {
    const video = document.querySelector('video')
    return video !== null && !video.paused && video.currentTime > 3
  }, undefined, { timeout: 30000 })
  await page.evaluate(() => document.querySelector('video')?.pause())
  await page.waitForTimeout(500)
  return page
}

const page = await openPaused()

log('① 解除の canvas が映像と同じ矩形で上に出る')
const rects = await boxesOf(page)
if (rects === null) {
  ng.push('① 映像の直後に解除の canvas が無い')
  log('⑤ 通知が偶数フレームおきに飛んでも、解除後の縞は素の映像の 1/3 未満')
await page.context().close()
const gapPage = await openPaused(dropEvenFrameNotifications)
const gapRects = await boxesOf(gapPage)
if (gapRects === null || gapRects.visibility !== 'visible' || gapRects.video.join() !== rects.video.join() || gapRects.canvas.join() !== rects.video.join()) {
  ng.push(`⑤ canvas が映像と重なっていない: ${JSON.stringify(gapRects)}`)
  await finish(ng, browser)
}
const notifications = await gapPage.evaluate(() => ({ swallowed: window.__frameNotifications.swallowed, mostDelivered: window.__frameNotifications.mostDelivered() }))
const gapShown = await combOf(gapPage, await gapPage.screenshot({ clip: combClip }))
await hideCanvas(gapPage)
const gapRaw = await combOf(gapPage, await gapPage.screenshot({ clip: combClip }))
log(`  縞の量: 素の映像 ${gapRaw.toFixed(2)}、解除後 ${gapShown.toFixed(2)}（捨てた通知 ${notifications.swallowed}、最も多く渡した関数の回数 ${notifications.mostDelivered}）`)
if (notifications.swallowed === 0 || notifications.mostDelivered < MIN_GAP_DELIVERIES) {
  ng.push(`⑤ 偶数フレームの通知を捨てる前提が成り立っていない（捨てた ${notifications.swallowed}、最も多く渡した関数の回数 ${notifications.mostDelivered}）。縞が残る経路を通らず、判定が空虚に通る`)
}
if (gapRaw < MIN_RAW_COMB) ng.push(`⑤ 素の映像の縞が ${gapRaw.toFixed(2)} で ${MIN_RAW_COMB} 未満（fixture が縞を作れていない）`)
if (!(gapShown < gapRaw * MAX_COMB_RATIO)) ng.push(`⑤ 解除後の縞 ${gapShown.toFixed(2)} が素の映像 ${gapRaw.toFixed(2)} の 1/3 以上（偶数フレーム前の絵を動き 0 と見て縞が残る）`)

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
await hideCanvas(page)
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

log('⑤ 通知が偶数フレームおきに飛んでも、解除後の縞は素の映像の 1/3 未満')
await page.context().close()
const gapPage = await openPaused(dropEvenFrameNotifications)
const gapRects = await boxesOf(gapPage)
if (gapRects === null || gapRects.visibility !== 'visible' || gapRects.video.join() !== rects.video.join() || gapRects.canvas.join() !== rects.video.join()) {
  ng.push(`⑤ canvas が映像と重なっていない: ${JSON.stringify(gapRects)}`)
  await finish(ng, browser)
}
const notifications = await gapPage.evaluate(() => ({ swallowed: window.__frameNotifications.swallowed, mostDelivered: window.__frameNotifications.mostDelivered() }))
const gapShown = await combOf(gapPage, await gapPage.screenshot({ clip: combClip }))
await hideCanvas(gapPage)
const gapRaw = await combOf(gapPage, await gapPage.screenshot({ clip: combClip }))
log(`  縞の量: 素の映像 ${gapRaw.toFixed(2)}、解除後 ${gapShown.toFixed(2)}（捨てた通知 ${notifications.swallowed}、最も多く渡した関数の回数 ${notifications.mostDelivered}）`)
if (notifications.swallowed === 0 || notifications.mostDelivered < MIN_GAP_DELIVERIES) {
  ng.push(`⑤ 偶数フレームの通知を捨てる前提が成り立っていない（捨てた ${notifications.swallowed}、最も多く渡した関数の回数 ${notifications.mostDelivered}）。縞が残る経路を通らず、判定が空虚に通る`)
}
if (gapRaw < MIN_RAW_COMB) ng.push(`⑤ 素の映像の縞が ${gapRaw.toFixed(2)} で ${MIN_RAW_COMB} 未満（fixture が縞を作れていない）`)
if (!(gapShown < gapRaw * MAX_COMB_RATIO)) ng.push(`⑤ 解除後の縞 ${gapShown.toFixed(2)} が素の映像 ${gapRaw.toFixed(2)} の 1/3 以上（偶数フレーム前の絵を動き 0 と見て縞が残る）`)

await finish(ng, browser)
