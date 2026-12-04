// e2e-needs: s3
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import os from 'node:os'
import path from 'node:path'

import { createPlaywrightAdapter } from './lib.mjs'
import {
  S3_URL,
  createS3ThrottleProxyServer,
  createS3FixtureClient,
  listenFixtureServer as listen,
  makeS3Video,
  startStreamerFixture,
  stopStreamerFixture,
  waitForFixture,
  waitForRustFS,
} from './s3-fixture.mjs'

const { request: s3Request } = createS3FixtureClient()
const RUN_ID = randomUUID().replace(/-/g, '').slice(0, 12)
const BUCKET = 'rokuban-proxy-' + RUN_ID
const KEY = 'encoded/s3-proxy-' + RUN_ID + '.mp4'
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const STREAMER_PORT = 4176
const S3_PROXY_PORT = 4175
const PAGE_PORT = 4174
// 一時停止からの再開は 2 つの状態で見る。(a) すぐ再開し、開いたままの同じ応答を読み続ける。
// (b) ブラウザが一時停止中の応答を手放した（streamer と proxy で観測する）後に再開し、途中位置の Range GET が新しい proxy 側の接続で RustFS まで届くことを見る。
// (b) を固定の時間待ちにしない理由・測定値・見ないものは web/e2e/checks/playback.md の「S3 の中継」にある。
// RELEASE_TIMEOUT_MS までに手放されなければ (b) を作れていないので落とす。
const RELEASE_TIMEOUT_MS = 60000
const SEEK_TARGETS = [40, 80, 120]
const VIDEO_SECONDS = 300
// makeS3Video の目標 bitrate は映像 1,000 kbit/s + 音声 96 kbit/s。合計の 3 倍を上限にして、再生より速く先読みしすぎない範囲で Chrome の所要時間を抑える。
const VIDEO_BYTES_PER_SECOND = (1000 + 96) * 1000 / 8 * 3
const BROWSER = process.env.E2E_BROWSER ?? 'chrome'
let streamerOrigin = ''

async function waitFor(fn, label, timeout = 20000) {
  return waitForFixture(fn, label, timeout)
}

/** getStreamerStats は conformance streamer の要求カウンタを返す。 */
async function getStreamerStats() {
  const response = await fetch(streamerOrigin + '/__stats')
  if (!response.ok) throw new Error('streamer request counter returned ' + response.status)
  return response.json()
}

async function getMediaGetRequests() {
  return (await getStreamerStats()).mediaRangeGetRequests
}

/** rangeStart は `bytes=N-` の N を返す。それ以外の形は null。 */
function rangeStart(range) {
  const match = /^bytes=(\d+)-$/.exec(range ?? '')
  return match ? Number(match[1]) : null
}

// video を 640×360 に固定する。全面（960×640）に広げた測定では Chrome が応答を打ち切らず、(b) を作れなかった。間の大きさは未測定。
function pageHTML() {
  return `<!doctype html><meta charset="utf-8"><title>S3 proxy playback</title>
<button id="play">Play / Resume</button><video id="player" muted playsinline preload="metadata" style="width:640px;height:360px"></video>
<script>
(() => {
 const video = document.querySelector('#player');
 const state = window.__state = { metadata: false, playing: false, paused: false, seekedCount: 0, mediaError: null, currentTime: 0, restoreTarget: null, pausedAt: null, minTimeSinceResume: null };
 video.addEventListener('loadedmetadata', () => {
   state.metadata = true; state.duration = video.duration;
   const saved = Number(localStorage.getItem('s3-proxy-resume'));
   if (Number.isFinite(saved) && saved > 0) { state.restoreTarget = saved; video.currentTime = saved; }
 });
 video.addEventListener('timeupdate', () => {
   state.currentTime = video.currentTime;
   if (state.minTimeSinceResume !== null) state.minTimeSinceResume = Math.min(state.minTimeSinceResume, video.currentTime);
 });
 video.addEventListener('playing', () => { state.playing = true; state.paused = false; });
 video.addEventListener('pause', () => { state.paused = true; state.playing = false; state.pausedAt = video.currentTime; });
 video.addEventListener('seeked', () => { state.seekedCount++; state.seekedAt = performance.now(); state.currentTime = video.currentTime; });
 video.addEventListener('error', () => { state.mediaError = { code: video.error && video.error.code, message: video.error && video.error.message }; });
 document.querySelector('#play').addEventListener('click', () => video.play().catch((error) => { state.playError = String(error); }));
 window.seekTo = (seconds) => { state.seekedCount = 0; state.seekStartedAt = performance.now(); video.currentTime = seconds; };
 window.isBuffered = (seconds) => Array.from({ length: video.buffered.length }, (_, index) => [video.buffered.start(index), video.buffered.end(index)])
   .some(([start, end]) => seconds >= start && seconds <= end);
 window.bufferedEndAt = (seconds) => {
   for (let index = 0; index < video.buffered.length; index++) {
     if (seconds >= video.buffered.start(index) && seconds <= video.buffered.end(index)) return video.buffered.end(index);
   }
   return null;
 };
 window.savePosition = () => { localStorage.setItem('s3-proxy-resume', String(video.currentTime)); return video.currentTime; };
 window.pausePlayback = () => { state.pausedAt = null; video.pause(); };
 window.markResume = () => { state.minTimeSinceResume = video.currentTime; };
 video.src = 'http://127.0.0.1:${STREAMER_PORT}/api/media/recordings/__RECORDING__/file?profile=s3conformance';
})();
</script>`
}

