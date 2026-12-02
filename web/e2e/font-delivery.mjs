// 和文フォントの配信の判定（Noto Sans JP の @font-face をメイン CSS に同居させる現行構成）。
//
//   ① 任意字種が欠字しない。拡張漢字・丸数字・全角英数・半角カナ・記号を、フォントスタックで
//      描いたときに「どのフォントにも無い字（tofu）」と画素が同じにならない。Noto が担う字は
//      Noto の面が実際に読み込まれていることまで見る（システムフォールバックで偶然描けるのを除く）
//   ② 読み込み中・失敗時にフォールバックで本文を出す仕組みが残っている。Geist と Noto の
//      全 @font-face の display が 'swap' であること（`document.fonts` の FontFace.display）
//
// 2 書体の使い分けと tabular-nums は checks/design.md の `design-appearance.mjs` が判定する。
// CLS の数値はここでは判定しない（docs/frontend/stack.md「サイズへの影響」を見る）。
//
// /search で測る。API は既定のスタブで差し替える。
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
        const notoFaces = await document.fonts.load(`16px 'Noto Sans JP Variable'`, ch)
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

log('\n=== ① 任意字種の欠字 ===')
const probe = await probeFonts(page)
log(`  stack: ${probe.stack}`)
for (const r of probe.results) {
  log(`  ${r.ch} tofu=${r.tofu} Noto面loaded=${r.notoLoaded} 期待Noto=${r.notoExpected}`)
  if (r.tofu) ng.push(`① 「${r.ch}」が欠字（tofu と同じ描き方）`)
  if (r.notoExpected && r.notoLoaded === 0) ng.push(`① 「${r.ch}」は Noto が担う字なのに Noto の面が読めていない`)
}

log('\n=== ② @font-face の display が swap か ===')
const FAMILIES = ['Noto Sans JP Variable', 'Geist Variable']
const faces = await page.evaluate(() => [...document.fonts].map((f) => ({ family: f.family, display: f.display })))
const ours = faces.filter((f) => FAMILIES.some((name) => f.family.includes(name)))
for (const name of FAMILIES) {
  const n = ours.filter((f) => f.family.includes(name)).length
  log(`  ${name} の @font-face: ${n} 面`)
  // 面が 1 つも無いと、下の display の判定が空振りして通ってしまう
  if (n === 0) ng.push(`② ${name} の @font-face が 1 つも定義されていない（display の判定が空振りする）`)
}
const notSwap = ours.filter((f) => f.display !== 'swap')
log(`  display が swap でない面: ${notSwap.length}`)
if (notSwap.length > 0) {
  const names = [...new Set(notSwap.map((f) => `${f.family}=${f.display}`))].join(', ')
  ng.push(`② display が swap でない @font-face がある（${names}）。読み込み中・失敗時の本文の表示を保証できない`)
}
await context.close()

await finish(ng, browser)
