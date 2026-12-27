// 長いプロファイル名を持つエンコード状態のバッジが、録画のカード・行・詳細の幅を越えないことを
// 実ブラウザで測る（issue #2750）。状態の文言は必ず全部見え、削ってよいのは名前だけである。
// jsdom はレイアウトを計算しないので、はみ出しも省略も原理的に測れない。
//
//   cd web && corepack pnpm build
//   corepack pnpm preview --port 4173 --strictPort &
//   E2E_URL=http://localhost:4173 node e2e/run.mjs recording-encode-badge-overflow
import { ListRecordingsResponseItem } from '../src/api/zod.ts'
import {
  finish,
  fontsSettled,
  installApiStubs,
  launchBrowser,
  log,
  recordingMedia,
  sseKeepAlive,
  validateFixturesOrExit,
  verifyBundleMatchesOrExit,
} from './lib.mjs'

const BASE = process.env.E2E_URL ?? 'http://localhost:4173'
/** 表示枠。md（768）と lg（1024）はレイアウトが変わる境目なので、前後の両方を測る。 */
const WIDTHS = [320, 360, 390, 767, 768, 1023, 1024, 1280]
/** ハイフンも空白も無く、折り返せる位置を持たない 128 文字の名前。 */
const LONG_PROFILE = 'h264_vaapi_'.repeat(12).slice(0, 128)
const REVIEW = 'チャプターの確認待ち'
const ng = []

function recording(id, title, encodeStatus, overrides = {}) {
  return {
    id,
    site: 'takamatsu',
    source: 'manual',
    serviceName: 'ＯＨＫ',
    channelType: 'GR',
    channel: '27',
    networkId: 32678,
    serviceId: 5168,
    eventId: id,
    title,
    startAt: new Date(Date.UTC(2026, 11, 4, 12, 0, 0) - id * 60_000).toISOString(),
    durationMs: 1_800_000,
    status: 'finished',
    keepOriginal: 'always',
    encodeProfiles: encodeStatus.map(({ profile }) => profile),
    encodeStatus,
    media: recordingMedia(id, []),
    cmDetection: { state: 'disabled' },
    createdAt: '2026-12-04T12:30:00Z',
    sizeBytes: 1_000_000_000,
    ...overrides,
  }
}

const cmcut = recording(1, '実際の名前の確認待ち', [{ profile: 'h264_vaapi_cmcut', state: 'awaiting_review' }])
const long = recording(2, '長い名前の確認待ち', [{ profile: LONG_PROFILE, state: 'awaiting_review' }])
const mixed = recording(3, '複数の状態', [
  { profile: `${LONG_PROFILE.slice(0, 127)}1`, state: 'queued' },
  { profile: `${LONG_PROFILE.slice(0, 127)}2`, state: 'running' },
  { profile: `${LONG_PROFILE.slice(0, 127)}3`, state: 'failed' },
])
const longNames = recording(4, '長い局名と site 名', [{ profile: 'h264', state: 'failed' }], {
  site: 'takamatsu_recording_site_with_a_long_name',
  serviceName: '瀬戸内海放送デジタルテレビジョン臨時サブチャンネル',
})
const recordings = [cmcut, long, mixed, longNames]

