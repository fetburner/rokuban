// Pure definitions and evidence checks for the EPG window measurement (epg-window.mjs).
// No third-party imports: web's `pnpm test` runs the tests of this file.
import assert from 'node:assert/strict'

const HOUR = 3_600_000
const SLOTS_PER_HOUR = 2 // seed.sql: 30-minute programs
const MIN_GAIN_MS = 200
const MIN_GAIN_RATIO = 0.10
const MAX_SMALL_REGRESSION = 0.05

export const EPG_PROFILES = Object.freeze({
  mobile: {
    viewport: { width: 412, height: 823, deviceScaleFactor: 1.75, isMobile: true, hasTouch: true },
    link: { offline: false, latency: 150, downloadThroughput: 204_800, uploadThroughput: 96_000 },
    cpuSlowdown: 4,
  },
  desktop: {
    viewport: { width: 1350, height: 940, deviceScaleFactor: 1, isMobile: false, hasTouch: false },
    link: { offline: false, latency: 40, downloadThroughput: 1_280_000, uploadThroughput: 1_280_000 },
    cpuSlowdown: 1,
  },
})

export const EPG_SURFACES = [
  { surface: 'list', device: 'mobile' },
  { surface: 'list', device: 'desktop' },
  { surface: 'grid', device: 'desktop' },
]

// `build` names the binary; `filtered` is the product's channel filter on the current build.
// The grid fetches its window in two steps: the first `gridHeadHours`, then the rest.
// `oneshot` fetches the whole grid window at once, as the page did before the split.
export const EPG_VARIANTS = Object.freeze({
  current: { build: 'current', listHours: 6, gridHours: 24, gridHeadHours: 6 },
  floor: { build: 'floor', listHours: 1, gridHours: 6, gridHeadHours: 6 },
  wide: { build: 'wide', listHours: 24, gridHours: 24, gridHeadHours: 6 },
  preload: { build: 'preload', listHours: 6, gridHours: 24, gridHeadHours: 6 },
  filtered: { build: 'current', listHours: 6, gridHours: 24, gridHeadHours: 6, filter: 12 },
  oneshot: { build: 'oneshot', listHours: 6, gridHours: 24, gridHeadHours: 24 },
})

export const EPG_DATASETS = Object.freeze({
  d48r: { services: 48, text: 'repeat' },
  d12v: { services: 12, text: 'varied' },
  d48v: { services: 48, text: 'varied' },
  d96v: { services: 96, text: 'varied' },
})

export const REPRESENTATIVE = 'd48v'
export const SMALL = 'd12v'

export const conditionKey = ({ variant, dataset, surface, device }) => [variant, dataset, surface, device].join('/')

export function epgConditions() {
  const plan = [
    ['current', ['d48r', 'd12v', 'd48v', 'd96v'], EPG_SURFACES],
    ['floor', ['d12v', 'd48v', 'd96v'], EPG_SURFACES],
    ['preload', ['d12v', 'd48v', 'd96v'], EPG_SURFACES],
    ['filtered', ['d48v', 'd96v'], EPG_SURFACES],
    // The grid already fetches 24 hours, so only the list differs.
    ['wide', ['d48v', 'd96v'], EPG_SURFACES.filter((s) => s.surface === 'list')],
    // The list does not use the grid's steps, so only the grid differs.
    ['oneshot', ['d12v', 'd48v', 'd96v'], EPG_SURFACES.filter((s) => s.surface === 'grid')],
  ]
  return plan.flatMap(([variant, datasets, surfaces]) =>
    datasets.flatMap((dataset) => surfaces.map((surface) => ({ variant, dataset, ...surface }))))
}

