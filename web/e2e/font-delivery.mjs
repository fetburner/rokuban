// 和文フォントの配信（Noto Sans JP を描画を止めずに読む構成）の受け入れ判定。
//
// 見るのは次の 3 点。jsdom では @font-face の取得もフォントの当たり方も測れないので、
// ここが唯一の判定手段になる（web/e2e/README.md「jsdom が測れないもの」）。
//
//   ① 2 書体と tabular-nums が実際に効いている。Noto の @font-face が読めていて、
//      数字は Geist の tnum で等幅になる（比べる対照は通常の比例数字）
//   ② 任意字種で欠字しない。拡張漢字・丸数字・全角英数・半角カナ・記号を、
//      フォントスタック（`body` の font-family）で描いたときに「どのフォントにも
//      無い字（tofu）」と画素が同じにならない。Noto が担う字は Noto の面が実際に
//      読み込まれていることまで見る（システムフォールバックで偶然描けるのを除く）
//   ③ 取得失敗・低速でも崩れない。フォントファイル（woff2）を中断・遅延させても、
//      本文はシステムフォールバックで描かれ、読み込み中の CLS が 0.10 以下。
//      見ているのは一覧が空の画面のレイアウトシフトだけ。データのある画面で
//      フォントが遅れて差し替わる分（実測で約 0.03）は判定に含めていない
//      （docs/frontend/stack.md「サイズへの影響」）
//
// 対象は /search。API は空の応答で差し替える。
//
//   pnpm build && pnpm preview --port 4173 --strictPort &
//   E2E_URL=http://localhost:4173 node e2e/run.mjs font-delivery
//
// 合格なら exit 0、1 つでも NG なら exit 1。
import {
  finish,
  installApiStubs,
  launchBrowser,
  log,
  verifyBundleMatchesOrExit,
} from './lib.mjs'

const URL_BASE = process.env.E2E_URL ?? 'http://localhost:4173'
const CLS_THRESHOLD = 0.1
const ng = []

/**
 * ARBITRARY_CHARS は番組名に現れうる字種の見本。共通 UI の文字だけに絞った
 * サブセットでは欠ける字を入れている（docs/frontend/stack.md の罠）。
 *
 * NOTO_CHARS は Noto Sans JP が持つ字（拡張漢字・丸数字・全角英数・半角カナ）。
 * ここに入る字は、スタックの中で Noto の面が実際に読み込まれていなければならない。
 */
const ARBITRARY_CHARS = [
  '𠮷', // 拡張漢字 B（U+20BB7）
  '㐂', // 拡張漢字 A（U+3402）
  '﨑', // 互換漢字（U+FA11）
  '①', '⑳', // 丸数字
  '㈱', // 記号（会社名の略）
  '※', '〜', '～', // 記号・波ダッシュ（U+301C と全角チルダ U+FF5E）
  'Ａ', 'Ｚ', '１', '９', // 全角英数
  'ｱ', 'ﾝ', // 半角カナ
  '♪', '★', // 記号
  'Ⅻ', // ローマ数字
]
const NOTO_CHARS = ['𠮷', '㐂', '﨑', '①', '⑳', 'Ａ', 'Ｚ', '１', '９', 'ｱ', 'ﾝ']

/**
 * probeFonts は各字を実際のフォントスタックで描き、tofu（どのフォントにも無い字の
 * 描き方）と画素が一致するかで欠字を判定する。tofu の基準は私用領域の非文字
 * U+10FFFD（どの面にも無い字）を同じスタックで描いたもの。幅では判定できない:
 * 全角の字と tofu は同じ 1em 幅になる（実測: 幅 16px で両方が出る）。
 * Noto が担う字は、その字を含む Noto の面が読み込まれていることも見る。
 */
