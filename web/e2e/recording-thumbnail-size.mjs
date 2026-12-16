// 録画一覧・カードのサムネイルの実ブラウザ判定（行専用の版と小さい版の要求・loading・画素比）。
//
// 要求される URL・loading 属性・表示画素との比は jsdom では測れないので実ブラウザで見る。
// 画像は合成（幅・高さの属性だけを持つ SVG）で、録画の実写は使わない。
//
//   cd web && corepack pnpm build
//   corepack pnpm preview --port 4173 --strictPort &
//   E2E_URL=http://localhost:4173 node e2e/run.mjs recording-thumbnail-size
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

const URL_BASE = process.env.E2E_URL ?? 'http://localhost:40773'
const DPR = 2
/** 小さい版の画素幅。カードの表示幅の最大（1280 幅で約 326px）を DPR 2 で拡大せずに賄う幅。 */
const SMALL_WIDTH = 672
/** 行専用の版の画素幅。行の表示幅（約 86px）を DPR 2 で拡大せずに賄う幅。行は srcset で両方を渡す。 */
const XSMALL_WIDTH = 192
/** 判定する表示枠。390 は phone、1280 と 1440 は DPR 2 のデスクトップ。 */
const VIEWPORTS = [
  { name: '390', width: 390, height: 844 },
  { name: '1280', width: 1280, height: 800 },
  { name: '1440', width: 1440, height: 900 },
]
const EAGER_ROWS = 6
const TRASH_ID = 100
const ng = []

function makeRecording(id, { trash = false } = {}) {
  return {
    id,
    site: 'default',
    source: 'manual',
    serviceName: 'ＯＨＫ',
    channelType: 'GR',
    channel: '27',
    networkId: 32678,
    serviceId: 5168,
    eventId: id,
    title: trash ? 'ごみ箱の判定用録画' : `サムネイル判定 ${id}`,
    startAt: '2026-08-01T12:00:00Z',
    durationMs: 1_800_000,
    status: 'finished',
    keepOriginal: 'always',
    media: recordingMedia(id, []),
    cmDetection: { state: 'disabled' },
    createdAt: '2026-08-01T12:30:00Z',
    ...(trash ? { deletedAt: '2026-08-02T00:00:00Z' } : {}),
  }
}

const rows = Array.from({ length: 12 }, (_, i) => makeRecording(i + 1))
const trashRows = [makeRecording(TRASH_ID, { trash: true })]

