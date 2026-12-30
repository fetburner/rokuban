// 一覧の続きの自動読み込みが、末尾の番兵が見えたままでも止まらないことの受け入れ判定。
//
// IntersectionObserver は「見える・見えない」の変化しか知らせない。続きを読んだ後も番兵が画面に
// 残ると変化が起きず、通常時はボタンも隠しているので、一覧の途中で進む手段が無くなる。
//
// 見るのは:
//   ① 1 局に絞って 1 窓の番組が少ない番組表が、画面が埋まるまで続きを読み、埋まったら止まる
//   ② 条件で絞って 1 窓に 1 件しか一致しない番組表も同じ
//   ③ 続きが描かれたのと同じフレームで末尾へスクロールしても、次の窓を読む
//   ④ 番組表の続きの取得中に SSE の取り直しが割り込んでも、取り直した後に続きを読む
//   ⑤ 録画一覧でも ④ と同じ
//      （番組表・録画とも、待っている間は末尾に「読み込み中…」が見える）
//   ⑥ 録画一覧の取り直しが失敗してエラー表示になっても、再試行の後に末尾で続きを読む
//   ⑦ 局一覧の応答が遅いか失敗して、番組表が骨組みやエラー表示の間は、続きを読まない
//
// 可視判定とスクロールは jsdom で測れない。API は page.route、SSE は installServerEvents で作る。
// 録画詳細のシリーズ棚の ④ にあたる場面は recording-detail-layout.mjs が見る。
// mirakc / DB は不要。
//
//   cd web && pnpm build
//   E2E_URL=http://localhost:43227 node e2e/run.mjs --scripts auto-load-stalls --shard 1/1 --preview
import {
  ListProgramsResponseItem,
  ListRecordingsResponseItem,
  ListServicesResponseItem,
  SearchProgramsResponseItem,
} from '../src/api/zod.ts'
import {
  finish,
  installApiStubs,
  installServerEvents,
  launchBrowser,
  log,
  recordingMedia,
  validateFixturesOrExit,
  verifyBundleMatchesOrExit,
} from './lib.mjs'

const BASE = process.env.E2E_URL ?? 'http://localhost:40773'
const SITE = 'default'
const HOUR = 3_600_000
const WINDOW = 6 * HOUR
const nowMs = Date.parse('2026-08-14T12:00:00+09:00')
const dayStartMs = Date.parse('2026-08-14T00:00:00+09:00')
const iso = (ms) => new Date(ms).toISOString()
const ng = []

const service = {
  id: 3273601024,
  networkId: 32736,
  serviceId: 1024,
  name: 'テスト局',
  channelType: 'GR',
  channel: '27',
  remoteControlKeyId: 1,
  hasLogoData: false,
  hasPrograms: true,
}

/** programsEvery は EPG の 8 日分を `durationMs` ごとの番組で埋める。 */
function programsEvery(durationMs) {
  return Array.from({ length: (8 * 24 * HOUR) / durationMs }, (_, index) => {
    const startAt = dayStartMs + index * durationMs
    return {
      programId: 900_000 + index,
      networkId: service.networkId,
      serviceId: service.serviceId,
      eventId: index,
      startAt: iso(startAt),
      endAt: iso(startAt + durationMs),
      durationMs,
      name: `番組 ${index}`,
      description: '',
      genres: [0],
      isFree: true,
    }
  })
}
const sparsePrograms = programsEvery(2 * HOUR)
const densePrograms = programsEvery(HOUR / 4)
// 6 時間の窓ごとに 1 件だけ一致させる。
const sparseMatches = densePrograms
  .filter((program) => (Date.parse(program.startAt) - dayStartMs) % WINDOW === 2 * HOUR)
  .map((program) => ({
    ...program,
    site: SITE,
    serviceName: service.name,
    channelType: service.channelType,
    channel: service.channel,
  }))

