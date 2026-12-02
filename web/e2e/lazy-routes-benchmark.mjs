// e2e-needs: manual
// Run the same production-asset/fixture lab against before and after worktrees:
// node e2e/lazy-routes-benchmark.mjs WEB_DIR LABEL runtime|lighthouse OUTPUT.json
// Lighthouse is optional: install it outside this repository, set
// LIGHTHOUSE_PACKAGE_ROOT to its package directory, and CHROME_PATH to a browser.
// This lab measures frontend loading; it does not measure a real Go API or DB.
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { gzipSync } from 'node:zlib'

const [webArgument, label, mode, outputArgument] = process.argv.slice(2)
if (!outputArgument || !['runtime', 'lighthouse'].includes(mode)) {
  throw new Error('Usage: node lazy-routes-benchmark.mjs WEB_DIR LABEL runtime|lighthouse OUTPUT.json')
}
const webDir = path.resolve(webArgument)
const output = path.resolve(outputArgument)
const require = createRequire(path.join(webDir, 'package.json'))
const { chromium } = require('playwright')
const chromePath = process.env.CHROME_PATH ?? chromium.executablePath()
const { apiHandler, FIXED_NOW, fixturePairs } = await import(pathToFileURL(path.join(webDir, 'e2e/design-fixtures.mjs')))
for (const [name, schema, item] of fixturePairs) schema.parse(item, { error: () => `Invalid fixture: ${name}` })
const api = apiHandler({ homeModeFixture: true, homeOpsFixture: true })
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.woff2': 'font/woff2', '.svg': 'image/svg+xml' }
const server = createServer(async (request, response) => {
  const url = new URL(request.url, 'http://127.0.0.1')
  if (url.pathname.startsWith('/api/')) {
    const fulfill = async ({ status = 200, headers = {}, contentType, body = '' }) => {
      response.writeHead(status, { ...headers, ...(contentType ? { 'content-type': contentType } : {}) })
      response.end(body)
    }
    try {
      await api({ path: url.pathname, url, json: data => fulfill({ contentType: 'application/json', body: JSON.stringify(data) }), route: { fulfill, request: () => ({ method: () => request.method }) } })
    } catch (error) {
      console.error(`Fixture API failed: ${url.pathname}`, error)
      response.writeHead(500); response.end()
    }
    return
  }
  try {
    const filename = url.pathname.startsWith('/assets/') ? path.join(webDir, 'dist', url.pathname) : path.join(webDir, 'dist/index.html')
    const data = await readFile(filename)
    const contentType = types[path.extname(filename)] ?? 'application/octet-stream'
    const compressed = /javascript|css|html/.test(contentType)
    const body = compressed ? gzipSync(data, { level: 5 }) : data
    response.writeHead(200, { 'content-type': contentType, 'cache-control': 'no-store', ...(compressed ? { 'content-encoding': 'gzip' } : {}), 'content-length': body.length })
    response.end(body)
  } catch { response.writeHead(404); response.end() }
})
await readFile(path.join(webDir, 'dist/index.html'))
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const base = `http://127.0.0.1:${server.address().port}`
const results = []
let browser
let browserVersion
let lighthouseVersion
const temporary = await mkdtemp(path.join(tmpdir(), 'rokuban-route-bench-'))
try {
  if (mode === 'runtime') {
    browser = await chromium.launch({ executablePath: chromePath })
    browserVersion = browser.version()
    for (const profile of ['desktop', 'mobile']) for (let run = 1; run <= 3; run++) {
      const context = await browser.newContext({ viewport: profile === 'mobile' ? { width: 390, height: 844 } : { width: 1440, height: 900 }, timezoneId: 'Asia/Tokyo' })
      const page = await context.newPage()
      // Only Date is fixed. Playwright's clock also replaces Performance APIs,
      // which would erase the real ResourceTiming entries used below.
      await page.addInitScript(fixedNow => {
        const NativeDate = Date
        window.Date = class extends NativeDate {
          constructor(...args) { super(...(args.length ? args : [fixedNow])) }
          static now() { return fixedNow }
        }
      }, FIXED_NOW.getTime())
      const cdp = await context.newCDPSession(page)
      await cdp.send('Network.enable')
      await cdp.send('Network.setCacheDisabled', { cacheDisabled: true })
      await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: profile === 'mobile' ? 150 : 40, downloadThroughput: (profile === 'mobile' ? 1_600_000 : 10_000_000) / 8, uploadThroughput: 750_000 / 8 })
      await cdp.send('Emulation.setCPUThrottlingRate', { rate: profile === 'mobile' ? 4 : 1 })
      await cdp.send('Performance.enable')
      const started = performance.now()
      await page.goto(base + '/?mode=watch', { waitUntil: 'domcontentloaded' })
      await page.getByRole('region', { name: '次に見る 1 本', exact: true }).waitFor({ timeout: 60_000 })
      const homeReadyMs = performance.now() - started
      // A measurement window, rather than a correctness-test synchronization.
      await page.waitForTimeout(5000)
      const resources = await page.evaluate(() => {
        const scripts = performance.getEntriesByType('resource').filter(e => new URL(e.name).pathname.endsWith('.js')).map(e => ({ path: new URL(e.name).pathname, transferred: e.transferSize, encoded: e.encodedBodySize, decoded: e.decodedBodySize }))
        return { scripts, encoded: scripts.reduce((n, e) => n + e.encoded, 0), decoded: scripts.reduce((n, e) => n + e.decoded, 0), transferred: scripts.reduce((n, e) => n + e.transferred, 0) }
      })
      const metrics = Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map(m => [m.name, m.value]))
      const detailStart = performance.now()
      await page.locator('a[href="/recordings/11"]').first().click()
      await page.getByTestId('recording-title-row').waitFor({ timeout: 60_000 })
      const firstDetailMs = performance.now() - detailStart
      await page.goBack()
      await page.getByRole('region', { name: '次に見る 1 本', exact: true }).waitFor()
      const revisitStart = performance.now()
      await page.locator('a[href="/recordings/11"]').first().click()
      await page.getByTestId('recording-title-row').waitFor()
      const row = { label, profile, run, homeReadyMs, ...resources, scriptDurationMs: metrics.ScriptDuration * 1000, firstDetailMs, revisitDetailMs: performance.now() - revisitStart }
      results.push(row); console.log(JSON.stringify(row))
      await context.close()
    }
  } else {
    const root = process.env.LIGHTHOUSE_PACKAGE_ROOT
    if (!root) throw new Error('Set LIGHTHOUSE_PACKAGE_ROOT to an externally installed Lighthouse package directory')
    const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'))
    const cli = path.resolve(root, typeof pkg.bin === 'string' ? pkg.bin : pkg.bin.lighthouse)
    for (const profile of ['desktop', 'mobile']) for (let run = 1; run <= 3; run++) {
      const reportPath = path.join(temporary, `${profile}-${run}.json`)
      const args = [cli, base + '/?mode=watch', '--quiet', '--only-categories=performance', '--output=json', `--output-path=${reportPath}`, '--chrome-flags=--headless --no-sandbox --disable-dev-shm-usage --disable-gpu', ...(profile === 'desktop' ? ['--preset=desktop'] : [])]
      await new Promise((resolve, reject) => {
        const child = spawn(process.execPath, args, { env: { ...process.env, CHROME_PATH: chromePath }, stdio: ['ignore', 'ignore', 'pipe'] })
        let stderr = ''
        child.stderr.on('data', chunk => { stderr += chunk })
        child.once('error', reject)
        child.once('exit', code => code === 0 ? resolve() : reject(new Error(`Lighthouse exited ${code}: ${stderr}`)))
      })
      const lhr = JSON.parse(await readFile(reportPath, 'utf8'))
      if (lhr.runtimeError) throw new Error(JSON.stringify(lhr.runtimeError))
      lighthouseVersion = lhr.lighthouseVersion
      browserVersion = lhr.environment.hostUserAgent
      const row = { label, profile, run, score: lhr.categories.performance.score * 100, tbt: lhr.audits['total-blocking-time'].numericValue, fcp: lhr.audits['first-contentful-paint'].numericValue, lcp: lhr.audits['largest-contentful-paint'].numericValue, warnings: lhr.runWarnings }
      results.push(row); console.log(JSON.stringify(row))
    }
  }
  await mkdir(path.dirname(output), { recursive: true })
  const clock = mode === 'runtime'
    ? { date: FIXED_NOW.toISOString(), timezoneId: 'Asia/Tokyo' }
    : { date: 'wall clock', timezoneId: 'browser default' }
  await writeFile(output, JSON.stringify({ label, mode, browserVersion, lighthouseVersion, clock, gzipLevel: 5, fixture: 'design-fixtures homeModeFixture + homeOpsFixture', note: 'Production assets over HTTP/1.1 with fixture API. Three cold contexts per runtime profile, HTTP cache disabled; Lighthouse uses fresh Chrome processes and simulated presets. Not a real Go API/DB benchmark.', results }, null, 2))
} finally {
  if (browser) await browser.close()
  server.closeAllConnections()
  server.close()
  await rm(temporary, { recursive: true, force: true })
}
