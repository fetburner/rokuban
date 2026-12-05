// e2e-needs: manual
// ライブ中継の遅延を測る（方法 1）。実バイナリの中継（rokuban --roles api,streamer）を通し、
// mirakc はこのスクリプトのフェイク（実時間の速度で合成 TS を配る）に向ける。
//
// 測るもの: 各フレームが mirakc から送り出される時刻（フェイクが記録する、そのフレームの
// 最後のバイトまでを書き終えた実時刻）と、Chrome がそのフレームを提示した時刻
// （requestVideoFrameCallback）の差。フレーム番号は映像の上端 60 px に置いた 24 bit の
// 棒グラフ（列 60 px ごとに白 = 1 / 黒 = 0）から読む。フェイクが実時間に追いついていた
// ことは writeLagMs（予定時刻からの書き込みの遅れ）で確かめる。
//
// 中継の遅れを確かめるため、フェイクに固定の遅れ（DELAY_MS）を足せる。既知の遅れを足して
// 中央値が同じ量だけ増えることを、測定の妥当性の確認にする。
//
// 環境変数:
//   E2E_URL      必須。起動済みの rokuban の URL（例 http://127.0.0.1:40990）
//   CLIP         必須。合成 TS のパス（ffmpeg の生成コマンドは docs/frontend/live/metrics.md）
//   DURATION_SEC 測る長さ（既定 180）
//   DELAY_MS     フェイクが足す遅れ（既定 0）
//   MIRAKC_PORT  フェイク mirakc の待ち受け（既定 40981。rokuban の mirakcs の url と合わせる）
//   PROXY_PORT   ページと /api の中継口（既定 18488）
//   OUT          結果 JSON の書き出し先（省略時は標準出力だけ）
//
// 実行: cd web && E2E_URL=... CLIP=... node e2e/live-relay-latency.mjs
import http from 'node:http'
import fs from 'node:fs'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'

const here = path.dirname(fileURLToPath(import.meta.url))
const webRoot = path.resolve(here, '..')
const env = process.env
const relayURL = env.E2E_URL
const clip = env.CLIP
if (!relayURL || !clip) throw new Error('E2E_URL と CLIP が要る（ファイル冒頭の説明を見る）')
const durationSec = Number(env.DURATION_SEC ?? 180)
const delayMs = Number(env.DELAY_MS ?? 0)
const mirakcPort = Number(env.MIRAKC_PORT ?? 40981)
const proxyPort = Number(env.PROXY_PORT ?? 18488)
const serviceSI = { networkId: 1, serviceId: 1 }
// programid.ServiceID(networkID, serviceID) = networkID*100000 + serviceID
const mirakcServiceID = serviceSI.networkId * 100000 + serviceSI.serviceId
const streamPath = `/api/sites/default/networks/${serviceSI.networkId}/services/${serviceSI.serviceId}/live/stream`
const frameTicks = 3003 // 90 kHz の 29.97 fps 1 枚分
const warmupFrames = 300 // 最初の 10 秒は立ち上がりとして捨てる
const chunkBytes = 47000 // 188 の倍数（250 パケット）。約 25 ms 分

// 合成 TS の長さと各映像パケットの位置（バイト）とフレーム番号を ffprobe から得る。
const probe = (args) => execFileSync('ffprobe', ['-v', 'error', ...args], { encoding: 'utf8' })
const duration = Number(JSON.parse(probe(['-show_entries', 'format=duration', '-of', 'json', clip])).format.duration)
const sizeBytes = fs.statSync(clip).size
const bytesPerMs = sizeBytes / (duration * 1000)
const videoPackets = JSON.parse(probe(['-select_streams', 'v', '-show_entries', 'packet=pos,pts', '-of', 'json', clip])).packets
// フレーム番号の基準は全映像パケットの pts の最小値（B フレームでデコード順の先頭が表示順の先頭とは限らない）。
const pts0 = Math.min(...videoPackets.map((packet) => Number(packet.pts)))
// フレーム n は、その表示パケットの先頭 pos から、デコード順で次の映像パケットの pos まで（最後は終端）。
const frameSpan = new Map()
videoPackets.forEach((packet, i) => {
  const n = Math.round((Number(packet.pts) - pts0) / frameTicks)
  const end = i + 1 < videoPackets.length ? Number(videoPackets[i + 1].pos) : sizeBytes
  if (!frameSpan.has(n)) frameSpan.set(n, { pos: Number(packet.pos), end })
})

