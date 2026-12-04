import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'vitest'
import { cases, FIXTURE, LIGHTHOUSE_VERSION, readSample, settings, summarize, validateFixture, validateRenderTiming, validateSettings } from './protocol.mjs'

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
    ...condition, iteration: i + 1, sample: { score, fcpMs: 1, lcpMs: 2, tbtMs: 0, cls: 0, transferredBytes: 100 },
  })))
  const args = { sampleCount: 5, diagnostic: false, interactionsOK: true }
  const report = summarize(records, args)
  assert.equal(report.verdict, 'pass')
  assert.deepEqual(report.conditions[0].stats.score, { min: 81, median: 91, max: 100 })
  assert.equal(report.conditions[0].samples.length, 5)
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
  const manifest = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'))
  assert.equal(LIGHTHOUSE_VERSION, manifest.devDependencies.lighthouse)
  const url = 'http://127.0.0.1:4321/'
  const scriptURL = url + 'assets/index-D3F.js'
  const args = { url, scriptURL, chromeVersion: '158.0.1.2' }
  const condition = cases[0]
  const makeResult = () => ({
    lighthouseVersion: manifest.devDependencies.lighthouse,
    environment: { hostUserAgent: 'Mozilla/5.0 Chrome/158.0.0.0' },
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
