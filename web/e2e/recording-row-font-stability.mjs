// Hold the Noto requests for the six-row mobile recordings fixture, then release them to
// verify that metadata wrapping from one line to two does not change the target row's height.
// The fallback CJK font differs by host, so a natural swap may not change the wrapping. The
// 412px pre-swap state is therefore narrowed with letter-spacing so that the one-line → two-line
// case always runs. The target row's metadata matches e2e/performance/seed.sql: manual source,
// unwatched, playable through an encoded asset, and no original size. Recording 1 adds drop
// badges so that its metadata reaches three lines at 320px and must grow past the reservation.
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
const MOBILE = {
  deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: 'ja-JP', timezoneId: 'Asia/Tokyo',
}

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
    media: recordingMedia(id, ['fixture-1080p']),
    encodedAssets: [{ profile: 'fixture-1080p', sizeBytes: 12_345_678 }],
    cmDetection: { state: 'disabled' },
    createdAt: '2026-12-04T12:00:00Z',
  }
}

const recordings = SERIES.map((_, i) => recording(i + 1))
const dense = recordings[0]
dense.dropSummary = { packets: 1_500_000, drops: 12, errors: 3, scrambled: 0 }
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

// Flex items are centred within their line, so children sharing a centre share a line even
// when a badge is taller than the surrounding text.
const measure = (metadata) => {
  const box = metadata.getBoundingClientRect()
  const style = getComputedStyle(metadata)
  const centres = [...metadata.children].map((child) => {
    const rect = child.getBoundingClientRect()
    return Math.round(rect.top + rect.height / 2)
  })
  return {
    metadataHeight: box.height,
    reservedHeight: Number.parseFloat(style.minHeight),
    lineHeight: Number.parseFloat(style.lineHeight),
    rowGap: Number.parseFloat(style.rowGap),
    rowHeight: metadata.closest('li')?.firstElementChild?.getBoundingClientRect().height,
    lines: new Set(centres).size,
    clipped: metadata.scrollHeight > box.height + 0.5,
  }
}

const metadataOf = (page, rowSelector, item) =>
  page.locator(rowSelector).filter({ hasText: item.title }).locator('[data-testid="recording-row-metadata"]')

async function newPage(context, label) {
  const page = await context.newPage()
  page.on('pageerror', (error) => ng.push(`pageerror ${label}: ${error.message}`))
  await installApiStubs(page, apiHandler)
  return page
}

log(`URL: ${BASE}`)
await validateFixturesOrExit([
  ['two-line mobile recording', ListRecordingsResponseItem, target],
  ['dense mobile recording', ListRecordingsResponseItem, dense],
], ng)
await verifyBundleMatchesOrExit(BASE, ng)
const browser = await launchBrowser(
  'chromium',
  process.env.E2E_CHROME_PATH ? { executablePath: process.env.E2E_CHROME_PATH } : undefined,
)

for (const width of [412, 390, 360, 320]) {
  let releaseFonts
  const held = new Promise((resolve) => { releaseFonts = resolve })
  let heldNoto = 0
  let notoHeld
  const notoIsHeld = new Promise((resolve) => { notoHeld = resolve })
  const context = await browser.newContext({ viewport: { width, height: 823 }, ...MOBILE })
  const page = await newPage(context, `${width}px`)
  await page.route('**/*.woff2', async (route) => {
    if (route.request().url().includes('noto-sans-jp')) {
      heldNoto++
      notoHeld()
      await held
    }
    await route.continue()
  })
  await page.goto(`${BASE}/recordings`, { waitUntil: 'domcontentloaded' })
  const row = metadataOf(page, 'main li', target)
  await row.waitFor({ state: 'visible', timeout: 15_000 })
  // Geist の読み込みではなく、Noto の woff2 を保留したことを待つ。
  await Promise.race([
    notoIsHeld,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`${width}px: Noto Sans JP request was not held within 10s`)), 10_000).unref()),
  ])
  if (width === 412) {
    // Deterministic pre-swap width to reproduce the one-line → two-line boundary.
    await row.evaluate((metadata) => { metadata.style.letterSpacing = '-5px' })
  }
  const before = await row.evaluate(measure)
  releaseFonts()
  await page.evaluate(() => document.fonts.ready)
  const notoLoaded = await page.evaluate(() => document.fonts.check('14px "Noto Sans JP Variable"', '銀河の旅'))
  if (width === 412) await row.evaluate((metadata) => metadata.style.removeProperty('letter-spacing'))
  const after = await row.evaluate(measure)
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
  if (width === 320) {
    const grown = await metadataOf(page, 'main li', dense).evaluate(measure)
    log(`  320px dense: ${JSON.stringify(grown)}`)
    if (grown.lines < 3 || !(grown.metadataHeight > grown.reservedHeight + 0.5)) {
      ng.push(`320px: dense metadata did not grow past the two-line reservation (${grown.lines} lines, ${grown.metadataHeight}px, reserved ${grown.reservedHeight}px)`)
    }
    if (grown.clipped) ng.push('320px: dense metadata content is clipped')
  }
  await context.close()
}

// The mobile-only reservation must not add blank height to desktop rows.
{
  const context = await browser.newContext({ viewport: { width: 1024, height: 823 }, locale: 'ja-JP', timezoneId: 'Asia/Tokyo' })
  const page = await newPage(context, '1024px desktop')
  await page.goto(`${BASE}/recordings`, { waitUntil: 'domcontentloaded' })
  const row = metadataOf(page, 'main li', target)
  await row.waitFor({ state: 'visible', timeout: 15_000 })
  const minHeight = await row.evaluate((metadata) => getComputedStyle(metadata).minHeight)
  log(`  1024px desktop: metadata min-height=${minHeight}`)
  if (minHeight !== '0px') ng.push(`1024px: mobile reservation leaked to desktop (${minHeight})`)
  await context.close()
}

// Card rows never receive the list-only reservation, even on a phone.
{
  const context = await browser.newContext({ viewport: { width: 412, height: 823 }, ...MOBILE })
  await context.addInitScript(() => localStorage.setItem('rokuban:recordings:view', 'card'))
  const page = await newPage(context, '412px card')
  await page.goto(`${BASE}/recordings`, { waitUntil: 'domcontentloaded' })
  const row = metadataOf(page, '[data-testid="recording-card"]', target)
  await row.waitFor({ state: 'visible', timeout: 15_000 })
  const minHeight = await row.evaluate((metadata) => getComputedStyle(metadata).minHeight)
  log(`  412px card: metadata min-height=${minHeight}`)
  if (minHeight !== '0px') ng.push(`412px: mobile reservation leaked to card row (${minHeight})`)
  await context.close()
}

await finish(ng, browser)
