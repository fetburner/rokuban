// ライブ中継の遅延（方法 1）と本番の視聴条件（方法 2）の計器。製品のライブ画面（/live）を
// 実 Chrome（channel: chrome）で開いて再生する。方法 1 は映像の番号を読み、方法 2 は映像を読まず
// 再生の状態（停止・先読み・player の stats）だけを記録する。CI の gate にはしない
// （遅延は外れても遅くなるだけで、壊れはしない）。
//
// ■ 方法 1（synthetic）: 合成映像 → フェイク mirakc → 実バイナリの中継 → 実 Chrome
//   前準備（web/ で。一度だけ）:
//     node e2e/live-latency/synth.mjs /tmp/e179-latency/synth660.ts 660    # 約 13 分
//     corepack pnpm build && (cd .. && go build -o /tmp/e179-latency/rokuban ./cmd/rokuban)
//   本測定（10 分）と測り方の検査（D=0 / D=2、各 3 分）:
//     node e2e/live-latency/measure.mjs synthetic --seconds 600 --delay-line-seconds 0 --out /tmp/e179-latency/run-D0-10min.json
//     node e2e/live-latency/measure.mjs synthetic --seconds 180 --delay-line-seconds 0 --out /tmp/e179-latency/check-D0.json
//     node e2e/live-latency/measure.mjs synthetic --seconds 180 --delay-line-seconds 2 --out /tmp/e179-latency/check-D2.json
//   使い DB は rokuban_e179_<乱数> を作って終了時に消す。開発用 DB は触らない。
//   測定値は「フェイクが TS を読んだ時刻（遅延線の手前）」から「表示された時刻」
//   （rVFC の meta.expectedDisplayTime）までの差。
//
// ■ 方法 2（observe）: 既存のサーバーを、この worktree の UI で観測する。本番への実行は親が行う。
//   /api の GET 以外は止め、止めた件数を出す。映像の番号は読まない（本番の映像は合成ではない）。
//   UI は計器の外で配る（web/ で。dist は synthetic と同じ bundle であること）:
//     node node_modules/vite/bin/vite.js preview --port 4399 --strictPort
//   観測（<api> と <streamer> は port-forward した URL。--stream-url は省略時 --api-url）:
//     node e2e/live-latency/measure.mjs observe --ui-url http://127.0.0.1:4399 --api-url http://<api> \
//       --stream-url http://<streamer> --site <site> --network-id <networkId> --service-id <serviceId> \
//       --seconds 1800 --out /tmp/e179-latency/prod-30min.json
//
// 出力 JSON には生データ（frames / ahead / events）と要約を含む。画像は保存しない。
import { randomBytes } from 'node:crypto'
import { execFile } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parseArgs, promisify } from 'node:util'
import { awaitHTTP, outputProcess, stopChild, unusedPort } from '../performance/environment.mjs'
import { launchBrowser, log, verifyBundleMatchesOrExit } from '../lib.mjs'
import { BITS, BLOCK_PX, STRIPE_Y } from './synth.mjs'
import { sendTimeMs, startFakeMirakc } from './fake-mirakc.mjs'

const exec = promisify(execFile)
const PSQL_URL = 'postgres://localhost:5432/postgres?sslmode=disable'
const WORK = '/tmp/e179-latency'

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    ts: { type: 'string', default: join(WORK, 'synth660.ts') },
    binary: { type: 'string', default: join(WORK, 'rokuban') },
    seconds: { type: 'string' },
    'delay-line-seconds': { type: 'string', default: '0' },
    out: { type: 'string' },
    'ui-url': { type: 'string' },
    'api-url': { type: 'string' },
    'stream-url': { type: 'string' },
    site: { type: 'string', default: 'default' },
    'network-id': { type: 'string' },
    'service-id': { type: 'string' },
  },
})
const mode = positionals[0]
if (mode !== 'synthetic' && mode !== 'observe') {
  console.error('usage: measure.mjs synthetic|observe [options]（冒頭コメント参照）')
  process.exit(2)
}
const seconds = Number(values.seconds ?? (mode === 'synthetic' ? 600 : 60))
const delayLineSeconds = Number(values['delay-line-seconds'])
const out = values.out ?? join(WORK, `${mode}-${Date.now()}.json`)

