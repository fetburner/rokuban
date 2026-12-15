// グリッドの 2 段の取得で、残りの 18 時間が届くまでの帯と札を実ブラウザで確かめる判定。
//
// 残りの応答を保留し、帯・札・aria-busy を見る。札が画面の上端に留まること（sticky）は
// jsdom ではレイアウトが無いので測れない。境目をまたぐ番組が 1 回だけ描かれること、
// 残りの失敗から再試行で戻れることも見る。
//
//   pnpm build && pnpm preview --port 4173 --strictPort &
//   E2E_URL=http://localhost:4173 node e2e/run.mjs programs-grid-staged-fetch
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
const FIXED_NOW = new Date('2026-08-14T12:10:00+09:00')
const origin = new Date(FIXED_NOW)
origin.setUTCMinutes(0, 0, 0)
const tailStartISO = new Date(origin.getTime() + 6 * HOUR).toISOString()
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

const program = (programId, startMs, durationMs, name) => ({
  programId,
  networkId: service.networkId,
  serviceId: service.serviceId,
  eventId: programId,
  startAt: iso(startMs),
  endAt: iso(startMs + durationMs),
  durationMs,
  name,
  description: '',
  genres: [7],
  isFree: true,
})

// 毎時 30 分に始まる 1 時間番組。5 番目（17:30〜18:30）が 2 段の境目（18:00）をまたぐ。
const programs = [
  program(134100, origin.getTime(), 30 * 60_000, '先頭の番組'),
  ...Array.from({ length: 23 }, (_, index) =>
    program(134000 + index, origin.getTime() + index * HOUR + 30 * 60_000, HOUR, `番組 ${index}`),
  ),
]
const boundaryProgram = programs.find((item) => item.programId === 134005)
const tailProgram = programs.find((item) => item.programId === 134010)

await validateFixturesOrExit(
  [
    ['service', ListServicesResponseItem, service],
    ...programs.map((item) => [`program ${item.programId}`, ListProgramsResponseItem, item]),
  ],
  ng,
)
await verifyBundleMatchesOrExit(BASE, ng)

const browser = await launchBrowser()
const page = await browser.newPage({
  viewport: { width: 1280, height: 900 },
  locale: 'ja-JP',
  timezoneId: 'Asia/Tokyo',
})

let holdTail = true
let releaseTail
let failTail = false
let tailRequests = 0

async function apiHandler({ path, url, json, route }) {
  if (path === '/api/sites') return json([SITE])
  if (path === '/api/capabilities') return json({ live: false, cmDetect: false })
  if (path === '/api/breakers') return json([])
  if (path === '/api/events') return sseKeepAlive(route)
  if (path === '/api/reservations') return json([])
  if (path === '/api/encode-profiles') return json([])
  if (path === '/api/capacity/overages') return json([])
  if (path === `/api/sites/${SITE}/services`) return json([service])
  if (path === `/api/sites/${SITE}/programs`) {
    if (url.searchParams.get('start') === tailStartISO) {
      tailRequests++
      if (holdTail) {
        holdTail = false
        await new Promise((resolve) => { releaseTail = resolve })
      }
      if (failTail) {
        return route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'staged fetch e2e' }),
        })
      }
    }
    const start = Date.parse(url.searchParams.get('start') ?? '')
    const end = Date.parse(url.searchParams.get('end') ?? '')
    return json(programs.filter((item) => Date.parse(item.endAt) > start && Date.parse(item.startAt) < end))
  }
  if (path === '/api/programs/search') return json([])
  if (/\/overlaps$/.test(path)) return json({ count: 0, reservations: [] })
  return json([])
}

const cellSelector = (programId) => `[data-testid="program-grid-cell"][data-program-id="${programId}"]`

await page.clock.install({ time: FIXED_NOW })
await installApiStubs(page, apiHandler)
await page.goto(`${BASE}/programs?view=grid`, { waitUntil: 'domcontentloaded' })

const grid = page.getByTestId('program-grid')
const band = page.getByTestId('program-grid-unloaded-band')
const status = page.getByTestId('program-grid-unloaded-status')
await grid.waitFor({ timeout: 15000 }).catch(() => ng.push('先頭の 6 時間でグリッドが描かれない'))
await band.waitFor({ timeout: 10000 }).catch(() => ng.push('残りの保留中に未取得の帯が出ない'))