// フェイク mirakc: 最初の要求の時刻を t0 とし、バイト x を t0 + delay + x / bytesPerMs の予定で送る。
// 送り出しの実時刻は write のコールバック（バイトがソケットへ渡った時刻）で記録する。
let t0 = null
let stopping = false
const clipFD = fs.openSync(clip, 'r')
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const written = [] // { end: 書き終えた位置（バイト）, at: 実時刻（epoch ms） }
const writeLagsMs = [] // 予定時刻からの遅れ（実時刻 − 予定時刻）
const mirakc = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x')
  if (url.pathname !== `/api/services/${mirakcServiceID}/stream`) {
    res.writeHead(404).end()
    return
  }
  if (t0 === null) t0 = Date.now()
  console.error(`fake mirakc: stream requested at ${new Date(t0).toISOString()}`)
  res.writeHead(200, { 'content-type': 'video/mp2t' })
  let closed = false
  res.on('close', () => { closed = true })
  for (let off = 0; off < sizeBytes && !closed; off += chunkBytes) {
    const due = t0 + delayMs + off / bytesPerMs
    const wait = due - Date.now()
    if (wait > 0) await sleep(wait)
    if (stopping) break
    writeLagsMs.push(Date.now() - due)
    const len = Math.min(chunkBytes, sizeBytes - off)
    const buf = Buffer.alloc(len)
    fs.readSync(clipFD, buf, 0, len, off)
    const end = off + len
    const accepted = res.write(buf, () => { written.push({ end, at: Date.now() }) })
    if (!accepted) await once(res, 'drain')
  }
  res.end()
})
mirakc.listen(mirakcPort, '127.0.0.1')

// 中継口: / はページ、/player/ は vendored の player、/api/ は実 rokuban へ素通しで転送する。
const playerDist = path.join(webRoot, 'node_modules/@mpeg2toh264/player/dist')
const page = `<!doctype html><meta charset="utf-8"><video id="v" muted playsinline></video>
<script type="module">
import { Mpeg2TsPlayer } from '/player/index.js'
const video = document.getElementById('v')
const rows = []
window.__rows = rows
window.__events = []
const player = new Mpeg2TsPlayer(video, { openGopRecovery: 'recovery-point', follow: false, zeroAtFirstVideo: true })
player.addEventListener('statechange', (e) => window.__events.push({ at: Date.now(), state: e.detail.state }))
player.addEventListener('error', (e) => window.__events.push({ at: Date.now(), error: String(e.detail?.error?.message ?? '') }))
const canvas = document.createElement('canvas')
canvas.width = 1440
canvas.height = 60
const ctx = canvas.getContext('2d', { willReadFrequently: true })
function frameNumber() {
  ctx.drawImage(video, 0, 0, 1440, 60, 0, 0, 1440, 60)
  const px = ctx.getImageData(0, 0, 1440, 60).data
  let n = 0
  for (let bit = 0; bit < 24; bit++) {
    const i = (30 * 1440 + 60 * bit + 30) * 4
    if ((px[i] + px[i + 1] + px[i + 2]) / 3 > 128) n += 2 ** bit
  }
  return n
}
function bufferAhead() {
  const b = video.buffered
  return b.length ? Math.max(0, b.end(b.length - 1) - video.currentTime) : 0
}
function onFrame() {
  rows.push({ n: frameNumber(), recv: performance.timeOrigin + performance.now(), buf: bufferAhead() })
  if (!window.__deadline || Date.now() < window.__deadline) video.requestVideoFrameCallback(onFrame)
  else window.__done = true
}
video.requestVideoFrameCallback(onFrame)
player.load('${streamPath}').then(() => video.play()).catch((err) => window.__events.push({ at: Date.now(), load: String(err?.message ?? err) }))
</script>`
const proxy = http.createServer((req, res) => {
  if (req.url === '/' || req.url === '/index.html') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(page)
    return
  }
  if (req.url.startsWith('/player/')) {
    const file = path.join(playerDist, req.url.slice('/player/'.length).split('?')[0])
    if (file.startsWith(playerDist + path.sep) && fs.existsSync(file) && fs.statSync(file).isFile()) {
      const types = { '.js': 'text/javascript', '.wasm': 'application/wasm', '.css': 'text/css' }
      res.writeHead(200, { 'content-type': types[path.extname(file)] ?? 'application/octet-stream' })
      fs.createReadStream(file).pipe(res)
      return
    }
    res.writeHead(404).end()
    return
  }
  if (req.url.startsWith('/api/')) {
    const target = new URL(relayURL)
    const upstream = http.request({
      host: target.hostname,
      port: target.port,
      path: req.url,
      method: req.method,
      headers: { ...req.headers, host: target.host },
    }, (up) => {
      res.writeHead(up.statusCode ?? 502, up.headers)
      up.pipe(res)
    })
    upstream.on('error', () => { if (!res.headersSent) res.writeHead(502) ; res.end() })
    req.pipe(upstream)
    return
  }
  res.writeHead(404).end()
})
proxy.listen(proxyPort, '127.0.0.1')

