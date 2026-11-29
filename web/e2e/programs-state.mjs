// 番組表の deep link / 日付切替 / 日付境界を実ブラウザで判定する。
//
// 見るのは:
//   ① day と at が矛盾する deep link で at の日が初期表示され、競合する day の窓を先に取らない
//   ② 時間窓の自動読み込みと仮想化が実ブラウザで動き、予約済み行の操作を保つ
//   ③ 日付ストリップで at の日と別の日を選ぶと、day を書き換えて at を URL から消し、スクロールが先頭へ戻る
//   ④ 深夜を越えても、選んだ日・スクロール・取得窓を保つ
//   ⑤ day と at が矛盾する新しい entry と、選んだ日の entry を戻る・進むで行き来すると、それぞれの URL どおりの日になる
//   ⑥ 戻った entry でチャンネルを絞っても、時間窓ごとの要求が重複しない
//
// jsdom ではスクロール位置・IntersectionObserver・仮想化を測れないため、実ブラウザで測る。
// API は page.route で差し替える。mirakc / DB は不要。
//
//   cd web && pnpm build
//   E2E_URL=http://localhost:43226 node e2e/run.mjs --scripts programs-state --shard 1/1 --preview
import {
  ListProgramsResponseItem,
  ListReservationsResponseItem,
  ListServicesResponseItem,
} from '../src/api/zod.ts'
import {
  finish,
  installApiStubs,
  launchBrowser,
  log,
  sseKeepAlive,
  validateFixturesOrExit,
  verifyBundleMatchesOrExit,
} from './lib.mjs'

const URL_BASE = process.env.E2E_URL ?? 'http://localhost:40773'
const SITE = 'default'
const HOUR = 3_600_000
const WINDOW = 6 * HOUR
const QUARTER = 15 * 60_000
const FIXED_NOW = new Date('2026-08-14T23:55:00+09:00')
const nowMs = FIXED_NOW.getTime()
const at = new Date('2026-08-16T02:00:00+09:00').getTime()
const atStartMs = new Date('2026-08-16T00:00:00+09:00').getTime()
const manualStartMs = new Date('2026-08-15T00:00:00+09:00').getTime()
const afterMidnight = new Date('2026-08-15T00:00:00+09:00').getTime()
const conflictingStart = new Date('2026-08-17T00:00:00+09:00').getTime()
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
const otherService = {
  id: 3273701032,
  networkId: 32737,
  serviceId: 1032,
  name: '別のテスト局',
  channelType: 'GR',
  channel: '26',
  remoteControlKeyId: 2,
  hasLogoData: false,
  hasPrograms: true,
}

function labelFor(ms) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('ja-JP', {
      timeZone: 'Asia/Tokyo',
      month: 'numeric',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(new Date(ms))
      .map(({ type, value }) => [type, value]),
  )
  return `番組 ${parts.month}月${parts.day}日 ${parts.hour}:${parts.minute}`
}

const programs = []
const firstDayMs = new Date('2026-08-14T00:00:00+09:00').getTime()
for (let day = 0; day < 9; day++) {
  for (let slot = 0; slot < 24 * HOUR / QUARTER; slot++) {
    const startAt = firstDayMs + day * 24 * HOUR + slot * QUARTER
    const programId = 800_000 + day * (24 * HOUR / QUARTER) + slot
    programs.push({
      programId,
      networkId: service.networkId,
      serviceId: service.serviceId,
      eventId: programId,
      startAt: iso(startAt),
      endAt: iso(startAt + QUARTER),
      durationMs: QUARTER,
      name: labelFor(startAt),
      description: '',
      genres: [0],
      isFree: true,
    })
  }
}

const reservedProgram = programs.find((program) => program.programId === 800_192)
const reservation = {
  id: 801,
  site: SITE,
  programId: reservedProgram.programId,
  source: 'manual',
  state: 'active',
  title: reservedProgram.name,
  serviceName: service.name,
  channelType: service.channelType,
  startAt: reservedProgram.startAt,
  durationMs: reservedProgram.durationMs,
  createdAt: iso(nowMs),
  updatedAt: iso(nowMs),
  series: null,
  skip: false,
}

