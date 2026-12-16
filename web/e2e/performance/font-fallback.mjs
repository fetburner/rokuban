// webfont（Geist と Noto Sans JP）の取得が遅れたときの CLS を、モバイルの録画一覧（/recordings）で測る。
// フォールバックの計量合わせ（docs/frontend/stack.md「サイズへの影響（実測）」）の採否を決めるための計測で、
// 合否は付けない。woff2 の応答を判定側で遅らせ、layout-shift の sources とフォントの到着時刻を記録する。
// フォールバックの和文書体は OS ごとに違うので、計量合わせを測るにはその書体がある OS（macOS のヒラギノ）で回す。
//
//   cd web && pnpm build
//   node e2e/performance/font-fallback.mjs --probe
//   node e2e/performance/font-fallback.mjs --dist base=/tmp/dist-base --dist change=dist --out /tmp/font.json
//
// --probe は --dist の版ごとに、このホストにある書体の有無と計量を出すだけで、ページの計測はしない。
// API は web/e2e/design-fixtures.mjs の応答。ほかの性能測定と同時に回さないよう run.mjs と同じロックを取る。
import assert from 'node:assert/strict'
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { cpus, platform, release, tmpdir } from 'node:os'
import { extname, join, normalize, resolve, sep } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { gzipSync } from 'node:zlib'
import { chromium } from 'playwright'

import { FIXED_NOW, apiHandler } from '../design-fixtures.mjs'
import { fontsSettled, installApiStubs } from '../lib.mjs'

const MOBILE = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true }
const THROTTLES = {
  none: null,
  mobile: { link: { latency: 150, downloadThroughput: 204_800, uploadThroughput: 96_000 }, cpu: 4 },
}
const FONT_DELAY_MS = 3000
const DELAYS = {
  none: () => false,
  noto: (url) => url.includes('noto-sans-jp'),
  all: () => true,
}
// フォントの到着からこの時間内のシフトを、フォント由来とみなす。
const FONT_SHIFT_WINDOW_MS = 300
const CANDIDATES = [
  'Noto Sans JP Variable', 'Geist Variable', 'Hiragino Kaku Gothic ProN', 'Hiragino Sans',
  'Yu Gothic Medium', 'Yu Gothic', 'Meiryo', 'Helvetica Neue', 'Helvetica', 'Arial', 'Geist Fallback',
]
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json',
}

/** startStatic は dist を配る。SPA の経路は index.html を返し、文字の資源は gzip で返す（Go 配信と同じ）。 */
async function startStatic(dist) {
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost')
    let file = normalize(join(dist, decodeURIComponent(url.pathname)))
    if ((file !== dist && !file.startsWith(dist + sep)) || !existsSync(file) || statSync(file).isDirectory()) file = join(dist, 'index.html')
    const type = TYPES[extname(file)] ?? 'application/octet-stream'
    const headers = { 'Content-Type': type, 'Cache-Control': 'no-store' }
    if (/^(text|application\/(json|manifest))|svg/.test(type)) {
      res.writeHead(200, { ...headers, 'Content-Encoding': 'gzip' })
      res.end(gzipSync(readFileSync(file)))
      return
    }
    res.writeHead(200, headers)
    createReadStream(file).pipe(res)
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  return { origin: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) }
}

// このコールバックはブラウザに直列化して渡す。モジュールの束縛を参照しない。
// page.clock は performance.now と performance.getEntries* も差し替えるので、時刻は
// PerformanceObserver の項目とイベントの timeStamp（どちらもブラウザ側の時計）だけで取る。
function instrument() {
  const state = (window.__font = { shifts: [], fontsDone: [], fontArrivals: [], fcp: undefined, lcp: undefined })
  new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) if (entry.name === 'first-contentful-paint') state.fcp = entry.startTime
  }).observe({ type: 'paint', buffered: true })
  new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) state.lcp = entry.startTime
  }).observe({ type: 'largest-contentful-paint', buffered: true })
  const describe = (node) => {
    const element = node?.nodeType === 1 ? node : node?.parentElement
    if (!element) return null
    const cls = typeof element.className === 'string' ? element.className.split(/\s+/).slice(0, 2).join('.') : ''
    const owner = element.closest('[data-testid]')?.dataset.testid
    return `${element.tagName}${cls ? '.' + cls : ''}@${owner ?? '-'}`
  }
  new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      if (entry.hadRecentInput) continue
      state.shifts.push({ t: entry.startTime, value: entry.value, sources: entry.sources.map((s) => ({
        node: describe(s.node),
        from: [s.previousRect.x, s.previousRect.y, s.previousRect.width, s.previousRect.height].map(Math.round),
        to: [s.currentRect.x, s.currentRect.y, s.currentRect.width, s.currentRect.height].map(Math.round),
      })) })
    }
  }).observe({ type: 'layout-shift', buffered: true })
  new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      if (entry.name.endsWith('.woff2')) state.fontArrivals.push({ t: entry.responseEnd, file: entry.name.split('/').pop() })
    }
  }).observe({ type: 'resource', buffered: true })
  document.fonts.addEventListener('loadingdone', (event) => {
    state.fontsDone.push({ t: event.timeStamp, families: [...new Set(event.fontfaces.map((f) => f.family))] })
  })
}