async function probeFonts(page) {
  return page.evaluate(
    async ({ chars, notoChars }) => {
      const stack = getComputedStyle(document.body).fontFamily
      const font = `16px ${stack}`
      const canvas = document.createElement('canvas')
      canvas.width = 32
      canvas.height = 32
      const ctx = canvas.getContext('2d', { willReadFrequently: true })
      const pixels = (text) => {
        ctx.clearRect(0, 0, 32, 32)
        ctx.font = font
        ctx.fillStyle = '#000'
        ctx.fillText(text, 0, 24)
        return Array.from(ctx.getImageData(0, 0, 32, 32).data).join(',')
      }
      await document.fonts.load(font, 'あ')
      const tofu = pixels('\u{10FFFD}')
      const results = []
      for (const ch of chars) {
        // Noto の面を、その字を含むものだけ読み込ませてから描く
        const notoFaces = await document.fonts.load(`16px "Noto Sans JP Variable"`, ch)
        results.push({
          ch,
          tofu: pixels(ch) === tofu,
          notoLoaded: notoFaces.filter((f) => f.status === 'loaded').length,
          notoExpected: notoChars.includes(ch),
        })
      }
      return { stack, results }
    },
    { chars: ARBITRARY_CHARS, notoChars: NOTO_CHARS },
  )
}

/**
 * probeDigits は数字の等幅を見る。html の tabular-nums が継承されている要素と、
 * 対照（比例数字に戻した要素）の 1 と 8 の幅を比べる。
 */
async function probeDigits(page) {
  return page.evaluate(() => {
    const measure = (text, extra) => {
      const span = document.createElement('span')
      span.textContent = text
      span.style.cssText = `position:absolute;visibility:hidden;white-space:nowrap;${extra}`
      document.body.append(span)
      const width = span.getBoundingClientRect().width
      span.remove()
      return width
    }
    return {
      htmlNumeric: getComputedStyle(document.documentElement).fontVariantNumeric,
      inheritedOnes: measure('1111', ''),
      inheritedEights: measure('8888', ''),
      proportionalOnes: measure('1111', 'font-variant-numeric: normal'),
      proportionalEights: measure('8888', 'font-variant-numeric: normal'),
    }
  })
}

/**
 * measureCls は /search をモバイル幅で開き、Noto の CSS の取得を `mode` に従って
 * 乱す（none: 通常 / abort: 失敗 / delay: 3 秒遅延）ときの読み込み CLS を返す。
 */
async function measureCls(browser, mode) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } })
  const page = await context.newPage()
  await page.addInitScript(() => {
    const supported = globalThis.PerformanceObserver?.supportedEntryTypes ?? []
    if (!supported.includes('layout-shift')) {
      window.__clsTotal = undefined
      return
    }
    window.__clsTotal = 0
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        if (!entry.hadRecentInput) window.__clsTotal += entry.value
      }
    }).observe({ type: 'layout-shift', buffered: true })
  })
  await installApiStubs(page, async ({ path: p, json, route }) => {
    if (p === '/api/events') return route.fulfill({ status: 204 })
    if (p === '/api/sites') return json(['default'])
    if (p === '/api/capabilities') return json({ live: false, cmDetect: false })
    return json([])
  })
  // 乱す対象はフォントファイル（woff2）。CSS は乱さない（CSS が失敗すると本文の
  // スタイルごと消えるので、「フォントが取れない」の判定にならない）。乱した回数を
  // 返し、空振りを検出する
  let hits = 0
  await page.route('**/*.woff2', async (route) => {
    hits++
    if (mode === 'abort') return route.abort()
    if (mode === 'delay') await new Promise((resolve) => setTimeout(resolve, 3000))
    return route.continue()
  })
  await page.goto(URL_BASE + '/search', { waitUntil: 'load' })
  await page.getByRole('button', { name: '詳細条件を表示', exact: true }).waitFor({ timeout: 15000 })
  await page.waitForTimeout(3500)
  const cls = await page.evaluate(() => window.__clsTotal)
  // 失敗時も本文は描けていること（フォールバックで表示される）
  const visible = await page.getByRole('button', { name: '詳細条件を表示', exact: true }).isVisible()
  await context.close()
  return { cls, visible, hits }
}

