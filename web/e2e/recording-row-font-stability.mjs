// Hold the Noto requests for the six-row mobile recordings fixture, then release them to
// verify a fallback-to-Noto-like width change does not grow the target metadata row. The
// initial 412px state is narrowed deterministically because some CI hosts' fallback CJK
// fonts happen to match Noto's wrapping and would otherwise make a natural swap vacuous.
// The source/title/status data match the performance seed; the representative six items wrap
// to two lines at 412px. Narrower screens are allowed to use more lines, with no clipping.
//
//   cd web && corepack pnpm build
//   corepack pnpm preview --port 4173 --strictPort &
//   E2E_URL=http://localhost:4173 node e2e/run.mjs recording-row-font-stability
import { ListRecordingsResponseItem } from '../src/api/zod.ts'
import {
  finish,
  installApiStubs,
  launchBrowser,
  log,
  recordingMedia,
  sseKeepAlive,
  validateFixturesOrExit,
  verifyBundleMatchesOrExit,
} from './lib.mjs'

const BASE = process.env.E2E_URL ?? 'http://localhost:40773'
const ng = []
const SERIES = ['群青の港', '気象の窓', '瀬戸内紀行', '週末キッチン', '小さな鉄道', '銀河の旅']

function recording(id) {
  return {
    id,
    site: 'default',
    source: 'manual',
    serviceName: `放送局 ${id}`,
    channelType: 'GR',
    channel: String(id + 20),
    networkId: 32736,
    serviceId: 1024 + id,
    eventId: id,
    title: `${SERIES[id - 1]}春 第1話 「海辺の便り」`,
    startAt: new Date(Date.UTC(2026, 11, 4, 12, 0, 0) - id * 60_000).toISOString(),
    durationMs: 8_000,
    status: 'finished',
    keepOriginal: 'always',
    media: recordingMedia(id, []),
    hlsPlayback: [],
    cmDetection: { state: 'disabled' },
    createdAt: '2026-12-04T12:00:00Z',
  }
}

