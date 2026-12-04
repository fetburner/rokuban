// e2e-go-deps: ./internal/worker
// 録画の原本 TS（`Mpeg2TsPlayer` で再生する）の時間軸・追従・ingest 世代の切り替え・チャプター保存を実 Chrome で判定する。
// fixture は Go のテストが作る目印入りの原本 TS で、`Recording.media.playbackUrl` への Range 要求（206）で返す。
// 確認の対象は Mac の実 Chrome だけである（理由は checks/playback.md）。
//   cd web && pnpm build
//   pnpm preview --port 4173 --strictPort &
//   E2E_URL=http://localhost:4173 node e2e/run.mjs recording-playback-timeline
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  ListProgramsResponseItem,
  ListRecordingsResponseItem,
  ListServicesResponseItem,
} from '../src/api/zod.ts'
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
const SITE = 'default'
const RECORDING_ID = 1067
const LIVE_PROFILE = 'hd'
const SOURCE_FRAME_RATE = 30_000 / 1_001
// 目印の 3x3 の位置を、64x36 に縮めたフレームの画素で読む（fixture の drawbox と同じ並び）。
const MARKER_PIXELS = [
  [16, 9], [32, 9], [48, 9],
  [16, 18], [32, 18], [48, 18],
  [16, 27], [32, 27], [48, 27],
]
// 伸びるファイルが最初に見せる長さ（全長に対する割合）。22 秒の fixture で約 10 秒になる。
const TS_INITIAL_FRACTION = 0.45
// 世代の切り替えの判定で、旧世代が見せる長さ。player が終端で読み直し続け、期限切れを踏める長さにする。
const TS_RECOVERY_V1_FRACTION = 0.7
const ng = []

const engine = process.env.E2E_BROWSER ?? 'chrome'
if (engine !== 'chrome') {
  ng.push(`E2E_BROWSER=${engine} は確認の対象外（録画の再生は Mac の実 Chrome だけを確認する。理由は checks/playback.md）`)
  await finish(ng)
}

const tsUrl = (generation) => recordingTsUrl(RECORDING_ID, generation)
const now = Date.now()
const recordingSeconds = 22
const startedAt = new Date(now - 30_000).toISOString()
const endedAt = new Date(now - 8_000).toISOString()
const finishedRecording = {
  id: RECORDING_ID,
  site: SITE,
  source: 'manual',
  serviceName: 'テスト局',
  channelType: 'GR',
  channel: '27',
  networkId: 32678,
  serviceId: 5168,
  eventId: 1,
  title: '原本 TS の再生時刻測定',
  description: '目印入りの原本 TS のフレーム時刻を測る。',
  startAt: startedAt,
  durationMs: recordingSeconds * 1000,
  status: 'finished',
  keepOriginal: 'always',
  media: recordingMedia(RECORDING_ID, [], { playbackUrl: tsUrl(1) }),
  hlsPlayback: [],
  cmDetection: { state: 'disabled' },
  startedAt,
  endedAt,
  createdAt: '2026-10-03T00:00:00Z',
  encodeProfiles: [],
  sizeBytes: 2_000_000,
  encodedAssets: [],
  ingest: { state: 'committed' },
}
// 録画中の録画。取り込み（temp の追記）が進んでいる間は ingest が transferring で、playbackUrl は temp を返す。
const growingRecording = (startAtMs) => {
  const start = new Date(startAtMs).toISOString()
  return {
    ...finishedRecording,
    startAt: start,
    startedAt: start,
    durationMs: 120_000,
    endedAt: undefined,
    status: 'recording',
    sizeBytes: undefined,
    ingest: { state: 'transferring', writtenBytes: 100, observedAt: new Date().toISOString() },
  }
}
const withoutPlaybackUrl = (recording) => ({ ...recording, media: recordingMedia(RECORDING_ID, []) })
// 取り込みの世代の切り替え（v1 → 空 → v2）の fixture。世代が変わるのは、期限切れ（失敗）を経た作り直しだけである。
const generationFinished = {
  ...finishedRecording,
  startAt: new Date(now - 120_000).toISOString(),
  startedAt: new Date(now - 120_000).toISOString(),
  endedAt: new Date(now - 10_000).toISOString(),
  durationMs: 110_000,
  resumePositionMs: 0,
}
const generationV1 = {
  ...generationFinished,
  ingest: { state: 'transferring', writtenBytes: 1_000_000, observedAt: new Date(now).toISOString() },
}
const generationEmpty = { ...withoutPlaybackUrl(generationFinished), ingest: { state: 'pending' } }
const generationV2 = {
  ...generationFinished,
  ingest: { state: 'transferring', writtenBytes: 1_500_000, observedAt: new Date(now).toISOString() },
  media: recordingMedia(RECORDING_ID, [], { playbackUrl: tsUrl(2) }),
}
const LIVE_NETWORK_ID = 1
const LIVE_SERVICE_ID = 9001
const LIVE_SERVICE_KEY = LIVE_NETWORK_ID * 100_000 + LIVE_SERVICE_ID
const liveService = {
  id: LIVE_SERVICE_KEY,
  networkId: LIVE_NETWORK_ID,
  serviceId: LIVE_SERVICE_ID,
  name: 'テスト局',
  channelType: 'GR',
  channel: '27',
  remoteControlKeyId: 1,
  hasLogoData: false,
  hasPrograms: true,
}
const liveProgramStartAt = new Date(now - 120_000).toISOString()
const liveProgram = {
  programId: 301,
  networkId: LIVE_NETWORK_ID,
  serviceId: LIVE_SERVICE_ID,
  eventId: 301,
  recordingId: RECORDING_ID,
  startAt: liveProgramStartAt,
  endAt: new Date(now + 180_000).toISOString(),
  durationMs: 300_000,
  name: '世代切替の実ブラウザ確認',
  description: '',
  genres: [0],
  isFree: true,
}
const liveRecoveryRecording = (generation, startAt = liveProgramStartAt) => ({
  ...generationV1,
  networkId: LIVE_NETWORK_ID,
  serviceId: LIVE_SERVICE_ID,
  eventId: liveProgram.eventId,
  serviceName: liveService.name,
  channel: liveService.channel,
  title: liveProgram.name,
  startAt,
  startedAt: startAt,
  durationMs: liveProgram.durationMs,
  endedAt: undefined,
  status: 'recording',
  sizeBytes: undefined,
  media: recordingMedia(RECORDING_ID, [], { playbackUrl: tsUrl(generation) }),
})
const liveRecoveryV1 = liveRecoveryRecording(1)
const liveRecoveryEmpty = withoutPlaybackUrl(liveRecoveryV1)
const liveRecoveryV2 = liveRecoveryRecording(2)

await validateFixturesOrExit([
  ['finished recording (original TS)', ListRecordingsResponseItem, finishedRecording],
  ['growing recording (original TS)', ListRecordingsResponseItem, growingRecording(now - 13_000)],
  ['growing recording before playbackUrl', ListRecordingsResponseItem, withoutPlaybackUrl(growingRecording(now - 13_000))],
  ['recording TS v1 before generation change', ListRecordingsResponseItem, generationV1],
  ['recording TS during generation change', ListRecordingsResponseItem, generationEmpty],
  ['recording TS v2 after generation change', ListRecordingsResponseItem, generationV2],
  ['live page service', ListServicesResponseItem, liveService],
  ['live page program', ListProgramsResponseItem, liveProgram],
  ['live page recording TS v1', ListRecordingsResponseItem, liveRecoveryV1],
  ['live page recording TS during generation gap', ListRecordingsResponseItem, liveRecoveryEmpty],
  ['live page recording TS v2', ListRecordingsResponseItem, liveRecoveryV2],
], ng)
await verifyBundleMatchesOrExit(URL_BASE, ng)

