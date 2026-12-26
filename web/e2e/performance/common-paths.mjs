// よく使う場面の速さを、本番と同じ構成（Go の本番ビルド・PostgreSQL・SSE・ローカルの媒体配信）で測る。
// Lighthouse の点数ではなく、回線を絞らない環境（自宅の LAN を想定）での壁時計の観測値を出す。
//
//   1. API: 主要な画面が最初に出す API の要求を Chrome で集め、同じ URL を Node から順に繰り返して時間と量を測る。
//   2. 再訪: 一度開いた画面を再読み込みし、キャッシュ済みの JS で画面の準備ができるまでを測る。
//   3. 画面遷移: ホームからナビゲーションのリンクで各画面へ移り、準備ができるまでを測る（文書は読み直さない）。
//
// 画面の準備は、その遷移で始まった API の要求がすべて終わって 2 フレーム描いた時点とする。ホーム・番組・録画一覧は、
// Lighthouse の計測と同じ「中身が描かれた」条件（browser.mjs の surfaceReady）も満たすまで待つ。
//
//   cd web && node e2e/performance/common-paths.mjs --chrome /path/to/chrome [--samples 5] [--out DIR]
//
// --base COMMIT を付けると、そのコミットの本番ビルドを同じ DB に向けてもう 1 つ起動し、回ごとに順番を入れ替えて
// 交互に測り、画面ごとの中央値の差を出す（API の測定はしない）。実行機の揺れを両方に同じだけ乗せるためである。
//
// --profile N を付けると、上の測定の代わりに、CPU を 4 倍遅くしたスマホで各画面を N 回ずつ記録し、
// JS の関数ごとの自己時間と、描画のスレッドのイベント（スタイル計算・レイアウトなど）ごとの自己時間を出す。
// 本番のバンドルは圧縮されているので、関数の位置は同じコミットを sourcemap 付きでビルドして元のソースへ戻す。
//
// 通常の CI では回さない。Lighthouse benchmark (opt-in) の common-paths で回す。ほかの性能測定と同時に回さないよう、
// run.mjs と同じロックを取る。
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { cpus, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { describeChrome, selectors, surfaceReady, titleMarker, withChrome } from './browser.mjs'
import { build, command, launchEnvironment } from './environment.mjs'
import { FIXTURE, settings } from './protocol.mjs'
import {
  bySource, compareMarkdown, isScreenAPI, markdown, profileSelfTimes, stats, summarizeBrowser, top, traceSelfTimes,
} from './common-paths-protocol.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '../../..')

/** 測る画面。surface は browser.mjs の surfaceReady が知っている画面の名前で、無ければ API の完了だけで判定する。 */
// ホームは surfaceReady を使わない。録画の詳細で動画が進むと再生位置が変わり、主役が録画 1 から替わりうるので、
// 主役の画像が読めたことだけを見る（homeReady）。
export const SCREENS = [
  { name: 'home', path: '/', home: true },
  { name: 'programs', path: '/programs', surfaces: ['programs-list', 'programs-grid'] },
  { name: 'recordings', path: '/recordings', surface: 'recordings' },
  { name: 'reservations', path: '/reservations' },
  // 録画の詳細（再生）はナビゲーションに無いので、ホームの主役のリンクから入る。行き先はそのときの主役で決まる。
  { name: 'recording', link: selectors.heroAction },
]

/** 端末。回線は絞らない。スマホは CPU を 4 倍遅くした場合も測る（Lighthouse の mobile と同じ倍率）。 */
export const DEVICES = {
  desktop: { emulation: settings('desktop').screenEmulation, cpu: 1 },
  mobile: { emulation: settings('mobile').screenEmulation, cpu: 1 },
  'mobile-cpu4': { emulation: settings('mobile').screenEmulation, cpu: 4 },
}

/**
 * trackAPI はページの API の要求を、出した文書ごとに数える。画面の準備の判定に使う。
 *
 * 文書を読み直すと、前の文書が出しかけていた要求は取り消される。このとき Chrome は、要求を出したこと
 * （requestWillBeSent）だけを知らせ、終わったことも失敗したことも知らせない。前の文書の要求を待つと
 * いつまでも準備ができないので、今の文書の要求だけを見る。
 */
async function trackAPI(page) {
  const cdp = await page.createCDPSession()
  const loaders = new Map()
  const requests = []
  const settled = new Set()
  const state = {
    loader: undefined,
    /** 今の文書が出した要求。出した文書がまだ分からない要求も、待つ側に倒して含める。 */
    current: () => requests.filter((request) => (loaders.get(request.id) ?? state.loader) === state.loader),
    // 応答を受け取った要求は終わったとみなす。CPU を絞ると requestfinished が届かない要求があった。
    unfinished: () => state.current().filter((request) => !settled.has(request) && !request.response()),
  }
  cdp.on('Network.requestWillBeSent', ({ requestId, loaderId }) => loaders.set(requestId, loaderId))
  cdp.on('Page.frameNavigated', ({ frame }) => { if (!frame.parentId) state.loader = frame.loaderId })
  await cdp.send('Page.enable')
  await cdp.send('Network.enable')
  state.loader = (await cdp.send('Page.getFrameTree')).frameTree.frame.loaderId
  page.on('request', (request) => {
    // 画面の取得だけを数える。書き込みの要求（再生中の再生位置の保存など）は画面の準備と関係なく続く。
    if (isScreenAPI(request.url()) && request.method() === 'GET') requests.push(request)
  })
  const settle = (request) => settled.add(request)
  page.on('requestfinished', settle)
  page.on('requestfailed', settle)
  return state
}

/**
 * waitReady は、今の文書で from 番目より後に始まった API の要求が 1 本以上あり、それがすべて終わって 2 フレーム
 * 描くまで待つ。previous を渡すと、その文書から次の文書へ替わるまでは準備ができたとみなさない。
 * screen が surfaceReady の画面なら、その条件も満たすまで待つ。経過した ms を返す。
 */
async function waitReady(page, api, { from = 0, previous }, screen, started) {
  const deadline = started + 30_000
  for (;;) {
    assert.ok(performance.now() < deadline, `${screen.name} did not become ready; unfinished API: ` +
      api.unfinished().map((request) => request.url()).join(', '))
    if (api.loader !== previous && api.current().length > from && api.unfinished().length === 0) {
      const ready = await page.evaluate(
        (surfaces, home, sel, fixture, marker, ready) => {
          const check = new Function('return ' + ready)()
          const homeReady = () => {
            const image = document.querySelector(sel.heroImage)
            return Boolean(image?.complete && image.naturalWidth > 0 && document.querySelector(sel.heroAction))
          }
          return new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(
            (!home || homeReady()) &&
            (surfaces.length === 0 || surfaces.some((surface) => check(surface, sel, fixture, marker, false)))))))
        },
        screen.surfaces ?? (screen.surface ? [screen.surface] : []), Boolean(screen.home), selectors, FIXTURE, titleMarker,
        surfaceReady.toString(),
      )
      if (ready && api.unfinished().length === 0) return performance.now() - started
    }
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

