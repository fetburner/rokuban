import assert from 'node:assert/strict'
import manifest from './package.json' with { type: 'json' }
import { test } from 'vitest'
import { cases, diagnose, FIXTURE, readSample, settings, summarize, summarizeComparison, validateFixture, variantOrder, validateRenderTiming,
  validateSettings } from './protocol.mjs'

test('the two Lighthouse emulations and all seven conditions are explicit', () => {
  assert.equal(cases.length, 7)
  assert.equal(new Set(cases.map(({ device, path }) => device + path)).size, 7)
  assert.equal(cases.filter(({ device }) => device === 'mobile').length, 3)
  assert.equal(settings('mobile').formFactor, 'mobile')
  assert.equal(settings('mobile').screenEmulation.width, 412)
  assert.equal(settings('desktop').formFactor, 'desktop')
  assert.equal(settings('desktop').screenEmulation.width, 1350)
  assert.equal(settings('desktop').throttling.rttMs, 40)
  assert.equal(settings('desktop').throttling.throughputKbps, 10240)
  assert.equal(settings('mobile').throttling.throughputKbps, 1638.4)
  assert.equal(settings('mobile').throttling.rttMs, 150)
  assert.equal(settings('mobile').throttlingMethod, 'simulate')
  assert.equal(settings('mobile').throttling.requestLatencyMs, 0)
})

test('devtools throttling uses Lighthouse mobileSlow4G DevTools values and is checked against the report', () => {
  const mobile = settings('mobile', 'devtools')
  assert.equal(mobile.throttlingMethod, 'devtools')
  assert.equal(mobile.throttling.requestLatencyMs, 562.5)
  assert.ok(Math.abs(mobile.throttling.downloadThroughputKbps - 1474.56) < 1e-9)
  assert.equal(mobile.throttling.uploadThroughputKbps, 675)
  assert.equal(mobile.throttling.cpuSlowdownMultiplier, 4)
  const desktop = settings('desktop', 'devtools')
  assert.equal(desktop.throttling.requestLatencyMs, 150)
  assert.equal(desktop.throttling.downloadThroughputKbps, 9216)
  assert.equal(desktop.throttling.cpuSlowdownMultiplier, 1)
  validateSettings(mobile, 'mobile', 'devtools')
  // Lantern の結果を実スロットルの結果として、またその逆として読まない。
  assert.throws(() => validateSettings(settings('mobile'), 'mobile', 'devtools'), /throttlingMethod/)
  assert.throws(() => validateSettings(mobile, 'mobile'), /throttlingMethod/)
  assert.throws(() => settings('mobile', 'provided'), /unknown throttling method/)
})

test('wrong device, throttling, viewport or storage reset are rejected', () => {
  assert.throws(() => validateSettings(settings('mobile'), 'desktop'), /formFactor/)
  const desktop = settings('desktop')
  validateSettings(desktop, 'desktop')
  assert.throws(() => validateSettings({ ...desktop, disableStorageReset: true }, 'desktop'), /disableStorageReset/)
  assert.throws(() => validateSettings({ ...desktop, throttling: { ...desktop.throttling, cpuSlowdownMultiplier: 4 } }, 'desktop'), /cpuSlowdownMultiplier/)
  assert.throws(() => validateSettings({ ...desktop, screenEmulation: { ...desktop.screenEmulation, height: 823 } }, 'desktop'), /height/)
})

test('an incomplete seed cannot pass', () => {
  validateFixture(FIXTURE)
  for (const key of Object.keys(FIXTURE)) {
    assert.throws(() => validateFixture({ ...FIXTURE, [key]: 0 }), new RegExp(key))
    const truncated = { ...FIXTURE }
    delete truncated[key]
    assert.throws(() => validateFixture(truncated), new RegExp(key))
  }
})

test('a bad sample cannot be dropped and a diagnostic cannot pass', () => {
  const records = cases.flatMap((condition) => [81, 91, 95, 100, 90].map((score, i) => ({
    ...condition, iteration: i + 1, sample: { score, fcpMs: 1, lcpMs: 2, tbtMs: 0, cls: 0, transferredBytes: 100, benchmarkIndex: 1000 + i },
  })))
  const args = { sampleCount: 5, diagnostic: false, interactionsOK: true }
  const report = summarize(records, args)
  assert.equal(report.verdict, 'pass')
  assert.deepEqual(report.conditions[0].stats.score, { min: 81, median: 91, max: 100 })
  assert.equal(report.conditions[0].samples.length, 5)
  assert.deepEqual(report.conditions[0].stats.benchmarkIndex, { min: 1000, median: 1002, max: 1004 })
  assert.equal(summarize(records.slice(1), args).verdict, 'invalid')
  assert.equal(summarize([...records.slice(1), records[1]], args).verdict, 'invalid')
  assert.equal(summarize(records, { ...args, interactionsOK: false }).verdict, 'invalid')
  assert.equal(summarize(records, { ...args, diagnostic: true }).verdict, 'diagnostic')
  assert.equal(summarize(records, { ...args, failed: true }).verdict, 'invalid')
  const { device, surface, iteration } = records[0]
  const withFailedSample = [{ device, surface, iteration, error: 'NO_FCP' }, ...records.slice(1)]
  assert.equal(summarize(withFailedSample, args).verdict, 'invalid')
  records[1].sample.score = 90
  assert.equal(summarize(records, args).verdict, 'below-target')
})

