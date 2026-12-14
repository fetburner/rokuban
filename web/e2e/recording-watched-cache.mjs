// 視聴状態の書き込み後に一覧へ戻ったとき、古い印を一度でも描くかの実ブラウザ判定（#2546）。
//
// jsdom のページテストは「裏の一覧のキャッシュの値」までしか見られない。ここでは実ブラウザで
// 「一覧 → 詳細 → 視聴済みにする → 一覧へ戻る」を通し、戻った後の各描画で対象の行に
// 「未視聴」が出たかを MutationObserver で記録する。あわせて、一覧の取り直しの HTTP 回数、
// 2 ページ目まで積んだページの保持（取り直しが 2 ページとも引くか）、SSE の購読が 1 本のままかを見る。
// 一覧の応答は戻った後だけ遅らせ、取り直しが終わる前の描画を確実に観測する。
//
//   cd web && corepack pnpm build
//   corepack pnpm preview --port 4173 --strictPort &
//   E2E_URL=http://localhost:4173 node e2e/run.mjs recording-watched-cache
import { ListRecordingsResponseItem } from '../src/api/zod.ts'
import {
  finish,
  installApiStubs,
  launchBrowser,
  log,
  sseKeepAlive,
  validateFixturesOrExit,
  verifyBundleMatchesOrExit,
  recordingMedia,
} from './lib.mjs'

const URL_BASE = process.env.E2E_URL ?? 'http://localhost:40773'
const ng = []

// 一覧は 1 ページ 50 件（src/pages/recordings.tsx の pageSize）。60 件で 2 ページ目に 10 件が載る。
const total = 60
const base = Date.parse('2026-01-01T12:00:00Z')
const recordings = Array.from({ length: total }, (_, i) => {
  const id = i + 1
  return {
    id,
    media: recordingMedia(id, [], { original: false }),
    site: 'default',
    source: 'manual',
    serviceName: 'ＯＨＫ',
    channelType: 'GR',
    channel: '27',
    networkId: 32678,
    serviceId: 5168,
    eventId: id,
    title: `録画${id}`,
    startAt: new Date(base + id * 3_600_000).toISOString(),
    durationMs: 1_800_000,
    status: 'finished',
    keepOriginal: 'always',
    cmDetection: { state: 'disabled' },
    createdAt: '2026-01-05T00:00:00Z',
  }
})
// 新しい順の 2 行目。戻った直後に画面の上にあるので、仮想化で DOM から外れない。
const target = recordings[total - 2]

/** watched はサーバー側の視聴済みの印（録画 ID）。 */
const watched = new Set()
/** listDelayMs は一覧の応答を遅らせる時間。戻った後の描画を取り直しの前に観測するために使う。 */
let listDelayMs = 0
/** watchedStatus は PUT / DELETE の応答。失敗の経路を見るときだけ 500 にする。 */
let watchedStatus = 204
const requests = { list: [], events: 0, watched: [] }

const withWatched = (recording) =>
  watched.has(recording.id) ? { ...recording, watchedAt: '2026-01-06T00:00:00Z' } : recording

