// Measures whether the EPG fetch window or prefetching limits the first display of the
// program list and grid. Variants are built from a temporary copy of the source; the
// product code is not changed.
import assert from 'node:assert/strict'
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { Agent, request as httpRequest } from 'node:http'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { setTimeout as wait } from 'node:timers/promises'
import { gunzipSync } from 'node:zlib'
import { withChrome } from './browser.mjs'
import { command, getResponse } from './environment.mjs'
import { conditionKey, corpusSentences, datasetSQL, EPG_DATASETS, EPG_PROFILES, EPG_VARIANTS, epgConditions,
  epgSchedule, expectedPrograms, injectPreload, pagePath, patchWindowHours, readEpgSample, serviceIDs,
  variedTexts, WINDOW_SOURCES } from './epg-protocol.mjs'
import { pairStartDelay } from './transport-protocol.mjs'

const HOUR = 3_600_000
const READY_TIMEOUT = 60_000
const SAMPLE_BUDGET_MS = 90_000
const SERVER_REPETITIONS = 30

async function buildVariants({ source, buildEnv, binary }, work) {
  const web = join(source, 'web')
  const goBuild = async (name) => {
    const executable = join(work, 'rokuban-' + name)
    await command('go', ['build', '-buildvcs=false', '-trimpath', '-o', executable, './cmd/rokuban'],
      { cwd: source, env: buildEnv, timeout: 600_000 })
    return executable
  }
  const binaries = { current: binary }
  console.log('Variants: preload')
  const index = join(web, 'dist/index.html')
  await writeFile(index, injectPreload(await readFile(index, 'utf8')))
  binaries.preload = await goBuild('preload')
  const originals = await Promise.all(Object.entries(WINDOW_SOURCES).map(async ([path, names]) => {
    const file = join(web, path)
    return { file, names, text: await readFile(file, 'utf8') }
  }))
  for (const name of ['floor', 'wide', 'oneshot']) {
    console.log('Variants: ' + name)
    for (const { file, names, text } of originals) {
      await writeFile(file, patchWindowHours(text, names, EPG_VARIANTS[name]))
    }
    await command('corepack', ['pnpm', 'build'], { cwd: web, env: buildEnv, timeout: 300_000 })
    binaries[name] = await goBuild(name)
  }
  for (const { file, text } of originals) await writeFile(file, text)
  return binaries
}

async function createDatasets({ psql, database, source }, work) {
  const docs = join(source, 'docs')
  const files = (await readdir(docs, { recursive: true })).filter((name) => name.endsWith('.md')).sort()
  const sentences = corpusSentences(await Promise.all(files.map((name) => readFile(join(docs, name), 'utf8'))))
  const databases = {}
  // The base seed is the 48-service dataset with repeated descriptions. Copy it before
  // any server connects to it.
  for (const [dataset, { services, text }] of Object.entries(EPG_DATASETS)) {
    if (services === 48 && text === 'repeat') {
      databases[dataset] = database
      continue
    }
    console.log('Dataset: ' + dataset)
    const name = database + '_' + dataset
    await psql(['-c', `CREATE DATABASE ${name} TEMPLATE ${database}`], 'postgres')
    const script = join(work, dataset + '.sql')
    await writeFile(script, datasetSQL(dataset, variedTexts(sentences, services * 384, 2398 + services)))
    await psql(['-f', script], name)
    databases[dataset] = name
  }
  const populations = {}
  for (const [dataset, name] of Object.entries(databases)) {
    const counts = JSON.parse(await psql(['-Atc', `SELECT json_build_object(
      'services', (SELECT count(*) FROM epg_services),
      'programs', (SELECT count(*) FROM epg_programs),
      'descriptions', (SELECT count(DISTINCT description) FROM epg_programs),
      'meanNameChars', (SELECT round(avg(length(name))) FROM epg_programs),
      'meanDescriptionChars', (SELECT round(avg(length(description))) FROM epg_programs))`], name))
    const { services, text } = EPG_DATASETS[dataset]
    assert.equal(counts.services, services, dataset + ' services')
    assert.equal(counts.programs, services * 384, dataset + ' programs')
    assert.ok(text === 'repeat' ? counts.descriptions === 1 : counts.descriptions > 0.99 * counts.programs,
      dataset + ' description variety')
    populations[dataset] = counts
  }
  return { databases, populations, corpusSentences: sentences.length }
}

function programsPath(hours, services) {
  const start = Math.floor(Date.now() / HOUR) * HOUR
  const query = new URLSearchParams({ start: new Date(start).toISOString(), end: new Date(start + hours * HOUR).toISOString() })
  for (const id of services ? serviceIDs(services) : []) query.append('service', String(id))
  return '/api/sites/default/programs?' + query
}

