import assert from 'node:assert/strict'
import test from 'node:test'
import { cases, FIXTURE, settings, summarize, validateFixture, validateSettings } from './protocol.mjs'

test('the two Lighthouse emulations and all seven conditions are explicit', () => {
  assert.equal(cases.length, 7)
  assert.equal(new Set(cases.map(({ device, path }) => device + path)).size, 7)
  assert.equal(cases.filter(({ device }) => device === 'mobile').length, 3)
  assert.equal(settings('mobile').formFactor, 'mobile')
  assert.equal(settings('mobile').screenEmulation.width, 412)
  assert.equal(settings('desktop').formFactor, 'desktop')
  assert.equal(settings('desktop').screenEmulation.width, 1350)
  assert.equal(settings('desktop').throttling.rttMs, 40)
  assert.equal(settings('desktop').throttling.throughputKbps, 10_000)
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
  records[1].sample.score = 90
  assert.equal(summarize(records, args).verdict, 'below-target')
})