/**
 * installProbe は context.addInitScript で、ページのスクリプトより前に入れる。
 * - メディアのイベントは document の capture で受けるので、<video> が作り直されても取りこぼさない。
 * - rVFC は 100 ms ごとに今の <video> へ付け替える。古い要素の rVFC は token で止める。
 * - 先読みと stats は 1 秒ごとに記録する。
 * 自己完結させる（Playwright が関数の文字列を page へ送るため、外の変数は使えない）。
 */
function installProbe({ decode, bits, blockPx, stripeY }) {
  const frames = []
  const ahead = []
  const events = []
  // 画面がエラー表示に替わったことを示す文言（1 秒ごとに本文から探す）。
  const ERROR_TEXTS = ['ライブ視聴でエラーが発生しました', 'いま視聴できません', '録画サーバーの自宅側に接続できません']
  const width = bits * blockPx
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = 1
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  let ambiguous = 0
  let firstFrameAt = null
  let lastStats = null
  let current = null
  let token = 0

  // player は stats を CustomEvent で出す。先に見るため dispatchEvent を包み、元の戻り値を返す。
  const originalDispatch = EventTarget.prototype.dispatchEvent
  EventTarget.prototype.dispatchEvent = function dispatchEvent(event) {
    if (event && event.type === 'stats' && event instanceof CustomEvent && event.detail && typeof event.detail.dropped === 'number') {
      lastStats = { ...event.detail, t: Date.now() }
    }
    return originalDispatch.call(this, event)
  }

  for (const type of ['waiting', 'playing', 'stalled', 'error', 'loadeddata', 'canplay']) {
    document.addEventListener(type, (e) => {
      if (e.target instanceof HTMLVideoElement) events.push({ type, t: Date.now() })
    }, true)
  }

  const attach = (el) => {
    const mine = ++token
    current = el
    const onFrame = (_now, meta) => {
      if (mine !== token) return
      // 表示の時刻は meta.expectedDisplayTime。第 1 引数 now はコールバックの時刻で、表示の時刻ではない。
      const t = performance.timeOrigin + meta.expectedDisplayTime
      if (firstFrameAt === null) firstFrameAt = t
      if (decode && el.videoWidth > 0) {
        // 縞の行だけを描いて読む（1 行 = bits * blockPx 画素）。
        ctx.drawImage(el, 0, stripeY, width, 1, 0, 0, width, 1)
        const row = ctx.getImageData(0, 0, width, 1).data
        // 縞は 0 か 255 だけ。各ブロックの 5 画素がすべて黒か白でない（中間値がある）フレームは
        // 読めていない（表示が混ざっている）ので数えて捨てる。黒白が揃うものだけ番号にする。
        let n = 0
        let clean = true
        for (let k = 0; k < bits && clean; k++) {
          const xs = [16, 24, 32, 40, 48].map((dx) => row[(k * blockPx + dx) * 4])
          if (xs.some((v) => v > 48 && v < 208)) clean = false
          else if (xs[2] >= 128) n += 2 ** k
        }
        if (clean) frames.push({ t, n, presentationTime: meta.presentationTime })
        else ambiguous++
      }
      el.requestVideoFrameCallback(onFrame)
    }
    el.requestVideoFrameCallback(onFrame)
  }

  const attachTimer = setInterval(() => {
    const el = document.querySelector('video')
    if (el && el !== current && typeof el.requestVideoFrameCallback === 'function') attach(el)
  }, 100)

  const sampleTimer = setInterval(() => {
    const video = current
    if (!video) return
    let value = null
    for (let i = 0; i < video.buffered.length; i++) {
      if (video.buffered.start(i) <= video.currentTime && video.currentTime <= video.buffered.end(i)) {
        value = video.buffered.end(i) - video.currentTime
      }
    }
    const q = video.getVideoPlaybackQuality()
    const text = document.body?.innerText ?? ''
    const errorText = ERROR_TEXTS.find((s) => text.includes(s)) ?? null
    ahead.push({
      t: Date.now(), ahead: value, currentTime: video.currentTime, paused: video.paused,
      readyState: video.readyState, stats: lastStats, errorText,
      quality: { dropped: q.droppedVideoFrames, total: q.totalVideoFrames },
    })
  }, 1000)

  window.__latency = {
    frames, ahead, events,
    ambiguous: () => ambiguous,
    firstFrameAt: () => firstFrameAt,
    // stop は計測を止めて、止めた時刻を返す（開いたままの停止の終端に使う）。
    stop: () => {
      token++
      clearInterval(attachTimer)
      clearInterval(sampleTimer)
      return Date.now()
    },
  }
}