async function emulate(page, device) {
  const { emulation, cpu } = DEVICES[device]
  await page.setViewport({ width: emulation.width, height: emulation.height, deviceScaleFactor: emulation.deviceScaleFactor,
    isMobile: emulation.mobile, hasTouch: emulation.mobile })
  const cdp = await page.createCDPSession()
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: cpu })
}

/** navigate は、ナビゲーションのリンク（screen.link があればその要素）で path へ移り、準備ができるまでの ms を返す。文書を読み直したら失敗にする。 */
async function navigate(page, api, screen) {
  if (screen.link) {
    const path = await page.$eval(screen.link, (element) => element.getAttribute('href'))
    assert.ok(path?.startsWith('/'), `no link for ${screen.name}`)
    screen = { ...screen, path }
  }
  const sentinel = await page.evaluate(() => (globalThis.rokubanCommonPaths = String(Math.random())))
  const from = api.current().length
  const started = performance.now()
  // スマホのボトムタブは頻度の低い画面を「その他」に畳むので、見えなければ「その他」を開いてから押す。
  // 「その他」を開く時間も、利用者がその画面へ移る時間に含める。
  const clickLink = () => page.evaluate((path, selector) => {
    const link = [...document.querySelectorAll(selector ?? `a[href="${path}"]`)].find((element) =>
      element.checkVisibility() && element.getAttribute('href') === path && (selector || element.closest('nav')))
    link?.click()
    return Boolean(link)
  }, screen.path, screen.link ?? null)
  let clicked = await clickLink()
  if (!clicked && !screen.link) {
    const opened = await page.evaluate(() => {
      const more = [...document.querySelectorAll('nav button')].find((button) =>
        button.checkVisibility() && button.textContent.trim() === 'その他')
      more?.click()
      return Boolean(more)
    })
    if (opened) {
      await page.waitForFunction((path) => [...document.querySelectorAll(`a[href="${path}"]`)].some((element) =>
        element.checkVisibility() && element.closest('nav')), {}, screen.path)
      clicked = await clickLink()
    }
  }
  assert.ok(clicked, `no visible navigation link to ${screen.path}`)
  const elapsed = await waitReady(page, api, { from }, screen, started)
  assert.equal(await page.evaluate(() => globalThis.rokubanCommonPaths), sentinel, 'navigation reloaded the document')
  return elapsed
}