async function apiHandler({ path, url, json, route }) {
  const method = route.request().method()
  if (path === '/api/sites') return json(['default'])
  if (path === '/api/capabilities') return json({ live: false, cmDetect: false })
  if (path === '/api/breakers') return json([])
  if (path === '/api/encode-profiles' || path === '/api/rules') return json([])
  if (path === '/api/events') {
    requests.events += 1
    return sseKeepAlive(route)
  }
  if (/^\/api\/sites\/[^/]+\/services$/.test(path)) return json([])
  if (/^\/api\/media\/recordings\/\d+\/thumbnail$/.test(path)) return route.fulfill({ status: 404 })
  if (path === '/api/recordings' && method === 'GET') {
    if (url.searchParams.has('seriesOf') || url.searchParams.get('trash') === 'true') return json([])
    requests.list.push({ before: url.searchParams.get('before'), at: Date.now() })
    const before = url.searchParams.get('before')
    const beforeId = Number(url.searchParams.get('beforeId'))
    const limit = Number(url.searchParams.get('limit') ?? total)
    const rows = recordings
      .toSorted((a, b) => Date.parse(b.startAt) - Date.parse(a.startAt) || b.id - a.id)
      .filter((item) => before === null || Date.parse(item.startAt) - Date.parse(before) < 0 ||
        (Date.parse(item.startAt) === Date.parse(before) && item.id < beforeId))
      .slice(0, limit)
      .map(withWatched)
    if (listDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, listDelayMs))
    return json(rows)
  }
  const detail = /^\/api\/recordings\/(\d+)$/.exec(path)
  if (detail && method === 'GET') {
    const item = recordings.find((candidate) => candidate.id === Number(detail[1]))
    return item ? json(withWatched(item)) : route.fulfill({ status: 404, contentType: 'application/json', body: '{}' })
  }
  const mark = /^\/api\/recordings\/(\d+)\/watched$/.exec(path)
  if (mark && (method === 'PUT' || method === 'DELETE')) {
    requests.watched.push(method)
    if (watchedStatus !== 204) {
      return route.fulfill({ status: watchedStatus, contentType: 'application/json', body: '{"message":"e2e"}' })
    }
    if (method === 'PUT') watched.add(Number(mark[1]))
    else watched.delete(Number(mark[1]))
    return route.fulfill({ status: 204 })
  }
  if (/^\/api\/recordings\/\d+\/(drop-stats|upcoming)$/.test(path)) return json([])
  return json([])
}

/**
 * watchRow は対象の行の描画を記録し始める。行が DOM にあるたびに「未視聴」の有無を 1 件ずつ残す
 * （同じ値が続く間は残さない）。行が無い間は何も残さない。
 */
async function watchRow(page, id) {
  await page.evaluate((recordingId) => {
    const marks = []
    window.__watchedMarks = marks
    const sample = () => {
      const link = document.querySelector(`a[href="/recordings/${recordingId}"]`)
      const row = link?.parentElement
      const state = row ? (row.textContent.includes('未視聴') ? 'unwatched' : 'watched') : 'absent'
      if (marks.at(-1)?.state !== state) marks.push({ state, at: performance.now() })
    }
    window.__watchedObserver?.disconnect()
    window.__watchedObserver = new MutationObserver(sample)
    window.__watchedObserver.observe(document.body, { childList: true, subtree: true, characterData: true })
    sample()
  }, id)
}

const marksOf = (page) => page.evaluate(() => window.__watchedMarks.map((mark) => mark.state))

log(`URL: ${URL_BASE}`)
log('\n=== 契約検証: フィクスチャの zod parse ===')
await validateFixturesOrExit(
  recordings.map((recording, i) => [`recordings[${i}]`, ListRecordingsResponseItem, recording]),
  ng,
)

log('\n=== ⓪ 配っている bundle と dist/ の一致 ===')
await verifyBundleMatchesOrExit(URL_BASE, ng)

const browser = await launchBrowser()
const context = await browser.newContext({
  viewport: { width: 1280, height: 900 },
  locale: 'ja-JP',
  timezoneId: 'Asia/Tokyo',
})
const page = await context.newPage()
await installApiStubs(page, apiHandler)

/**
 * roundTrip は一覧で 2 ページ目まで積み、対象の詳細でボタンを押し、一覧へ戻る。
 * 戻った後の対象の行の描画列と、戻ってからの一覧の GET を返す。
 */