/** 製品の /api/** を埋める画面メタデータ（live-boundary.mjs と同じ形。/live/stream は含まない）。 */
function fixtures(networkId, serviceId) {
  const now = Date.now()
  const composite = networkId * 100_000 + serviceId
  const service = {
    id: composite, networkId, serviceId, name: '計測チャンネル', channelType: 'GR', channel: '27',
    remoteControlKeyId: 1, hasLogoData: false, hasPrograms: true, site: 'default',
  }
  const program = {
    programId: 1, networkId, serviceId, eventId: 1,
    startAt: new Date(now - 10 * 60_000).toISOString(), endAt: new Date(now + 50 * 60_000).toISOString(),
    durationMs: 60 * 60_000, name: '計測番組', description: '', genres: [0], isFree: true,
  }
  return { service, program }
}

/**
 * openLive は /live を開いて再生を押す。probe は init script で先に入れておく。
 * timing は起動の時系列（操作バーの「再生」直前と、最初の /live/stream の要求）を後から埋める。
 * `routeApi` は page の /api の配線を与える。
 */
async function openLive(browser, url, routeApi, probeArg) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: 'ja-JP', timezoneId: 'Asia/Tokyo' })
  await context.addInitScript(installProbe, probeArg)
  const page = await context.newPage()
  const pageErrors = []
  const streamRequests = []
  const timing = { playClickAt: null, streamRequestAt: null }
  page.on('pageerror', (error) => pageErrors.push(error.message))
  page.on('request', (request) => {
    const u = request.url()
    if (/\/live\//.test(u)) streamRequests.push(u.replace(/^https?:\/\/[^/]+/, ''))
    if (timing.streamRequestAt === null && /\/live\/stream(?:[?#]|$)/.test(u)) timing.streamRequestAt = Date.now()
  })
  await routeApi(page)
  await page.goto(url, { waitUntil: 'domcontentloaded' })
  // 選択画面の「再生」で LivePlayer をマウントし、操作バーの「再生」で視聴を始める（利用者の操作と同じ 2 段）。
  await page.getByRole('button', { name: /再生/ }).first().click()
  await page.waitForSelector('video', { state: 'attached', timeout: 30_000 })
  timing.playClickAt = Date.now()
  await page.getByRole('button', { name: '再生', exact: true }).click()
  return { context, page, pageErrors, streamRequests, timing }
}

/** waitProbe は probe が入っていて、rVFC が使えることを確かめる。 */
async function waitProbe(page) {
  const ok = await page.evaluate(() => !!window.__latency && typeof HTMLVideoElement.prototype.requestVideoFrameCallback === 'function')
  if (!ok) throw new Error('probe が入っていない（init script / requestVideoFrameCallback を確認）')
}

function quantile(sorted, q) {
  if (sorted.length === 0) return null
  return sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)]
}

function summarize(values) {
  const sorted = [...values].sort((a, b) => a - b)
  return {
    count: sorted.length,
    median: quantile(sorted, 0.5),
    p95: quantile(sorted, 0.95),
    min: sorted[0] ?? null,
    max: sorted.at(-1) ?? null,
  }
}

/**
 * analyzeSynthetic は rVFC の番号を、フェイクが読んだ時刻（遅延線の手前）と突き合わせる。
 * 番号の無い・範囲外の点は数えて捨てる。N が前の値から 0 か +1 以外に飛んだ点も数える。
 */
function analyzeSynthetic(raw, streams, index) {
  const delays = []
  const frames = []
  let noIndex = 0
  let noSend = 0
  let outliers = 0
  let jumps = 0
  let prevN = null
  for (const f of raw.frames) {
    if (prevN !== null && f.n !== prevN && f.n !== prevN + 1) jumps++
    prevN = f.n
    const entry = index.frames[f.n]
    if (!entry) { noIndex++; continue }
    const stream = [...streams].reverse().find((s) => s.t0Ms <= f.t) ?? streams[0]
    const send = stream ? sendTimeMs(stream, entry[0] + entry[1] - 1) : null
    if (send === null) { noSend++; continue }
    const delay = f.t - send
    if (delay < -500 || delay > 60_000) { outliers++; continue }
    delays.push(delay)
    frames.push({ t: f.t, n: f.n, delayMs: delay })
  }
  // 先読みとの差: 1 秒ごとの先読みの時点で、直前に表示されたフレームの遅延と比べる
  const diffs = []
  let j = 0
  for (const a of raw.ahead) {
    while (j + 1 < frames.length && frames[j + 1].t <= a.t) j++
    if (a.ahead === null || frames[j] === undefined || frames[j].t > a.t) continue
    diffs.push(frames[j].delayMs - a.ahead * 1000)
  }
  return {
    delayMs: summarize(delays),
    delayMinusAheadMs: summarize(diffs),
    rejected: { ambiguousFrames: raw.ambiguous, noIndex, noSend, outliers, numberJumps: jumps },
    samples: frames,
  }
}

/** startupSummary は起動の時系列を「再生ボタン（操作バー）を押した時刻」起点の ms で返す。無ければ null。 */
function startupSummary(timing, raw) {
  const rel = (t) => (t == null ? null : t - timing.playClickAt)
  const firstOf = (type) => raw.events.find((e) => e.type === type)?.t ?? null
  return {
    streamRequestMs: rel(timing.streamRequestAt),
    firstFrameMs: rel(raw.firstFrameAt),
    firstPlayingMs: rel(firstOf('playing')),
    firstWaitingMs: rel(firstOf('waiting')),
  }
}

/**
 * summarizeStalls は waiting で開いて playing で閉じる。計測の終わり（endAt）に開いたままの停止は
 * endAt で閉じ、open: true を付けて数える。startMs は再生ボタン起点。
 */
function summarizeStalls(events, endAt, playClickAt) {
  const list = []
  let open = null
  // 最初の playing より前の waiting は起動の待ち（startup.firstPlayingMs で見る）なので停止に数えない。
  const firstPlaying = events.findIndex((e) => e.type === 'playing')
  const after = firstPlaying < 0 ? [] : events.slice(firstPlaying + 1)
  for (const e of after) {
    if (e.type === 'waiting' && open === null) open = e.t
    else if (e.type === 'playing' && open !== null) {
      list.push({ startMs: open - playClickAt, durationMs: e.t - open, open: false })
      open = null
    }
  }
  if (open !== null) list.push({ startMs: open - playClickAt, durationMs: endAt - open, open: true })
  const durations = list.map((s) => s.durationMs)
  return {
    count: list.length,
    totalMs: durations.reduce((a, b) => a + b, 0),
    maxMs: Math.max(0, ...durations),
    list,
  }
}

/** playerStatsOf は最初と最後の非 null の player stats を返す。 */
function playerStatsOf(ahead) {
  const withStats = ahead.filter((a) => a.stats)
  const pick = (s) => (s ? { dropped: s.dropped, scrambled: s.scrambled, errors: s.errors, videoFrames: s.videoFrames, totalFps: s.totalFps } : null)
  return { first: pick(withStats[0]?.stats ?? null), last: pick(withStats.at(-1)?.stats ?? null) }
}

/** errorSummary は画面がエラー表示に替わった最初の記録を、再生ボタン起点の ms で返す。無ければ null。 */
function errorSummary(raw, timing) {
  const hit = raw.ahead.find((a) => a.errorText != null)
  return hit ? { atMs: hit.t - timing.playClickAt, text: hit.errorText } : null
}

/** summarizeCommon は両モードの要約（起動・先読み・停止・品質の 2 系統・エラー）。 */
function summarizeCommon(raw, timing) {
  return {
    startup: startupSummary(timing, raw),
    error: errorSummary(raw, timing),
    aheadSeconds: summarize(raw.ahead.map((a) => a.ahead).filter((v) => v !== null)),
    stalls: summarizeStalls(raw.events, raw.stoppedAt, timing.playClickAt),
    quality: { first: raw.ahead[0]?.quality ?? null, last: raw.ahead.at(-1)?.quality ?? null },
    playerStats: playerStatsOf(raw.ahead),
  }
}

async function runSynthetic() {
  const index = JSON.parse(await readFile(`${values.ts}.index.json`, 'utf8'))
  const work = join(WORK, `run-${Date.now()}`)
  await mkdir(work, { recursive: true })
  const fake = await startFakeMirakc({
    tsPath: values.ts,
    sizeBytes: index.sizeBytes,
    durationSec: index.durationSec,
    delayLineSeconds,
  })
  const dbName = `rokuban_e179_${randomBytes(4).toString('hex')}`
  const port = await unusedPort()
  const user = process.env.USER ?? 'postgres'
  const configPath = join(work, 'config.yml')
  const mediaDir = join(work, 'media')
  await mkdir(mediaDir, { recursive: true })
  await writeFile(configPath, [
    'server:', `  listen: "127.0.0.1:${port}"`, '  allowed_hosts: []',
    'db:', '  host: localhost', '  port: 5432', `  user: ${user}`, '  password: e179local',
    `  database: ${dbName}`, '  sslmode: disable',
    'mirakcs:', '  - site: default', `    url: ${fake.url}`,
    'storage:', '  stores:', '    main: { kind: fs }', '  originals:', '    - store: main',
    '  derived: main', `  media_dir: ${mediaDir}`, `  scratch_dir: ${join(work, 'scratch')}`,
    'live:', '  enabled: true', '  ffmpeg: ffmpeg', '  ffprobe: ffprobe',
    `  segment_dir: ${join(work, 'seg')}`, '  max_sessions: 4', '  idle_timeout: 30s', '  tuner_priority: 1',
    '  profiles:', '    - name: h264', '      video_codec: libx264', '      audio_codec: aac', '      height: 720',
    'log:', '  level: info', '  format: text', '',
  ].join('\n'))
  let server = null
  let browser = null
  const ng = []
  try {
    await exec('psql', [PSQL_URL, '-v', 'ON_ERROR_STOP=1', '-c', `CREATE DATABASE ${dbName}`])
    await exec(values.binary, ['migrate', 'up', '--config', configPath], { maxBuffer: 1 << 24 })
    server = await outputProcess(values.binary, ['server', '--roles', 'api,streamer', '--sites', 'default', '--config', configPath],
      join(work, 'server.log'), process.env)
    const base = `http://127.0.0.1:${port}`
    await awaitHTTP(`${base}/api/sites`, server)
    await verifyBundleMatchesOrExit(base, ng)
    if (ng.length) throw new Error(ng.join('; '))

    const { service, program } = fixtures(1, 1024)
    const url = `${base}/live?site=default&service=${service.id}`
    const apiRoutes = async (page) => {
      await page.route((u) => u.pathname.startsWith('/api/') && !/\/live\/stream$/.test(u.pathname), async (route) => {
        const path = new URL(route.request().url()).pathname
        const json = (body) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })
        if (path === '/api/events') return route.fulfill({ status: 204 })
        if (path === '/api/sites') return json(['default'])
        if (path === '/api/capabilities') return json({ live: true })
        if (path === '/api/sites/default/services') return json([service])
        if (path === '/api/sites/default/programs') return json([program])
        return json([])
      })
    }
    browser = await launchBrowser('chromium', { channel: 'chrome', args: ['--autoplay-policy=no-user-gesture-required'] })
    const probeArg = { decode: true, bits: BITS, blockPx: BLOCK_PX, stripeY: STRIPE_Y }
    const { context, page, pageErrors, streamRequests, timing } = await openLive(browser, url, apiRoutes, probeArg)
    await waitProbe(page)
    try {
      await page.waitForFunction(() => window.__latency?.frames.length >= 60, null, { timeout: 90_000 })
    } catch (err) {
      // 失敗の形を残す: 中継の要求が出たか、<video> の状態、ページ例外。
      const state = await page.evaluate(() => {
        const v = document.querySelector('video')
        return v && { readyState: v.readyState, error: v.error?.message ?? null, currentTime: v.currentTime, paused: v.paused,
          frames: window.__latency?.frames.length ?? null, ambiguous: window.__latency?.ambiguous() ?? null,
          events: window.__latency?.events.slice(-8) ?? null, ahead: window.__latency?.ahead.slice(-4) ?? null,
          videos: document.querySelectorAll('video').length }
      })
      throw new Error(`計測の開始（60 フレーム）に届かない: state=${JSON.stringify(state)} streamRequests=${JSON.stringify(streamRequests)} pageErrors=${JSON.stringify(pageErrors)}`, { cause: err })
    }
    log(`計測中: ${seconds} 秒（delay-line=${delayLineSeconds}s）`)
    await page.waitForTimeout(seconds * 1000)
    const raw = await page.evaluate(() => {
      const stoppedAt = window.__latency.stop()
      return {
        frames: window.__latency.frames, ahead: window.__latency.ahead, events: window.__latency.events,
        ambiguous: window.__latency.ambiguous(), firstFrameAt: window.__latency.firstFrameAt(), stoppedAt,
      }
    })
    const chromeVersion = browser.version()
    await context.close()
    if (pageErrors.length) ng.push(`ページ例外: ${pageErrors.join(' / ')}`)
    const analysis = analyzeSynthetic(raw, fake.streams, index)
    const result = {
      mode: 'synthetic',
      condition: {
        measuredAt: new Date().toISOString(), chromeVersion, seconds, delayLineSeconds,
        ts: values.ts, tsBytes: index.sizeBytes, tsDurationSec: index.durationSec,
        streams: fake.streams.length, streamRelayPath: '/live/stream',
      },
      timing,
      summary: { ...summarizeCommon(raw, timing), delayMs: analysis.delayMs, delayMinusAheadMs: analysis.delayMinusAheadMs, rejected: analysis.rejected },
      raw: { frames: analysis.samples, ahead: raw.ahead, events: raw.events, firstFrameAt: raw.firstFrameAt, stoppedAt: raw.stoppedAt },
      pageErrors,
    }
    await writeFile(out, JSON.stringify(result))
    console.log(JSON.stringify(result.summary, null, 2))
    log(`書き出し: ${out}`)
    if (analysis.delayMs.count === 0) throw new Error('遅延が 1 点も測れなかった（縞の読み取り・index を確認する）')
  } finally {
    if (browser) await browser.close()
    await stopChild(server)
    await fake.close()
    await exec('psql', [PSQL_URL, '-c', `DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`]).catch((err) => log(`DROP 失敗: ${err.message}`))
  }
}

