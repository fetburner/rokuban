#!/usr/bin/env node
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { escape as escapeGlob, globSync } from 'glob'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DEFAULT_IGNORES = ['**/.git/**', '**/node_modules/**']
const MAX_WORKERS = 16
const requireFromLauncher = createRequire(import.meta.url)
// A textlint argument that needs no quoting, shell syntax, or glob expansion. Anything else fails closed.
const PLAIN_ARGUMENT = /^[A-Za-z0-9_./=:,+@-]+$/

function globOptions(root, { honorTextlintIgnore = true } = {}) {
  const ignorePath = path.join(root, '.textlintignore')
  const ignore = [...DEFAULT_IGNORES]
  if (honorTextlintIgnore && existsSync(ignorePath)) {
    ignore.push(
      ...readFileSync(ignorePath, 'utf8')
        .split(/\r?\n/)
        .filter((line) => !/^\s*$/.test(line) && !/^\s*#/.test(line)),
    )
  }
  return { cwd: root, dot: true, ignore, nodir: true }
}

// docs:lint remains the source of truth for the complete textlint input set. Keep its current
// npm-run-and-single-quoted-globs contract explicit so a change fails closed until this launcher
// and the CI path filters are reviewed together.
export function lintGlobsFromPackage(packageJSON) {
  const script = packageJSON.scripts?.['docs:lint']
  const prefix = 'npm run docs:lint:files --'
  if (typeof script !== 'string' || !script.startsWith(`${prefix} `)) {
    throw new Error(`package.json scripts.docs:lint must start with ${prefix} followed by single-quoted globs`)
  }
  const argumentsText = script.slice(prefix.length)
  const patterns = []
  let offset = 0
  while (offset < argumentsText.length) {
    while (/[ \t]/.test(argumentsText[offset] ?? '')) offset++
    if (offset === argumentsText.length) break
    if (argumentsText[offset] !== "'") {
      throw new Error(`cannot read docs:lint glob contract from package.json scripts.docs:lint: ${script}`)
    }
    const end = argumentsText.indexOf("'", offset + 1)
    if (end === -1 || end === offset + 1) {
      throw new Error(`cannot read docs:lint glob contract from package.json scripts.docs:lint: ${script}`)
    }
    patterns.push(argumentsText.slice(offset + 1, end))
    offset = end + 1
    if (offset < argumentsText.length && !/[ \t]/.test(argumentsText[offset])) {
      throw new Error(`docs:lint globs must be separate shell arguments: ${script}`)
    }
  }
  if (patterns.length === 0) {
    throw new Error(`cannot read docs:lint glob contract from package.json scripts.docs:lint: ${script}`)
  }
  return patterns
}

// textlintArgsFromPackage reads the options of package.json scripts.docs:lint:files. The launcher runs
// textlint without a shell, so it takes the arguments from this one place. Only plain tokens are accepted.
export function textlintArgsFromPackage(packageJSON) {
  const script = packageJSON.scripts?.['docs:lint:files']
  const tokens = typeof script === 'string' ? script.split(' ') : []
  if (tokens[0] !== 'textlint') {
    throw new Error(`package.json scripts.docs:lint:files must be "textlint" followed by plain arguments: ${script}`)
  }
  const args = tokens.slice(1)
  for (const token of args) {
    if (!PLAIN_ARGUMENT.test(token)) {
      throw new Error(
        `docs:lint:files argument must be a plain token (no quotes, shell syntax, or glob characters): ${JSON.stringify(token)}`,
      )
    }
  }
  return args
}

function readLintGlobs(packagePath) {
  return lintGlobsFromPackage(JSON.parse(readFileSync(packagePath, 'utf8')))
}

function expandTargets(root, patterns, options) {
  return globSync(patterns, globOptions(root, options)).map((file) => file.split(path.sep).join('/')).sort()
}

// discoverDeclaredFiles lists what package.json's docs:lint declares, ignoring .textlintignore. Explicit
// --files paths are checked against this set, so a file that only .textlintignore excludes is still known.
export function discoverDeclaredFiles({ root = ROOT, packagePath = path.join(root, 'package.json') } = {}) {
  const patterns = readLintGlobs(packagePath)
  const files = expandTargets(root, patterns, { honorTextlintIgnore: false })
  if (files.length === 0) {
    throw new Error(`package.json scripts.docs:lint matched no files: ${patterns.join(', ')}`)
  }
  assertUnique(files, 'docs:lint glob expansion')
  return files
}

// discoverLintFiles lists the files textlint actually checks. It may be empty when .textlintignore
// excludes every declared file.
export function discoverLintFiles({ root = ROOT, packagePath = path.join(root, 'package.json') } = {}) {
  const files = expandTargets(root, readLintGlobs(packagePath), { honorTextlintIgnore: true })
  assertUnique(files, 'docs:lint glob expansion')
  return files
}

function assertUnique(files, label) {
  const seen = new Set()
  const duplicates = []
  for (const file of files) {
    if (seen.has(file)) duplicates.push(file)
    seen.add(file)
  }
  if (duplicates.length > 0) throw new Error(`${label} contains duplicate paths: ${duplicates.join(', ')}`)
}

export function validateExplicitFiles(files, declaredFiles, { root = ROOT } = {}) {
  if (!Array.isArray(files) || files.length === 0) {
    throw new Error('--files requires at least one Markdown path; refusing an empty successful run')
  }
  assertUnique(files, '--files input')
  const allowed = new Set(declaredFiles)
  for (const file of files) {
    if (typeof file !== 'string' || file.length === 0 || file.includes('\0') || file.includes('\\')) {
      throw new Error(`invalid --files path: ${JSON.stringify(file)}`)
    }
    if (path.posix.isAbsolute(file) || /^[A-Za-z]:/.test(file) || path.posix.normalize(file) !== file) {
      throw new Error(`--files path must be a normalized repository-relative path: ${JSON.stringify(file)}`)
    }
    if (!allowed.has(file)) {
      throw new Error(`--files path is outside package.json scripts.docs:lint targets: ${JSON.stringify(file)}`)
    }
    let info
    try {
      info = statSync(path.join(root, file))
    } catch {
      throw new Error(`--files path does not exist: ${JSON.stringify(file)}`)
    }
    if (!info.isFile()) throw new Error(`--files path is not a file: ${JSON.stringify(file)}`)
  }
  return [...files].sort()
}

// Textlint treats each CLI path as a glob. The launcher passes paths to textlint without a shell, so
// these character classes reach textlint intact and resolve each explicit path literally.
export function literalTextlintPath(file) {
  return escapeGlob(file, { windowsPathsNoEscape: true })
}

export function prepareTextlintPaths(files, { root = ROOT } = {}) {
  const bracePaths = files.filter((file) => /[{}]/.test(file))
  if (bracePaths.length > 0) {
    throw new Error(
      `textlint CLI treats brace syntax as glob expansion; refusing paths with literal braces: ${bracePaths.join(', ')}`,
    )
  }
  const matches = globSync(files.map(literalTextlintPath), globOptions(root))
    .map((file) => file.split(path.sep).join('/'))
    .sort()
  const expected = [...files].sort()
  if (matches.length !== expected.length || matches.some((file, i) => file !== expected[i])) {
    throw new Error(
      `textlint path expansion did not resolve each input literally once\n` +
        `  expected: ${JSON.stringify(expected)}\n` +
        `  resolved: ${JSON.stringify(matches)}`,
    )
  }
  return files
}

export function partitionBySize(files, workers, sizeOf = (file) => statSync(path.join(ROOT, file)).size) {
  if (!Number.isInteger(workers) || workers < 1 || workers > MAX_WORKERS) {
    throw new Error(`--workers must be an integer from 1 to ${MAX_WORKERS}`)
  }
  if (files.length === 0) throw new Error('cannot partition an empty file set')
  assertUnique(files, 'partition input')

  const count = Math.min(workers, files.length)
  const groups = Array.from({ length: count }, (_, index) => ({ index, bytes: 0, files: [] }))
  const sized = files.map((file) => {
    const bytes = sizeOf(file)
    if (!Number.isFinite(bytes) || bytes < 0) throw new Error(`invalid input size for ${file}: ${bytes}`)
    return { file, bytes }
  })
  sized.sort((a, b) => b.bytes - a.bytes || a.file.localeCompare(b.file))

  for (const item of sized) {
    groups.sort((a, b) => a.bytes - b.bytes || a.files.length - b.files.length || a.index - b.index)
    groups[0].files.push(item.file)
    groups[0].bytes += item.bytes
  }
  groups.sort((a, b) => a.index - b.index)
  for (const group of groups) group.files.sort()
  assertExactPartition(files, groups)
  return groups
}

export function assertExactPartition(expectedFiles, groups) {
  assertUnique(expectedFiles, 'expected file set')
  const actual = groups.flatMap((group) => group.files)
  assertUnique(actual, 'partition output')
  const expected = [...expectedFiles].sort()
  actual.sort()
  if (actual.length !== expected.length || actual.some((file, i) => file !== expected[i])) {
    throw new Error(
      `partition does not match the input file set\n` +
        `  expected: ${JSON.stringify(expected)}\n` +
        `  actual: ${JSON.stringify(actual)}`,
    )
  }
}

export function parseArgs(argv, defaultWorkers = 4) {
  let workers = defaultWorkers
  let files = null
  let plan = false
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--workers') {
      const raw = argv[++i]
      if (raw === undefined || !/^\d+$/.test(raw)) throw new Error('--workers requires a positive integer')
      workers = Number(raw)
    } else if (argv[i] === '--files') {
      files = argv.slice(i + 1)
      break
    } else if (argv[i] === '--plan') {
      plan = true
    } else {
      throw new Error(`unknown argument: ${argv[i]}`)
    }
  }
  if (!Number.isInteger(workers) || workers < 1 || workers > MAX_WORKERS) {
    throw new Error(`--workers must be an integer from 1 to ${MAX_WORKERS}`)
  }
  if (files !== null && files.length === 0) throw new Error('--files requires at least one path')
  return { workers, files, plan }
}