const recordingsPageSize = 50
const recordings = Array.from({ length: 3 * recordingsPageSize }, (_, index) => {
  const id = 1000 - index
  const startAt = nowMs - (index + 1) * HOUR
  return {
    id,
    media: recordingMedia(id, []),
    site: SITE,
    source: 'manual',
    serviceName: service.name,
    channelType: 'GR',
    channel: '27',
    networkId: service.networkId,
    serviceId: service.serviceId,
    eventId: id,
    title: `録画 ${id}`,
    startAt: iso(startAt),
    durationMs: HOUR / 2,
    status: 'finished',
    keepOriginal: 'always',
    cmDetection: { state: 'disabled' },
    createdAt: iso(startAt),
  }
})

await validateFixturesOrExit(
  [
    ['service', ListServicesResponseItem, service],
    ...[...sparsePrograms, ...densePrograms].map((p) => [`program ${p.programId}`, ListProgramsResponseItem, p]),
    ...sparseMatches.map((p) => [`match ${p.programId}`, SearchProgramsResponseItem, p]),
    ...recordings.map((r) => [`recording ${r.id}`, ListRecordingsResponseItem, r]),
  ],
  ng,
)

log('\n=== ⓪ 配っている bundle と dist/ の一致 ===')
await verifyBundleMatchesOrExit(BASE, ng)

const browser = await launchBrowser()

/**
 * openList は 1 つの場面のページを開く。`requests` は一覧の要求を「何ページ目か」で記録する。
 * `intercept(pageIndex, route)` が true を返した要求には、ここでは応答しない。`services(route)` は局一覧に
 * 応答する（既定は 1 局）。
 */
async function openList({ path, viewport, programs = densePrograms, matches = [], intercept, services }) {
  const context = await browser.newContext({ viewport, locale: 'ja-JP', timezoneId: 'Asia/Tokyo' })
  const page = await context.newPage()
  await page.clock.setFixedTime(new Date(nowMs))
  const emit = await installServerEvents(page)
  const requests = []
  const respond = async (pageIndex, route, json, body) => {
    requests.push(pageIndex)
    if (intercept !== undefined && (await intercept(pageIndex, route))) return
    await json(body)
  }
  await installApiStubs(page, async ({ path: p, url, json, route }) => {
    if (p === '/api/sites') return json([SITE])
    if (p === '/api/capabilities') return json({ live: true, cmDetect: false })
    if (p === `/api/sites/${SITE}/services`) return services === undefined ? json([service]) : services(route)
    if (p === '/api/programs/search') return json(matches)
    if (p === `/api/sites/${SITE}/programs`) {
      const startMs = Date.parse(url.searchParams.get('start') ?? '')
      const endMs = Date.parse(url.searchParams.get('end') ?? '')
      const body = programs.filter((program) => Date.parse(program.endAt) > startMs && Date.parse(program.startAt) < endMs)
      return respond((startMs - dayStartMs) / WINDOW, route, json, body)
    }
    if (p === '/api/recordings' && url.searchParams.get('limit') === String(recordingsPageSize)) {
      const beforeId = Number(url.searchParams.get('beforeId') ?? Infinity)
      const from = recordings.findIndex((recording) => recording.id < beforeId)
      return respond(from / recordingsPageSize, route, json, recordings.slice(from, from + recordingsPageSize))
    }
    return json([])
  })
  await page.goto(`${BASE}${path}`, { waitUntil: 'domcontentloaded' })
  return { context, page, requests, emit }
}

/** until は `condition` が真になるまで待ち、`timeoutMs` で諦めて false を返す。 */
async function until(condition, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs
  while (!(await condition())) {
    if (Date.now() > deadline) return false
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  return true
}

const scrollToEnd = (page) => page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight))
const maxPage = (requests) => Math.max(...requests)