function timedGet(url, encoding, agent) {
  return new Promise((resolve, reject) => {
    const start = performance.now()
    httpRequest(url, { agent, headers: { 'accept-encoding': encoding }, signal: AbortSignal.timeout(30_000) }, (res) => {
      const firstByteMs = performance.now() - start
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.once('error', reject)
      res.once('end', () => resolve({ status: res.statusCode, encoding: res.headers['content-encoding'] ?? 'identity',
        firstByteMs, totalMs: performance.now() - start, body: Buffer.concat(chunks) }))
    }).once('error', reject).end()
  })
}

const percentiles = (values) => {
  const sorted = [...values].sort((a, b) => a - b)
  const at = (p) => sorted[Math.ceil(p * sorted.length) - 1]
  return { p50: at(0.5), p95: at(0.95), max: sorted.at(-1) }
}

// measureServer times the program API alone: sequential requests on one kept-alive
// loopback connection, no browser and no throttling.
async function measureServer(origin, dataset) {
  const total = EPG_DATASETS[dataset].services
  const shapes = [1, 6, 24].map((hours) => ({ hours }))
  if (total > 12) shapes.push({ hours: 6, filter: 12 }, { hours: 24, filter: 12 })
  const agent = new Agent({ keepAlive: true, maxSockets: 1 })
  const rows = []
  try {
    for (const { hours, filter } of shapes) {
      for (const encoding of ['gzip', 'identity']) {
        const url = origin + programsPath(hours, filter)
        for (let i = 0; i < 5; i++) await timedGet(url, encoding, agent)
        const samples = []
        for (let i = 0; i < SERVER_REPETITIONS; i++) samples.push(await timedGet(url, encoding, agent))
        const services = filter ?? total
        for (const sample of samples) {
          assert.equal(sample.status, 200)
          assert.equal(sample.encoding, encoding)
        }
        const body = samples[0].body
        const programs = JSON.parse(encoding === 'gzip' ? gunzipSync(body) : body).length
        assert.equal(programs, services * hours * 2, 'server timing program count')
        rows.push({ dataset, hours, services, encoding, programs, bytes: body.length,
          firstByteMs: percentiles(samples.map((s) => s.firstByteMs)), totalMs: percentiles(samples.map((s) => s.totalMs)),
          samples: samples.map((s) => [Math.round(s.firstByteMs * 100) / 100, Math.round(s.totalMs * 100) / 100]) })
      }
    }
  } finally {
    agent.destroy()
  }
  return rows
}