/** reload は、今の画面を読み直して準備ができるまでの ms を返す。JS・CSS・フォントはキャッシュから読む。 */
async function reload(page, api, screen) {
  const previous = api.loader
  const started = performance.now()
  await page.reload({ waitUntil: 'domcontentloaded' })
  return waitReady(page, api, { previous }, screen, started)
}

/** open は、空のキャッシュで画面を開いて準備ができるまでの ms と、その間に始まった API の URL を返す。 */
async function open(page, api, origin, screen) {
  const previous = api.loader
  const started = performance.now()
  await page.goto(origin + screen.path, { waitUntil: 'domcontentloaded' })
  const elapsed = await waitReady(page, api, { previous }, screen, started)
  return { elapsed, urls: api.current().map((request) => request.url()) }
}

/**
 * measureBrowser は、端末ごとに、初回・再訪・ホームからの画面遷移を samples 回ずつ測る。variants が 2 つなら、
 * 回ごとに順番を入れ替えて交互に測り、行に variant を付ける。
 */
async function measureBrowser({ chrome, headless, work, variants, samples }) {
  const rows = []
  const apiURLs = new Map()
  const failures = []
  // サーバーと DB の最初の 1 回は温まっていないので、測る前に 1 回開いて捨てる。
  for (const { origin } of variants) {
    await withChrome(chrome, work, headless, async (page) => {
      await emulate(page, 'desktop')
      await open(page, await trackAPI(page), origin, SCREENS[0])
    })
  }
  for (const device of Object.keys(DEVICES)) {
    for (let iteration = 1; iteration <= samples; iteration++) {
      for (const { name: variant, origin } of iteration % 2 ? variants : [...variants].reverse()) {
        const tag = variants.length > 1 ? { variant } : {}
        // 1 回の失敗で全体を止めず、失敗として数えて次の回へ進む。
        await withChrome(chrome, work, headless, async (page) => {
          await emulate(page, device)
          const api = await trackAPI(page)
          for (const screen of SCREENS) {
            // 初回は画面ごとに新しいキャッシュで測りたいが、プロファイルを作り直すと遅いので、
            // ホームだけを初回とし、ほかの画面は再訪と画面遷移で測る。
            if (screen.name === 'home') {
              const first = await open(page, api, origin, screen)
              rows.push({ ...tag, device, iteration, screen: screen.name, kind: 'first', ms: first.elapsed })
            } else {
              await open(page, api, origin, SCREENS[0])
              const from = api.current().length
              rows.push({ ...tag, device, iteration, screen: screen.name, kind: 'navigate', ms: await navigate(page, api, screen) })
              if (device === 'desktop' && iteration === 1 && origin === variants[0].origin) {
                apiURLs.set(screen.name, api.current().slice(from).map((request) => request.url()))
              }
            }
            rows.push({ ...tag, device, iteration, screen: screen.name, kind: 'reload', ms: await reload(page, api, screen) })
          }
        }).catch((error) => {
          failures.push({ ...tag, device, iteration, error: String(error?.message ?? error) })
          console.log(`browser ${variant} ${device} ${iteration}/${samples}: FAILED ${error?.message ?? error}`)
        })
        console.log(`browser ${variant} ${device} ${iteration}/${samples}: ` + rows.filter((row) =>
          row.device === device && row.iteration === iteration && (row.variant ?? variant) === variant)
          .map((row) => `${row.screen}.${row.kind}=${Math.round(row.ms)}`).join(' '))
      }
    }
  }
  return { rows, apiURLs, failures }
}

