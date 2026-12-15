// ホーム（見る）の起動・問い合わせ・主役の決定・画像要求・描画・再開フレーム取得の時系列を、
// 回線と CPU を実際に絞った Chrome で測る。値は壁時計の観測で、Lighthouse の simulate 推計ではない。
// API とメディアは home-server.mjs の固定応答なので、実 DB の処理時間は含まない。
//
//   cd web && pnpm build
//   node e2e/performance/home-timeline.mjs --out /tmp/home.json
//   # 試作したビルドと同じ条件で交互に比べる（名前=dist[:シナリオ+シナリオ]）
//   node e2e/performance/home-timeline.mjs --dist base=dist --dist early=/tmp/dist-early:typical+finished-slow
//
// ブラウザはインストール済みの Google Chrome（--channel chrome）か --chrome で指した実行ファイルを、
// 使い捨ての状態で起動する。通常の CI では回さず、Lighthouse benchmark (opt-in) の home-timeline で
// main との分岐点とこの枝のビルドを交互に比べる。ほかの性能測定と同時に回さないよう run.mjs と同じロックを取る。
import assert from 'node:assert/strict'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { cpus, loadavg, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { chromium } from 'playwright'
import {
  ListContinueWatchingResponseItem,
  ListRecordingsResponseItem,
  ListReservationScheduleResponseItem,
  ListReservationsResponseItem,
} from '../../src/api/zod.ts'
import { validateFixturesOrExit } from '../lib.mjs'
import { homeFixtures, makeHomeMedia, startHomeServer } from './home-server.mjs'

const DEVICES = {
  mobile: {
    context: { viewport: { width: 412, height: 823 }, deviceScaleFactor: 1.75, isMobile: true, hasTouch: true },
    link: { latency: 150, downloadThroughput: 204_800, uploadThroughput: 96_000 },
    cpu: 4,
  },
  desktop: {
    context: { viewport: { width: 1350, height: 940 }, deviceScaleFactor: 1 },
    link: { latency: 40, downloadThroughput: 1_310_720, uploadThroughput: 1_310_720 },
    cpu: 1,
  },
}

const SCENARIOS = {
  typical: { hero: 1 },
  'finished-slow': { hero: 1, delays: { finished: 1000 } },
  'continue-slow': { hero: 1, delays: { continue: 1000 } },
  'others-slow': { hero: 1, delays: { failed: 1000, reservations: 1000, schedule: 1000, breakers: 1000, overages: 1000 } },
  'no-continue': { hero: 101, continueCount: 0 },
  // 以下は診断用。和文 webfont の取得を止める（帯域と接続の両方が空く）。
  'no-webfont': { hero: 1, block: ['*noto-sans-jp*'] },
  // webfont を別オリジンから配る。接続数の上限による待ちだけが無くなり、回線の絞りは共通。
  'font-origin': { hero: 1, splitFontOrigin: true },
  // 保存位置の動画と新着の小画像を止め、主画像との帯域の分け合いを切り分ける。
  'no-video-small': { hero: 1, block: ['*/file?*', '*size=small*'] },
}

// このコールバックはブラウザに直列化して渡す。モジュールの束縛を参照しない。
function instrument() {
  const home = (window.__home = { lcp: [], shifts: [], heroes: [], marks: {}, hasVideo: false })
  const mark = (name) => { home.marks[name] ??= performance.now() }
  const describe = (node) => {
    const element = node?.nodeType === 1 ? node : node?.parentElement
    if (!element) return null
    const owner = element.closest('[data-testid], section[aria-label], section[aria-labelledby], header')
    const name = owner?.dataset.testid ?? owner?.getAttribute('aria-label') ??
      owner?.getAttribute('aria-labelledby') ?? owner?.tagName.toLowerCase()
    return `${element.tagName.toLowerCase()}@${name ?? '-'}`
  }
  new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      home.lcp.push({ t: entry.startTime, size: entry.size, url: entry.url, element: describe(entry.element) })
    }
  }).observe({ type: 'largest-contentful-paint', buffered: true })
  new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      if (entry.hadRecentInput) continue
      home.shifts.push({ t: entry.startTime, value: entry.value, sources: entry.sources.map((source) => ({
        node: describe(source.node),
        from: [Math.round(source.previousRect.y), Math.round(source.previousRect.height)],
        to: [Math.round(source.currentRect.y), Math.round(source.currentRect.height)],
      })) })
    }
  }).observe({ type: 'layout-shift', buffered: true })
  let painting = false
  function check() {
    if (document.querySelector('[aria-label="次に見る録画を読み込み中"]')) mark('skeleton')
    if (document.querySelector('[data-testid="home-new-arrivals-grid"]')) mark('arrivals')
    if (document.querySelector('[data-testid="home-recording-strip"]')) mark('strip')
    const section = document.querySelector('section[aria-label="次に見る 1 本"]')
    if (!section) return
    const href = section.querySelector('[data-testid="home-primary-action"]')?.getAttribute('href')
    if (href && home.heroes.at(-1)?.href !== href) home.heroes.push({ href, t: performance.now() })
    mark('decided')
    const image = section.querySelector('[data-testid="home-hero-thumbnail-image"]')
    if (!painting && image?.complete && image.naturalWidth > 0) {
      painting = true
      mark('posterLoaded')
      // 読み込み完了の次の次のフレームを「主役が画像と操作つきで見える」時刻にする。
      requestAnimationFrame(() => requestAnimationFrame(() => mark('usable')))
    }
    const video = section.querySelector('[data-testid="home-hero-resume-video"]')
    if (video) home.hasVideo = true
    if (video?.dataset.resumeState === 'ready') mark('resumeReady')
    if (video?.dataset.resumeState === 'failed') mark('resumeFailed')
  }
  new MutationObserver(check).observe(document, { subtree: true, childList: true, attributes: true })
  document.addEventListener('load', check, true)
}

