import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'vitest'
import { corpusSentences, datasetSQL, epgConditions, epgSchedule, expectedPrograms, injectPreload, judge, pagePath,
  markdownReport, patchWindowHours, readEpgSample, samplesCSV, summarizeEpg, variedTexts, WINDOW_SOURCES } from './epg-protocol.mjs'

const web = join(import.meta.dirname, '../..')

test('conditions fix the program counts and every iteration covers all of them', () => {
  const count = (variant, dataset, surface) => expectedPrograms({ variant, dataset, surface }).count
  assert.equal(count('current', 'd48v', 'list'), 576)
  // The grid shows the programs of its first 6-hour step first.
  assert.equal(count('current', 'd48v', 'grid'), 576)
  assert.equal(count('oneshot', 'd48v', 'grid'), 2304)
  assert.equal(count('floor', 'd96v', 'list'), 192)
  assert.equal(count('floor', 'd12v', 'grid'), 144)
  assert.equal(count('wide', 'd48v', 'list'), 2304)
  assert.equal(count('filtered', 'd96v', 'grid'), 144)
  assert.equal(epgConditions().length, 43)
  const schedule = epgSchedule(5)
  assert.equal(schedule.length, 215)
  for (const iteration of [1, 2, 3, 4, 5]) {
    const keys = schedule.filter((s) => s.iteration === iteration)
      .map((s) => [s.variant, s.dataset, s.surface, s.device].join('/'))
    assert.equal(new Set(keys).size, 43)
  }
  const first = (iteration) => schedule.find((s) => s.iteration === iteration)
  assert.notDeepEqual([first(1).variant, first(1).dataset], [first(3).variant, first(3).dataset])
})

test('variants patch exactly the three window constants of the current page sources', () => {
  const hours = { listHours: 1, gridHours: 6, gridHeadHours: 24 }
  const sources = Object.entries(WINDOW_SOURCES).map(([path, names]) =>
    ({ names, text: readFileSync(join(web, path), 'utf8') }))
  const patched = sources.map(({ names, text }) => patchWindowHours(text, names, hours)).join('\n')
  assert.match(patched, /^const listWindowHours = 1$/m)
  assert.match(patched, /^const gridWindowHours = 6$/m)
  assert.match(patched, /^const gridHeadHours = 24$/m)
  const [list, grid] = sources
  assert.throws(() => patchWindowHours('const gridHeadHours = 6\n', grid.names, hours), /gridWindowHours/)
  assert.throws(() => patchWindowHours(list.text + '\nconst listWindowHours = 2\n', list.names, hours), /listWindowHours/)
  assert.throws(() => patchWindowHours(grid.text.replace('const gridHeadHours', 'let gridHeadHours'), grid.names, hours),
    /gridHeadHours/)
})

test('the injected preload requests the same program window as the page', () => {
  const html = injectPreload(readFileSync(join(web, 'index.html'), 'utf8'))
  const script = html.match(/<head><script>([\s\S]*?)<\/script>/)[1]
  const run = (search, wide) => {
    const links = []
    const FixedDate = class extends Date {
      constructor(...args) { super(...(args.length ? args : ['2026-12-08T02:34:56.789Z'])) }
    }
    new Function('location', 'matchMedia', 'document', 'Date', script)(
      { pathname: '/programs', search }, () => ({ matches: wide }),
      { createElement: () => ({}), head: { append: (link) => links.push(link) } }, FixedDate)
    return links
  }
  const [link] = run('?view=list', false)
  assert.equal(link.href, '/api/sites/default/programs?start=2026-12-08T02%3A00%3A00.000Z&end=2026-12-08T08%3A00%3A00.000Z')
  assert.deepEqual([link.rel, link.as, link.crossOrigin], ['preload', 'fetch', 'anonymous'])
  assert.match(run('?view=grid', true)[0].href, /end=2026-12-08T08%3A00%3A00.000Z$/)
  assert.match(run('?view=grid', false)[0].href, /end=2026-12-08T08%3A00%3A00.000Z$/)
  assert.throws(() => injectPreload('<html></html>'), /head/)
})

test('varied texts are deterministic natural sentences within the length bounds', () => {
  const sentences = corpusSentences(['# 見出し\n```\nこの行はコードなので使わない説明です\n```\n' +
    '[録画の一覧](x.md)は予約と録画の状態をまとめて表示する画面である。短い。'])
  assert.deepEqual(sentences, ['録画の一覧は予約と録画の状態をまとめて表示する画面である'])
  const corpus = Array.from({ length: 1200 }, (_, i) => `番組${i}の説明として使う十分に長い日本語の文章です`)
  const texts = variedTexts(corpus, 500)
  assert.deepEqual(texts, variedTexts(corpus, 500))
  assert.ok(texts.every((t) => t.name.length >= 8 && t.name.length <= 30))
  assert.ok(texts.every((t) => t.description.length >= 40 && t.description.length <= 120))
  assert.ok(new Set(texts.map((t) => t.description)).size > 495)
  assert.throws(() => variedTexts(corpus.slice(0, 10), 1), /corpus too small/)
})

