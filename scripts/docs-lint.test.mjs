import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  assertExactPartition,
  discoverDeclaredFiles,
  discoverLintFiles,
  lintGlobsFromPackage,
  literalTextlintPath,
  main,
  parseArgs,
  partitionBySize,
  prepareTextlintPaths,
  runGroups,
  textlintArgsFromPackage,
  validateExplicitFiles,
  workerFailed,
} from './docs-lint.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const WRAPPER = path.join(ROOT, 'scripts/docs-lint.mjs')
const packageJSON = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'))

// makeRoot creates a temporary repository root with a package.json shaped like the real one and an
// optional .textlintignore. The launcher functions take root, so these tests never touch the real docs/.
function makeRoot(t, { globs = ['docs/**/*.md'], textlintignore } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'docs-lint-root-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const script = `npm run docs:lint:files -- ${globs.map((glob) => `'${glob}'`).join(' ')}`
  writeFileSync(
    path.join(root, 'package.json'),
    JSON.stringify({ scripts: { 'docs:lint': script, 'docs:lint:files': 'textlint --rulesdir scripts/textlint-rules' } }),
  )
  if (textlintignore !== undefined) writeFileSync(path.join(root, '.textlintignore'), textlintignore)
  mkdirSync(path.join(root, 'docs'))
  return root
}

// captureStdout collects what the launcher writes to stdout during one test.
function captureStdout(t) {
  let out = ''
  t.mock.method(process.stdout, 'write', (chunk) => {
    out += chunk
    return true
  })
  return () => out
}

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

test('textlint options come from docs:lint:files and reject anything the launcher cannot pass without a shell', () => {
  const script = (value) => ({ scripts: { 'docs:lint:files': value } })
  assert.deepEqual(textlintArgsFromPackage(packageJSON), ['--rulesdir', 'scripts/textlint-rules'])
  assert.deepEqual(textlintArgsFromPackage(script('textlint --rulesdir scripts/textlint-rules')), [
    '--rulesdir',
    'scripts/textlint-rules',
  ])
  for (const bad of [
    "textlint --rulesdir 'scripts/x'",
    'textlint --rulesdir "scripts/x"',
    'textlint --rulesdir scripts/x;rm',
    'textlint --rulesdir scripts/*',
    'textlint  --rulesdir scripts/x',
    'npx textlint --rulesdir scripts/x',
  ]) {
    assert.throws(() => textlintArgsFromPackage(script(bad)), /docs:lint:files/, bad)
  }
})

test('partition validation rejects omissions and duplicates', () => {
  assert.throws(
    () => assertExactPartition(['a.md', 'b.md'], [{ files: ['a.md', 'b.md', 'b.md'] }]),
    /duplicate paths/,
  )
  assert.throws(() => assertExactPartition(['a.md', 'b.md'], [{ files: ['a.md'] }]), /does not match/)
})

test('explicit changed paths are validated and escaped; brace syntax fails closed', (t) => {
  const root = makeRoot(t)
  const safeFile = 'docs/note [brackets] *star* ?question? !(group).md'
  const braceFile = 'docs/note {comma,brace}.md'
  writeFileSync(path.join(root, safeFile), '')
  writeFileSync(path.join(root, braceFile), '')

  const declared = discoverDeclaredFiles({ root })
  assert.ok(declared.includes(safeFile))
  assert.ok(declared.includes(braceFile))
  assert.deepEqual(validateExplicitFiles([safeFile, braceFile], declared, { root }), [safeFile, braceFile])
  assert.deepEqual(prepareTextlintPaths([safeFile], { root }), [safeFile])
  assert.throws(() => prepareTextlintPaths([braceFile], { root }), /refusing paths with literal braces/)

  assert.throws(() => validateExplicitFiles([], declared, { root }), /at least one/)
  assert.throws(() => validateExplicitFiles([safeFile, safeFile], declared, { root }), /duplicate paths/)
  assert.throws(() => validateExplicitFiles(['scripts/docs-lint.mjs'], declared, { root }), /outside .* targets/)
})

// The CLI always lints ROOT, so these fixtures sit in the real docs/ tree and are removed in t.after.
test('special file names are linted through the CLI and their violations are not dropped', (t) => {
  const fixtureRoot = mkdtempSync(path.join(ROOT, 'docs', '.docs-lint-bracket-'))
  t.after(() => rmSync(fixtureRoot, { recursive: true, force: true }))
  const relative = (name) => `${path.relative(ROOT, fixtureRoot).split(path.sep).join('/')}/${name}`
  const clean = relative('clean.md')
  writeFileSync(path.join(ROOT, clean), '\n')

  for (const name of ['x[1].md', 'note [brackets] *star* ?question? !(group).md']) {
    const violating = relative(name)
    writeFileSync(path.join(ROOT, violating), `${'a'.repeat(401)}\n`)
    const result = spawnSync(process.execPath, [WRAPPER, '--workers', '1', '--files', violating, clean], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 30_000,
    })
    assert.equal(result.status, 1, `${name}: ${result.stderr || result.stdout}`)
    assert.match(result.stdout, /docs-lint worker 1\/1: exit 1 \(2 files/, name)
    rmSync(path.join(ROOT, violating))
  }
})