function sessionCLS(shifts) {
  let best = 0
  let sum = 0
  let first = 0
  let last = -Infinity
  for (const { t, value } of shifts) {
    if (t - last > 1000 || t - first > 5000) {
      sum = 0
      first = t
    }
    sum += value
    last = t
    best = Math.max(best, sum)
  }
  return best
}

async function measure(browser, origin, throttleName, delayName) {
  const throttle = THROTTLES[throttleName]
  const delayed = DELAYS[delayName]
  const context = await browser.newContext({ ...MOBILE, locale: 'ja-JP', timezoneId: 'Asia/Tokyo' })
  try {
    await context.addInitScript(instrument)
    const page = await context.newPage()
    const errors = []
    page.on('pageerror', (error) => errors.push(error.message))
    await page.clock.setFixedTime(FIXED_NOW)
    await installApiStubs(page, apiHandler())
    let fontRequests = 0
    let notoRequests = 0
    let fontsPending = 0
    await page.route('**/*.woff2', async (route) => {
      fontRequests++
      if (route.request().url().includes('noto-sans-jp')) notoRequests++
      fontsPending++
      try {
        if (delayed(route.request().url())) await wait(FONT_DELAY_MS)
        await route.continue()
      } finally {
        fontsPending--
      }
    })
    if (throttle) {
      const cdp = await context.newCDPSession(page)
      await cdp.send('Network.enable')
      await cdp.send('Network.emulateNetworkConditions', { offline: false, ...throttle.link })
      await cdp.send('Emulation.setCPUThrottlingRate', { rate: throttle.cpu })
    }
    await page.goto(`${origin}/recordings`, { waitUntil: 'load' })
    // 一覧の行が出て、Noto の woff2 の要求が出て、保留したフォントがすべて返り、文書のフォントが揃ってから 1.5 秒見る。
    // 和文の CSS は最初のデータの描画の後に読むので、Geist が先に届いても Noto の要求はまだ出ていない。
    // 要求が出る前に抜けると、Noto の到着が観測の窓の外に出る。
    await page.locator('[data-testid="recording-row-metadata"]').first().waitFor({ timeout: 60_000 })
    const deadline = Date.now() + 60_000
    while (fontsPending > 0 || notoRequests === 0) {
      assert.ok(Date.now() < deadline, `fonts did not settle (noto requests=${notoRequests}, pending=${fontsPending})`)
      await wait(100)
    }
    // Noto の面が document.fonts に入り、使う字の読み込みが終わるまで待つ。回線を絞ると 15 秒の既定では足りない。
    await fontsSettled(page, 60_000)
    // 面の読み込みの間に増えた要求が、保留した遅延を終えるのを待つ。
    while (fontsPending > 0) {
      assert.ok(Date.now() < deadline, `fonts did not settle (pending=${fontsPending})`)
      await wait(100)
    }
    await page.evaluate(() => document.fonts.ready)
    await wait(1500)
    const data = await page.evaluate(() => ({
      ...window.__font,
      rows: document.querySelectorAll('[data-testid="recording-row-metadata"]').length,
    }))
    assert.deepEqual(errors, [], 'page errors')
    assert.ok(data.rows > 0, 'no recording rows')
    const fontShift = (shift) => data.fontArrivals.some((f) => shift.t >= f.t && shift.t - f.t <= FONT_SHIFT_WINDOW_MS)
    return {
      cls: sessionCLS(data.shifts),
      fontShiftSum: data.shifts.filter(fontShift).reduce((n, s) => n + s.value, 0),
      otherShiftSum: data.shifts.filter((s) => !fontShift(s)).reduce((n, s) => n + s.value, 0),
      fcp: data.fcp,
      lcp: data.lcp,
      fontRequests,
      shifts: data.shifts.map((s) => ({ ...s, font: fontShift(s) })),
      fontsDone: data.fontsDone,
      fontArrivals: data.fontArrivals,
    }
  } finally {
    await context.close()
  }
}

