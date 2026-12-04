import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

// Keep the accepted result schema in lockstep with the benchmark's exact direct
// dependency pin. This remains a strict check: a dependency update changes the
// expected version only when the package manifest and lockfile are reviewed.
const packageMetadata = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'))
const lockMetadata = JSON.parse(readFileSync(new URL('./package-lock.json', import.meta.url), 'utf8'))
export const LIGHTHOUSE_VERSION = packageMetadata.devDependencies.lighthouse
assert.match(LIGHTHOUSE_VERSION, /^\d+\.\d+\.\d+$/, 'Lighthouse dependency must be pinned exactly')
assert.equal(lockMetadata.packages?.['']?.devDependencies?.lighthouse, LIGHTHOUSE_VERSION,
  'package-lock root Lighthouse dependency is out of sync')
assert.equal(lockMetadata.packages?.['node_modules/lighthouse']?.version, LIGHTHOUSE_VERSION,
  'locked Lighthouse package version is out of sync')

export const MIN_SAMPLES = 5
export const TARGET = 91
export const FIXTURE = Object.freeze({
  recordings: 10_000, series: 100, services: 48, programs: 18_432, reservations: 200,
  imageVariants: 16, videoWidth: 1920, videoHeight: 1080, smallWidth: 672, smallHeight: 378,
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

export function settings(device) {
  assert.ok(device === 'mobile' || device === 'desktop', 'unknown device')
  const mobile = device === 'mobile'
  return {
    formFactor: device,
    throttlingMethod: 'simulate',
    throttling: {
      rttMs: mobile ? 150 : 40,
      // Same values as Lighthouse 13's standard mobileSlow4G / desktopDense4G (comparable with stock Lighthouse).
      throughputKbps: mobile ? 1638.4 : 10240,
      cpuSlowdownMultiplier: mobile ? 4 : 1,
      // DevTools throttling fields: explicitly unused for Lantern simulation.
      requestLatencyMs: 0,
      downloadThroughputKbps: 0,
      uploadThroughputKbps: 0,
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

export function validateSettings(actual, device) {
  for (const [key, expected] of Object.entries(settings(device))) {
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

export function readSample(lhr, condition, { url, scriptURL, chromeVersion }) {
  assert.equal(lhr.lighthouseVersion, LIGHTHOUSE_VERSION, 'unexpected Lighthouse version')
  assert.match(lhr.environment?.hostUserAgent ?? '', new RegExp(`(?:Headless)?Chrome/${chromeVersion.split('.')[0]}\\.`), 'Lighthouse host user agent does not match Chrome major version')
  assert.ok(!lhr.runtimeError, lhr.runtimeError?.message)
  assert.equal(lhr.requestedUrl, url, 'unexpected requested URL')
  assert.equal(lhr.finalDisplayedUrl, url, 'unexpected final URL')
  validateSettings(lhr.configSettings, condition.device)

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
  return { score: Math.round(rawScore * 100), ...metrics, runWarnings: lhr.runWarnings ?? [] }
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