/**
 * record は、mode が js なら CDP の Profiler で JS の標本を、trace なら Chrome のトレースを取り始め、止めて
 * 自己時間の Map を返す関数を返す。
 */
async function record(page, cdp, mode) {
  if (mode === 'js') {
    await cdp.send('Profiler.enable')
    await cdp.send('Profiler.setSamplingInterval', { interval: 200 })
    await cdp.send('Profiler.start')
    return async () => {
      const { profile } = await cdp.send('Profiler.stop')
      await cdp.send('Profiler.disable')
      return profileSelfTimes(profile)
    }
  }
  await page.tracing.start({ categories: ['devtools.timeline', 'disabled-by-default-devtools.timeline', 'v8', 'blink'] })
  return async () => traceSelfTimes(JSON.parse(new TextDecoder().decode(await page.tracing.stop())).traceEvents)
}

/**
 * profileScreens は、CPU を 4 倍遅くしたスマホで、ホームの再訪と、ホームから各画面への遷移・その画面の再訪を
 * rounds 回ずつ記録する。記録すると遅くなるので、JS の標本とトレースは別の回に取る。
 */
async function profileScreens({ chrome, headless, work, origin, rounds }) {
  const sums = new Map()
  const failures = []
  const merge = (key, times) => {
    const sum = sums.get(key) ?? new Map()
    for (const [name, ms] of times) sum.set(name, (sum.get(name) ?? 0) + ms)
    sums.set(key, sum)
  }
  for (const mode of ['js', 'trace']) {
    for (let iteration = 1; iteration <= rounds; iteration++) {
      await withChrome(chrome, work, headless, async (page) => {
        await emulate(page, 'mobile-cpu4')
        const api = await trackAPI(page)
        const cdp = await page.createCDPSession()
        for (const screen of SCREENS) {
          await open(page, api, origin, SCREENS[0])
          for (const kind of screen.home ? ['reload'] : ['navigate', 'reload']) {
            const stop = await record(page, cdp, mode)
            const ms = kind === 'navigate' ? await navigate(page, api, screen) : await reload(page, api, screen)
            const times = await stop()
            merge(`${screen.name}.${kind}\t${mode}`, times)
            merge(`${screen.name}.${kind}\twall`, new Map([['ms', ms]]))
            console.log(`profile ${mode} ${iteration}/${rounds} ${screen.name}.${kind}: ${Math.round(ms)} ms`)
          }
        }
      }).catch((error) => {
        failures.push({ mode, iteration, error: String(error?.message ?? error) })
        console.log(`profile ${mode} ${iteration}/${rounds}: FAILED ${error?.message ?? error}`)
      })
    }
  }
  const lines = ['## 遅いスマホでの CPU の内訳（1 回あたりの自己時間 ms、記録中なので壁時計は測定より長い）', '']
  const summary = {}
  for (const key of [...new Set([...sums.keys()].map((key) => key.split('\t')[0]))]) {
    const js = sums.get(`${key}\tjs`) ?? new Map()
    const trace = sums.get(`${key}\ttrace`) ?? new Map()
    const wall = (sums.get(`${key}\twall`)?.get('ms') ?? 0) / (2 * rounds)
    summary[key] = { wall, js: top(js, 25, rounds), sources: top(bySource(js), 12, rounds), trace: top(trace, 15, rounds) }
    lines.push(`### ${key}（記録中の壁時計 ${Math.round(wall)} ms）`, '', '| 描画のスレッドのイベント | ms |', '|---|---:|')
    for (const [name, ms] of summary[key].trace) lines.push(`| ${name} | ${ms} |`)
    lines.push('', '| JS のファイル | ms |', '|---|---:|')
    for (const [name, ms] of summary[key].sources) lines.push(`| \`${name}\` | ${ms} |`)
    lines.push('', '| JS の関数 | ms |', '|---|---:|')
    for (const [name, ms] of summary[key].js) lines.push(`| \`${name}\` | ${ms} |`)
    lines.push('')
  }
  return { summary, failures, report: lines.join('\n') + '\n' }
}

