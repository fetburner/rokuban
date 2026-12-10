// Reservation paging keeps global filters and capacity bounds while rich rows load
// incrementally, and restarts stale cursor chains after HTTP, SSE, and reconnect changes.
//
//   cd web && pnpm build && pnpm preview --port 4173 --strictPort &
//   E2E_URL=http://localhost:4173 node e2e/run.mjs reservation-pages
import assert from 'node:assert/strict'

import {
  ListCapacityOveragesResponseItem,
  ListReservationPagesResponse,
  ListReservationsResponseItem,
} from '../src/api/zod.ts'
import {
  finish,
  launchBrowser,
  log,
  validateFixturesOrExit,
  verifyBundleMatchesOrExit,
} from './lib.mjs'

const URL_BASE = process.env.E2E_URL ?? 'http://localhost:40773'
const start = Date.parse('2026-10-02T00:00:00+09:00')
const stamp = new Date(start).toISOString()
const reservations = Array.from({ length: 201 }, (_, index) => ({
  site: 'default',
  programId: 10_000 + index,
  source: 'rule',
  ruleId: index === 200 ? 7 : 8,
  state: 'active',
  title: index === 200 ? 'ページ外の要確認' : `予約 ${index}`,
  serviceName: '試験チャンネル',
  channelType: 'GR',
  startAt: new Date(start + index * 3_600_000).toISOString(),
  durationMs: 30 * 60_000,
  createdAt: stamp,
  updatedAt: stamp,
  series: null,
  skip: false,
}))
const capacityWindowEnd = new Date(Date.parse(reservations.at(-1).startAt) + 30 * 60_000).toISOString()
const overage = {
  site: 'default',
  startAt: reservations.at(-1).startAt,
  endAt: capacityWindowEnd,
  shortfall: 1,
  jammedTypes: ['GR'],
}
const firstPage = {
  items: reservations.slice(0, 200),
  nextCursor: 'cursor-1',
  summary: {
    members: reservations.map(({ site, programId, source, ruleId, state, title, serviceName, startAt, durationMs, skip, series }) => ({
      site, programId, source, ruleId, state, title, serviceName, startAt, durationMs, skip, series,
    })),
    totalCount: reservations.length,
    seriesClassified: false,
    capacityWindowStart: reservations[0].startAt,
    capacityWindowEnd,
  },
}

const ng = []
log(`URL: ${URL_BASE}`)
await validateFixturesOrExit([
  ['reservations[0]', ListReservationsResponseItem, reservations[0]],
  ['overage', ListCapacityOveragesResponseItem, overage],
  ['first reservation page', ListReservationPagesResponse, firstPage],
], ng)
await verifyBundleMatchesOrExit(URL_BASE, ng)

