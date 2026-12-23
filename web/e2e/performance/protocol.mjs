import assert from 'node:assert/strict'
import manifest from './package.json' with { type: 'json' }

// Accept only reports from the Lighthouse version pinned exactly in package.json.
export const LIGHTHOUSE_VERSION = manifest.devDependencies.lighthouse
assert.match(LIGHTHOUSE_VERSION, /^\d+\.\d+\.\d+$/, 'Lighthouse dependency must be pinned exactly')

export const MIN_SAMPLES = 5
export const TARGET = 91
export const FIXTURE = Object.freeze({
  recordings: 10_000, series: 100, services: 48, programs: 18_432, reservations: 200,
  imageVariants: 16, videoWidth: 1920, videoHeight: 1080, smallWidth: 672, smallHeight: 378,
  xsmallWidth: 256, xsmallHeight: 144,
})
export const routes = [
  ['home', '/'],
  ['programs-list', '/programs?view=list'],
  ['recordings', '/recordings'],
]
export const cases = [
  ...['mobile', 'desktop'].flatMap((device) => routes.map(([surface, path]) => ({ device, surface, path }))),
  { device: 'desktop', surface: 'programs-grid', path: '/programs?view=grid' },
]

export const THROTTLING_METHODS = Object.freeze(['simulate', 'devtools'])
// Lighthouse 13 が DevTools の実スロットルに当てる補正。RTT は 3.75 倍、帯域は 0.9 倍にする（mobileSlow4G と同じ）。
const DEVTOOLS_RTT_FACTOR = 3.75
const DEVTOOLS_THROUGHPUT_FACTOR = 0.9

/**
 * settings は Lighthouse の設定を返す。既定の simulate は Lantern の推計で、合否はこれで出す。
 * devtools は回線と CPU を Chrome で実際に絞り、観測した時間をそのまま使う。比較の診断にだけ使う。
 */
export function settings(device, throttlingMethod = 'simulate') {
  assert.ok(device === 'mobile' || device === 'desktop', 'unknown device')
  assert.ok(THROTTLING_METHODS.includes(throttlingMethod), 'unknown throttling method')
  const mobile = device === 'mobile'
  const devtools = throttlingMethod === 'devtools'
  const rttMs = mobile ? 150 : 40
  // Same values as Lighthouse 13's standard mobileSlow4G / desktopDense4G (comparable with stock Lighthouse).
  const throughputKbps = mobile ? 1638.4 : 10240
  return {
    formFactor: device,
    throttlingMethod,
    throttling: {
      rttMs,
      throughputKbps,
      cpuSlowdownMultiplier: mobile ? 4 : 1,
      // DevTools throttling fields: unused (0) for Lantern simulation. Upload uses mobileSlow4G's 750 Kbps on mobile;
      // desktopDense4G has no DevTools values, so desktop applies the same factors to its RTT and symmetric throughput.
      requestLatencyMs: devtools ? rttMs * DEVTOOLS_RTT_FACTOR : 0,
      downloadThroughputKbps: devtools ? throughputKbps * DEVTOOLS_THROUGHPUT_FACTOR : 0,
      uploadThroughputKbps: devtools ? (mobile ? 750 : throughputKbps) * DEVTOOLS_THROUGHPUT_FACTOR : 0,
    },
    screenEmulation: {
      mobile, width: mobile ? 412 : 1350, height: mobile ? 823 : 940,
      deviceScaleFactor: mobile ? 1.75 : 1, disabled: false,
    },
    disableStorageReset: false,
    onlyCategories: ['performance'],
  }
}

export function validateFixture(actual) {
  for (const [key, expected] of Object.entries(FIXTURE)) {
    assert.equal(actual[key], expected, `fixture ${key}`)
  }
}

export function validateSettings(actual, device, throttlingMethod = 'simulate') {
  for (const [key, expected] of Object.entries(settings(device, throttlingMethod))) {
    if (expected && typeof expected === 'object' && !Array.isArray(expected)) {
      for (const [name, value] of Object.entries(expected)) {
        assert.equal(actual?.[key]?.[name], value, `Lighthouse configSettings.${key}.${name}`)
      }
    } else {
      assert.deepEqual(actual?.[key], expected, `Lighthouse configSettings.${key}`)
    }
  }
}

export const RENDER_MARK = 'rokuban-perf-surface-ready'