test('only an actual scored production navigation with healthy assets and metrics counts', () => {
  const url = 'http://127.0.0.1:4321/'
  const scriptURL = url + 'assets/index-D3F.js'
  const args = { url, scriptURL, chromeVersion: '158.0.1.2' }
  const condition = cases[0]
  const makeResult = () => ({
    lighthouseVersion: manifest.devDependencies.lighthouse,
    environment: { hostUserAgent: 'Mozilla/5.0 Chrome/158.0.0.0', benchmarkIndex: 1523.4 },
    requestedUrl: url,
    finalDisplayedUrl: url,
    configSettings: settings(condition.device),
    categories: { performance: { score: 0.91 } },
    audits: {
      'network-requests': { details: { items: [{ url, statusCode: 200 }, { url: scriptURL, statusCode: 200 }] } },
      'first-contentful-paint': { numericValue: 1300 },
      'largest-contentful-paint': { numericValue: 1600 },
      'total-blocking-time': { numericValue: 40 },
      'cumulative-layout-shift': { numericValue: 0.05 },
      'total-byte-weight': { numericValue: 1000000 },
    },
  })
  assert.equal(readSample(makeResult(), condition, args).score, 91)
  assert.equal(readSample(makeResult(), condition, args).benchmarkIndex, 1523)
  const devtools = makeResult()
  devtools.configSettings = settings(condition.device, 'devtools')
  assert.equal(readSample(devtools, condition, { ...args, throttlingMethod: 'devtools' }).score, 91)
  assert.throws(() => readSample(devtools, condition, args), /throttlingMethod/)
  const noBenchmark = makeResult()
  delete noBenchmark.environment.benchmarkIndex
  assert.equal(readSample(noBenchmark, condition, args).benchmarkIndex, null)
  const wrongVersion = makeResult()
  wrongVersion.lighthouseVersion = '0.0.0'
  assert.throws(() => readSample(wrongVersion, condition, args), /unexpected Lighthouse version/)
  const brokenAsset = makeResult()
  brokenAsset.audits['network-requests'].details.items[1].statusCode = 404
  assert.throws(() => readSample(brokenAsset, condition, args), /production document\/bundle/)
  const failedAPI = makeResult()
  failedAPI.audits['network-requests'].details.items.push({ url: url + 'api/recordings', statusCode: 500 })
  assert.throws(() => readSample(failedAPI, condition, args), /failed production requests/)
  const missingMetric = makeResult()
  delete missingMetric.audits['largest-contentful-paint']
  assert.throws(() => readSample(missingMetric, condition, args), /largest-contentful-paint/)
  assert.throws(() => readSample({ ...makeResult(), runtimeError: { message: 'NO_FCP' } }, condition, args), /NO_FCP/)
  assert.throws(() => readSample({ ...makeResult(), finalDisplayedUrl: url + 'elsewhere' }, condition, args), /final URL/)
})

test('content becoming ready after collection cannot pass as a real scored render', () => {
  assert.deepEqual(validateRenderTiming([{ ts: 1200400 }], 1000000, 1300000), { ts: 1200400 })
  assert.throws(() => validateRenderTiming([{ ts: 1300001 }], 1000000, 1300000), /inside the Lighthouse trace/)
  assert.throws(() => validateRenderTiming([{ ts: 999999 }], 1000000, 1300000), /inside the Lighthouse trace/)
  assert.throws(() => validateRenderTiming([], 1000000, 1300000), /inside the Lighthouse trace/)
  assert.throws(() => validateRenderTiming([{ ts: 1200400 }], 1000000, undefined), /invalid Lighthouse trace interval/)
})