export async function runGroups(groups, launch) {
  return Promise.all(
    groups.map((group, index) =>
      Promise.resolve()
        .then(() => launch(group, index))
        .then(
          (result) => ({ index, ...result }),
          (error) => ({ index, code: null, signal: null, error }),
        ),
    ),
  )
}

export function workerFailed({ code, signal, error }) {
  return code !== 0 || signal !== null || Boolean(error)
}

// runTextlintCommand runs textlint directly with node, not through npm or a shell, so the paths reach
// textlint exactly as built. The shell would expand brackets in file names.
function runTextlintCommand(args, root) {
  return new Promise((resolve) => {
    let spawnError
    let child
    try {
      const textlintBin = requireFromLauncher.resolve('textlint/bin/textlint.js')
      child = spawn(process.execPath, [textlintBin, ...args], {
        cwd: root,
        stdio: 'inherit',
      })
    } catch (error) {
      resolve({ code: null, signal: null, error })
      return
    }
    child.once('error', (error) => {
      spawnError = error
    })
    child.once('close', (code, signal) => resolve({ code, signal, error: spawnError }))
  })
}

function runTextlint(group, { root, textlintArgs }) {
  prepareTextlintPaths(group.files, { root })
  return runTextlintCommand([...textlintArgs, ...group.files.map(literalTextlintPath)], root)
}

