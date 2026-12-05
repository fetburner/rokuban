import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readLighthouseTransport, summarizeLighthouseTransport } from './lighthouse-transport-protocol.mjs'

const origin = 'https://127.0.0.1:43100'
const url = origin + '/programs?view=list'
const scriptURL = origin + '/assets/index-test.js'
const cssURL = origin + '/assets/index-test.css'
const epg = (end = '2026-12-05T13:00:00Z') =>
  origin + '/api/sites/default/programs?' + new URLSearchParams({ start: '2026-12-05T07:00:00Z', end })

function fixtures(protocol = 'h2') {
  const exact = [url, scriptURL, cssURL, origin + '/api/sites', origin + '/api/sites/default/services', epg()]
  const report = { audits: {
    'network-requests': { details: { items: exact.map(url => ({
      url, protocol, statusCode: 200, resourceType: url === cssURL ? 'Stylesheet' : 'Other',
      transferSize: 1300, resourceSize: 3600,
    })) } },
    metrics: { details: { items: [{ observedLargestContentfulPaint: 243 }] } },
    'lcp-breakdown-insight': { details: { items: [{ type: 'node', selector: '.program-title' }] } },
  } }
  const render = { viewport: { width: 412, height: 823, dpr: 1.75 }, ids: ['default:17', 'default:19'],
    timings: exact.map(url => ({ url, protocol, transferSize: 1300, encodedBodySize: 1000, decodedBodySize: 3600, responseEnd: 205 })) }
  const options = { url, scriptURL, protocol, readyMs: 275 }
  return { report, render, options }
}
const read = ({ report, render, options }) => readLighthouseTransport(report, render, options)

test('requires two independent views of the actual transport on critical requests', () => {
  assert.equal(read(fixtures()).critical.document.protocol, 'h2')
  assert.equal(read(fixtures('http/1.1')).critical.epg.protocol, 'http/1.1')
  const wrongAudit = fixtures()
  wrongAudit.report.audits['network-requests'].details.items[3].protocol = 'http/1.1'
  assert.throws(() => read(wrongAudit), /mixed origin protocol/)
  const wrongTiming = fixtures()
  wrongTiming.render.timings[0].protocol = 'http/1.1'
  assert.throws(() => read(wrongTiming), /browser nextHopProtocol/)
  const unrelatedWrong = fixtures()
  unrelatedWrong.report.audits['network-requests'].details.items.push({ url: origin + '/favicon.ico', protocol: 'http/1.1' })
  assert.throws(() => read(unrelatedWrong), /mixed origin protocol/)
})

test('rejects cached or failed resources, missing CSS and unrendered content', () => {
  const missing = fixtures()
  missing.report.audits['network-requests'].details.items.splice(2, 1)
  assert.throws(() => read(missing), /no production CSS/)
  const bad = fixtures()
  bad.report.audits['network-requests'].details.items[4].statusCode = 404
  assert.throws(() => read(bad), /critical response status/)
  const cached = fixtures()
  cached.render.timings[1].transferSize = 0
  assert.throws(() => read(cached), /missing cold browser body/)
  const ids = fixtures()
  ids.render.ids = ['default:17', 'default:17']
  assert.throws(() => read(ids), /visible keyboard-operable/)
  const early = fixtures()
  early.options.readyMs = 150
  assert.throws(() => read(early), /readiness must follow/)
})

test('validates the six-hour EPG and preserves observed LCP separately', () => {
  const regular = read(fixtures())
  assert.equal(regular.observedLcpMs, 243)
  assert.equal(regular.lcpElement.selector, '.program-title')
  const short = fixtures()
  short.report.audits['network-requests'].details.items.at(-1).url = epg('2026-12-05T09:00:00Z')
  assert.throws(() => read(short), /full six-hour EPG/)
})

function series() {
  return [1, 2, 3, 4, 5].flatMap(iteration => ['http/1.1', 'h2'].map(protocol => ({
    iteration, protocol, tls: read(fixtures(protocol)), html: 'report.html', json: 'report.json',
    sample: { product: 'Chrome/158.0.8127.107', score: protocol === 'h2' ? 75 : 70,
      lcpMs: 6000, fcpMs: 1500, tbtMs: 65, cls: 0.001, transferredBytes: 30000 },
  })))
}
const run = (samples = series(), overrides = {}) => summarizeLighthouseTransport(samples,
  { sampleCount: 5, preflight: { verified: true }, chromeTrustChecked: true, ...overrides })

test('requires matched five-pair evidence and keeps the verdict diagnostic', () => {
  const baseline = series()
  baseline[1].tls.critical.epg.transferSize = 1303 // not the same HTTP framing
  const ok = run(baseline)
  assert.equal(ok.verdict, 'lighthouse-tls-diagnostic')
  assert.equal(ok.stats.deltaH1MinusH2.score.median, -5)
  assert.equal(ok.stats.h1.observedLcpMs.median, 243)
  assert.equal(run(baseline.slice(0, 8)).verdict, 'invalid')
  assert.equal(run(baseline, { chromeTrustChecked: false }).verdict, 'invalid')
  assert.equal(run(baseline, { sampleCount: 4 }).verdict, 'invalid')
})

test('invalidates mismatched visible fixture, browser, byte lengths or swapped reports', () => {
  for (const change of [
    x => { x.tls.ids.reverse() },
    x => { x.sample.product = 'Chrome/159.0.0.0' },
    x => { x.tls.critical.epg.encodedBodySize++ },
    x => { x.tls.window.start = '2026-12-05T00:00:00Z' },
    x => { x.tls.protocol = 'http/1.1' },
    x => { x.sample.score = undefined },
    x => { x.html = undefined },
  ]) {
    const trials = series()
    change(trials[1])
    assert.equal(run(trials).verdict, 'invalid')
  }
})