test('the diagnosis names the metric scores, the LCP element and the largest savings without failing on missing audits', () => {
  assert.deepEqual(diagnose({}), {
    metricScores: {}, lcpElement: undefined, lcpPhases: [], lcpCandidates: [], opportunities: [], mainThread: [], bootup: [], longTasks: [],
    layoutShifts: [],
    network: { observedLcpMs: undefined, totalKiB: 0, beforeLcp: { count: 0, KiB: 0 }, byType: [], largest: [], timeline: [],
      lastBeforeLcp: [], lowPriorityImages: { count: 0, KiB: 0 } },
  })
  const report = diagnose({ audits: {
    'first-contentful-paint': { id: 'first-contentful-paint', numericValue: 2400.4, score: 0.7 },
    'cumulative-layout-shift': { id: 'cumulative-layout-shift', numericValue: 0.04567, score: 0.98 },
    'lcp-breakdown-insight': { id: 'lcp-breakdown-insight', score: 0, details: { type: 'list', items: [
      { type: 'table', items: [{ subpart: 'timeToFirstByte', duration: 600.2 }, { subpart: 'elementRenderDelay', duration: 1800 }] },
      { type: 'node', snippet: '<img class="hero">' },
    ] } },
    'render-blocking-insight': { id: 'render-blocking-insight', score: 0, displayValue: '300 ms', metricSavings: { FCP: 300, LCP: 300 } },
    'unused-javascript': { id: 'unused-javascript', score: 0.5, metricSavings: { LCP: 900 } },
    'already-fine': { id: 'already-fine', score: 1, metricSavings: { LCP: 5000 } },
    'bootup-time': { details: { items: [{ url: 'http://127.0.0.1/assets/index-x.js', total: 812.6 }] } },
    'layout-shifts': { details: { items: [
      { node: { type: 'node', snippet: '<li class="row">' }, score: 0.04012, subItems: { items: [{ cause: 'Web font loaded' }, { extra: {} }] } },
      { node: { type: 'node', snippet: '<img>' }, score: 0.0055 },
    ] } },
    metrics: { details: { items: [{ observedLargestContentfulPaint: 900.4 }] } },
    'network-requests': { details: { items: [
      { url: 'http://127.0.0.1/', resourceType: 'Document', transferSize: 2048, rendererStartTime: 0, networkRequestTime: 0,
        networkEndTime: 120.4, priority: 'VeryHigh' },
      { url: 'http://127.0.0.1/assets/noto-1.woff2', resourceType: 'Font', transferSize: 20480, networkRequestTime: 400, priority: 'High' },
      { url: 'http://127.0.0.1/api/recordings?status=finished', resourceType: 'Fetch', transferSize: 1024, rendererStartTime: 210.2,
        networkRequestTime: 350.6, networkEndTime: 880.5, priority: 'High' },
      { url: 'http://127.0.0.1/api/media/1/thumbnail', resourceType: 'Image', transferSize: 102400, networkRequestTime: 1200, priority: 'Low' },
    ] } },
  } })
  assert.deepEqual(report.metricScores, { fcp: { ms: 2400, score: 0.7 }, cls: { ms: 0.046, score: 0.98 } })
  assert.equal(report.lcpElement, '<img class="hero">')
  assert.deepEqual(report.lcpPhases, [['timeToFirstByte', 600], ['elementRenderDelay', 1800]])
  assert.deepEqual(report.opportunities.map(({ id }) => id), ['unused-javascript', 'render-blocking-insight'])
  assert.deepEqual(report.bootup, [['index-x.js', 813]])
  assert.deepEqual(report.layoutShifts, [['<li class="row">', 0.0401, ['Web font loaded']], ['<img>', 0.0055, []]])
  assert.deepEqual(report.network, {
    observedLcpMs: 900, totalKiB: 123, beforeLcp: { count: 3, KiB: 23 },
    byType: [['Document', 1, 2], ['Font', 1, 20], ['Fetch', 1, 1]],
    largest: [['noto-1.woff2', 'Font', 20, 400, 'High'], ['http://127.0.0.1/', 'Document', 2, 0, 'VeryHigh'],
      ['recordings', 'Fetch', 1, 351, 'High']],
    // 始まった順に並べ、API は /api/ の後ろの path で名付ける。時刻が無い項目は null にする。
    timeline: [
      ['http://127.0.0.1/', 'Document', 0, 0, 120, 2, 'VeryHigh'],
      ['recordings', 'Fetch', 210, 351, 881, 1, 'High'],
      ['noto-1.woff2', 'Font', null, 400, null, 20, 'High'],
    ],
    lastBeforeLcp: [],
    lowPriorityImages: { count: 0, KiB: 0 },
  })
})

