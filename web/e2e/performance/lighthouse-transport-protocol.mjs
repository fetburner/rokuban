import assert from 'node:assert/strict'
import { settings, MIN_SAMPLES } from './protocol.mjs'

const protocols = ['http/1.1', 'h2']
const epgPath = '/api/sites/default/programs'
const sixHoursMs = 6 * 3_600_000
const metricNames = ['score', 'fcpMs', 'lcpMs', 'tbtMs', 'cls', 'transferredBytes', 'readyMs', 'observedLcpMs']

// Same physical HTTPS origin and payloads; transfer size may differ because HTTP
// headers/framing differ. ALPN is checked in both the browser timing and the LHR.
export function readLighthouseTransport(lhr, render, { url, scriptURL, protocol, readyMs }) {
  assert.ok(protocols.includes(protocol), 'unknown expected HTTPS protocol')
  const { origin } = new URL(url)
  assert.match(origin, /^https:\/\/127\.0\.0\.1:/, 'expected loopback HTTPS')
  assert.equal(render?.viewport?.width, settings('mobile').screenEmulation.width)
  assert.equal(render?.viewport?.height, settings('mobile').screenEmulation.height)
  assert.equal(render?.viewport?.dpr, settings('mobile').screenEmulation.deviceScaleFactor)
  const ids = render.ids
  assert.ok(Array.isArray(ids) && ids.length > 1 && ids.every(id => /^default:\d+$/.test(id)) &&
    new Set(ids).size === ids.length, 'expected visible keyboard-operable fixture programs')
  const local = lhr.audits['network-requests'].details.items.filter(r => r.url.startsWith(origin + '/'))
  for (const item of local) {
    if (item.protocol) assert.equal(item.protocol, protocol, 'mixed origin protocol: ' + item.url)
  }
  const epg = local.filter(item => new URL(item.url).pathname === epgPath)
  assert.equal(epg.length, 1, 'one EPG request')
  const params = new URL(epg[0].url).searchParams
  const start = params.get('start'), end = params.get('end')
  assert.deepEqual([...params.keys()].sort(), ['end', 'start'], 'unexpected EPG filters')
  assert.equal(Date.parse(end) - Date.parse(start), sixHoursMs, 'expected full six-hour EPG')
  const css = local.filter(item => item.resourceType === 'Stylesheet')
  assert.ok(css.length > 0, 'no production CSS')
  const critical = {
    document: url, entry: scriptURL, registry: origin + '/api/sites',
    services: origin + '/api/sites/default/services', epg: epg[0].url,
    ...Object.fromEntries(css.map(item => [new URL(item.url).pathname, item.url])),
  }
  const evidence = {}
  for (const [key, path] of Object.entries(critical)) {
    const matching = local.filter(r => r.url === path)
    assert.equal(matching.length, 1, 'wrong critical request count: ' + path)
    const [r] = matching
    assert.equal(r.statusCode, 200, 'critical response status: ' + path)
    assert.equal(r.protocol, protocol, 'critical Lighthouse protocol: ' + path)
    assert.ok(r.transferSize > 0 && r.resourceSize > 0, 'missing cold Lighthouse response bytes: ' + path)
    const observations = render.timings.filter(x => x.url === path)
    assert.equal(observations.length, 1, 'wrong browser timing count: ' + path)
    const [t] = observations
    assert.equal(t.protocol, protocol, 'critical browser nextHopProtocol: ' + path)
    assert.ok(t.encodedBodySize > 0 && t.decodedBodySize > 0 && t.transferSize > 0 &&
      Number.isFinite(t.responseEnd), 'missing cold browser body bytes/timing: ' + path)
    evidence[key] = t
  }
  assert.ok(Number.isFinite(readyMs) && readyMs >= evidence.epg.responseEnd - 1,
    'readiness must follow receipt of EPG')
  const metrics = lhr.audits?.metrics?.details?.items?.[0]
  assert.ok(Number.isFinite(metrics?.observedLargestContentfulPaint) && metrics.observedLargestContentfulPaint > 0,
    'missing observed LCP from Lighthouse')
  const lcpElement = lhr.audits?.['lcp-breakdown-insight']?.details?.items?.find(item => item.type === 'node') ?? null
  return { protocol, ids, readyMs, window: { start, end }, critical: evidence,
    observedLcpMs: metrics.observedLargestContentfulPaint, lcpElement }
}

function statistics(values) {
  const sorted = [...values].sort((a, b) => a - b)
  const m = Math.floor(sorted.length / 2)
  return sorted.length ? { min: sorted[0], median: sorted.length % 2 ? sorted[m] :
    (sorted[m - 1] + sorted[m]) / 2, max: sorted.at(-1) } : null
}

export function summarizeLighthouseTransport(samples, { sampleCount, preflight, chromeTrustChecked, fatal }) {
  const errors = [], pairs = []
  if (fatal) errors.push('run failed')
  if (!preflight || !chromeTrustChecked) errors.push('TLS parity or negative trust proof missing')
  if (sampleCount < MIN_SAMPLES || samples.length !== sampleCount * 2) errors.push('invalid attempt count')
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
  const sizes = (s) => Object.entries(s.tls.critical).sort(([a], [b]) => a.localeCompare(b)).map(([key, r]) =>
    [key, r.url, r.encodedBodySize, r.decodedBodySize])
  for (let iteration = 1; iteration <= sampleCount; iteration++) {
    const group = samples.filter(sample => sample.iteration === iteration)
    const [h1, h2] = protocols.map(p => group.find(x => x.protocol === p))
    if (group.length !== 2 || !h1 || !h2 || group.some(x =>
      x.error || x.protocol !== x.tls?.protocol || !x.sample?.product || !x.json || !x.html)) {
      errors.push('incomplete pair ' + iteration)
      continue
    }
    if (h1.sample.product !== h2.sample.product || !same(h1.tls.window, h2.tls.window) ||
        !same(h1.tls.ids, h2.tls.ids) || !same(sizes(h1), sizes(h2))) {
      errors.push('mismatched browser/window/visible IDs/body in pair ' + iteration)
      continue
    }
    const m = (x) => Object.fromEntries(metricNames.map(name => [name, x.sample[name] ?? x.tls[name]]))
    const [a, b] = [m(h1), m(h2)]
    if ([...Object.values(a), ...Object.values(b)].some(x => !Number.isFinite(x))) {
      errors.push('invalid metrics in pair ' + iteration)
      continue
    }
    pairs.push({ iteration, h1: a, h2: b, deltaH1MinusH2: Object.fromEntries(metricNames.map(name => [name, a[name]-b[name]])),
      window: h1.tls.window, ids: h1.tls.ids, epgGzipBytes: h1.tls.critical.epg.encodedBodySize,
      lcpElements: [h1.tls.lcpElement, h2.tls.lcpElement] })
  }
  return {
    verdict: errors.length ? 'invalid' : 'lighthouse-tls-diagnostic',
    scope: 'mobile programs-list; matched Lighthouse simulation, separate from both CDP TLS and seven-condition acceptance',
    errors, pairs,
    stats: Object.fromEntries(['h1', 'h2', 'deltaH1MinusH2'].map(arm => [arm,
      Object.fromEntries(metricNames.map(name => [name, statistics(pairs.map(p => p[arm][name]))]))])),
    attempts: samples.map(({ protocol, iteration, error, artifact }) => ({ protocol, iteration, error, artifact })),
  }
}
