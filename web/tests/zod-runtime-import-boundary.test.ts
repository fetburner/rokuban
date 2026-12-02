import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const sourceRoot = resolve(process.cwd(), 'src')
const fullSchemaFile = resolve(sourceRoot, 'api/zod.ts')
const importSpecifier = /\b(?:from\s+|import\s*(?:\(\s*)?)['"]([^'"]+)['"]/gu
const sourceExtensions = ['', '.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']

function resolveSourceImport(importer: string, specifier: string): string | undefined {
  const base = specifier.startsWith('@/')
    ? resolve(sourceRoot, specifier.slice(2))
    : specifier.startsWith('.')
      ? resolve(dirname(importer), specifier)
      : undefined
  if (base === undefined) return undefined

  const candidates = [
    ...sourceExtensions.map((extension) => `${base}${extension}`),
    ...sourceExtensions.slice(1).map((extension) => resolve(base, `index${extension}`)),
  ]
  return candidates.find((candidate) => existsSync(candidate) && statSync(candidate).isFile())
}

function importsFullSchema(source: string, importer: string): boolean {
  return Array.from(source.matchAll(importSpecifier), ([, specifier]) => specifier).some((specifier) => {
    if (specifier === undefined) return false
    return resolveSourceImport(importer, specifier) === fullSchemaFile
  })
}

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = resolve(directory, entry.name)
    if (entry.isDirectory()) return sourceFiles(path)
    return /\.tsx?$/u.test(entry.name) ? [path] : []
  })
}

describe('OpenAPI Zod generation boundary', () => {
  it.each([
    ['bare alias', "import { Schema } from '@/api/zod'", 'lib/consumer.ts', true],
    ['alias extension', "import { Schema } from '@/api/zod.ts'", 'lib/consumer.ts', true],
    ['deep relative import', "import { Schema } from '../../api/zod'", 'lib/nested/consumer.ts', true],
    ['side-effect import', "import '@/api/zod'", 'lib/consumer.ts', true],
    ['dynamic import', "void import('@/api/zod.ts')", 'lib/consumer.ts', true],
    ['operation-scoped alias', "import { Schema } from '@/api/zod/search-programs'", 'lib/consumer.ts', false],
    ['operation-scoped relative import', "import { Schema } from '../api/zod/search-programs'", 'lib/consumer.ts', false],
  ])('resolves %s to the generated full-schema file correctly', (_name, source, importer, expected) => {
    expect(importsFullSchema(source, resolve(sourceRoot, importer))).toBe(expected)
  })

  it('keeps the full generated module out of application source imports', () => {
    const offenders = sourceFiles(sourceRoot)
      .filter((path) => importsFullSchema(readFileSync(path, 'utf8'), path))
      .map((path) => path.slice(sourceRoot.length))

    expect(offenders).toEqual([])
  })
})
