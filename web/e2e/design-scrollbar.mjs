// スクロールバーがテーマに追従しているかを実画素で測る（issue #2588）。
//
// 見るのは、内側でスクロールするシリーズの棚（録画詳細の右列、`series-shelf-scroll`）と、
// ページ全体のスクロールバーである。ライト・ダークそれぞれで次を判定する。
//
//   - レール: スクロールバーの帯のうち、つまみの無い行の画素がページ地と同じ。
//     `color-scheme` が無いとダークでも白いレールが描かれ、ここで落ちる
//   - つまみ: つまみの画素とページ地のコントラストが、面と線の下限 3 以上
//     （docs/frontend/design.md「コントラストは毎回測る」）
//
// 棚は画面の下へはみ出すことがあるので、判定の前にページを下端まで送って棚を画面に収める。
// 収まらないときは判定せず NG にする。ページ全体のバーの地は body の地と比べる。
//
// **Playwright のヘッドレス Chromium は `--hide-scrollbars` 付きで起動する。** そのままでは
// スクロールバーが描かれず（棚の offsetWidth と clientWidth が等しい）、判定が何も見ずに通る。
// このスクリプトはそのフラグを外して起動し、スクロールバーの幅が 0 のときは NG にする。
//
// 判定に加えて、棚・ページ全体・番組表グリッド・ホームの時間軸のスクリーンショットを
// ライト・ダークで撮る（`E2E_SHOT_DIR` か e2e/screenshots/design-scrollbar/）。
// 人が見て判断するための成果物で、機械は比較しない。
//
//   cd web && pnpm build && pnpm preview --port 4173 --strictPort &
//   E2E_URL=http://localhost:4173 node e2e/run.mjs design-scrollbar
//
// `E2E_BROWSER=webkit` で WebKit で回す（診断モード）。WebKit は `--hide-scrollbars` を
// 持たず、Linux の Playwright WebKit はスクロールバーを重ねて描くので幅が 0 になることがある。
// そのときは判定を NG にせず、測れなかったことをログに出す。
import path from 'node:path'

import { ListRecordingShelvesResponseItem, ListRecordingsResponseItem } from '../src/api/zod.ts'
import {
  contrast,
  createOpen,
  desktop,
  homeDesktop,
  prepareScreenshotDir,
  readColor,
  readScreenshotPixels,
  screenOf,
  URL_BASE,
} from './design-support.mjs'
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

const ng = []
const OUT_DIR = prepareScreenshotDir('design-scrollbar')
const engine = process.env.E2E_BROWSER ?? 'chromium'

// 判定フィクスチャ。40 話のシリーズの第 20 話を開くと、lg 以上の幅で棚が溢れる。
// 判定側で値を実装から import しない。
const seriesName = 'ロングシリーズ'
const firstId = 101
const episodeCount = 40
const openedId = firstId + 19
const episodes = Array.from({ length: episodeCount }, (_, index) => {
  const id = firstId + index
  const startAt = new Date(Date.UTC(2026, 0, 1 + index * 7, 12)).toISOString()
  return {
    id,
    site: 'default',
    source: 'manual',
    serviceName: 'ＮＨＫ総合１・岡山',
    channelType: 'GR',
    channel: '27',
    networkId: 32678,
    serviceId: 5168,
    eventId: id,
    title: `ロングシリーズ 第${index + 1}話`,
    description: 'シリーズの棚を溢れさせるための録画です。',
    series: seriesName,
    startAt,
    startedAt: startAt,
    endedAt: new Date(Date.parse(startAt) + 1_800_000).toISOString(),
    durationMs: 1_800_000,
    status: 'finished',
    keepOriginal: 'always',
    media: recordingMedia(id, []),
    cmDetection: { state: 'disabled' },
    sizeBytes: 3_200_000_000,
    encodedAssets: [],
    encodeProfiles: [],
    createdAt: new Date(Date.parse(startAt) + 2_000_000).toISOString(),
  }
})