test('dataset SQL shrinks or extends the services and loads one text per program', () => {
  const texts = (n) => Array.from({ length: n }, () => ({ name: 'a\\b', description: 'c\td' }))
  const small = datasetSQL('d12v', texts(12 * 384))
  assert.match(small, /DELETE FROM epg_services WHERE service_id > 1036;/)
  assert.match(small, /^1\ta\\\\b\tc d$/m)
  assert.doesNotMatch(small, /generate_series/)
  assert.match(datasetSQL('d96v', texts(96 * 384)), /generate_series\(49, 96\)/)
  assert.throws(() => datasetSQL('d48v', texts(1)), /one text per program/)
})

const origin = 'http://127.0.0.1:4321'
const condition = { variant: 'current', dataset: 'd12v', surface: 'list', device: 'mobile' }

function evidence() {
  const url = origin + '/api/sites/default/programs?start=2026-12-08T02%3A00%3A00.000Z&end=2026-12-08T08%3A00%3A00.000Z'
  const next = origin + '/api/sites/default/programs?start=2026-12-08T15%3A00%3A00.000Z&end=2026-12-08T21%3A00%3A00.000Z'
  const ids = Array.from({ length: 144 }, (_, i) => 'default:' + i)
  const tomorrow = ids.map((id) => id + '9')
  const resource = (name, startTime, responseStart, responseEnd, encodedBodySize = 100, decodedBodySize = 200,
    requestStart = startTime) => ({ name, startTime, requestStart, responseStart, responseEnd, encodedBodySize, decodedBodySize })
  return {
    navigation: { name: origin + '/programs?view=list', encodedBodySize: 500 },
    resources: [resource(origin + '/api/sites', 600, 800, 810, 100, 200, 650),
      resource(url, 900, 1100, 1250, 20_480, 90_000, 905),
      resource(origin + '/api/sites/default/services', 900, 1050, 1060), resource(origin + '/late.js', 2000, 2100, 2200)],
    parses: [{ url, start: 1262, end: 1270, ids }],
    ready: { firstFrameMs: 1384, readyMs: 1400, ids: ids.slice(0, 5) },
    longTasks: [{ start: 700, duration: 60 }, { start: 1300, duration: 70 }, { start: 1500, duration: 90 }],
    lcp: { startTime: 1390 },
    requests: [{ url, status: 200, contentEncoding: 'gzip', beforeReady: true },
      { url: origin + '/assets/a.woff2', status: 200, beforeReady: true },
      { url: origin + '/assets/b.woff2', status: 200, beforeReady: false },
      { url: next, status: 200, contentEncoding: 'gzip', beforeReady: false }],
    pageErrors: [],
    jump: { ms: 420, ids: tomorrow.slice(0, 5), clickedAt: 3000,
      timing: resource(next, 3010, 3200, 3300, 20_480, 90_000, 3015), parse: { url: next, start: 3305, end: 3310, ids: tomorrow } },
  }
}

test('a valid sample splits the time until usable into consecutive phases', () => {
  const sample = readEpgSample(evidence(), { origin, condition })
  assert.deepEqual([sample.untilRequestMs, sample.waitMs, sample.transferMs, sample.untilParseMs, sample.parseMs, sample.renderMs],
    [900, 200, 150, 12, 8, 130])
  assert.equal(sample.readyMs, 1400)
  assert.equal(sample.longTaskMs, 130)
  assert.equal(sample.totalBytes, 500 + 100 + 20_480 + 100)
  assert.equal(sample.requestsBeforeReady, 1)
  assert.equal(sample.fontsBeforeReady, 1)
  assert.equal(sample.dateJumpMs, 420)
  assert.deepEqual([sample.sitesQueuedMs, sample.queuedMs], [50, 5])
  assert.deepEqual([sample.jumpUntilSentMs, sample.jumpWaitMs, sample.jumpTransferMs, sample.jumpRenderMs], [15, 185, 100, 110])
  assert.equal(pagePath({ variant: 'filtered', surface: 'grid' }).split('&')[0], '/programs?view=grid')
})