/** checkFillsViewport は、スクロールせずに一覧が画面を埋め、そこで読むのをやめることを見る。 */
async function checkFillsViewport(label, options) {
  const { context, page, requests } = await openList({ viewport: { width: 1280, height: 1080 }, ...options })
  await page.locator('li[data-program-id]').first().waitFor({ timeout: 15_000 })
  const sentinelBelowFold = () =>
    page.getByTestId('program-list-sentinel').evaluate((node) => node.getBoundingClientRect().top > window.innerHeight)
  const filled = await until(sentinelBelowFold)
  await page.waitForTimeout(300)
  const loaded = new Set(requests).size
  const button = await page.getByRole('button', { name: 'さらに読み込む' }).count()
  const canScroll = await page.evaluate(() => document.documentElement.scrollHeight > window.innerHeight)
  log(`  ${label}: 読んだ窓 ${loaded}、画面を埋めた=${filled}、スクロールできる=${canScroll}、ボタン ${button} 個`)
  if (!filled) ng.push(`${label}: 画面が埋まらないまま ${loaded} 窓で止まった（スクロール可=${canScroll}、ボタン ${button} 個）`)
  const settled = requests.length
  await page.waitForTimeout(300)
  if (requests.length !== settled) ng.push(`${label}: 画面を埋めた後も読み続けた`)
  if (new Set(requests).size !== requests.length) ng.push(`${label}: 同じ窓を 2 回要求した（${requests.join(', ')}）`)
  await context.close()
}

log('\n=== ①② 行の少ない番組表が画面を埋める ===')
await checkFillsViewport('① 1 局', { path: `/programs?view=list&service=${encodeURIComponent(JSON.stringify([service.id]))}`, programs: sparsePrograms })
await checkFillsViewport('② 条件', {
  path: `/programs?view=list&cond=${encodeURIComponent(JSON.stringify({ genres: [7] }))}`,
  matches: sparseMatches,
})

log('\n=== ③ 続きが描かれたのと同じフレームで末尾へスクロールする ===')
{
  const { context, page, requests } = await openList({ path: '/programs?view=list', viewport: { width: 390, height: 844 } })
  await page.locator('li[data-program-id]').first().waitFor({ timeout: 15_000 })
  // 行が足されて文書が伸びた直後（次の描画の前）に、1 回だけ末尾へ送る。
  await page.evaluate(() => {
    const before = document.documentElement.scrollHeight
    const observer = new MutationObserver(() => {
      if (document.documentElement.scrollHeight <= before + 200) return
      observer.disconnect()
      window.scrollTo(0, document.documentElement.scrollHeight)
      window.__scrolledWithAppend = true
    })
    observer.observe(document.body, { childList: true, subtree: true, attributes: true })
    window.scrollTo(0, document.documentElement.scrollHeight)
  })
  const first = maxPage(requests)
  if (!(await until(() => page.evaluate(() => window.__scrolledWithAppend === true)))) {
    ng.push('③ 続きが足された時点を捉えられない')
  }
  const advanced = await until(() => maxPage(requests) >= first + 2)
  log(`  読んだ窓: ${requests.join(', ')}`)
  if (!advanced) ng.push(`③ 末尾にいるのに次の窓を読まない（${requests.join(', ')}）`)
  await context.close()
}

/** checkRefetchDuringNextPage は、続きの取得中に取り直しが割り込んだ場面を作る。 */
async function checkRefetchDuringNextPage(label, { path, firstPage, topic, row }) {
  let held
  let releaseRefetch
  const refetchGate = new Promise((resolve) => { releaseRefetch = resolve })
  let firstPageRequests = 0
  const { context, page, requests, emit } = await openList({
    path,
    viewport: { width: 390, height: 844 },
    // 最初の続きは応答せず、最初のページの取り直しは releaseRefetch まで待たせる。
    intercept: async (pageIndex, route) => {
      if (pageIndex === firstPage && ++firstPageRequests === 2) await refetchGate
      if (pageIndex !== firstPage + 1 || held !== undefined) return false
      held = route
      return true
    },
  })
  await page.locator(row).first().waitFor({ timeout: 15_000 })
  await scrollToEnd(page)
  if (!(await until(() => held !== undefined))) ng.push(`${label}: 末尾で続きを要求しない`)
  await emit(topic)
  const refetched = await until(() => requests.filter((index) => index === firstPage).length === 2)
  if (!refetched) ng.push(`${label}: 取り直しが起きない（${requests.join(', ')}）`)
  await scrollToEnd(page)
  const waitingVisible = await until(() =>
    page.getByText('読み込み中…', { exact: true }).evaluateAll((nodes) =>
      nodes.some((node) => {
        const { top, bottom } = node.getBoundingClientRect()
        return top >= 0 && bottom <= window.innerHeight
      }),
    ), 2_000)
  if (!waitingVisible) ng.push(`${label}: 取り直しを待つ間、末尾に「読み込み中…」が見えない`)
  releaseRefetch()
  const resumed = await until(() => requests.filter((index) => index === firstPage + 1).length === 2)
  log(`  ${label}: 要求したページ ${requests.join(', ')}`)
  if (!resumed) ng.push(`${label}: 取り直しの後に続きを読まない（${requests.join(', ')}）`)
  await held?.abort().catch(() => {})
  await context.close()
}

