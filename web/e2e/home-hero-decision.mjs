// ホームの「次に見る 1 本」が、問い合わせの遅れ・空・失敗の組み合わせで、いつ・何に決まるかを
// 実ブラウザで判定する。続きからと完了録画の応答は判定側が保留し、1 本ずつ解放する。
// 片方だけ返った時点ではまだ決めず、決めた後に別の録画へ入れ替わらないことを確かめる。
// 時間の値はログに出すだけで合否に使わない（本番ビルドを絞った回線で測るのは
// performance/home-timeline.mjs）。
//
//   cd web && pnpm build
//   pnpm preview --port 4173 --strictPort &
//   E2E_URL=http://localhost:4173 node e2e/run.mjs home-hero-decision
import { setTimeout as wait } from 'node:timers/promises'

import { ListContinueWatchingResponseItem, ListRecordingsResponseItem } from '../src/api/zod.ts'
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
const ERROR_TEXT = '次に見る録画の取得に失敗しました'
// 片方の応答が届いた後、画面がそれで決めてしまわないかを見る待ち時間。
const SETTLE_MS = 500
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

// 完了録画の方を新しくする。続きからを待たずに完了録画へ切り替える実装は、別の録画を出す。
const continuation = recording(1, '2026-09-01T00:00:00Z', { resumePositionMs: 600_000 })
const newest = recording(2, '2026-10-01T00:00:00Z')
const older = recording(3, '2026-08-01T00:00:00Z')

await validateFixturesOrExit([
  ['continue-watching recording', ListContinueWatchingResponseItem, continuation],
  ['newest finished recording', ListRecordingsResponseItem, newest],
  ['older finished recording', ListRecordingsResponseItem, older],
], ng)

/** FAIL は 500 を返す応答。QueryClient の再試行（既定 3 回）を使い切ってから失敗になる。 */
const FAIL = Symbol('fail')

const CASES = [
  { name: '続きからが先に返る', first: 'continue', continue: [continuation], finished: [older, newest], expect: 1 },
  { name: '完了録画が先に返る', first: 'finished', continue: [continuation], finished: [newest], expect: 1 },
  { name: '続きからが空', first: 'continue', continue: [], finished: [older, newest], expect: 2 },
  { name: '続きからが空で完了録画が先', first: 'finished', continue: [], finished: [newest], expect: 2 },
  { name: '続きからが失敗', first: 'continue', continue: FAIL, finished: [newest], expect: null },
  { name: '完了録画が失敗し続きからがある', first: 'finished', continue: [continuation], finished: FAIL, expect: 1 },
  { name: '完了録画が失敗し続きからが空', first: 'finished', continue: [], finished: FAIL, expect: null },
  // 小さい版は「配信の対象なのにファイルが無い」と 404 になり、本体へは落ちない。主画像は本体を読み直す。
  { name: '小さい版が 404 で本体は 200', first: 'continue', continue: [continuation], finished: [older, newest], expect: 1, smallMissing: true },
]

log(`URL: ${URL_BASE}`)
await verifyBundleMatchesOrExit(URL_BASE, ng)
const browser = await launchBrowser()
const context = await browser.newContext({ viewport: { width: 412, height: 823 }, locale: 'ja-JP', timezoneId: 'Asia/Tokyo' })
// 主役の移り変わりは DOM の変化のたびに記録する。判定の合間に一瞬だけ出た別の録画も拾う。
await context.addInitScript((hero) => {
  window.__heroes = []
  new MutationObserver(() => {
    const href = document.querySelector(`${hero} [data-testid="home-primary-action"]`)?.getAttribute('href')
    if (href && window.__heroes.at(-1)?.href !== href) window.__heroes.push({ href, t: performance.now() })
  }).observe(document, { subtree: true, childList: true, attributes: true })
}, HERO)