/** probe はこのホストの書体の有無と計量（縦は canvas、幅は DOM の実測）を返す。 */
async function probe(browser, origin) {
  const context = await browser.newContext({ locale: 'ja-JP' })
  try {
    const page = await context.newPage()
    await page.clock.setFixedTime(FIXED_NOW)
    await installApiStubs(page, apiHandler())
    await page.goto(`${origin}/recordings`, { waitUntil: 'load' })
    return await page.evaluate(async (candidates) => {
      const samples = {
        cjk: 'あいうえお漢字仮名録画一覧番組放送局',
        latin: 'The quick brown fox jumps over 0123456789',
        digits: '2026/12/16 21:00〜21:30 1:23:45 3.2 GB',
        punct: '「」（）・、。〜：！？',
        mixed: '第1話 「海辺の便り」 NHK総合 21:00〜21:30',
      }
      await Promise.all([400, 500, 600, 700].flatMap((weight) => [
        document.fonts.load(`${weight} 100px "Noto Sans JP Variable"`, Object.values(samples).join('')),
        document.fonts.load(`${weight} 100px "Geist Variable"`, samples.latin + samples.digits),
      ]))
      // 幅は DOM で測る。html の tabular-nums を継いだ、画面と同じ数字の幅になる。
      const span = document.createElement('span')
      span.style.cssText = 'position:absolute;top:0;left:0;white-space:pre;font-size:100px;line-height:normal'
      document.body.append(span)
      const width = (family, text, weight = 400) => {
        span.style.fontFamily = family
        span.style.fontWeight = String(weight)
        span.textContent = text
        return Math.round(span.getBoundingClientRect().width)
      }
      const ctx = document.createElement('canvas').getContext('2d')
      const vertical = (family, text) => {
        ctx.font = `100px ${family}`
        const m = ctx.measureText(text)
        return { ascent: m.fontBoundingBoxAscent, descent: m.fontBoundingBoxDescent }
      }
      const result = {}
      for (const family of candidates) {
        const quoted = `"${family}"`
        const text = Object.values(samples).join('')
        const available = ['monospace', 'serif'].some((generic) =>
          width(`${quoted}, ${generic}`, text) !== width(generic, text))
        result[family] = {
          available,
          cjkBox: vertical(quoted, '漢'),
          latinBox: vertical(quoted, 'H'),
          widths: Object.fromEntries(Object.entries(samples).map(([k, v]) => [k, width(quoted, v)])),
          weights: Object.fromEntries([500, 600, 700].map((weight) =>
            [weight, { latin: width(quoted, samples.latin, weight), digits: width(quoted, samples.digits, weight) }])),
          lineHeight: (() => { span.style.fontFamily = quoted; span.textContent = 'Hg'; return span.getBoundingClientRect().height })(),
        }
      }
      // 画面の font-family（--font-sans）で混ぜ書きを測る。版ごとの差し替え前の見た目の比較に使う。
      const stack = getComputedStyle(document.documentElement).getPropertyValue('--font-sans')
      result['--font-sans'] = { stack, widths: Object.fromEntries(Object.entries(samples).map(([k, v]) => [k, width(stack, v)])) }
      span.remove()
      return result
    }, CANDIDATES)
  } finally {
    await context.close()
  }
}

const median = (values) => {
  const sorted = values.filter((v) => v !== undefined).sort((a, b) => a - b)
  if (!sorted.length) return undefined
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
}