// sessionCLS は CLS の定義（1 秒以内の間隔で続き、長さ 5 秒までのまとまりの最大値）を計算する。
function sessionCLS(shifts) {
  let best = 0
  let sum = 0
  let first = 0
  let last = -Infinity
  for (const { t, value } of shifts) {
    if (t - last > 1000 || t - first > 5000) {
      sum = 0
      first = t
    }
    sum += value
    last = t
    best = Math.max(best, sum)
  }
  return best
}

async function measure(browser, server, deviceName, scenarioName) {
  const device = DEVICES[deviceName]
  const scenario = SCENARIOS[scenarioName]
  server.state.scenario = scenario
  const context = await browser.newContext({ ...device.context, locale: 'ja-JP', timezoneId: 'Asia/Tokyo' })
  try {
    await context.addInitScript(instrument)
    const page = await context.newPage()
    const errors = []
    page.on('pageerror', (error) => errors.push(error.message))
    const cdp = await context.newCDPSession(page)
    const requests = new Map()
    let lastVideoData = 0
    cdp.on('Network.requestWillBeSent', ({ requestId, request, timestamp, type }) => {
      const url = new URL(request.url)
      requests.set(requestId, {
        path: url.pathname + url.search, origin: url.origin, type, start: timestamp, priority: request.initialPriority,
        chunks: [],
      })
    })
    cdp.on('Network.requestWillBeSentExtraInfo', ({ requestId, headers }) => {
      const item = requests.get(requestId)
      if (item) item.range = headers.Range ?? headers.range
    })
    cdp.on('Network.dataReceived', ({ requestId, timestamp, dataLength }) => {
      const item = requests.get(requestId)
      if (!item) return
      item.chunks.push([timestamp, dataLength])
      if (item.path.includes('/file?')) lastVideoData = Date.now()
    })
    for (const event of ['Network.loadingFinished', 'Network.loadingFailed']) {
      cdp.on(event, ({ requestId, timestamp }) => {
        const item = requests.get(requestId)
        if (item) item.end = timestamp
      })
    }
    await cdp.send('Network.enable')
    await cdp.send('Network.emulateNetworkConditions', { offline: false, ...device.link })
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: device.cpu })
    if (scenario.block) await cdp.send('Network.setBlockedURLs', { urls: scenario.block })
    await page.goto(server.origin + '/', { waitUntil: 'commit' })

    const deadline = Date.now() + 90_000
    let quietSince
    for (;;) {
      const state = await page.evaluate(() => window.__home && { marks: window.__home.marks, hasVideo: window.__home.hasVideo })
      const apiPending = [...requests.values()].some((r) => r.path.startsWith('/api/') && r.path !== '/api/events' &&
        !r.path.includes('/file?') && r.end === undefined)
      // 再開フレームの打ち切り（failed）の後も取得が続くことがある。状態が決まってから 5 秒間、
      // 動画のデータが届かなくなるまで見る。
      const done = state?.marks.usable !== undefined && !apiPending && (!state.hasVideo ||
        ((state.marks.resumeReady !== undefined || state.marks.resumeFailed !== undefined) &&
          Date.now() - lastVideoData > 5000))
      quietSince = done ? quietSince ?? Date.now() : undefined
      if (quietSince !== undefined && Date.now() - quietSince > 1500) break
      assert.ok(Date.now() < deadline, `timed out: ${JSON.stringify(state)} errors=${errors}`)
      await wait(250)
    }

    const data = await page.evaluate(() => ({
      home: window.__home,
      ttfb: performance.getEntriesByType('navigation')[0].responseStart,
      fcp: performance.getEntriesByName('first-contentful-paint')[0]?.startTime,
      resources: performance.getEntriesByType('resource').map((e) => ({
        path: new URL(e.name).pathname + new URL(e.name).search,
        start: e.startTime, requestStart: e.requestStart, end: e.responseEnd, transfer: e.transferSize,
      })),
      resumeState: document.querySelector('[data-testid="home-hero-resume-video"]')?.dataset.resumeState,
    }))
    assert.deepEqual(errors, [], 'page errors')
    assert.deepEqual(server.state.unknown, [], 'unexpected API requests')
    if (scenario.splitFontOrigin) {
      const fonts = [...requests.values()].filter((r) => r.path.endsWith('.woff2'))
      assert.ok(fonts.length > 0 && fonts.every((r) => r.origin !== server.origin), 'fonts did not move to the other origin')
    }
    // 主役は期待した 1 本だけで、途中で入れ替わらない。
    assert.deepEqual(data.home.heroes.map((h) => h.href), [`/recordings/${scenario.hero}`], 'hero sequence')

    const origin = [...requests.values()].find((r) => r.type === 'Document').start
    const at = (seconds) => (seconds - origin) * 1000
    const resource = (match) => data.resources.find((r) => match.test(r.path))
    const api = Object.fromEntries(Object.entries({
      continue: /^\/api\/recordings\/continue-watching$/, finished: /^\/api\/recordings\?status=finished/,
      recording: /^\/api\/recordings\?status=recording/, failed: /^\/api\/recordings\?status=failed/,
      reservations: /^\/api\/reservations/, breakers: /^\/api\/breakers/, overages: /^\/api\/capacity/,
      capabilities: /^\/api\/capabilities/,
    }).map(([key, match]) => {
      const r = resource(match)
      return [key, r && { start: r.start, requestStart: r.requestStart, end: r.end, transfer: r.transfer }]
    }))
    const posterPath = `/api/media/recordings/${scenario.hero}/thumbnail`
    const poster = data.resources.find((r) => r.path === posterPath)
    const posterRequests = [...requests.values()].filter((r) => r.path === posterPath)
    const videoRequests = [...requests.values()].filter((r) => r.path.includes('/file?'))
    const chunks = videoRequests.flatMap((r) => r.chunks)
    const lcp = data.home.lcp.at(-1)
    const marks = data.home.marks
    return {
      ttfb: data.ttfb,
      fcp: data.fcp,
      entryEnd: resource(/^\/assets\/index-.*\.js$/)?.end,
      cssEnd: resource(/^\/assets\/index-.*\.css$/)?.end,
      homeChunkEnd: resource(/^\/assets\/home-.*\.js$/)?.end,
      api,
      continueEnd: api.continue?.end,
      continueRequestCount: [...requests.values()].filter((r) => r.path === '/api/recordings/continue-watching').length,
      finishedRequestCount: [...requests.values()].filter((r) => r.path.startsWith('/api/recordings?status=finished')).length,
      finishedEnd: api.finished?.end,
      decided: marks.decided,
      posterStart: poster?.start,
      posterRequestStart: poster?.requestStart,
      posterEnd: poster?.end,
      posterBytes: poster?.transfer,
      posterPriority: posterRequests[0]?.priority,
      posterRequestCount: posterRequests.length,
      usable: marks.usable,
      lcp: lcp?.t,
      lcpElement: lcp?.element,
      loadDelay: poster && poster.requestStart - data.ttfb,
      loadDuration: poster && poster.end - poster.requestStart,
      renderDelay: poster && lcp?.url.endsWith(posterPath) ? lcp.t - poster.end : undefined,
      resumeReady: marks.resumeReady,
      resumeFailed: marks.resumeFailed,
      videoStart: videoRequests.length ? at(Math.min(...videoRequests.map((r) => r.start))) : undefined,
      videoRequests: videoRequests.map((r) => ({ range: r.range, start: at(r.start), bytes: r.chunks.reduce((n, [, b]) => n + b, 0) })),
      videoBytes: chunks.reduce((n, [, b]) => n + b, 0),
      videoBytesBeforePoster: poster ? chunks.reduce((n, [t, b]) => n + (at(t) <= poster.end ? b : 0), 0) : 0,
      videoEnd: chunks.length ? at(Math.max(...chunks.map(([t]) => t))) : undefined,
      resumeState: data.resumeState,
      arrivals: marks.arrivals,
      strip: marks.strip,
      cls: sessionCLS(data.home.shifts),
      shifts: data.home.shifts,
      requests: [...requests.values()].map((r) => ({
        path: r.path, priority: r.priority, start: at(r.start), end: r.end === undefined ? undefined : at(r.end),
      })),
    }
  } finally {
    await context.close()
  }
}