test('evidence with missing programs, wrong windows or untimed phases is rejected', () => {
  const rejects = (mutate, message) => {
    const data = evidence()
    mutate(data)
    assert.throws(() => readEpgSample(data, { origin, condition }), message)
  }
  rejects((d) => d.parses[0].ids.pop(), /program count/)
  rejects((d) => { d.ready.ids = ['default:999', 'default:1'] }, /not the fetched ones/)
  rejects((d) => { d.ready.ids = ['default:1'] }, /not the fetched ones/)
  rejects((d) => { d.requests[0].contentEncoding = null }, /not compressed/)
  rejects((d) => d.requests.unshift({ ...d.requests[0] }), /requested twice/)
  rejects((d) => { d.requests[0].beforeReady = false }, /no program request/)
  // The floor is 150 ms latency plus half of 20,480 B at 204,800 B/s: 200 ms after the 900 ms request.
  rejects((d) => Object.assign(d.resources[1], { responseStart: 1000, responseEnd: 1099 }), /throttling/)
  rejects((d) => { d.parses = [] }, /JSON.parse/)
  rejects((d) => { d.ready.firstFrameMs = 1265 }, /before their response was parsed/)
  rejects((d) => d.resources.shift(), /sites\/services/)
  rejects((d) => { d.jump.timing = undefined }, /date jump timing/)
  rejects((d) => { d.jump.clickedAt = 3020 }, /date jump timing/)
  rejects((d) => { d.jump.ms = 300 }, /date jump timing/)
  rejects((d) => { d.jump.parse.start = 3290 }, /date jump timing/)
  rejects((d) => { d.requests[3].failure = 'net::ERR_FAILED' }, /failed request/)
  rejects((d) => { d.pageErrors = ['boom'] }, /page errors/)
  rejects((d) => { d.jump = null }, /date jump did not finish/)
  rejects((d) => d.jump.parse.ids.pop(), /program count/)
  rejects((d) => {
    const url = d.jump.parse.url.replace('T15', 'T16').replace('T21', 'T22')
    d.jump.parse.url = d.requests[3].url = url
  }, /date jump window start/)
  assert.throws(() => readEpgSample(evidence(), { origin, condition: { ...condition, variant: 'floor' } }), /window width/)
})

function judged(overrides = {}) {
  const base = { current: [1900, 2000, 2100], floor: [1500, 1600, 1700], preload: [1900, 1950, 2000], ...overrides }
  const conditions = epgConditions().map((c) => {
    const [min, median, max] = c.variant === 'current' && c.dataset === 'd12v' ? [1000, 1000, 1000] :
      c.dataset === 'd12v' ? [1000, base.small ?? 1000, 1100] : base[c.variant] ?? [1, 1, 1]
    return { ...c, stats: { readyMs: { min, median, max } } }
  })
  return judge(conditions)[0]
}

test('a variant is proposed only past both thresholds, with separate ranges and no small-data regression', () => {
  const [floor, preload] = judged().candidates
  assert.deepEqual([floor.gainMs, floor.enough, floor.separated, floor.propose], [400, true, true, true])
  assert.deepEqual([preload.gainMs, preload.enough, preload.propose], [50, false, false])
  assert.equal(judged().limitsDisplay, true)
  // 199 ms is under the absolute threshold although it is 10% of 1990 ms.
  assert.equal(judged({ current: [1900, 1990, 2100], floor: [1700, 1791, 1800] }).limitsDisplay, false)
  // 300 ms is under 10% of 4000 ms.
  assert.equal(judged({ current: [3900, 4000, 4100], floor: [3600, 3700, 3800] }).limitsDisplay, false)
  assert.equal(judged({ floor: [1500, 1600, 1950] }).candidates[0].propose, false)
  assert.equal(judged({ small: 1051 }).candidates[0].propose, false)
  assert.equal(judged({ small: 1050 }).candidates[0].propose, true)
})

test('a summary with a missing or failed sample is invalid and carries no judgement', () => {
  const conditions = epgConditions()
  const samples = conditions.map((c) => ({ ...c, iteration: 1, sample: { readyMs: 100, dateJumpMs: 50 } }))
  const complete = summarizeEpg(samples, { sampleCount: 1 })
  assert.equal(complete.verdict, 'epg-window-diagnostic')
  assert.equal(complete.judgement.length, 3)
  for (const broken of [samples.slice(1), [{ ...samples[0], sample: undefined, error: 'x' }, ...samples.slice(1)]]) {
    const summary = summarizeEpg(broken, { sampleCount: 1 })
    assert.equal(summary.verdict, 'invalid')
    assert.equal(summary.judgement, null)
    assert.equal(summary.errors.length, 1)
  }
  assert.equal(summarizeEpg(samples, { sampleCount: 1, fatal: 'x' }).verdict, 'invalid')
  const narrowed = conditions.filter((c) => c.dataset === 'd48v')
  const partial = summarizeEpg(samples.filter((s) => s.dataset === 'd48v'), { sampleCount: 1, conditions: narrowed })
  assert.deepEqual([partial.verdict, partial.judgement], ['epg-window-diagnostic', null])
})

test('the report and the CSV carry every condition and sample', () => {
  const sample = readEpgSample(evidence(), { origin, condition })
  const samples = epgConditions().map((c) => ({ ...c, iteration: 1, sample }))
  const report = markdownReport(summarizeEpg(samples, { sampleCount: 1 }), [])
  assert.ok(report.includes('| current | d12v | list | mobile | 1400 (1400–1400) | 900 | 50 | 200 | 150 | 12 | 8.0 | 130 | 20.5 | 90.0 |'))
  assert.ok(report.includes('| current | d12v | list | mobile | 420 (420–420) | 15 | 185 | 100 | 110 |'))
  assert.equal(report.split('| floor | d48v | grid | desktop |').length, 3)
  const [header, first, ...rest] = samplesCSV(samples).trimEnd().split('\n')
  assert.equal(rest.length, 42)
  assert.equal(header.split(',').length, first.split(',').length)
  assert.ok(header.startsWith('variant,dataset,surface,device,iteration,readyMs,'))
  assert.ok(first.startsWith('current,d48r,list,mobile,1,1400,900,'))
})