async function main() {
  const { values } = parseArgs({ options: {
    dist: { type: 'string', multiple: true },
    throttle: { type: 'string', multiple: true },
    delay: { type: 'string', multiple: true },
    samples: { type: 'string', default: '5' },
    channel: { type: 'string', default: 'chrome' },
    chrome: { type: 'string' },
    probe: { type: 'boolean', default: false },
    out: { type: 'string' },
  } })
  const samples = Number(values.samples)
  assert.ok(Number.isSafeInteger(samples) && samples > 0, 'invalid --samples')
  const throttles = values.throttle ?? Object.keys(THROTTLES)
  const delays = values.delay ?? Object.keys(DELAYS)
  for (const name of throttles) assert.ok(name in THROTTLES, `unknown --throttle ${name}`)
  for (const name of delays) assert.ok(name in DELAYS, `unknown --delay ${name}`)
  const variants = (values.dist ?? ['base=dist']).map((spec) => {
    const [, name, dist] = /^([^=]+)=(.+)$/.exec(spec) ?? []
    assert.ok(name, `--dist expects name=path, got ${spec}`)
    return { name, dist: resolve(dist) }
  })

  const lock = join(tmpdir(), 'rokuban-lighthouse-exclusive')
  await mkdir(lock, { mode: 0o700 })
  const servers = []
  let browser
  try {
    await writeFile(join(lock, 'pid'), `${process.pid}\n`)
    for (const variant of variants) {
      variant.server = await startStatic(variant.dist)
      servers.push(variant.server)
    }
    browser = await chromium.launch(values.chrome
      ? { executablePath: values.chrome, headless: true }
      : { channel: values.channel, headless: true })
    const meta = {
      startedAt: new Date().toISOString(), browser: browser.version(), os: `${platform()} ${release()}`,
      cpu: cpus()[0]?.model, fontDelayMs: FONT_DELAY_MS, fontShiftWindowMs: FONT_SHIFT_WINDOW_MS,
      throttles: THROTTLES, viewport: MOBILE,
    }
    if (values.probe) {
      const metrics = {}
      for (const variant of variants) metrics[variant.name] = await probe(browser, variant.server.origin)
      console.log(JSON.stringify({ meta, metrics }, null, 1))
      if (values.out) await writeFile(resolve(values.out), JSON.stringify({ meta, metrics }, null, 1) + '\n')
      return
    }
    const results = []
    for (let iteration = 1; iteration <= samples; iteration++) {
      for (const throttle of throttles) {
        for (const delay of delays) {
          // 周回ごとに版の順番を回し、版の違いと時間帯の揺れを混ぜない。
          for (let i = 0; i < variants.length; i++) {
            const variant = variants[(i + iteration - 1) % variants.length]
            const metrics = await measure(browser, variant.server.origin, throttle, delay)
            results.push({ variant: variant.name, throttle, delay, iteration, metrics })
            console.error(`${iteration}/${samples} ${throttle}/${delay}/${variant.name}: cls=${metrics.cls.toFixed(4)} font=${metrics.fontShiftSum.toFixed(4)} fcp=${Math.round(metrics.fcp)}`)
          }
        }
      }
    }
    const groups = Map.groupBy(results, (r) => `${r.throttle}/${r.delay}/${r.variant}`)
    console.log(['condition', 'n', 'cls', 'clsAll', 'fontShift', 'otherShift', 'fcp', 'lcp'].join('\t'))
    for (const [key, group] of [...groups].sort(([a], [b]) => a.localeCompare(b))) {
      const m = (k) => median(group.map((r) => r.metrics[k]))
      console.log([key, group.length, m('cls').toFixed(4), group.map((r) => r.metrics.cls.toFixed(4)).join(','),
        m('fontShiftSum').toFixed(4), m('otherShiftSum').toFixed(4), Math.round(m('fcp')), Math.round(m('lcp'))].join('\t'))
    }
    // 最初の周回の各条件について、フォントの読み込み完了と、大きい順に 3 件のシフトの時刻と出どころを出す。
    for (const r of results.filter((x) => x.iteration === 1)) {
      const key = `${r.throttle}/${r.delay}/${r.variant}`
      console.log(`fonts-done ${key}\t${JSON.stringify(r.metrics.fontsDone.map((f) => [Math.round(f.t), f.families]))}`)
      console.log(`font-arrivals ${key}\t${JSON.stringify(r.metrics.fontArrivals.map((f) => [Math.round(f.t), f.file]))}`)
      const top = [...r.metrics.shifts].sort((a, b) => b.value - a.value).slice(0, 3)
      for (const s of top) console.log(`shift ${key}\t${Math.round(s.t)}\t${s.value.toFixed(4)}\t${s.font ? 'font' : 'other'}\t${JSON.stringify(s.sources)}`)
    }
    if (values.out) await writeFile(resolve(values.out), JSON.stringify({ meta, results }, null, 1) + '\n')
  } finally {
    await browser?.close()
    await Promise.all(servers.map((server) => server.close()))
    await rm(lock, { recursive: true, force: true })
  }
}

await main()