/** thumbnailSvg は幅だけ決まる合成画像。行専用の版 192px・小さい版 672px・本体 1920px の寸法を再現する。 */
function thumbnailSvg(width) {
  const height = (width * 9) / 16
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><rect width="100%" height="100%" fill="#4a6c8a"/></svg>`
}

const thumbRequests = []

async function apiHandler({ path, url, json, route }) {
  if (path === '/api/sites') return json(['default'])
  if (path === '/api/capabilities') return json({ live: true })
  if (path === '/api/encode-queue') return json({ queued: 0, running: 0, awaitingReview: 0 })
  if (path === '/api/events') return sseKeepAlive(route)
  const thumb = /^\/api\/media\/recordings\/(\d+)\/thumbnail$/.exec(path)
  if (thumb) {
    thumbRequests.push({ id: Number(thumb[1]), query: url.search })
    const width = { xsmall: XSMALL_WIDTH, small: SMALL_WIDTH }[url.searchParams.get('size')] ?? 1920
    return route.fulfill({ status: 200, contentType: 'image/svg+xml', body: thumbnailSvg(width) })
  }
  if (path === '/api/recordings') return json(url.searchParams.get('trash') === 'true' ? trashRows : rows)
  return json([])
}

log(`URL: ${URL_BASE}`)
log('\n=== 契約検証: フィクスチャの zod parse ===')
await validateFixturesOrExit(
  [
    ['録画', ListRecordingsResponseItem, rows[0]],
    ['ごみ箱の録画', ListRecordingsResponseItem, trashRows[0]],
  ],
  ng,
)

log('\n=== ⓪ 配っている bundle と dist/ の一致 ===')
await verifyBundleMatchesOrExit(URL_BASE, ng)

const browser = await launchBrowser()

/** open は指定の表示枠（既定 390px）・DPR 2 で録画一覧を開き、目印の行が出るまで待つ。 */
async function open(query = '', title = 'サムネイル判定 1', viewport = VIEWPORTS[0]) {
  const context = await browser.newContext({
    viewport: { width: viewport.width, height: viewport.height },
    deviceScaleFactor: DPR,
    locale: 'ja-JP',
    timezoneId: 'Asia/Tokyo',
  })
  const page = await context.newPage()
  page.on('pageerror', (e) => ng.push(`pageerror: ${e.message}`))
  await page.clock.setFixedTime(new Date('2026-10-07T12:00:00+09:00'))
  await installApiStubs(page, apiHandler)
  thumbRequests.length = 0
  await page.goto(URL_BASE + '/recordings' + query, { waitUntil: 'domcontentloaded' })
  await page.getByText(title, { exact: true }).waitFor({ timeout: 15000 })
  return { context, page }
}

/** settle は画面内の一覧サムネイルが読み込み終わるまで待つ。待ちきれなければ NG。 */
function settle(page) {
  return page
    .waitForFunction(
      () =>
        [...document.querySelectorAll('img[src*="/thumbnail"]')]
          .filter((img) => {
            const r = img.getBoundingClientRect()
            return r.top >= 0 && r.top < innerHeight
          })
          .every((img) => img.complete),
      undefined,
      { timeout: 15000 },
    )
    .catch(() => ng.push('画面内のサムネイルが読み込み完了しない'))
}

/**
 * measure は一覧のサムネイル画像の属性と寸法を DOM 順に返す。
 * srcset の画像の naturalWidth は密度で割った値（sizes の幅）になるので、選ばれた URL（currentSrc）を
 * srcset なしで読み直して画素幅を測る。読み直しはキャッシュから返る。
 */
function measure(page) {
  return page.evaluate(() =>
    Promise.all(
      [...document.querySelectorAll('img[src*="/thumbnail"]')].map(async (img) => {
        const r = img.getBoundingClientRect()
        let natural = img.naturalWidth
        if (img.srcset && img.complete && img.currentSrc) {
          const probe = new Image()
          probe.src = img.currentSrc
          await probe.decode().catch(() => {})
          natural = probe.naturalWidth
        }
        return {
          loading: img.getAttribute('loading'),
          fetchPriority: img.getAttribute('fetchpriority'),
          width: r.width,
          inView: r.top >= 0 && r.top < innerHeight,
          natural,
          complete: img.complete,
        }
      }),
    ),
  )
}

/** checkImages は一覧（リスト・カード共通）の画像を判定する。 */
function checkImages(label, images) {
  if (images.length < EAGER_ROWS + 1) {
    ng.push(`${label}: 画像が ${images.length} 件しか無く、eager/lazy の境界を測れない`)
    return
  }
  const eagerWrong = images.slice(0, EAGER_ROWS).filter((i) => i.loading !== 'eager')
  const lazyWrong = images.slice(EAGER_ROWS).filter((i) => i.loading !== 'lazy')
  if (eagerWrong.length > 0) ng.push(`${label}: 先頭 ${EAGER_ROWS} 行に loading=eager が無い（${eagerWrong.length} 件）`)
  if (lazyWrong.length > 0) ng.push(`${label}: ${EAGER_ROWS} 行目以降に loading=lazy が無い（${lazyWrong.length} 件）`)
  const high = images.filter((i) => i.fetchPriority === 'high').length
  if (high > 1) ng.push(`${label}: fetchpriority=high が ${high} 枚（一覧は 1 枚まで）`)

  const visible = images.filter((i) => i.inView && i.complete)
  if (visible.length === 0) ng.push(`${label}: 画面内に読み込み済みの画像が無い`)
  for (const i of visible) {
    log(`    ${label}: 表示 ${i.width.toFixed(0)}px / 画素 ${i.natural}px（DPR ${DPR} の必要 ${(i.width * DPR).toFixed(0)}px）`)
    // 拡大しない: 画素幅は表示幅の DPR 倍以上であること。
    if (!(i.natural >= i.width * DPR)) {
      ng.push(`${label}: 画素幅 ${i.natural} < 表示幅 ${i.width.toFixed(0)}px × DPR ${DPR}（拡大になる）`)
    }
  }
  log(`  ${label}: 画像 ${images.length} 件・eager ${images.filter((i) => i.loading === 'eager').length} 件・fetchpriority=high ${high} 件・画面内 ${visible.length} 件`)
}

for (const viewport of VIEWPORTS) {
  log(`\n=== ① 一覧（リスト表示）: 要求 URL・loading・画素幅（${viewport.name}px）===`)
  const { context, page } = await open('', 'サムネイル判定 1', viewport)
  await settle(page)
  const requested = thumbRequests.filter((r) => r.id !== TRASH_ID)
  log(`  サムネイル要求 ${requested.length} 件: ${[...new Set(requested.map((r) => r.query || '(無し)'))].join(', ')}`)
  if (requested.length === 0) ng.push(`① 一覧（${viewport.name}）でサムネイルを要求していない`)
  // 行の表示幅 × DPR 2 は行専用の版（192px）で足りるので、srcset から行専用の版だけが選ばれる。
  const notXSmall = requested.filter((r) => r.query !== '?size=xsmall')
  if (notXSmall.length > 0) ng.push(`① 一覧（${viewport.name}）の要求のうち行専用の版（?size=xsmall）でないもの ${notXSmall.length} 件`)
  checkImages(`① 一覧 ${viewport.name}`, await measure(page))
  await context.close()
}

log('\n=== ② ごみ箱: 要求を出さない（プレースホルダー固定） ===')
{
  const { context, page } = await open('?tab=trash', 'ごみ箱の判定用録画')
  await settle(page)
  const trashRequests = thumbRequests.filter((r) => r.id === TRASH_ID).length
  const trashImages = (await measure(page)).length
  log(`  ごみ箱の要求 ${trashRequests} 件・サムネイル画像 ${trashImages} 件`)
  if (trashRequests !== 0) ng.push(`② ごみ箱の録画がサムネイルを要求している（${trashRequests} 件）`)
  if (trashImages !== 0) ng.push(`② ごみ箱の行に画像要素が ${trashImages} 件ある`)
  await context.close()
}

for (const viewport of VIEWPORTS) {
  log(`\n=== ③ カード表示: 要求 URL・loading・画素幅（${viewport.name}px）（表示幅が大きい形） ===`)
  const { context, page } = await open('', 'サムネイル判定 1', viewport)
  // リスト表示で出た行専用の版の要求は数えない。カードに切り替えた後の要求だけを見る。
  await settle(page)
  thumbRequests.length = 0
  await page.getByRole('button', { name: 'カード表示', exact: true }).click()
  await page.getByTestId('recording-card').first().waitFor({ timeout: 15000 })
  await settle(page)
  const requested = thumbRequests.filter((r) => r.id !== TRASH_ID)
  const notSmall = requested.filter((r) => r.query !== '?size=small')
  if (notSmall.length > 0) ng.push(`③ カード（${viewport.name}）の要求のうち小さい版でないもの ${notSmall.length} 件`)
  checkImages(`③ カード ${viewport.name}`, await measure(page))
  await context.close()
}

await finish(ng, browser)