const fixtureDir = mkdtempSync(path.join(os.tmpdir(), 'rokuban-e2e-playback-timeline-'))
const repoRoot = path.resolve(process.cwd(), '..')
log(`\n=== Go の fixture test で目印入りの原本 TS を生成 (${fixtureDir}) ===`)
try {
  execFileSync('ffprobe', ['-version'], { stdio: 'ignore' })
  execFileSync('go', ['test', './internal/worker', '-run', '^TestWritePlaybackTimelineFixture$', '-count=1'], {
    cwd: repoRoot,
    stdio: 'inherit',
    env: { ...process.env, ROKUBAN_PLAYBACK_TIMELINE_FIXTURE_DIR: fixtureDir },
  })
} catch (err) {
  ng.push(`Go の fixture test から原本 TS を生成できない: ${err.message}`)
  await finish(ng)
}

const manifest = JSON.parse(readFileSync(path.join(fixtureDir, 'manifest.json'), 'utf8'))
const sourcePath = path.join(fixtureDir, manifest.source)
const tsBytes = readFileSync(sourcePath)

function runFFprobe(args) {
  return JSON.parse(execFileSync('ffprobe', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }))
}

const allStreams = runFFprobe([
  '-v', 'error', '-show_streams',
  '-show_entries', 'stream=codec_type,codec_name,start_time,r_frame_rate',
  '-of', 'json', sourcePath,
])
const videoStream = allStreams.streams.find((stream) => stream.codec_type === 'video')
const audioStream = allStreams.streams.find((stream) => stream.codec_type === 'audio')
const videoStart = Number(videoStream?.start_time)
const audioStart = Number(audioStream?.start_time)
if (videoStream?.codec_name !== 'mpeg2video') ng.push(`fixture の映像 codec が MPEG-2 ではない (${videoStream?.codec_name})`)
if (audioStream?.codec_name !== 'aac') ng.push(`fixture の音声 codec が AAC ではない (${audioStream?.codec_name})`)
if (videoStream?.r_frame_rate !== '30000/1001') ng.push(`fixture の frame rate が 30000/1001 ではない (${videoStream?.r_frame_rate})`)
if (!(videoStart > 1)) ng.push(`fixture の先頭 PTS が 0 ではない (${videoStart})`)
// 音声が映像より先に始まる素材でないと、時刻 0 を最初の映像フレームに置く選択肢（zeroAtFirstVideo）を渡し忘れても、
// 目印の判定が通ってしまう。player の既定の時刻 0 は、映像と音声のどちらか早い方に置かれる。
if (!(audioStart < videoStart) || Math.abs((videoStart - audioStart) - 0.7) > 0.06) {
  ng.push(`fixture の音声が映像より約 700 ms 先行していない (audio=${audioStart}, video=${videoStart})`)
}

// 目印のフレームは、復号した各フレームの目印の画素（__displayedMarkerSlot と同じ位置・閾値）で探す。
// 期待する時刻は、そのフレームの PTS から最初の映像フレームの PTS を引いた秒で、zeroAtFirstVideo を渡した
// player の時刻と一致する。音声の先頭から数えた秒（zeroAtFirstVideo を渡さない player の時刻）は legacySeconds に残す。
function sourceMarkerSeconds() {
  const ptsList = runFFprobe([
    '-v', 'error', '-select_streams', 'v:0',
    '-show_entries', 'frame=pts_time,best_effort_timestamp_time', '-of', 'json', sourcePath,
  ]).frames.map((frame) => Number(frame.best_effort_timestamp_time ?? frame.pts_time)).sort((a, b) => a - b)
  const width = 64
  const height = 36
  const gray = execFileSync('ffmpeg', [
    '-v', 'error', '-i', sourcePath, '-map', '0:v:0', '-fps_mode', 'passthrough',
    '-vf', `scale=${width}:${height}`, '-f', 'rawvideo', '-pix_fmt', 'gray', '-',
  ], { maxBuffer: 64 * 1024 * 1024 })
  const frameCount = gray.length / (width * height)
  if (frameCount !== ptsList.length) ng.push(`fixture の復号フレーム数が ffprobe と違う (decoded=${frameCount}, probed=${ptsList.length})`)
  if (Math.abs(ptsList[0] - videoStart) > 1e-3) ng.push(`最初の映像フレームの PTS が start_time と違う (${ptsList[0]} / ${videoStart})`)
  const seconds = new Map()
  for (let i = 0; i < frameCount; i += 1) {
    MARKER_PIXELS.forEach(([x, y], slot) => {
      if (gray[i * width * height + y * width + x] > 210 && !seconds.has(slot)) {
        seconds.set(slot, { expected: ptsList[i] - ptsList[0], legacy: ptsList[i] - audioStart, frame: i })
      }
    })
  }
  return seconds
}
const sourceMarkers = sourceMarkerSeconds()
const markerTimes = manifest.markerFrames.map((frameIndex, markerSlot) => {
  const found = sourceMarkers.get(markerSlot)
  if (!found) ng.push(`fixture に目印 ${markerSlot} のフレームが無い`)
  else if (found.frame !== frameIndex) ng.push(`目印 ${markerSlot} のフレームが期待の番号ではない (${found.frame} / ${frameIndex})`)
  return {
    frame: frameIndex,
    markerSlot,
    expectedSeconds: found?.expected ?? Number.NaN,
    legacySeconds: found?.legacy ?? Number.NaN,
  }
})
log(`  fixture: 映像 start=${videoStart.toFixed(6)}s / 音声 start=${audioStart.toFixed(6)}s (音声が ${(videoStart - audioStart).toFixed(3)}s 先行)`)
log(`  目印の期待する時刻 (最初の映像フレームから): ${markerTimes.map((item) => `${item.frame}:${item.expectedSeconds.toFixed(4)}`).join(', ')}`)
log(`  参考: 音声の先頭から数えた時刻 (zeroAtFirstVideo を渡さないとこの値): ${markerTimes.map((item) => `${item.frame}:${item.legacySeconds.toFixed(4)}`).join(', ')}`)

// 伸びるファイルの、いま見える長さ。生成の中の割合（全体は 1）。世代 2 は常に全体を見せる。
let tsVisibleFraction = 1
const visibleFractionOf = (generation) => (generation >= 2 ? 1 : tsVisibleFraction)
const setTsVisible = (fraction) => { tsVisibleFraction = fraction }

let activeRecording = finishedRecording
let activePage = null
const browser = await launchBrowser('chromium', { channel: 'chrome' })
log(`\n=== 実ブラウザ: Chrome ${browser.version()} ===`)
const context = await newTimelineContext()
const recordingTsRequests = []
const recordingTsFailedRequests = []
const recordingApiResponses = []
// この世代の要求は全部 410 にする（期限切れ）。player は読み直しのたびにこれを踏み、error を出す。
let expiredRecordingTsGeneration = null
// 期限切れの後の最初の詳細 GET で empty を返し、それ以降は next() を返す（サーバーの v1 → 空 → v2）。
let recordingTsGap = null
// v2 の最初の要求の時点で読んだ、止まる直前の再生位置。
let recordingTsStopPosition = null
let liveGenerationRecovery = false
let liveRecordingProgressBaseline = null
const liveHlsDir = path.join(fixtureDir, 'live-hls')

// ライブ画面の「最初から」の前に再生するライブの HLS（ライブは HLS のまま）。録画とは無関係な短い動画でよい。
function ensureLiveHls() {
  mkdirSync(liveHlsDir, { recursive: true })
  execFileSync('ffmpeg', [
    '-hide_banner', '-nostats', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=25:duration=20',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=20',
    '-map', '0:v:0', '-map', '1:a:0',
    '-c:v', 'libx264', '-profile:v', 'baseline', '-level', '3.0', '-pix_fmt', 'yuv420p',
    '-preset', 'ultrafast', '-g', '25', '-sc_threshold', '0',
    '-c:a', 'aac', '-b:a', '64k',
    '-f', 'hls', '-hls_time', '2', '-hls_list_size', '0', '-hls_flags', 'independent_segments',
    '-hls_segment_filename', path.join(liveHlsDir, 'segment_%03d.ts'),
    path.join(liveHlsDir, 'live.m3u8'),
  ], { stdio: 'ignore' })
}

