import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  assertExactPartition,
  discoverLintFiles,
  lintGlobsFromPackage,
  literalTextlintPath,
  parseArgs,
  partitionBySize,
  prepareTextlintPaths,
  runGroups,
  validateExplicitFiles,
  workerFailed,
} from './docs-lint.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const packageJSON = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'))

test('full target set comes from package.json and is partitioned once by byte size', () => {
  const globs = lintGlobsFromPackage(packageJSON)
  const files = discoverLintFiles()
  assert.ok(globs.length > 0)
  assert.ok(files.length > 0)
  assert.equal(new Set(files).size, files.length)

  const sizes = new Map(files.map((file, index) => [file, [11, 7, 5, 3, 2][index % 5]]))
  const groups = partitionBySize(files, 4, (file) => sizes.get(file))
  assertExactPartition(files, groups)
  assert.ok(groups.every((group) => group.files.length > 0))
  assert.ok(Math.max(...groups.map((group) => group.bytes)) - Math.min(...groups.map((group) => group.bytes)) < 11)
})

test('glob contract parser rejects shell-concatenated quoted globs', () => {
  assert.throws(
    () => lintGlobsFromPackage({ scripts: { 'docs:lint': "npm run docs:lint:files -- 'README.md''CLAUDE.md'" } }),
    /separate shell arguments/,
  )
  assert.throws(
    () => lintGlobsFromPackage({ scripts: { 'docs:lint': "npm run docs:lint:files -- 'README.md'\n'CLAUDE.md'" } }),
    /separate shell arguments/,
  )
})

test('partition validation rejects omissions and duplicates', () => {
  assert.throws(
    () => assertExactPartition(['a.md', 'b.md'], [{ files: ['a.md', 'b.md', 'b.md'] }]),
    /duplicate paths/,
  )
  assert.throws(() => assertExactPartition(['a.md', 'b.md'], [{ files: ['a.md'] }]), /does not match/)
})

test('changed paths are scoped and escaped; unsupported brace expansion fails closed', (t) => {
  const fixtureRoot = mkdtempSync(path.join(ROOT, 'docs', '.docs-lint-input-'))
  t.after(() => rmSync(fixtureRoot, { recursive: true, force: true }))
  const relativeDir = path.relative(ROOT, fixtureRoot).split(path.sep).join('/')
  const safeFilename = 'note [brackets] *star* ?question? !(group).md'
  const braceFilename = 'note {comma,brace}.md'
  const safeFile = `${relativeDir}/${safeFilename}`
  const braceFile = `${relativeDir}/${braceFilename}`
  writeFileSync(path.join(fixtureRoot, safeFilename), '')
  writeFileSync(path.join(fixtureRoot, braceFilename), '')

  const fullSet = discoverLintFiles()
  assert.ok(fullSet.includes(safeFile))
  assert.ok(fullSet.includes(braceFile))
  assert.deepEqual(validateExplicitFiles([safeFile, braceFile], fullSet), [safeFile, braceFile])
  assert.deepEqual(prepareTextlintPaths([safeFile]), [safeFile])
  assert.throws(() => prepareTextlintPaths([braceFile]), /refusing paths with literal braces/)

  const cli = path.join(ROOT, 'node_modules', 'textlint', 'bin', 'textlint.js')
  const result = spawnSync(
    process.execPath,
    [cli, '--rulesdir', 'scripts/textlint-rules', '--no-color', '--format', 'json', literalTextlintPath(safeFile)],
    { cwd: ROOT, encoding: 'utf8' },
  )
  assert.equal(result.status, 0, result.stderr || result.stdout)
  const lintResults = JSON.parse(result.stdout)
  assert.equal(lintResults.length, 1)
  assert.ok(lintResults[0].filePath.endsWith(safeFile))

  const unsupportedPath = spawnSync(
    process.execPath,
    [path.join(ROOT, 'scripts/docs-lint.mjs'), '--workers', '1', '--files', braceFile],
    { cwd: ROOT, encoding: 'utf8', timeout: 30_000 },
  )
  assert.equal(unsupportedPath.status, 2, unsupportedPath.error?.message || unsupportedPath.stderr || unsupportedPath.stdout)
  assert.match(unsupportedPath.stderr, /refusing paths with literal braces/)

  assert.throws(() => validateExplicitFiles([], fullSet), /at least one/)
  assert.throws(() => validateExplicitFiles([safeFile, safeFile], fullSet), /duplicate paths/)
  assert.throws(() => validateExplicitFiles(['scripts/docs-lint.mjs'], fullSet), /outside .* targets/)
})

