import { readFileSync } from 'node:fs'
import path from 'node:path'

import type { Plugin } from 'vite'

/** 画面の遅延読み込みのモジュール（routes.tsx の import 先）と、その画面の URL の path の型。 */
export interface RouteModule {
  /** TanStack Router の path。`$name` は 1 区切りの引数を表す。 */
  routePath: string
  /** routes.tsx から見た import 先（`./pages/recordings` など）。 */
  importPath: string
}

const routeBlock = /createRoute\(\{([\s\S]*?)\n\}\)/g
const routePathField = /\bpath:\s*'([^']+)'/
const lazyImport = /lazyRouteComponent\(\s*\(\)\s*=>\s*import\('([^']+)'\)/
const rootParent = /\bgetParentRoute:\s*\(\)\s*=>\s*rootRoute\b/

/**
 * readRouteModules は routes.tsx の各 createRoute から、path と lazyRouteComponent の import 先の組を読む。
 * 画面を遅延読み込みしないルート（リダイレクトなど）は返さない。
 * lazyRouteComponent を持つのに path が読めないルートがあれば、取りこぼしになるので例外にする。
 * path は絶対パスとして読むので、親が rootRoute でないルート（親の path に続ける相対の path）も例外にする。
 */
export function readRouteModules(source: string): RouteModule[] {
  const modules: RouteModule[] = []
  for (const [, body = ''] of source.matchAll(routeBlock)) {
    const lazy = lazyImport.exec(body)
    if (!lazy) continue
    const routePath = routePathField.exec(body)?.[1]
    if (!routePath) throw new Error(`route-preload: a lazy route without a path: ${lazy[1]}`)
    if (!rootParent.test(body)) {
      throw new Error(`route-preload: a lazy route whose parent is not rootRoute: ${routePath} (${lazy[1]})`)
    }
    modules.push({ routePath, importPath: lazy[1]! })
  }
  const lazyCount = source.match(new RegExp(lazyImport.source, 'g'))?.length ?? 0
  if (lazyCount !== modules.length) {
    throw new Error(`route-preload: read ${modules.length} lazy routes, but routes.tsx has ${lazyCount}`)
  }
  return modules
}

/**
 * routePattern は TanStack Router の path を、location.pathname に当てる正規表現の文字列にする。
 * 末尾のスラッシュは有っても無くてもよい。`$name` は 1 区切り（スラッシュを含まない 1 文字以上）に当たる。
 * base は Vite の base で、pathname の先頭に付く。ルーターの basepath は base と同じ値であることを前提にする。
 * 2 つがずれると、どのルートにも当たらず先読みが黙って止まる（画面は従来どおり後から取る）。
 */
export function routePattern(routePath: string, base = '/'): string {
  const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const prefix = escape(base.replace(/\/+$/, ''))
  const segments = routePath.split('/').filter((segment) => segment !== '')
  if (segments.length === 0) return `^${prefix}/$`
  const body = segments.map((segment) => (segment.startsWith('$') ? '[^/]+' : escape(segment))).join('/')
  return `^${prefix}/${body}/?$`
}

/**
 * routeSpecificity は、同じ URL に当たりうるルートを並べる鍵である。TanStack Router と同じく、
 * 静的な区切りの多いルートを引数のあるルートより先に試す。
 */
function routeSpecificity(routePath: string): [number, number] {
  const segments = routePath.split('/').filter((segment) => segment !== '')
  return [segments.filter((segment) => !segment.startsWith('$')).length, segments.length]
}

/** 出力のチャンクのうち、ここで使う項目だけ。 */
export interface OutputChunkLike {
  type: 'chunk'
  fileName: string
  isEntry: boolean
  facadeModuleId: string | null
  imports: string[]
}

/** 出力の 1 項目。チャンク以外（CSS・画像など）は type だけを見る。 */
export type OutputItemLike = OutputChunkLike | { type: 'asset'; fileName: string }

/**
 * routePreloads は、ルートごとに、画面のチャンクとその静的な import の閉包のファイル名を返す。
 * 入口のチャンクとその静的な import の閉包は HTML が既に読むので除く。
 * pageFile は import 先をモジュールの絶対パスに直す関数で、チャンクの facadeModuleId と比べる。
 */