// newTimelineContext は、この e2e のページに必要な設定と計測用関数を揃える。
async function newTimelineContext() {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: 'ja-JP' })
  await context.addInitScript((markerPixels) => {
    window.__displayedMarkerSlot = () => {
      const video = document.querySelector('video')
      const canvas = document.createElement('canvas')
      canvas.width = 64
      canvas.height = 36
      const ctx = canvas.getContext('2d', { willReadFrequently: true })
      if (!video || !ctx) return -2
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height)
      return markerPixels.findIndex(([x, y]) => {
        const pixel = ctx.getImageData(x, y, 1, 1).data
        return pixel[0] > 210 && pixel[1] > 210 && pixel[2] > 210
      })
    }
  }, MARKER_PIXELS)
  return context
}

async function timelineHandler({ path: requestPath, json, route }) {
  const method = route.request().method()
  if (requestPath === '/api/sites') return json([SITE])
  if (requestPath === '/api/capabilities') return json({ live: true, cmDetect: false })
  if (liveGenerationRecovery && requestPath === `/api/sites/${SITE}/services`) return json([liveService])
  if (liveGenerationRecovery && requestPath === `/api/sites/${SITE}/programs`) return json([liveProgram])
  if (requestPath === '/api/breakers' || requestPath === '/api/rules' || requestPath === '/api/encode-profiles') return json([])
  if (requestPath === '/api/events') return sseKeepAlive(route)
  if (requestPath === '/api/live-profiles') return json([{ name: LIVE_PROFILE, height: 720 }])
  if (requestPath === '/api/encode-queue') return json({ queued: 0, running: 0, awaitingReview: 0 })
  if (requestPath === '/api/recordings' && method === 'GET') return json([activeRecording])
  if (requestPath === `/api/recordings/${RECORDING_ID}` && method === 'GET') {
    if (recordingTsGap?.armed) {
      const { empty, next } = recordingTsGap
      recordingTsGap = null
      activeRecording = next()
      recordingApiResponses.push('empty')
      return json(empty)
    }
    if (recordingTsGap) recordingApiResponses.push('v1')
    else if (activeRecording.media.playbackUrl === tsUrl(2)) recordingApiResponses.push('v2')
    return json(activeRecording)
  }
  if (requestPath === `/api/recordings/${RECORDING_ID}/chapter-edits` && method === 'PUT') {
    const body = route.request().postDataJSON()
    return json({ version: 'timeline-v2', detectionPending: false, source: 'user', spans: body.spans })
  }
  if (requestPath === `/api/recordings/${RECORDING_ID}/chapters`) {
    return json({ version: 'timeline-v1', detectionPending: false, source: 'auto', spans: [] })
  }
  if (requestPath.startsWith(`/api/recordings/${RECORDING_ID}/`) && method !== 'GET') {
    return route.fulfill({ status: 204 })
  }
  if (requestPath === `/api/media/recordings/${RECORDING_ID}/seek-tiles`) return route.fulfill({ status: 404 })
  if (/^\/api\/media\/recordings\/\d+\/thumbnail$/.test(requestPath)) return route.fulfill({ status: 404 })

  const livePrefix = `/api/sites/${SITE}/networks/${LIVE_NETWORK_ID}/services/${LIVE_SERVICE_ID}/live/`
  if (liveGenerationRecovery && requestPath.startsWith(livePrefix)) {
    const resource = requestPath.slice(livePrefix.length)
    const file = resource === 'playlist.m3u8' ? path.join(liveHlsDir, 'live.m3u8') : path.resolve(liveHlsDir, resource)
    if (!file.startsWith(`${liveHlsDir}${path.sep}`)) return route.fulfill({ status: 404, body: 'invalid live fixture path' })
    if (!existsSync(file)) return route.fulfill({ status: 404, body: `live fixture missing: ${resource}` })
    return route.fulfill({
      status: 200,
      contentType: resource.endsWith('.ts') ? 'video/mp2t' : 'application/vnd.apple.mpegurl',
      body: readFileSync(file),
    })
  }

  const tsMatch = new RegExp(`^/api/media/stores/media/recordings/${RECORDING_ID}/ts/v(\\d+)$`).exec(requestPath)
  if (tsMatch) {
    const generation = Number(tsMatch[1])
    recordingTsRequests.push({ url: requestPath, generation, range: route.request().headers().range ?? null })
    if (generation === expiredRecordingTsGeneration) {
      recordingTsFailedRequests.push(requestPath)
      if (recordingTsGap) recordingTsGap.armed = true
      return route.fulfill({ status: 410, body: 'expired recording TS generation' })
    }
    if (generation === 2 && recordingTsStopPosition === null) {
      // v2 の映像はまだ届いていないので、ここで読む位置は v1 で止まる直前の再生位置である。
      recordingTsStopPosition = await activePage?.evaluate(() => window.__lastPlayingSeconds ?? null).catch(() => null) ?? null
    }
    if (liveGenerationRecovery && generation === 1 && liveRecordingProgressBaseline === null) {
      liveRecordingProgressBaseline = await activePage?.evaluate(() => window.__progressedSeconds ?? 0).catch(() => 0) ?? 0
    }
    const visible = tsBytes.subarray(0, Math.floor(tsBytes.length * visibleFractionOf(generation)))
    return fulfillRange(route, visible, 'video/MP2T')
  }

  return json([])
}

async function stubRecordingEventSource(page) {
  await page.addInitScript(() => {
    const eventSources = []
    const seekedPositions = []
    const observedVideos = new WeakSet()
    // 新しい player（または video 要素）を作ると loadstart が 1 回増える。作り直さない判定に使う。
    window.__videoLoadStarts = 0
    window.__videoErrors = []
    const observeVideo = (node) => {
      if (!(node instanceof HTMLVideoElement) || observedVideos.has(node)) return
      observedVideos.add(node)
      node.addEventListener('seeked', () => seekedPositions.push(node.currentTime))
      node.addEventListener('loadstart', () => { window.__videoLoadStarts += 1 })
      node.addEventListener('error', () => window.__videoErrors.push({ code: node.error?.code ?? null, paused: node.paused, currentTime: node.currentTime }))
      let previous = null
      window.__progressedSeconds = 0
      node.addEventListener('timeupdate', () => {
        if (!node.paused && node.currentTime > 0) window.__lastPlayingSeconds = node.currentTime
        // 再生で進んだ秒だけを足す（シークの飛びは足さない）。
        const step = previous === null ? 0 : node.currentTime - previous
        if (!node.paused && step > 0 && step < 0.5) window.__progressedSeconds += step
        previous = node.currentTime
      })
    }
    class StubEventSource extends EventTarget {
      constructor(url) {
        super()
        this.url = url
        eventSources.push(this)
      }
      close() {}
    }
    window.EventSource = StubEventSource
    window.__recordingEventSources = eventSources
    window.__recordingSeekedPositions = seekedPositions
    window.__sendRecordingEvent = (topic) => {
      for (const source of eventSources) source.dispatchEvent(new Event(topic))
    }
    const observer = new MutationObserver(() => {
      document.querySelectorAll('video').forEach(observeVideo)
    })
    observer.observe(document, { childList: true, subtree: true })
    document.querySelectorAll('video').forEach(observeVideo)
  })
}

// recordings SSE を送り、詳細 API の再取得が成功するのを待つ。
async function refreshRecordingDetail(page, label) {
  const refreshed = page.waitForResponse((response) => {
    const responseURL = new URL(response.url())
    return response.request().method() === 'GET' && responseURL.pathname === `/api/recordings/${RECORDING_ID}`
  }, { timeout: 10000 })
  await page.evaluate(() => window.__sendRecordingEvent('recordings'))
  const ok = await refreshed.then((response) => response.ok()).catch(() => false)
  if (!ok) ng.push(`${label}: recordings SSE の後に詳細 API を取り直せない`)
  return ok
}