function median(values) {
  const sorted = values.filter((v) => v !== undefined).sort((a, b) => a - b)
  if (!sorted.length) return undefined
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
}

const COLUMNS = ['ttfb', 'fcp', 'homeChunkEnd', 'continueEnd', 'finishedEnd', 'decided', 'posterStart', 'posterEnd',
  'usable', 'lcp', 'loadDelay', 'loadDuration', 'renderDelay', 'resumeReady', 'resumeFailed', 'videoBytes',
  'videoBytesBeforePoster', 'videoEnd', 'strip', 'cls']

function summarize(results) {
  const groups = Map.groupBy(results, (r) => `${r.device}/${r.scenario}/${r.variant}`)
  return [...groups].sort(([a], [b]) => a.localeCompare(b)).map(([key, group]) => ({
    key,
    samples: group.length,
    lcpElement: [...new Set(group.map((r) => r.metrics.lcpElement))].join(' | '),
    median: Object.fromEntries(COLUMNS.map((column) => [column, median(group.map((r) => r.metrics[column]))])),
    min: Object.fromEntries(COLUMNS.map((column) => [column, Math.min(...group.map((r) => r.metrics[column] ?? Infinity))])),
    max: Object.fromEntries(COLUMNS.map((column) => [column, Math.max(...group.map((r) => r.metrics[column] ?? -Infinity))])),
  }))
}