// main runs the launcher. root defaults to this repository; tests pass a temporary root.
export async function main(argv, { root = ROOT } = {}) {
  try {
    const options = parseArgs(argv)
    const packageJSON = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))
    const textlintArgs = textlintArgsFromPackage(packageJSON)
    const declared = discoverDeclaredFiles({ root })
    let files
    if (options.files === null) {
      files = discoverLintFiles({ root })
    } else {
      const requested = validateExplicitFiles(options.files, declared, { root })
      const lintable = new Set(discoverLintFiles({ root }))
      files = []
      for (const file of requested) {
        if (lintable.has(file)) {
          files.push(file)
        } else {
          process.stdout.write(`docs-lint skipped (.textlintignore): ${file}\n`)
        }
      }
    }
    if (files.length === 0) {
      process.stdout.write('docs-lint: every target is excluded by .textlintignore; nothing to lint\n')
      return 0
    }
    prepareTextlintPaths(files, { root })
    const groups = partitionBySize(files, options.workers, (file) => statSync(path.join(root, file)).size)

    if (options.plan) {
      process.stdout.write(`${JSON.stringify(groups.map(({ index, bytes, files: groupFiles }) => ({
        worker: index + 1,
        bytes,
        files: groupFiles,
      })), null, 2)}\n`)
      return 0
    }

    const results = await runGroups(groups, (group) => runTextlint(group, { root, textlintArgs }))
    const failures = results.filter(workerFailed)
    for (const result of results) {
      const group = groups[result.index]
      const status = result.error
        ? `could not start (${result.error.message})`
        : result.signal
          ? `stopped by ${result.signal}`
          : `exit ${result.code}`
      process.stdout.write(
        `docs-lint worker ${result.index + 1}/${groups.length}: ${status} ` +
          `(${group.files.length} files, ${group.bytes} bytes)\n`,
      )
    }
    if (failures.length > 0) {
      process.stderr.write(`docs-lint failed in ${failures.length} of ${groups.length} worker(s)\n`)
      return 1
    }
    return 0
  } catch (error) {
    process.stderr.write(`${error.message}\n`)
    return 2
  }
}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2))
}
