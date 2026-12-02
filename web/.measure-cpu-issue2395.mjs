import { chromium } from 'playwright'
import { createServer } from 'node:http'
import { readFileSync, statSync } from 'node:fs'
import { extname, resolve } from 'node:path'

const trials = 5
const ports = { before: 44317, after: 46791 }
const webDir = resolve('.')
const mimeTypes = { '.css': 'text/css', '.html': 'text/html', '.ico': 'image/x-icon', '.js': 'text/javascript', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml', '.webp': 'image/webp', '.woff2': 'font/woff2' }
async function startStaticServer(mode) {
  const root = resolve(webDir, `.measure-dist-${mode}`)
  const server = createServer((request, response) => {
    const pathname = decodeURIComponent(new URL(request.url, 'http://localhost').pathname)
    const requested = resolve(root, `.${pathname}`)
    const file = requested.startsWith(`${root}/`) ? requested : resolve(root, 'index.html')
    const path = statSync(file, { throwIfNoEntry: false })?.isFile() ? file : resolve(root, 'index.html')
    response.setHeader('content-type', mimeTypes[extname(path)] ?? 'application/octet-stream')
    response.end(readFileSync(path))
  })
  await new Promise((resolveListen) => server.listen(ports[mode], '127.0.0.1', resolveListen))
  return server
}
const servers = await Promise.all(['before', 'after'].map(startStaticServer))
const browser = await chromium.launch({
  executablePath: '/workspace/scratch/b138f2550549/browser-158/chromium',
  headless: true,
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
})

function median(values) {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)]
}

function metricsByName(entries) {
  return Object.fromEntries(entries.map(({ name, value }) => [name, value]))
}

const runs = []
for (let index = 0; index < trials; index += 1) {
  const order = index % 2 === 0 ? ['before', 'after'] : ['after', 'before']
  for (const mode of order) {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 900 },
      deviceScaleFactor: 1,
      colorScheme: 'light',
      reducedMotion: 'reduce',
    })
    const page = await context.newPage()
    const pageErrors = []
    page.on('pageerror', (error) => pageErrors.push(error.message))
    await page.route('**/api/**', async (route) => {
      const path = new URL(route.request().url()).pathname
      if (path === '/api/events') {
        await route.fulfill({
          status: 200,
          headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' },
          body: 'retry: 100000\n\nevent: ready\ndata: {}\n\n',
        })
        return
      }
      const body = path === '/api/capabilities' ? { live: false, cmDetect: false } : []
      await route.fulfill({
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
    })

    const cdp = await context.newCDPSession(page)
    await cdp.send('Performance.enable')
    await cdp.send('Network.enable')
    await cdp.send('Network.setCacheDisabled', { cacheDisabled: true })
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 })
    const beforeMetrics = metricsByName((await cdp.send('Performance.getMetrics')).metrics)
    const startedAt = performance.now()
    await page.goto(`http://127.0.0.1:${ports[mode]}/`, { waitUntil: 'load', timeout: 15_000 })
    await page.locator('h1').waitFor({ timeout: 10_000 })
    await page.waitForTimeout(1_000)
    const elapsedMs = performance.now() - startedAt
    const afterMetrics = metricsByName((await cdp.send('Performance.getMetrics')).metrics)
    const resources = await page.evaluate(() =>
      performance.getEntriesByType('resource')
        .filter((entry) => entry.name.endsWith('.js'))
        .map((entry) => ({
          name: new URL(entry.name).pathname,
          transferSize: entry.transferSize,
          encodedBodySize: entry.encodedBodySize,
          decodedBodySize: entry.decodedBodySize,
        })),
    )
    runs.push({
      mode,
      trial: index + 1,
      chromiumVersion: await browser.version(),
      viewport: '1280x900@1x',
      cpuThrottlingRate: 1,
      elapsedMs,
      scriptDurationSeconds: afterMetrics.ScriptDuration - beforeMetrics.ScriptDuration,
      taskDurationSeconds: afterMetrics.TaskDuration - beforeMetrics.TaskDuration,
      loadedHeading: await page.locator('h1').innerText(),
      javascriptResources: resources,
      pageErrors,
    })
    await context.close()
  }
}
await browser.close()
await Promise.all(servers.map((server) => new Promise((resolveClose) => server.close(resolveClose))))

const summary = Object.fromEntries(['before', 'after'].map((mode) => {
  const group = runs.filter((run) => run.mode === mode)
  const scriptDurations = group.map((run) => run.scriptDurationSeconds)
  const taskDurations = group.map((run) => run.taskDurationSeconds)
  return [mode, {
    trials: group.length,
    scriptDurationMedianSeconds: median(scriptDurations),
    scriptDurationMinSeconds: Math.min(...scriptDurations),
    scriptDurationMaxSeconds: Math.max(...scriptDurations),
    taskDurationMedianSeconds: median(taskDurations),
    taskDurationMinSeconds: Math.min(...taskDurations),
    taskDurationMaxSeconds: Math.max(...taskDurations),
  }]
}))

process.stdout.write(`${JSON.stringify({
  browser: '/workspace/scratch/b138f2550549/browser-158/chromium',
  headless: true,
  cacheDisabled: true,
  apiFixture: 'all JSON endpoints return HTTP 200; capabilities are live=false/cmDetect=false; SSE returns one ready event',
  measurementWindow: 'navigation start through 1 second after the home h1 appears',
  cpuMetric: 'CDP Performance.getMetrics deltas for ScriptDuration and TaskDuration',
  summary,
  runs,
}, null, 2)}\n`)
