import { readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const sourceRoot = fileURLToPath(new URL('../src/', import.meta.url))
const importSpecifier = /\b(?:from\s+|import\s*(?:\(\s*)?)['"]([^'"]+)['"]/gu
const fullSchemaPath = /^(?:@\/api\/zod|(?:\.\.?\/)+api\/zod|\.\/zod)(?:\.(?:[cm]?[jt]sx?))?$/u

function importsFullSchema(source: string): boolean {
  return Array.from(source.matchAll(importSpecifier), ([, specifier]) => specifier).some(
    (specifier) => specifier !== undefined && fullSchemaPath.test(specifier),
  )
}

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = resolve(directory, entry.name)
    if (entry.isDirectory()) return sourceFiles(path)
    return /\.tsx?$/u.test(entry.name) ? [path] : []
  })
}

describe('OpenAPI Zod generation boundary', () => {
  it('keeps the full generated module out of application source imports', () => {
    const offenders = sourceFiles(sourceRoot)
      .filter((path) => importsFullSchema(readFileSync(path, 'utf8')))
      .map((path) => path.slice(sourceRoot.length))

    expect(offenders).toEqual([])
  })
})