test('a brace path reaches the CLI and exits 2 with the refusal message', (t) => {
  const fixtureRoot = mkdtempSync(path.join(ROOT, 'docs', '.docs-lint-brace-'))
  t.after(() => rmSync(fixtureRoot, { recursive: true, force: true }))
  const braceFile = `${path.relative(ROOT, fixtureRoot).split(path.sep).join('/')}/note {comma,brace}.md`
  writeFileSync(path.join(ROOT, braceFile), '')

  const result = spawnSync(process.execPath, [WRAPPER, '--workers', '1', '--files', braceFile], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 30_000,
  })
  assert.equal(result.status, 2, result.stderr || result.stdout)
  assert.match(result.stderr, /refusing paths with literal braces/)
})

test('explicit paths that .textlintignore excludes are skipped with a log, not rejected', async (t) => {
  const root = makeRoot(t, { textlintignore: 'docs/ignored.md\n' })
  writeFileSync(path.join(root, 'docs/kept.md'), '')
  writeFileSync(path.join(root, 'docs/ignored.md'), '')

  assert.deepEqual(discoverLintFiles({ root }), ['docs/kept.md'])
  assert.deepEqual(discoverDeclaredFiles({ root }), ['docs/ignored.md', 'docs/kept.md'])

  const out = captureStdout(t)
  const code = await main(['--plan', '--workers', '1', '--files', 'docs/kept.md', 'docs/ignored.md'], { root })
  assert.equal(code, 0)
  assert.match(out(), /docs-lint skipped \(\.textlintignore\): docs\/ignored\.md\n/)
  assert.match(out(), /"docs\/kept\.md"/)
  assert.doesNotMatch(out(), /"docs\/ignored\.md"/)
})

test('when .textlintignore excludes every requested path, the run succeeds without starting textlint', async (t) => {
  const root = makeRoot(t, { textlintignore: 'docs/ignored.md\n' })
  writeFileSync(path.join(root, 'docs/ignored.md'), '')

  const out = captureStdout(t)
  assert.equal(await main(['--workers', '1', '--files', 'docs/ignored.md'], { root }), 0)
  assert.match(out(), /every target is excluded by \.textlintignore; nothing to lint/)
  assert.equal(await main(['--workers', '1'], { root }), 0)
})

test('dotfile and file-symlink targets keep textlint glob behavior', (t) => {
  const root = makeRoot(t)
  const nested = path.join(root, 'docs', '.nested')
  mkdirSync(nested)
  const hiddenFile = path.join(nested, '.hidden.md')
  const linkFile = path.join(root, 'docs', 'linked.md')
  writeFileSync(hiddenFile, '')
  symlinkSync(hiddenFile, linkFile)
  const hiddenPath = 'docs/.nested/.hidden.md'
  const linkPath = 'docs/linked.md'

  const files = discoverLintFiles({ root })
  assert.ok(files.includes(hiddenPath))
  assert.ok(files.includes(linkPath))
  assert.deepEqual(prepareTextlintPaths([hiddenPath, linkPath], { root }), [hiddenPath, linkPath])
})

test('the CLI fails when any balanced worker finds a real textlint violation', (t) => {
  const fixtureRoot = mkdtempSync(path.join(ROOT, 'docs', '.docs-lint-worker-'))
  t.after(() => rmSync(fixtureRoot, { recursive: true, force: true }))
  const relative = (name) => `${path.relative(ROOT, fixtureRoot).split(path.sep).join('/')}/${name}`
  const files = ['worker-a.md', 'worker-b.md', 'worker-c.md'].map(relative)
  const names = files.map((file) => path.basename(file))
  const paddedBlank = '\n'.repeat(2048)
  const paddedViolation = `${'a'.repeat(401)}${'\n'.repeat(2048 - 401)}`

  for (let failingWorker = 0; failingWorker < files.length; failingWorker++) {
    for (let index = 0; index < names.length; index++) {
      writeFileSync(path.join(fixtureRoot, names[index]), index === failingWorker ? paddedViolation : paddedBlank)
    }
    const result = spawnSync(
      process.execPath,
      [WRAPPER, '--workers', '3', '--files', ...files],
      { cwd: ROOT, encoding: 'utf8', timeout: 30_000 },
    )
    assert.equal(result.status, 1, result.error?.message || result.stderr || result.stdout)
    for (let worker = 0; worker < files.length; worker++) {
      assert.match(result.stdout, new RegExp(`docs-lint worker ${worker + 1}/3: exit ${worker === failingWorker ? 1 : 0}`))
    }
  }
})