let browser
try {
  browser = await launchBrowser()
  const context = await browser.newContext({ locale: 'ja-JP', timezoneId: 'Asia/Tokyo' })
  const page = await context.newPage()
  let initialFetches = 0
  let returnStale = true
  let sawFullCapacityWindow = false

  await page.addInitScript(() => {
    localStorage.setItem('rokuban:reservations:group', 'time')
    window.EventSource = class extends EventTarget {
      constructor() {
        super()
        window.reviewEventSource = this
        setTimeout(() => this.dispatchEvent(new Event('open')), 0)
      }
      close() {}
    }
  })
  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url())
    if (url.pathname === '/api/reservations/pages') {
      if (url.searchParams.has('cursor')) {
        if (returnStale) {
          returnStale = false
          return route.fulfill({ status: 409, json: { error: 'stale' } })
        }
        return route.fulfill({ json: { items: [reservations[200]] } })
      }
      initialFetches += 1
      return route.fulfill({ json: { ...firstPage, nextCursor: `cursor-${initialFetches}` } })
    }
    if (url.pathname === '/api/capacity/overages') {
      sawFullCapacityWindow ||= url.searchParams.get('end') === capacityWindowEnd
      return route.fulfill({ json: [overage] })
    }
    if (url.pathname === '/api/sites') return route.fulfill({ json: ['default'] })
    if (url.pathname === '/api/capabilities') return route.fulfill({ json: { live: false, cmDetect: false } })
    if (url.pathname === '/api/sites/default/programs/10200/reservation') {
      return route.fulfill({ json: reservations[200] })
    }
    if (url.pathname.endsWith('/overlaps')) return route.fulfill({ json: { count: 0, reservations: [] } })
    return route.fulfill({ json: [] })
  })

  await page.goto(`${URL_BASE}/reservations?only=attention&ruleId=7`, { waitUntil: 'domcontentloaded' })
  const attention = page.getByRole('button', { name: '要確認（1）' })
  const loadMore = page.getByRole('button', { name: /さらに読み込む.*200/ })
  await attention.waitFor()
  assert.equal(sawFullCapacityWindow, true, 'capacity query covers the full reservation horizon')
  await loadMore.waitFor()
  assert.equal(await page.getByRole('link', { name: /ページ外の要確認/ }).count(), 0)

  // The first continuation goes stale once. The page must discard it and refetch page one.
  await loadMore.click()
  await page.waitForFunction(() => window.reviewEventSource !== undefined)
  await waitForCount(() => initialFetches, 2)
  assert.equal(initialFetches, 2, '409 restarts the cursor chain automatically')

  await loadMore.click()
  const currentRow = page.getByRole('link', { name: /ページ外の要確認/ })
  await currentRow.waitFor()
  assert.equal(await currentRow.count(), 1)
  await currentRow.click()
  await page.waitForURL(`**/reservations/default/${reservations[200].programId}`)
  await page.goBack()
  await currentRow.waitFor()
  assert.equal(await currentRow.count(), 1, 'browser back restores the accumulated pages without duplicate rows')
  await page.goForward()
  await page.waitForURL(`**/reservations/default/${reservations[200].programId}`)
  await page.goBack()
  await currentRow.waitFor()
  assert.equal(await currentRow.count(), 1, 'back after forward restores the same collection')

  // A reservations notification resets the collection and loads the changed global member again.
  reservations[200].title = '更新後の要確認'
  firstPage.summary.members[200].title = reservations[200].title
  const beforeReservationEvent = initialFetches
  await page.evaluate(() => window.reviewEventSource.dispatchEvent(new Event('reservations')))
  await waitForCount(() => initialFetches, beforeReservationEvent + 1)
  await loadMore.waitFor()
  assert.equal(await currentRow.count(), 0, 'SSE removes the previous cursor page')
  await loadMore.click()
  const updatedRow = page.getByRole('link', { name: /更新後の要確認/ })
  await updatedRow.waitFor()
  assert.equal(await updatedRow.count(), 1)

  // Reconnect resets pages too, even when no topic was observed during the disconnect.
  const beforeReconnect = initialFetches
  await page.evaluate(() => {
    window.reviewEventSource.dispatchEvent(new Event('error'))
    window.reviewEventSource.dispatchEvent(new Event('open'))
  })
  await waitForCount(() => initialFetches, beforeReconnect + 1)
  await loadMore.waitFor()
  assert.equal(await updatedRow.count(), 0, 'reconnect removes the previous cursor page')
  await loadMore.click()
  await updatedRow.waitFor()
  assert.equal(await updatedRow.count(), 1)
  log('PASS: whole-horizon capacity, row 201, stale restart, browser back, SSE, reconnect')
  await context.close()
} catch (error) {
  ng.push(String(error?.stack ?? error))
} finally {
  await browser?.close()
}

await finish(ng)

async function waitForCount(read, expected) {
  const deadline = Date.now() + 10_000
  while (read() < expected && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  assert.ok(read() >= expected, `expected at least ${expected} requests, got ${read()}`)
}