const programRequests = []
async function apiHandler({ path, url, json, route }) {
  if (path === '/api/sites') return json([SITE])
  if (path === '/api/capabilities') return json({ live: true, cmDetect: false })
  if (path === '/api/breakers') return json([])
  if (path === '/api/events') return sseKeepAlive(route)
  if (path === '/api/reservations') return json([reservation])
  if (path === '/api/capacity/overages') return json([])
  if (path === '/api/encode-profiles') return json([])
  if (path === `/api/sites/${SITE}/services`) return json([service, otherService])
  if (path === '/api/programs/search') return json([])
  if (/\/overlaps$/.test(path)) return json({ count: 0, reservations: [] })
  if (path === `/api/sites/${SITE}/programs`) {
    const startMs = Date.parse(url.searchParams.get('start') ?? '')
    const endMs = Date.parse(url.searchParams.get('end') ?? '')
    const serviceIds = url.searchParams.getAll('service').map(Number)
    programRequests.push({ startMs, endMs, serviceIds })
    return json(
      programs.filter(
        (program) =>
          Date.parse(program.endAt) > startMs &&
          Date.parse(program.startAt) < endMs &&
          (serviceIds.length === 0 ||
            serviceIds.includes(program.networkId * 100_000 + program.serviceId)),
      ),
    )
  }
  return json([])
}

function distinctStarts() {
  return [...new Set(programRequests.map((request) => request.startMs))]
}

async function waitForStart(startMs, label) {
  const deadline = Date.now() + 15_000
  while (!programRequests.some((request) => request.startMs === startMs) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  if (!programRequests.some((request) => request.startMs === startMs)) {
    ng.push(`${label}: ${iso(startMs)} の時間窓が要求されない`)
  }
}

function assertWindow(request, expectedStartMs, label) {
  if (!request) {
    ng.push(`${label}: 要求が記録されない`)
    return
  }
  if (request.startMs !== expectedStartMs) {
    ng.push(`${label}: 要求開始が ${iso(request.startMs)}（期待 ${iso(expectedStartMs)}）`)
  }
  if (request.endMs !== expectedStartMs + WINDOW) {
    ng.push(`${label}: 要求窓が 6 時間ではない`)
  }
}

log(`URL: ${URL_BASE}`)
log(`固定時刻: ${FIXED_NOW.toISOString()} (Asia/Tokyo)`)

await validateFixturesOrExit(
  [
    ['service', ListServicesResponseItem, service],
    ['other service', ListServicesResponseItem, otherService],
    ...programs.map((program) => [`program ${program.programId}`, ListProgramsResponseItem, program]),
    ['reservation', ListReservationsResponseItem, reservation],
  ],
  ng,
)

log('\n=== ⓪ 配っている bundle と dist/ の一致 ===')
await verifyBundleMatchesOrExit(URL_BASE, ng)

const browser = await launchBrowser()
const context = await browser.newContext({
  viewport: { width: 390, height: 844 },
  locale: 'ja-JP',
  timezoneId: 'Asia/Tokyo',
})
const page = await context.newPage()
await page.clock.install({ time: FIXED_NOW })
await installApiStubs(page, apiHandler)

// day=8 月 17 日と at=8 月 16 日を意図的に矛盾させる。初回の一覧窓は at の日になる。
await page.goto(`${URL_BASE}/programs?day=2026-08-17&at=${at}`, { waitUntil: 'domcontentloaded' })
await page.getByText(labelFor(atStartMs), { exact: true }).waitFor({ timeout: 15_000 })
await waitForStart(atStartMs, '① at の初期窓')

const dayButtons = page.locator('[role="group"][aria-label="日付"] button')
const currentDayLabel = () => page
  .locator('[role="group"][aria-label="日付"] button[aria-current="date"]')
  .first()
  .getAttribute('aria-label')
const initialCurrentDay = await currentDayLabel()
log('\n=== ① at と day が矛盾する URL ===')
log(`  初期ハイライト: ${initialCurrentDay}`)
log(`  要求窓: ${distinctStarts().map(iso).join(', ')}`)
if (!initialCurrentDay?.startsWith('8月16日')) {
  ng.push(`① 初期ハイライトが at の日ではない（${initialCurrentDay}）`)
}
if (distinctStarts().includes(conflictingStart)) {
  ng.push(`① at より先に day の競合窓 ${iso(conflictingStart)} を要求した`)
}
if (programRequests.length !== 1 || programRequests[0]?.startMs !== atStartMs) {
  ng.push(`① 初回要求が at の 1 窓だけではない（${programRequests.map((request) => iso(request.startMs)).join(', ')}）`)
}
const initialAtRequest = programRequests.find((request) => request.startMs === atStartMs)
assertWindow(initialAtRequest, atStartMs, '① at の初期窓')
if (programRequests.filter((request) => request.startMs === atStartMs).length !== 1) {
  ng.push('① at の初期窓を重複して要求した')
}

const reservedRow = page.locator(`li[data-program-id="${reservedProgram.programId}"]`)
await reservedRow.getByRole('button', { name: '取消', exact: true }).waitFor({ timeout: 10_000 })
log(`  予約済み行の取消操作: ${await reservedRow.getByRole('button', { name: '取消', exact: true }).count()} 件`)

// 画面外までスクロールし、次の 6 時間窓を自動で 1 つだけ読む。
await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight))
await waitForStart(atStartMs + WINDOW, '② 進行方向の自動読み込み')
await page.waitForTimeout(250)
const nextWindowRequests = programRequests.filter((request) => request.startMs === atStartMs + WINDOW)
assertWindow(nextWindowRequests[0], atStartMs + WINDOW, '② 次の時間窓')
if (nextWindowRequests.length !== 1) {
  ng.push(`② 次の時間窓を ${nextWindowRequests.length} 回要求した（期待 1 回）`)
}
const nextWindowFirst = programs.find((program) => Date.parse(program.startAt) === atStartMs + WINDOW)
if (nextWindowRequests.length > 0 && nextWindowFirst) {
  await page.locator(`li[data-program-id="${nextWindowFirst.programId}"]`).waitFor({ timeout: 10_000 })
} else if (nextWindowRequests.length > 0) {
  ng.push('② 次の時間窓に表示確認用の番組がない')
}
const virtualizedCount = await page.locator('li[data-program-id]').count()
const loadedWindowCount = distinctStarts().filter((start) => start >= atStartMs && start < atStartMs + 2 * WINDOW).length
const loadedProgramCount = loadedWindowCount * (WINDOW / QUARTER)
log(`\n=== ② 自動読み込みと仮想化 ===`)
log(`  一覧行 DOM: ${virtualizedCount} / 取得済み番組: ${loadedProgramCount}`)
if (loadedWindowCount > 1 && (virtualizedCount === 0 || virtualizedCount >= loadedProgramCount)) {
  ng.push(`② 読み込み済み行の仮想化が不正（DOM ${virtualizedCount} 行 / ${loadedProgramCount} 件）`)
}
if (distinctStarts().length !== 2) {
  ng.push(`② 1 回の末尾スクロールで要求した相異なる窓が 2 つではない（${distinctStarts().length}）`)
}