// Serialized into Chrome before the application runs; keep it independent of module scope.
function observePrograms(documentURL, surface) {
  if (window.top !== window || location.href !== documentURL) return
  performance.setResourceTimingBufferSize(2000)
  const evidence = window.__epg = { parses: [], longTasks: [], lcp: null, ready: null, jump: null }
  const json = Response.prototype.json
  // Same work as response.json(), with the parse timed apart from the body transfer.
  Response.prototype.json = async function () {
    if (!this.url.includes('/api/sites/default/programs?')) return json.call(this)
    const text = await this.text()
    const start = performance.now()
    const value = JSON.parse(text)
    evidence.parses.push({ url: this.url, start, end: performance.now(), value })
    return value
  }
  new PerformanceObserver((list) => {
    for (const e of list.getEntries()) evidence.longTasks.push({ start: e.startTime, duration: e.duration })
  }).observe({ type: 'longtask', buffered: true })
  new PerformanceObserver((list) => {
    for (const e of list.getEntries()) {
      evidence.lcp = { startTime: e.startTime, size: e.size, element: e.element?.tagName ?? null,
        text: e.element?.textContent?.slice(0, 40) ?? null, url: e.url || null }
    }
  }).observe({ type: 'largest-contentful-paint', buffered: true })

  const selector = surface === 'grid' ? 'button[data-testid="program-grid-cell"]' :
    'li[data-site][data-program-id] [data-testid="program-row"] button[aria-expanded]'
  // Programs a user can click now: on screen, visible and not covered.
  function visibleIds() {
    const ids = []
    for (const element of document.querySelectorAll(selector)) {
      const rect = element.getBoundingClientRect()
      const left = Math.max(0, rect.left), right = Math.min(innerWidth, rect.right)
      const top = Math.max(0, rect.top), bottom = Math.min(innerHeight, rect.bottom)
      if (right - left < 4 || bottom - top < 4 || !element.checkVisibility()) continue
      if (!element.contains(document.elementFromPoint((left + right) / 2, (top + bottom) / 2))) continue
      const owner = surface === 'grid' ? element : element.closest('li[data-site][data-program-id]')
      ids.push(owner.dataset.site + ':' + owner.dataset.programId)
    }
    return ids
  }
  // Calls done once the same accepted set of programs is on screen for two frames.
  function whenStable(accept, done) {
    let previous
    function scan() {
      const ids = visibleIds(), key = ids.join(), now = performance.now()
      if (ids.length > 1 && previous?.key === key && accept(ids, key)) {
        done({ firstFrameMs: previous.now, readyMs: now, ids })
        return
      }
      previous = { key, now }
      requestAnimationFrame(scan)
    }
    requestAnimationFrame(scan)
  }
  whenStable(() => evidence.parses.length > 0, (ready) => { evidence.ready = ready })

  evidence.startJump = () => {
    const before = visibleIds().join()
    const from = evidence.parses.length
    const button = document.querySelectorAll('[role="group"][aria-label="日付"] button')[1]
    const midnight = new Date()
    midnight.setHours(24, 0, 0, 0)
    const startOf = (p) => Date.parse(new URL(p.url).searchParams.get('start'))
    // The grid fetches the day in two steps: the head starts at midnight and the rest
    // follows. Programs on screen may come from either, so accept any response of the day.
    const dayParses = () => evidence.parses.slice(from).filter((p) => startOf(p) >= midnight.getTime())
    const find = () => dayParses().find((p) => startOf(p) === midnight.getTime())
    const start = performance.now()
    evidence.jumpState = () => ({ before: before.split(',').length, visible: visibleIds(),
      parses: evidence.parses.slice(from).map((p) => ({ url: p.url, count: p.value.length })) })
    button.click()
    whenStable((ids, key) => {
      if (!find() || key === before) return false
      const known = new Set(dayParses().flatMap((p) => p.value.map((program) => 'default:' + program.programId)))
      return ids.every((id) => known.has(id))
    }, (state) => { evidence.jump = { ms: state.readyMs - start, ids: state.ids, url: find().url, clickedAt: start } })
  }
}

async function measureEpgSample({ chrome, headless, work, origin, condition }) {
  const profile = EPG_PROFILES[condition.device]
  let evidence
  await withChrome(chrome, work, headless, async (page) => {
    const requests = new Map()
    const pageErrors = []
    page.on('pageerror', (error) => pageErrors.push(error.message))
    page.setDefaultTimeout(READY_TIMEOUT)
    page.setDefaultNavigationTimeout(READY_TIMEOUT)
    await page.setViewport(profile.viewport)
    const url = new URL(origin + pagePath(condition)).href
    await page.evaluateOnNewDocument(observePrograms, url, condition.surface)
    const cdp = await page.createCDPSession()
    cdp.on('Network.requestWillBeSent', ({ request, requestId, timestamp }) => {
      if (request.url.startsWith(origin + '/')) requests.set(requestId, { url: request.url, issue: timestamp })
    })
    cdp.on('Network.responseReceived', ({ response, requestId }) => {
      const item = requests.get(requestId)
      if (!item) return
      const headers = Object.fromEntries(Object.entries(response.headers).map(([k, v]) => [k.toLowerCase(), v]))
      Object.assign(item, { status: response.status, contentEncoding: headers['content-encoding'] ?? null })
    })
    cdp.on('Network.loadingFailed', ({ requestId, errorText, canceled }) => {
      const item = requests.get(requestId)
      if (item && !canceled) item.failure = errorText
    })
    await cdp.send('Network.enable')
    await cdp.send('Network.setCacheDisabled', { cacheDisabled: true })
    await cdp.send('Network.emulateNetworkConditions', profile.link)
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: profile.cpuSlowdown })
    await page.goto(url, { waitUntil: 'domcontentloaded' })
    await page.waitForFunction(() => window.__epg?.ready)
    const loaded = await page.evaluate(() => ({
      navigation: performance.getEntriesByType('navigation')[0].toJSON(),
      resources: performance.getEntriesByType('resource').map((entry) => entry.toJSON()),
      parses: window.__epg.parses.map((p) => ({ url: p.url, start: p.start, end: p.end,
        ids: p.value.map((program) => 'default:' + program.programId) })),
      longTasks: window.__epg.longTasks,
      lcp: window.__epg.lcp,
      ready: window.__epg.ready,
    }))
    // The rows just drawn pull in more font files, which would queue the next request on
    // this HTTP/1.1 origin. Jump from a settled page; only the SSE stream stays open.
    await page.waitForNetworkIdle({ idleTime: 500, concurrency: 1, timeout: READY_TIMEOUT })
    await page.evaluate(() => document.fonts.ready.then(() => {}))
    await page.evaluate(() => window.__epg.startJump())
    await page.waitForFunction(() => window.__epg.jump).catch(async (error) => {
      // Name what the page showed, so a jump that never settles can be told apart from a slow one.
      const state = await page.evaluate(() => window.__epg.jumpState()).catch(() => null)
      const visible = state?.visible ?? []
      throw new Error(error.message + '; jump state: ' + JSON.stringify({ before: state?.before,
        visible: visible.length, visibleSample: visible.slice(0, 3), parses: state?.parses }))
    })
    const jump = await page.evaluate(() => {
      const { ms, ids, url, clickedAt } = window.__epg.jump
      const parse = window.__epg.parses.find((p) => p.url === url && p.start >= clickedAt)
      const timing = performance.getEntriesByName(url).find((entry) => entry.startTime >= clickedAt)?.toJSON()
      return { ms, ids, clickedAt, timing, parse: { url, start: parse.start, end: parse.end,
        ids: parse.value.map((program) => 'default:' + program.programId) } }
    })
    const records = [...requests.values()]
    const navigation = records.find((r) => r.url === url)
    assert.ok(navigation, 'document request not observed')
    for (const r of records) r.beforeReady = (r.issue - navigation.issue) * 1000 < loaded.ready.readyMs
    evidence = { ...loaded, jump, requests: records, pageErrors }
  })
  return evidence
}