export function validateRenderTiming(marks, startUs, endUs) {
  assert.ok(Number.isFinite(startUs) && Number.isFinite(endUs) && endUs > startUs, 'invalid Lighthouse trace interval')
  const mark = marks.find((event) => Number.isFinite(event.ts) && startUs <= event.ts && event.ts <= endUs)
  assert.ok(mark, 'fixture content was not rendered inside the Lighthouse trace')
  return mark
}

const auditMetrics = {
  fcpMs: 'first-contentful-paint',
  lcpMs: 'largest-contentful-paint',
  tbtMs: 'total-blocking-time',
  cls: 'cumulative-layout-shift',
  transferredBytes: 'total-byte-weight',
}

export function validAsset(requests, url) {
  return requests.some((request) => request.url === url && request.statusCode === 200)
}

export function readSample(lhr, condition, { url, scriptURL, chromeVersion, throttlingMethod = 'simulate' }) {
  assert.equal(lhr.lighthouseVersion, LIGHTHOUSE_VERSION, 'unexpected Lighthouse version')
  assert.match(lhr.environment?.hostUserAgent ?? '', new RegExp(`(?:Headless)?Chrome/${chromeVersion.split('.')[0]}\\.`), 'Lighthouse host user agent does not match Chrome major version')
  assert.ok(!lhr.runtimeError, lhr.runtimeError?.message)
  assert.equal(lhr.requestedUrl, url, 'unexpected requested URL')
  assert.equal(lhr.finalDisplayedUrl, url, 'unexpected final URL')
  validateSettings(lhr.configSettings, condition.device, throttlingMethod)

  const rawScore = lhr.categories?.performance?.score
  assert.ok(Number.isFinite(rawScore) && rawScore >= 0 && rawScore <= 1, 'missing/invalid performance score')
  const requests = lhr.audits?.['network-requests']?.details?.items
  assert.ok(Array.isArray(requests) && validAsset(requests, url) && validAsset(requests, scriptURL), 'production document/bundle missing from Lighthouse sample')
  const origin = new URL(url).origin
  const unusable = requests.filter((request) => {
    if (!request.url.startsWith(origin + '/')) return false
    const path = new URL(request.url).pathname
    // Some encoded recordings have no optional VTT sidecar.
    if (request.statusCode === 404 && new URL(request.url).searchParams.get('track') === 'subtitles') return false
    if (path === '/api/events' && request.statusCode === undefined) return false
    return (path.startsWith('/api/') || path.startsWith('/assets/')) && !(request.statusCode >= 200 && request.statusCode < 400)
  })
  assert.deepEqual(unusable.map((request) => [request.url, request.statusCode]), [], 'failed production requests in sample')

  const metrics = Object.fromEntries(Object.entries(auditMetrics).map(([key, audit]) => {
    const value = lhr.audits?.[audit]?.numericValue
    assert.ok(Number.isFinite(value) && value >= 0, `missing/invalid ${audit}`)
    return [key, value]
  }))
  assert.ok(metrics.fcpMs > 0 && metrics.lcpMs > 0 && metrics.transferredBytes > 0, 'nonpositive paint/transfer metric')
  // 実行機の CPU の速さ（Lighthouse の簡易ベンチマーク）。TBT は観測した処理時間を倍率で伸ばすので、
  // 実行機が違うと同じビルドでも大きく変わる。判定には使わず、別の実行と比べられるかの手がかりに残す。
  const benchmarkIndex = lhr.environment?.benchmarkIndex
  return {
    score: Math.round(rawScore * 100), ...metrics,
    benchmarkIndex: Number.isFinite(benchmarkIndex) && benchmarkIndex > 0 ? Math.round(benchmarkIndex) : null,
    runWarnings: lhr.runWarnings ?? [],
  }
}

const scoredMetrics = {
  fcp: 'first-contentful-paint',
  si: 'speed-index',
  lcp: 'largest-contentful-paint',
  tbt: 'total-blocking-time',
  cls: 'cumulative-layout-shift',
}

/** snippetOf は Lighthouse の details の中から、最初に見つかった要素の snippet を返す。 */
function snippetOf(value, depth = 0) {
  if (!value || typeof value !== 'object' || depth > 6) return undefined
  if (value.type === 'node' && typeof value.snippet === 'string') return value.snippet
  for (const child of Array.isArray(value) ? value : Object.values(value)) {
    const found = snippetOf(child, depth + 1)
    if (found) return found
  }
  return undefined
}