// いったんスクロールした状態から、at の日と別の日を日付ストリップで選ぶ。at は URL から消える。
await page.evaluate(() => window.scrollTo(0, 900))
await page.waitForFunction(() => window.scrollY > 400, undefined, { timeout: 10_000 }).catch(() => {
  ng.push('③ 日付を選ぶ前に十分な距離までスクロールできない')
})
const beforeDaySelection = await page.evaluate(() => Math.round(window.scrollY))
if (beforeDaySelection <= 400) ng.push(`③ 日付選択前の scrollY が浅い（${beforeDaySelection}px）`)
await dayButtons.nth(1).click()
await page.getByText(labelFor(manualStartMs), { exact: true }).waitFor({ timeout: 15_000 }).catch(() => {
  ng.push('③ 選んだ日の先頭の番組が表示されない')
})
await waitForStart(manualStartMs, '③ 手動で選んだ日')
await page.waitForFunction(() => window.scrollY < 200, undefined, { timeout: 10_000 }).catch(() => {
  ng.push('③ 日付選択後にページ先頭へ戻らない')
})

const manualURL = new URL(page.url())
const manualDayLabel = await currentDayLabel()
log('\n=== ③ 手動日付の優先 ===')
log(`  URL: ${manualURL.pathname}${manualURL.search}`)
log(`  ハイライト: ${manualDayLabel}`)
if (manualURL.searchParams.get('day') !== '2026-08-15') {
  ng.push(`③ 手動選択した day が URL に無い（${manualURL.search}）`)
}
if (manualURL.searchParams.has('at')) {
  ng.push(`③ at の日と別の日を選んでも at が URL に残った（${manualURL.search}）`)
}
if (!manualDayLabel?.startsWith('8月15日')) {
  ng.push(`③ 手動日が選択中にならない（${manualDayLabel}）`)
}