// epgSchedule keeps conditions that share a server (build + dataset) adjacent, and
// rotates and reverses the groups between iterations so drift is not tied to one variant.
export function epgSchedule(sampleCount, conditions = epgConditions()) {
  const groups = [...Map.groupBy(conditions, (c) => EPG_VARIANTS[c.variant].build + '/' + c.dataset).values()]
  const rotate = (items, by) => items.map((_, i) => items[(i + by) % items.length])
  return Array.from({ length: sampleCount }, (_, index) => {
    const ordered = rotate(groups, index)
    if (index % 2) ordered.reverse()
    return ordered.flatMap((group) => rotate(group, index)).map((c) => ({ ...c, iteration: index + 1 }))
  }).flat()
}

export function serviceIDs(count) {
  // Mirrors seed.sql: network_id = 32736 + (i-1)/3, service_id = 1024 + i.
  return Array.from({ length: count }, (_, i) => (32736 + Math.floor(i / 3)) * 100_000 + 1025 + i)
}

// The programs of the first request, which is the one the page shows first.
export function expectedPrograms({ variant, dataset, surface }) {
  const { listHours, gridHours, gridHeadHours, filter } = EPG_VARIANTS[variant]
  const hours = surface === 'grid' ? Math.min(gridHours, gridHeadHours) : listHours
  const services = filter ?? EPG_DATASETS[dataset].services
  return { hours, services, count: services * hours * SLOTS_PER_HOUR }
}

export function pagePath({ variant, surface }) {
  const { filter } = EPG_VARIANTS[variant]
  const path = '/programs?view=' + surface
  return filter ? path + '&service=' + encodeURIComponent(JSON.stringify(serviceIDs(filter))) : path
}

// Each window constant lives in the source that uses it. The list window is shared with
// the route's prefetch, so it sits outside the page module.
export const WINDOW_SOURCES = Object.freeze({
  'src/pages/programs-list-query.ts': ['listWindowHours'],
  'src/pages/programs-queries.ts': ['gridWindowHours', 'gridHeadHours'],
})

export function patchWindowHours(source, names, { listHours, gridHours, gridHeadHours }) {
  const constants = { listWindowHours: listHours, gridWindowHours: gridHours, gridHeadHours }
  return names.reduce((text, name) => {
    const hours = constants[name]
    const pattern = new RegExp(`^const ${name} = \\d+$`, 'gm')
    assert.equal(text.match(pattern)?.length, 1, 'expected exactly one ' + name + ' constant')
    return text.replace(pattern, `const ${name} = ${hours}`)
  }, source)
}

// Starts the same request the page will issue, before the application bundle runs.
// The list window and the grid's first step are both 6 hours, so the view does not matter.
const preloadScript = `(()=>{if(location.pathname!=='/programs')return;
const from=new Date();from.setMinutes(0,0,0);
const query=new URLSearchParams({start:from.toISOString(),end:new Date(from.getTime()+6*3600000).toISOString()});
const link=document.createElement('link');link.rel='preload';link.as='fetch';link.crossOrigin='anonymous';
link.href='/api/sites/default/programs?'+query;document.head.append(link)})()`

export function injectPreload(html) {
  assert.equal(html.split('<head>').length, 2, 'expected exactly one <head>')
  return html.replace('<head>', () => '<head><script>' + preloadScript + '</script>')
}