/** homeAPI は、空のキャッシュでホームを開いたときの API の URL を集める。 */
async function collectHomeAPI({ chrome, headless, work, origin }) {
  let urls = []
  await withChrome(chrome, work, headless, async (page) => {
    await emulate(page, 'desktop')
    const api = await trackAPI(page)
    urls = (await open(page, api, origin, SCREENS[0])).urls
  })
  return urls
}

/** measureAPI は、画面ごとの API の URL を Node から順に繰り返して、時間と量を測る。 */
async function measureAPI(origin, apiURLs, samples) {
  const rows = []
  for (const [screen, urls] of apiURLs) {
    for (const url of [...new Set(urls)]) {
      const path = url.slice(origin.length)
      const times = []
      let bytes = 0
      let gzipBytes = 0
      for (let i = 0; i < 3 + samples; i++) {
        const started = performance.now()
        const response = await fetch(url, { headers: { 'accept-encoding': 'gzip' } })
        const body = await response.arrayBuffer()
        const elapsed = performance.now() - started
        assert.ok(response.ok, `${path}: HTTP ${response.status}`)
        if (i >= 3) times.push(elapsed)
        bytes = body.byteLength
        gzipBytes = Number(response.headers.get('content-length') ?? 0)
      }
      const row = { screen, path, ...stats(times), bytes, gzipBytes }
      rows.push(row)
      console.log(`api ${screen} ${path}: p50=${row.p50}ms p95=${row.p95}ms max=${row.max}ms bytes=${bytes}`)
    }
  }
  return rows
}