/**
 * pauseAndResume は一時停止の成立と位置を確かめてから再開し、位置が進むことを確かめる。
 * waitWhilePaused は一時停止中に (b) の状態を作って観測する。返す値は再開後の判定に渡す。
 */
async function pauseAndResume(browser, label, waitWhilePaused = async () => ({})) {
  await browser.evaluate(() => window.pausePlayback())
  await waitFor(async () => browser.evaluate(() => window.__state?.paused && window.__state.pausedAt !== null), label + ': pause')
  const atPause = await browser.evaluate(() => ({ pausedAt: window.__state.pausedAt, currentTime: document.querySelector('#player').currentTime }))
  const held = await waitWhilePaused()
  const beforeResume = await browser.evaluate(() => ({ paused: document.querySelector('#player').paused, currentTime: document.querySelector('#player').currentTime }))
  // 待ちの間に位置が動いたら、再開位置の判定が意味を失う。待ちの前後で読む。
  if (!beforeResume.paused || Math.abs(beforeResume.currentTime - atPause.pausedAt) > 0.05) {
    throw new Error(label + ': position moved while paused: ' + JSON.stringify({ atPause, beforeResume }))
  }
  const resumeFrom = atPause.pausedAt
  const playUntil = Math.max(resumeFrom + 0.5, (held.bufferedEnd ?? 0) + 1)
  await browser.evaluate(() => window.markResume())
  await browser.click('#play')
  // 再生は実時間で resumeFrom から playUntil まで進む必要がある。その時間に 30 秒の余裕を足す。
  await waitFor(async () => browser.evaluate((until) => window.__state?.mediaError || (window.__state?.playing && window.__state.currentTime > until), playUntil), label + ': playback after resume past ' + playUntil.toFixed(2) + 's', 30000 + (playUntil - resumeFrom) * 1000)
  const after = await browser.evaluate(() => ({ currentTime: document.querySelector('#player').currentTime, minTimeSinceResume: window.__state.minTimeSinceResume, mediaError: window.__state.mediaError, playError: window.__state.playError ?? null }))
  if (after.mediaError || after.playError) throw new Error(label + ': media element error after resume: ' + JSON.stringify(after))
  if (after.minTimeSinceResume < resumeFrom - 0.1) {
    throw new Error(label + ': playback did not resume from the paused position: ' + JSON.stringify({ resumeFrom, ...after }))
  }
  return { resumeFrom, playUntil, held, after }
}

