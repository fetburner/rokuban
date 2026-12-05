import assert from 'node:assert/strict'
import { test } from 'vitest'
import { pairStartDelay, readTLSProgramSample, summarizeTLSProfile } from './transport-protocol.mjs'

const origin = 'https://127.0.0.1:43210'
const documentURL = origin + '/programs?view=list', entry = origin + '/assets/index-example.js'
const epg = origin + '/api/sites/default/programs?start=2026-12-05T00%3A00%3A00Z&end=2026-12-05T06%3A00%3A00Z'
const registry = origin + '/api/sites', services = origin + '/api/sites/default/services'

function browserEvidence(protocol) {
  const cdp = [documentURL, entry, registry, services, epg].map(url => ({
    url, protocol, tls: 'TLS 1.3', status: 200, issue: 0.1, end: 1,
    timing: { requestTime: 0.2, sendStart: 2, sendEnd: 3, receiveHeadersStart: 10, receiveHeadersEnd: 12 },
  }))
  return {
    cdp,
    snapshot: {
      navigation: { name: documentURL, nextHopProtocol: protocol, responseEnd: 20 },
      resources: cdp.slice(1).map(x => ({ name: x.url, nextHopProtocol: protocol, responseEnd: 80, responseStart: 30, requestStart: 25,
        encodedBodySize: 99, decodedBodySize: 145, transferSize: 218 })),
      ready: { readyMs: 150, firstFrameMs: 120, visible: [{ id: 'default:a', text: '雲の向こうへ' }, { id: 'default:b', text: '次' }] },
    },
  }
}

test('TLS evidence rejects the wrong ALPN, partial timing, cached response and an altered window', () => {
  const { cdp, snapshot } = browserEvidence('h2')
  const check = (records = cdp, state = snapshot) =>
    readTLSProgramSample(state, records, { documentURL, entry, protocol: 'h2' })
  assert.deepEqual(check().ids, ['default:a', 'default:b'])
  assert.throws(() => check(cdp.map((r) => r.url === epg ? { ...r, protocol: 'http/1.1' } : r)), /critical CDP protocol/)
  assert.throws(() => check(cdp.map((r) => r.url === epg ? { ...r, end: undefined } : r)), /incomplete/)
  assert.throws(() => check(cdp, { ...snapshot, navigation: { name: documentURL, nextHopProtocol: 'http/1.1' } }), /navigation ALPN/)
  assert.throws(() => check(cdp.map((r) => r.url === epg ? { ...r, fromDiskCache: true } : r)), /cached/)
  assert.throws(() => check([...cdp, { url: origin + '/assets/rare.woff2', status: 404 }]), /failed origin/)
  assert.throws(() => check([...cdp, { url: origin + '/assets/rare.woff2', failure: 'net::ERR_FAILED' }]), /failed origin/)
  assert.throws(() => check(cdp.map((r) => r.url === epg ? { ...r, url: r.url.replace('T06','T02') } : r)), /six-hour/)
  assert.throws(() => check(cdp, { ...snapshot, resources: snapshot.resources.slice(0, -1) }), /ResourceTiming/)
  assert.throws(() => check(cdp, { ...snapshot, ready: { ...snapshot.ready, firstFrameMs: 60 } }), /readiness timing/)
})

test('TLS profile stays diagnostic and rejects invalid/missing or incomparable pairs', () => {
  const pair = ['http/1.1', 'h2'].map(protocol => {
    const { snapshot, cdp } = browserEvidence(protocol)
    return { iteration: 1, protocol, keyboard: true, browser: 'Chrome/158.0.8127.107',
      ...readTLSProgramSample(snapshot, cdp, { documentURL, entry, protocol }) }
  })
  const options = { sampleCount: 1, preflight: true, chromeTrustChecked: true }
  assert.equal(summarizeTLSProfile(pair, options).verdict, 'transport-diagnostic')
  assert.equal(summarizeTLSProfile(pair.slice(1), options).verdict, 'invalid')
  assert.equal(summarizeTLSProfile([pair[0], { ...pair[1], ids: pair[1].ids.slice().reverse() }], options).verdict, 'invalid')
  assert.equal(summarizeTLSProfile(pair, { ...options, chromeTrustChecked: false }).verdict, 'invalid')
  assert.equal(summarizeTLSProfile([], { fixtureOnly: true, preflight: true }).verdict, 'transport-fixture-only')
})

test('a TLS pair waits past the hour instead of starting within the budget before it', () => {
  const at = (time) => Date.parse('2026-12-05T' + time + '+09:00')
  assert.equal(pairStartDelay(at('10:59:30'), 60_000), 31_000)
  assert.equal(pairStartDelay(at('10:59:00'), 60_000), 0)
  assert.equal(pairStartDelay(at('11:00:00'), 60_000), 0)
})