export function corpusSentences(documents) {
  const japanese = /[぀-ヿ一-鿿]/g
  const sentences = documents.join('\n')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/<[^>]*>|`[^`\n]*`/g, ' ')
    .replace(/[#*|>\\\t_-]+/g, ' ')
    .split(/。|\n/)
    .map((s) => s.replace(/\s+/g, ' ').trim())
    .filter((s) => (s.match(japanese)?.length ?? 0) >= 10)
  return [...new Set(sentences)]
}

function random(seed) {
  let state = seed >>> 0
  return (min, max) => {
    state = (state + 0x6d2b79f5) >>> 0
    let x = Math.imul(state ^ (state >>> 15), state | 1)
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61)
    return min + (((x ^ (x >>> 14)) >>> 0) % (max - min + 1))
  }
}

// variedTexts makes deterministic names (8-30 characters) and descriptions (40-120
// characters) out of natural Japanese sentences.
export function variedTexts(sentences, count, seed = 2398) {
  assert.ok(sentences.length >= 1000, 'corpus too small to avoid repetition')
  const next = random(seed)
  const take = (length) => {
    let text = ''
    while (text.length < length) text += sentences[next(0, sentences.length - 1)] + '。'
    return text.slice(0, length)
  }
  return Array.from({ length: count }, () => ({ name: take(next(8, 30)), description: take(next(40, 120)) }))
}

// datasetSQL turns a copy of the seeded database (48 services) into a dataset.
export function datasetSQL(dataset, texts) {
  const { services, text } = EPG_DATASETS[dataset]
  const keep = 1024 + services
  const lines = ['BEGIN;',
    `DELETE FROM epg_programs WHERE service_id > ${keep};`,
    `DELETE FROM epg_services WHERE service_id > ${keep};`]
  if (services > 48) {
    assert.ok(services <= 96, 'programs are cloned only once')
    lines.push(`INSERT INTO epg_services (site, network_id, service_id, type, logo_id, remote_control_key_id, name, channel_type, channel)
SELECT 'default', 32736 + (i-1)/3, 1024 + i, 1, 0, (i-1)%12+1, format('放送局 %s', i), 'GR', (12+i)::text
FROM generate_series(49, ${services}) AS s(i);`,
    `INSERT INTO epg_programs (site, program_id, network_id, service_id, event_id, start_at, duration_ms, end_at, name, description, extended, genres)
SELECT s.site, s.network_id * 10000000000 + s.service_id * 100000::bigint + p.event_id, s.network_id, s.service_id,
       p.event_id, p.start_at, p.duration_ms, p.end_at, p.name, p.description, p.extended, p.genres
FROM epg_services s JOIN epg_programs p ON p.site = s.site AND p.service_id = s.service_id - 48
WHERE s.service_id > 1072;`)
  }
  if (text === 'varied') {
    assert.equal(texts?.length, services * 384, 'one text per program')
    const escape = (value) => value.replaceAll('\\', '\\\\').replace(/[\t\r\n]/g, ' ')
    lines.push('CREATE TEMP TABLE fixture_texts (i bigint PRIMARY KEY, name text, description text) ON COMMIT DROP;',
      'COPY fixture_texts FROM STDIN;',
      ...texts.map((t, i) => [i + 1, escape(t.name), escape(t.description)].join('\t')),
      '\\.',
      `UPDATE epg_programs p SET name = t.name, description = t.description