async function main() {
  if (S3_URL.protocol !== 'http:') throw new Error('E2E_S3_URL must use http for local RustFS')
  if (BROWSER !== 'chrome' && BROWSER !== 'webkit') throw new Error('E2E_BROWSER must be chrome or webkit')
  const binary = process.env.E2E_STREAMER_FIXTURE_BINARY
  if (!binary) throw new Error('E2E_STREAMER_FIXTURE_BINARY is required')
  await waitForRustFS()
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'rokuban-s3-proxy-'))
  const videoFile = makeS3Video(tempDir, { fileName: 'proxy.mp4', duration: VIDEO_SECONDS, tone: 440, constrained: false })
  const video = await readFile(videoFile)
  let browser
  let streamer
  let s3ProxyServer
  let pageServer
  let pageOrigin = ''
  let recordingID = 0
  // proxyRequests は streamer→proxy の要求を順に持つ。socket は要求が乗った接続の通し番号。
  const proxyRequests = []
  const socketIDs = new WeakMap()
  let socketSeq = 0
  const mediaPath = '/' + BUCKET + '/' + KEY
  const openProxyConnections = () => new Promise((resolve, reject) => s3ProxyServer.getConnections((error, count) => error ? reject(error) : resolve(count)))
  try {
    await s3Request('PUT', '/' + BUCKET)
    await s3Request('PUT', '/' + BUCKET + '/' + KEY, video, { 'content-type': 'video/mp4' })
    s3ProxyServer = createS3ThrottleProxyServer({
      buckets: [BUCKET],
      bytesPerSecond: VIDEO_BYTES_PER_SECOND,
      shouldThrottle: (url, request) => request.method === 'GET' && url.pathname === mediaPath,
      onRequest: ({ request, url }) => {
        if (!socketIDs.has(request.socket)) socketIDs.set(request.socket, ++socketSeq)
        const record = { method: request.method, media: url.pathname === mediaPath, range: request.headers.range ?? null, socket: socketIDs.get(request.socket), status: null, contentRange: null, closed: false, finished: false }
        proxyRequests.push(record)
        return record
      },
      onResponse: (record, upstream) => {
        record.status = upstream.statusCode
        record.contentRange = upstream.headers['content-range'] ?? null
      },
      onClose: (record, { finished }) => {
        record.closed = true
        record.finished = finished
      },
    })
    const s3ProxyOrigin = await listen(s3ProxyServer, S3_PROXY_PORT)
    const started = await startStreamerFixture({
      binary,
      repoRoot: REPO_ROOT,
      bucket: BUCKET,
      key: KEY,
      size: video.length,
      endpoint: s3ProxyOrigin,
      extraEnv: { E2E_S3_DELIVERY: 'proxy' },
    })
    streamer = started.child
    recordingID = started.recordingID

    const mediaURL = 'http://127.0.0.1:' + STREAMER_PORT + '/api/media/recordings/' + recordingID + '/file?profile=s3conformance'
    const head = await fetch(mediaURL, { method: 'HEAD', redirect: 'manual' })
    if (head.status !== 200 || head.headers.has('location') || head.headers.get('accept-ranges') !== 'bytes' || head.headers.get('content-length') !== String(video.length)) {
      throw new Error('proxy delivery HEAD was not a direct 200 with byte ranges and the fixture size: ' + JSON.stringify({ status: head.status, location: head.headers.get('location'), acceptRanges: head.headers.get('accept-ranges'), contentLength: head.headers.get('content-length') }))
    }

    pageServer = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      response.end(pageHTML().replace('__RECORDING__', String(recordingID)))
    })
    pageOrigin = await listen(pageServer, PAGE_PORT)
    browser = await createPlaywrightAdapter(BROWSER)
    console.log('Browser: ' + BROWSER + ' ' + browser.version)
    streamerOrigin = started.origin
    console.log('Proxy fixture: ' + BUCKET + '/' + KEY + ', ' + video.length + ' bytes, duration: ' + VIDEO_SECONDS + 's')
    await browser.navigate(pageOrigin)
    await waitFor(async () => browser.evaluate(() => window.__state?.metadata), 'video metadata')
    await browser.click('#play')
    await waitFor(async () => browser.evaluate(() => window.__state?.playing && window.__state.currentTime >= 2), 'initial playback')

    for (const [index, target] of SEEK_TARGETS.entries()) {
      const alreadyBuffered = await browser.evaluate((seconds) => window.isBuffered(seconds), target)
      if (alreadyBuffered) throw new Error('seek target was already buffered before seek: ' + target)
      const requestsBefore = await getMediaGetRequests()
      await browser.evaluate((seconds) => window.seekTo(seconds), target)
      await waitFor(async () => browser.evaluate((seconds) => window.__state?.seekedCount > 0 && Math.abs(window.__state.currentTime - seconds) < 0.5 || window.__state?.mediaError, target), 'seek to ' + target, 60000)
      const seek = await browser.evaluate(() => ({ currentTime: document.querySelector('#player').currentTime, seekMs: Math.round(window.__state.seekedAt - window.__state.seekStartedAt), error: window.__state.mediaError }))
      if (seek.error || Math.abs(seek.currentTime - target) > 0.5) throw new Error('seek to ' + target + ' failed: ' + JSON.stringify(seek))
      const requestsAfter = await getMediaGetRequests()
      if (requestsAfter <= requestsBefore) throw new Error('seek to ' + target + ' caused no new streamer Range GET request')
      console.log('Proxy seek ' + (index + 1) + ' (' + target + 's) latency: ' + seek.seekMs + ' ms; streamer GETs: ' + requestsBefore + ' → ' + requestsAfter)
    }

    const saved = await browser.evaluate(() => window.savePosition())
    await browser.navigate(pageOrigin)
    await waitFor(async () => browser.evaluate((position) => window.__state?.metadata && window.__state.seekedCount > 0 && Math.abs(window.__state.currentTime - position) < 0.5, saved), 'restore saved position', 60000)
    await browser.click('#play')
    await waitFor(async () => browser.evaluate((position) => window.__state?.playing && window.__state.currentTime > position + 0.5, saved), 'playback from saved position', 20000)

    const quick = await pauseAndResume(browser, '(a) immediate resume')
    console.log('(a) Playback resumed right after pause: ' + JSON.stringify({ resumeFrom: quick.resumeFrom, ...quick.after }))

    // WebKit は一時停止中も応答を最後まで受け取り続け、手放さない（Playwright WebKit で、一時停止中の GET が本体を送り切って閉じた）。
    // (b) の状態が起きないので、WebKit では回さない。CI は Chrome で回す。
    if (BROWSER === 'chrome') {
      const released = await pauseAndResume(browser, '(b) resume after the browser released the response', async () => {
        // 一時停止の時点で開いている応答が、ブラウザの打ち切りで閉じることを待つ。開いた応答が無ければ (b) を作れない。
        const statsAtPause = await getStreamerStats()
        const openAtPause = proxyRequests.filter((record) => record.media && record.method === 'GET' && !record.closed)
        if (statsAtPause.activeMediaResponses < 1 || openAtPause.length < 1) {
          throw new Error('(b) no media response was in flight at pause, so its release cannot be observed: ' + JSON.stringify({ statsAtPause, openAtPause }))
        }
        const waitStartedAt = Date.now()
        let last = {}
        try {
          await waitFor(async () => {
            const stats = await getStreamerStats()
            last = { activeMediaResponses: stats.activeMediaResponses, openProxyConnections: await openProxyConnections(), stillOpen: openAtPause.filter((record) => !record.closed) }
            return last.activeMediaResponses === 0 && last.openProxyConnections === 0 && last.stillOpen.length === 0
          }, '(b) release of the paused response', RELEASE_TIMEOUT_MS)
        } catch (error) {
          throw new Error(error.message + ': ' + JSON.stringify({ ...last, recentProxyRequests: proxyRequests.slice(-4) }))
        }
        const completed = openAtPause.filter((record) => record.finished)
        if (completed.length > 0) throw new Error('(b) a paused response finished its body instead of being released: ' + JSON.stringify(completed))
        const ackMs = Date.now() - waitStartedAt
        const bufferedEnd = await browser.evaluate(() => window.bufferedEndAt(document.querySelector('#player').currentTime))
        if (bufferedEnd === null) throw new Error('(b) the paused position is outside the buffered ranges after the release')
        const statsAtAck = await getStreamerStats()
        console.log('(b) Browser released the paused response after ' + ackMs + ' ms: ' + JSON.stringify({ released: openAtPause.map((record) => ({ range: record.range, socket: record.socket })), bufferedEnd }))
        return { bufferedEnd, requestsAtAck: statsAtAck.mediaRangeGetRequests, proxyIndexAtAck: proxyRequests.length, socketSeqAtAck: socketSeq }
      })
      // 再開がキャッシュだけで済んでいないこと: 途中位置の Range GET が streamer まで届き、同じ開始位置の GET が手放し後に開いた proxy 側の接続で RustFS から 206 を受けることを見る。
      const statsAfter = await getStreamerStats()
      const streamerRanges = statsAfter.mediaRanges.slice(released.held.requestsAtAck)
      const newGets = proxyRequests.slice(released.held.proxyIndexAtAck).filter((record) => record.media && record.method === 'GET')
      const servedGet = newGets.find((record) => {
        const start = rangeStart(record.range)
        return start > 0 && streamerRanges.some((range) => rangeStart(range) === start) && record.status === 206
          && record.contentRange?.startsWith('bytes ' + start + '-') && record.socket > released.held.socketSeqAtAck
      })
      if (streamerRanges.length === 0 || !servedGet) {
        throw new Error('(b) resume did not fetch a mid-file range through a new connection: ' + JSON.stringify({ requestsAtAck: released.held.requestsAtAck, statsAfter, newGets, socketSeqAtAck: released.held.socketSeqAtAck }))
      }
      console.log('(b) Playback resumed through a new Range GET: ' + JSON.stringify({ resumeFrom: released.resumeFrom, bufferedEnd: released.held.bufferedEnd, range: servedGet.range, contentRange: servedGet.contentRange, ...released.after }))
    } else {
      console.log('(b) skipped on ' + BROWSER + ': the browser keeps the paused response open to the end, so the release cannot be created')
    }
    console.log('PASS: S3 proxy browser playback')
  } finally {
    if (browser) await browser.close().catch(() => {})
    if (pageServer) await new Promise((resolve) => pageServer.close(resolve))
    await stopStreamerFixture(streamer).catch(() => {})
    if (s3ProxyServer?.listening) {
      await new Promise((resolve) => {
        s3ProxyServer.close(resolve)
        s3ProxyServer.closeAllConnections()
      })
    }
    await s3Request('DELETE', '/' + BUCKET + '/' + KEY).catch(() => {})
    await s3Request('DELETE', '/' + BUCKET).catch(() => {})
    await rm(tempDir, { recursive: true, force: true })
  }
}

main().catch((error) => { console.error(error.stack ?? String(error)); process.exitCode = 1 })