const withoutIds = (parse) => parse && { ...parse, ids: undefined, count: parse.ids.length }

export async function runEpgWindow({ env, chrome, headless, work, out, sampleCount, only, record, checkInterrupt }) {
  const conditions = epgConditions().filter((c) => !only || conditionKey(c).includes(only))
  assert.ok(conditions.length, 'no condition matches --only')
  await env.stopServer()
  const binaries = await buildVariants(env, work)
  const { databases, ...data } = await createDatasets(env, work)
  record.setData({ ...data, conditions: conditions.length })

  let running
  const serve = async (build, dataset) => {
    const key = build + '/' + dataset
    if (running?.key !== key) {
      await running?.stop()
      running = { key, ...await env.startServer({ executable: binaries[build], name: databases[dataset] }) }
    }
    return running.origin
  }
  const server = []
  for (const dataset of Object.keys(EPG_DATASETS)) {
    checkInterrupt()
    console.log('Server timing: ' + dataset)
    server.push(...await measureServer(await serve('current', dataset), dataset))
    record.setServer(server)
  }

  const samplesDir = join(out, 'samples')
  await mkdir(samplesDir, { mode: 0o700 })
  const schedule = epgSchedule(sampleCount, conditions)
  for (const [index, entry] of schedule.entries()) {
    checkInterrupt()
    const { iteration, ...condition } = entry
    const delay = pairStartDelay(Date.now(), SAMPLE_BUDGET_MS)
    if (delay) {
      console.log(`Waiting ${delay}ms so the next sample does not cross the hour`)
      await wait(delay)
    }
    const result = { ...condition, iteration }
    let evidence
    try {
      const origin = await serve(EPG_VARIANTS[condition.variant].build, condition.dataset)
      const { hours } = expectedPrograms(condition)
      // Warm the server, database and the fingerprinted build before the cold browser.
      for (const path of ['/', programsPath(hours, EPG_VARIANTS[condition.variant].filter)]) {
        await (await getResponse(origin + path)).arrayBuffer()
      }
      evidence = await measureEpgSample({ chrome, headless, work, origin, condition })
      result.sample = readEpgSample(evidence, { origin, condition })
    } catch (error) {
      result.error = String(error?.stack ?? error)
    }
    record.addSample(result)
    const name = `${conditionKey(condition).replaceAll('/', '-')}-${iteration}.json`
    await writeFile(join(samplesDir, name), JSON.stringify({ ...result, evidence: evidence && {
      ...evidence, parses: evidence.parses.map(withoutIds),
      jump: { ...evidence.jump, ids: undefined, parse: withoutIds(evidence.jump.parse) } } }, null, 1) + '\n')
    console.log(`${index + 1}/${schedule.length} ${conditionKey(condition)} #${iteration}: ` +
      (result.sample ? Math.round(result.sample.readyMs) + 'ms' : 'INVALID'))
    if (result.error) console.error(result.error)
    await record.flush()
  }
  await running?.stop()
}
