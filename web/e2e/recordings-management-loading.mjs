// 録画一覧の管理情報の応答を順に返し、既に表示された録画が押し下がらないかを見る。
// スロットルや CLS 値でなく、実ブラウザの位置を応答前後で比較する。
import { GetEncodeQueueResponse, GetStorageResponseItem, ListRecordingsResponseItem } from '../src/api/zod.ts'
import {
  finish, installApiStubs, launchBrowser, log, recordingMedia, sseKeepAlive,
  validateFixturesOrExit, verifyBundleMatchesOrExit,
} from './lib.mjs'

const BASE = process.env.E2E_URL ?? 'http://localhost:40773'
const ng = []
const recording = {
  id: 1, site: 'default', source: 'manual', serviceName: '放送局 1',
  channelType: 'GR', channel: '27', networkId: 32678, serviceId: 5168, eventId: 1,
  title: '録画一覧のレイアウト判定', startAt: '2026-12-04T03:00:00Z',
  durationMs: 1_800_000, status: 'finished', keepOriginal: 'always',
  media: recordingMedia(1, []), hlsPlayback: [], cmDetection: { state: 'disabled' },
  createdAt: '2026-12-04T03:30:00Z',
}
const queue = { queued: 0, running: 0, awaitingReview: 1 }
const storage = {
  store: 'default', root: 'media', path: '/media',
  totalBytes: 1_000_000_000_000, usedBytes: 300_000_000_000, availableBytes: 700_000_000_000,
  observedAt: '2026-12-04T04:00:00Z',
}
await validateFixturesOrExit([
  ['recording', ListRecordingsResponseItem, recording],
  ['encode queue', GetEncodeQueueResponse, queue],
  ['storage root', GetStorageResponseItem, storage],
], ng)
await verifyBundleMatchesOrExit(BASE, ng)
const browser = await launchBrowser('chromium',
  process.env.E2E_CHROME_PATH ? { executablePath: process.env.E2E_CHROME_PATH } : undefined)

const endpoints = {
  rows: (url) => url.pathname === '/api/recordings' && url.searchParams.get('status') !== 'finished',
  queue: (url) => url.pathname === '/api/encode-queue',
  storage: (url) => url.pathname === '/api/storage',
}

