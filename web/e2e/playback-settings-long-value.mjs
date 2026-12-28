// 長いプロファイル名を持つ録画の再生設定メニューが崩れないことの受け入れ判定。
//
// jsdom はレイアウトを計算しないので、設定名の折り返し・矢印の位置・横スクロールは実ブラウザでしか測れない。
// 現在値が縮まない形に戻すと、設定名が 1 字ずつ折り返し、矢印がメニューの端へ押し出されて落ちる。
//
// 幅は md（768px）の前後と、デスクトップ・スマートフォンの代表を測る。名前は実在する長さ
// （h264_vaapi_cmcut のカット版）と、改行できる位置の無い 128 文字の 2 種。128 文字は負荷のための値で、
// 仕様上の上限ではない。
//
//   cd web && corepack pnpm build
//   corepack pnpm preview --port 4173 --strictPort &
//   E2E_URL=http://localhost:4173 E2E_SHOT_DIR=/tmp/playback-settings \
//     node e2e/run.mjs playback-settings-long-value
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { ListRecordingsResponseItem } from '../src/api/zod.ts'
import {
  finish,
  fontsSettled,
  fulfillRange,
  installApiStubs,
  launchBrowser,
  log,
  recordingMedia,
  sseKeepAlive,
  validateFixturesOrExit,
  verifyBundleMatchesOrExit,
} from './lib.mjs'

const URL_BASE = process.env.E2E_URL ?? 'http://localhost:4173'
const EVIDENCE_DIR = process.env.E2E_SHOT_DIR
if (EVIDENCE_DIR) mkdirSync(EVIDENCE_DIR, { recursive: true })
const ng = []

const CUT_PROFILE = 'h264_vaapi_cmcut'
const LONG_PROFILE = 'verylongprofilename_'.repeat(7).slice(0, 128)

const base = {
  site: 'default',
  source: 'manual',
  serviceName: 'ＯＨＫ',
  channelType: 'GR',
  channel: '27',
  networkId: 32678,
  serviceId: 5168,
  eventId: 1,
  startAt: '2026-01-01T12:00:00.000Z',
  durationMs: 10_000,
  status: 'finished',
  keepOriginal: 'always',
  cmDetection: { state: 'detected' },
  createdAt: '2026-01-02T12:30:00Z',
}
// カット版だけが残った録画（現象が出た形）。
const cutOnly = {
  ...base,
  id: 1,
  title: 'カット版だけの録画',
  media: recordingMedia(1, [CUT_PROFILE], { original: false }),
  encodedAssets: [{ profile: CUT_PROFILE, cut: true, sizeBytes: 572_000_000 }],
}
// 128 文字の名前と短い名前を切り替えられる録画。
const longName = {
  ...base,
  id: 2,
  title: '長い名前の録画',
  media: recordingMedia(2, [LONG_PROFILE, 'h264'], { original: false }),
  encodedAssets: [
    { profile: LONG_PROFILE, sizeBytes: 572_000_000 },
    { profile: 'h264', sizeBytes: 400_000_000 },
  ],
}
const recordings = [cutOnly, longName]

/** ensureClip は再生できる短い動画を一度だけ作る（中身は判定に使わない）。 */
function ensureClip() {
  const dir = path.join(os.tmpdir(), 'rokuban-e2e-playback-settings')
  const file = path.join(dir, 'clip.webm')
  if (existsSync(file) && statSync(file).size > 0) return file
  mkdirSync(dir, { recursive: true })
  execFileSync('ffmpeg', [
    '-y', '-f', 'lavfi', '-i', 'testsrc=size=160x90:rate=2', '-t', '10',
    '-c:v', 'libvpx', '-b:v', '30k', '-pix_fmt', 'yuv420p', file,
  ], { stdio: 'ignore' })
  return file
}

let clip = Buffer.alloc(0)

async function apiHandler({ path: apiPath, json, route }) {
  if (apiPath === '/api/sites') return json(['default'])
  if (apiPath === '/api/capabilities') return json({ live: false })
  if (apiPath === '/api/events') return sseKeepAlive(route)
  if (apiPath === '/api/recordings') return json(recordings)
  const detail = /^\/api\/recordings\/(\d+)$/.exec(apiPath)
  if (detail) return json(recordings.find((item) => item.id === Number(detail[1])))
  if (/^\/api\/recordings\/\d+\/chapters$/.test(apiPath)) {
    return json({ source: 'auto', version: 'auto:detected:1', detectionPending: false, spans: [] })
  }
  if (/^\/api\/media\/recordings\/\d+\/file$/.test(apiPath)) return fulfillRange(route, clip, 'video/webm')
  if (apiPath.startsWith('/api/media/')) return route.fulfill({ status: 404 })
  return json([])
}