if ((await grid.count()) > 0 && (await band.count()) > 0) {
  const busy = await grid.getAttribute('aria-busy')
  if (busy !== 'true') ng.push(`残りの保留中に領域が busy にならない（${busy}）`)
  if ((await band.getAttribute('data-state')) !== 'loading') ng.push('保留中の帯が loading でない')
  const boundaryCells = await page.locator(cellSelector(boundaryProgram.programId)).count()
  if (boundaryCells !== 1) ng.push(`境目をまたぐ番組が先頭の応答で 1 回描かれない（${boundaryCells}）`)

  // 帯の中ほどまでスクロールしても、札は画面の上端（ヘッダの下）に見えている。
  const bandTop = await band.evaluate((element) => Number.parseFloat(element.style.top))
  await grid.evaluate((element, top) => { element.scrollTop = top + 600 }, bandTop)
  const placement = await page.evaluate(() => {
    const gridElement = document.querySelector('[data-testid="program-grid"]')
    const pill = document.querySelector('[data-testid="program-grid-unloaded-status"]')
    if (!gridElement || !pill) return null
    const gridRect = gridElement.getBoundingClientRect()
    const pillRect = pill.getBoundingClientRect()
    return {
      scrollTop: gridElement.scrollTop,
      offsetTop: pillRect.top - gridRect.top,
      inside: pillRect.top >= gridRect.top && pillRect.bottom <= gridRect.bottom,
      text: pill.textContent?.trim() ?? '',
    }
  })
  log(`帯の中ほど: ${JSON.stringify(placement)} / 帯の上端=${bandTop}px`)
  if (!placement?.inside) ng.push('帯の中ほどまでスクロールすると札が画面から外れる')
  // ヘッダ（36px）の下、8px の余白の位置に留まる。
  if (placement && Math.abs(placement.offsetTop - 44) > 2) {
    ng.push(`札が画面の上端に留まらない（グリッド上端から ${placement.offsetTop}px）`)
  }
  if (placement?.text !== '読み込み中') ng.push(`札の文言が違う（${placement?.text}）`)

  releaseTail?.()
  await band.waitFor({ state: 'detached', timeout: 10000 }).catch(() => ng.push('残りが届いても帯が消えない'))
  const busyAfter = await grid.getAttribute('aria-busy')
  if (busyAfter !== null) ng.push(`残りが届いても領域が busy のまま（${busyAfter}）`)
  await page.locator(cellSelector(tailProgram.programId)).waitFor({ timeout: 10000 }).catch(() => {
    ng.push('残りの番組が描かれない')
  })
  // 境目の番組は帯の上端の近くにある。中ほどまで下げたままだと仮想化で描かれないので、上端へ戻してから数える。
  await grid.evaluate((element, top) => { element.scrollTop = Math.max(0, top - 300) }, bandTop)
  await page.locator(cellSelector(boundaryProgram.programId)).first().waitFor({ timeout: 5000 }).catch(() => {})
  const boundaryAfter = await page.locator(cellSelector(boundaryProgram.programId)).count()
  if (boundaryAfter !== 1) ng.push(`境目をまたぐ番組が残りの応答の後に 1 回だけ描かれない（${boundaryAfter}）`)
  if (tailRequests !== 1) ng.push(`残りを ${tailRequests} 回取りに行った`)
}

// 残りの取得に失敗したら、再試行の札から取り直せる。
failTail = true
tailRequests = 0
await page.goto(`${BASE}/programs?view=grid`, { waitUntil: 'domcontentloaded' })
await grid.waitFor({ timeout: 15000 }).catch(() => ng.push('再読み込み後にグリッドが描かれない'))
// 既定の再試行（3 回）を終えてから失敗の帯になる。
await page.locator('[data-testid="program-grid-unloaded-band"][data-state="error"]')
  .waitFor({ timeout: 30000 })
  .catch(() => ng.push('残りの失敗で帯が error にならない'))
if ((await status.count()) > 0) {
  const text = (await status.textContent())?.trim() ?? ''
  if (!text.startsWith('取得できませんでした')) ng.push(`失敗の札の文言が違う（${text}）`)
  if ((await page.locator(cellSelector(programs[0].programId)).count()) !== 1) {
    ng.push('残りの失敗で先頭の番組まで消えた')
  }
  failTail = false
  await status.getByRole('button', { name: '再試行' }).click()
  await band.waitFor({ state: 'detached', timeout: 10000 }).catch(() => ng.push('再試行しても帯が消えない'))
}

await finish(ng, browser)