const fileName = (url) => {
  try { return new URL(url).pathname.split('/').pop() || url } catch { return String(url) }
}

// requestName は時刻表の名前である。API はファイル名だけだと thumbnail のように見分けられないので、
// /api/ より後ろの path を短く出す。それ以外はファイル名を出す。
const requestName = (url) => {
  try {
    const { pathname } = new URL(url)
    return pathname.startsWith('/api/') ? pathname.slice('/api/'.length, '/api/'.length + 48) : fileName(url)
  } catch { return String(url) }
}

/** TIMELINE_LIMIT は時刻表に出す要求の最大の数である。ログの 1 行が長くなりすぎないようにする。 */
export const TIMELINE_LIMIT = 40

/** LAST_BEFORE_LCP_LIMIT は、時刻表が切れたときに LCP の直前から出す要求の数である。 */
export const LAST_BEFORE_LCP_LIMIT = 12

/** LCP_CANDIDATE_LIMIT は出す LCP の候補と取り消しの数である。最後の方を残す。 */
export const LCP_CANDIDATE_LIMIT = 8

/**
 * diagnose は点数の内訳と、点を落としている原因の手がかりを短く返す。合否には使わない。
 * Lighthouse の版で監査の形が変わっても計測を止めないよう、見つからない項目は省く。
 */