async function run({ width, coarse = width < 768, order, queueIn = true, storageIn = true, storageError = false }) {
  const control = Object.fromEntries(Object.keys(endpoints).map((name) => [name, Promise.withResolvers()]))
  const label = [width, coarse ? 'touch' : 'mouse', order.join('→'), queueIn ? 'queue' : 'queue error',
    storageIn ? 'storage' : storageError ? 'storage error' : 'no observation'].join(' / ')
  const expectedHeight = coarse ? (width < 640 ? 45 : 53) : (width < 640 ? 27 : 39)
  const context = await browser.newContext({
    viewport: { width, height: 823 }, isMobile: coarse, hasTouch: coarse,
    locale: 'ja-JP', timezoneId: 'Asia/Tokyo',
  })
  const page = await context.newPage()
  await page.clock.setFixedTime(new Date('2026-12-04T04:05:00Z'))
  page.setDefaultTimeout(10_000)
  page.on('pageerror', (error) => ng.push(`${label}: pageerror ${error.message}`))
  await installApiStubs(page, async ({ path, url, json, route }) => {
    if (path === '/api/events') return sseKeepAlive(route)
    if (path === '/api/sites') return json(['default'])
    if (path === '/api/capabilities') return json({ live: true, cmDetect: false })
    for (const [part, matches] of Object.entries(endpoints)) {
      if (!matches(url)) continue
      const result = await control[part].promise
      return result === null
        ? route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"test unavailable"}' })
        : json(result)
    }
    if (path.startsWith('/api/media/')) return route.fulfill({ status: 404 })
    return json([])
  })
  try {
    const requested = Promise.all(Object.values(endpoints).map((match) =>
      page.waitForRequest((r) => match(new URL(r.url()))),
    ))
    await page.goto(BASE + '/recordings', { waitUntil: 'domcontentloaded' })
    const content = page.getByTestId('page-content')
    await content.waitFor()
    await requested
    await page.evaluate(() => document.fonts.ready)
    const rowLink = page.getByRole('link', { name: recording.title, exact: true })
    const queueGroup = page.getByRole('group', { name: 'エンコード待機列' })
    const summary = page.getByTestId('recordings-management-summary')
    const capacity = summary.getByText('空き', { exact: false }).first()
    const states = []
    async function snap(label) {
      const c = await content.boundingBox()
      const m = await summary.boundingBox()
      const row = await rowLink.isVisible() ? await rowLink.boundingBox() : null
      const state = { label, contentY: c.y, rowY: row?.y, height: m?.height ?? 0 }
      states.push(state)
      return state
    }
    const pending = await snap('pending')
    if (Math.abs(pending.height - expectedHeight) > 1) ng.push(`${label}: 初回要求中に 1 行ぶんを確保できない`)
    if (await summary.locator('button, a, summary, [tabindex]').count() > 0) {
      ng.push(`${label}: 初回要求中に操作できないはずの要素がある`)
    }
    let before
    let queueMounted = false
    let storageMounted = false
    for (const part of order) {
      if (part === 'rows') {
        control.rows.resolve([recording])
        // 管理情報を待たず、録画の詳細リンクは既に見えていること。
        await rowLink.waitFor()
        before = await snap(part)
      } else if (part === 'queue') {
        const done = page.waitForResponse((r) => endpoints.queue(new URL(r.url())))
        control.queue.resolve(queueIn ? queue : null)
        await done
        if (queueIn) {
          await queueGroup.getByRole('button', { name: '確認待ち 1件' }).waitFor()
          queueMounted = true
        }
      } else {
        const done = page.waitForResponse((r) => endpoints.storage(new URL(r.url())))
        control.storage.resolve(storageIn ? [storage] : storageError ? null : [])
        await done
        if (storageIn) {
          await capacity.waitFor()
          storageMounted = true
        }
      }
      if (part === 'rows') continue
      const final = part === order.at(-1)
      if (final && !queueMounted && !storageMounted) await summary.waitFor({ state: 'hidden' })
      await page.evaluate(() => document.fonts.ready)
      const after = await snap(part)
      // 先に解決した管理情報は即座に見える。両方無いと確定したときだけ帯を畳む。
      if ((!final || queueMounted || storageMounted)
        && (after.rowY === undefined || before.rowY === undefined
          || Math.abs(after.contentY - before.contentY) > 1 || Math.abs(after.rowY - before.rowY) > 1)) {
        ng.push(`${label}: ${part} の応答で表示中の録画が移動した (${before.rowY}px → ${after.rowY}px)`)
      }
      if (final && !queueMounted && !storageMounted && after.height !== 0) {
        ng.push(`${label}: 観測なし・失敗を返した後も空の管理情報行がある`)
      }
    }
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth)
    if (overflow) ng.push(`${label}: ページが横にあふれる`)
    log(`  ${label}: ${JSON.stringify(states)}`)
  } finally {
    await context.close()
  }
}

for (const width of [360, 390, 412, 640, 1350]) {
  for (const order of [['rows', 'queue', 'storage'], ['rows', 'storage', 'queue']]) {
    await run({ width, order })
  }
}
await run({ width: 412, coarse: false, order: ['rows', 'queue', 'storage'] })
for (const [queueIn, storageIn, storageError] of [[true, false], [false, true], [false, false], [false, false, true]]) {
  await run({ width: 412, order: ['rows', 'queue', 'storage'], queueIn, storageIn, storageError })
}

// 片方だけ欠けると、帯の中身はチップの行か残容量の行の片方になる。マウス操作では残容量の行が
// チップの行より低いので、帯の min-h が常に効いていないと録画行が上がる（412px で 2px、1350px で 6px）。
for (const width of [412, 1350]) {
  for (const [queueIn, storageIn] of [[true, false], [false, true]]) {
    await run({ width, coarse: false, order: ['rows', 'queue', 'storage'], queueIn, storageIn })
  }
}

await finish(ng, browser)
