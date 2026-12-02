import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'

import { ListRecordingsResponseItem } from '../src/api/zod.ts'
import { apiHandler, fixturePairs, recordings } from './design-fixtures.mjs'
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
const ng = []

const routeExports = [
  ['home', 'HomePage'],
  ['programs', 'ProgramsPage'],
  ['search', 'SearchPage'],
  ['rules', 'RulesPage'],
  ['series', 'SeriesPage'],
  ['cm-logos', 'CMLogosPage'],
  ['cm-logo-station', 'CMLogoStationPage'],
  ['reservations', 'ReservationsPage'],
  ['reservation-detail', 'ReservationDetailPage'],
  ['recordings', 'RecordingsPage'],
  ['recording-detail', 'RecordingDetailPage'],
  ['series-hub', 'SeriesHubPage'],
  ['live', 'LivePage'],
]

const previousWindowFrom = new Date(
  new Date('2026-08-12T00:00:00+09:00').getTime() - 24 * 60 * 60_000,
).toISOString()
const nextWindowFrom = new Date(
  new Date('2026-08-13T00:00:00+09:00').getTime() - 24 * 60 * 60_000,
).toISOString()
const previousWindowRecording = {
  ...recordings[1],
  id: 991,
  title: '前の時間窓の録画',
  startAt: new Date('2026-08-12T23:40:00+09:00').toISOString(),
  durationMs: 60 * 60_000,
  createdAt: new Date('2026-08-12T23:40:00+09:00').toISOString(),
  media: recordingMedia(991, ['hevc-1080p']),
}
const nextWindowRecording = {
  ...recordings[1],
  id: 992,
  title: '新しい窓の録画',
  startAt: new Date('2026-08-13T02:00:00+09:00').toISOString(),
  createdAt: new Date('2026-08-13T02:00:00+09:00').toISOString(),
  media: recordingMedia(992, ['hevc-1080p']),
}

function exportedNames(source) {
  const names = []
  for (const match of source.matchAll(/\bexport\s*\{([^}]+)\}/g)) {
    for (const entry of match[1].split(',')) {
      const parts = entry.trim().split(/\s+as\s+/)
      names.push(parts.at(-1)?.trim())
    }
  }
  return names.filter(Boolean)
}

function check(condition, message) {
  if (condition) log(`  OK: ${message}`)
  else ng.push(message)
}

