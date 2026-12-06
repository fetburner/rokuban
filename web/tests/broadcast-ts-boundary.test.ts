import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

/**
 * `web/src` が放送 TS や ARIB の構造を読まない（不変条件 6）境界を、依存の粒度で固定する。
 *
 * `docs/recording/delegation.md`「ブラウザにも同じ境界を適用する」に従い、公開 API
 * の中で解釈を閉じるライブラリだけを許可リストに置く。ブラウザが受け取ったバイト列を
 * `web/src` が読まず次のライブラリに渡すことも条件だが、自前のコードで TS を解読する
 * 経路はこの判定では捕まらない（レビューで止める）。
 *
 * 名前で放送 TS 関連の依存を拾い、許可リストにないものが `dependencies` にあれば落とす。
 * `devDependencies` は計器（e2e）が基準として放送 TS を読むことを許しているので対象にしない。
 */

const webDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/** 放送 TS の再生・MPEG-2 変換・ARIB 字幕・データ放送の関連依存を名前で拾う。 */
const broadcastTsPackage = /mpegts|mpeg2|arib|b24|bml/i
const allowedBroadcastTsPackages = new Set(['@mpeg2toh264/player', 'aribb24.js'])

describe('放送 TS を解釈するライブラリ', () => {
  it('許可リストにないものが本番の依存に入っていない', () => {
    const pkg = JSON.parse(readFileSync(path.join(webDir, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>
    }
    const unapproved = Object.keys(pkg.dependencies ?? {}).filter(
      (name) => broadcastTsPackage.test(name) && !allowedBroadcastTsPackages.has(name),
    )
    expect(unapproved).toEqual([])
  })
})