// 選択日を含む長いリストを実際にスクロールし、深夜後も位置を保つ。
await page.evaluate(() => window.scrollTo(0, 700))
await page.waitForFunction(() => window.scrollY > 300, undefined, { timeout: 10_000 }).catch(() => {
  ng.push('④ 深夜判定前にスクロールできない')
})
const scrollBeforeMidnight = await page.evaluate(() => Math.round(window.scrollY))
const selectedIndexBeforeMidnight = await dayButtons.evaluateAll((buttons) => buttons.findIndex((button) => button.getAttribute('aria-current') === 'date'))
const firstDayBeforeMidnight = await dayButtons.first().getAttribute('aria-label')
const atRequestCountBeforeMidnight = programRequests.filter((request) => request.startMs === atStartMs).length
await page.clock.fastForward(afterMidnight - nowMs + 60_000)
await page.waitForFunction((previousFirstDay) => {
  const group = document.querySelector('[role="group"][aria-label="日付"]')
  const first = group?.querySelector('button')?.getAttribute('aria-label')
  const selected = group?.querySelector('button[aria-current="date"]')?.getAttribute('aria-label')
  return first !== previousFirstDay && first?.startsWith('8月15日') && selected?.startsWith('8月15日')
}, firstDayBeforeMidnight, { timeout: 10_000 }).catch(() => {
  ng.push('④ 深夜を越えた後に、日付ストリップの先頭と選択中の日が 8月15日 にならない')
})
const selectedIndexAfterMidnight = await dayButtons.evaluateAll((buttons) => buttons.findIndex((button) => button.getAttribute('aria-current') === 'date'))

const scrollAfterMidnight = await page.evaluate(() => Math.round(window.scrollY))
const afterMidnightURL = new URL(page.url())
const afterMidnightLabel = await currentDayLabel()
const atRequestCountAfterMidnight = programRequests.filter((request) => request.startMs === atStartMs).length
log('\n=== ④ 深夜を越えた後 ===')
log(`  scrollY: ${scrollBeforeMidnight} → ${scrollAfterMidnight}`)
log(`  URL: ${afterMidnightURL.pathname}${afterMidnightURL.search}`)
log(`  ハイライト: ${afterMidnightLabel} (${selectedIndexBeforeMidnight} → ${selectedIndexAfterMidnight})`)
log(`  at の日への要求数: ${atRequestCountBeforeMidnight} → ${atRequestCountAfterMidnight}`)
if (afterMidnightURL.searchParams.get('day') !== '2026-08-15' || afterMidnightURL.searchParams.has('at')) {
  ng.push(`④ 深夜を越えた後に day が変わったか、at が URL に戻った（${afterMidnightURL.search}）`)
}
if (!afterMidnightLabel?.startsWith('8月15日') || !firstDayBeforeMidnight?.startsWith('8月14日') || selectedIndexBeforeMidnight !== 1 || selectedIndexAfterMidnight !== 0) {
  ng.push(`④ UI の日付ロールオーバー / 手動選択が保たれない（${firstDayBeforeMidnight}, ${selectedIndexBeforeMidnight} → ${afterMidnightLabel}, ${selectedIndexAfterMidnight}）`)
}
if (scrollAfterMidnight < 300 || Math.abs(scrollAfterMidnight - scrollBeforeMidnight) > 150) {
  ng.push(`④ 深夜を越えてスクロール位置が保たれない（${scrollBeforeMidnight} → ${scrollAfterMidnight}）`)
}
if (atRequestCountAfterMidnight !== atRequestCountBeforeMidnight) {
  ng.push('④ at の窓を再選択して不要な一覧リクエストを発行した')
}

