import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { availableParallelism, cpus, platform, release, tmpdir, totalmem } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { checkInteractions, describeChrome, measureSample, preflightChrome } from './browser.mjs'
import { command, launchEnvironment } from './environment.mjs'
import { cases, LIGHTHOUSE_VERSION, MIN_SAMPLES, summarize } from './protocol.mjs'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const help = `Usage: npm run measure -- --chrome /path/to/GoogleChrome --chrome-version 158.x.y.z [options]
  --chrome PATH               full Google Chrome executable; no user profile is read
  --chrome-version VERSION    expected exact binary version (required for acceptance)
  --samples COUNT             repetitions per condition (default 5, minimum 5)
  --out DIRECTORY             new report directory (default: temporary directory, kept)
  --headless                  full Chrome's modern headless mode instead of headful
  --diagnostic                non-acceptance run, allows other Chrome executables and fewer samples
  --fixture-only              verify production Go/PostgreSQL/media without Chrome (no scores)
  --help                      display this text

Environment: PG_BIN_DIR optionally selects the PostgreSQL 17 executables.
`

function options() {
  const { values } = parseArgs({ options: {
    chrome: { type: 'string' },
    'chrome-version': { type: 'string' },
    samples: { type: 'string', default: String(MIN_SAMPLES) },
    out: { type: 'string' },
    headless: { type: 'boolean' },
    diagnostic: { type: 'boolean' },
    'fixture-only': { type: 'boolean' },
    help: { type: 'boolean' },
  } })
  if (values.help) return null
  const sampleCount = Number(values.samples)
  const diagnostic = Boolean(values.diagnostic || values['fixture-only'])
  assert.ok(Number.isSafeInteger(sampleCount) && sampleCount >= (diagnostic ? 1 : MIN_SAMPLES), 'invalid --samples')
  if (!values['fixture-only']) {
    assert.ok(values.chrome, '--chrome is required')
    if (!diagnostic) {
      assert.match(values['chrome-version'] ?? '', /^\d+\.\d+\.\d+\.\d+$/, 'specify an exact --chrome-version')
    }
  }
  return { ...values, diagnostic, sampleCount }
}

async function run(config) {
  const out = config.out ? resolve(config.out) : await mkdtemp(join(tmpdir(), 'rokuban-lighthouse-report-'))
  if (config.out) await mkdir(out, { mode: 0o700 })
  console.log(`Reports (kept): ${out}`)
  const meta = {
    startedAt: new Date().toISOString(),
    node: process.version,
    system: {
      platform: platform(), release: release(), arch: process.arch, cpu: cpus()[0]?.model,
      logicalCPUs: cpus().length, availableParallelism: availableParallelism(), totalMemory: totalmem(),
    },
    measurement: {
      browserCache: 'fresh profile for each cold Lighthouse navigation',
      databaseAndFiles: 'same seeded cluster and files; warmed with production preflight requests; no cache purge',
      application: 'Go embedded production web build + real PostgreSQL API, notifier SSE, local FS streamer',
      lighthouseCPUAndNetwork: 'simulated, not actual wall clock; no worker or competing perf tasks',
      timezone: 'Asia/Tokyo in Chrome, UTC in PostgreSQL',
      liveTuner: 'disabled; stored H.264/AAC MP4 Range playback is enabled',
      lighthouseVersion: LIGHTHOUSE_VERSION,
      headless: Boolean(config.headless), diagnostic: config.diagnostic,
    },
  }
  const lock = join(tmpdir(), 'rokuban-lighthouse-exclusive')
  const cleanups = []
  const requested = []
  let interactions = null
  let fatal
  let interrupted
  const stop = (signal) => { interrupted = signal }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  function checkInterrupt() {
    if (interrupted) throw new Error(`interrupted by ${interrupted}`)
  }
  async function report() {
    const total = summarize(requested, { sampleCount: config.sampleCount,
      diagnostic: config.diagnostic, interactionsOK: Boolean(interactions), failed: Boolean(fatal) })
    await writeFile(join(out, 'summary.json'), JSON.stringify({ ...meta, ...total, interactions, fatal }, null, 2) + '\n')
    return total
  }
  try {
    await mkdir(lock, { mode: 0o700 })
    cleanups.push(() => rm(lock, { recursive: true, force: true }))
    await writeFile(join(lock, 'pid'), String(process.pid) + '\n')
    const work = await mkdtemp(join(tmpdir(), 'rokuban-lighthouse-work-'))
    cleanups.push(() => rm(work, { recursive: true, force: true, maxRetries: 4 }))
    const commit = await command('git', ['rev-parse', 'HEAD'], { cwd: root })
    meta.commit = commit
    assert.equal(await command('git', ['status', '--porcelain', '--untracked-files=no'], { cwd: root }), '',
      'use a clean, committed source tree (the app build is from git archive HEAD)')
    let chrome
    if (!config['fixture-only']) {
      chrome = await describeChrome(resolve(config.chrome), config['chrome-version'], config.diagnostic)
      meta.chrome = chrome
      meta.runningChrome = await preflightChrome(chrome, Boolean(config.headless), work)
      assert.ok(meta.runningChrome.media.h264, 'Chrome cannot decode the fixture H.264 video')
    }
    checkInterrupt()
    const env = await launchEnvironment({ root, work, out, commit, cleanups })
    meta.environment = { versions: env.versions, anchor: env.anchor, postgresLocale: env.locale, counts: env.counts, api: env.api,
      assets: env.assets, bundle: env.bundle }
    if (!config['fixture-only']) {
      // Rotate condition order across rounds and never overlap browser, builds, or measurement.
      for (let iteration = 1; iteration <= config.sampleCount; iteration++) {
        for (let index = 0; index < cases.length; index++) {
          checkInterrupt()
          const condition = cases[(index + iteration - 1) % cases.length]
          const result = await measureSample({ env, chrome, headless: Boolean(config.headless), work, out, condition, iteration })
          requested.push(result)
          console.log(`${condition.device}/${condition.surface} ${iteration}/${config.sampleCount}: ${result.sample?.score ?? 'INVALID'}`)
          if (result.error) console.error(result.error)
          await report()
        }
      }
      checkInterrupt()
      interactions = await checkInteractions({ env, chrome, headless: Boolean(config.headless), work, out })
    }
  } catch (error) {
    fatal = String(error?.stack ?? error)
    console.error(fatal)
  } finally {
    // A failed child cleanup must not hide the original failure or release the lock early.
    while (cleanups.length) {
      try { await cleanups.pop()() } catch (error) {
        fatal = [fatal, `cleanup: ${error.message}`].filter(Boolean).join('\n')
      }
    }
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
    meta.finishedAt = new Date().toISOString()
  }
  const total = await report()
  console.log(`Verdict: ${total.verdict}; ${join(out, 'summary.json')}`)
  if (fatal || requested.some((r) => !r.sample) || !['pass', 'diagnostic'].includes(total.verdict)) process.exitCode = 1
}

try {
  const args = options()
  if (args) await run(args)
  else console.log(help)
} catch (error) {
  console.error(error.message)
  console.error(help)
  process.exitCode = 1
}