async function main() {
  const { values } = parseArgs({ options: {
    chrome: { type: 'string' }, samples: { type: 'string', default: '5' }, out: { type: 'string' },
    headless: { type: 'boolean' }, 'api-samples': { type: 'string', default: '30' }, profile: { type: 'string' }, base: { type: 'string' },
  } })
  assert.ok(values.chrome, '--chrome is required')
  const samples = Number(values.samples)
  const apiSamples = Number(values['api-samples'])
  assert.ok(Number.isSafeInteger(samples) && samples >= 1, 'invalid --samples')
  assert.ok(Number.isSafeInteger(apiSamples) && apiSamples >= 1, 'invalid --api-samples')
  const out = values.out ? resolve(values.out) : await mkdtemp(join(tmpdir(), 'rokuban-common-paths-'))
  await mkdir(out, { recursive: true, mode: 0o700 })
  const lock = join(tmpdir(), 'rokuban-lighthouse-exclusive')
  const cleanups = []
  let fatal
  try {
    await mkdir(lock, { mode: 0o700 })
    cleanups.push(() => rm(lock, { recursive: true, force: true }))
    const work = await mkdtemp(join(tmpdir(), 'rokuban-common-paths-work-'))
    cleanups.push(() => rm(work, { recursive: true, force: true, maxRetries: 4 }))
    const commit = await command('git', ['rev-parse', 'HEAD'], { cwd: root })
    assert.equal(await command('git', ['status', '--porcelain', '--untracked-files=no'], { cwd: root }), '',
      'use a clean, committed source tree (the app build is from git archive HEAD)')
    const chrome = await describeChrome(resolve(values.chrome), undefined, true)
    const env = await launchEnvironment({ root, work, out, commit, cleanups })
    const headless = Boolean(values.headless)
    if (values.profile) {
      const rounds = Number(values.profile)
      assert.ok(Number.isSafeInteger(rounds) && rounds >= 1, 'invalid --profile')
      // 測定と同じく、サーバーと DB を温めてから記録する。
      await withChrome(chrome, work, headless, async (page) => {
        await emulate(page, 'desktop')
        await open(page, await trackAPI(page), env.origin, SCREENS[0])
      })
      const { summary, failures, report } = await profileScreens({ chrome, headless, work, origin: env.origin, rounds })
      await writeFile(join(out, 'profile.json'), JSON.stringify({ commit, chrome: chrome.version, rounds, summary, failures }, null, 2) + '\n')
      await writeFile(join(out, 'profile.md'), report)
      console.log(report)
      if (failures.length) console.log(`profile failures: ${failures.length} of ${2 * rounds} rounds`)
      if (process.env.GITHUB_STEP_SUMMARY) {
        const { appendFile } = await import('node:fs/promises')
        await appendFile(process.env.GITHUB_STEP_SUMMARY, report)
      }
      return
    }
    if (values.base) {
      const baseWork = await mkdtemp(join(tmpdir(), 'rokuban-common-paths-base-'))
      cleanups.push(() => rm(baseWork, { recursive: true, force: true, maxRetries: 4 }))
      const baseCommit = await command('git', ['rev-parse', values.base + '^{commit}'], { cwd: root })
      const { binary } = await build(root, baseWork, baseCommit)
      const base = await env.startServer({ executable: binary })
      const { rows, failures } = await measureBrowser({ chrome, headless, work, samples,
        variants: [{ name: 'base', origin: base.origin }, { name: 'change', origin: env.origin }] })
      const browser = summarizeBrowser(rows)
      const report = compareMarkdown(browser, { base: baseCommit, change: commit })
      await writeFile(join(out, 'compare.json'), JSON.stringify({ base: baseCommit, change: commit, chrome: chrome.version,
        cpu: cpus()[0]?.model, logicalCPUs: cpus().length, samples, browser, rows, failures }, null, 2) + '\n')
      await writeFile(join(out, 'compare.md'), report)
      console.log(report)
      if (failures.length) console.log(`browser failures: ${failures.length} of ${2 * samples * Object.keys(DEVICES).length} rounds`)
      if (process.env.GITHUB_STEP_SUMMARY) {
        const { appendFile } = await import('node:fs/promises')
        await appendFile(process.env.GITHUB_STEP_SUMMARY, report)
      }
      return
    }
    const { rows, apiURLs, failures } = await measureBrowser({ chrome, headless, work, samples,
      variants: [{ name: 'change', origin: env.origin }] })
    apiURLs.set('home', await collectHomeAPI({ chrome, headless, work, origin: env.origin }))
    const api = await measureAPI(env.origin, [...apiURLs].sort(([a], [b]) =>
      SCREENS.findIndex((s) => s.name === a) - SCREENS.findIndex((s) => s.name === b)), apiSamples)
    const browser = summarizeBrowser(rows)
    const report = markdown(browser, api)
    await writeFile(join(out, 'summary.json'), JSON.stringify({
      commit, chrome: chrome.version, cpu: cpus()[0]?.model, logicalCPUs: cpus().length, fixture: env.counts,
      samples, apiSamples, browser, api, rows, failures,
    }, null, 2) + '\n')
    await writeFile(join(out, 'report.md'), report)
    console.log(report)
    if (failures.length) console.log(`browser failures: ${failures.length} of ${samples * Object.keys(DEVICES).length} rounds`)
    if (process.env.GITHUB_STEP_SUMMARY) {
      const { appendFile } = await import('node:fs/promises')
      await appendFile(process.env.GITHUB_STEP_SUMMARY, report)
    }
  } catch (error) {
    fatal = String(error?.stack ?? error)
    console.error(fatal)
  } finally {
    while (cleanups.length) {
      try { await cleanups.pop()() } catch (error) { console.error(`cleanup: ${error.message}`) }
    }
  }
  if (fatal) process.exitCode = 1
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main()