FROM (SELECT site, program_id, row_number() OVER (ORDER BY site, program_id) AS i FROM epg_programs) r
JOIN fixture_texts t ON t.i = r.i
WHERE p.site = r.site AND p.program_id = r.program_id;`)
  }
  lines.push('COMMIT;', 'VACUUM ANALYZE;', '')
  return lines.join('\n')
}

export const programsRequest = (origin, url) => url.startsWith(origin + '/api/sites/default/programs?')

function checkWindow(url, { hours, filter }) {
  const { searchParams } = new URL(url)
  const start = Date.parse(searchParams.get('start')), end = Date.parse(searchParams.get('end'))
  assert.equal(end - start, hours * HOUR, 'unexpected EPG window width: ' + url)
  assert.equal(start % HOUR, 0, 'EPG window does not start on the hour')
  assert.equal(searchParams.getAll('service').length, filter ?? 0, 'unexpected service filter')
}

function checkPrograms(parse, ids, expected) {
  assert.equal(parse.ids.length, expected.count, 'program count in the response (missing programs?)')
  const known = new Set(parse.ids)
  assert.equal(known.size, expected.count, 'duplicate programs in the response')
  assert.ok(ids.length > 1 && ids.every((id) => known.has(id)), 'visible programs are not the fetched ones')
}

// readEpgSample validates one page load and splits the time until the programs are
// usable into consecutive phases along the program request.
export function readEpgSample({ navigation, resources, parses, ready, longTasks, lcp, requests, pageErrors, jump },
  { origin, condition }) {
  const expected = expectedPrograms(condition)
  const { filter } = EPG_VARIANTS[condition.variant]
  const { link } = EPG_PROFILES[condition.device]
  assert.deepEqual(pageErrors, [], 'page errors')
  assert.equal(navigation?.name, origin + pagePath(condition), 'wrong navigation URL')
  for (const item of requests) {
    assert.ok(!item.failure && (item.status === undefined || item.status < 400), 'failed request: ' + item.url)
  }

  assert.ok(Number.isFinite(ready?.readyMs) && ready.readyMs > ready.firstFrameMs, 'programs never became stable')
  const issued = requests.filter((r) => programsRequest(origin, r.url) && r.beforeReady)
  const first = issued[0]
  assert.ok(first, 'no program request before the programs were shown')
  checkWindow(first.url, { hours: expected.hours, filter })
  // A preload that the page did not reuse would show up as a second request for the same URL.
  assert.equal(issued.filter((r) => r.url === first.url).length, 1, 'program window requested twice')
  assert.equal(first.status, 200, 'program response status')
  assert.equal(first.contentEncoding, 'gzip', 'program response is not compressed')

  const timing = resources.find((r) => r.name === first.url)
  const complete = (t) => t && t.responseEnd >= t.responseStart && t.responseStart >= t.requestStart &&
    t.requestStart >= t.startTime
  assert.ok(complete(timing), 'missing program ResourceTiming')
  assert.ok(timing.encodedBodySize > 0 && timing.decodedBodySize > timing.encodedBodySize, 'missing compressed body sizes')
  const floorMs = link.latency + 0.5 * timing.encodedBodySize / link.downloadThroughput * 1000
  assert.ok(timing.responseEnd - timing.startTime >= floorMs, 'network throttling was not applied')

  const parse = parses.find((p) => p.url === first.url)
  assert.ok(parse && parse.end >= parse.start && parse.start >= timing.responseEnd, 'missing JSON.parse timing')
  checkPrograms(parse, ready.ids, expected)
  assert.ok(ready.firstFrameMs >= parse.end, 'programs shown before their response was parsed')

  const longTaskMs = longTasks.filter((t) => t.start < ready.readyMs).reduce((sum, t) => sum + t.duration, 0)
  const resource = (suffix) => resources.find((r) => r.name === origin + suffix)
  const sites = resource('/api/sites'), services = resource('/api/sites/default/services')
  assert.ok(complete(sites) && complete(services), 'missing sites/services timing')

  assert.ok(jump && Number.isFinite(jump.ms) && jump.ms > 0, 'date jump did not finish')
  const next = requests.find((r) => r.url === jump.parse?.url)
  assert.ok(next && next.status === 200, 'date jump request missing')
  checkWindow(next.url, { hours: expected.hours, filter })
  // The page runs in Asia/Tokyo: a date jump starts at local midnight (15:00 UTC).
  assert.equal(new Date(new URL(next.url).searchParams.get('start')).getUTCHours(), 15, 'date jump window start')
  checkPrograms(jump.parse, jump.ids, expected)
  const sent = jump.timing
  assert.ok(complete(sent) && sent.startTime >= jump.clickedAt && jump.parse.start >= sent.responseEnd &&
    jump.clickedAt + jump.ms >= jump.parse.end, 'missing date jump timing')

  return {
    readyMs: ready.readyMs,
    untilRequestMs: timing.startTime,
    waitMs: timing.responseStart - timing.startTime,
    transferMs: timing.responseEnd - timing.responseStart,
    untilParseMs: parse.start - timing.responseEnd,
    parseMs: parse.end - parse.start,
    renderMs: ready.readyMs - parse.end,
    // Time a request waited in the browser before it was sent (HTTP/1.1 connections, priority).
    sitesQueuedMs: sites.requestStart - sites.startTime,
    queuedMs: timing.requestStart - timing.startTime,
    sitesEndMs: sites.responseEnd,
    servicesEndMs: services.responseEnd,
    longTaskMs,
    lcpMs: lcp?.startTime ?? null,
    encodedBytes: timing.encodedBodySize,
    decodedBytes: timing.decodedBodySize,
    totalBytes: resources.filter((r) => r.responseEnd <= ready.readyMs)
      .reduce((sum, r) => sum + r.encodedBodySize, navigation.encodedBodySize),
    programs: expected.count,
    requestsBeforeReady: issued.length,
    fontsBeforeReady: requests.filter((r) => r.beforeReady && r.url.endsWith('.woff2')).length,
    dateJumpMs: jump.ms,
    jumpUntilSentMs: sent.requestStart - jump.clickedAt,
    jumpWaitMs: sent.responseStart - sent.requestStart,
    jumpTransferMs: sent.responseEnd - sent.responseStart,
    jumpRenderMs: jump.clickedAt + jump.ms - jump.parse.end,
  }
}

export function statistics(values) {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return {
    min: sorted[0],
    median: sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2,
    max: sorted.at(-1),
  }
}

// judge applies the adoption criteria recorded on the issue before measuring:
// a variant counts only if it saves at least 10% and 200 ms of the median on the
// representative data, with no overlap between the two sample ranges, and is not more
// than 5% slower on the 12-service data. `limitsDisplay` is the same threshold for the
// smallest window, without the range and small-data conditions.
export function judge(conditions) {
  const ready = new Map(conditions.map((c) => [conditionKey(c), c.stats?.readyMs]))
  return EPG_SURFACES.map(({ surface, device }) => {
    const get = (variant, dataset) => ready.get(conditionKey({ variant, dataset, surface, device }))
    const base = get('current', REPRESENTATIVE), small = get('current', SMALL)
    const candidates = ['floor', 'preload'].map((variant) => {
      const found = get(variant, REPRESENTATIVE), smallFound = get(variant, SMALL)
      assert.ok(base && small && found && smallFound, 'missing samples to judge ' + variant)
      const gainMs = base.median - found.median
      const enough = gainMs >= MIN_GAIN_MS && gainMs >= MIN_GAIN_RATIO * base.median
      return {
        variant, gainMs, gainRatio: gainMs / base.median, enough,
        separated: found.max < base.min,
        smallRegression: smallFound.median / small.median - 1,
        propose: enough && found.max < base.min && smallFound.median <= (1 + MAX_SMALL_REGRESSION) * small.median,
      }
    })
    return { surface, device, currentMs: base.median, limitsDisplay: candidates[0].enough, candidates }
  })
}

const measured = ['readyMs', 'untilRequestMs', 'waitMs', 'transferMs', 'untilParseMs', 'parseMs', 'renderMs',
  'sitesQueuedMs', 'queuedMs', 'sitesEndMs', 'servicesEndMs', 'longTaskMs', 'lcpMs', 'dateJumpMs',
  'jumpUntilSentMs', 'jumpWaitMs', 'jumpTransferMs', 'jumpRenderMs', 'encodedBytes', 'decodedBytes',
  'totalBytes', 'programs', 'requestsBeforeReady', 'fontsBeforeReady']

export function summarizeEpg(samples, { sampleCount, fatal, conditions = epgConditions() }) {
  const errors = fatal ? ['run failed'] : []
  const keys = measured.filter((key) => key !== 'lcpMs')
  const results = conditions.map((condition) => {
    const found = samples.filter((s) => conditionKey(s) === conditionKey(condition))
    const valid = found.filter((s) => s.sample)
    if (valid.length !== sampleCount || found.length !== sampleCount) {
      errors.push(conditionKey(condition) + ': ' + valid.length + ' valid of ' + found.length + ', expected ' + sampleCount)
    }
    return { ...condition, stats: valid.length ? Object.fromEntries(
      keys.map((key) => [key, statistics(valid.map((s) => s.sample[key]))])) : null }
  })
  return {
    verdict: errors.length ? 'invalid' : 'epg-window-diagnostic',
    errors,
    conditions: results,
    // A run narrowed with --only lacks the comparisons the criteria need.
    judgement: errors.length || results.length < epgConditions().length ? null : judge(results),
  }
}

const columns = ['variant', 'dataset', 'surface', 'device', 'iteration']

export function samplesCSV(samples) {
  const cell = (value) => value == null ? '' : typeof value === 'number' ? String(Math.round(value * 10) / 10) : value
  return [[...columns, ...measured].join(','), ...samples.map((s) =>
    [...columns.map((c) => s[c]), ...measured.map((m) => cell(s.sample?.[m]))].join(','))].join('\n') + '\n'
}

export function markdownReport({ verdict, errors, conditions, judgement }, server) {
  const ms = (value) => Math.round(value)
  const kb = (value) => (value / 1000).toFixed(1)
  const lines = ['## EPG fetch window measurement: ' + verdict, '', ...errors.map((e) => '- ' + e), '',
    'Actual elapsed time under CDP throttling. Medians of each phase do not add up to the median total.', '',
    '| variant | data | view | device | usable ms (min–max) | until request | of which /api/sites queued | wait | transfer | until parse | JSON.parse | render | gzip KB | raw KB |',
    '| --- | --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |']
  const name = (c) => `| ${c.variant} | ${c.dataset} | ${c.surface} | ${c.device} | `
  for (const c of conditions.filter((c) => c.stats)) {
    const s = c.stats
    lines.push(name(c) + `${ms(s.readyMs.median)} (${ms(s.readyMs.min)}–${ms(s.readyMs.max)}) | ` +
      ['untilRequestMs', 'sitesQueuedMs', 'waitMs', 'transferMs', 'untilParseMs'].map((k) => ms(s[k].median)).join(' | ') +
      ` | ${s.parseMs.median.toFixed(1)} | ${ms(s.renderMs.median)} | ${kb(s.encodedBytes.median)} | ${kb(s.decodedBytes.median)} |`)
  }
  lines.push('', 'Date jump to tomorrow from the loaded page:', '',
    '| variant | data | view | device | usable ms (min–max) | until sent | wait | transfer | render |',
    '| --- | --- | --- | --- | --- | ---: | ---: | ---: | ---: |')
  for (const c of conditions.filter((c) => c.stats)) {
    const s = c.stats
    lines.push(name(c) + `${ms(s.dateJumpMs.median)} (${ms(s.dateJumpMs.min)}–${ms(s.dateJumpMs.max)}) | ` +
      ['jumpUntilSentMs', 'jumpWaitMs', 'jumpTransferMs', 'jumpRenderMs'].map((k) => ms(s[k].median)).join(' | ') + ' |')
  }
  if (judgement) {
    lines.push('', '| view | device | current ms | candidate | saved ms | saved % | ranges apart | 12-service change % | propose |',
      '| --- | --- | ---: | --- | ---: | ---: | --- | ---: | --- |')
    for (const j of judgement) {
      for (const c of j.candidates) {
        lines.push(`| ${j.surface} | ${j.device} | ${ms(j.currentMs)} | ${c.variant} | ${ms(c.gainMs)} | ${(c.gainRatio * 100).toFixed(1)} | ` +
          `${c.separated} | ${(c.smallRegression * 100).toFixed(1)} | ${c.propose} |`)
      }
    }
  }
  if (server?.length) {
    lines.push('', 'Server only (no browser, no throttling), sequential requests:', '',
      '| data | hours | services | encoding | programs | body KB | first byte ms p50 | p95 | total ms p50 | p95 |',
      '| --- | ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: |')
    for (const r of server) {
      lines.push(`| ${r.dataset} | ${r.hours} | ${r.services} | ${r.encoding} | ${r.programs} | ${kb(r.bytes)} | ` +
        `${r.firstByteMs.p50.toFixed(1)} | ${r.firstByteMs.p95.toFixed(1)} | ${r.totalMs.p50.toFixed(1)} | ${r.totalMs.p95.toFixed(1)} |`)
    }
  }
  return lines.join('\n') + '\n'
}
