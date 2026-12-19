/// <reference lib="dom" />

import { readFileSync } from 'node:fs'
import path from 'node:path'

import { describe, expect, it } from 'vitest'

import {
  insertBeforeStylesheet,
  preloadScript,
  readRouteModules,
  routePattern,
  routePreloads,
  type OutputItemLike,
} from './route-preload.ts'

const routesFile = path.resolve(__dirname, '../src/routes.tsx')

describe('readRouteModules', () => {
  it('reads every lazy route of routes.tsx with its path', () => {
    const source = readFileSync(routesFile, 'utf8')
    const modules = readRouteModules(source)
    expect(modules.length).toBe(source.match(/lazyRouteComponent\(/g)!.length)
    expect(modules).toContainEqual({ routePath: '/recordings', importPath: './pages/recordings' })
    expect(modules).toContainEqual({ routePath: '/recordings/$id', importPath: './pages/recording-detail' })
    expect(modules).toContainEqual({ routePath: '/programs', importPath: './pages/programs' })
    expect(modules).toContainEqual({ routePath: '/', importPath: './pages/home' })
  })

  it('skips routes without a lazy component', () => {
    const source = `const a = createRoute({
  getParentRoute: () => rootRoute,
  path: '/shelves',
  beforeLoad: () => { throw redirect({ to: '/series' }) },
})
const b = createRoute({
  getParentRoute: () => rootRoute,
  path: '/series',
  component: lazyRouteComponent(() => import('./pages/series'), 'SeriesPage'),
})`
    expect(readRouteModules(source)).toEqual([{ routePath: '/series', importPath: './pages/series' }])
  })

  it('fails when a lazy route is nested under another route', () => {
    const source = `const a = createRoute({
  getParentRoute: () => recordingsRoute,
  path: '$id',
  component: lazyRouteComponent(() => import('./pages/recording-detail'), 'RecordingDetailPage'),
})`
    expect(() => readRouteModules(source)).toThrow(/parent is not rootRoute/)
  })

  it('fails when a lazy route has no path', () => {
    const source = `const a = createRoute({
  id: 'layout',
  component: lazyRouteComponent(() => import('./pages/layout'), 'Layout'),
})`
    expect(() => readRouteModules(source)).toThrow(/without a path/)
  })

  it('fails when a lazy component is outside a createRoute block it can read', () => {
    const source = `const a = createRoute({ path: '/x', component: lazyRouteComponent(() => import('./pages/x'), 'X') })`
    expect(() => readRouteModules(source)).toThrow(/read 0 lazy routes/)
  })
})

describe('routePattern', () => {
  const matches = (routePath: string, pathname: string) => new RegExp(routePattern(routePath)).test(pathname)

  it('matches the root only exactly', () => {
    expect(matches('/', '/')).toBe(true)
    expect(matches('/', '/recordings')).toBe(false)
  })

  it('matches a static path with or without a trailing slash', () => {
    expect(matches('/recordings', '/recordings')).toBe(true)
    expect(matches('/recordings', '/recordings/')).toBe(true)
    expect(matches('/recordings', '/recordings/12')).toBe(false)
    expect(matches('/recordings', '/recordingsx')).toBe(false)
  })

  it('matches one segment for each parameter', () => {
    expect(matches('/recordings/$id', '/recordings/12')).toBe(true)
    expect(matches('/recordings/$id', '/recordings/12/series')).toBe(false)
    expect(matches('/recordings/$id/series', '/recordings/12/series')).toBe(true)
    expect(matches('/cm-logos/$networkId/$serviceId', '/cm-logos/32736/1024')).toBe(true)
    expect(matches('/cm-logos/$networkId/$serviceId', '/cm-logos/32736')).toBe(false)
  })

  it('puts the base before the path', () => {
    expect(new RegExp(routePattern('/recordings', '/app/')).test('/app/recordings')).toBe(true)
    expect(new RegExp(routePattern('/recordings', '/app/')).test('/recordings')).toBe(false)
    expect(new RegExp(routePattern('/', '/app/')).test('/app/')).toBe(true)
  })

  it('escapes regular expression characters in static segments', () => {
    expect(matches('/a.b', '/a.b')).toBe(true)
    expect(matches('/a.b', '/axb')).toBe(false)
  })
})

describe('routePreloads', () => {
  const chunk = (fileName: string, imports: string[], extra: { isEntry?: boolean; facadeModuleId?: string } = {}) => ({
    type: 'chunk' as const,
    fileName,
    imports,
    isEntry: extra.isEntry ?? false,
    facadeModuleId: extra.facadeModuleId ?? null,
  })
  const bundle: Record<string, OutputItemLike> = {
    'assets/index.js': chunk('assets/index.js', ['assets/vendor.js'], { isEntry: true, facadeModuleId: '/src/main.tsx' }),
    'assets/vendor.js': chunk('assets/vendor.js', []),
    'assets/recordings.js': chunk('assets/recordings.js', ['assets/index.js', 'assets/row.js'], {
      facadeModuleId: '/src/pages/recordings.tsx',
    }),
    'assets/row.js': chunk('assets/row.js', ['assets/vendor.js', 'assets/icon.js']),
    'assets/icon.js': chunk('assets/icon.js', []),
    'assets/index.css': { type: 'asset', fileName: 'assets/index.css' },
  }

  it('lists the page chunk and its static imports, without what the entry already loads', () => {
    const routes = routePreloads(
      [{ routePath: '/recordings', importPath: './pages/recordings' }],
      bundle,
      (importPath) => path.posix.join('/src', importPath) + '.tsx',
    )
    expect(routes).toEqual([
      { pattern: '^/recordings/?$', files: ['assets/recordings.js', 'assets/row.js', 'assets/icon.js'] },
    ])
  })

  it('tries routes with more static segments first', () => {
    const pages: Record<string, OutputItemLike> = {
      'assets/index.js': chunk('assets/index.js', [], { isEntry: true, facadeModuleId: '/src/main.tsx' }),
      'assets/detail.js': chunk('assets/detail.js', [], { facadeModuleId: '/src/pages/detail.tsx' }),
      'assets/new.js': chunk('assets/new.js', [], { facadeModuleId: '/src/pages/new.tsx' }),
      'assets/list.js': chunk('assets/list.js', [], { facadeModuleId: '/src/pages/list.tsx' }),
    }
    const routes = routePreloads(
      [
        { routePath: '/recordings', importPath: './pages/list' },
        { routePath: '/recordings/$id', importPath: './pages/detail' },
        { routePath: '/recordings/new', importPath: './pages/new' },
      ],
      pages,
      (importPath) => path.posix.join('/src', importPath) + '.tsx',
    )
    expect(routes.map((route) => route.files[0])).toEqual(['assets/new.js', 'assets/detail.js', 'assets/list.js'])
  })

  it('fails when a page has no chunk', () => {
    expect(() =>
      routePreloads([{ routePath: '/x', importPath: './pages/x' }], bundle, (importPath) => importPath),
    ).toThrow(/no chunk/)
  })
})

describe('insertBeforeStylesheet', () => {
  it('puts the script before the stylesheet, after the entry script', () => {
    const html = `<head>
    <meta charset="UTF-8" />
    <script type="module" crossorigin src="/assets/index.js"></script>
    <link rel="stylesheet" crossorigin href="/assets/index.css">
  </head>`
    const out = insertBeforeStylesheet(html, 'run()')
    expect(out.indexOf('<script>run()</script>')).toBeGreaterThan(out.indexOf('/assets/index.js'))
    expect(out.indexOf('<script>run()</script>')).toBeLessThan(out.indexOf('/assets/index.css'))
    expect(out.indexOf('<meta charset')).toBeLessThan(1024)
  })

  it('puts the script at the end of head without a stylesheet', () => {
    expect(insertBeforeStylesheet('<head><title>x</title></head><body></body>', 'run()')).toBe(
      '<head><title>x</title><script>run()</script>\n    </head><body></body>',
    )
  })
})

describe('preloadScript', () => {
  const run = (pathname: string) => {
    document.head.innerHTML = ''
    window.history.replaceState(null, '', pathname)
    const script = preloadScript(
      [
        { pattern: '^/recordings/?$', files: ['assets/recordings.js', 'assets/row.js'] },
        { pattern: '^/recordings/[^/]+/?$', files: ['assets/detail.js'] },
      ],
      '/',
    )
    new Function(script)()
    return [...document.head.querySelectorAll('link')].map((link) => ({
      rel: link.rel,
      href: link.getAttribute('href'),
      crossOrigin: link.getAttribute('crossorigin'),
    }))
  }

  it('preloads the chunks of the route that matches the location', () => {
    expect(run('/recordings')).toEqual([
      { rel: 'modulepreload', href: '/assets/recordings.js', crossOrigin: '' },
      { rel: 'modulepreload', href: '/assets/row.js', crossOrigin: '' },
    ])
    expect(run('/recordings/12')).toEqual([{ rel: 'modulepreload', href: '/assets/detail.js', crossOrigin: '' }])
  })

  it('does nothing for a location without a route', () => {
    expect(run('/unknown')).toEqual([])
  })
})