test('the CLI fails when any balanced worker finds a real textlint violation', (t) => {
  const fixtureRoot = mkdtempSync(path.join(ROOT, 'docs', '.docs-lint-worker-'))
  t.after(() => rmSync(fixtureRoot, { recursive: true, force: true }))
  const relative = (name) => `${path.relative(ROOT, fixtureRoot).split(path.sep).join('/')}/${name}`
  const files = ['worker-a.md', 'worker-b.md', 'worker-c.md'].map(relative)
  const names = files.map((file) => path.basename(file))
  const wrapper = path.join(ROOT, 'scripts/docs-lint.mjs')
  const paddedBlank = '\n'.repeat(2048)
  const paddedViolation = `${'a'.repeat(401)}${'\n'.repeat(2048 - 401)}`

  for (let failingWorker = 0; failingWorker < files.length; failingWorker++) {
    for (let index = 0; index < names.length; index++) {
      writeFileSync(path.join(fixtureRoot, names[index]), index === failingWorker ? paddedViolation : paddedBlank)
    }
    const result = spawnSync(
      process.execPath,
      [wrapper, '--workers', '3', '--files', ...files],
      { cwd: ROOT, encoding: 'utf8', timeout: 30_000 },
    )
    assert.equal(result.status, 1, result.error?.message || result.stderr || result.stdout)
    for (let worker = 0; worker < files.length; worker++) {
      assert.match(result.stdout, new RegExp(`docs-lint worker ${worker + 1}/3: exit ${worker === failingWorker ? 1 : 0}`))
    }
  }
})

test('target discovery keeps textlint dotfile and file-symlink behavior', (t) => {
  const fixtureRoot = mkdtempSync(path.join(ROOT, 'docs', '.docs-lint-glob-'))
  t.after(() => rmSync(fixtureRoot, { recursive: true, force: true }))
  const nested = path.join(fixtureRoot, '.nested')
  mkdirSync(nested)
  const hiddenFile = path.join(nested, '.hidden.md')
  const linkFile = path.join(fixtureRoot, 'linked.md')
  writeFileSync(hiddenFile, '')
  symlinkSync(hiddenFile, linkFile)
  const relative = (file) => path.relative(ROOT, file).split(path.sep).join('/')
  const hiddenPath = relative(hiddenFile)
  const linkPath = relative(linkFile)

  const files = discoverLintFiles()
  assert.ok(files.includes(hiddenPath))
  assert.ok(files.includes(linkPath))
  assert.deepEqual(prepareTextlintPaths([hiddenPath, linkPath]), [hiddenPath, linkPath])
})

test('worker CLI rejects empty file mode and accepts benchmark process counts', () => {
  assert.deepEqual(parseArgs(['--workers', '2']), { workers: 2, files: null, plan: false })
  assert.deepEqual(parseArgs(['--workers', '4', '--files', 'README.md']), {
    workers: 4,
    files: ['README.md'],
    plan: false,
  })
  assert.throws(() => parseArgs(['--files']), /at least one path/)
  assert.throws(() => parseArgs(['--workers', '0']), /from 1/)
})

test('all worker processes settle before any failure result is returned', async () => {
  const finished = []
  const groups = [{ files: ['first.md'] }, { files: ['middle.md'] }, { files: ['last.md'] }]
  const codes = [0, 0, 7]
  const delays = [5, 30, 80]
  const results = await runGroups(groups, (_group, index) => {
    const child = spawn(process.execPath, ['-e', `setTimeout(() => process.exit(${codes[index]}), ${delays[index]})`], {
      stdio: 'ignore',
    })
    return new Promise((resolve) => {
      child.once('error', (error) => resolve({ code: null, signal: null, error }))
      child.once('close', (code, signal) => {
        finished.push(index)
        resolve({ code, signal, error: null })
      })
    })
  })

  assert.deepEqual(finished.sort(), [0, 1, 2])
  assert.deepEqual(results.map(({ code }) => code), [0, 0, 7])
  assert.ok(results.some(({ code }) => code !== 0))
  assert.equal(workerFailed({ code: 0, signal: null, error: null }), false)
  assert.equal(workerFailed({ code: null, signal: 'SIGTERM', error: null }), true)
  assert.equal(workerFailed({ code: null, signal: null, error: new Error('spawn failed') }), true)
})