async function waitUntil(predicate, message, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(`待機がタイムアウト: ${message}`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

function trackScripts(page) {
  const requested = []
  const pending = new Set()
  page.on('request', (request) => {
    const url = new URL(request.url())
    if (!url.pathname.endsWith('.js')) return
    requested.push(url.pathname)
    pending.add(request)
  })
  const settled = (request) => pending.delete(request)
  page.on('requestfinished', settled)
  page.on('requestfailed', settled)
  return { requested, pending }
}

async function waitForScriptsSettled(tracker) {
  await waitUntil(() => tracker.pending.size === 0, 'JavaScript requests to settle')
}

function requestCount(tracker, asset) {
  return tracker.requested.filter((url) => url.endsWith(`/${asset}`)).length
}

async function installFixtures(page, {
  liveEnabled = false,
  holdNewTimeline = false,
  timelineState,
} = {}) {
  const designHandler = apiHandler({ emptyHome: true })
  let resolveCapabilities
  const capabilitiesSettled = new Promise((resolve) => { resolveCapabilities = resolve })
  await installApiStubs(page, async (args) => {
    const { path: pathname, url, json, route } = args
    if (pathname === '/api/events') return sseKeepAlive(route)
    if (pathname === '/api/capabilities') {
      await json({ live: liveEnabled, cmDetect: false })
      resolveCapabilities()
      return
    }
    if (pathname === '/api/recordings/12/chapters') {
      return json({
        version: 'auto-editor-fixture',
        detectionPending: false,
        source: 'auto',
        spans: [],
      })
    }
    if (pathname === '/api/recordings' && url.searchParams.get('limit') === '200') {
      const status = url.searchParams.get('status')
      const from = url.searchParams.get('from')
      if (timelineState && (status === 'finished' || status === 'failed')) {
        if (from === timelineState.nextWindowFrom && holdNewTimeline) {
          timelineState.pending += 1
          await new Promise((resolve) => timelineState.waiters.push(resolve))
          return json(status === 'finished' ? [timelineState.nextWindowRecording] : [])
        }
        if (from === timelineState.previousWindowFrom) {
          return json(status === 'finished' ? [timelineState.previousWindowRecording] : [])
        }
      }
    }
    return designHandler(args)
  })
  return { capabilitiesSettled }
}

async function failFast(browser) {
  if (ng.length > 0) await finish(ng, browser)
}

async function main() {
  log('\n=== 契約検証: API fixture ===')
  await validateFixturesOrExit([
    ...fixturePairs,
    ['previousWindowRecording', ListRecordingsResponseItem, previousWindowRecording],
    ['nextWindowRecording', ListRecordingsResponseItem, nextWindowRecording],
  ], ng)

  // Build inspection deliberately follows fixture-only validation so `pnpm e2e:fixtures`
  // can run without a production dist directory.
  const assetsDir = path.join(process.cwd(), 'dist', 'assets')
  const assetFiles = readdirSync(assetsDir).filter((name) => name.endsWith('.js'))
  const assetsByExport = new Map()
  for (const filename of assetFiles) {
    const source = readFileSync(path.join(assetsDir, filename), 'utf8')
    for (const name of exportedNames(source)) assetsByExport.set(name, filename)
  }
  const missingExports = routeExports.filter(([, exportName]) => !assetsByExport.has(exportName))
  const homeOpsAsset = assetsByExport.get('HomeOpsView')
  const editorAsset = assetsByExport.get('RecordingChapterEditor')
  for (const [label, found] of [
    ...routeExports.map(([name, exportName]) => [`${name} (${exportName})`, assetsByExport.get(exportName)]),
    ['home-ops (HomeOpsView)', homeOpsAsset],
    ['chapter editor (RecordingChapterEditor)', editorAsset],
  ]) {
    check(found !== undefined, `production output has a dedicated exported module for ${label}`)
  }
  if (missingExports.length > 0 || !homeOpsAsset || !editorAsset) {
    await finish(ng)
  }
  await failFast()

  const unvisitedRouteAssets = routeExports
    .filter(([name]) => name !== 'home')
    .map(([, exportName]) => assetsByExport.get(exportName))
    .filter(Boolean)
  const uniqueUnvisitedRouteAssets = [...new Set(unvisitedRouteAssets)]
  check(uniqueUnvisitedRouteAssets.length > 0, 'unvisited page asset inventory is non-empty')
  await failFast()

  log('\n=== 配信 bundle と dist の一致 ===')
  await verifyBundleMatchesOrExit(URL_BASE, ng)
  await failFast()

  const browser = await launchBrowser()
  try {
    log('\n=== 初期要求から未訪問画面を除く ===')
    let context = await browser.newContext()
    let page = await context.newPage()
    let scripts = trackScripts(page)
    const disabledFeatureFixtures = await installFixtures(page)
    await page.goto(URL_BASE, { waitUntil: 'domcontentloaded' })
    await page.getByTestId('home-mode-toggle').waitFor({ timeout: 15_000 })
    await page.getByRole('heading', { name: 'ホーム' }).waitFor()
    await disabledFeatureFixtures.capabilitiesSettled
    await waitForScriptsSettled(scripts)
    const loadedUnvisited = uniqueUnvisitedRouteAssets.filter(
      (asset) => requestCount(scripts, asset) > 0,
    )
    check(
      requestCount(scripts, assetsByExport.get('HomePage')) > 0,
      'home implementation loads for the initial route',
    )
    check(
      loadedUnvisited.length === 0,
      `home initial request loaded no unvisited route chunks${loadedUnvisited.length ? `: ${loadedUnvisited.join(', ')}` : ''}`,
    )
    check(requestCount(scripts, homeOpsAsset) === 0, 'home operations module is absent before opening 管理')
    check(requestCount(scripts, editorAsset) === 0, 'chapter editor module is absent before entering edit mode')
    check(await page.getByRole('link', { name: 'ライブ' }).count() === 0, 'disabled live feature has no navigation item')
    log(`  初期 JavaScript requests: ${scripts.requested.length}; 未訪問の route module: ${uniqueUnvisitedRouteAssets.length}`)
    await failFast(browser)

    log('\n=== 管理本文は切替時に読み込む ===')
    await page.getByTestId('home-mode-toggle').getByRole('link', { name: '管理' }).click()
    await page.getByText('表示できる項目がありません').waitFor({ timeout: 10_000 })
    await waitForScriptsSettled(scripts)
    check(requestCount(scripts, homeOpsAsset) === 1, 'management module loads on the first mode switch')
    await page.getByTestId('home-mode-toggle').getByRole('link', { name: '見る' }).click()
    await page.getByTestId('home-mode-toggle').getByRole('link', { name: '管理' }).click()
    await page.getByText('表示できる項目がありません').waitFor()
    check(requestCount(scripts, homeOpsAsset) === 1, 'revisiting management reuses its loaded module')
    await page.goto(`${URL_BASE}/live`, { waitUntil: 'domcontentloaded' })
    await page.getByText('この環境ではライブ視聴が無効です').waitFor()
    check(new URL(page.url()).pathname === '/live', 'direct disabled live URL remains a handled route')

    await page.getByRole('link', { name: 'ホーム' }).first().click()
    await page.getByTestId('home-mode-toggle').waitFor()
    await page.getByRole('link', { name: '録画' }).first().click()
    await page.getByRole('heading', { name: '録画' }).waitFor()
    await waitForScriptsSettled(scripts)
    const recordingsAsset = assetsByExport.get('RecordingsPage')
    check(requestCount(scripts, recordingsAsset) === 1, 'SPA navigation loads the recordings module')
    await page.goBack()
    await page.getByTestId('home-mode-toggle').waitFor()
    await page.goForward()
    await page.getByRole('heading', { name: '録画' }).waitFor()
    check(requestCount(scripts, recordingsAsset) === 1, 'back and forward reuse the loaded recordings module')
    await page.goto(`${URL_BASE}/recordings?tab=trash`, { waitUntil: 'domcontentloaded' })
    await page.getByRole('heading', { name: '録画' }).waitFor()
    check(new URL(page.url()).searchParams.get('tab') === 'trash', 'direct URL preserves its validated query')
    await context.close()
    await failFast(browser)

    log('\n=== 詳細画面では編集 chunk を読み込まず、開いたときだけ使う ===')
    context = await browser.newContext()
    page = await context.newPage()
    scripts = trackScripts(page)
    await installFixtures(page)
    await page.goto(`${URL_BASE}/recordings/12`, { waitUntil: 'domcontentloaded' })
    await page.getByRole('heading', { name: '録画の詳細' }).waitFor()
    await page.getByText('クラシック音楽館').first().waitFor()
    await waitForScriptsSettled(scripts)
    check(requestCount(scripts, assetsByExport.get('RecordingDetailPage')) === 1, 'direct detail URL loads the detail module')
    check(requestCount(scripts, editorAsset) === 0, 'detail view does not request editor code')

    let releaseEditor
    let editorRequestCount = 0
    const editorGate = new Promise((resolve) => { releaseEditor = resolve })
    await page.route(`**/${editorAsset}`, async (route) => {
      editorRequestCount += 1
      if (editorRequestCount === 1) await editorGate
      await route.continue()
    })
    await page.getByRole('button', { name: '再生設定' }).click()
    await page.getByRole('menuitem', { name: 'チャプターを直す' }).click()
    await waitUntil(() => editorRequestCount === 1, 'editor chunk request to start')
    const confirmWhileLoading = page.getByRole('button', { name: 'このまま確認' })
    await confirmWhileLoading.waitFor()
    check(await confirmWhileLoading.isDisabled(), 'confirm action stays disabled while the editor module is pending')
    check(await page.getByTestId('chapter-span-list').count() === 0, 'editor body is absent while its chunk is held')
    releaseEditor()
    await page.getByTestId('chapter-span-list').waitFor({ timeout: 10_000 })
    await waitForScriptsSettled(scripts)
    check(await confirmWhileLoading.isEnabled(), 'confirm action enables after editor commands and status register')
    check(requestCount(scripts, editorAsset) === 1, 'editor chunk loads once when edit mode opens')
    await context.close()
    await failFast(browser)

    log('\n=== ルート chunk の失敗は明示的な再読み込みで回復する ===')
    context = await browser.newContext()
    page = await context.newPage()
    scripts = trackScripts(page)
    await installFixtures(page)
    let routeRequestCount = 0
    const detailAsset = assetsByExport.get('RecordingDetailPage')
    await page.route(`**/${detailAsset}`, async (route) => {
      routeRequestCount += 1
      if (routeRequestCount === 1) {
        await route.fulfill({ status: 503, contentType: 'text/javascript', body: '/* test failure */' })
      } else {
        await route.continue()
      }
    })
    await page.goto(`${URL_BASE}/recordings/12`, { waitUntil: 'domcontentloaded' })
    await page.getByText('画面の読み込みに失敗しました').waitFor({ timeout: 10_000 })
    check(await page.getByRole('navigation', { name: '主ナビゲーション' }).count() > 0, 'route error leaves the application shell available')
    await page.getByRole('button', { name: '再読み込み' }).click()
    await page.getByRole('heading', { name: '録画の詳細' }).waitFor({ timeout: 15_000 })
    await page.getByText('クラシック音楽館').first().waitFor()
    check(routeRequestCount === 2, `route retry made a second chunk request (${routeRequestCount})`)
    await context.close()
    await failFast(browser)

    log('\n=== 管理本文の chunk 失敗は shell を残して再読み込みする ===')
    context = await browser.newContext()
    page = await context.newPage()
    scripts = trackScripts(page)
    await installFixtures(page)
    let opsRequestCount = 0
    await page.route(`**/${homeOpsAsset}`, async (route) => {
      opsRequestCount += 1
      if (opsRequestCount === 1) {
        await route.fulfill({ status: 503, contentType: 'text/javascript', body: '/* test failure */' })
      } else {
        await route.continue()
      }
    })
    await page.goto(URL_BASE, { waitUntil: 'domcontentloaded' })
    await page.getByTestId('home-mode-toggle').waitFor()
    await page.getByTestId('home-mode-toggle').getByRole('link', { name: '管理' }).click()
    await page.getByText('管理画面を読み込めませんでした').waitFor({ timeout: 10_000 })
    check(await page.getByTestId('home-mode-toggle').count() > 0, 'nested module error leaves the mode toggle available')
    await page.getByRole('button', { name: '再読み込み' }).click()
    await page.getByText('表示できる項目がありません').waitFor({ timeout: 15_000 })
    check(opsRequestCount === 2, `nested retry made a second chunk request (${opsRequestCount})`)
    check(
      await page.getByTestId('home-mode-toggle').getByRole('link', { name: '管理' }).getAttribute('aria-current') === 'page',
      'mode remains on 管理 after the recovery reload',
    )
    await context.close()
    await failFast(browser)

    log('\n=== 有効なライブ入口も画面訪問時にだけ chunk を取得する ===')
    context = await browser.newContext()
    page = await context.newPage()
    scripts = trackScripts(page)
    const enabledFeatureFixtures = await installFixtures(page, { liveEnabled: true })
    await page.goto(URL_BASE, { waitUntil: 'domcontentloaded' })
    await page.getByTestId('home-mode-toggle').waitFor()
    await enabledFeatureFixtures.capabilitiesSettled
    const liveAsset = assetsByExport.get('LivePage')
    await page.getByRole('link', { name: 'ライブ' }).first().waitFor({ state: 'visible', timeout: 10_000 })
    check(await page.getByRole('link', { name: 'ライブ' }).count() > 0, 'enabled live feature has a navigation item')
    check(requestCount(scripts, liveAsset) === 0, 'enabled live page code is absent on home')
    await page.getByRole('link', { name: 'ライブ' }).first().click()
    await page.getByRole('heading', { name: 'ライブ' }).waitFor()
    check(requestCount(scripts, liveAsset) === 1, 'live module loads when its route is visited')
    await context.close()
    await failFast(browser)

    log('\n=== 日付をまたいだ管理モード復帰は旧時間軸を保って新窓へ進む ===')
    const timelineState = {
      previousWindowFrom,
      nextWindowFrom,
      pending: 0,
      waiters: [],
      previousWindowRecording,
      nextWindowRecording,
    }

    context = await browser.newContext({ timezoneId: 'Asia/Tokyo' })
    page = await context.newPage()
    scripts = trackScripts(page)
    await page.clock.install({ time: new Date('2026-08-12T23:59:30+09:00') })
    await installFixtures(page, { holdNewTimeline: true, timelineState })
    await page.goto(`${URL_BASE}/?mode=ops`, { waitUntil: 'domcontentloaded' })
    await page.getByTestId('home-mode-toggle').waitFor()
    await page.locator('[data-testid="home-timeline-block"][title="前の時間窓の録画"]').waitFor()
    await page.getByTestId('home-mode-toggle').getByRole('link', { name: '見る' }).click()
    await page.clock.fastForward(30_500)
    await page.getByTestId('home-mode-toggle').getByRole('link', { name: '管理' }).click()
    await waitUntil(() => timelineState.pending === 2, 'both new timeline requests to be held')
    check(
      await page.locator('[data-testid="home-timeline-block"][title="前の時間窓の録画"]').count() > 0,
      'previous timeline item remains visible while the new date window is pending',
    )
    check(
      await page.getByRole('status', { name: '時間軸を読み込み中' }).count() === 0,
      'date-window transition does not replace the retained timeline with a loading skeleton',
    )
    for (const resolve of timelineState.waiters.splice(0)) resolve()
    await page.locator('[data-testid="home-timeline-block"][title="新しい窓の録画"]').waitFor({ timeout: 10_000 })
    check(
      await page.locator('[data-testid="home-timeline-block"][title="新しい窓の録画"]').count() > 0,
      'released response renders an item inside the new date window',
    )
    await context.close()
    await failFast(browser)
  } catch (error) {
    ng.push(error instanceof Error ? error.stack ?? error.message : String(error))
  }

  await finish(ng, browser)
}

await main()
