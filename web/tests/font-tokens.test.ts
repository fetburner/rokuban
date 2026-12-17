import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'
import ts from 'typescript'
import { requireValue } from '../src/test/require-value.ts'

/**
 * 和文フォント基盤（Noto Sans JP）が index.css / fonts-ja.css / src に正しく配線されているかを見るテスト。
 *
 * **フォントが実際に描画に使われるかは jsdom では測れない**（design-tokens.test.ts
 * と同じ理由 --- Tailwind のクラスは解決されず、フォントファイルも取得されない）。
 * 実描画の判定は `web/e2e/design-appearance.mjs`「③ フォントの判定」にある（CDP
 * `CSS.getPlatformFontsForNode` で番組リストの行の実使用フォントに Noto Sans JP
 * と Geist が両方出ることと、和文まじりの文字列で `font-variant-numeric:
 * tabular-nums` が実際に等幅を作ることを DOM の実測幅で見る）。ここで見るのは
 * 文字列として確かめられることだけ:
 *
 *   1. Noto Sans JP を import しているか（自前配布。CDN 参照ではない）。import は
 *      描画を止めるメイン CSS ではなく fonts-ja.css に置き、最初のデータの描画の後に読む
 *   2. `--font-sans` が Geist → Noto Sans JP → 和文システムフォントの順で並んでいるか
 *      （Geist は日本語グリフを持たないので、和文はフォールバックで Noto Sans JP に
 *      渡る。順序を間違えると和文だけでなく英数字まで Noto に落ちる）
 *   3. `tabular-nums` を `html` に一度だけ当てているか（全域適用）
 *   4. コンポーネント側に `tabular-nums` の個別指定が残っていないか
 *      （残っていると「全域適用に統合した」という決定と矛盾する）
 *   5. Geist の到着前の代わりの書体（Geist Fallback）の並び・範囲・縦の計量
 *      （差し替えのシフトを抑える効果そのものは e2e/performance/font-fallback.mjs で
 *      macOS を測る。docs/frontend/stack.md「差し替えで録画行を動かさない」）
 */

const webDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const indexCss = readFileSync(path.join(webDir, 'src/index.css'), 'utf8')
const fontsJaCss = readFileSync(path.join(webDir, 'src/fonts-ja.css'), 'utf8')
const mainTsx = readFileSync(path.join(webDir, 'src/main.tsx'), 'utf8')

/** fontSansValue は `--font-sans:` の値（次のセミコロンまで）を取り出す。 */
function fontSansValue(): string {
  const match = /--font-sans:\s*([^;]+);/.exec(indexCss)
  if (match === null) throw new Error('--font-sans が index.css に無い')
  return requireValue(match[1])
}

/** htmlBaseBlock は `@layer base` 内の `html { ... }` ブロックの中身を返す。 */
function htmlBaseBlock(): string {
  const match = /html\s*\{([^}]*)\}/.exec(indexCss)
  if (match === null) throw new Error('html {} ブロックが index.css に無い')
  return requireValue(match[1])
}

/** walk は dir 以下の .ts / .tsx を再帰的に集める（scripts/check-colors.mjs と同じ形）。 */
function walk(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry)
    if (statSync(full).isDirectory()) out.push(...walk(full))
    else if (/\.tsx?$/.test(entry)) out.push(full)
  }
  return out
}

/**
 * collectArbitraryTextSizes はファイル中のすべての文字列リテラルとテンプレートの
 * 文字部分から `text-[...]` を集める。cva・cn()・テンプレート・素の className を
 * 区別しない。testId は、囲んでいる JSX 要素の className 配下にあるときだけ
 * その要素の data-testid になり、それ以外は null（= 例外になれない）。
 */