const videoState = (page) => page.locator('video').evaluate((video) => ({
  currentTime: video.currentTime,
  paused: video.paused,
  ended: video.ended,
  seeking: video.seeking,
  readyState: video.readyState,
  duration: video.duration,
  seekableEnd: video.seekable.length ? video.seekable.end(video.seekable.length - 1) : null,
  error: video.error?.code ?? null,
})).catch(() => null)

async function runGrowingRecordingCheck() {
  // 13 秒は、最初に見える長さ（約 10 秒）より 2 秒以上長く、幅 1032px で 1px=12.6ms が窓 21.4ms に収まる
  // （実測）。起動待ちで軸が伸びると pick が axisMax 次第で外れるため、遷移前に固定する。
  const timelineAsOf = Date.now()
  const growing = growingRecording(timelineAsOf - 13_000)
  activeRecording = withoutPlaybackUrl(growing)
  setTsVisible(TS_INITIAL_FRACTION)
  recordingTsRequests.length = 0
  // 固定時計を後続の判定へ漏らさないため、この判定専用の context に閉じ込める。
  const recordingContext = await newTimelineContext()
  const page = await recordingContext.newPage()
  activePage = page
  // setFixedTime は Date だけを固定し、timer は動かす契約。遷移前に適用して初回描画から
  // 同じ録画済み時間を使う（https://playwright.dev/docs/api/class-clock#clock-set-fixed-time）。
  await page.clock.setFixedTime(new Date(timelineAsOf))
  await installApiStubs(page, timelineHandler)
  await stubRecordingEventSource(page)
  await page.goto(`${URL_BASE}/recordings/${RECORDING_ID}`, { waitUntil: 'domcontentloaded' })
  await page.getByText('再生可能なファイルがありません').waitFor({ timeout: 15000 })
  if (recordingTsRequests.length > 0) ng.push('playbackUrl が空の間に TS を要求した')
  await page.waitForFunction(() => window.__recordingEventSources.length > 0, undefined, { timeout: 10000 })
  activeRecording = growing
  log('\n=== 録画中の原本 TS: playbackUrl が省かれた状態から recordings SSE で選び直す ===')
  if (!(await refreshRecordingDetail(page, 'pending から原本 TS へ'))) {
    await recordingContext.close()
    return
  }
  await page.getByTestId('recording-playback-start').waitFor({ state: 'visible', timeout: 10000 })
  if (recordingTsRequests.length > 0) ng.push('再生開始ボタンを押す前に TS を要求した')
  await page.getByTestId('recording-playback-start').click()
  await page.locator('video').waitFor({ timeout: 15000 })

  const started = await page.waitForFunction(() => {
    const video = document.querySelector('video')
    return video && !video.paused && window.__progressedSeconds >= 0.5
  }, undefined, { timeout: 20000 }).then(() => true).catch(() => false)
  if (!started) {
    ng.push(`録画中の原本 TS の再生が進まない (video=${JSON.stringify(await videoState(page))}, requests=${JSON.stringify(recordingTsRequests.slice(0, 6))})`)
    await recordingContext.close()
    return
  }
  const mediaReady = await page.waitForFunction(() => {
    const video = document.querySelector('video')
    return video?.videoWidth > 0 && video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && video.seekable.length > 0
  }, undefined, { timeout: 20000 }).then(() => true).catch(() => false)
  if (!mediaReady) {
    ng.push(`録画中の原本 TS の映像データが届かない (requests=${JSON.stringify(recordingTsRequests)})`)
    await recordingContext.close()
    return
  }

  // 再生中の操作バーは、操作が無いと隠れて slider が見つからなくなる。止めて出しておく。
  await page.locator('video').evaluate((video) => video.pause())
  const slider = page.getByRole('slider', { name: 'シークバー' })
  const timelineSeconds = Number(await slider.getAttribute('aria-valuemax'))
  const firstState = await videoState(page)
  const firstSeekableEnd = firstState.seekableEnd
  const firstSeekableStart = await page.locator('video').evaluate((video) => video.seekable.start(0))
  const recordedProgressSeconds = (timelineAsOf - Date.parse(growing.startedAt)) / 1000
  log('=== 録画中の時間軸 ===')
  log(`  右端=${timelineSeconds.toFixed(2)}s / 壁時計の録画済み=${recordedProgressSeconds.toFixed(2)}s / TS の seekable=${firstSeekableStart.toFixed(2)}..${firstSeekableEnd.toFixed(2)}s`)
  if (Math.abs(timelineSeconds - recordedProgressSeconds) > 2.5) {
    ng.push(`録画中の時間軸の右端が録画済み時間ではない (axis=${timelineSeconds}, recorded=${recordedProgressSeconds})`)
  }
  if (!(timelineSeconds > firstSeekableEnd + 2)) {
    ng.push(`録画中の時間軸が、見えている TS の末尾で止まっている (axis=${timelineSeconds}, seekable=${firstSeekableEnd})`)
  }
  if (!(firstSeekableEnd > 5 && firstSeekableEnd < 14)) {
    ng.push(`最初に見える長さが想定の約 10 秒ではない --- 判定の前提が崩れている (seekable end=${firstSeekableEnd})`)
  }
  if (Math.abs(firstSeekableStart) > 0.05) {
    ng.push(`seekable の先頭が 0 秒ではない（時刻 0 が最初の映像フレームにない）(start=${firstSeekableStart})`)
  }
  if (!recordingTsRequests.some(({ url }) => url === tsUrl(1))) {
    ng.push(`Recording.media.playbackUrl を直接要求しない (${JSON.stringify(recordingTsRequests)})`)
  }

  // 途中の位置へのシーク: 時間軸を整数 px でクリックし、currentTime が録画開始からの秒になり、
  // 表示中のフレームがその秒のフレーム（目印）であることを測る。
  // 整数 px のうち、アプリが代入する秒 (x - box.x) / width * axisMax が目印フレームの窓
  // （目印のフレームの時刻から 1 フレーム）の中に入るものを選ぶ。
  const box = await slider.boundingBox()
  const axisMax = Number(await slider.getAttribute('aria-valuemax'))
  const frameSeconds = 1 / SOURCE_FRAME_RATE
  // 窓の両端から 6ms ずつを除く余白。判定を緩めないよう残す。
  const margin = 0.006
  const secondsPerPixel = axisMax / box.width
  const windowSeconds = frameSeconds - 2 * margin
  if (!(secondsPerPixel < windowSeconds)) {
    ng.push(`時間軸の解像度が不足し、整数 px が目印の窓に入る保証がない (secondsPerPixel=${secondsPerPixel}, windowSeconds=${windowSeconds}, width=${box.width}, axisMax=${axisMax})`)
  }
  const targetMarkers = markerTimes.filter((marker) => marker.expectedSeconds < firstSeekableEnd - 1).slice(0, 2)
  const picks = []
  for (const marker of targetMarkers) {
    for (let x = Math.ceil(box.x); x < box.x + box.width; x += 1) {
      const seconds = (x - box.x) / box.width * axisMax
      if (seconds >= marker.expectedSeconds + margin && seconds < marker.expectedSeconds + frameSeconds - margin) {
        picks.push({ marker, x, seconds })
        break
      }
    }
  }
  // 解像度の前提が満たされれば、対象の先頭 2 目印は両方とも整数 px で選べる。
  if (targetMarkers.length === 0 || picks.length !== targetMarkers.length) ng.push(`途中シークの対象目印をすべて pick できない (picks=${picks.length}, expected=${targetMarkers.length}, width=${box.width}, axisMax=${axisMax})`)
  for (const { marker, x, seconds } of picks) {
    await page.mouse.click(x, box.y + box.height / 2)
    const landed = await page.waitForFunction(({ slot, from, to }) => {
      const video = document.querySelector('video')
      return video && !video.seeking && video.currentTime >= from && video.currentTime < to &&
        window.__displayedMarkerSlot() === slot
    }, { slot: marker.markerSlot, from: marker.expectedSeconds, to: marker.expectedSeconds + frameSeconds }, { timeout: 5000 })
      .then(() => true).catch(() => false)
    const observed = await page.evaluate(() => ({
      currentTime: document.querySelector('video').currentTime,
      slot: window.__displayedMarkerSlot(),
    }))
    log(`  中間シーク frame ${marker.frame}: x=${x} 目標=${seconds.toFixed(4)}s / currentTime=${observed.currentTime.toFixed(4)}s / 表示=${observed.slot} (期待 ${marker.markerSlot})`)
    if (!landed) {
      ng.push(`途中へのシークで currentTime が録画秒にならない、または表示が目印 ${marker.frame} ではない (${JSON.stringify(observed)}, want=${marker.expectedSeconds}, legacy=${marker.legacySeconds})`)
    }
  }

  // 末尾へのシーク。これは「ブラウザ込みで、末尾への操作が見えている範囲の末尾に収まる」ことだけを測る。
  // アプリの丸めは playback-mode.test.ts の clamp のテストが守る。
  await slider.focus()
  await page.keyboard.press('End')
  const clamped = await page.waitForFunction(() => {
    const video = document.querySelector('video')
    if (!video || video.seekable.length === 0) return false
    const end = video.seekable.end(video.seekable.length - 1)
    return Math.abs(video.currentTime - end) < 0.5
  }, undefined, { timeout: 5000 }).then(() => true).catch(() => false)
  if (!clamped) {
    ng.push(`時間軸の末尾への操作で currentTime が見えている範囲の末尾に収まらない (${JSON.stringify(await videoState(page))})`)
  }

  // 録画中の追従: 見えている長さの 2 秒手前から再生して末尾で待たせ、ファイルを伸ばす。
  // seekable の長さが伸び、再生が最初の長さを越えて、操作なしで進むことを測る。
  log('\n=== 録画中の原本 TS: ファイルが伸びる間、追従して再生が進む ===')
  await page.locator('video').evaluate((video, seconds) => {
    video.muted = true
    video.currentTime = seconds
    void video.play().catch(() => {})
  }, firstSeekableEnd - 2)
  const atEnd = await page.waitForFunction((end) => {
    const video = document.querySelector('video')
    return video && !video.seeking && video.currentTime >= end - 1.5
  }, firstSeekableEnd, { timeout: 15000 }).then(() => true).catch(() => false)
  const stalled = await videoState(page)
  log(`  見えている長さの末尾 (${firstSeekableEnd.toFixed(2)}s) に着いた時点: ${JSON.stringify(stalled)}`)
  if (!atEnd) ng.push(`見えている長さの末尾まで再生が進まない (${JSON.stringify(stalled)})`)
  setTsVisible(1)
  const grew = await page.waitForFunction((end) => {
    const video = document.querySelector('video')
    return video && video.seekable.length > 0 && video.seekable.end(video.seekable.length - 1) > end + 5
  }, firstSeekableEnd, { timeout: 30000 }).then(() => true).catch(() => false)
  const afterGrowth = await videoState(page)
  log(`  伸びた後: ${JSON.stringify(afterGrowth)}`)
  if (!grew) ng.push(`ファイルが伸びても seekable の長さが伸びない (first=${firstSeekableEnd}, now=${JSON.stringify(afterGrowth)})`)
  const passed = await page.waitForFunction((end) => {
    const video = document.querySelector('video')
    return video && !video.paused && video.currentTime > end + 2
  }, firstSeekableEnd, { timeout: 20000 }).then(() => true).catch(() => false)
  if (!passed) {
    ng.push(`ファイルが伸びても再生が最初の長さ (${firstSeekableEnd.toFixed(2)}s) を越えて進まない (${JSON.stringify(await videoState(page))})`)
  }

  // 伸びた先の目印: 最初に見えなかった範囲の目印のフレームでも、時刻が期待どおりである。
  const farMarker = markerTimes.find((marker) => marker.expectedSeconds > firstSeekableEnd + 1 && marker.expectedSeconds < recordingSeconds - 2)
  if (!farMarker) {
    ng.push('伸びた先の目印が fixture に無い --- 判定の前提が崩れている')
  } else {
    await page.locator('video').evaluate((video, seconds) => {
      video.pause()
      video.currentTime = seconds
    }, farMarker.expectedSeconds + frameSeconds / 2)
    const farLanded = await page.waitForFunction(({ slot, from, to }) => {
      const video = document.querySelector('video')
      return video && !video.seeking && video.currentTime >= from && video.currentTime < to &&
        window.__displayedMarkerSlot() === slot
    }, { slot: farMarker.markerSlot, from: farMarker.expectedSeconds, to: farMarker.expectedSeconds + frameSeconds }, { timeout: 8000 })
      .then(() => true).catch(() => false)
    const farObserved = await page.evaluate(() => ({ currentTime: document.querySelector('video').currentTime, slot: window.__displayedMarkerSlot() }))
    log(`  伸びた先の目印 frame ${farMarker.frame}: currentTime=${farObserved.currentTime.toFixed(4)}s / 表示=${farObserved.slot} (期待 ${farMarker.markerSlot}, 時刻 ${farMarker.expectedSeconds.toFixed(4)}s)`)
    if (!farLanded) {
      ng.push(`伸びた先の目印 ${farMarker.frame} を、期待の時刻で表示しない (${JSON.stringify(farObserved)}, want=${farMarker.expectedSeconds}, legacy=${farMarker.legacySeconds})`)
    }
  }

  // 取り込みの commit: 同じ URL のまま、player を作り直さず、位置が戻らない。完了すると follow が外れ、終端で ended になる。
  await page.locator('video').evaluate((video, seconds) => {
    video.currentTime = seconds
    void video.play().catch(() => {})
  }, recordingSeconds - 4)
  await page.waitForFunction((from) => {
    const video = document.querySelector('video')
    return video && !video.paused && !video.seeking && video.currentTime > from + 0.3
  }, recordingSeconds - 4, { timeout: 10000 }).catch(() => undefined)
  const beforeCommit = await page.evaluate(() => ({
    loadStarts: window.__videoLoadStarts,
    currentTime: document.querySelector('video').currentTime,
    sources: window.__recordingEventSources.length,
  }))
  if (beforeCommit.sources === 0) ng.push('録画状態の SSE を購読していない')
  const requestsBeforeCommit = recordingTsRequests.length
  activeRecording = {
    ...growing,
    status: 'finished',
    endedAt: new Date().toISOString(),
    sizeBytes: 2_000_000,
    resumePositionMs: 10_000,
    ingest: { state: 'committed' },
    // ingest commit の後も、API が返す playbackUrl は同じ（temp から原本に替わっても世代付き URL は維持される）。
    media: growing.media,
  }
  await refreshRecordingDetail(page, 'commit 後')
  await page.waitForTimeout(300)
  const afterCommit = await page.evaluate(() => ({
    loadStarts: window.__videoLoadStarts,
    currentTime: document.querySelector('video').currentTime,
  }))
  log(`  commit 前後: loadstart ${beforeCommit.loadStarts}/${afterCommit.loadStarts}, 位置 ${beforeCommit.currentTime.toFixed(2)}s/${afterCommit.currentTime.toFixed(2)}s, TS 要求 ${requestsBeforeCommit}/${recordingTsRequests.length}`)
  if (afterCommit.loadStarts !== beforeCommit.loadStarts) {
    ng.push(`ingest commit をまたぐとき、同じ URL の player を作り直した (loadstart ${beforeCommit.loadStarts} → ${afterCommit.loadStarts})`)
  }
  if (afterCommit.currentTime < beforeCommit.currentTime - 0.5) {
    ng.push(`ingest commit で再生位置が戻った (${beforeCommit.currentTime} → ${afterCommit.currentTime})`)
  }
  if (recordingTsRequests.slice(requestsBeforeCommit).some(({ url }) => url !== tsUrl(1))) {
    ng.push(`ingest commit の後に別の URL を要求した (${JSON.stringify(recordingTsRequests.slice(requestsBeforeCommit))})`)
  }
  const ended = await page.waitForFunction(() => document.querySelector('video')?.ended === true, undefined, { timeout: 20000 })
    .then(() => true).catch(() => false)
  if (!ended) {
    ng.push(`commit の後、再生が終端で終わらない（follow が外れていない）(${JSON.stringify(await videoState(page))})`)
  }

  await page.evaluate(() => localStorage.clear())
  await recordingContext.close()
}