// 棚の本数（`GET /api/recording-shelves` の count）。棚に続きがあるとき、見出しの本数はここから出る。
const shelves = [{
  value: seriesName,
  title: seriesName,
  count: episodeCount,
  playableCount: episodeCount,
  unwatchedCount: episodeCount,
  latestStartAt: episodes.at(-1).startAt,
  representativeId: episodes.at(-1).id,
  thumbnailUrl: `/api/media/recordings/${episodes.at(-1).id}/thumbnail`,
  thumbnailSmallUrl: `/api/media/recordings/${episodes.at(-1).id}/thumbnail?size=small`,
  thumbnailXsmallUrl: `/api/media/recordings/${episodes.at(-1).id}/thumbnail?size=xsmall`,
}]

/** keysetPage は `GET /api/recordings` の並び順・キーセットカーソル・件数上限を行に当てる。 */
function keysetPage(rows, params) {
  const desc = params.get('order') !== 'asc'
  const sorted = [...rows].sort((a, b) => (desc ? -1 : 1) * (Date.parse(a.startAt) - Date.parse(b.startAt) || a.id - b.id))
  const before = params.get('before')
  const beforeId = params.get('beforeId')
  const rest = before === null || beforeId === null
    ? sorted
    : sorted.filter((item) => {
        const comparison = Date.parse(item.startAt) - Date.parse(before) || item.id - Number(beforeId)
        return desc ? comparison < 0 : comparison > 0
      })
  return rest.slice(0, Number(params.get('limit') ?? 50))
}