export function routePreloads(
  modules: RouteModule[],
  bundle: Record<string, OutputItemLike>,
  pageFile: (importPath: string) => string,
  base = '/',
): Array<{ pattern: string; files: string[] }> {
  const chunks = Object.values(bundle).filter((item): item is OutputChunkLike => item.type === 'chunk')
  const byFile = new Map(chunks.map((chunk) => [chunk.fileName, chunk]))
  const closure = (roots: string[]) => {
    const seen = new Set<string>()
    const visit = (fileName: string) => {
      if (seen.has(fileName)) return
      seen.add(fileName)
      for (const imported of byFile.get(fileName)?.imports ?? []) visit(imported)
    }
    roots.forEach(visit)
    return seen
  }
  const loaded = closure(chunks.filter((chunk) => chunk.isEntry).map((chunk) => chunk.fileName))
  const ordered = [...modules].sort((a, b) => {
    const [aStatic, aLength] = routeSpecificity(a.routePath)
    const [bStatic, bLength] = routeSpecificity(b.routePath)
    return bStatic - aStatic || bLength - aLength
  })
  return ordered.map(({ routePath, importPath }) => {
    const id = pageFile(importPath)
    const page = chunks.find((chunk) => chunk.facadeModuleId === id)
    if (!page) throw new Error(`route-preload: no chunk for ${importPath} (${routePath})`)
    const files = [...closure([page.fileName])].filter((fileName) => !loaded.has(fileName))
    return { pattern: routePattern(routePath, base), files }
  })
}

/**
 * preloadScript は、開いた URL の画面に当たるルートのチャンクを modulepreload で先に取らせる、
 * HTML に埋め込むスクリプトを返す。最初に当たったルートだけを使う。
 */
export function preloadScript(routes: Array<{ pattern: string; files: string[] }>, base: string): string {
  const table = JSON.stringify(routes.map(({ pattern, files }) => [pattern, files.map((file) => base + file)]))
  return `(function(){var t=${table},p=location.pathname;for(var i=0;i<t.length;i++){if(new RegExp(t[i][0]).test(p)){t[i][1].forEach(function(h){var l=document.createElement('link');l.rel='modulepreload';l.crossOrigin='';l.href=h;document.head.appendChild(l)});return}}})()`
}

/**
 * insertBeforeStylesheet は script を、HTML の最初のスタイルシートの link の直前に入れる。
 * head の中の classic script は、それより前にあって読み込み中のスタイルシートが届くまで実行されない。
 * スタイルシートより後ろに置くと、先読みの開始が CSS の到着まで遅れる。先頭（head-prepend）に置くと、
 * 約 6 KB の script で meta charset が先頭 1024 バイトの外に出る。
 * スタイルシートが無ければ head の末尾に入れる。
 */
export function insertBeforeStylesheet(html: string, script: string): string {
  const tag = `<script>${script}</script>\n    `
  const stylesheet = /<link\b[^>]*\brel=["']?stylesheet\b[^>]*>/i.exec(html)
  if (stylesheet) return html.slice(0, stylesheet.index) + tag + html.slice(stylesheet.index)
  const headEnd = html.indexOf('</head>')
  if (headEnd < 0) throw new Error('route-preload: index.html has no </head>')
  return html.slice(0, headEnd) + tag + html.slice(headEnd)
}

/**
 * routePreload は、HTML の読み込みと同時に、開いた画面のチャンクの取得を始めさせる Vite のプラグインである。
 *
 * 画面のチャンクは routes.tsx の動的 import なので、そのままでは入口のチャンクを取り終えて評価した後に
 * 要求が始まる。HTML に、URL の path から画面のチャンクを選ぶ小さなスクリプトを埋め、入口の取得・評価と
 * 並べて取らせる。どのルートにも当たらない URL では何もしない（画面のチャンクは従来どおり後から取る）。
 */
export function routePreload({ routesFile }: { routesFile: string }): Plugin {
  let base = '/'
  return {
    name: 'rokuban:route-preload',
    apply: 'build',
    configResolved(config) {
      base = config.base
    },
    transformIndexHtml: {
      order: 'post',
      handler(html, ctx) {
        if (!ctx.bundle) return html
        const modules = readRouteModules(readFileSync(routesFile, 'utf8'))
        const dir = path.dirname(routesFile)
        const routes = routePreloads(
          modules,
          ctx.bundle as Record<string, OutputItemLike>,
          (importPath) => path.resolve(dir, importPath) + '.tsx',
          base,
        )
        return insertBeforeStylesheet(html, preloadScript(routes, base))
      },
    },
  }
}