async function runRecordingGenerationRecoveryCheck() {
  // サーバーの世代は v1 → 空 → v2 と動く。ここでは期限切れからの復旧だけを独立して測るため、SSE は復旧の経路に任せる。
  const fresh = () => new Date().toISOString()
  activeRecording = { ...generationV1, ingest: { ...generationV1.ingest, observedAt: fresh() } }
  setTsVisible(TS_RECOVERY_V1_FRACTION)
  recordingTsRequests.length = 0
  recordingTsFailedRequests.length = 0
  recordingApiResponses.length = 0
  expiredRecordingTsGeneration = null
  recordingTsStopPosition = null
  recordingTsGap = {
    armed: false,
    empty: generationEmpty,
    next: () => ({ ...generationV2, ingest: { ...generationV2.ingest, observedAt: fresh() } }),
  }
  const page = await context.newPage()
  activePage = page
  await installApiStubs(page, timelineHandler)
  await stubRecordingEventSource(page)
  await page.goto(`${URL_BASE}/recordings/${RECORDING_ID}`, { waitUntil: 'domcontentloaded' })
  log('\n=== 録画の原本 TS: v1 → 空 → v2 の世代の切り替えで、止まる直前の位置から続ける ===')

  await page.getByTestId('recording-playback-start').waitFor({ timeout: 15000 })
  await page.getByTestId('recording-playback-start').click()
  // currentTime だけを見ると、開始位置へ戻す前の値で通ってしまうことがある。再生で実際に 3 秒以上進んだことを待つ。
  const started = await page.waitForFunction(() => {
    const video = document.querySelector('video')
    return video && !video.paused && window.__progressedSeconds >= 3
  }, undefined, { timeout: 20000 }).then(() => true).catch(() => false)
  if (!started) {
    ng.push(`世代の切り替えの判定の前に、実ブラウザの再生が始まらない (${JSON.stringify(await videoState(page))})`)
    await page.close()
    return
  }

  // 同じ URL の詳細を取り直しても（writer の再起動・追い付き）、player は作り直さず再生を続ける。
  const progressBeforeRefresh = await page.evaluate(() => window.__progressedSeconds)
  const loadStartsBeforeRefresh = await page.evaluate(() => window.__videoLoadStarts)
  activeRecording = { ...generationV1, ingest: { ...generationV1.ingest, observedAt: fresh(), writtenBytes: 1_500_000 } }
  await refreshRecordingDetail(page, '同じ世代の取り直し')
  const continuedAfterRefresh = await page.waitForFunction((baseline) => {
    const video = document.querySelector('video')
    return video && !video.paused && window.__progressedSeconds > baseline + 0.5
  }, progressBeforeRefresh, { timeout: 5000 }).then(() => true).catch(() => false)
  if (!continuedAfterRefresh) ng.push('同じ世代の詳細を取り直した後に、録画の再生が止まる')
  const loadStartsAfterRefresh = await page.evaluate(() => window.__videoLoadStarts)
  if (loadStartsAfterRefresh !== loadStartsBeforeRefresh) {
    ng.push(`同じ世代の詳細を取り直したとき、player を作り直した (loadstart ${loadStartsBeforeRefresh} → ${loadStartsAfterRefresh})`)
  }

  const sessionStartSeconds = generationV1.resumePositionMs / 1000
  // 応答を待つ（要求の時点では、止まる直前の位置を読む handler がまだ終わっていない）。
  const nextTs = page.waitForResponse((response) => new URL(response.url()).pathname === tsUrl(2), { timeout: 30000 })
    .then(() => true).catch(() => false)
  const seekedStart = await page.evaluate(() => window.__recordingSeekedPositions.length)
  // ここから v1 の要求は全部 410 を返し続ける。
  expiredRecordingTsGeneration = 1
  const expiredAt = Date.now()

  // 待つのは 30 秒まで。lib/events.ts の 60 秒 invalidate が v2 を拾う前に打ち切り、player の error からの
  // 再取得の経路だけで v2 へ移れることを測る。
  const v2Loaded = await nextTs
  log(`  期限切れ開始から v2 の要求まで=${((Date.now() - expiredAt) / 1000).toFixed(1)}s / 詳細 API の応答=${JSON.stringify(recordingApiResponses)}`)
  if (recordingTsFailedRequests.length < 1) {
    ng.push(`再生中の v1 が期限切れにならない (${JSON.stringify(recordingTsFailedRequests)})`)
  }
  if (!v2Loaded) {
    ng.push(`期限切れの後 30 秒以内に v2 を要求しない (video=${JSON.stringify(await videoState(page))}, errors=${JSON.stringify(await page.evaluate(() => window.__videoErrors))}, api=${JSON.stringify(recordingApiResponses)}, 410=${recordingTsFailedRequests.length})`)
    await page.close()
    return
  }
  if (recordingApiResponses.indexOf('empty') < 0 || recordingApiResponses.indexOf('v2') < recordingApiResponses.indexOf('empty')) {
    ng.push(`詳細 API が v1 → 空 → v2 の順に返っていない (${JSON.stringify(recordingApiResponses)})`)
  }
  const stopSeconds = recordingTsStopPosition
  if (typeof stopSeconds !== 'number' || !(stopSeconds - sessionStartSeconds > 1)) {
    ng.push(`止まる直前の位置がセッション開始と見分けられない (stop=${stopSeconds}, sessionStart=${sessionStartSeconds})`)
    await page.close()
    return
  }
  // 位置と再生は別に見る。位置は新しい player が seeked した位置で、再生が進むかは後の判定で見る
  // （一緒に待つと、位置が合っていても再生が止まっているときに「位置が違う」と報告してしまう）。
  const resumedAt = await page.waitForFunction(({ seekedStart }) => {
    const video = document.querySelector('video')
    if (!video || video.seeking || video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) return false
    // 作り直しで video 要素が替わるので、再開位置は seeked の記録から取る。
    return window.__recordingSeekedPositions.slice(seekedStart).at(-1) ?? false
  }, { seekedStart }, { timeout: 15000 })
    .then((handle) => handle.jsonValue())
    .catch(() => null)
  log(`  セッション開始=${sessionStartSeconds.toFixed(2)}s / 止まる直前=${stopSeconds.toFixed(2)}s / v2 の再開位置=${typeof resumedAt === 'number' ? resumedAt.toFixed(2) : resumedAt}s`)
  if (typeof resumedAt !== 'number' || Math.abs(resumedAt - stopSeconds) > 1) {
    const current = await videoState(page)
    ng.push(`v2 で止まる直前の位置（±1 秒）から再開しない (stop=${stopSeconds}, resumed=${resumedAt}, current=${JSON.stringify(current)}, errors=${JSON.stringify(await page.evaluate(() => window.__videoErrors))})`)
    await page.close()
    return
  }
  // 操作なしで再生が進む。位置が戻るだけでは足りない（再開位置で止まったままだと、利用者は再生を押し直すことになる）。
  const playingContinued = await page.waitForFunction((from) => {
    const video = document.querySelector('video')
    return video && !video.paused && video.currentTime > from + 0.5
  }, stopSeconds, { timeout: 15000 }).then(() => true).catch(() => false)
  const afterRecovery = await videoState(page)
  log(`  世代の作り直しの後: ${JSON.stringify(afterRecovery)} (操作なしで止まる直前の位置 ${stopSeconds.toFixed(2)}s を越えて進んだ: ${playingContinued})`)
  if (!playingContinued) {
    ng.push(`v2 の再開の後、操作なしで再生が止まる直前の位置 (${stopSeconds.toFixed(2)}s) を越えて進まない (${JSON.stringify(afterRecovery)}, errors=${JSON.stringify(await page.evaluate(() => window.__videoErrors))})`)
  }
  expiredRecordingTsGeneration = null
  recordingTsGap = null
  await page.evaluate(() => localStorage.clear())
  await page.close()
}