for (const testCase of CASES) {
  const page = await context.newPage()
  const gates = Object.fromEntries(['continue', 'finished'].map((key) => {
    const gate = {}
    gate.released = new Promise((resolve) => { gate.release = resolve })
    gate.requested = new Promise((resolve) => { gate.arrive = resolve })
    return [key, gate]
  }))
  const posters = []
  await installApiStubs(page, async ({ path, url, json, route }) => {
    if (path === '/api/events') return sseKeepAlive(route)
    if (/\/api\/media\/recordings\/\d+\/thumbnail$/.test(path)) {
      const size = url.searchParams.get('size')
      if (size === null || size === 'small') posters.push(size === null ? path : `${path}?size=${size}`)
      if (size === 'small' && testCase.smallMissing) return route.fulfill({ status: 404, contentType: 'application/json', body: '{"error":"e2e"}' })
      return route.fulfill({ status: 200, contentType: 'image/svg+xml', body: PIXEL })
    }
    const key = path === '/api/recordings/continue-watching'
      ? 'continue'
      : path === '/api/recordings' && url.searchParams.get('status') === 'finished' ? 'finished' : undefined
    if (key !== undefined) {
      gates[key].arrive()
      await gates[key].released
      const body = testCase[key]
      if (body === FAIL) return route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"e2e"}' })
      return json(body)
    }
    if (path === '/api/capabilities') return json({ live: false, cmDetect: false })
    if (path === '/api/sites') return json(['default'])
    return json([])
  })

  const second = testCase.first === 'continue' ? 'finished' : 'continue'
  const failures = []
  try {
    await page.goto(`${URL_BASE}/?mode=watch`, { waitUntil: 'domcontentloaded' })
    await Promise.all([gates.continue.requested, gates.finished.requested])
    await page.locator(SKELETON).waitFor({ timeout: 10_000 })

    const firstArrived = page.waitForResponse((response) => {
      const url = new URL(response.url())
      return testCase.first === 'continue'
        ? url.pathname === '/api/recordings/continue-watching'
        : url.pathname === '/api/recordings' && url.searchParams.get('status') === 'finished'
    })
    gates[testCase.first].release()
    await firstArrived
    await wait(SETTLE_MS)
    const early = await page.evaluate(() => window.__heroes.map((h) => h.href))
    if (early.length !== 0 || await page.getByText(ERROR_TEXT).count() !== 0 || await page.locator(SKELETON).count() !== 1) {
      failures.push(`片方の応答だけで決めた（主役=${early.join(',') || 'なし'}）`)
    }

    const releasedAt = await page.evaluate(() => performance.now())
    gates[second].release()
    // 失敗はクエリの再試行（1 秒・2 秒・4 秒後）を使い切るまで確定しない。
    if (testCase.expect === null) await page.getByText(ERROR_TEXT).waitFor({ timeout: 20_000 })
    else await page.locator(HERO).waitFor({ timeout: 20_000 })
    await wait(SETTLE_MS)

    const heroes = await page.evaluate(() => window.__heroes)
    const expected = testCase.expect === null ? [] : [`/recordings/${testCase.expect}`]
    if (JSON.stringify(heroes.map((h) => h.href)) !== JSON.stringify(expected)) {
      failures.push(`主役の移り変わりが ${JSON.stringify(heroes.map((h) => h.href))}（期待 ${JSON.stringify(expected)}）`)
    }
    // 412 幅・DPR 1 では、主画像は srcset から小さい版を選ぶ（表示幅 × DPR が 672 以下）。小さい版が読めたら
    // 本体はどの録画も読まず、主役の小さい版を 1 回だけ読む。小さい版が 404 なら本体を 1 回読み直し、
    // 主画像は本体を表示する。新着のカードも小さい版を読むが、主役の録画はカードに出ない。
    const full = posters.filter((poster) => !poster.includes('?'))
    if (testCase.expect !== null) {
      const heroFull = `/api/media/recordings/${testCase.expect}/thumbnail`
      const heroSmall = `${heroFull}?size=small`
      const expectedFull = testCase.smallMissing ? [heroFull] : []
      if (JSON.stringify(full) !== JSON.stringify(expectedFull)) {
        failures.push(`本体のサムネイルの要求が ${JSON.stringify(full)}（期待 ${JSON.stringify(expectedFull)}）`)
      }
      const count = posters.filter((poster) => poster === heroSmall).length
      if (count !== 1) failures.push(`主役の小さい版の要求が ${count} 回（期待 1 回）: ${JSON.stringify(posters)}`)
      const hero = await page.locator(`${HERO} [data-testid="home-hero-thumbnail-image"]`).evaluate((image) => ({
        currentSrc: image.currentSrc, complete: image.complete, naturalWidth: image.naturalWidth,
      }))
      const expectedSrc = testCase.smallMissing ? heroFull : heroSmall
      const chosen = new URL(hero.currentSrc, URL_BASE)
      if (`${chosen.pathname}${chosen.search}` !== expectedSrc) failures.push(`主画像が選んだ URL が ${hero.currentSrc}（期待 ${expectedSrc}）`)
      if (!hero.complete || hero.naturalWidth === 0) failures.push('主画像が表示されていない')
    } else if (full.length !== 0) {
      failures.push(`本体のサムネイルを読んだ: ${JSON.stringify(full)}`)
    }
    const decided = heroes[0] === undefined ? await page.evaluate(() => performance.now()) - SETTLE_MS : heroes[0].t
    log(`  ${testCase.name}: ${testCase.expect === null ? '失敗表示' : `録画 ${testCase.expect}`}、2 本目の解放から ${Math.round(decided - releasedAt)}ms`)
  } catch (error) {
    failures.push(error.message.split('\n')[0])
  }
  ng.push(...failures.map((failure) => `${testCase.name}: ${failure}`))
  // 保留中のハンドラを残して閉じないよう、両方を解放してから閉じる。
  gates.continue.release()
  gates.finished.release()
  await page.unrouteAll({ behavior: 'ignoreErrors' })
  await page.close()
}

await finish(ng, browser)