/** measureMenu は開いているメニューの箱と、見えている各行の設定名・アイコン・現在値・矢印を実寸で返す。 */
function measureMenu() {
  const menu = document.querySelector('[data-testid="playback-settings"]')
  const box = (element) => {
    const { left, right, top, bottom, width, height } = element.getBoundingClientRect()
    return { left, right, top, bottom, width, height }
  }
  /** textBox は `text` を持つ文字列の、描かれた範囲と行数を返す。 */
  const textBox = (root, text) => {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
    while (walker.nextNode()) {
      if (walker.currentNode.data !== text) continue
      const range = document.createRange()
      range.selectNodeContents(walker.currentNode)
      const lines = new Set([...range.getClientRects()].map((rect) => Math.round(rect.top)))
      return { ...box(range), lines: lines.size, parent: walker.currentNode.parentElement }
    }
    return null
  }
  const rows = [...menu.querySelectorAll('[data-submenu]')].map((row) => {
    const name = row.getAttribute('aria-label')
    const value = document.getElementById(row.getAttribute('aria-describedby'))
    const label = textBox(row, name)
    const current = textBox(value, value.textContent)
    const icons = [...row.querySelectorAll('svg')]
    return {
      name,
      row: box(row),
      label: label && { left: label.left, right: label.right, lines: label.lines },
      icon: box(icons[0]),
      arrow: box(icons.at(-1)),
      description: value.textContent,
      value: current && {
        // 省略した文字列の範囲は見えない分まで伸びるので、切り抜く箱との重なりを見える範囲とする。
        left: Math.max(current.left, box(current.parent).left),
        right: Math.min(current.right, box(current.parent).right),
        lines: current.lines,
        clipped: current.parent.scrollWidth > current.parent.clientWidth,
        textOverflow: getComputedStyle(current.parent).textOverflow,
      },
    }
  })
  const options = [...menu.querySelectorAll('[role="menuitemradio"]')].map((option) => {
    const [, label, size] = option.children
    return {
      text: label.textContent,
      checked: option.getAttribute('aria-checked'),
      option: box(option),
      label: box(label),
      hidden: label.scrollWidth > label.clientWidth || label.scrollHeight > label.clientHeight,
      size: size && { ...box(size), text: size.textContent },
    }
  })
  return {
    viewportWidth: document.documentElement.clientWidth,
    screenWidth: window.visualViewport.width,
    menu: { ...box(menu), scrollWidth: menu.scrollWidth, clientWidth: menu.clientWidth },
    rows,
    options,
  }
}

const near = (left, right) => Math.abs(left - right) <= 1

function checkMenuBox(label, { menu, screenWidth }) {
  if (menu.scrollWidth > menu.clientWidth) {
    ng.push(`${label}: メニューが横スクロールする（scrollWidth ${menu.scrollWidth} / clientWidth ${menu.clientWidth}）`)
  }
  if (menu.left < -1 || menu.right > screenWidth + 1) {
    ng.push(`${label}: メニューが画面からはみ出す（${menu.left}〜${menu.right} / 画面 ${screenWidth}）`)
  }
}

function checkRows(label, measured, expectedQuality) {
  checkMenuBox(label, measured)
  for (const name of ['再生速度', '画質']) {
    const row = measured.rows.find((item) => item.name === name)
    if (!row || !row.label || !row.value) {
      ng.push(`${label}: 「${name}」の行を測れない（${JSON.stringify(row)}）`)
      continue
    }
    if (row.label.lines !== 1) ng.push(`${label}: 設定名「${name}」が ${row.label.lines} 行に折り返す`)
    if (row.value.lines !== 1) ng.push(`${label}: 「${name}」の現在値が ${row.value.lines} 行に折り返す`)
    if (!near(row.icon.width, 20)) ng.push(`${label}: 「${name}」のアイコンの幅が ${row.icon.width}px（期待 20px）`)
    if (!near(row.arrow.width, 16)) ng.push(`${label}: 「${name}」の矢印の幅が ${row.arrow.width}px（期待 16px）`)
    // 左右の余白は同じ。矢印が端へ押し出されると右だけ狭くなる。
    const leftPadding = row.icon.left - row.row.left
    const rightPadding = row.row.right - row.arrow.right
    if (!near(leftPadding, rightPadding)) {
      ng.push(`${label}: 「${name}」の矢印が右の余白に入る（左 ${leftPadding}px / 右 ${rightPadding}px）`)
    }
    if (row.value.left < row.label.right || row.value.right > row.arrow.left) {
      ng.push(`${label}: 「${name}」の現在値が設定名か矢印に重なる（${JSON.stringify(row)}）`)
    }
    if (row.value.clipped && row.value.textOverflow !== 'ellipsis') {
      ng.push(`${label}: 「${name}」の現在値が三点リーダー無しで切れる`)
    }
  }
  const quality = measured.rows.find((item) => item.name === '画質')
  if (quality?.description !== expectedQuality) {
    ng.push(`${label}: 「画質」の説明が完全な名前でない（${quality?.description}）`)
  }
  return quality
}

log(`URL: ${URL_BASE}`)
log('\n=== 契約検証: フィクスチャの zod parse ===')
await validateFixturesOrExit(recordings.map((item) => [item.title, ListRecordingsResponseItem, item]), ng)

log('\n=== ⓪ 配っている bundle と dist/ の一致 ===')
await verifyBundleMatchesOrExit(URL_BASE, ng)
clip = readFileSync(ensureClip())