const browser = await chromium.launch({ channel: 'chrome', args: ['--autoplay-policy=no-user-gesture-required'] })
let result
try {
  const tab = await browser.newPage()
  tab.on('pageerror', (e) => console.error('pageerror:', e.message))
  tab.on('console', (m) => console.error('console:', m.text()))
  tab.on('requestfailed', (r) => console.error('requestfailed:', r.url(), r.failure()?.errorText))
  await tab.goto(`http://127.0.0.1:${proxyPort}/`)
  // フェイクへの最初の要求で t0 が決まる。測る窓の終わりをページに渡す。
  while (t0 === null) await sleep(100)
  await tab.evaluate((deadline) => { window.__deadline = deadline }, t0 + delayMs + durationSec * 1000)
  await tab.waitForFunction(() => window.__done === true, null, { timeout: (durationSec + 60) * 1000, polling: 500 })
  const rows = await tab.evaluate(() => window.__rows)
  const events = await tab.evaluate(() => window.__events)
  const chromeVersion = browser.version()

  // フレームごとに最初に提示された時刻を取る。送出時刻は、そのフレームの最後のバイトまでを
  // フェイクが書き終えた実時刻（write のコールバック）。written は位置の昇順なので二分探索する。
  const sentAt = (end) => {
    let lo = 0
    let hi = written.length - 1
    if (hi < 0 || written[hi].end < end) return null
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (written[mid].end >= end) hi = mid
      else lo = mid + 1
    }
    return written[lo].at
  }
  const firstSeen = new Map()
  for (const row of rows) if (!firstSeen.has(row.n)) firstSeen.set(row.n, row)
  const latencies = []
  const buffers = []
  let duplicates = 0
  let skipped = 0
  let previous = null
  let noSendTime = 0
  for (const [n, row] of firstSeen) {
    if (previous !== null && n < previous) duplicates += 1
    if (previous !== null && n > previous + 1) skipped += n - previous - 1
    previous = n
    const span = frameSpan.get(n)
    if (span === undefined || n < warmupFrames) continue
    const at = sentAt(span.end)
    if (at === null) {
      noSendTime += 1
      continue
    }
    // 注入した遅れ（DELAY_MS）は mirakc の外で足すので、送り出し時刻からは除く。除かないと、
    // 遅れを足したぶんが送り出し時刻にも乗って、遅れの測定が相殺されてしまう（2 s 注入で +4 ms になった）。
    latencies.push(row.recv - (at - delayMs))
    buffers.push(row.buf)
  }
  writeLagsMs.sort((a, b) => a - b)
  const quantile = (xs, q) => {
    const sorted = [...xs].sort((a, b) => a - b)
    return sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] : null
  }
  result = {
    date: new Date().toISOString(),
    chromeVersion,
    clip,
    durationSec,
    delayMs,
    framesMeasured: latencies.length,
    framesShown: firstSeen.size,
    skippedFrames: skipped,
    backwardJumps: duplicates,
    framesWithoutSendTime: noSendTime,
    latencyMs: { median: quantile(latencies, 0.5), p95: quantile(latencies, 0.95) },
    bufferSec: { median: quantile(buffers, 0.5), p95: quantile(buffers, 0.95) },
    // フェイクの書き込みが予定時刻に対して遅れた量（実時刻 − 予定時刻）。0 に近いほど実時間に追いついていた。
    writeLagMs: { median: quantile(writeLagsMs, 0.5), max: writeLagsMs.at(-1) ?? null },
    events,
  }
} finally {
  await browser.close()
  stopping = true
  mirakc.closeAllConnections()
  mirakc.close()
  proxy.close()
  await sleep(100)
  fs.closeSync(clipFD)
}
const text = JSON.stringify(result, null, 2)
if (env.OUT) fs.writeFileSync(env.OUT, text + '\n')
console.log(text)
// フェイクの送出が待機中のタイマーを残すことがあるので、明示的に終わる。
process.exit(0)