test('the diagnosis lists the late LCP candidates, the requests just before LCP and the low-priority images', () => {
  const start = 5_000_000
  const candidate = (ms, type, size, isOutermostMainFrame = true) => ({ name: 'largestContentfulPaint::Candidate', ts: start + ms * 1000,
    args: { data: { type, size, isOutermostMainFrame } } })
  const requests = Array.from({ length: 45 }, (_, index) => ({ url: `http://127.0.0.1/assets/c${index}.js`, resourceType: 'Script',
    transferSize: 1024, networkRequestTime: index * 10, priority: 'High' }))
  requests.push({ url: 'http://127.0.0.1/api/media/1/thumbnail', resourceType: 'Image', transferSize: 10240, networkRequestTime: 500,
    priority: 'Low' }, { url: 'http://127.0.0.1/api/media/2/thumbnail', resourceType: 'Image', transferSize: 10240,
    networkRequestTime: 700, priority: 'Low' })
  const lhr = { audits: {
    metrics: { details: { items: [{ observedLargestContentfulPaint: 600, observedNavigationStartTs: start }] } },
    'network-requests': { details: { items: requests } },
  } }
  const report = diagnose(lhr, [candidate(380.4, 'text', 900), { name: 'other', ts: start }, candidate(400, 'image', 50, false),
    candidate(590, 'text', 1500), { name: 'largestContentfulPaint::Invalidate', ts: start + 595_000, args: { data: {} } }])
  // 子フレームの候補は実測の LCP にならないので出さない。取り消しは時刻と印で並べる。
  assert.deepEqual(report.lcpCandidates, [[380, 'text', 900], [590, 'text', 1500], [595, 'invalidate']])
  assert.equal(report.network.timeline.length, 40)
  // 45 本の script と 1 枚の画像が LCP より前に始まり、時刻表から漏れた最後の 12 本を出す。
  assert.deepEqual(report.network.lastBeforeLcp.map(([name]) => name),
    ['c34.js', 'c35.js', 'c36.js', 'c37.js', 'c38.js', 'c39.js', 'c40.js', 'c41.js', 'c42.js', 'c43.js', 'c44.js', 'media/1/thumbnail'])
  assert.deepEqual(report.network.lowPriorityImages, { count: 1, KiB: 10 })
  assert.deepEqual(diagnose(lhr).lcpCandidates, [])
  assert.deepEqual(diagnose(lhr, null).lcpCandidates, [])
})

test('a comparison pairs the two trees by round and never passes or fails on the target', () => {
  const sample = (score, lcpMs, benchmarkIndex) => ({ score, fcpMs: 1000, lcpMs, tbtMs: 100, cls: 0.01, transferredBytes: 500,
    readyMs: lcpMs + 100, benchmarkIndex })
  const results = cases.flatMap((condition) => [1, 2, 3].flatMap((iteration) => [
    // 回ごとに実行機の速さが揺れても、同じ回の差は 2 点と 200 ms のまま残る。
    { ...condition, iteration, variant: 'base', sample: sample(70 + iteration * 5, 4000 - iteration * 300, 3000) },
    { ...condition, iteration, variant: 'change', sample: sample(72 + iteration * 5, 3800 - iteration * 300, 3010) },
  ]))
  const summary = summarizeComparison(results, { sampleCount: 3, interactionsOK: true, throttlingMethod: 'devtools' })
  assert.equal(summary.verdict, 'comparison')
  assert.equal(summary.throttlingMethod, 'devtools')
  assert.equal(summarizeComparison(results, { sampleCount: 3, interactionsOK: true }).throttlingMethod, 'simulate')
  const [first] = summary.conditions
  assert.equal(first.pairs, 3)
  assert.deepEqual(first.delta.score, { min: 2, median: 2, max: 2 })
  assert.deepEqual(first.delta.lcpMs, { min: -200, median: -200, max: -200 })
  assert.deepEqual(first.delta.readyMs, { min: -200, median: -200, max: -200 })
  assert.deepEqual(first.base.stats.score, { min: 75, median: 80, max: 85 })
  assert.deepEqual(first.change.stats.benchmarkIndex, { min: 3010, median: 3010, max: 3010 })

  // 片方が失敗した回は差に入れず、比較全体を無効にする。
  const broken = results.map((result) => result.variant === 'change' && result.iteration === 2 && result.surface === 'home' && result.device === 'mobile'
    ? { ...result, sample: undefined, error: 'Error: boom' } : result)
  const partial = summarizeComparison(broken, { sampleCount: 3, interactionsOK: true })
  assert.equal(partial.verdict, 'invalid')
  assert.equal(partial.conditions.find(({ device, surface }) => device === 'mobile' && surface === 'home').pairs, 2)
  assert.equal(summarizeComparison(results, { sampleCount: 3, interactionsOK: false }).verdict, 'invalid')
  assert.equal(summarizeComparison(results, { sampleCount: 3, interactionsOK: true, failed: true }).verdict, 'invalid')
})

test('each condition alternates which tree is measured first from round to round', () => {
  for (let caseIndex = 0; caseIndex < cases.length; caseIndex++) {
    const firsts = [1, 2, 3, 4, 5].map((iteration) => variantOrder(caseIndex, iteration)[0])
    assert.deepEqual(firsts.slice(1).map((first, i) => first !== firsts[i]), [true, true, true, true])
    assert.deepEqual([...variantOrder(caseIndex, 1)].sort(), ['base', 'change'])
  }
})