function collectArbitraryTextSizes(file: string): Array<{
  file: string
  testId: string | null
  value: string
  fontPx: number | null
}> {
  const sourceText = readFileSync(file, 'utf8')
  const sourceFile = ts.createSourceFile(file, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const markers: Array<{ file: string; testId: string | null; value: string; fontPx: number | null }> = []
  const relativeFile = path.relative(path.join(webDir, 'src'), file)

  /** enclosingTestId は node が className 属性の中にあるとき、その要素の data-testid を返す。 */
  function enclosingTestId(node: ts.Node): string | null {
    for (let cur: ts.Node | undefined = node; cur; cur = cur.parent) {
      if (!ts.isJsxAttribute(cur)) continue
      if (!ts.isIdentifier(cur.name) || cur.name.text !== 'className') return null
      const element = cur.parent.parent
      const testIdAttribute = element.attributes.properties
        .filter(ts.isJsxAttribute)
        .find((item) => ts.isIdentifier(item.name) && item.name.text === 'data-testid')
      return testIdAttribute?.initializer && ts.isStringLiteralLike(testIdAttribute.initializer)
        ? testIdAttribute.initializer.text
        : null
    }
    return null
  }

  function visit(node: ts.Node): void {
    if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      const testId = enclosingTestId(node)
      for (const match of node.text.matchAll(/text-\[([^\]]+)\]/g)) {
        const value = requireValue(match[1])
        if (value.startsWith('color:')) continue
        const pxMatch = /^(\d+(?:\.\d+)?)(px|rem)$/.exec(value)
        const fontPx = pxMatch === null
          ? null
          : Number(requireValue(pxMatch[1])) * (requireValue(pxMatch[2]) === 'rem' ? 16 : 1)
        markers.push({ file: relativeFile, testId, value, fontPx })
      }
    }
    ts.forEachChild(node, visit)
  }

  visit(sourceFile)
  return markers
}

