// キャッシュ済みの番組表グリッドへ「戻る」で戻ったとき、`at` の時刻が画面内に来る判定。
//
// 番組がキャッシュにあると、ページヘッダーとグリッドが同じ commit でマウントされる。グリッドの
// 初期スクロールは layout effect で当たるが、そのときヘッダーの高さの変数（`--page-header-height`）は
// まだ書かれておらず、グリッドはヘッダーの分だけ高い。軸の末尾近くの `at` は小さい上限で切られ、
// 後で高さが直っても戻らなかった。jsdom はレイアウトを計算しないので、実 Chromium で測る。
//
//   pnpm build && pnpm preview --port 4173 --strictPort &
//   E2E_URL=http://localhost:4173 node e2e/run.mjs programs-grid-back-scroll
import { ListProgramsResponseItem, ListServicesResponseItem } from '../src/api/zod.ts'
import {
  finish,
  installApiStubs,
  launchBrowser,
  log,
  sseKeepAlive,
  validateFixturesOrExit,
  verifyBundleMatchesOrExit,
} from './lib.mjs'

const BASE = process.env.E2E_URL ?? 'http://localhost:4173'
const SITE = 'default'
const HOUR = 3_600_000
const FIXED_NOW = new Date('2026-08-14T12:30:00+09:00')
// 翌日の 23:04。軸（翌日の 0 時から 24 時間）の末尾近く。
const AT = new Date('2026-08-15T23:04:00+09:00')
const LAST_HOUR_START = new Date('2026-08-15T23:00:00+09:00').getTime()
const iso = (ms) => new Date(ms).toISOString()
const ng = []

const service = {
  id: 3273601024,
  networkId: 32736,
  serviceId: 1024,
  name: 'NHK総合',
  channelType: 'GR',
  channel: '27',
  remoteControlKeyId: 1,
  hasLogoData: false,
  hasPrograms: true,
}

/** programsFor は [start, end) に重なる 1 時間ずつの番組を返す。programId は開始時刻から決める。 */
function programsFor(startMs, endMs) {
  const out = []
  for (let t = Math.floor(startMs / HOUR) * HOUR; t < endMs; t += HOUR) {
    const programId = t / HOUR
    out.push({
      programId,
      networkId: service.networkId,
      serviceId: service.serviceId,
      eventId: programId % 65536,
      startAt: iso(t),
      endAt: iso(t + HOUR),
      durationMs: HOUR,
      name: `番組 ${new Date(t).toISOString()}`,
      description: '',
      genres: [7],
      isFree: true,
    })
  }
  return out
}

const lastProgramId = LAST_HOUR_START / HOUR

await validateFixturesOrExit(
  [
    ['service', ListServicesResponseItem, service],
    ...programsFor(LAST_HOUR_START - 2 * HOUR, LAST_HOUR_START + HOUR).map((item) => [
      `program ${item.programId}`,
      ListProgramsResponseItem,
      item,
    ]),
  ],
  ng,
)
await verifyBundleMatchesOrExit(BASE, ng)

async function apiHandler({ path, url, json, route }) {
  if (path === '/api/sites') return json([SITE])
  if (path === '/api/capabilities') return json({ live: false, cmDetect: false })
  if (path === '/api/breakers') return json([])
  if (path === '/api/events') return sseKeepAlive(route)
  if (path === '/api/reservations') return json([])
  if (path === '/api/capacity/overages') return json([])
  if (path === `/api/sites/${SITE}/services`) return json([service])
  if (path === `/api/sites/${SITE}/programs`) {
    return json(programsFor(Date.parse(url.searchParams.get('start') ?? ''), Date.parse(url.searchParams.get('end') ?? '')))
  }
  if (/\/overlaps$/.test(path)) return json({ count: 0, reservations: [] })
  return json([])
}

const browser = await launchBrowser()
const page = await browser.newPage({
  viewport: { width: 1440, height: 900 },
  locale: 'ja-JP',
  timezoneId: 'Asia/Tokyo',
})
await page.clock.install({ time: FIXED_NOW })
await installApiStubs(page, apiHandler)

const grid = page.getByTestId('program-grid')
const lastCell = page.locator(`[data-testid="program-grid-cell"][data-program-id="${lastProgramId}"]`)

/** settle は 2 フレーム待つ。ResizeObserver の通知とその後の描画を済ませる。 */
const settle = () => page.evaluate(() => new Promise((resolve) => {
  requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
}))

/** readPosition は scrollTop と、23 時の番組のセルの上端が、グリッドの見える範囲の中にあるかを返す。 */
const readPosition = () => page.evaluate((programId) => {
  const gridElement = document.querySelector('[data-testid="program-grid"]')
  const cell = document.querySelector(`[data-testid="program-grid-cell"][data-program-id="${programId}"]`)
  if (!gridElement || !cell) return null
  const gridRect = gridElement.getBoundingClientRect()
  const cellRect = cell.getBoundingClientRect()
  return {
    scrollTop: gridElement.scrollTop,
    maxScrollTop: gridElement.scrollHeight - gridElement.clientHeight,
    cellTop: Math.round(cellRect.top - gridRect.top),
    gridHeight: Math.round(gridRect.height),
    gridBottomInViewport: Math.round(gridRect.bottom),
    viewportHeight: window.innerHeight,
  }
}, lastProgramId)

const check = (label, position) => {
  log(`${label}: ${JSON.stringify(position)}`)
  if (!position) {
    ng.push(`${label}: グリッドか 23 時の番組のセルが描画されない`)
    return
  }
  // セルの上端がグリッドの見える範囲（固定の局名ヘッダーの下から下端まで）に入っていれば、23:04 は画面内にある。
  if (position.cellTop < 40 || position.cellTop > position.gridHeight - 40) {
    ng.push(`${label}: 23 時の番組が画面外（セルの上端 ${position.cellTop}px、グリッドの高さ ${position.gridHeight}px）`)
  }
  if (position.gridBottomInViewport > position.viewportHeight + 1) {
    ng.push(`${label}: グリッドの下端が画面の下にはみ出している（${position.gridBottomInViewport}px）`)
  }
}

await page.goto(`${BASE}/programs?view=grid&at=${AT.getTime()}`, { waitUntil: 'domcontentloaded' })
await grid.waitFor({ timeout: 15000 }).catch(() => ng.push('初回: グリッドが描画されない'))
await lastCell.waitFor({ timeout: 10000 }).catch(() => ng.push('初回: 23 時の番組のセルが描画されない'))
await settle()
const first = await readPosition()
check('初回', first)

// 別の画面へ SPA で移り、「戻る」でキャッシュ済みのグリッドへ戻る。
await page.locator('nav a[href="/reservations"]').first().click()
await page.waitForURL((url) => url.pathname === '/reservations', { timeout: 10000 }).catch(() => {
  ng.push('予約一覧へ移れない')
})
await page.goBack()
await page.waitForURL((url) => url.pathname === '/programs', { timeout: 10000 }).catch(() => {
  ng.push('「戻る」で番組表へ戻れない')
})
await grid.waitFor({ timeout: 15000 }).catch(() => ng.push('戻った後: グリッドが描画されない'))
await lastCell.waitFor({ timeout: 10000 }).catch(() => ng.push('戻った後: 23 時の番組のセルが描画されない'))
await settle()
const back = await readPosition()
check('戻った後', back)
if (first && back && Math.abs(first.scrollTop - back.scrollTop) > 1) {
  ng.push(`戻った後の scrollTop が初回と違う（${first.scrollTop}px → ${back.scrollTop}px）`)
}

await finish(ng, browser)
