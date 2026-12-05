import assert from 'node:assert/strict'

const sameSixHours = 6 * 3_600_000
const protocols = ['http/1.1', 'h2']

export function readTLSProgramSample({ ready, navigation, resources }, requests, { documentURL, entry, protocol }) {
  assert.ok(protocols.includes(protocol), 'unknown transport')
  assert.equal(navigation?.name, documentURL, 'wrong navigation URL')
  assert.equal(navigation.nextHopProtocol, protocol, 'navigation ALPN')
  assert.ok(Number.isFinite(navigation.responseEnd) && navigation.responseEnd > 0, 'missing navigation timing')
  const origin = new URL(documentURL).origin
  const registry = origin + '/api/sites'
  const services = origin + '/api/sites/default/services'
  const epgRecords = requests.filter(x => x.url.startsWith(origin + '/api/sites/default/programs?'))
  assert.equal(epgRecords.length, 1, 'one untruncated default-site EPG request')
  const epg = epgRecords[0].url
  const { searchParams } = new URL(epg)
  const start = searchParams.get('start'), end = searchParams.get('end')
  assert.equal(Date.parse(end) - Date.parse(start), sameSixHours, 'expected full six-hour EPG window')
  assert.deepEqual([...searchParams.keys()].sort(), ['end', 'start'], 'unexpected window filter/parameter')
  for (const url of [documentURL, entry, registry, services, epg]) {
    const matching = requests.filter(x => x.url === url)
    assert.equal(matching.length, 1, 'unexpected request count: ' + url)
    const [item] = matching
    assert.equal(item.status, 200, 'critical response status: ' + url)
    assert.equal(item.protocol, protocol, 'critical CDP protocol: ' + url)
    assert.match(item.tls ?? '', /^TLS /, 'expected a real TLS connection')
    assert.ok(!item.fromDiskCache && !item.fromServiceWorker && Number.isFinite(item.end), 'incomplete or cached critical request')
  }
  for (const item of requests) {
    if (item.protocol) assert.equal(item.protocol, protocol, 'mixed protocols on measured origin')
    assert.ok(!item.failure && (item.status === undefined || item.status < 400), 'failed origin request: ' + item.url)
  }
  const paths = Object.fromEntries(Object.entries({ entry, registry, services, epg }).map(([key, url]) => {
    const matches = resources.filter(x => x.name === url)
    assert.equal(matches.length, 1, 'missing critical ResourceTiming: ' + url)
    const [r] = matches
    assert.equal(r.nextHopProtocol, protocol, 'critical resource protocol: ' + url)
    assert.ok(Number.isFinite(r.requestStart) && r.responseEnd >= r.responseStart &&
      r.responseStart >= r.requestStart && r.encodedBodySize > 0 && r.transferSize > 0, 'missing cold response bytes')
    return [key, r]
  }))
  const ids = ready?.visible.map(x => x.id)
  assert.ok(ids?.length > 1 && new Set(ids).size === ids.length &&
    ready.visible.some(x => x.text.includes('雲の向こうへ')), 'no actual first-frame programs')
  assert.ok(ready.readyMs > ready.firstFrameMs && ready.firstFrameMs >= paths.epg.responseEnd, 'invalid readiness timing')
  const phases = Object.fromEntries(Object.entries({ registry, epg }).map(([key, url]) => {
    const { issue, end, timing, priority, connectionId } = requests.find(x => x.url === url)
    const { requestTime, sendStart, sendEnd, receiveHeadersStart, receiveHeadersEnd } = timing ?? {}
    assert.ok([issue, end, requestTime, sendStart, sendEnd, receiveHeadersStart, receiveHeadersEnd].every(Number.isFinite) &&
      sendStart >= 0 && receiveHeadersEnd >= receiveHeadersStart && receiveHeadersStart >= sendEnd, 'missing browser network phases: ' + url)
    return [key, { issueToSendMs: 1000 * (requestTime - issue) + sendStart,
      sendToHeadersMs: receiveHeadersStart - sendEnd, receiveBodyMs: 1000 * (end - requestTime) - receiveHeadersEnd,
      priority, connectionId }]
  }))
  return { window: { start, end }, ids, readyMs: ready.readyMs, critical: paths, navigation, phases }
}

// pairStartDelay returns how long to wait before a pair so that both samples
// load the same six-hour window. The page truncates now to the hour in Asia/Tokyo,
// which has no minute offset from UTC; one extra second clears the boundary.
export function pairStartDelay(nowMs, budgetMs) {
  const left = 3_600_000 - nowMs % 3_600_000
  return left < budgetMs ? left + 1000 : 0
}

export function summarizeTLSProfile(samples, { sampleCount, fixtureOnly, preflight, chromeTrustChecked, fatal }) {
  const errors = []
  const pairs = []
  if (fatal) errors.push('run failed')
  if (!preflight) errors.push('proxy prerequisite proof missing')
  if (!fixtureOnly && !chromeTrustChecked) errors.push('browser trust negative check missing')
  if (!fixtureOnly) {
    for (let i = 1; i <= sampleCount; i++) {
      const pair = samples.filter(s => s.iteration === i)
      const h1 = pair.find(s => s.protocol === 'http/1.1'), h2 = pair.find(s => s.protocol === 'h2')
      if (!h1 || !h2 || pair.length !== 2 || pair.some(s => s.error || !s.keyboard || !Number.isFinite(s.readyMs))) {
        errors.push('pair ' + i + ' is incomplete or invalid')
        continue
      }
      const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
      const payloads = (s) => Object.values(s.critical).map(r => [r.decodedBodySize, r.encodedBodySize])
      if (!same(h1.window, h2.window) || !same(h1.ids, h2.ids) || h1.browser !== h2.browser ||
          !same(payloads(h1), payloads(h2))) {
        errors.push('pair ' + i + ' differs in clock window, first view, browser or payload')
        continue
      }
      pairs.push({ iteration: i, h1Ms: h1.readyMs, h2Ms: h2.readyMs, savedMs: h1.readyMs - h2.readyMs,
        window: h1.window, ids: h1.ids, epgGzipBytes: h1.critical.epg.encodedBodySize })
    }
    if (samples.length !== sampleCount * 2) errors.push('wrong attempt count')
  }
  const stat = (key) => {
    const values = pairs.map(pair => pair[key]).sort((a, b) => a - b)
    if (!values.length) return null
    const m = Math.floor(values.length / 2)
    return { min: values[0], median: values.length % 2 ? values[m] : (values[m - 1] + values[m]) / 2, max: values.at(-1) }
  }
  return {
    verdict: errors.length ? 'invalid' : fixtureOnly ? 'transport-fixture-only' : 'transport-diagnostic',
    scope: 'mobile programs-list; separate from seven-condition Lighthouse acceptance',
    errors, pairs, stats: { h1Ms: stat('h1Ms'), h2Ms: stat('h2Ms'), savedMs: stat('savedMs') },
    attempts: samples.map(({ protocol, iteration, error, artifact }) => ({ protocol, iteration, error, artifact })),
  }
}
