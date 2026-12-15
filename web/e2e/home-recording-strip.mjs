// ホームの「見る」で、録画中の行が主役と新着に押し下げられないかと、主役が遅い・失敗するときに
// 行がいつ出るかを実ブラウザで判定する。続きからと完了録画の応答は判定側が保留する。
// 時刻は主役・行・失敗表示の前後関係と、待ちの上限（2 秒）の下限だけを合否に使う。
// 主役の問い合わせが失敗するときも、行は同じ上限で出る（最初の失敗では出さない）。
// 回線と CPU を絞った本番ビルドの CLS は performance/home-timeline.mjs が測る。
//
//   cd web && pnpm build
//   pnpm preview --port 4173 --strictPort &
//   E2E_URL=http://localhost:4173 node e2e/run.mjs home-recording-strip
import { setTimeout as wait } from 'node:timers/promises'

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

const URL_BASE = process.env.E2E_URL ?? 'http://localhost:4173'
const SKELETON = '[aria-label="次に見る録画を読み込み中"]'
const HERO = 'section[aria-label="次に見る 1 本"]'
const STRIP = '[data-testid="home-recording-strip"]'
const ERROR_TEXT = '次に見る録画の取得に失敗しました'
// 録画中の行が主役を待つ上限（home-watch.tsx の HOME_RECORDING_STRIP_HERO_WAIT_MS と同じ値を手で写す。
// tsx は import できないので、変えるときは両方を直す）。
const HERO_WAIT_MS = 2_000
// 主役を上限より短く遅らせる時間。録画中の応答の後、この分だけ主役の応答を保留する。
const SHORT_HOLD_MS = 500
// 行が出た後の、画像とフォントの読み込みを待つ時間。
const SETTLE_MS = 1_500
// 主役と新着に押し下げられたとみなす移動量。押し下げなら主役と新着の高さ（数百 px）動く。
// フォントの差し替えで動く数 px は許す。
const PUSHED_PX = 40
const PIXEL = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="9"><rect width="16" height="9" fill="#31506b"/></svg>',
)
const ng = []

function recording(id, startAt, extra = {}) {
  return {
    id, site: 'default', source: 'manual', serviceName: 'テスト局', channelType: 'GR', channel: '27',
    networkId: 32678, serviceId: 5168, eventId: id, title: `録画 ${id}`, startAt, durationMs: 1_800_000,
    status: 'finished', keepOriginal: 'always', media: recordingMedia(id), cmDetection: { state: 'disabled' },
    startedAt: startAt, endedAt: startAt, createdAt: startAt, sizeBytes: 100, ...extra,
  }
}

// 主役は最も新しい完了録画。残りは「ほかの新着」の棚に並ぶ。
const finished = [1, 2, 3, 4, 5].map((id) => recording(id, `2026-10-0${id}T00:00:00Z`))
const inProgress = recording(9, '2026-10-09T00:00:00Z', { status: 'recording', endedAt: undefined, sizeBytes: undefined })

await validateFixturesOrExit([
  ...finished.map((item) => [`finished recording ${item.id}`, ListRecordingsResponseItem, item]),
  ['recording in progress', ListRecordingsResponseItem, inProgress],
], ng)

