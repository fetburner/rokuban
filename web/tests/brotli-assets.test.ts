import { brotliDecompressSync, gzipSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'

import { brotliSidecar } from '../scripts/brotli-assets.ts'

describe('Brotli sidecars for the embedded SPA', () => {
  const js = 'console.log("番組");\n'.repeat(100)
  const css = Buffer.from('.program { color: #765; }\n'.repeat(100))

  it.each([
    ['assets/app-Abc12345.js', js],
    ['assets/index-Abc12_-5.css', css],
  ] as const)('produces a deterministic sidecar for %s with unchanged decoded bytes', (name, source) => {
    const sidecar = brotliSidecar(name, source)
    expect(sidecar).toBeDefined()
    if (!sidecar) throw new Error('missing Brotli sidecar')
    expect(sidecar.fileName).toBe('.brotli/' + name + '.br')
    const original = typeof source === 'string' ? Buffer.from(source) : source
    expect(sidecar.source.byteLength).toBeLessThan(original.byteLength)
    expect(sidecar.source.byteLength).toBeLessThan(gzipSync(original, { level: 6 }).byteLength)
    expect(brotliDecompressSync(sidecar.source)).toEqual(original)
    expect(brotliSidecar(name, source)?.source).toEqual(sidecar.source)
  })

  it.each([
    'index.html',
    'assets/index.js',
    'assets/app-Abc12345.js.map',
    'assets/app-Abc12345.js.br',
    'assets/index-Abc12345.woff2',
    'assets/index-Abc12345.json',
    '.brotli/assets/app-Abc12345.js',
  ])('does not make a sidecar for %s', (name) => {
    expect(brotliSidecar(name, js)).toBeUndefined()
  })

  it('uses the existing 1 KiB boundary in encoded source bytes', () => {
    expect(brotliSidecar('assets/app-Abc12345.js', '番'.repeat(341))).toBeUndefined()
    expect(brotliSidecar('assets/app-Abc12345.js', '番'.repeat(341) + ' ')).toBeDefined()
  })
})