// day と at が矛盾する新しい entry を作り、選んだ日の entry（at なし）との間を戻る・進むで行き来する。
await page.goto(`${URL_BASE}/programs?day=2026-08-17&at=${at}`, { waitUntil: 'domcontentloaded' })
await page.getByText(labelFor(atStartMs), { exact: true }).waitFor({ timeout: 15_000 })
const freshAtLabel = await currentDayLabel()
if (!freshAtLabel?.startsWith('8月16日')) ng.push(`⑤ fresh entry で at が day より優先されない（${freshAtLabel}）`)
if (programRequests.some((request) => request.startMs === conflictingStart)) {
  ng.push(`⑤ fresh entry で競合 day の窓 ${iso(conflictingStart)} を取得した`)
}
await page.goBack({ waitUntil: 'domcontentloaded' })
await page.getByText(labelFor(manualStartMs), { exact: true }).waitFor({ timeout: 15_000 }).catch(() => {
  ng.push('⑤ back で選んだ日の先頭の番組が表示されない')
})
if (!(await currentDayLabel())?.startsWith('8月15日')) ng.push('⑤ back で選んだ日の entry が復元されない')
await page.goForward({ waitUntil: 'domcontentloaded' })
await page.getByText(labelFor(atStartMs), { exact: true }).waitFor({ timeout: 15_000 })
if (!(await currentDayLabel())?.startsWith('8月16日')) ng.push('⑤ forward で fresh at entry が復元されない')

// 戻った entry でチャンネルを絞り、時間窓ごとの要求が重複しないことを確認する。
await page.goBack({ waitUntil: 'domcontentloaded' })
await page.getByText(labelFor(manualStartMs), { exact: true }).waitFor({ timeout: 15_000 }).catch(() => {
  ng.push('⑥ 戻った entry で選んだ日の先頭の番組が表示されない')
})
const channelButton = page.getByRole('button', { name: 'チャンネル: すべて' })
await channelButton.click()
const channelDialog = page.getByRole('dialog', { name: 'チャンネル' })
await channelDialog.getByRole('checkbox', { name: 'すべて' }).click()
await channelDialog.getByRole('checkbox', { name: /1.*テスト局/ }).click()
await channelDialog.getByRole('button', { name: '完了' }).click()
await page.getByRole('button', { name: `チャンネル: ${service.name}` }).waitFor({ timeout: 10_000 })
if (new URL(page.url()).searchParams.get('service') !== JSON.stringify([service.id])) {
  ng.push(`⑥ 選択したチャンネルが URL に反映されない（${new URL(page.url()).search}）`)
}
const filteredRequests = () => programRequests.filter(
  (request) => request.serviceIds.length === 1 && request.serviceIds[0] === service.id,
)
const waitForFilteredStart = async (startMs, label) => {
  const deadline = Date.now() + 15_000
  while (!filteredRequests().some((request) => request.startMs === startMs) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  if (!filteredRequests().some((request) => request.startMs === startMs)) {
    ng.push(`${label}: ${iso(startMs)} のチャンネル絞り込み窓が要求されない`)
  }
}

await waitForFilteredStart(manualStartMs, '⑥ チャンネル選択後の初期窓')
await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight))
await waitForFilteredStart(manualStartMs + WINDOW, '⑥ チャンネル選択後の次の窓')
const filteredNextRequested = filteredRequests().some((request) => request.startMs === manualStartMs + WINDOW)
const filteredNextFirst = programs.find((program) => Date.parse(program.startAt) === manualStartMs + WINDOW)
if (filteredNextRequested && filteredNextFirst) {
  await page.locator(`li[data-program-id="${filteredNextFirst.programId}"]`).waitFor({ timeout: 10_000 })
} else if (filteredNextRequested) {
  ng.push('⑥ チャンネル選択後の次の窓に表示確認用の番組がない')
}
await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight))
await waitForFilteredStart(manualStartMs + 2 * WINDOW, '⑥ 2 回目の自動読み込み')
await page.waitForTimeout(250)
const filteredStarts = filteredRequests().map((request) => request.startMs)
log('\n=== ⑥ チャンネル選択後の自動読み込み ===')
log(`  service=${service.id} の要求窓: ${filteredStarts.map(iso).join(', ')}`)
for (const startMs of [manualStartMs, manualStartMs + WINDOW, manualStartMs + 2 * WINDOW]) {
  if (filteredStarts.filter((start) => start === startMs).length !== 1) {
    ng.push(`⑥ service=${service.id} の ${iso(startMs)} 窓が一度だけ要求されない`)
  }
}

await context.close()
await finish(ng, browser)