async function shelfApi({ path: apiPath, url, json, route }) {
  const method = route.request().method()
  if (apiPath === '/api/sites') return json(['default'])
  if (apiPath === '/api/capabilities') return json({ live: false, cmDetect: false })
  if (apiPath === '/api/events') return sseKeepAlive(route)
  if (apiPath === '/api/recordings' && method === 'GET') {
    if (url.searchParams.has('seriesOf')) {
      const seriesOf = Number(url.searchParams.get('seriesOf'))
      if (url.searchParams.has('from')) {
        return json(keysetPage(episodes.filter((item) => item.id >= seriesOf), url.searchParams))
      }
      return json(keysetPage(episodes, url.searchParams))
    }
    return json([])
  }
  if (apiPath === '/api/recording-shelves' && method === 'GET') return json(shelves)
  const recordingMatch = /^\/api\/recordings\/(\d+)$/.exec(apiPath)
  if (recordingMatch && method === 'GET') {
    const item = episodes.find((candidate) => candidate.id === Number(recordingMatch[1]))
    return item ? json(item) : json({ error: 'not found' }, 404)
  }
  if (/^\/api\/recordings\/\d+\/chapters$/.test(apiPath)) {
    return json({ source: 'auto', version: 'auto:none:1', detectionPending: false, spans: [] })
  }
  if (/^\/api\/media\/recordings\/\d+\/thumbnail$/.test(apiPath)) {
    return route.fulfill({
      status: 200,
      contentType: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="160" height="90"><rect width="160" height="90" fill="#263650"/></svg>',
    })
  }
  if (/^\/api\/media\//.test(apiPath)) return route.fulfill({ status: 404 })
  return json([])
}

/** differs は 2 つの画素が、許容 `tolerance` を超えて違うかを見る（アンチエイリアスの丸めを吸収する）。 */
const differs = (a, b, tolerance = 2) => a.some((value, index) => Math.abs(value - b[index]) > tolerance)

/**
 * betweenColors は `pixel` が 2 色 `from` と `to` を結ぶ線分の上（混色）にあるかを見る。
 * 線分からの距離は 1 チャンネルあたり `tolerance` まで許す。
 */
function betweenColors(pixel, from, to, tolerance = 6) {
  const direction = to.map((value, index) => value - from[index])
  const length = direction.reduce((sum, value) => sum + value * value, 0)
  if (length === 0) return !differs(pixel, from, tolerance)
  const t = direction.reduce((sum, value, index) => sum + value * (pixel[index] - from[index]), 0) / length
  if (t < -0.05 || t > 1.05) return false
  return !differs(pixel, from.map((value, index) => value + t * direction[index]), tolerance)
}

/**
 * measureBar はスクリーンショット上のスクロールバーの帯（縦向き）を測る。
 * `band` は帯の矩形（CSS px。deviceScaleFactor 1 で撮るので画素と一致する）、
 * `ground` はページ地の実画素。
 *
 * 帯の中央の列でページ地と違う行が続く区間のうち、いちばん長いものを「つまみ」とし、
 * つまみの上下 3px を除いた残りの行の、帯の全部の列がページ地と同じかを見る（= レールが地に溶けている）。
 * トラックの両端の、バーの幅と同じ高さの正方形は矢印ボタンの場所として別に見る。Linux の Chromium は
 * 細いバーでも矢印を描き、CSS の標準プロパティでは消せない。そこでは矢印の形は問わず、
 * どの画素もページ地とつまみの色の間（アンチエイリアスの混色）にあることだけを見る。
 * ボタンに地と違う面が付いていれば（白いボタンなど）落ちる。
 * `band.trackTop` / `band.trackBottom` はトラックの上下端。判定の前に棚を画面に収めるので、
 * 矢印の場所はトラック両端だけで足りる。
 */
async function measureBar(page, band, ground) {
  const png = await page.screenshot({ animations: 'disabled' })
  const xs = Array.from({ length: band.width }, (_, index) => band.x + index)
  const ys = Array.from({ length: band.height }, (_, index) => band.y + index)
  const centerX = band.x + Math.floor(band.width / 2)
  const points = [...ys.map((y) => [centerX, y]), ...ys.flatMap((y) => xs.map((x) => [x, y]))]
  const pixels = await readScreenshotPixels(page, png, points)
  const center = pixels.slice(0, ys.length)
  const grid = pixels.slice(ys.length)
  const runs = []
  ys.forEach((y, index) => {
    if (!differs(center[index], ground, 8)) return
    const last = runs.at(-1)
    if (last && last.bottom === y - 1) last.bottom = y
    else runs.push({ top: y, bottom: y })
  })
  if (runs.length === 0) return { png, thumbRows: 0 }
  const { top: thumbTop, bottom: thumbBottom } = runs.reduce((a, b) => (b.bottom - b.top > a.bottom - a.top ? b : a))
  const thumbPixel = center[ys.indexOf(Math.round((thumbTop + thumbBottom) / 2))]
  const railMismatch = []
  let buttonMarks = 0
  ys.forEach((y, row) => {
    if (y >= thumbTop - 3 && y <= thumbBottom + 3) return
    const inButton = y < band.trackTop + band.width || y >= band.trackBottom - band.width
    xs.forEach((x, column) => {
      const pixel = grid[row * xs.length + column]
      if (!differs(pixel, ground)) return
      if (inButton && betweenColors(pixel, ground, thumbPixel)) buttonMarks += 1
      else railMismatch.push({ x, y, pixel })
    })
  })
  return { png, thumbRows: thumbBottom - thumbTop + 1, thumbTop, thumbBottom, thumbPixel, railMismatch, buttonMarks, runs, band }
}

/**
 * report は measureBar の結果をログに出し、判定を積む。
 * `maxThumb` はつまみの長さの上限（表示の割合から見込んだ長さに余裕を足したもの）。
 * レールに色が付いていると帯の全体が「つまみ」に見えるので、長すぎるつまみはレールが見えている印として落とす。
 */
function report(label, measured, ground, maxThumb) {
  if (measured.thumbRows === 0) {
    ng.push(`${label}: 帯の中にページ地と区別できる画素が無い（つまみが見えない）`)
    return
  }
  const ratio = contrast([...measured.thumbPixel, 255], ground)
  log(`  ${label}: 地 rgb(${ground.join(',')}) / つまみ rgb(${measured.thumbPixel.join(',')}) 行 ${measured.thumbTop}〜${measured.thumbBottom} / コントラスト ${ratio.toFixed(2)} / 地と違うレールの画素 ${measured.railMismatch.length} / 矢印の場所の印 ${measured.buttonMarks} 画素`)
  const runText = measured.runs.map((run) => `${run.top}〜${run.bottom}`).join(', ')
  log(`  ${label}: 帯 y ${measured.band.y}〜${measured.band.y + measured.band.height - 1} / トラック ${measured.band.trackTop}〜${measured.band.trackBottom} / 中央の列の区間 ${runText}`)
  if (measured.thumbRows > maxThumb) {
    ng.push(`${label}: ページ地と違う区間が ${measured.thumbRows}px 続く（つまみの見込みは ${Math.round(maxThumb)}px 以下）。レールに色が付いて見えている`)
  }
  if (measured.railMismatch.length > 0) {
    const sample = measured.railMismatch[0]
    ng.push(`${label}: つまみの無い行の帯がページ地と違う（${measured.railMismatch.length} 画素。例 (${sample.x}, ${sample.y}) が rgb(${sample.pixel.join(',')})、地は rgb(${ground.join(',')})）。レールが地に溶けていない`)
  }
  if (ratio < 3) ng.push(`${label}: つまみとページ地のコントラストが ${ratio.toFixed(2)}（下限 3）`)
}

log(`URL: ${URL_BASE}`)
log('\n=== 契約検証: フィクスチャの zod parse ===')
await validateFixturesOrExit([
  ...episodes.map((item) => [`episodes#${item.id}`, ListRecordingsResponseItem, item]),
  ...shelves.map((item, index) => [`shelves[${index}]`, ListRecordingShelvesResponseItem, item]),
], ng)

log('\n=== ⓪ 配っている bundle と dist/ の一致 ===')
await verifyBundleMatchesOrExit(URL_BASE, ng)

const browser = engine === 'chromium'
  ? await launchBrowser('chromium', { ignoreDefaultArgs: ['--hide-scrollbars'] })
  : await launchBrowser(engine)
log(`\n=== シリーズの棚とページ全体（${engine}、1440×900）===`)

for (const theme of ['light', 'dark']) {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    locale: 'ja-JP',
    timezoneId: 'Asia/Tokyo',
    colorScheme: theme,
    deviceScaleFactor: 1,
  })
  await context.clock.setFixedTime(new Date('2026-12-09T03:00:00.000Z'))
  const page = await context.newPage()
  await installApiStubs(page, shelfApi)
  await page.goto(`${URL_BASE}/recordings/${openedId}`, { waitUntil: 'domcontentloaded' })
  const hasDark = await page.evaluate(() => document.documentElement.classList.contains('dark'))
  if ((theme === 'dark') !== hasDark) ng.push(`shelf/${theme}: html.dark が prefers-color-scheme に追従していない`)
  const ready = await page.locator('[data-testid="series-shelf-summary"]').waitFor({ timeout: 15000 }).then(() => true).catch(() => false)
  if (!ready) {
    ng.push(`shelf/${theme}: シリーズの棚が描かれない（待ちがタイムアウト）`)
    await context.close()
    continue
  }
  await fontsSettled(page)
  // 位置の決定（useLayoutEffect）と番兵の観測が済むまで待つ。棚は開いた回の位置にあり、つまみは途中にある。
  // 待っている間に「新しい回」の自動読み込みが走っても、つまみの位置が変わるだけで判定は変わらない。
  await page.waitForTimeout(500)
  const shelf = page.getByTestId('series-shelf-scroll')
  // 棚は画面の下へはみ出すことがある。ジオメトリを取る前にページを下端まで送り、棚を画面に収める。
  await page.evaluate(() => window.scrollTo(0, document.scrollingElement.scrollHeight))
  await page.waitForTimeout(100)
  const geometry = await shelf.evaluate((element) => {
    const rect = element.getBoundingClientRect()
    const style = getComputedStyle(element)
    return {
      rect: { x: rect.x, y: rect.y, right: rect.right, bottom: rect.bottom },
      innerHeight: window.innerHeight,
      clientLeft: element.clientLeft,
      clientTop: element.clientTop,
      borderRight: parseFloat(style.borderRightWidth),
      offsetWidth: element.offsetWidth,
      clientWidth: element.clientWidth,
      scrollHeight: element.scrollHeight,
      clientHeight: element.clientHeight,
      colorScheme: getComputedStyle(document.documentElement).colorScheme,
      scrollbarColor: getComputedStyle(element).scrollbarColor,
      scrollbarWidth: style.scrollbarWidth,
    }
  })
  const { backdrop: computedBackdrop } = await shelf.evaluate(readColor, 'backgroundColor')
  // バーの幅は、オフセット幅からクライアント幅・左右の枠線を引いた残り（スクロールバーの幅）。
  const gutter = geometry.offsetWidth - geometry.clientWidth - geometry.clientLeft - geometry.borderRight
  log(`  shelf/${theme}: color-scheme ${geometry.colorScheme} / scrollbar-width ${geometry.scrollbarWidth} / scrollbar-color ${geometry.scrollbarColor}`)
  log(`  shelf/${theme}: offsetWidth ${geometry.offsetWidth} / clientWidth ${geometry.clientWidth}（バーの幅 ${gutter}px）/ 内容 ${geometry.scrollHeight} / 表示 ${geometry.clientHeight}`)
  log(`  shelf/${theme}: 棚の位置 y ${geometry.rect.y}〜${geometry.rect.bottom} / 画面の高さ ${geometry.innerHeight}`)
  if (!(geometry.scrollHeight > geometry.clientHeight + 100)) {
    ng.push(`shelf/${theme}: 棚が溢れていない（内容 ${geometry.scrollHeight} / 表示 ${geometry.clientHeight}）。判定の前提が崩れている`)
  }
  await page.screenshot({ path: path.join(OUT_DIR, `shelf-page-${theme}.png`) })
  await shelf.screenshot({ path: path.join(OUT_DIR, `shelf-${theme}.png`) })

  const fits = geometry.rect.y >= 0 && geometry.rect.bottom <= geometry.innerHeight
  if (!fits) {
    ng.push(`shelf/${theme}: 棚が画面に収まらない（上端 ${geometry.rect.y} / 下端 ${geometry.rect.bottom}）。判定の前提が崩れている`)
  } else {
    // 棚の左上の角は p-0.5 の余白で、ページ地がそのまま見えている。ここの実画素をページ地とする。
    const groundPng = await page.screenshot({ animations: 'disabled' })
    const [ground] = await readScreenshotPixels(page, groundPng, [[Math.ceil(geometry.rect.x), Math.ceil(geometry.rect.y)]])
    const backdrop = computedBackdrop.slice(0, 3).map(Math.round)
    if (differs(ground, backdrop)) {
      ng.push(`shelf/${theme}: 棚の余白の画素 rgb(${ground.join(',')}) が計算上の地 rgb(${backdrop.join(',')}) と違う。ページ地の採取位置が崩れている`)
    }

    if (gutter <= 0) {
      if (engine === 'chromium') {
        ng.push(`shelf/${theme}: スクロールバーが描かれていない（幅 ${gutter}px）。--hide-scrollbars を外せていない`)
      } else {
        log(`  shelf/${theme}: ${engine} ではバーが重ねて描かれる（幅 0）。画素は測らない`)
      }
    } else {
      const band = {
        x: Math.round(geometry.rect.x + geometry.clientLeft + geometry.clientWidth),
        y: Math.ceil(geometry.rect.y),
        width: gutter,
        height: Math.floor(geometry.rect.bottom) - Math.ceil(geometry.rect.y),
        // トラックは枠線の内側（パディングボックス）の高さに沿う。
        trackTop: Math.round(geometry.rect.y + geometry.clientTop),
        trackBottom: Math.round(geometry.rect.y + geometry.clientTop + geometry.clientHeight),
      }
      // つまみの長さは、トラック（表示の高さ）× 表示の割合。丸めや最小の長さのぶんの余裕を足す。
      const maxThumb = geometry.clientHeight * (geometry.clientHeight / geometry.scrollHeight) * 1.5 + 16
      report(`shelf/${theme}`, await measureBar(page, band, ground), ground, maxThumb)
    }
  }

  // ページ全体のスクロールバー。棚の高さは画面に収まる予算で決まり、ページはほとんど溢れないので、
  // 判定のためにページを縦に伸ばす。帯の後ろは body の地（キャンバスに伝わる）なので、棚の余白とは別に body で採る。
  const { backdrop: bodyBackdrop } = await page.locator('body').evaluate(readColor, 'backgroundColor')
  const pageGround = bodyBackdrop.slice(0, 3).map(Math.round)
  log(`  page/${theme}: 地（body） rgb(${pageGround.join(',')})`)
  await page.evaluate(() => {
    document.body.style.minHeight = '300vh'
  })
  await page.waitForTimeout(100)
  const { pageGutter, pageScrollHeight } = await page.evaluate(() => ({
    pageGutter: innerWidth - document.documentElement.clientWidth,
    pageScrollHeight: document.documentElement.scrollHeight,
  }))
  log(`  page/${theme}: バーの幅 ${pageGutter}px`)
  await page.screenshot({ path: path.join(OUT_DIR, `page-${theme}.png`) })
  if (pageGutter <= 0) {
    if (engine === 'chromium') ng.push(`page/${theme}: ページのスクロールバーが描かれていない（幅 ${pageGutter}px）`)
  } else {
    const band = { x: 1440 - pageGutter, y: 0, width: pageGutter, height: 900, trackTop: 0, trackBottom: 900 }
    report(`page/${theme}`, await measureBar(page, band, pageGround), pageGround, 900 * (900 / pageScrollHeight) * 1.5 + 16)
  }
  await context.close()
}