const recordings = SERIES.map((_, i) => recording(i + 1))
const target = recordings[5]
const apiHandler = async ({ path, json, route }) => {
  if (path === '/api/events') return sseKeepAlive(route)
  if (path === '/api/sites') return json(['default'])
  if (path === '/api/capabilities') return json({ live: true, cmDetect: false })
  if (path === '/api/recordings') return json(recordings)
  if (path === '/api/encode-queue') return json({ queued: 0, running: 0, awaitingReview: 0 })
  if (path === '/api/storage') return json([])
  if (/^\/api\/media\/recordings\/\d+\/thumbnail$/.test(path)) {
    return route.fulfill({ status: 200, contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="672" height="378"/>' })
  }
  return json([])
}

log(`URL: ${BASE}`)
await validateFixturesOrExit([['two-line mobile recording', ListRecordingsResponseItem, target]], ng)
await verifyBundleMatchesOrExit(BASE, ng)
const browser = await launchBrowser(
  'chromium',
  process.env.E2E_CHROME_PATH ? { executablePath: process.env.E2E_CHROME_PATH } : undefined,
)

for (const width of [412, 390, 360, 320]) {
  let releaseFonts
  const held = new Promise((resolve) => { releaseFonts = resolve })
  let heldNoto = 0
  const context = await browser.newContext({
    viewport: { width, height: 823 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true,
    locale: 'ja-JP', timezoneId: 'Asia/Tokyo',
  })
  const page = await context.newPage()
  page.on('pageerror', (error) => ng.push(`pageerror ${width}px: ${error.message}`))
  await installApiStubs(page, apiHandler)
  await page.route('**/*.woff2', async (route) => {
    if (route.request().url().includes('noto-sans-jp')) {
      heldNoto++
      await held
    }
    await route.continue()
  })
  await page.goto(`${BASE}/recordings`, { waitUntil: 'domcontentloaded' })
  const row = page.locator('main li').filter({ hasText: target.title }).locator('[data-testid="recording-row-metadata"]')
  await row.waitFor({ state: 'visible', timeout: 15_000 })
  await page.waitForFunction(() => document.fonts.status === 'loading', undefined, { timeout: 10_000 })
  if (width === 412) {
    // Deterministic pre-swap width to reproduce the measured one-line → two-line boundary.
    await row.evaluate((metadata) => { metadata.style.letterSpacing = '-5px' })
  }
  const before = await row.evaluate((metadata) => {
    const lines = new Set([...metadata.children].map((child) => Math.round(child.getBoundingClientRect().top)))
    return {
      metadataHeight: metadata.getBoundingClientRect().height,
      reservedHeight: Number.parseFloat(getComputedStyle(metadata).minHeight),
      lineHeight: Number.parseFloat(getComputedStyle(metadata).lineHeight),
      rowGap: Number.parseFloat(getComputedStyle(metadata).rowGap),
      rowHeight: metadata.closest('li')?.firstElementChild?.getBoundingClientRect().height,
      lines: lines.size,
    }
  })
  releaseFonts()
  await page.evaluate(() => document.fonts.ready)
  const notoLoaded = await page.evaluate(() => document.fonts.check('14px "Noto Sans JP Variable"', '銀河の旅'))
  if (width === 412) await row.evaluate((metadata) => metadata.style.removeProperty('letter-spacing'))
  const after = await row.evaluate((metadata) => {
    const lines = new Set([...metadata.children].map((child) => Math.round(child.getBoundingClientRect().top)))
    return {
      metadataHeight: metadata.getBoundingClientRect().height,
      reservedHeight: Number.parseFloat(getComputedStyle(metadata).minHeight),
      lineHeight: Number.parseFloat(getComputedStyle(metadata).lineHeight),
      rowGap: Number.parseFloat(getComputedStyle(metadata).rowGap),
      rowHeight: metadata.closest('li')?.firstElementChild?.getBoundingClientRect().height,
      lines: lines.size,
      contentHeight: metadata.scrollHeight,
      clipped: metadata.scrollHeight > metadata.getBoundingClientRect().height + 0.5,
    }
  })
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth)
  log(`  ${width}px: Noto held=${heldNoto}, fallback=${JSON.stringify(before)}, loaded=${JSON.stringify(after)}`)
  if (heldNoto === 0) ng.push(`${width}px: Noto Sans JP request was not held`)
  if (!notoLoaded) ng.push(`${width}px: Noto Sans JP did not load after release`)
  if (width === 412 && (before.lines !== 1 || after.lines !== 2)) {
    ng.push(`412px: fixture did not exercise one-line → two-line wrapping (${before.lines} → ${after.lines})`)
  }
  const expectedReserve = 2 * before.lineHeight + before.rowGap
  if (!Number.isFinite(before.reservedHeight) || before.reservedHeight + 0.5 < expectedReserve) {
    ng.push(`${width}px: two-line reservation is ${before.reservedHeight}px (expected at least ${expectedReserve}px)`)
  }
  if (width === 412 && (before.metadataHeight !== after.metadataHeight || before.rowHeight !== after.rowHeight)) {
    ng.push(`${width}px: font swap changed row geometry (${before.rowHeight}px → ${after.rowHeight}px)`)
  }
  if (after.clipped) ng.push(`${width}px: metadata content is clipped`)
  if (overflow) ng.push(`${width}px: document has horizontal overflow`)
  await context.close()
}

// The mobile-only reservation must not add blank height to desktop rows.
{
  const context = await browser.newContext({ viewport: { width: 1024, height: 823 }, locale: 'ja-JP', timezoneId: 'Asia/Tokyo' })
  const page = await context.newPage()
  await installApiStubs(page, apiHandler)
  await page.goto(`${BASE}/recordings`, { waitUntil: 'domcontentloaded' })
  const row = page.locator('main li').filter({ hasText: target.title }).locator('[data-testid="recording-row-metadata"]')
  await row.waitFor({ state: 'visible', timeout: 15_000 })
  const minHeight = await row.evaluate((metadata) => getComputedStyle(metadata).minHeight)
  log(`  1024px desktop: metadata min-height=${minHeight}`)
  if (minHeight !== '0px') ng.push(`1024px: mobile reservation leaked to desktop (${minHeight})`)
  await context.close()
}

// Card rows never receive the list-only reservation, even on a phone.
{
  const context = await browser.newContext({
    viewport: { width: 412, height: 823 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true,
    locale: 'ja-JP', timezoneId: 'Asia/Tokyo',
  })
  await context.addInitScript(() => localStorage.setItem('rokuban:recordings:view', 'card'))
  const page = await context.newPage()
  await installApiStubs(page, apiHandler)
  await page.goto(`${BASE}/recordings`, { waitUntil: 'domcontentloaded' })
  const row = page.locator('[data-testid="recording-card"]').filter({ hasText: target.title }).locator('[data-testid="recording-row-metadata"]')
  await row.waitFor({ state: 'visible', timeout: 15_000 })
  const minHeight = await row.evaluate((metadata) => getComputedStyle(metadata).minHeight)
  log(`  412px card: metadata min-height=${minHeight}`)
  if (minHeight !== '0px') ng.push(`412px: mobile reservation leaked to card row (${minHeight})`)
  await context.close()
}

await finish(ng, browser)