async function runObserve() {
  const uiUrl = values['ui-url']
  const apiUrl = values['api-url']
  if (!uiUrl || !apiUrl || !values['network-id'] || !values['service-id']) {
    throw new Error('observe は --ui-url --api-url --network-id --service-id が要る')
  }
  const streamUrl = values['stream-url'] ?? apiUrl
  const ng = []
  await verifyBundleMatchesOrExit(uiUrl, ng)
  if (ng.length) throw new Error(ng.join('; '))
  const list = await fetch(`${apiUrl}/api/sites/${values.site}/services`, { redirect: 'error' })
  if (!list.ok) throw new Error(`GET services が ${list.status}`)
  const services = await list.json()
  const match = services.find((s) => String(s.networkId) === values['network-id'] && String(s.serviceId) === values['service-id'])
  if (!match) throw new Error('指定の networkId/serviceId が services に無い')
  let blocked = 0
  const routeApi = async (page) => {
    // GET は api / streamer へ転送する（画面のメタデータと中継の要求）。それ以外は止めて件数を数える。
    await page.route('**/api/**', async (route) => {
      const request = route.request()
      if (request.method() !== 'GET') {
        blocked++
        return route.abort()
      }
      const u = new URL(request.url())
      const target = u.pathname.endsWith('/live/stream') ? streamUrl : apiUrl
      return route.continue({ url: `${target.replace(/\/$/, '')}${u.pathname}${u.search}` })
    })
  }
  const browser = await launchBrowser('chromium', { channel: 'chrome', args: ['--autoplay-policy=no-user-gesture-required'] })
  let raw
  let chromeVersion
  let timing
  const probeArg = { decode: false, bits: BITS, blockPx: BLOCK_PX, stripeY: STRIPE_Y }
  try {
    const opened = await openLive(browser, `${uiUrl}/live?site=${values.site}&service=${match.id}`, routeApi, probeArg)
    const { context, page, pageErrors } = opened
    timing = opened.timing
    await waitProbe(page)
    log(`観測中: ${seconds} 秒`)
    await page.waitForTimeout(seconds * 1000)
    raw = await page.evaluate(() => {
      const stoppedAt = window.__latency.stop()
      return { ahead: window.__latency.ahead, events: window.__latency.events, firstFrameAt: window.__latency.firstFrameAt(), stoppedAt }
    })
    chromeVersion = browser.version()
    await context.close()
    if (pageErrors.length) raw.pageErrors = pageErrors
  } finally {
    await browser.close()
  }
  const summary = { ...summarizeCommon(raw, timing), blockedNonGetApi: blocked }
  const result = {
    mode: 'observe',
    condition: {
      measuredAt: new Date().toISOString(), chromeVersion, seconds, uiUrl, apiUrl, streamUrl,
      site: values.site, networkId: match.networkId, serviceId: match.serviceId,
    },
    timing,
    summary,
    raw,
  }
  await writeFile(out, JSON.stringify(result))
  console.log(JSON.stringify(summary, null, 2))
  log(`書き出し: ${out}`)
}

await mkdir(WORK, { recursive: true })
if (mode === 'synthetic') await runSynthetic()
else await runObserve()