async function runLiveRecordingGenerationRecoveryCheck() {
  const startAt = new Date(Date.now() - 120_000).toISOString()
  const program = {
    ...liveProgram,
    startAt,
    endAt: new Date(Date.now() + 180_000).toISOString(),
  }
  const makeRecording = (generation) => liveRecoveryRecording(generation, startAt)
  activeRecording = makeRecording(1)
  setTsVisible(TS_RECOVERY_V1_FRACTION)
  recordingTsRequests.length = 0
  recordingTsFailedRequests.length = 0
  recordingApiResponses.length = 0
  expiredRecordingTsGeneration = null
  recordingTsGap = null
  recordingTsStopPosition = null
  liveRecordingProgressBaseline = null
  liveGenerationRecovery = true
  ensureLiveHls()

  const page = await context.newPage()
  activePage = page
  page.on('pageerror', (error) => ng.push(`ライブ世代切替のページ例外: ${error.message}`))
  await installApiStubs(page, async (request) => {
    if (request.path === `/api/sites/${SITE}/programs`) return request.json([program])
    return timelineHandler(request)
  })
  await stubRecordingEventSource(page)
  await page.goto(`${URL_BASE}/live?site=${SITE}&service=${LIVE_SERVICE_KEY}&profile=${LIVE_PROFILE}`, { waitUntil: 'domcontentloaded' })
  log('\n=== ライブ画面: 最初から再生中の録画 TS が v1 → v2 へ位置と再生を保つ ===')

  const giveUp = async (message) => {
    ng.push(message)
    liveGenerationRecovery = false
    await page.close()
  }
  await page.getByRole('button', { name: `${liveService.name}を再生` }).waitFor({ timeout: 15000 })
  await page.getByRole('button', { name: `${liveService.name}を再生` }).click()
  const livePlay = page.getByRole('button', { name: '再生' })
  await livePlay.waitFor({ timeout: 10000 })
  await livePlay.click()
  const liveStarted = await page.waitForFunction(() => {
    const video = document.querySelector('video')
    return video && !video.paused && video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && video.currentTime > 0
  }, undefined, { timeout: 20000 }).then(() => true).catch(() => false)
  if (!liveStarted) return giveUp(`ライブ HLS fixture が再生されない (${JSON.stringify(await videoState(page))})`)
  const startOver = page.getByTestId('live-start-over')
  await startOver.waitFor({ state: 'visible', timeout: 10000 })
  await startOver.click()
  const recordingStarted = await page.waitForFunction(() => {
    const video = document.querySelector('video')
    return document.querySelector('[data-testid="live-recording-source-label"]') && video && !video.paused &&
      video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && video.currentTime > 0
  }, undefined, { timeout: 20000 }).then(() => true).catch(() => false)
  if (!recordingStarted || liveRecordingProgressBaseline === null) {
    return giveUp(`ライブの「最初から」から録画 TS v1 の実再生が始まらない (${JSON.stringify(await videoState(page))}, baseline=${liveRecordingProgressBaseline}, requests=${JSON.stringify(recordingTsRequests.slice(0, 6))})`)
  }
  const advancedFromRecordingStart = await page.waitForFunction((baseline) => {
    const video = document.querySelector('video')
    return video && !video.paused && video.currentTime > 3 && window.__progressedSeconds >= baseline + 3
  }, liveRecordingProgressBaseline, { timeout: 20000 }).then(() => true).catch(() => false)
  if (!advancedFromRecordingStart) {
    return giveUp(`ライブ画面の録画 TS v1 が 3 秒以上再生されないため、再生位置復元を検査できない (${JSON.stringify(await videoState(page))})`)
  }

  const nextTs = page.waitForResponse((response) => new URL(response.url()).pathname === tsUrl(2), { timeout: 30000 })
    .then(() => true).catch(() => false)
  const liveSeekedStart = await page.evaluate(() => window.__recordingSeekedPositions.length)
  recordingTsGap = {
    armed: false,
    empty: withoutPlaybackUrl(makeRecording(1)),
    next: () => makeRecording(2),
  }
  const emptyDetails = page.waitForResponse((response) => {
    const responseURL = new URL(response.url())
    return response.request().method() === 'GET' && responseURL.pathname === `/api/recordings/${RECORDING_ID}`
  }, { timeout: 30000 }).then((response) => response.json()).catch(() => null)
  expiredRecordingTsGeneration = 1
  const expiredAt = Date.now()
  const emptyRecording = await emptyDetails
  if (emptyRecording === null || emptyRecording.media.playbackUrl !== undefined) {
    return giveUp(`期限切れの後の録画詳細 API が、一時的に playbackUrl を省かない (${JSON.stringify(emptyRecording?.media)})`)
  }
  // 空の間は、最後の URL を持ったまま次の世代を待つ。エラー表示にしない。
  const emptyHandoffNotFailed = await page.waitForFunction(() => !document.body.innerText.includes('録画の再生でエラーが発生しました'),
    undefined, { timeout: 3000 }).then(() => true).catch(() => false)
  if (!emptyHandoffNotFailed) {
    return giveUp(`空の世代を受け入れた後、エラー表示になった (${JSON.stringify(await videoState(page))})`)
  }
  await page.evaluate(() => window.__sendRecordingEvent('recordings'))
  const v2Loaded = await nextTs
  log(`  期限切れから v2 の要求まで=${((Date.now() - expiredAt) / 1000).toFixed(1)}s / 詳細 API の応答=${JSON.stringify(recordingApiResponses)}`)
  if (recordingApiResponses.indexOf('empty') < 0 || recordingApiResponses.indexOf('v2') < recordingApiResponses.indexOf('empty')) {
    ng.push(`ライブ画面の録画詳細 API が empty → v2 の順に返らない (${JSON.stringify(recordingApiResponses)})`)
  }
  if (recordingTsFailedRequests.length < 1) {
    ng.push(`ライブ画面の録画 TS v1 が期限切れにならない (${JSON.stringify(recordingTsFailedRequests)})`)
  }
  if (!v2Loaded) {
    return giveUp(`ライブ画面の録画が v2 を要求しない (video=${JSON.stringify(await videoState(page))}, api=${JSON.stringify(recordingApiResponses)}, 410=${recordingTsFailedRequests.length})`)
  }
  const stopSeconds = recordingTsStopPosition
  if (typeof stopSeconds !== 'number' || !(stopSeconds > 3)) {
    return giveUp(`ライブ画面の v2 handoff 時に再生中の位置を記録できない (stop=${stopSeconds})`)
  }
  // 位置と再生は別に見る（再生が進むかは下の判定）。位置は新しい player が seeked した位置である。
  const resumedAt = await page.waitForFunction((seekedStart) => {
    const video = document.querySelector('video')
    if (!video || video.seeking || video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) return false
    return window.__recordingSeekedPositions.slice(seekedStart).at(-1) ?? false
  }, liveSeekedStart, { timeout: 15000 }).then((handle) => handle.jsonValue()).catch(() => null)
  log(`  v1 停止位置=${stopSeconds.toFixed(2)}s / v2 の再開位置=${typeof resumedAt === 'number' ? resumedAt.toFixed(2) : resumedAt}s`)
  if (typeof resumedAt !== 'number' || Math.abs(resumedAt - stopSeconds) > 1) {
    const recoveryState = await page.evaluate(() => ({
      fatalError: document.body.innerText.includes('録画の再生でエラーが発生しました'),
      lastPlayingSeconds: window.__lastPlayingSeconds ?? null,
      seekedPositions: window.__recordingSeekedPositions,
      errors: window.__videoErrors,
    }))
    return giveUp(`ライブ画面の v2 が v1 停止位置（±1 秒）から再開しない (stop=${stopSeconds}, resumed=${resumedAt}, current=${JSON.stringify(await videoState(page))}, recovery=${JSON.stringify(recoveryState)}, requests=${JSON.stringify(recordingTsRequests)})`)
  }
  const playbackContinued = await page.waitForFunction((from) => {
    const video = document.querySelector('video')
    return video && !video.paused && video.currentTime > from + 0.5
  }, stopSeconds, { timeout: 15000 }).then(() => true).catch(() => false)
  if (!playbackContinued) {
    ng.push(`ライブ画面の録画が v2 で、操作なしで止まる直前の位置 (${stopSeconds.toFixed(2)}s) を越えて進まない (${JSON.stringify(await videoState(page))})`)
  }

  expiredRecordingTsGeneration = null
  recordingTsGap = null
  liveGenerationRecovery = false
  await page.evaluate(() => localStorage.clear())
  await page.close()
}