export function diagnose(lhr, traceEvents) {
  const audits = lhr?.audits ?? {}
  const metricScores = Object.fromEntries(Object.entries(scoredMetrics).flatMap(([key, id]) => {
    const audit = audits[id]
    return audit ? [[key, { ms: Math.round(audit.numericValue * (key === 'cls' ? 1000 : 1)) / (key === 'cls' ? 1000 : 1), score: audit.score }]] : []
  }))
  const lcpAudit = Object.values(audits).find((audit) => /^(largest-contentful-paint-element|lcp-breakdown-insight)$/.test(audit?.id ?? ''))
  const lcpPhases = (lcpAudit?.details?.items ?? []).flatMap((item) => item?.items ?? [item])
    .filter((item) => (item?.subpart || item?.phase || item?.label) && Number.isFinite(item?.duration ?? item?.timing))
    .map((item) => [item.subpart ?? item.phase ?? item.label, Math.round(item.duration ?? item.timing)])
  const savings = (audit) => Math.max(0, ...Object.values(audit.metricSavings ?? {}).filter(Number.isFinite))
  const opportunities = Object.values(audits)
    .filter((audit) => audit?.id && audit.score !== null && audit.score < 0.9 && savings(audit) > 0)
    .sort((a, b) => savings(b) - savings(a))
    .slice(0, 8)
    .map((audit) => ({ id: audit.id, display: audit.displayValue, savings: audit.metricSavings }))
  const mainThread = (audits['mainthread-work-breakdown']?.details?.items ?? []).slice(0, 4)
    .map((item) => [item.groupLabel ?? item.group, Math.round(item.duration)])
  const bootup = (audits['bootup-time']?.details?.items ?? []).slice(0, 3)
    .map((item) => [fileName(item.url), Math.round(item.total ?? item.scripting ?? 0)])
  const longTasks = (audits['long-tasks']?.details?.items ?? []).slice(0, 5)
    .map((item) => [fileName(item.url), Math.round(item.startTime ?? 0), Math.round(item.duration ?? 0)])
  // Lantern の推計は、実測の LCP より前に始まった通信を経路に含める。何がそこに入るかを大きい順に出す。
  const observedLcp = audits.metrics?.details?.items?.[0]?.observedLargestContentfulPaint
  const requests = audits['network-requests']?.details?.items ?? []
  const beforeLcp = Number.isFinite(observedLcp) ? requests.filter((item) => item.networkRequestTime < observedLcp) : []
  const kib = (bytes) => Math.round((bytes ?? 0) / 102.4) / 10
  const ms = (value) => (Number.isFinite(value) ? Math.round(value) : null)
  const byStart = [...beforeLcp].sort((a, b) => (a.networkRequestTime ?? 0) - (b.networkRequestTime ?? 0))
  const timelineItem = (item) => [requestName(item.url), item.resourceType, ms(item.rendererStartTime), ms(item.networkRequestTime),
    ms(item.networkEndTime), kib(item.transferSize), item.priority]
  const lowImages = beforeLcp.filter((item) => item.resourceType === 'Image' && /^(Low|VeryLow)$/.test(item.priority ?? ''))
  const network = {
    observedLcpMs: Number.isFinite(observedLcp) ? Math.round(observedLcp) : undefined,
    totalKiB: kib(requests.reduce((sum, item) => sum + (item.transferSize ?? 0), 0)),
    beforeLcp: { count: beforeLcp.length, KiB: kib(beforeLcp.reduce((sum, item) => sum + (item.transferSize ?? 0), 0)) },
    byType: Object.entries(Object.groupBy(beforeLcp, (item) => item.resourceType ?? 'Other'))
      .map(([type, items]) => [type, items.length, kib(items.reduce((sum, item) => sum + (item.transferSize ?? 0), 0))]),
    largest: [...beforeLcp].sort((a, b) => (b.transferSize ?? 0) - (a.transferSize ?? 0)).slice(0, 10)
      .map((item) => [fileName(item.url), item.resourceType, kib(item.transferSize), Math.round(item.networkRequestTime), item.priority]),
    // LCP より前に始まった要求を始まった順に並べた時刻表。ページが要求した時刻（rendererStartTime）と
    // 通信が始まった時刻（networkRequestTime）の差は、接続の空き待ちなどで要求が待たされた時間である。
    // 項目: [名前, 種類, 要求した時刻, 通信の開始, 通信の終了, KiB, 優先度]。時刻はページの読み込みの開始からの ms。
    timeline: byStart.slice(0, TIMELINE_LIMIT).map(timelineItem),
    // 時刻表が上限で切れたときの、LCP の直前に始まった要求。描画の直前に何が割り込んだかを見る。
    lastBeforeLcp: byStart.length > TIMELINE_LIMIT ? byStart.slice(-LAST_BEFORE_LCP_LIMIT).map(timelineItem) : [],
    // 優先度の低い画像の量。Lantern の悲観的な経路はこれを含める。楽観的な経路が除くかは LCP の種類で変わる
    // （LCP が画像で要求を特定できれば FCP の経路と LCP の画像で組み、文字の LCP が FCP と同じフレームなら
    // FCP の経路を使う）。推計の LCP は両者の平均である。
    lowPriorityImages: { count: lowImages.length, KiB: kib(lowImages.reduce((sum, item) => sum + (item.transferSize ?? 0), 0)) },
  }
  // CLS を作ったシフトを大きい順に出す。原因（Web font loaded、Unsized image element など）が分かる。
  const layoutShifts = (audits['layout-shifts']?.details?.items ?? []).slice(0, 5)
    .map((item) => [snippetOf(item.node), Math.round((item.score ?? 0) * 10000) / 10000, (item.subItems?.items ?? []).map((sub) => sub.cause).filter(Boolean)])
  // LCP の候補が出た時刻と種類と面積。字の差し替えなどで候補が後から替わったかが分かる。候補を取り消す
  // Invalidate も [時刻, 'invalidate'] として並べる。Lighthouse は取り消された候補を LCP にしないので、
  // 最後の候補が実測の LCP とは限らない。
  const navigationStartTs = audits.metrics?.details?.items?.[0]?.observedNavigationStartTs
  const lcpEvent = (event) => event?.args?.data?.isOutermostMainFrame !== false &&
    (event?.name === 'largestContentfulPaint::Candidate' || event?.name === 'largestContentfulPaint::Invalidate')
  const lcpCandidates = Number.isFinite(navigationStartTs) ? (traceEvents ?? []).filter(lcpEvent)
    .map((event) => {
      const ms = Math.round((event.ts - navigationStartTs) / 1000)
      return event.name === 'largestContentfulPaint::Invalidate' ? [ms, 'invalidate'] : [ms, event.args?.data?.type, event.args?.data?.size]
    })
    .slice(-LCP_CANDIDATE_LIMIT) : []
  return { metricScores, lcpElement: snippetOf(lcpAudit?.details), lcpPhases, lcpCandidates, opportunities, mainThread, bootup, longTasks,
    layoutShifts, network }
}

function statistics(values) {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return {
    min: sorted[0],
    median: sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2,
    max: sorted.at(-1),
  }
}