describe('Noto Sans JP の導入', () => {
  it('自前配布（fontsource）を import している', () => {
    // unicode-range 分割のある @fontsource-variable パッケージを使う。CDN 参照
    // （Google Fonts の <link> 等）は自前配布の要件（issue #225）に反するので、
    // node_modules 由来の import であることまで見る
    expect(fontsJaCss).toMatch(/@import\s+["']@fontsource-variable\/noto-sans-jp["'];/)
  })

  it('メイン CSS には置かず、最初のデータの描画の後に fonts-ja.css を読む', () => {
    // メイン CSS に戻すと、和文の字種チャンク（1 画面 0.5〜0.7 MB）が最初の通信になり、
    // モバイル回線で API と画像の帯域を奪う（docs/frontend/stack.md「サイズへの影響」）
    expect(indexCss).not.toMatch(/noto-sans-jp/)
    // 呼び出しの書き方（引数の並びや改行）には依存せず、呼び出しと動的 import が別々にあることを見る
    expect(mainTsx).toMatch(/scheduleJapaneseFont\(/)
    expect(mainTsx).toMatch(/import\(\s*['"]\.\/fonts-ja\.css['"]\s*\)/)
    // 待ちは最初の画面を描いてから始める。画面の JS の取得中に時間切れで読むと、API と帯域を取り合う
    expect(mainTsx).toMatch(/screenReady:[^\n]*router\.subscribe\(\s*['"]onRendered['"]/)
  })

  it('--font-sans が Geist Variable → Noto Sans JP Variable の順で並ぶ', () => {
    const value = fontSansValue()
    const geistIndex = value.indexOf('Geist Variable')
    const notoIndex = value.indexOf('Noto Sans JP Variable')
    expect(geistIndex).toBeGreaterThanOrEqual(0)
    expect(notoIndex).toBeGreaterThanOrEqual(0)
    // 逆順にすると、フォールバックの解決順が変わって英数字まで Noto Sans JP に
    // 渡ってしまう（font-family は先頭から「そのグリフを持つ最初のフォント」を選ぶ）
    expect(geistIndex).toBeLessThan(notoIndex)
  })

  it('--font-sans に和文システムフォントのフォールバックがある', () => {
    // ダウンロード前後（font-display: swap）とダウンロード失敗時の保険。
    // ヒラギノ・游ゴシック・メイリオのいずれかがあればよい
    expect(fontSansValue()).toMatch(/Hiragino|Yu Gothic|Meiryo/)
  })

  it('--font-sans の末尾は総称フォントファミリーで終わる', () => {
    expect(fontSansValue().trim()).toMatch(/sans-serif$/)
  })
})

/** fontFaces は CSS の @font-face ブロックを、記述子の名前と値の対応にして返す。 */
function fontFaces(css: string): Array<Record<string, string>> {
  return [...css.matchAll(/@font-face\s*\{([^}]*)\}/g)].map((match) =>
    Object.fromEntries(requireValue(match[1]).split(';').flatMap((declaration) => {
      const colon = declaration.indexOf(':')
      if (colon < 0) return []
      return [[declaration.slice(0, colon).trim(), declaration.slice(colon + 1).replace(/\s+/g, ' ').trim()]]
    })),
  )
}

/** codePoints は unicode-range の値を、含まれる符号位置の集合にする。 */
function codePoints(range: string): Set<number> {
  const points = new Set<number>()
  for (const part of range.split(',')) {
    const [from, to = from] = part.trim().replace(/^U\+/i, '').split('-')
    for (let point = parseInt(requireValue(from), 16); point <= parseInt(requireValue(to), 16); point++) points.add(point)
  }
  return points
}

/** range は from 以上 to 以下の符号位置を並べる。 */
function range(from: number, to: number): number[] {
  return Array.from({ length: to - from + 1 }, (_, index) => from + index)
}

const percent = (value: string | undefined) => Number.parseFloat(requireValue(value))

describe('Geist の到着前の代わりの書体（Geist Fallback）', () => {
  const fallbackFaces = fontFaces(indexCss).filter((face) => face['font-family'] === "'Geist Fallback'")
  const geistLatin = fontFaces(readFileSync(path.join(webDir, 'node_modules/@fontsource-variable/geist/index.css'), 'utf8'))
    .find((face) => face['font-style'] === 'normal' && face.src?.includes('geist-latin-wght-normal'))

  it('--font-sans で Geist Variable のすぐ後ろ、Noto Sans JP Variable の前に置く', () => {
    // 前に置くと Geist が届いた後も英数字が Arial で描かれ、Noto より後ろでは英数字が Noto で描かれる
    const families = fontSansValue().split(',').map((family) => family.trim().replace(/^'|'$/g, ''))
    expect(families.slice(0, 3)).toEqual(['Geist Variable', 'Geist Fallback', 'Noto Sans JP Variable'])
  })

  it('端末の書体（local）だけを使い、ダウンロードしない', () => {
    expect(fallbackFaces.length).toBeGreaterThan(0)
    for (const face of fallbackFaces) expect(face.src).toMatch(/^local\([^)]*\)(, local\([^)]*\))*$/)
  })

  it('太さの区分ごとに、面どうしの範囲が重ならず、合わせた範囲が Geist が字を持つ符号位置（制御文字と数字を含む）になる', () => {
    // 期待の集合はリテラル。Geist の latin（5.3.1）のうち Geist が字を持つ符号位置に、Geist の cmap に無い
    // 制御文字（U+0000-001F・U+007F-009F）と、別の面が受け持つ数字（U+0030-0039）を足したもの。
    // 範囲を広げると Geist に無い字（― ‼ など）が Noto Sans JP ではなく Arial で描かれる
    const expected = [
      ...range(0x0000, 0x002f), ...range(0x003a, 0x00ac), ...range(0x00ae, 0x00ff),
      0x0131, ...range(0x0152, 0x0153), 0x02bc, 0x02c6, 0x02da, 0x02dc, 0x0304, 0x0308,
      ...range(0x2013, 0x2014), ...range(0x2018, 0x201a), ...range(0x201c, 0x201e), 0x2022, 0x2026,
      ...range(0x2032, 0x2033), ...range(0x2039, 0x203a), 0x2044,
      0x20ac, 0x2122, 0x2191, 0x2193, 0x2212,
      ...range(0x0030, 0x0039),
    ].sort((a, b) => a - b)
    const byWeight = new Map<string, Array<Record<string, string>>>()
    for (const face of fallbackFaces) {
      const weight = requireValue(face['font-weight'])
      byWeight.set(weight, [...(byWeight.get(weight) ?? []), face])
    }
    expect([...byWeight.keys()].sort()).toEqual(['100 549', '550 900'])
    for (const faces of byWeight.values()) {
      const union = new Set<number>()
      for (const face of faces) {
        for (const point of codePoints(requireValue(face['unicode-range']))) {
          expect(union.has(point)).toBe(false)
          union.add(point)
        }
      }
      expect([...union].sort((a, b) => a - b)).toEqual(expected)
    }
  })

  it('各面の範囲が Geist の latin の unicode-range の内側にある', () => {
    const latin = codePoints(requireValue(geistLatin?.['unicode-range']))
    for (const face of fallbackFaces) {
      for (const point of codePoints(requireValue(face['unicode-range']))) expect(latin.has(point)).toBe(true)
    }
  })

  it('Geist に字が無く Arial にある字（― ‼ ‰ など）は、どの面の範囲にも入らない', () => {
    // これらは Noto Sans JP／ヒラギノの全角の字形で描かれる。Arial が先に描くと欧文の字形になる
    // U+2010 ‐ / U+2015 ― / U+2017 ‗ / U+2025 ‥ / U+2030 ‰ / U+203C ‼ / U+203E ‾
    const notInGeist = [0x2010, 0x2015, 0x2017, 0x2025, 0x2030, 0x203c, 0x203e]
    for (const face of fallbackFaces) {
      const points = codePoints(requireValue(face['unicode-range']))
      for (const point of notInGeist) expect(points.has(point)).toBe(false)
    }
  })

  it('縦の計量は size-adjust を掛けると Geist の ascent 100.5% / descent 29.5% / line-gap 0 になる', () => {
    // 縦がずれると、line-height が normal の要素の高さが差し替えで変わる
    for (const face of fallbackFaces) {
      const scale = percent(face['size-adjust']) / 100
      expect(percent(face['ascent-override']) * scale).toBeCloseTo(100.5, 0)
      expect(percent(face['descent-override']) * scale).toBeCloseTo(29.5, 0)
      expect(face['line-gap-override']).toBe('0%')
    }
  })
})

describe('tabular-nums の全域適用', () => {
  it('html に font-variant-numeric: tabular-nums が当たっている（@apply 経由）', () => {
    // Tailwind の `tabular-nums` ユーティリティは font-variant-numeric: tabular-nums
    // を生成する。@apply の対象として html ブロックに乗っているかを見る
    expect(htmlBaseBlock()).toMatch(/@apply[^;]*\btabular-nums\b/)
  })

  it('コンポーネント側に tabular-nums の個別指定が残っていない', () => {
    const offenders: string[] = []
    for (const file of walk(path.join(webDir, 'src'))) {
      const content = readFileSync(file, 'utf8')
      if (content.includes('tabular-nums')) offenders.push(path.relative(webDir, file))
    }
    // 全域適用に統合した後は、個別指定が生き残っていると「html 1 箇所で足りる」
    // という決定と矛盾する。復活したらここで拾う
    expect(offenders).toEqual([])
  })
})

describe('小さい文字の例外', () => {
  it('任意の直値は例外の要素だけに許し、例外でも 11px 未満にしない', () => {
    const allowedExceptionMarkers = new Set([
      ['components/program-grid.tsx', 'program-grid-header-remote-control-key'],
      ['components/program-grid.tsx', 'program-grid-header-site'],
      ['components/program-grid.tsx', 'program-grid-tick'],
      ['components/program-grid.tsx', 'program-grid-now-time'],
      ['components/program-grid.tsx', 'program-grid-cell-reserved-label'],
      ['components/program-grid.tsx', 'program-grid-cell-skip-intent-badge'],
      ['components/program-grid.tsx', 'program-grid-cell-time'],
      ['components/program-grid.tsx', 'program-grid-cell-description'],
      ['components/program-grid.tsx', 'program-grid-cell-genre'],
      ['components/home-ops.tsx', 'home-timeline-tick'],
      ['components/home-ops.tsx', 'home-timeline-now-label'],
      ['components/home-ops.tsx', 'home-timeline-block'],
      ['components/home-ops.tsx', 'home-overage-label'],
    ].map(([file, testId]) => `${file}:${testId}`))
    const directSizes = walk(path.join(webDir, 'src')).flatMap(collectArbitraryTextSizes)
    const violations = directSizes.filter(({ file, testId, fontPx }) => {
      // 例外の外では text-[...] を一切使わない（4 段のトークンを使う）。
      if (!allowedExceptionMarkers.has(`${file}:${testId}`)) return true
      // 例外の中でも 11px 未満は不可。単位が読めない記法は下限を証明できないので落とす。
      return fontPx === null || fontPx < 11
    })
    expect(violations).toEqual([])
  })
})