log(`URL: ${URL_BASE}`)
await verifyBundleMatchesOrExit(URL_BASE, ng)
const browser = await launchBrowser()
const context = await browser.newContext({ viewport: { width: 412, height: 823 }, locale: 'ja-JP', timezoneId: 'Asia/Tokyo' })
// 骨組み・主役・録画中の行・失敗表示が最初に見えた時刻と、録画中の行の位置を DOM の変化のたびに記録する。
await context.addInitScript(({ skeleton, hero, strip, errorText }) => {
  const seen = { skeleton: null, hero: null, strip: null, error: null }
  window.__home = {
    seen, stripTop: null, stripTopNow: null, stripWithSkeleton: false, stripWithError: false, cls: 0, continueFetches: [],
  }
  // 続きからを取りに行った時刻（再試行を含む）を、行が出た時刻と同じ時計で記録する。
  const originalFetch = window.fetch
  window.fetch = (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (new URL(url, location.href).pathname === '/api/recordings/continue-watching') {
      window.__home.continueFetches.push(performance.now())
    }
    return originalFetch(input, init)
  }
  const check = () => {
    const now = performance.now()
    if (seen.skeleton === null && document.querySelector(skeleton)) seen.skeleton = now
    if (seen.hero === null && document.querySelector(hero)) seen.hero = now
    const alert = [...document.querySelectorAll('[role="alert"]')].some((node) => node.textContent?.includes(errorText))
    if (seen.error === null && alert) seen.error = now
    const node = document.querySelector(strip)
    if (!node) return
    const top = node.getBoundingClientRect().top + window.scrollY
    if (seen.strip === null) {
      seen.strip = now
      window.__home.stripTop = top
      window.__home.stripWithSkeleton = document.querySelector(skeleton) !== null
      window.__home.stripWithError = alert
    }
    window.__home.stripTopNow = top
  }
  new MutationObserver(check).observe(document, { subtree: true, childList: true, attributes: true })
  document.addEventListener('load', check, true)
  new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) if (!entry.hadRecentInput) window.__home.cls += entry.value
  }).observe({ type: 'layout-shift', buffered: true })
}, { skeleton: SKELETON, hero: HERO, strip: STRIP, errorText: ERROR_TEXT })

/**
 * 1 ケースを開く。主役の 2 本（続きから・完了録画）は hold が返す Promise が解けるまで保留し、
 * 録画中は即答する。continueFails なら続きからは毎回 500 を返し、完了録画も保留せずに即答する
 * （hold は使わない）。
 */
async function openHome({ hold, continueFails = false }) {
  const page = await context.newPage()
  let recordingAnswered
  const recordingDone = new Promise((resolve) => { recordingAnswered = resolve })
  let releaseAll
  const released = new Promise((resolve) => { releaseAll = resolve })
  await installApiStubs(page, async ({ path, url, json, route }) => {
    if (path === '/api/events') return sseKeepAlive(route)
    if (/\/api\/media\/recordings\/\d+\/thumbnail$/.test(path)) {
      return route.fulfill({ status: 200, contentType: 'image/svg+xml', body: PIXEL })
    }
    if (path === '/api/recordings/continue-watching') {
      if (continueFails) return route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"e2e"}' })
      await Promise.race([hold(recordingDone), released])
      return json([])
    }
    if (path === '/api/recordings') {
      const status = url.searchParams.get('status')
      if (status === 'recording') {
        await json([inProgress])
        recordingAnswered()
        return
      }
      if (status === 'finished') {
        if (!continueFails) await Promise.race([hold(recordingDone), released])
        return json(finished)
      }
      return json([])
    }
    if (path === '/api/capabilities') return json({ live: false, cmDetect: false })
    if (path === '/api/sites') return json(['default'])
    return json([])
  })
  await page.goto(`${URL_BASE}/?mode=watch`, { waitUntil: 'domcontentloaded' })
  const state = () => page.evaluate(() => structuredClone(window.__home))
  const close = async () => {
    // 保留中のハンドラを残して閉じないよう、解放してから閉じる。
    releaseAll()
    await page.unrouteAll({ behavior: 'ignoreErrors' })
    await page.close()
  }
  return { page, state, close }
}

async function check(name, run) {
  const failures = []
  try {
    await run(failures)
  } catch (error) {
    failures.push(error.message.split('\n')[0])
  }
  ng.push(...failures.map((failure) => `${name}: ${failure}`))
}

