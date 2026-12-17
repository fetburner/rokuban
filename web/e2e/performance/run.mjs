import assert from 'node:assert/strict'
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { availableParallelism, cpus, platform, release, tmpdir, totalmem } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { checkInteractions, checkUntrustedChrome, describeChrome, measureSample, measureTLSPrograms,
  preflightChrome, TLS_MOBILE_SETTINGS } from './browser.mjs'
import { command, launchEnvironment } from './environment.mjs'
import { EPG_PROFILES, epgConditions, markdownReport, samplesCSV, summarizeEpg, conditionKey } from './epg-protocol.mjs'
import { runEpgWindow } from './epg-window.mjs'
import { cases, LIGHTHOUSE_VERSION, MIN_SAMPLES, summarize } from './protocol.mjs'
import { chromeTLSOptions, launchTLSProxy, tlsProtocols, verifyTLSProxy } from './transport.mjs'
import { pairStartDelay, summarizeTLSProfile } from './transport-protocol.mjs'

const root = fileURLToPath(new URL('../../../', import.meta.url))
// A pair took about 10 s on GitHub Actions ubuntu-24.04 (2026-12-05).
const TLS_PAIR_BUDGET_MS = 60_000
const help = `Usage: npm run measure -- --chrome /path/to/GoogleChrome --chrome-version 158.x.y.z [options]
  --chrome PATH               full Google Chrome executable; no user profile is read
  --chrome-version VERSION    expected exact binary version (required for acceptance)
  --samples COUNT             repetitions per condition (default 5, minimum 5)
  --out DIRECTORY             new report directory (default: temporary directory, kept)
  --headless                  full Chrome's modern headless mode instead of headful
  --diagnostic                non-acceptance run, allows other Chrome executables and fewer samples
  --fixture-only              verify production Go/PostgreSQL/media without Chrome (no scores)
  --tls-pair                  mobile transport diagnostic (H1 vs H2, no Lighthouse score); combine with --fixture-only for wire preflight
  --epg-window                EPG fetch window / prefetch comparison of the program list and grid (no Lighthouse score)
  --only SUBSTRING            with --epg-window --diagnostic, run only conditions whose key contains SUBSTRING
  --help                      display this text

Environment: PG_BIN_DIR optionally selects the PostgreSQL 17 executables.
--tls-pair requires Linux, openssl and certutil (libnss3-tools on Ubuntu), and uses a private NSS home.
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
    'tls-pair': { type: 'boolean' },
    'epg-window': { type: 'boolean' },
    only: { type: 'string' },
    help: { type: 'boolean' },
  } })
  if (values.help) return null
  const sampleCount = Number(values.samples)
  const diagnostic = Boolean(values.diagnostic || values['fixture-only'])
  assert.ok(!(values['tls-pair'] && values.diagnostic), '--tls-pair requires pinned full Chrome; use --fixture-only for proxy preflight')
  assert.ok(Number.isSafeInteger(sampleCount) && sampleCount >= (diagnostic ? 1 : MIN_SAMPLES), 'invalid --samples')
  assert.ok(!(values['epg-window'] && (values['tls-pair'] || values['fixture-only'])), '--epg-window runs on its own')
  assert.ok(!values.only || (values['epg-window'] && values.diagnostic), '--only needs --epg-window --diagnostic')
  if (!values['fixture-only']) {
    assert.ok(values.chrome, '--chrome is required')
    if (!diagnostic) {
      assert.match(values['chrome-version'] ?? '', /^\d+\.\d+\.\d+\.\d+$/, 'specify an exact --chrome-version')
    }
  }
  return { ...values, diagnostic, sampleCount }
}

async function run(config) {
  const tlsPair = Boolean(config['tls-pair'])
  const epgWindow = Boolean(config['epg-window'])
  const kind = tlsPair ? 'transport' : epgWindow ? 'epg-window' : 'lighthouse'
  const out = config.out ? resolve(config.out) : await mkdtemp(join(tmpdir(), `rokuban-${kind}-report-`))
  if (config.out) await mkdir(out, { mode: 0o700 })
  console.log(`Reports (kept): ${out}`)
  // 実行機の CPU はログにも出す。成果物を落とせないときに、別の実行と比べられるかを確かめるため。
  console.log(`Host CPU: ${cpus()[0]?.model ?? 'unknown'} x ${cpus().length}`)
  const meta = {
    startedAt: new Date().toISOString(),
    node: process.version,
    system: {
      platform: platform(), release: release(), arch: process.arch, cpu: cpus()[0]?.model,
      logicalCPUs: cpus().length, availableParallelism: availableParallelism(), totalMemory: totalmem(),
    },
    measurement: {
      browserCache: tlsPair || epgWindow ? 'fresh profile and CDP cache disabled for each sample' : 'fresh profile for each cold Lighthouse navigation',
      databaseAndFiles: 'same seeded cluster and files; warmed with production preflight requests; no cache purge',
      application: 'Go embedded production web build + real PostgreSQL API, notifier SSE, local FS streamer',
      lighthouseCPUAndNetwork: tlsPair || epgWindow ? undefined : 'simulated, not actual wall clock; no worker or competing perf tasks',
      epgWindowCDP: epgWindow ? EPG_PROFILES : undefined,
      transportCDP: tlsPair ? TLS_MOBILE_SETTINGS : undefined,
      transportLatency: tlsPair ? 'CDP per-request latency from request sent to response headers; ' +
        'TCP and TLS connection setup on loopback is not delayed' : undefined,
      timezone: 'Asia/Tokyo in Chrome, UTC in PostgreSQL',
      liveTuner: 'disabled; stored H.264/AAC MP4 Range playback is enabled',
      lighthouseVersion: tlsPair || epgWindow ? undefined : LIGHTHOUSE_VERSION,
      headless: Boolean(config.headless), diagnostic: tlsPair || epgWindow || config.diagnostic,
    },
  }
  const lock = join(tmpdir(), 'rokuban-lighthouse-exclusive')
  const cleanups = []
  const requested = []
  let interactions = null
  let transportPreflight = null
  let chromeTrustChecked = false
  let fatal
  let interrupted
  const stop = (signal) => { interrupted = signal }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  function checkInterrupt() {
    if (interrupted) throw new Error(`interrupted by ${interrupted}`)
  }
  let epgData
  let serverTiming = []
  const epgSummary = () => ({
    ...summarizeEpg(requested, { sampleCount: config.sampleCount, fatal,
      conditions: epgConditions().filter((c) => !config.only || conditionKey(c).includes(config.only)) }),
    data: epgData, server: serverTiming, samples: requested,
  })
  async function report() {
    const total = epgWindow ? epgSummary() : tlsPair ? summarizeTLSProfile(requested, { sampleCount: config.sampleCount,
      fixtureOnly: config['fixture-only'], preflight: transportPreflight, chromeTrustChecked, fatal }) :
      summarize(requested, { sampleCount: config.sampleCount,
        diagnostic: config.diagnostic, interactionsOK: Boolean(interactions), failed: Boolean(fatal) })
    await writeFile(join(out, 'summary.json'), JSON.stringify({ ...meta, ...total, interactions, fatal }, null, 2) + '\n')
    if (epgWindow) {
      await writeFile(join(out, 'samples.csv'), samplesCSV(requested))
      await writeFile(join(out, 'report.md'), markdownReport(total, serverTiming))
    }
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
      let transport
      if (tlsPair) {
        const home = join(work, 'chrome-preflight-home')
        await mkdir(home, { mode: 0o700 })
        transport = chromeTLSOptions(home, 'h2')
      }
      meta.runningChrome = await preflightChrome(chrome, Boolean(config.headless), work, transport)
      assert.ok(meta.runningChrome.media.h264, 'Chrome cannot decode the fixture H.264 video')
    }
    checkInterrupt()
    const env = await launchEnvironment({ root, work, out, commit, cleanups })
    meta.environment = { versions: env.versions, anchor: env.anchor, postgresLocale: env.locale, counts: env.counts, api: env.api,
      assets: env.assets, bundle: env.bundle }
    if (tlsPair) {
      const proxy = await launchTLSProxy({ origin: env.origin, work, cleanups })
      meta.transport = { proxy: 'Node loopback TLS to production Go HTTP/1.1', origin: proxy.origin,
        fixtureLeafSha256: proxy.fingerprint }
      transportPreflight = await verifyTLSProxy(proxy, env)
      meta.transport.preflight = transportPreflight
      if (!config['fixture-only']) {
        chromeTrustChecked = await checkUntrustedChrome(chrome, work, Boolean(config.headless), proxy)
        meta.transport.untrustedChromeRejected = chromeTrustChecked
        const dirs = { 'http/1.1': 'tls-h1', h2: 'tls-h2' }
        for (const dir of Object.values(dirs)) await mkdir(join(out, dir), { mode: 0o700 })
        for (let iteration = 1; iteration <= config.sampleCount; iteration++) {
          const delay = pairStartDelay(Date.now(), TLS_PAIR_BUDGET_MS)
          if (delay) {
            console.log('Waiting ' + delay + 'ms so pair ' + iteration + ' does not cross the hour')
            await wait(delay)
          }
          const order = iteration % 2 ? tlsProtocols : tlsProtocols.slice().reverse()
          for (const protocol of order) {
            checkInterrupt()
            const result = await measureTLSPrograms({ proxy, protocol, chrome, work,
              headless: Boolean(config.headless), env, iteration })
            const artifact = dirs[protocol] + '/sample-' + iteration + '.json'
            result.artifact = artifact
            requested.push(result)
            await writeFile(join(out, artifact), JSON.stringify(result, null, 2) + '\n')
            console.log(protocol + ' mobile/programs-list ' + iteration + '/' + config.sampleCount + ': ' +
              (result.error ? 'INVALID' : result.readyMs + 'ms'))
            if (result.error) console.error(result.error)
            await report()
          }
        }
      }
    } else if (epgWindow) {
      await runEpgWindow({ env, chrome, headless: Boolean(config.headless), work, out,
        sampleCount: config.sampleCount, only: config.only, checkInterrupt, record: {
          setData: (value) => { epgData = value },
          setServer: (rows) => { serverTiming = rows },
          addSample: (result) => requested.push(result),
          flush: report,
        } })
    } else if (!config['fixture-only']) {
      // Rotate condition order across rounds and never overlap browser, builds, or measurement.
      for (let iteration = 1; iteration <= config.sampleCount; iteration++) {
        for (let index = 0; index < cases.length; index++) {
          checkInterrupt()
          const condition = cases[(index + iteration - 1) % cases.length]
          const result = await measureSample({ env, chrome, headless: Boolean(config.headless), work, out, condition, iteration })
          requested.push(result)
          console.log(`${condition.device}/${condition.surface} ${iteration}/${config.sampleCount}: ${result.sample?.score ?? 'INVALID'}` +
            (result.diagnosis ? ' ' + Object.entries(result.diagnosis.metricScores).map(([key, { ms, score }]) => `${key}=${ms}(${score})`).join(' ') : '') +
            (result.sample?.benchmarkIndex ? ` benchmark=${result.sample.benchmarkIndex}` : ''))
          // 成果物は手元に落とせないことがあるので、各条件の 1 回目は原因の手がかりもログに出す。
          if (iteration === 1 && result.diagnosis) {
            const causes = Object.fromEntries(Object.entries(result.diagnosis).filter(([key]) => key !== 'metricScores'))
            console.log(`diagnosis ${condition.device}/${condition.surface} ${JSON.stringify(causes)}`)
          }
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
  if (epgWindow && process.env.GITHUB_STEP_SUMMARY) {
    await appendFile(process.env.GITHUB_STEP_SUMMARY, markdownReport(total, serverTiming))
  }
  console.log(`Verdict: ${total.verdict}; ${join(out, 'summary.json')}`)
  if (epgWindow) {
    if (total.verdict !== 'epg-window-diagnostic') process.exitCode = 1
    return
  }
  if (tlsPair ? !['transport-diagnostic', 'transport-fixture-only'].includes(total.verdict) :
    fatal || requested.some((r) => !r.sample) || !['pass', 'diagnostic'].includes(total.verdict)) process.exitCode = 1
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
