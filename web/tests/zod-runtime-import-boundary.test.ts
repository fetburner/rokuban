import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'

const sourceRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../src')
const fullSchemaFile = resolve(sourceRoot, 'api/zod.ts')
const sourceExtensions = ['', '.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']
const sourceFilePattern = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/u

function isSourceFile(name: string): boolean {
  return sourceFilePattern.test(name)
}

// runtimeSpecifiers は、実行時に読まれるモジュール指定子だけを集める。
// `import type` / `export type` は verbatimModuleSyntax で消えるので除く。
// `import { type X }` は `import {} from` として残るので数える。
function runtimeSpecifiers(source: string, fileName: string): string[] {
  const specifiers: string[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) {
      if (!node.importClause?.isTypeOnly && ts.isStringLiteral(node.moduleSpecifier)) {
        specifiers.push(node.moduleSpecifier.text)
      }
    } else if (ts.isExportDeclaration(node)) {
      if (!node.isTypeOnly && node.moduleSpecifier !== undefined && ts.isStringLiteral(node.moduleSpecifier)) {
        specifiers.push(node.moduleSpecifier.text)
      }
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const [argument] = node.arguments
      if (argument !== undefined && ts.isStringLiteralLike(argument)) specifiers.push(argument.text)
    }
    ts.forEachChild(node, visit)
  }
  visit(ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest))
  return specifiers
}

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
  return runtimeSpecifiers(source, importer).some(
    (specifier) => resolveSourceImport(importer, specifier) === fullSchemaFile,
  )
}

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = resolve(directory, entry.name)
    if (entry.isDirectory()) return sourceFiles(path)
    return isSourceFile(entry.name) ? [path] : []
  })
}

describe('OpenAPI Zod generation boundary', () => {
  it.each([
    ['bare alias', "import { Schema } from '@/api/zod'", 'lib/consumer.ts', true],
    ['alias extension', "import { Schema } from '@/api/zod.ts'", 'lib/consumer.ts', true],
    ['deep relative import', "import { Schema } from '../../api/zod'", 'lib/nested/consumer.ts', true],
    ['side-effect import', "import '@/api/zod'", 'lib/consumer.ts', true],
    ['dynamic import', "void import('@/api/zod.ts')", 'lib/consumer.ts', true],
    ['dynamic import with template literal', 'void import(`@/api/zod`)', 'lib/consumer.ts', true],
    ['inline type specifier', "import { type Schema } from '@/api/zod'", 'lib/consumer.ts', true],
    ['re-export', "export { Schema } from '@/api/zod'", 'lib/consumer.ts', true],
    ['type-only import', "import type { Schema } from '@/api/zod'", 'lib/consumer.ts', false],
    ['type-only re-export', "export type { Schema } from '@/api/zod'", 'lib/consumer.ts', false],
    ['operation-scoped alias', "import { Schema } from '@/api/zod/search-programs'", 'lib/consumer.ts', false],
    ['operation-scoped relative import', "import { Schema } from '../api/zod/search-programs'", 'lib/consumer.ts', false],
  ])('resolves %s to the generated full-schema file correctly', (_name, source, importer, expected) => {
    expect(importsFullSchema(source, resolve(sourceRoot, importer))).toBe(expected)
  })

  it.each([
    ['a.ts', true],
    ['a.tsx', true],
    ['a.mts', true],
    ['a.cts', true],
    ['a.js', true],
    ['a.jsx', true],
    ['a.mjs', true],
    ['a.cjs', true],
    ['a.json', false],
    ['a.css', false],
  ])('treats %s as a source file: %s', (name, expected) => {
    expect(isSourceFile(name)).toBe(expected)
  })

  it('keeps the full generated module out of application source imports', () => {
    const offenders = sourceFiles(sourceRoot)
      .filter((path) => importsFullSchema(readFileSync(path, 'utf8'), path))
      .map((path) => path.slice(sourceRoot.length))

    expect(offenders).toEqual([])
  })

  it('does not load Zod Classic alongside Mini in application source', () => {
    const offenders = sourceFiles(sourceRoot)
      .filter((path) => path !== fullSchemaFile && !/\.test\.[cm]?[jt]sx?$/u.test(path))
      .filter((path) => runtimeSpecifiers(readFileSync(path, 'utf8'), path).some(
        (specifier) => /^(?:zod|zod\/v[34]|zod\/v4\/classic)(?:\/index\.js)?$/u.test(specifier),
      ))
      .map((path) => path.slice(sourceRoot.length))

    expect(offenders).toEqual([])
  })
})