// ① 主役が上限より短く遅れる。録画中の応答が先に届いても、行は主役と同時に出て、押し下げられない。
await check('主役が少し遅れる', async (failures) => {
  const home = await openHome({ hold: async (recordingDone) => { await recordingDone; await wait(SHORT_HOLD_MS) } })
  try {
    await home.page.locator(STRIP).waitFor({ timeout: 10_000 })
    await home.page.locator(HERO).waitFor({ timeout: 10_000 })
    await wait(SETTLE_MS)
    const s = await home.state()
    if (s.seen.hero === null || s.seen.strip < s.seen.hero) {
      failures.push(`録画中の行が主役より先に出た（行 ${Math.round(s.seen.strip)}ms、主役 ${Math.round(s.seen.hero)}ms）`)
    }
    const moved = s.stripTopNow - s.stripTop
    if (Math.abs(moved) >= PUSHED_PX) failures.push(`録画中の行が出た後に ${Math.round(moved)}px 動いた`)
    log(`  主役が少し遅れる: 行と主役の差 ${Math.round(s.seen.strip - s.seen.hero)}ms、行の移動 ${Math.round(moved)}px、CLS ${s.cls.toFixed(3)}`)
  } finally {
    await home.close()
  }
})

// ② 主役が上限を越えて遅れる。行は骨組みの間に上限の後で出る。主役が後から出ると行は押し下げられる（記録だけ）。
await check('主役が上限を越えて遅れる', async (failures) => {
  let releaseHero
  const heroReleased = new Promise((resolve) => { releaseHero = resolve })
  const home = await openHome({ hold: () => heroReleased })
  try {
    await home.page.locator(STRIP).waitFor({ timeout: 10_000 })
    const before = await home.state()
    if (before.seen.hero !== null) failures.push('主役が録画中の行より先に出た')
    if (!before.stripWithSkeleton) failures.push('録画中の行が骨組みの間に出なかった')
    const waited = before.seen.strip - before.seen.skeleton
    if (waited < HERO_WAIT_MS - 100) failures.push(`録画中の行が上限より早く出た（骨組みから ${Math.round(waited)}ms）`)
    releaseHero()
    await home.page.locator(HERO).waitFor({ timeout: 10_000 })
    await wait(SETTLE_MS)
    const after = await home.state()
    log(`  主役が上限を越えて遅れる: 骨組みから ${Math.round(waited)}ms で行、主役の後の行の移動 ${Math.round(after.stripTopNow - after.stripTop)}px、CLS ${after.cls.toFixed(3)}`)
  } finally {
    await home.close()
  }
})

// ③ 主役の問い合わせが失敗する。失敗しても行は上限（②と同じ）で出る。最初の失敗（数十 ms 後）では出さない。
// 続きからだけが 500 を返し、完了録画は即答する。再試行（1 秒後から）の間は続きからが未解決なので主役は
// 決まらず、骨組みが残る。再試行を使い切る（react-query の既定で約 7 秒後）と続きからが失敗になり、
// 主役が null になって失敗表示が出て、骨組みは消える。「再試行を使い切るまで待つ」実装は、行が失敗表示と
// 同時かその後に出るので、stripWithError か stripWithSkeleton の判定で落ちる。
// 行は上限（約 2 秒）で出るので、行を待つ 10 秒の waitFor には収まる。
await check('主役の問い合わせが失敗する', async (failures) => {
  const home = await openHome({ continueFails: true })
  try {
    await home.page.locator(STRIP).waitFor({ timeout: 10_000 })
    const s = await home.state()
    if (s.stripWithError) failures.push('失敗表示が録画中の行より先に出た')
    if (!s.stripWithSkeleton) failures.push('録画中の行が骨組みの間に出なかった')
    const waited = s.seen.strip - s.seen.skeleton
    if (waited < HERO_WAIT_MS - 100) failures.push(`録画中の行が上限より早く出た（骨組みから ${Math.round(waited)}ms）`)
    log(`  主役の問い合わせが失敗する: 骨組みから ${Math.round(waited)}ms で行、行が出た時点の続きからの要求 ${s.continueFetches.filter((t) => t <= s.seen.strip).length} 本`)
  } finally {
    await home.close()
  }
})

await finish(ng, browser)
