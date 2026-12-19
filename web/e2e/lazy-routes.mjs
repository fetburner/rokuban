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

/**
 * documentLoads は page の主フレームが文書を読み込んだ回数を数える（自動の再読み込みも数える）。
 * URL を直接開くと、HTML の modulepreload と画面の動的 import が同じ chunk を要求しうる。
 * 失敗した modulepreload の後に import が取り直すかはブラウザの扱いによるので、chunk の要求の回数では
 * 読み込みの回数を数えられない。
 */
function documentLoads(page) {
  const loads = { count: 0 }
  page.on('request', (request) => {
    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) loads.count += 1
  })
  return loads
}

async function waitForScriptsSettled(tracker) {
  await waitUntil(() => tracker.pending.size === 0, 'JavaScript の要求が終わる')
}

function requestCount(tracker, asset) {
  return tracker.requested.filter((url) => url.endsWith(`/${asset}`)).length
}

// 要求されたら true、タイムアウトしたら false を返す（落とさずに check へ渡す）。
async function becomesRequested(tracker, asset, timeoutMs = 10_000) {
  try {
    await waitUntil(() => requestCount(tracker, asset) > 0, `${asset} の要求`, timeoutMs)
    return true
  } catch {
    return false
  }
}

async function installFixtures(page, {
  liveEnabled = false,
  holdNewTimeline = false,
  timelineState,
  withRecordings = false,
} = {}) {
  const designHandler = apiHandler({ emptyHome: !withRecordings })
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

  // 本番 dist の検査は fixture だけの検証の後に置く。`pnpm e2e:fixtures` は dist が無くても動かす。
  const assetsDir = path.join(process.cwd(), 'dist', 'assets')
  const assetFiles = readdirSync(assetsDir).filter((name) => name.endsWith('.js'))
  const assetsByExport = new Map()
  for (const filename of assetFiles) {
    const source = readFileSync(path.join(assetsDir, filename), 'utf8')
    for (const name of exportedNames(source)) assetsByExport.set(name, filename)
  }
  const homeOpsAsset = assetsByExport.get('HomeOpsView')
  const editorAsset = assetsByExport.get('RecordingChapterEditor')
  for (const [label, found] of [
    ...routeExports.map(([name, exportName]) => [`${name} (${exportName})`, assetsByExport.get(exportName)]),
    ['home-ops (HomeOpsView)', homeOpsAsset],
    ['chapter editor (RecordingChapterEditor)', editorAsset],
  ]) {
    check(found !== undefined, `本番出力に ${label} の専用モジュールがある`)
  }
  await failFast()

  const unvisitedRouteAssets = routeExports
    .filter(([name]) => name !== 'home')
    .map(([, exportName]) => assetsByExport.get(exportName))
    .filter(Boolean)
  const uniqueUnvisitedRouteAssets = [...new Set(unvisitedRouteAssets)]
  check(uniqueUnvisitedRouteAssets.length > 0, '未訪問の画面アセット一覧が空でない')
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
      '初期ルートでホームの実装が読み込まれる',
    )
    check(
      loadedUnvisited.length === 0,
      `ホームの初期要求で未訪問のルート chunk を読み込まない${loadedUnvisited.length ? `: ${loadedUnvisited.join(', ')}` : ''}`,
    )
    check(requestCount(scripts, homeOpsAsset) === 0, '管理を開く前はホームの管理本文が読み込まれていない')
    check(requestCount(scripts, editorAsset) === 0, '編集モードに入る前はチャプター編集の chunk が読み込まれていない')
    check(await page.getByRole('link', { name: 'ライブ' }).count() === 0, '無効なライブ機能はナビゲーションに出ない')
    log(`  初期の JavaScript 要求: ${scripts.requested.length} 件; 未訪問のルートモジュール: ${uniqueUnvisitedRouteAssets.length} 件`)
    await failFast(browser)

    log('\n=== 管理本文は切替時に読み込む ===')
    await page.getByTestId('home-mode-toggle').getByRole('link', { name: '管理' }).click()
    await page.getByText('表示できる項目がありません').waitFor({ timeout: 10_000 })
    await waitForScriptsSettled(scripts)
    check(requestCount(scripts, homeOpsAsset) === 1, '管理への最初の切替で管理本文が読み込まれる')
    await page.getByTestId('home-mode-toggle').getByRole('link', { name: '見る' }).click()
    await page.getByTestId('home-mode-toggle').getByRole('link', { name: '管理' }).click()
    await page.getByText('表示できる項目がありません').waitFor()
    check(requestCount(scripts, homeOpsAsset) === 1, '管理に戻っても読み込み済みの本文を再利用する')
    await page.goto(`${URL_BASE}/live`, { waitUntil: 'domcontentloaded' })
    await page.getByText('この環境ではライブ視聴が無効です').waitFor()
    check(new URL(page.url()).pathname === '/live', '無効なライブの URL を直接開いても処理済みのルートのまま')

    await page.getByRole('link', { name: 'ホーム' }).first().click()
    await page.getByTestId('home-mode-toggle').waitFor()
    await page.getByRole('link', { name: '録画' }).first().click()
    await page.getByRole('heading', { name: '録画' }).waitFor()
    await waitForScriptsSettled(scripts)
    const recordingsAsset = assetsByExport.get('RecordingsPage')
    check(requestCount(scripts, recordingsAsset) === 1, 'SPA の遷移で録画一覧の本文が読み込まれる')
    await page.goBack()
    await page.getByTestId('home-mode-toggle').waitFor()
    await page.goForward()
    await page.getByRole('heading', { name: '録画' }).waitFor()
    check(requestCount(scripts, recordingsAsset) === 1, '戻る・進むで読み込み済みの録画一覧を再利用する')
    await page.goto(`${URL_BASE}/recordings?tab=trash`, { waitUntil: 'domcontentloaded' })
    await page.getByRole('heading', { name: '録画' }).waitFor()
    check(new URL(page.url()).searchParams.get('tab') === 'trash', 'URL を直接開いても検証済みのクエリを保つ')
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
    check(requestCount(scripts, assetsByExport.get('RecordingDetailPage')) === 1, '詳細の URL を直接開くと詳細の本文が読み込まれる')
    check(requestCount(scripts, editorAsset) === 0, '詳細画面はチャプター編集のコードを要求しない')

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
    await waitUntil(() => editorRequestCount === 1, 'チャプター編集の chunk の要求が始まる')
    const confirmWhileLoading = page.getByRole('button', { name: 'このまま確認' })
    await confirmWhileLoading.waitFor()
    check(await confirmWhileLoading.isDisabled(), '編集の chunk の読み込み中は確認ボタンが無効のまま')
    check(await page.getByTestId('chapter-span-list').count() === 0, 'chunk を保留している間は編集本体が出ない')
    releaseEditor()
    await page.getByTestId('chapter-span-list').waitFor({ timeout: 10_000 })
    await waitForScriptsSettled(scripts)
    check(await confirmWhileLoading.isEnabled(), '編集の command と status が登録されると確認ボタンが有効になる')
    check(requestCount(scripts, editorAsset) === 1, '編集モードを開いたとき chunk は 1 回だけ読み込まれる')
    await context.close()
    await failFast(browser)

    log('\n=== 消えたルート chunk は 1 回だけ自動で再読み込みして回復する ===')
    context = await browser.newContext()
    page = await context.newPage()
    scripts = trackScripts(page)
    await installFixtures(page)
    // HTML の modulepreload と動的 import が同じ chunk を要求するので、要求の回数ではなく
    // 何回目の文書の読み込みで要求したかで失敗させ、数える（documentLoads の説明）。
    const autoRetryLoads = documentLoads(page)
    const autoRetryRequestLoads = new Set()
    const detailAsset = assetsByExport.get('RecordingDetailPage')
    await page.route(`**/${detailAsset}`, async (route) => {
      autoRetryRequestLoads.add(autoRetryLoads.count)
      if (autoRetryLoads.count === 1) {
        // spa.go は存在しない /assets/... に index.html を 200 で返す。
        await route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><html></html>' })
      } else {
        await route.continue()
      }
    })
    await page.goto(`${URL_BASE}/recordings/12`, { waitUntil: 'domcontentloaded' })
    await page.getByRole('heading', { name: '録画の詳細' }).waitFor({ timeout: 15_000 })
    await page.getByText('クラシック音楽館').first().waitFor()
    check(autoRetryLoads.count === 2, `消えた chunk は自動で 1 回だけ再読み込みする（文書の読み込み ${autoRetryLoads.count} 回）`)
    check(
      [...autoRetryRequestLoads].join(',') === '1,2',
      `どちらの読み込みでも chunk を要求する（要求した読み込み: ${[...autoRetryRequestLoads].join(',')}）`,
    )
    await context.close()
    await failFast(browser)

    log('\n=== 自動再読み込みの後も失敗したら再読み込みボタンで回復する ===')
    context = await browser.newContext()
    page = await context.newPage()
    scripts = trackScripts(page)
    await installFixtures(page)
    const manualRetryLoads = documentLoads(page)
    const manualRetryRequestLoads = new Set()
    await page.route(`**/${detailAsset}`, async (route) => {
      manualRetryRequestLoads.add(manualRetryLoads.count)
      if (manualRetryLoads.count <= 2) {
        await route.fulfill({ status: 503, contentType: 'text/javascript', body: '/* test failure */' })
      } else {
        await route.continue()
      }
    })
    await page.goto(`${URL_BASE}/recordings/12`, { waitUntil: 'domcontentloaded' })
    await page.getByText('画面の表示に失敗しました').waitFor({ timeout: 15_000 })
    check(await page.getByRole('navigation', { name: '主ナビゲーション' }).count() > 0, 'エラー画面の間もアプリのシェルが残る')
    check(manualRetryLoads.count === 2, `自動再読み込みは 1 回で止まる（文書の読み込み ${manualRetryLoads.count} 回）`)
    check(
      [...manualRetryRequestLoads].join(',') === '1,2',
      `失敗した 2 回の読み込みのどちらでも chunk を要求する（要求した読み込み: ${[...manualRetryRequestLoads].join(',')}）`,
    )
    await page.getByRole('button', { name: '再読み込み' }).click()
    await page.getByRole('heading', { name: '録画の詳細' }).waitFor({ timeout: 15_000 })
    await page.getByText('クラシック音楽館').first().waitFor()
    check(manualRetryLoads.count === 3, `再読み込みボタンで 3 回目の読み込みが成功する（文書の読み込み ${manualRetryLoads.count} 回）`)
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
    await page.getByText('管理画面を表示できませんでした').waitFor({ timeout: 10_000 })
    check(await page.getByTestId('home-mode-toggle').count() > 0, '本文のエラーの間も表示切替は使える')
    await page.getByRole('button', { name: '再読み込み' }).click()
    await page.getByText('表示できる項目がありません').waitFor({ timeout: 15_000 })
    check(opsRequestCount === 2, `本文の再試行で chunk への 2 回目の要求が出る (${opsRequestCount})`)
    check(
      await page.getByTestId('home-mode-toggle').getByRole('link', { name: '管理' }).getAttribute('aria-current') === 'page',
      '回復の再読み込み後も管理モードのまま',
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
    check(await page.getByRole('link', { name: 'ライブ' }).count() > 0, '有効なライブ機能はナビゲーションに出る')
    check(requestCount(scripts, liveAsset) === 0, 'ホームではライブ画面のコードが読み込まれていない')
    await page.getByRole('link', { name: 'ライブ' }).first().click()
    await page.getByRole('heading', { name: 'ライブ' }).waitFor()
    check(requestCount(scripts, liveAsset) === 1, 'ルートを訪れたときにライブ画面の本文が読み込まれる')
    await context.close()
    await failFast(browser)

    log('\n=== リンクの hover とタッチで遷移先の chunk を先に取得する ===')
    const recordingDetailAsset = assetsByExport.get('RecordingDetailPage')
    const detailLink = (target) => target.locator('a[href="/recordings/12"]').first()

    context = await browser.newContext()
    page = await context.newPage()
    scripts = trackScripts(page)
    await installFixtures(page, { withRecordings: true })
    await page.goto(`${URL_BASE}/recordings`, { waitUntil: 'domcontentloaded' })
    await page.getByRole('heading', { name: '録画' }).waitFor()
    await detailLink(page).waitFor()
    await waitForScriptsSettled(scripts)
    check(requestCount(scripts, recordingDetailAsset) === 0, 'hover の前は録画詳細の chunk が読み込まれていない')
    await detailLink(page).hover()
    check(await becomesRequested(scripts, recordingDetailAsset), 'リンクに hover すると、クリックの前に録画詳細の chunk の取得が始まる')
    await detailLink(page).click()
    await page.getByRole('heading', { name: '録画の詳細' }).waitFor({ timeout: 10_000 })
    check(requestCount(scripts, recordingDetailAsset) === 1, 'hover のあとのクリックで録画詳細の chunk は 1 回だけ読み込まれる')
    await context.close()
    await failFast(browser)

    context = await browser.newContext({ hasTouch: true })
    page = await context.newPage()
    scripts = trackScripts(page)
    await installFixtures(page, { withRecordings: true })
    await page.goto(`${URL_BASE}/recordings`, { waitUntil: 'domcontentloaded' })
    await page.getByRole('heading', { name: '録画' }).waitFor()
    await detailLink(page).waitFor()
    await waitForScriptsSettled(scripts)
    check(requestCount(scripts, recordingDetailAsset) === 0, 'タッチの前は録画詳細の chunk が読み込まれていない')
    await detailLink(page).dispatchEvent('touchstart')
    check(await becomesRequested(scripts, recordingDetailAsset), 'リンクにタッチを始めると、クリックせずに録画詳細の chunk の取得が始まる')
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
    await waitUntil(() => timelineState.pending === 2, '新しい時間軸の両方の要求が保留される')
    check(
      await page.locator('[data-testid="home-timeline-block"][title="前の時間窓の録画"]').count() > 0,
      '新しい日付の窓の取得中も前の時間軸の項目が残る',
    )
    check(
      await page.getByRole('status', { name: '時間軸を読み込み中' }).count() === 0,
      '日付の窓の切替で保持中の時間軸を読み込みスケルトンに置き換えない',
    )
    for (const resolve of timelineState.waiters.splice(0)) resolve()
    await page.locator('[data-testid="home-timeline-block"][title="新しい窓の録画"]').waitFor({ timeout: 10_000 })
    check(
      await page.locator('[data-testid="home-timeline-block"][title="新しい窓の録画"]').count() > 0,
      '解放された応答は新しい日付の窓の項目を描く',
    )
    await context.close()
    await failFast(browser)
  } catch (error) {
    ng.push(error instanceof Error ? error.stack ?? error.message : String(error))
  }

  await finish(ng, browser)
}

await main()