function printSummary(summary) {
  const show = (column, value) => value === undefined ? '-' :
    column === 'cls' ? value.toFixed(3) : column.startsWith('videoBytes') ? `${Math.round(value / 1024)}K` : String(Math.round(value))
  console.log(['condition', 'n', ...COLUMNS].join('\t'))
  for (const row of summary) {
    console.log([row.key, row.samples, ...COLUMNS.map((column) => show(column, row.median[column]))].join('\t'))
  }
}

async function main() {
  const { values } = parseArgs({ options: {
    dist: { type: 'string', multiple: true },
    device: { type: 'string', multiple: true },
    scenario: { type: 'string', multiple: true },
    samples: { type: 'string', default: '5' },
    media: { type: 'string', default: join(tmpdir(), 'rokuban-home-media') },
    channel: { type: 'string', default: 'chrome' },
    // 実行ファイルを直に指す（CI の Chrome for Testing）。指すと --channel は使わない。
    chrome: { type: 'string' },
    out: { type: 'string' },
  } })
  const samples = Number(values.samples)
  assert.ok(Number.isSafeInteger(samples) && samples > 0, 'invalid --samples')
  const devices = values.device ?? Object.keys(DEVICES)
  const scenarios = values.scenario ?? Object.keys(SCENARIOS)
  const variants = (values.dist ?? ['base=dist']).map((spec) => {
    const [, name, dist, only] = /^([^=]+)=([^:]+)(?::(.+))?$/.exec(spec) ?? []
    assert.ok(name, `--dist expects name=path[:scenario+scenario], got ${spec}`)
    return { name, dist: resolve(dist), scenarios: only ? only.split('+') : scenarios }
  })
  for (const name of [...devices.map((d) => DEVICES[d]), ...variants.flatMap((v) => v.scenarios.map((s) => SCENARIOS[s]))]) {
    assert.ok(name, 'unknown --device or scenario')
  }

  // 固定応答が契約からずれると、実画面と違うものを測る。
  const fixtures = homeFixtures()
  await validateFixturesOrExit([
    ...fixtures.continue.map((item) => ['continue-watching', ListContinueWatchingResponseItem, item]),
    ...[...fixtures.finished, ...fixtures.recording].map((item) => ['recordings', ListRecordingsResponseItem, item]),
    ...fixtures.reservations.map((item) => ['reservations', ListReservationsResponseItem, item]),
    ...fixtures.schedule.map((item) => ['reservations/schedule', ListReservationScheduleResponseItem, item]),
  ], [])

  const lock = join(tmpdir(), 'rokuban-lighthouse-exclusive')
  await mkdir(lock, { mode: 0o700 })
  const servers = []
  let browser
  try {
    await writeFile(join(lock, 'pid'), `${process.pid}\n`)
    const media = makeHomeMedia(values.media)
    for (const variant of variants) {
      const server = await startHomeServer({ dist: variant.dist, media, fixtures })
      servers.push(server)
      variant.server = server
    }
    browser = await chromium.launch(values.chrome
      ? { executablePath: values.chrome, headless: true }
      : { channel: values.channel, headless: true })
    const meta = {
      startedAt: new Date().toISOString(), browser: browser.version(), node: process.version,
      cpu: cpus()[0]?.model, loadStart: loadavg(), devices: DEVICES, scenarios: SCENARIOS,
    }
    const cases = variants.flatMap((variant) => variant.scenarios.map((scenario) => ({ variant, scenario })))
    const results = []
    for (let iteration = 1; iteration <= samples; iteration++) {
      for (const device of devices) {
        // 周回ごとに順番を回し、ビルドの違いと時間帯の揺れを混ぜない。
        for (let i = 0; i < cases.length; i++) {
          const { variant, scenario } = cases[(i + iteration - 1) % cases.length]
          const metrics = await measure(browser, variant.server, device, scenario)
          results.push({ variant: variant.name, device, scenario, iteration, metrics })
          console.error(`${iteration}/${samples} ${device}/${scenario}/${variant.name}: decided=${Math.round(metrics.decided)} lcp=${Math.round(metrics.lcp)}`)
        }
      }
    }
    meta.loadEnd = loadavg()
    const summary = summarize(results)
    printSummary(summary)
    if (values.out) await writeFile(resolve(values.out), JSON.stringify({ meta, summary, results }, null, 1) + '\n')
  } finally {
    await browser?.close()
    await Promise.all(servers.map((server) => server.close()))
    await rm(lock, { recursive: true, force: true })
  }
}

await main()