// 番組表グリッドとホームの時間軸は、人が見るためのスクリーンショットだけを撮る。
// どちらも横にスクロールする枠で、判定は design-layout.mjs / design-home.mjs が持つ。
if (engine === 'chromium') {
  log('\n=== 番組表グリッドとホームの時間軸（スクリーンショット）===')
  const open = createOpen(browser, ng)
  for (const theme of ['light', 'dark']) {
    {
      const { context, page } = await open(desktop, theme, screenOf('programs'))
      const trigger = page.getByRole('button', { name: '番組表' })
      if ((await trigger.count()) === 0) {
        ng.push(`programs-grid/${theme}: 表示形式の切り替えが無い`)
      } else {
        await trigger.first().click()
        const ready = await page.locator('[data-testid="program-grid"]').waitFor({ timeout: 10000 }).then(() => true).catch(() => false)
        if (!ready) ng.push(`programs-grid/${theme}: 番組表グリッドが描画されない（待ちがタイムアウト）`)
        await page.waitForTimeout(500)
        await page.screenshot({ path: path.join(OUT_DIR, `programs-grid-${theme}.png`) })
        log(`  programs-grid-${theme}.png`)
      }
      await context.close()
    }
    {
      const { context, page } = await open(homeDesktop, theme, { name: 'home-ops', path: '/?mode=ops' }, { homeModeFixture: true, homeOpsFixture: true })
      const frame = page.getByTestId('home-ops-timeline-frame')
      const ready = await frame.waitFor({ timeout: 5000 }).then(() => true).catch(() => false)
      if (!ready) {
        ng.push(`home-ops/${theme}: 時間軸の枠が描かれない`)
      } else {
        const height = await frame.evaluate((element) => element.offsetHeight - element.clientHeight)
        log(`  home-ops/${theme}: 時間軸の横のバーの高さ ${height}px`)
        await frame.screenshot({ path: path.join(OUT_DIR, `home-ops-timeline-${theme}.png`) })
        await page.screenshot({ path: path.join(OUT_DIR, `home-ops-${theme}.png`) })
        log(`  home-ops-timeline-${theme}.png / home-ops-${theme}.png`)
      }
      await context.close()
    }
  }
}

await finish(ng, browser)
