// 予約画面の一覧を、本番ビルドの preview で開き、2,000 件の compact 応答を返したときの
// ブラウザ側の処理時間を測る（issue #2417。docs/data/reservation-list-benchmark.md）。
//
// 判定はしない。測るのは次の 2 つで、日付表示（grouping=time）とシリーズ表示（grouping=series）を別々に出す。
//   - JSON 解析: `Response.json()` を差し替え、本文を text() で読んだ後の `JSON.parse` だけの時間。
//   - 解析完了から描画まで: 解析が終わってから、行（日付表示）またはグループ（シリーズ表示）が
//     期待数そろい、その次の 2 フレームが描かれるまでの時間。
// 応答はモックで、サーバーの時間と転送は含まない。CPU スロットリングなしと 4 倍の 2 条件で各 N 回測る。
//
// E2E_ROUTE で、画面が取りに行く経路を切り替える。既定の compact は `GET /api/reservations/compact`
// （この変更の画面）、legacy は `GET /api/reservations`（2,000 件の Reservation 全項目。origin/main の画面）を
// モックする。legacy は origin/main を別に本番ビルドして preview で配り、その URL を E2E_URL に渡して測る。
//
// CI の判定（web/e2e/*.mjs）ではない。run.mjs は e2e 直下の .mjs だけを拾うので、このファイルは拾われない。
//
// 使い方（web/ で。本番ビルドを preview で配る）:
//   pnpm build && pnpm exec vite preview --port 4173 --strictPort &
//   E2E_URL=http://localhost:4173 node e2e/performance/reservations-compact-browser.mjs
//   E2E_ROUTE=legacy E2E_URL=http://localhost:4174 node e2e/performance/reservations-compact-browser.mjs
import { launchBrowser, log } from '../lib.mjs'

const URL_BASE = process.env.E2E_URL ?? 'http://localhost:4173'
const RUNS = Number(process.env.RUNS ?? 10)
const ROUTE = process.env.E2E_ROUTE ?? 'compact'
if (!['compact', 'legacy'].includes(ROUTE)) throw new Error(`E2E_ROUTE must be compact or legacy: ${ROUTE}`)
const ROUTE_PATH = ROUTE === 'legacy' ? '/api/reservations' : '/api/reservations/compact'
const COUNT = 2000
const GROUPING_KEY = 'rokuban:reservations:group'

/** buildFixture は 2,000 件の compact 応答を作る。series は 4 本に 1 本が null、残りは 141 種類に散らす。 */
function buildFixture() {
  const base = Date.UTC(2032, 0, 1, 0, 0, 0)
  const items = []
  for (let i = 0; i < COUNT; i++) {
    const series = i % 4 === 3 ? null : `シリーズ${String(i % 141).padStart(3, '0')}`
    items.push({
      site: 'default',
      programId: 100000 + i,
      source: i % 5 === 0 ? 'manual' : 'rule',
      ...(i % 5 === 0 ? {} : { ruleId: 1 + (i % 7) }),
      state: i % 50 === 0 ? 'detached' : 'active',
      title: `${series ?? '単発番組'} 第${i}回`,
      serviceName: `テスト局${i % 6}`,
      startAt: new Date(base + i * 11 * 60_000).toISOString(),
      durationMs: 1_800_000,
      skip: i % 40 === 0,
      series,
      // 以下は legacy（GET /api/reservations）だけが返す項目。
      channelType: 'GR',
      createdAt: new Date(base).toISOString(),
      updatedAt: new Date(base).toISOString(),
    })
  }
  return items
}

const fixture = buildFixture()
const seriesGroupCount = new Set(fixture.filter((r) => r.series !== null).map((r) => r.series)).size +
  fixture.filter((r) => r.series === null).length

/** compactItems は compact 応答を作る。Reservation 専用の項目を除き、time では series を null にする。 */
function compactItems(grouping) {
  const dropped = new Set(['channelType', 'createdAt', 'updatedAt'])
  return fixture.map((full) => {
    const item = Object.fromEntries(Object.entries(full).filter(([key]) => !dropped.has(key)))
    return grouping === 'series' ? item : { ...item, series: null }
  })
}

const modes = {
  time: { grouping: 'time', selector: '[data-testid="reservation-secondary"]', expected: COUNT },
  series: { grouping: 'series', selector: '[data-testid="reservation-series-row"]', expected: seriesGroupCount },
}