log('\n=== ⓪ 前提条件 ===')
await verifyBundleMatchesOrExit(URL_BASE, ng)

const browser = await launchBrowser()
const context = await browser.newContext({ viewport: { width: 1280, height: 900 } })
const page = await context.newPage()
await installApiStubs(page, async ({ path: p, json, route }) => {
  if (p === '/api/events') return route.fulfill({ status: 204 })
  if (p === '/api/sites') return json(['default'])
  if (p === '/api/capabilities') return json({ live: false, cmDetect: false })
  return json([])
})
await page.goto(URL_BASE + '/search', { waitUntil: 'load' })
await page.getByRole('button', { name: '詳細条件を表示', exact: true }).waitFor({ timeout: 15000 })
// Noto の面は CSS が読まれた後に現れる。読み込みを待ってから判定する
await page.waitForFunction(() => document.fonts.status === 'loaded')

log('\n=== ① 2 書体と tabular-nums ===')
const digits = await probeDigits(page)
log(`  html の font-variant-numeric: ${digits.htmlNumeric}`)
log(`  tabular の 1111 / 8888: ${digits.inheritedOnes} / ${digits.inheritedEights}`)
log(`  比例の 1111 / 8888: ${digits.proportionalOnes} / ${digits.proportionalEights}`)
if (digits.htmlNumeric !== 'tabular-nums') ng.push(`① html に tabular-nums が効いていない（${digits.htmlNumeric}）`)
if (Math.abs(digits.inheritedOnes - digits.inheritedEights) > 0.01) {
  ng.push(`① tabular-nums で数字の幅が揃わない（1111=${digits.inheritedOnes} 8888=${digits.inheritedEights}）`)
}
if (Math.abs(digits.proportionalOnes - digits.proportionalEights) < 0.5) {
  ng.push('① 対照の比例数字でも幅が揃っている（tabular の判定が意味を持たない）')
}
const notoFaces = await page.evaluate(() =>
  [...document.fonts].filter((f) => f.family.includes('Noto Sans JP Variable')).length,
)
log(`  Noto の @font-face 数: ${notoFaces}`)
if (notoFaces < 124) ng.push(`① Noto Sans JP の @font-face が 124 個読めていない（${notoFaces}）`)

log('\n=== ② 任意字種の欠字 ===')
const probe = await probeFonts(page)
log(`  stack: ${probe.stack}`)
for (const r of probe.results) {
  log(`  ${r.ch} tofu=${r.tofu} Noto面loaded=${r.notoLoaded} 期待Noto=${r.notoExpected}`)
  if (r.tofu) ng.push(`② 「${r.ch}」が欠字（tofu と同じ描き方）`)
  if (r.notoExpected && r.notoLoaded === 0) ng.push(`② 「${r.ch}」は Noto が担う字なのに Noto の面が読めていない`)
}
await context.close()

log('\n=== ③ 取得失敗・低速時の CLS ===')
for (const mode of ['none', 'abort', 'delay']) {
  const { cls, visible, hits } = await measureCls(browser, mode)
  log(`  mode=${mode} CLS=${cls} 本文表示=${visible} Noto CSS の要求=${hits}`)
  if (hits === 0) ng.push(`③ mode=${mode}: Noto CSS が要求されず、乱しが効いていない（空振り）`)
  if (cls === undefined) {
    ng.push(`③ mode=${mode}: layout-shift が計測できない（判定不能）`)
  } else if (cls > CLS_THRESHOLD) {
    ng.push(`③ mode=${mode}: 読み込み CLS が ${cls.toFixed(3)}（しきい値 ${CLS_THRESHOLD} 超）`)
  }
  if (!visible) ng.push(`③ mode=${mode}: Noto の取得失敗・遅延で本文が描けていない`)
}

await finish(ng, browser)