const browser = await launchBrowser()
for (const viewport of [
  { width: 1265, height: 900, mobile: false },
  { width: 768, height: 1024, mobile: false },
  { width: 767, height: 1024, mobile: false },
  { width: 390, height: 844, mobile: true },
  { width: 360, height: 740, mobile: true },
]) {
  const context = await browser.newContext({
    viewport: { width: viewport.width, height: viewport.height },
    isMobile: viewport.mobile,
    hasTouch: viewport.mobile,
    locale: 'ja-JP',
    timezoneId: 'Asia/Tokyo',
  })
  const page = await context.newPage()
  await installApiStubs(page, apiHandler)
  const gear = page.getByRole('button', { name: '再生設定' })
  const menu = page.getByTestId('playback-settings')
  const qualityRow = menu.getByRole('menuitem', { name: '画質', exact: true })
  const shot = async (name) => {
    if (EVIDENCE_DIR) await page.screenshot({ path: path.join(EVIDENCE_DIR, `${viewport.width}-${name}.png`) })
  }
  const open = async (id) => {
    await page.goto(`${URL_BASE}/recordings/${id}`, { waitUntil: 'domcontentloaded' })
    await page.waitForFunction(() => document.querySelector('video')?.readyState >= 1, undefined, { timeout: 15_000 })
    await fontsSettled(page)
    // 版の一覧にも同じ名前が出る。そこでページが横に広がると、スマートフォンでは表示領域ごと広がり、シートも画面からはみ出す。
    await page.getByRole('tab', { name: '版' }).click()
    const pageWidth = await page.evaluate(() => document.documentElement.scrollWidth)
    if (pageWidth > viewport.width) ng.push(`${viewport.width}px: 版の一覧でページが横に広がる（${pageWidth}px）`)
    await gear.click()
    await qualityRow.waitFor({ timeout: 5000 })
  }

  // 操作が時間切れになっても、それまでの NG と残りの幅の結果を出す。
  try {
    const cutLabel = `${viewport.width}px カット版`
    log(`\n=== ${cutLabel} ===`)
    await open(1)
    const cut = await page.evaluate(measureMenu)
    log(JSON.stringify(cut))
    checkRows(cutLabel, cut, `カット版（${CUT_PROFILE}）`)
    await shot('cut')

    const longLabel = `${viewport.width}px 128 文字`
    log(`\n=== ${longLabel} ===`)
    await open(2)
    const long = await page.evaluate(measureMenu)
    log(JSON.stringify(long))
    const longRow = checkRows(longLabel, long, LONG_PROFILE)
    if (!longRow?.value?.clipped) ng.push(`${longLabel}: 前提: 現在値が省略されるほど長くない`)
    await shot('long')

    // 画質の選択画面では完全な名前を読める。
    await qualityRow.click()
    await menu.getByRole('menuitemradio').first().waitFor({ timeout: 5000 })
    const quality = await page.evaluate(measureMenu)
    log(JSON.stringify(quality.options))
    checkMenuBox(`${longLabel} 画質`, quality)
    if (JSON.stringify(quality.options.map((item) => item.text)) !== JSON.stringify([LONG_PROFILE, 'h264'])) {
      ng.push(`${longLabel}: 画質の選択肢が期待と違う（${JSON.stringify(quality.options.map((item) => item.text))}）`)
    }
    for (const item of quality.options) {
      if (item.hidden) ng.push(`${longLabel}: 画質の選択肢「${item.text.slice(0, 20)}」の名前が隠れて読めない`)
      if (!item.size || item.label.right > item.size.left || item.size.right > item.option.right) {
        ng.push(`${longLabel}: 画質の選択肢「${item.text.slice(0, 20)}」の名前とサイズが重なるか、はみ出す`)
      }
    }
    await shot('long-quality')

    // 長い名前の選択肢から短い名前へ、キーボードだけで切り替えて戻す。
    for (const [key, expected] of [['ArrowDown', 'h264'], ['ArrowUp', LONG_PROFILE]]) {
      await page.keyboard.press(key)
      await page.keyboard.press('Enter')
      await menu.waitFor({ state: 'detached', timeout: 5000 })
      await gear.click()
      await qualityRow.waitFor({ timeout: 5000 })
      const description = await page.evaluate(() => {
        const row = document.querySelector('[data-testid="playback-settings"] [data-submenu="quality"]')
        return document.getElementById(row.getAttribute('aria-describedby')).textContent
      })
      if (description !== expected) {
        ng.push(`${longLabel}: キーボードで選んだ画質が現在値にならない（${description.slice(0, 30)} / 期待 ${expected.slice(0, 30)}）`)
      }
      await qualityRow.focus()
      await page.keyboard.press('ArrowRight')
      await menu.getByRole('menuitemradio', { checked: true }).waitFor({ timeout: 5000 })
    }
  } catch (error) {
    ng.push(`${viewport.width}px: 操作を続けられない（${String(error).split('\n')[0]}）`)
  }
  await context.close()
}

await finish(ng, browser)