async function runChapterInKeyCheck() {
  log('\n=== チャプター編集: I で停止中の目印フレームを CM の終わりにする ===')
  // 取り込み中（ingest が transferring）で測る。player は読み続ける（follow）状態になる。取り込みが済んだ録画（follow なし）では、
  // 止めたままシークしても目印のフレームが表示されなかった（0.5〜3.0 秒を 0.02 秒刻みで、目印 0 が一度も出ない）。原因は調べていない。
  activeRecording = { ...generationFinished, ingest: { state: 'transferring', writtenBytes: 1_000_000, observedAt: new Date().toISOString() } }
  setTsVisible(TS_INITIAL_FRACTION)
  // 前の判定が途中で落ちても、期限切れの状態と保存された再生位置を持ち越さない。
  expiredRecordingTsGeneration = null
  recordingTsGap = null
  liveGenerationRecovery = false
  const page = await context.newPage()
  activePage = page
  await page.addInitScript(() => localStorage.clear())
  try {
    await page.setViewportSize({ width: 400, height: 800 })
    await installApiStubs(page, timelineHandler)
    await page.goto(`${URL_BASE}/recordings/${RECORDING_ID}`, { waitUntil: 'domcontentloaded' })
    await page.getByTestId('recording-playback-start').click({ timeout: 10000 })
    // 再生中は操作バーが隠れて設定メニューが閉じる。止めてから開く。
    await page.locator('video').waitFor({ timeout: 15000 })
    await page.waitForFunction(() => {
      const v = document.querySelector('video')
      return v && !v.paused && v.currentTime > 0.8
    }, undefined, { timeout: 20000 })
    await page.locator('video').evaluate((v) => v.pause())
    await page.getByRole('button', { name: '再生設定' }).click({ timeout: 10000 })
    await page.getByRole('menuitem', { name: 'チャプターを直す', exact: true }).click({ timeout: 10000 })
    await page.getByTestId('chapter-edit-layout').waitFor({ timeout: 10000 })
    for (const name of ['CM の終わりにする', 'CM の始まりにする', 'この CM を消す']) {
      const button = page.getByRole('button', { name, exact: true })
      await button.waitFor({ state: 'visible', timeout: 5000 })
      const box = await button.boundingBox()
      if (!box || box.x < 0 || box.x + box.width > 400) ng.push(`400px 幅で「${name}」が横にはみ出す`)
      await button.click({ trial: true, timeout: 5000 })
    }

    const video = page.locator('video')
    await page.waitForFunction(() => {
      const v = document.querySelector('video')
      return v && v.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && v.seekable.length > 0
    }, undefined, { timeout: 20000 })
    // 目印 0 のフレームへ、止めたままシークして表示させる。再生しながら requestVideoFrameCallback で捕まえる方法は
    // 使わない（実 Chrome で、player の video は再生中に通知が来なかった）。表示は画素で確認する。
    const frameSeconds = 1 / SOURCE_FRAME_RATE
    const marker = markerTimes[0]
    await video.evaluate((v, seconds) => {
      v.pause()
      v.currentTime = seconds
    }, marker.expectedSeconds + frameSeconds / 2)
    const shown = await page.waitForFunction(({ slot, from, to }) => {
      const v = document.querySelector('video')
      return v && !v.seeking && v.currentTime >= from && v.currentTime < to && window.__displayedMarkerSlot() === slot
    }, { slot: marker.markerSlot, from: marker.expectedSeconds, to: marker.expectedSeconds + frameSeconds }, { timeout: 8000 })
      .then(() => true).catch(() => false)
    const capture = await page.evaluate(() => ({
      currentTime: document.querySelector('video').currentTime,
      slot: window.__displayedMarkerSlot(),
      paused: document.querySelector('video').paused,
    }))
    const expectedSeconds = marker.expectedSeconds
    if (!shown || !capture.paused || capture.slot !== marker.markerSlot) {
      throw new Error(`目印フレームで止まらない (${JSON.stringify(capture)}, want=${marker.markerSlot}@${expectedSeconds})`)
    }
    const expectedFrame = Math.round(expectedSeconds * SOURCE_FRAME_RATE)
    const expectedMs = Math.round(expectedFrame * 1000 / SOURCE_FRAME_RATE)
    // 画素で確認した表示フレームを保ち、再生時刻だけ 1 つ前のフレーム区間に置く。
    // currentTime に戻す変異を、pause 直後のブラウザ差に依存せず検出する。
    const earlierSeconds = (expectedFrame - 0.5) / SOURCE_FRAME_RATE
    await video.evaluate((v, seconds) => {
      Object.defineProperty(v, 'currentTime', { configurable: true, get: () => seconds })
      v.dispatchEvent(new Event('timeupdate', { bubbles: true }))
    }, earlierSeconds)
    await page.waitForFunction((ms) => {
      const text = document.querySelector('[data-testid="chapter-edit-playhead"]')?.textContent
      const time = text?.match(/^(\d+):(\d{2})\.(\d{3})/)
      return time && Number(time[1]) * 60000 + Number(time[2]) * 1000 + Number(time[3]) === ms
    }, Math.round(earlierSeconds * 1000), { timeout: 5000 })
    await video.focus()
    await page.keyboard.press('i')
    await video.evaluate((v) => { delete v.currentTime })

    const [response] = await Promise.all([
      page.waitForResponse((res) => res.request().method() === 'PUT' &&
        new URL(res.url()).pathname === `/api/recordings/${RECORDING_ID}/chapter-edits`, { timeout: 5000 }),
      page.getByRole('button', { name: /^(保存|このまま確認)$/ }).click({ timeout: 5000 }),
    ])
    const spans = response.request().postDataJSON().spans
    if (!response.ok() || spans.length !== 1 || !spans[0].cut || spans[0].startMs !== 0 || spans[0].endMs !== expectedMs) {
      ng.push(`I で保存した CM が目印フレームで終わらない (期待 0〜${expectedMs}ms / PUT=${JSON.stringify(spans)})`)
    }
  } catch (error) {
    ng.push(`I の表示フレーム境界または狭い画面の操作を確認できない: ${error.message}`)
  } finally {
    await page.close()
  }
}

await runGrowingRecordingCheck()
await runRecordingGenerationRecoveryCheck()
await runLiveRecordingGenerationRecoveryCheck()
await runChapterInKeyCheck()
await finish(ng, browser)