export function summarize(results, { sampleCount, diagnostic, interactionsOK, failed = false }) {
  const conditions = cases.map((condition) => {
    const expected = results.filter((result) => result.device === condition.device && result.surface === condition.surface)
    const valid = expected.filter((result) => result.sample)
    const complete = expected.length === sampleCount && valid.length === sampleCount &&
      new Set(expected.map((result) => result.iteration)).size === sampleCount &&
      expected.every((result) => result.iteration >= 1 && result.iteration <= sampleCount)
    const stats = valid.length ? Object.fromEntries(['score', ...Object.keys(auditMetrics)].map((key) => [
      key, statistics(valid.map(({ sample }) => sample[key])),
    ])) : null
    const benchmarks = valid.map(({ sample }) => sample.benchmarkIndex)
    if (stats && benchmarks.every(Number.isFinite)) stats.benchmarkIndex = statistics(benchmarks)
    return {
      ...condition, complete, stats,
      meetsBudget: complete && sampleCount >= MIN_SAMPLES && stats.score.median >= TARGET,
      samples: expected,
    }
  })
  const verdict = failed ? 'invalid' : diagnostic ? 'diagnostic' :
    !interactionsOK || sampleCount < MIN_SAMPLES || !conditions.every(({ complete }) => complete) ? 'invalid' :
      conditions.every(({ meetsBudget }) => meetsBudget) ? 'pass' : 'below-target'
  return { verdict, targetMedian: TARGET, sampleCount, interactionsOK, conditions }
}

export const VARIANTS = Object.freeze(['base', 'change'])

/** variantOrder は、ある条件のある回で先に測る側を返す。同じ条件では回ごとに入れ替わる。 */
export function variantOrder(caseIndex, iteration) {
  return (caseIndex + iteration) % 2 ? VARIANTS : [...VARIANTS].reverse()
}
// readyMs は fixture の内容が画面に揃うまでの観測時間。devtools では回線と CPU を絞った実時間になる。
const comparedMetrics = ['score', 'fcpMs', 'lcpMs', 'tbtMs', 'cls', 'transferredBytes', 'readyMs']

/**
 * summarizeComparison は同じ実行機で交互に測った分岐点（base）と枝（change）を、条件ごとにまとめる。
 * 実行機ごとの差を消すため、同じ回で続けて測った 2 つの差（change − base）の中央値も出す。合否は出さない。
 */
export function summarizeComparison(results, { sampleCount, interactionsOK, failed = false, throttlingMethod = 'simulate' }) {
  const conditions = cases.map((condition) => {
    const mine = results.filter((result) => result.device === condition.device && result.surface === condition.surface)
    const variants = Object.fromEntries(VARIANTS.map((variant) => {
      const expected = mine.filter((result) => result.variant === variant)
      const valid = expected.filter((result) => result.sample)
      const complete = expected.length === sampleCount && valid.length === sampleCount &&
        new Set(expected.map((result) => result.iteration)).size === sampleCount
      const stats = valid.length ? Object.fromEntries(comparedMetrics.map((key) => [
        key, statistics(valid.map(({ sample }) => sample[key])),
      ])) : null
      const benchmarks = valid.map(({ sample }) => sample.benchmarkIndex)
      if (stats && benchmarks.every(Number.isFinite)) stats.benchmarkIndex = statistics(benchmarks)
      return [variant, { complete, stats, samples: expected }]
    }))
    const pairs = []
    for (let iteration = 1; iteration <= sampleCount; iteration++) {
      const [base, change] = VARIANTS.map((variant) =>
        mine.find((result) => result.variant === variant && result.iteration === iteration)?.sample)
      if (base && change) {
        pairs.push(Object.fromEntries(comparedMetrics.map((key) => [key, change[key] - base[key]])))
      }
    }
    const delta = pairs.length ? Object.fromEntries(comparedMetrics.map((key) => [
      key, statistics(pairs.map((pair) => pair[key])),
    ])) : null
    return { ...condition, complete: VARIANTS.every((variant) => variants[variant].complete), pairs: pairs.length, delta, ...variants }
  })
  const verdict = failed || !interactionsOK || !conditions.every(({ complete }) => complete) ? 'invalid' : 'comparison'
  return { verdict, throttlingMethod, sampleCount, interactionsOK, conditions }
}