/** instrument はページが読み込まれる前に差し込む。解析と描画の時刻をページ内の時計で残す。 */
function instrument([{ selector, expected }, routePath]) {
  window.__rk = {}
  const originalJSON = Response.prototype.json
  Response.prototype.json = async function () {
    if (new URL(this.url).pathname !== routePath) return originalJSON.call(this)
    const text = await this.text()
    const started = performance.now()
    const value = JSON.parse(text)
    const finished = performance.now()
    window.__rk.parseMs = finished - started
    window.__rk.parsedAt = finished
    window.__rk.bytes = text.length
    return value
  }
  const observer = new MutationObserver(() => {
    if (window.__rk.renderedAt !== undefined || window.__rk.parsedAt === undefined) return
    if (document.querySelectorAll(selector).length < expected) return
    window.__rk.renderedAt = -1 // 二重に予約しない
    requestAnimationFrame(() => requestAnimationFrame(() => {
      window.__rk.renderedAt = performance.now()
      window.__rk.renderedCount = document.querySelectorAll(selector).length
    }))
  })
  document.addEventListener('DOMContentLoaded', () => {
    observer.observe(document.documentElement, { childList: true, subtree: true })
  })
}

async function measureOnce(browser, mode, throttle) {
  const context = await browser.newContext({ locale: 'ja-JP', timezoneId: 'Asia/Tokyo', viewport: { width: 1280, height: 900 } })
  const page = await context.newPage()
  const requested = []
  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url())
    const json = (body) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })
    if (url.pathname === ROUTE_PATH) {
      requested.push(url.searchParams.get('grouping'))
      if (ROUTE === 'legacy') return json(fixture) // 全項目と実効シリーズ。grouping は無い
      return json(compactItems(url.searchParams.get('grouping')))
    }
    if (url.pathname === '/api/sites') return json(['default'])
    if (url.pathname === '/api/capabilities') return json({ live: false, cmDetect: false })
    if (url.pathname === '/api/events') return route.fulfill({ status: 204 })
    return json([])
  })
  await page.addInitScript(([key, grouping]) => localStorage.setItem(key, grouping), [GROUPING_KEY, mode.grouping])
  await page.addInitScript(instrument, [mode, ROUTE_PATH])
  if (throttle !== 1) {
    const session = await context.newCDPSession(page)
    await session.send('Emulation.setCPUThrottlingRate', { rate: throttle })
  }
  await page.goto(URL_BASE + '/reservations', { waitUntil: 'domcontentloaded' })
  await page.waitForFunction(() => window.__rk?.renderedAt > 0, null, { timeout: 60_000 })
  const result = await page.evaluate(() => window.__rk)
  await context.close()
  if (requested.length === 0 || (ROUTE === 'compact' && requested.some((g) => g !== mode.grouping))) {
    throw new Error(`unexpected compact requests for ${mode.grouping}: ${JSON.stringify(requested)}`)
  }
  if (result.renderedCount < mode.expected) throw new Error(`rendered ${result.renderedCount} < ${mode.expected}`)
  return { parseMs: result.parseMs, renderMs: result.renderedAt - result.parsedAt, bytes: result.bytes }
}

function summarize(values) {
  const sorted = [...values].sort((a, b) => a - b)
  const at = (p) => sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1)]
  return `p50=${at(0.5).toFixed(1)} ms, 最大=${sorted.at(-1).toFixed(1)} ms, 最小=${sorted[0].toFixed(1)} ms`
}

const browser = await launchBrowser()
log(`経路: ${ROUTE_PATH}  URL: ${URL_BASE}  件数: ${COUNT}  系列グループ数: ${seriesGroupCount}  試行: ${RUNS} 回  Chromium ${browser.version()}`)
for (const throttle of [1, 4]) {
  for (const [name, mode] of Object.entries(modes)) {
    const samples = []
    for (let i = 0; i < RUNS; i++) samples.push(await measureOnce(browser, mode, throttle))
    log(`CPU スロットリング ${throttle} 倍 / ${name === 'time' ? '日付表示' : 'シリーズ表示'} (応答 ${samples[0].bytes} 文字)`)
    log(`  JSON 解析: ${summarize(samples.map((s) => s.parseMs))}`)
    log(`  解析完了から描画まで: ${summarize(samples.map((s) => s.renderMs))}`)
  }
}
await browser.close()