log('\n=== ④⑤ 続きの取得中に取り直しが割り込む ===')
await checkRefetchDuringNextPage('④ 番組表', {
  path: '/programs?view=list',
  // 今日の一覧は現在（12 時）から始まる。
  firstPage: (nowMs - dayStartMs) / WINDOW,
  topic: 'reservations',
  row: 'li[data-program-id]',
})
await checkRefetchDuringNextPage('⑤ 録画', {
  path: '/recordings',
  firstPage: 0,
  topic: 'recordings',
  row: 'a[href^="/recordings/"]',
})

log('\n=== ⑥ 録画一覧がエラー表示から戻る ===')
{
  let failing = false
  const { context, page, requests, emit } = await openList({
    path: '/recordings',
    viewport: { width: 390, height: 844 },
    intercept: async (_, route) => {
      if (!failing) return false
      await route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"unavailable"}' })
      return true
    },
  })
  await page.getByText('録画 1000', { exact: true }).first().waitFor({ timeout: 15_000 })
  failing = true
  await emit('recordings')
  const retry = page.getByRole('button', { name: '再試行' })
  await retry.waitFor({ timeout: 20_000 })
  failing = false
  await retry.click()
  await page.getByText('録画 1000', { exact: true }).first().waitFor({ timeout: 15_000 })
  await scrollToEnd(page)
  const advanced = await until(() => maxPage(requests) >= 1)
  log(`  要求したページ ${requests.join(', ')}`)
  if (!advanced) ng.push(`⑥ エラー表示から戻った後、末尾で続きを読まない（${requests.join(', ')}）`)
  await context.close()
}

log('\n=== ⑦ 局一覧が無い間は番組表の続きを読まない ===')
{
  const listPath = '/programs?view=list'
  const viewport = { width: 1280, height: 1080 }
  let answerServices
  const slow = await openList({
    path: listPath,
    viewport,
    services: (route) => { answerServices = () => route.fulfill({ json: [service] }) },
  })
  if (!(await until(() => slow.requests.length > 0 && answerServices !== undefined))) ng.push('⑦ 遅い: 番組と局の一覧を要求しない')
  await slow.page.waitForTimeout(1_000)
  log(`  応答待ちの間に読んだ窓: ${new Set(slow.requests).size}`)
  if (new Set(slow.requests).size !== 1) ng.push(`⑦ 遅い: 局一覧を待つ間に ${new Set(slow.requests).size} 窓を読んだ`)
  await answerServices?.()
  await slow.page.locator('li[data-program-id]').first().waitFor({ timeout: 15_000 })
  await scrollToEnd(slow.page)
  if (!(await until(() => new Set(slow.requests).size >= 2))) ng.push('⑦ 遅い: 局一覧が届いた後、末尾で続きを読まない')
  await slow.context.close()

  const failed = await openList({
    path: listPath,
    viewport,
    services: (route) => route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"unavailable"}' }),
  })
  // 既定のリトライ（1 + 2 + 4 秒）を使い切ってエラー表示になるまで待つ。
  await failed.page.getByRole('button', { name: '再試行' }).waitFor({ timeout: 20_000 })
  await failed.page.waitForTimeout(500)
  log(`  エラー表示までに読んだ窓: ${new Set(failed.requests).size}`)
  if (new Set(failed.requests).size !== 1) ng.push(`⑦ 失敗: 局一覧が取れないのに ${new Set(failed.requests).size} 窓を読んだ`)
  await failed.context.close()
}

await finish(ng, browser)