const apiHandler = async ({ path, url, json, route }) => {
  if (path === '/api/events') return sseKeepAlive(route)
  if (path === '/api/sites') return json(['takamatsu', longNames.site])
  if (path === '/api/capabilities') return json({ live: true, cmDetect: false })
  if (path === '/api/encode-queue') return json({ queued: 1, running: 1, awaitingReview: 2 })
  if (path === '/api/recordings') {
    const state = url.searchParams.get('encodeState')
    return json(state === null ? recordings : recordings.filter((r) => r.encodeStatus.some((s) => s.state === state)))
  }
  const detail = /^\/api\/recordings\/(\d+)$/.exec(path)
  if (detail) return json(recordings.find((r) => r.id === Number(detail[1])))
  if (/^\/api\/media\/recordings\/\d+\/thumbnail$/.test(path)) {
    return route.fulfill({ status: 200, contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="672" height="378"/>' })
  }
  return json([])
}

/**
 * measure は枠（カード・行・詳細の行）ごとに、中の項目が枠の内容領域を越えた量と、
 * 状態の文言・名前の見え方を返す。
 */
const measure = (frames) =>
  frames.map((frame) => {
    const box = frame.getBoundingClientRect()
    const style = getComputedStyle(frame)
    const right = box.right - Number.parseFloat(style.paddingRight) - Number.parseFloat(style.borderRightWidth)
    const metadata = frame.querySelector('[data-testid="recording-row-metadata"]')
    const badges = [...frame.querySelectorAll('[data-testid="encode-status-badge"]')]
    const items = [...(metadata?.children ?? []), ...badges]
    const clipped = (el) => el.scrollWidth > el.clientWidth || el.scrollHeight > el.clientHeight
    return {
      title: frame.textContent.slice(0, 16),
      over: Math.max(0, ...items.map((el) => el.getBoundingClientRect().right - right)),
      badges: badges.map((badge) => {
        const [state, name] = badge.children
        const b = badge.getBoundingClientRect()
        const s = (state ?? badge).getBoundingClientRect()
        return {
          state: state?.textContent,
          stateVisible: state !== undefined && !clipped(state) && s.left >= b.left && s.right <= b.right + 0.5,
          name: name?.textContent,
          nameClipped: name !== undefined && clipped(name),
        }
      }),
    }
  })

function judge(label, frames, pageOver) {
  if (pageOver > 0) ng.push(`${label}: ページが横に ${pageOver}px スクロールする`)
  for (const frame of frames) {
    if (frame.over > 0.5) ng.push(`${label}: 「${frame.title}」の項目が枠を ${Math.round(frame.over)}px 越える`)
    if (frame.badges.length === 0) ng.push(`${label}: 「${frame.title}」にエンコードのバッジが無い`)
    for (const badge of frame.badges) {
      if (!badge.stateVisible) ng.push(`${label}: 「${frame.title}」の状態「${badge.state ?? '(要素なし)'}」が全部は見えない`)
    }
  }
}

const pageOverflow = (page) =>
  page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)

log(`URL: ${BASE}`)
await validateFixturesOrExit(recordings.map((r) => [r.title, ListRecordingsResponseItem, r]), ng)
await verifyBundleMatchesOrExit(BASE, ng)
const browser = await launchBrowser(
  'chromium',
  process.env.E2E_CHROME_PATH ? { executablePath: process.env.E2E_CHROME_PATH } : undefined,
)

async function newPage(width, view) {
  const touch = width < 768
  const context = await browser.newContext({
    viewport: { width, height: 844 }, isMobile: touch, hasTouch: touch, locale: 'ja-JP', timezoneId: 'Asia/Tokyo',
  })
  await context.addInitScript((value) => localStorage.setItem('rokuban:recordings:view', value), view)
  const page = await context.newPage()
  page.on('pageerror', (error) => ng.push(`pageerror ${width}px ${view}: ${error.message}`))
  await installApiStubs(page, apiHandler)
  return page
}

log('\n=== ① 一覧（カード・行）で、項目が枠を越えず、状態が全部見える ===')
for (const view of ['card', 'list']) {
  for (const width of WIDTHS) {
    const page = await newPage(width, view)
    await page.goto(`${BASE}/recordings`, { waitUntil: 'domcontentloaded' })
    const metadata = page.getByTestId('recording-row-metadata')
    await metadata.nth(recordings.length - 1).waitFor({ state: 'visible', timeout: 15_000 })
    await fontsSettled(page)
    const frames = await page.locator('main li > div').evaluateAll(measure)
    const label = `① ${width}px ${view}`
    log(`  ${label}: ${JSON.stringify(frames.map((f) => ({ over: Math.round(f.over), clipped: f.badges.map((b) => b.nameClipped) })))}`)
    if (frames.length !== recordings.length) ng.push(`${label}: 枠が ${frames.length} 個（期待 ${recordings.length}）`)
    judge(label, frames, await pageOverflow(page))
    if (frames[0]?.badges[0]?.state !== `${REVIEW}:`) ng.push(`${label}: 確認待ちの状態が先頭に無い`)
    // 省略してよいのは入り切らない名前だけ。360px の 2 列のカードでも、実際の名前は全部見える。
    if (width >= 360 && frames[0]?.badges[0]?.nameClipped !== false) ng.push(`${label}: h264_vaapi_cmcut が省略された`)
    await page.context().close()
  }
}

log('\n=== ② 確認待ちの絞り込みから詳細へ進み、記録タブで名前の全文を読める ===')
for (const width of [360, 1280]) {
  const page = await newPage(width, 'card')
  await page.goto(`${BASE}/recordings`, { waitUntil: 'domcontentloaded' })
  await page.getByRole('button', { name: '確認待ち 2件' }).click()
  await page.getByText(mixed.title).waitFor({ state: 'detached', timeout: 15_000 })
  await page.getByRole('link', { name: long.title }).click()
  const badge = page.getByRole('button', { name: 'エンコード状態を記録タブで見る' })
  await badge.waitFor({ state: 'visible', timeout: 15_000 })
  await fontsSettled(page)
  const header = await page.getByTestId('recording-title-row').evaluateAll(measure)
  judge(`② ${width}px 詳細の見出し`, header, await pageOverflow(page))
  await badge.click()
  const row = page.getByTestId('recording-diagnostic-row').filter({ hasText: REVIEW })
  await row.waitFor({ state: 'visible', timeout: 15_000 })
  const record = await row.evaluateAll(measure)
  log(`  ${width}px: 見出し=${JSON.stringify(header[0]?.badges)}, 記録=${JSON.stringify(record[0]?.badges)}`)
  judge(`② ${width}px 記録タブ`, record, await pageOverflow(page))
  const full = record[0]?.badges[0]
  if (full?.name !== LONG_PROFILE || full.nameClipped) ng.push(`② ${width}px: 記録タブで名前の全文が見えない`)
  await page.context().close()
}

await finish(ng, browser)
