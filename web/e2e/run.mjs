#!/usr/bin/env node
// e2e-needs がない判定を既定で回す。CI の対象は各ファイルの要件宣言から導出する。
// `finish(` の有無では判別しない。呼ばない実行判定があり、実行判定ではない fixture builder などの
// 部品もあるため、他の .mjs から相対 import されているファイルを部品として除く。run.mjs 自身も除く。
// CI の shard への配分の判断は README §CI 判定の要件宣言にあり、ここにはその根拠の測定値を置く。
// 2026-12-03 に、main への push の直近 10 回（最古 run 46834861451、最新 run 47052167143）のログから
// 判定ごとの所要秒を集めた。5 回以上記録のある判定 58 本の中央値の合計は 824.8 秒で、
// 5 shard に割った最長の下限は 165.0 秒。
// 中央値を各判定の所要秒と仮定した試算では、最長 shard は byte 数の配分で 265.9 秒、中央値の配分で 165.3 秒になる。
// 各回の実測 1 回分だけで配分した場合は 168.7〜179.0 秒だった。
// 30 秒を超える判定の最大値は、どれも中央値の 1.31 倍以内である。
// 実測の無い判定の見積もり誤差を、判定を 1 本ずつ外して比べた。
// 平均は、byte 数に秒 / byte を掛ける方法で 8.5 秒、全判定の中央値で代える方法で 12.0 秒だった。
// Go を用意する shard は準備が長い（同じ期間の 2 回で、setup-go と cache の復元に 8〜11 秒）が、配分には入れていない。
import { appendFileSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { spawn, spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { performance } from 'node:perf_hooks'

const SELF = fileURLToPath(import.meta.url)
const E2E_DIR = path.dirname(SELF)
const WEB_DIR = path.dirname(E2E_DIR)
const require = createRequire(path.join(WEB_DIR, 'package.json'))
const NEEDS = new Set(['webkit', 'db-state', 's3', 'manual'])

/** resolveViteCLI は web の依存としてインストールされた Vite CLI のパスを返す。 */
export function resolveViteCLI() {
  const packagePath = require.resolve('vite/package.json')
  const vitePackage = JSON.parse(readFileSync(packagePath, 'utf8'))
  return path.resolve(path.dirname(packagePath), vitePackage.bin.vite)
}

function compareNames(left, right) {
  return left < right ? -1 : left > right ? 1 : 0
}

function leadingNeeds(source) {
  const lines = source.split(/\r?\n/)
  let index = lines[0]?.startsWith('#!') ? 1 : 0
  const leadingComments = []
  for (; index < lines.length; index++) {
    const line = lines[index]
    if (line.trim() === '') continue
    if (!/^\s*\/\//.test(line)) break
    leadingComments.push(line)
  }
  const declaration = leadingComments
    .map((line) => line.match(/^\s*\/\/\s*e2e-needs:\s*(.*)$/))
    .find(Boolean)
  return declaration ? declaration[1].trim().split(/\s+/).filter(Boolean) : []
}

function leadingGoDeps(source) {
  const lines = source.split(/\r?\n/)
  let index = lines[0]?.startsWith('#!') ? 1 : 0
  const comments = []
  for (; index < lines.length; index++) {
    const line = lines[index]
    if (line.trim() === '') continue
    if (!/^\s*\/\//.test(line)) break
    comments.push(line)
  }
  const declarations = comments
    .map((line) => line.match(/^\s*\/\/\s*e2e-go-deps:\s*(.*)$/))
    .filter(Boolean)
  const dependencies = declarations.flatMap(([, value]) => value.trim().split(/\s+/).filter(Boolean))
  if (declarations.length > 0 && dependencies.length === 0) {
    throw new Error('e2e-go-deps: Go パッケージ指定がありません')
  }
  const invalid = dependencies.filter((dependency) => dependency.startsWith('-') || dependency.includes('...'))
  if (invalid.length > 0) {
    throw new Error(`e2e-go-deps: 不正な Go パッケージ指定: ${invalid.join(', ')}`)
  }
  return [...new Set(dependencies)]
}

/** discoverScripts は e2e/ 直下の実行スクリプトをファイル内容から選ぶ。 */
export function discoverScripts(directory = E2E_DIR) {
  const files = readdirSync(directory).filter((name) => name.endsWith('.mjs')).sort()
  const source = new Map(files.map((name) => [name, readFileSync(path.join(directory, name), 'utf8')]))
  const imported = new Set()
  for (const text of source.values()) {
    for (const specifier of relativeE2EImports(text)) imported.add(specifier.slice(2))
  }

  return files
    .filter((name) => name !== 'run.mjs' && name !== 'validate-fixtures.mjs')
    .filter((name) => !imported.has(name))
    .map((name) => {
      const needs = leadingNeeds(source.get(name))
      const unknown = needs.filter((need) => !NEEDS.has(need))
      if (unknown.length > 0) {
        throw new Error(`${name}: 未知の e2e-needs: ${unknown.join(', ')}`)
      }
      return { name, needs, goDeps: leadingGoDeps(source.get(name)) }
    })
}

/** selectCIScripts は追加要件を宣言していない判定だけを CI の既定対象にする。 */
export function selectCIScripts(directory = E2E_DIR) {
  return discoverScripts(directory).filter(({ needs }) => needs.length === 0)
}

function relativeE2EImports(source) {
  const imports = new Set()
  const importPattern = /(?:\bfrom\s*|\bimport\s*\()\s*['"](\.\/[^'"]+\.mjs)['"]/g
  const sideEffectImportPattern = /\bimport\s*['"](\.\/[^'"]+\.mjs)['"]/g
  for (const pattern of [importPattern, sideEffectImportPattern]) {
    for (const match of source.matchAll(pattern)) imports.add(match[1])
  }
  return [...imports]
}

function sourceCallsGo(source) {
  return /\b(?:execFileSync|runOutput)\s*\(\s*(['"])go\1\s*,/.test(source)
}

/** validateGoDepsDeclarations は CI 判定の import 先まで調べ、Go 起動に宣言があることを確かめる。 */
export function validateGoDepsDeclarations(directory = E2E_DIR) {
  for (const script of selectCIScripts(directory)) {
    const pending = [path.join(directory, script.name)]
    const visited = new Set()
    let goSource
    while (pending.length > 0) {
      const filename = pending.pop()
      if (visited.has(filename)) continue
      visited.add(filename)
      const source = readFileSync(filename, 'utf8')
      if (sourceCallsGo(source)) goSource ??= filename
      for (const specifier of relativeE2EImports(source)) {
        const imported = path.resolve(path.dirname(filename), specifier)
        const relative = path.relative(directory, imported)
        if (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)) {
          pending.push(imported)
        }
      }
    }
    if (goSource && script.goDeps.length === 0) {
      throw new Error(`${script.name}: Go を起動する ${path.relative(directory, goSource)} に e2e-go-deps 宣言がありません`)
    }
  }
}

/** selectScriptsByName は指定された判定だけを、対象集合の元の順序で返す。 */
export function selectScriptsByName(scripts, names) {
  const requested = new Set(names.map((name) => name.replace(/\.mjs$/, '')))
  if (requested.size !== names.length) throw new Error('判定スクリプト名が重複しています')
  const selected = scripts.filter(({ name }) => requested.delete(name.replace(/\.mjs$/, '')))
  if (requested.size > 0) throw new Error(`判定スクリプトが見つからない: ${[...requested].join(', ')}`)
  return selected
}

/**
 * readTimings は directory 直下の *.json を読み、判定のファイル名から実測秒への Map を返す。
 * ディレクトリが無ければ、warn で知らせて空の Map を返す。読めないファイルと 0 以上の数でない値も warn で知らせて除く。
 * 同じ判定が複数のファイルにあれば大きい方を使う。
 */
export function readTimings(directory, warn = console.warn) {
  const timings = new Map()
  let files
  try {
    files = readdirSync(directory).filter((name) => name.endsWith('.json')).sort()
  } catch {
    warn(`browser E2E の実測が無い（${directory}）。全判定を byte 数で見積もる`)
    return timings
  }
  for (const file of files) {
    const filename = path.join(directory, file)
    let records
    try {
      records = JSON.parse(readFileSync(filename, 'utf8'))
    } catch (error) {
      warn(`${filename}: 実測を読めない（${error.message}）。このファイルを使わない`)
      continue
    }
    if (records === null || typeof records !== 'object' || Array.isArray(records)) {
      warn(`${filename}: 実測が判定名から秒への対応になっていない。このファイルを使わない`)
      continue
    }
    for (const [name, seconds] of Object.entries(records)) {
      if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) {
        warn(`${filename}: ${name} の実測 ${JSON.stringify(seconds)} は 0 以上の数でない。この判定を実測なしとして扱う`)
        continue
      }
      timings.set(name, Math.max(timings.get(name) ?? 0, seconds))
    }
  }
  return timings
}

/**
 * estimateSeconds は scripts の各判定の見積もり秒を返す。実測があればそれを使い、無ければソース byte 数に、
 * scripts のうち実測のある判定の秒 / byte を掛ける。実測が 1 本も無ければ byte 数をそのまま使う。
 */
export function estimateSeconds(scripts, timings, directory = E2E_DIR) {
  const bytes = new Map(scripts.map(({ name }) => [name, statSync(path.join(directory, name)).size]))
  const measured = scripts.filter(({ name }) => timings.has(name))
  const measuredBytes = measured.reduce((sum, { name }) => sum + bytes.get(name), 0)
  const measuredSeconds = measured.reduce((sum, { name }) => sum + timings.get(name), 0)
  const secondsPerByte = measuredBytes > 0 ? measuredSeconds / measuredBytes : 1
  return new Map(scripts.map(({ name }) => [
    name,
    timings.has(name) ? timings.get(name) : bytes.get(name) * secondsPerByte,
  ]))
}

/**
 * partitionScripts は見積もり秒の大きい順に、合計の最も小さい shard へ判定を入れる（LPT）。
 * 見積もりが同じなら名前順に入れ、合計が同じ shard なら番号の小さい方を選ぶので、同じ入力からは同じ割当になる。
 * 各 shard の判定は名前順に並べる。
 */
function partitionScripts(scripts, shardCount, estimates) {
  if (!Number.isSafeInteger(shardCount) || shardCount < 1) {
    throw new RangeError(`shard 数が不正: ${shardCount}`)
  }
  const missing = scripts.filter(({ name }) => !estimates.has(name))
  if (missing.length > 0) throw new Error(`見積もりの無い判定: ${missing.map(({ name }) => name).join(', ')}`)
  const shards = Array.from({ length: shardCount }, () => ({ seconds: 0, scripts: [] }))
  const ordered = [...scripts].sort((left, right) =>
    estimates.get(right.name) - estimates.get(left.name) || compareNames(left.name, right.name))
  for (const script of ordered) {
    let smallest = 0
    for (let index = 1; index < shards.length; index++) {
      if (shards[index].seconds < shards[smallest].seconds) smallest = index
    }
    shards[smallest].scripts.push({ name: script.name, needs: script.needs, goDeps: script.goDeps })
    shards[smallest].seconds += estimates.get(script.name)
  }
  return shards.map(({ scripts: shard }) => shard.sort((left, right) => compareNames(left.name, right.name)))
}

/** createShardMatrix は判定を shard に割り、shard ごとの判定一覧と Go の要否を載せた CI matrix を作る。空の shard は除く。 */
export function createShardMatrix(scripts, shardCount, estimates) {
  return partitionScripts(scripts, shardCount, estimates).flatMap((shard, index) => shard.length > 0
    ? [{
      shard: String(index + 1),
      count: String(shardCount),
      needs_go: shard.some(({ goDeps }) => goDeps.length > 0),
      scripts: shard.map(({ name }) => name.replace(/\.mjs$/, '')).join(','),
    }]
    : [])
}

function defaultCommand(command, args, input) {
  const result = spawnSync(command, args, { cwd: path.dirname(WEB_DIR), input, encoding: 'utf8' })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} failed: ${result.stderr.trim()}`)
  return result.stdout
}

/** createCIPlan は CI の変更ファイルから対象判定を選び、実測の見積もりで shard matrix を作って GitHub output に書く。 */
export function createCIPlan({ full, baseSha, outputFile, runCommand = defaultCommand, scripts = selectCIScripts(), shardCount = 5, directory = E2E_DIR, distDirectory = path.join(WEB_DIR, 'dist'), timingsDirectory, warn = console.warn }) {
  let targets = scripts
  if (!full) {
    if (!baseSha) throw new Error('部分選定には PR base SHA が必要です')
    mkdirSync(distDirectory, { recursive: true })
    writeFileSync(path.join(distDirectory, '.keep'), '', { flag: 'a' })
    const changed = runCommand('git', ['diff', '--name-only', '-z', '--no-renames', baseSha, 'HEAD'])
    const packages = [...new Set(scripts.flatMap(({ goDeps }) => goDeps))]
    const affected = new Set()
    if (packages.length > 0) {
      // -body-only はテスト専用依存を判定から外す。外してよい前提と宣言の規則は README §CI 判定の要件宣言。
      const result = runCommand('go', ['run', './scripts/citest', '-body-only', '-base', baseSha, ...packages], changed)
      for (const name of result.split(/\r?\n/).filter(Boolean)) affected.add(name)
    }
    const modulePath = readFileSync(path.join(path.dirname(WEB_DIR), 'go.mod'), 'utf8').match(/^module\s+(\S+)/m)?.[1]
    if (!modulePath) throw new Error('go.mod に module 宣言がありません')
    targets = scripts.filter(({ goDeps }) => goDeps.some((dependency) => {
      const pattern = dependency.startsWith('./') ? `${modulePath}/${dependency.slice(2)}` : dependency
      return affected.has(pattern)
    }))
  }

  const timings = timingsDirectory === undefined ? new Map() : readTimings(timingsDirectory, warn)
  const matrix = { include: createShardMatrix(targets, shardCount, estimateSeconds(scripts, timings, directory)) }
  const output = [
    `matrix=${JSON.stringify(matrix)}`,
    `planned_skip=${targets.length === 0}`,
  ].join('\n') + '\n'
  if (outputFile) appendFileSync(outputFile, output)
  return { matrix, planned_skip: targets.length === 0, output }
}

/** summaryHeading は step summary で shard の判定表を識別できる見出しを返す。 */
export function summaryHeading(shard) {
  return shard === null
    ? 'Browser E2E'
    : `Browser E2E (shard ${shard.number}/${shard.count})`
}

function usage() {
  console.error('使い方: node e2e/run.mjs [スクリプト名 | --needs 語彙 | --scripts 名前,... [--shard i/n]] [--jobs n] | --ci-plan')
  console.error('例: node e2e/run.mjs chapters')
  console.error('例: node e2e/run.mjs --scripts recording-playback-timeline --shard 1/5')
}

function parseShard(value) {
  const match = value?.match(/^([1-9]\d*)\/([1-9]\d*)$/)
  if (!match) return null
  const number = Number(match[1])
  const count = Number(match[2])
  if (!Number.isSafeInteger(number) || !Number.isSafeInteger(count) || number > count) return null
  return { number, count }
}

/**
 * run は判定を 1 本走らせる。buffered なら出力を溜め、終わってから見出しと一緒にまとめて出す
 * （同時に走らせた判定の出力が行単位で混ざらないようにする）。
 */
function run(script, { buffered = false } = {}) {
  return new Promise((resolve) => {
    const env = { ...process.env }
    // 契約検証だけで exit 0 になる環境漏れを防ぎ、常に実判定を走らせる。
    delete env.E2E_VALIDATE_FIXTURES_ONLY
    if (!buffered) console.log(`\n=== E2E: ${script.name} ===`)
    const started = performance.now()
    const child = spawn(process.execPath, [path.join(E2E_DIR, script.name)], {
      cwd: WEB_DIR,
      env,
      stdio: buffered ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    })
    let output = ''
    if (buffered) {
      child.stdout.setEncoding('utf8').on('data', (chunk) => { output += chunk })
      child.stderr.setEncoding('utf8').on('data', (chunk) => { output += chunk })
    }
    let settled = false
    const settle = (code, signal, error) => {
      if (settled) return
      settled = true
      if (buffered) process.stdout.write(`\n=== E2E: ${script.name} ===\n${output}`)
      if (error) console.error(`${script.name}: 起動に失敗しました: ${error.message}`)
      resolve({ name: script.name, code: code ?? 1, signal, seconds: (performance.now() - started) / 1000 })
    }
    child.on('error', (error) => settle(1, null, error))
    child.on('close', (code, signal) => settle(code, signal))
  })
}

/**
 * runScripts は判定を最大 jobs 本ずつ同時に走らせ、結果を scripts の順で返す。見積もり秒（estimates）の
 * 大きい順に始めるので、長い判定が最後に残って 1 本だけ走る時間を減らせる。jobs が 1 なら scripts の順に 1 本ずつ走らせる。
 */
export async function runScripts(scripts, jobs, runOne, estimates = new Map()) {
  if (!Number.isSafeInteger(jobs) || jobs < 1) throw new RangeError(`同時に走らせる数が不正: ${jobs}`)
  const order = jobs === 1
    ? [...scripts]
    : [...scripts].sort((left, right) => (estimates.get(right.name) ?? 0) - (estimates.get(left.name) ?? 0) ||
      compareNames(left.name, right.name))
  const results = new Map()
  let next = 0
  const lane = async () => {
    while (next < order.length) {
      const script = order[next++]
      results.set(script.name, await runOne(script))
    }
  }
  await Promise.all(Array.from({ length: Math.min(jobs, order.length) }, lane))
  return scripts.map(({ name }) => results.get(name))
}

/** writeTimings は成功した判定の所要秒を JSON で file に書く。失敗した判定の秒は、途中で止まるまでの時間なので書かない。 */
export function writeTimings(file, results) {
  const timings = Object.fromEntries(results
    .filter(({ code }) => code === 0)
    .map(({ name, seconds }) => [name, Number(seconds.toFixed(1))]))
  writeFileSync(file, `${JSON.stringify(timings, null, 2)}\n`)
}

function markdown(results) {
  const rows = results.map(({ name, code, signal, seconds }) =>
    `| ${name} | ${code === 0 ? 'PASS' : `FAIL (${code ?? signal})`} | ${seconds.toFixed(1)} s |`,
  )
  return ['| Script | Result | Duration |', '|---|---:|---:|', ...rows].join('\n')
}

async function main() {
  const args = process.argv.slice(2)
  if (args.length === 1 && args[0] === '--ci-plan') {
    try {
      createCIPlan({
        full: process.env.E2E_CI_FULL === 'true',
        baseSha: process.env.E2E_CI_BASE_SHA,
        outputFile: process.env.GITHUB_OUTPUT,
        timingsDirectory: process.env.E2E_CI_TIMINGS_DIR,
      })
    } catch (error) {
      console.error(error.message)
      process.exitCode = 2
    }
    return
  }

  let scriptsOption
  let shardOption
  let timingsOut
  let preview = false
  let jobsOption
  const positional = []
  for (let index = 0; index < args.length; index++) {
    if (args[index] === '--scripts' && index + 1 < args.length && scriptsOption === undefined) {
      scriptsOption = args[++index]
    } else if (args[index] === '--shard' && index + 1 < args.length && shardOption === undefined) {
      shardOption = args[++index]
    } else if (args[index] === '--timings-out' && index + 1 < args.length && timingsOut === undefined) {
      timingsOut = args[++index]
    } else if (args[index] === '--preview' && !preview) {
      preview = true
    } else if (args[index] === '--jobs' && index + 1 < args.length && jobsOption === undefined) {
      jobsOption = args[++index]
    } else {
      positional.push(args[index])
    }
  }
  if (
    positional.length > 2 ||
    (positional[0] === '--needs' && positional.length !== 2) ||
    (positional.length > 1 && positional[0] !== '--needs') ||
    (scriptsOption !== undefined && (scriptsOption.length === 0 || positional.length > 0)) ||
    (shardOption !== undefined && positional.length > 0) ||
    (shardOption !== undefined && scriptsOption === undefined) ||
    (timingsOut !== undefined && timingsOut.length === 0) ||
    (jobsOption !== undefined && !/^[1-9]\d*$/.test(jobsOption))
  ) {
    usage()
    process.exitCode = 2
    return
  }

  const jobs = jobsOption === undefined ? 1 : Number(jobsOption)

  if (preview && shardOption === undefined) {
    usage()
    process.exitCode = 2
    return
  }

  let scripts
  let summaryShard = null
  try {
    scripts = discoverScripts()
  } catch (error) {
    console.error(error.message)
    process.exitCode = 2
    return
  }

  if (positional[0] === '--needs') {
    const need = positional[1]
    if (!NEEDS.has(need)) {
      console.error(`未知の e2e-needs: ${need}`)
      usage()
      process.exitCode = 2
      return
    }
    scripts = scripts.filter(({ needs }) => needs.includes(need))
  } else if (shardOption !== undefined) {
    const shard = parseShard(shardOption)
    if (!shard) {
      console.error(`shard 指定が不正: ${shardOption}`)
      usage()
      process.exitCode = 2
      return
    }
    scripts = selectScriptsByName(selectCIScripts(), scriptsOption.split(',').filter(Boolean))
    summaryShard = shard
  } else if (scriptsOption !== undefined) {
    scripts = selectScriptsByName(discoverScripts(), scriptsOption.split(',').filter(Boolean))
  } else if (positional[0]) {
    const requested = positional[0].replace(/\.mjs$/, '')
    const found = scripts.find(({ name }) => name.replace(/\.mjs$/, '') === requested)
    if (!found) {
      console.error(`判定スクリプトが見つからない: ${positional[0]}`)
      usage()
      process.exitCode = 2
      return
    }
    scripts = [found]
  } else {
    scripts = selectCIScripts()
  }

  let previewProcess
  let previewLog = ''
  if (preview) {
    const server = new URL(process.env.E2E_URL ?? 'http://localhost:40773')
    const child = spawn(process.execPath, [resolveViteCLI(), 'preview', '--host', '0.0.0.0', '--port', server.port || '80', '--strictPort'], {
      cwd: WEB_DIR,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    previewProcess = child
    child.stdout.setEncoding('utf8').on('data', (chunk) => { previewLog += chunk })
    child.stderr.setEncoding('utf8').on('data', (chunk) => { previewLog += chunk })
    let spawnError
    child.once('error', (error) => { spawnError = error })
    try {
      await waitForPreview(child, process.env.E2E_URL ?? 'http://localhost:40773', () => spawnError)
    } catch (error) {
      console.error(error.message)
      await stopPreview(child)
      console.error(previewLog)
      process.exitCode = 1
      return
    }
  }

  try {
    const results = await runScripts(scripts, jobs, (script) => run(script, { buffered: jobs > 1 }),
      jobs > 1 ? estimateSeconds(scripts, new Map()) : new Map())

    if (timingsOut !== undefined) writeTimings(path.resolve(timingsOut), results)
    const table = markdown(results)
    console.log(`\n${table}`)
    if (process.env.GITHUB_STEP_SUMMARY) {
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, `\n\n## ${summaryHeading(summaryShard)}\n\n${table}\n`)
    }
    if (results.some(({ code }) => code !== 0)) {
      process.exitCode = 1
      if (previewLog) console.error(previewLog)
    }
  } finally {
    if (previewProcess) await stopPreview(previewProcess)
  }
}

/** waitForPreview は preview の応答を待ち、起動失敗を検出する。 */
export async function waitForPreview(child, url, getSpawnError, fetchImpl = fetch) {
  const deadline = Date.now() + 60_000
  while (Date.now() < deadline) {
    if (getSpawnError()) throw new Error(`Could not start static SPA server: ${getSpawnError().message}`)
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`Static SPA server exited with ${child.exitCode ?? child.signalCode}`)
    }
    try {
      const response = await fetchImpl(url, { signal: AbortSignal.timeout(1000) })
      if (response.ok) return
    } catch { /* Preview is not ready yet. */ }
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  throw new Error(`Static SPA server did not become ready at ${url}`)
}

async function stopPreview(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
  try {
    if (process.platform === 'win32') child.kill('SIGTERM')
    else process.kill(-child.pid, 'SIGTERM')
  } catch (error) {
    if (error.code !== 'ESRCH') throw error
  }
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, 5000)
    child.once('close', () => { clearTimeout(timer); resolve() })
  })
  if (child.exitCode === null && child.signalCode === null) {
    try {
      if (process.platform === 'win32') child.kill('SIGKILL')
      else process.kill(-child.pid, 'SIGKILL')
    } catch (error) {
      if (error.code !== 'ESRCH') throw error
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === SELF) await main()