async function roundTrip(label, buttonName) {
  listDelayMs = 0
  await page.goto(URL_BASE + '/recordings', { waitUntil: 'domcontentloaded' })
  await page.getByRole('link', { name: target.title, exact: true }).waitFor({ timeout: 15000 })
  // 2 ページ目を読ませる（末尾までスクロールすると番兵が次のページを引く）。
  await page.mouse.wheel(0, 20_000)
  await page.getByRole('link', { name: '録画1', exact: true }).waitFor({ timeout: 15000 }).catch(() => {
    ng.push(`${label}: 2 ページ目が読み込まれない`)
  })
  await page.evaluate(() => window.scrollTo(0, 0))

  await page.getByRole('link', { name: target.title, exact: true }).click()
  // 押す前に数える。書き込みは押した直後に飛ぶので、押した後に数えると取りこぼす。
  const before = requests.watched.length
  await page.getByRole('button', { name: buttonName }).click({ timeout: 15000 })
  await page.waitForFunction(() => document.body.textContent.includes('しました') ||
    document.body.textContent.includes('失敗'), undefined, { timeout: 15000 }).catch(() => {})
  if (requests.watched.length === before) ng.push(`${label}: 視聴状態の書き込みが飛ばない`)
  // 詳細側の取り直しが終わるのを待ってから、一覧の応答を遅らせて戻る。
  await page.waitForTimeout(500)

  listDelayMs = 1500
  const listBefore = requests.list.length
  await watchRow(page, target.id)
  const backAt = Date.now()
  await page.goBack()
  await page.waitForFunction(() => window.__watchedMarks.some((mark) => mark.state !== 'absent'), undefined, {
    timeout: 15000,
  }).catch(() => ng.push(`${label}: 戻った一覧に対象の行が出ない`))
  // 取り直しが終わるまで待つ（遅延 + 余裕）。
  await page.waitForTimeout(listDelayMs + 1500)
  const marks = (await marksOf(page)).filter((state) => state !== 'absent')
  const refetches = requests.list.slice(listBefore)
  log(`${label}: 戻った後の対象の行 ${JSON.stringify(marks)}、一覧の GET ${refetches.length} 回` +
    `（2 ページ目 ${refetches.filter((item) => item.before !== null).length} 回、` +
    `最初の要求まで ${refetches.length > 0 ? refetches[0].at - backAt : '-'}ms）`)
  return { marks, refetches }
}

log('\n=== ① 視聴済みにして戻ると、最初の描画から視聴済みで出る ===')
{
  const { marks, refetches } = await roundTrip('①', '視聴済みにする')
  if (marks[0] !== 'watched') ng.push(`① 戻った直後に古い印（未視聴）を描いた: ${JSON.stringify(marks)}`)
  if (marks.includes('unwatched')) ng.push(`① 戻った後に一度でも未視聴を描いた: ${JSON.stringify(marks)}`)
  if (refetches.length === 0) ng.push('① 戻った後に一覧を取り直さない（正本で確かめていない）')
  if (!refetches.some((item) => item.before !== null)) ng.push('① 取り直しが 2 ページ目を引かない（積んだページが消えた）')
}

log('\n=== ② 未視聴に戻して戻ると、最初の描画から未視聴で出る ===')
{
  const { marks } = await roundTrip('②', '未視聴に戻す')
  if (marks[0] !== 'unwatched') ng.push(`② 戻った直後に古い印（視聴済み）を描いた: ${JSON.stringify(marks)}`)
  if (marks.includes('watched')) ng.push(`② 戻った後に一度でも視聴済みを描いた: ${JSON.stringify(marks)}`)
}

log('\n=== ③ 書き込みが失敗したら、印を変えない ===')
{
  watchedStatus = 500
  const { marks } = await roundTrip('③', '視聴済みにする')
  watchedStatus = 204
  if (marks.some((state) => state !== 'unwatched')) ng.push(`③ 失敗した書き込みで印が変わった: ${JSON.stringify(marks)}`)
  if (watched.has(target.id)) ng.push('③ サーバー側の印が付いている（スタブの誤り）')
}

log('\n=== ④ SSE の購読はページを替えても 1 本 ===')
// 各 roundTrip は page.goto で読み直すので、読み直し 1 回につき 1 本まで。
if (requests.events !== 3) ng.push(`④ SSE の接続が ${requests.events} 本（読み直し 3 回で 3 本のはず）`)
else log(`④ SSE の接続 ${requests.events} 本（読み直し 3 回）`)

await finish(ng, browser)
