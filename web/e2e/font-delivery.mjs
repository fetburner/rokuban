// 和文フォントの配信の判定（Noto Sans JP の @font-face は fonts-ja.css にあり、最初のデータの描画の後に読む）。
//
//   ① 判定する字は欠字しない。拡張漢字・丸数字・全角英数・半角カナ・記号を、フォントスタックで
//      描いたときに「どのフォントにも無い字（tofu）」と画素が同じにならず、かつその字を含む
//      Noto の面があり、読み込める（面が無いときと、取得に失敗したときは別の NG）。
//      アプリが配らない字はログに出すだけ
//   ② Geist と Noto の全 @font-face の display が 'swap' と定義されている（docs/frontend/stack.md の
//      判断の維持）。読み込み中・失敗時に本文が実際に描けるかは見ていない
//      （`document.fonts` の FontFace.display を見ている）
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
  fontsSettled,
  installApiStubs,
  launchBrowser,
  log,
  verifyBundleMatchesOrExit,
} from './lib.mjs'

const URL_BASE = process.env.E2E_URL ?? 'http://localhost:4173'
const ng = []

/**
 * ARBITRARY_CHARS は判定する字種の見本。番組名に現れうる字で、共通 UI の文字だけに絞った
 * サブセットでは欠ける字を入れている（docs/frontend/stack.md の罠）。ここに入る字は
 * すべて Noto Sans JP が担う字で、「tofu でない」と「その字を含む Noto の面があり、読み込める」の
 * 両方を課す。①〜⑨ や 〜（U+301C）は Geist が字を持ち、フォントスタックで先の Geist が描くので入れない。
 */
const ARBITRARY_CHARS = [
  '𠮷', // 拡張漢字 B（U+20BB7）
  '㐂', // 拡張漢字 A（U+3402）
  '﨑', // 互換漢字（U+FA11）
  '⑩', '⑳', // 丸数字
  '㈱', // 記号（会社名の略）
  '※', '〒', '～', // 記号・全角チルダ（U+FF5E）
  'Ⅻ', // ローマ数字
  'Ａ', 'Ｚ', '１', '９', // 全角英数
  'ｱ', 'ﾝ', // 半角カナ
  '♪', '★', // 記号
]

/**
 * LOG_ONLY_CHARS は描いた結果をログに出すだけで、合否に使わない字。
 * ≒ は Geist と Noto Sans JP のどの面にも無く、描けるかどうかがホストのシステムフォントで決まる。
 * アプリの配信物の性質を測っていないので判定しない。
 */
const LOG_ONLY_CHARS = ['≒']

/**
 * probeFonts は各字を実際のフォントスタックで描き、tofu（どのフォントにも無い字の描き方）と
 * 画素が一致するかで欠字を判定する。tofu の基準は私用文字 U+10FFFD（どのフォントにも
 * 無いと見なす字）を同じスタックで描いたもの。幅では判定できない: 全角の字と tofu は同じ
 * 1em 幅になる（実測: 幅 16px で両方が出る）。各字について、その字を含む Noto の面を
 * 読み込ませ、読み込めた面の数と、読み込みが失敗したときの例外の文字列を返す。
 */
async function probeFonts(page, chars) {
  return page.evaluate(
    async ({ chars }) => {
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
        // Noto の面を、その字を含むものだけ読み込ませてから描く。取得に失敗すると reject する
        let notoLoaded = 0
        let loadError = null
        try {
          const notoFaces = await document.fonts.load(`16px 'Noto Sans JP Variable'`, ch)
          notoLoaded = notoFaces.filter((f) => f.status === 'loaded').length
        } catch (e) {
          loadError = String(e)
        }
        results.push({ ch, tofu: pixels(ch) === tofu, notoLoaded, loadError })
      }
      return { stack, results }
    },
    { chars },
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
// Noto の面は最初のデータの描画の後に CSS が読まれてから現れる。読み込みを待ってから判定する
await fontsSettled(page)

log('\n=== ① 任意字種の欠字 ===')
const probe = await probeFonts(page, [...ARBITRARY_CHARS, ...LOG_ONLY_CHARS])
log(`  stack: ${probe.stack}`)
for (const r of probe.results) {
  const logOnly = LOG_ONLY_CHARS.includes(r.ch)
  const err = r.loadError ? ` loadError=${r.loadError}` : ''
  log(`  ${r.ch}${logOnly ? '（判定しない）' : ''} tofu=${r.tofu} Noto面loaded=${r.notoLoaded}${err}`)
  if (logOnly) continue
  if (r.tofu) ng.push(`① 「${r.ch}」が欠字（tofu と同じ描き方）`)
  if (r.loadError) ng.push(`① 「${r.ch}」を含む Noto の面を読み込めない（${r.loadError}）`)
  else if (r.notoLoaded === 0) ng.push(`① 「${r.ch}」を含む Noto の面が定義されていない（unicode-range に含む @font-face が無い）`)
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
  ng.push(`② display が swap でない @font-face がある（${names}）。docs/frontend/stack.md の判断（swap）から外れている`)
}
await context.close()

await finish(ng, browser)