test('the launcher still runs when invoked through a symlinked path', (t) => {
  const linkDir = mkdtempSync(path.join(tmpdir(), 'docs-lint-link-'))
  t.after(() => rmSync(linkDir, { recursive: true, force: true }))
  const link = path.join(linkDir, 'repo')
  symlinkSync(ROOT, link)

  const result = spawnSync(
    process.execPath,
    [path.join(link, 'scripts', 'docs-lint.mjs'), '--plan', '--workers', '1', '--files', 'README.md'],
    { cwd: ROOT, encoding: 'utf8', timeout: 30_000 },
  )
  assert.equal(result.status, 0, result.stderr || result.stdout)
  assert.match(result.stdout, /"files": \[\s*"README\.md"\s*\]/, result.stdout || result.stderr)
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

// runStopHook runs the Stop hook command exactly as .claude/settings.json configures it, with the input
// Claude Code passes on stdin. The hook reports every changed Markdown file in the working tree, so the
// tests in the real repository assert only on their own fixtures: other unfinished docs may also appear.
const STOP_HOOKS = JSON.parse(readFileSync(path.join(ROOT, '.claude/settings.json'), 'utf8')).hooks.Stop
function runStopHook({ projectDir = ROOT, stopHookActive = false } = {}) {
  return spawnSync('/bin/sh', ['-c', STOP_HOOKS[0].hooks[0].command], {
    cwd: projectDir,
    env: { ...process.env, CLAUDE_PROJECT_DIR: projectDir },
    input: JSON.stringify({ hook_event_name: 'Stop', stop_hook_active: stopHookActive }),
    encoding: 'utf8',
    timeout: 60_000,
  })
}
const relativeToRoot = (file) => path.relative(ROOT, file).split(path.sep).join('/')

test('the stop hook blocks once on a docs:lint violation in a new target file', (t) => {
  const target = mkdtempSync(path.join(ROOT, 'docs', '.docs-lint-hook-'))
  t.after(() => rmSync(target, { recursive: true, force: true }))
  writeFileSync(path.join(target, 'long.md'), `${'あ'.repeat(130)}。\n`)

  const result = runStopHook()
  assert.equal(result.status, 2, result.stderr || result.stdout)
  assert.match(result.stderr, /変えた md が docs:lint に通らない/)
  assert.ok(result.stderr.includes(`${relativeToRoot(target)}/long.md`), result.stderr)
  assert.match(result.stderr, /sentence-length/)

  const continued = runStopHook({ stopHookActive: true })
  assert.equal(continued.status, 0, continued.stderr)
  assert.equal(continued.stderr, '')
})

test('the stop hook does not report a clean target or a Markdown file outside docs:lint', (t) => {
  const target = mkdtempSync(path.join(ROOT, 'docs', '.docs-lint-hook-'))
  const outside = mkdtempSync(path.join(ROOT, 'scripts', '.docs-lint-hook-'))
  t.after(() => {
    rmSync(target, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  })
  writeFileSync(path.join(target, 'clean.md'), '短い文。\n')
  writeFileSync(path.join(outside, 'long.md'), `${'あ'.repeat(130)}。\n`)
  const result = runStopHook()
  for (const fixture of [target, outside]) assert.ok(!result.stderr.includes(relativeToRoot(fixture)), result.stderr)
})

test('the stop hook stays silent without changes and asks for npm ci when it cannot check a changed or committed file', (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'docs-lint-hook-root-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const dir of ['scripts', 'docs', '.claude']) mkdirSync(path.join(root, dir))
  for (const file of ['scripts/docs-lint-hook.mjs', 'scripts/docs-lint.mjs', 'package.json', '.claude/settings.json']) {
    writeFileSync(path.join(root, file), readFileSync(path.join(ROOT, file)))
  }
  writeFileSync(path.join(root, 'docs', 'a.md'), '短い文。\n')
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'pipe' })
  git('init', '-q')
  git('add', '-A')
  git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null',
    'commit', '-qm', 'base')
  git('update-ref', 'refs/remotes/origin/main', 'HEAD')

  const unchanged = runStopHook({ projectDir: root })
  assert.equal(unchanged.status, 0, unchanged.stderr)
  assert.equal(unchanged.stderr, '')

  writeFileSync(path.join(root, 'docs', 'a.md'), '短い文。追記。\n')
  const modified = runStopHook({ projectDir: root })
  assert.equal(modified.status, 2, modified.stderr || modified.stdout)
  assert.match(modified.stderr, /npm ci/)

  // エージェントが終える前にコミットした変更も、origin/main との差として検査する
  git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null',
    'commit', '-qam', 'change')
  const committed = runStopHook({ projectDir: root })
  assert.equal(committed.status, 2, committed.stderr || committed.stdout)
  assert.match(committed.stderr, /npm ci/)
})
