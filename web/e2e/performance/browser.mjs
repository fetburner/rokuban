import assert from 'node:assert/strict'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { performance } from 'node:perf_hooks'
import lighthouse, { desktopConfig } from 'lighthouse'
import puppeteer from 'puppeteer-core'
import { command } from './environment.mjs'
import { chromeTLSOptions } from './transport.mjs'
import { readTLSProgramSample } from './transport-protocol.mjs'
import { FIXTURE, RENDER_MARK, cases, diagnose, readSample, settings, validateRenderTiming } from './protocol.mjs'

const READY_TIMEOUT = 15_000
const heroImage = '[data-testid="home-hero-thumbnail-image"]'
const heroVideo = '[data-testid="home-hero-resume-video"]'
const heroAction = '[data-testid="home-primary-action"]'
const gridCell = '[data-testid="program-grid-cell"]'
const programRow = '[data-testid="program-row"]'
const recordingRow = 'main a[href^="/recordings/"][href$="/1"]'
const searchInput = 'input[aria-label="番組名・説明で検索"]'
export const titleMarker = '計測限定の見つけ方'

export async function describeChrome(executable, version, diagnostic) {
  const path = await realpath(executable)
  const binaryName = basename(path)
  const versionOutput = await command(path, ['--version'], { timeout: 10_000 })
  const actualVersion = versionOutput.match(/\b\d+\.\d+\.\d+\.\d+\b/)?.[0]
  assert.ok(actualVersion, `cannot determine Chrome version: ${versionOutput}`)
  if (version) assert.equal(actualVersion, version, 'Chrome version differs from pin')
  if (!diagnostic) {
    assert.match(binaryName, /^(chrome|Google Chrome( for Testing)?|google-chrome(-stable)?)$/i, 'use a full Google Chrome binary, not chrome-headless-shell')
    assert.match(versionOutput, /^Google Chrome( for Testing)? /i, 'use full Google Chrome')
  }
  return { path, version: actualVersion, versionOutput }
}

export async function withChrome(chrome, work, headless, fn, transport) {
  const profile = await mkdtemp(join(work, 'chrome-'))
  let browser
  try {
    browser = await puppeteer.launch({
      executablePath: chrome.path,
      headless,
      userDataDir: profile,
      defaultViewport: null,
      timeout: 20_000,
      protocolTimeout: 60_000,
      handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false,
      ...(transport ? { env: { ...transport.env, XDG_CACHE_HOME: join(profile, 'xdg-cache') } } : {}),
      args: ['--no-proxy-server', '--lang=ja-JP', ...(transport?.args ?? [])],
      dumpio: false,
    })
    const product = await browser.version()
    assert.ok(product.endsWith('/' + chrome.version), `unexpected running Chrome: ${product}`)
    const pages = await browser.pages()
    const page = pages[0] ?? await browser.newPage()
    await page.emulateTimezone('Asia/Tokyo')
    page.setDefaultTimeout(READY_TIMEOUT)
    page.setDefaultNavigationTimeout(READY_TIMEOUT)
    return await fn(page, { product })
  } finally {
    try {
      await browser?.close()
    } finally {
      await rm(profile, { recursive: true, force: true, maxRetries: 4 })
    }
  }
}

export const selectors = { heroImage, heroVideo, heroAction, gridCell, programRow, recordingRow }

// This callback is serialized into Chrome. Keep it independent of module scope.
export function surfaceReady(surface, selectors, fixture, marker, requireVideo) {
  function visible(element) {
    return element?.checkVisibility() && element.getBoundingClientRect().width > 0 &&
      element.getBoundingClientRect().height > 0
  }
  function imageReady(image, width, height) {
    return visible(image) && image.complete && image.naturalWidth === width && image.naturalHeight === height
  }
  if (surface === 'home') {
    const image = document.querySelector(selectors.heroImage)
    const video = document.querySelector(selectors.heroVideo)
    const action = document.querySelector(selectors.heroAction)
    // The hero offers the small version and the full image through srcset, and the browser picks one by display
    // width and DPR. With srcset, naturalWidth is density-corrected (it equals the sizes width), so it cannot be
    // compared with the fixture for the small version. Accept only the two URLs the hero can pick: the small
    // version (?size=small) loaded, or the full image (/thumbnail) loaded with the fixture's aspect ratio. A different
    // size (e.g. ?size=xsmall) is not ready. Without srcset (an older build), the full image must be that size.
    function heroImageReady(image) {
      if (!image?.srcset) return imageReady(image, fixture.videoWidth, fixture.videoHeight)
      if (!visible(image) || !image.complete || image.naturalWidth === 0) return false
      const chosen = new URL(image.currentSrc, location.href)
      if (chosen.search === '?size=small') return chosen.pathname.endsWith('/thumbnail')
      // The full image is requested with srcset's 1920w, so naturalWidth/naturalHeight are divided by the
      // density the browser derived from it, each rounded to an integer on its own (e.g. 412x232 for 1920x1080).
      // Check the aspect ratio with a 1% relative tolerance instead of the pixel size; one pixel of rounding on
      // the height alone is already ~1.8 pixels of width at 16:9.
      return chosen.search === '' && chosen.pathname.endsWith('/thumbnail') &&
        Math.abs(image.naturalWidth * fixture.videoHeight - image.naturalHeight * fixture.videoWidth) <=
          0.01 * image.naturalHeight * fixture.videoWidth
    }
    const heroReady = heroImageReady(image)
    return heroReady &&
      (!requireVideo || (video?.dataset.resumeState === 'ready' && video.videoWidth === fixture.videoWidth &&
      video.videoHeight === fixture.videoHeight)) && visible(action) && action.getAttribute('href') === '/recordings/1'
  }
  if (surface === 'recordings') {
    const images = [...document.querySelectorAll('main img[src*="/thumbnail"]')]
    const title = document.querySelector('main')?.textContent.includes(marker)
    // Rows offer both sizes through srcset and the browser picks one from the display width and DPR.
    // With srcset, naturalWidth is density-corrected (it equals the sizes width), so check the chosen URL;
    // environment.mjs checks the byte size of both URLs once.
    const rowImageReady = (image) => visible(image) && image.complete && image.naturalWidth > 0 &&
      /[?&]size=x?small(&|$)/.test(image.currentSrc)
    return title && images.some((image) => image.srcset ? rowImageReady(image)
      : imageReady(image, fixture.smallWidth, fixture.smallHeight)) &&
      visible(document.querySelector(selectors.recordingRow))
  }
  if (surface === 'programs-grid') {
    const cells = [...document.querySelectorAll(selectors.gridCell)]
    return cells.length > 1 && cells.some((cell) => cell.textContent.includes('雲の向こうへ') && visible(cell)) &&
      !document.querySelector(selectors.programRow)
  }
  const rows = [...document.querySelectorAll(selectors.programRow)]
  return rows.length > 1 && rows.some((row) => row.textContent.includes('雲の向こうへ') && visible(row)) &&
    !document.querySelector(selectors.gridCell)
}

// Runs inside the measured page. It issues no requests and does not wait during trace
// collection, but until content is ready (or 15 s have passed) it does main-thread work: a
// MutationObserver, a 125 ms re-check, and layout reads (checkVisibility / getBoundingClientRect).
// Its effect on TBT/LCP is unverified; it detaches when content is ready or after 15 s.
function observeReadiness(check, args, expectedURL, mark) {
  if (location.href !== expectedURL || window.top !== window) return
  let scheduled = false
  let done = false
  const deadline = performance.now() + 15_000
  const stop = () => {
    done = true
    observer.disconnect()
    document.removeEventListener('load', schedule, true)
    window.removeEventListener('resize', schedule)
    clearInterval(fallback)
  }
  const tryRead = () => {
    scheduled = false
    if (done) return
    if (check(...args)) {
      const [surface, selectors] = args
      const image = document.querySelector(surface === 'home' ? selectors.heroImage : 'main img[src*="/thumbnail"]')
      const snapshot = {
        surface,
        viewport: { width: innerWidth, height: innerHeight },
        gridCells: document.querySelectorAll(selectors.gridCell).length,
        programRows: document.querySelectorAll(selectors.programRow).length,
        image: image ? { width: image.naturalWidth, height: image.naturalHeight } : null,
      }
      // Put the small snapshot in the mark name: it survives trace serialization
      // and responsive DOM changes when Lighthouse removes its emulation.
      performance.mark(mark + ':' + JSON.stringify(snapshot))
      stop()
    } else if (performance.now() > deadline) stop()
  }
  function schedule() {
    if (done || scheduled) return
    scheduled = true
    requestAnimationFrame(tryRead)
  }
  const observer = new MutationObserver(schedule)
  observer.observe(document, { childList: true, subtree: true, attributes: true })
  document.addEventListener('load', schedule, true)
  window.addEventListener('resize', schedule)
  // A layout-only change can make already-mounted virtual grid cells visible.
  const fallback = setInterval(schedule, 125)
  schedule()
}

async function verifySurface(page, condition) {
  await page.waitForFunction(surfaceReady, { timeout: READY_TIMEOUT },
    condition.surface, selectors, FIXTURE, titleMarker, true)
  return await page.evaluate((surface, selectors) => {
    const count = (selector) => document.querySelectorAll(selector).length
    const image = document.querySelector(surface === 'home' ? selectors.heroImage : 'main img[src*="/thumbnail"]')
    const video = document.querySelector(selectors.heroVideo)
    return {
      surface, title: document.title, url: location.href,
      gridCells: count(selectors.gridCell), programRows: count(selectors.programRow),
      image: image ? { src: image.currentSrc, width: image.naturalWidth, height: image.naturalHeight } : null,
      video: video ? { src: video.currentSrc, width: video.videoWidth, height: video.videoHeight, time: video.currentTime } : null,
    }
  }, condition.surface, { heroImage, heroVideo, gridCell, programRow })
}

// fixture は既定でこの木の FIXTURE を使う。分岐点と比べるときは、分岐点の木が作った fixture の値を渡す。
export async function measureSample({ env, chrome, headless, work, out, condition, iteration, fixture = FIXTURE,
  throttlingMethod = 'simulate' }) {
  const id = `${condition.device}-${condition.surface}-${String(iteration).padStart(2, '0')}`
  const result = { ...condition, iteration }
  try {
    await withChrome(chrome, work, headless, async (page, { product }) => {
      const pageErrors = []
      page.on('pageerror', (error) => pageErrors.push(error.message))
      const url = env.origin + condition.path
      const args = JSON.stringify([condition.surface, selectors, fixture, titleMarker, false])
      await page.evaluateOnNewDocument(`(${observeReadiness})(${surfaceReady}, ${args}, ${JSON.stringify(url)}, ${JSON.stringify(RENDER_MARK)})`)
      const flags = { output: ['html', 'json'], logLevel: 'error', ...settings(condition.device, throttlingMethod) }
      const lh = await lighthouse(url, flags, condition.device === 'desktop' ? desktopConfig : undefined, page)
      assert.ok(lh && Array.isArray(lh.report) && lh.report.length === 2, 'Lighthouse returned no HTML/JSON')
      for (const [ext, report] of [['html', lh.report[0]], ['json', lh.report[1]]]) {
        const filename = `${id}.${ext}`
        await writeFile(join(out, filename), report)
        result[ext] = filename
      }
      result.diagnosis = diagnose(lh.lhr, lh.artifacts?.Trace?.traceEvents)
      const metrics = readSample(lh.lhr, condition, { url, scriptURL: env.bundle.scriptURL, chromeVersion: chrome.version,
        throttlingMethod })
      const { observedNavigationStartTs, observedTraceEndTs } = lh.lhr.audits?.metrics?.details?.items?.[0] ?? {}
      const prefix = RENDER_MARK + ':'
      const marks = (lh.artifacts?.Trace?.traceEvents ?? []).filter(({ name, cat }) =>
        name.startsWith(prefix) && cat?.includes('blink.user_timing'))
      result.renderTrace = { observedNavigationStartTs, observedTraceEndTs, markTimestamps: marks.map(({ ts }) => ts) }
      const mark = validateRenderTiming(marks, observedNavigationStartTs, observedTraceEndTs)
      result.renderTrace.readyMs = (mark.ts - observedNavigationStartTs) / 1000
      result.render = JSON.parse(mark.name.slice(prefix.length))
      assert.equal(result.render.surface, condition.surface, 'unexpected rendered surface in Lighthouse trace')
      assert.deepEqual(pageErrors, [], 'browser page errors')
      const expectedAPI = {
        home: '/api/recordings/continue-watching',
        'programs-list': '/api/sites/default/programs',
        'programs-grid': '/api/sites/default/programs',
        recordings: '/api/recordings',
      }[condition.surface]
      assert.ok(lh.lhr.audits['network-requests'].details.items.some(
        ({ url: request, statusCode }) => statusCode === 200 && request.split('?')[0] === env.origin + expectedAPI),
      `Lighthouse sample did not exercise ${expectedAPI}`)
      result.sample = { ...metrics, readyMs: result.renderTrace.readyMs, product }
    })
  } catch (error) {
    result.error = String(error?.stack ?? error)
  }
  return result
}

async function spa(page, selector, expectedURL, readiness) {
  const sentinel = await page.evaluate(() => {
    globalThis.rokubanPerfDocument = String(Math.random())
    return globalThis.rokubanPerfDocument
  })
  const start = performance.now()
  await page.click(selector)
  await page.waitForFunction((url) => location.href === url, {}, expectedURL)
  await readiness()
  assert.equal(await page.evaluate(() => globalThis.rokubanPerfDocument), sentinel, 'SPA transition reloaded the document')
  return performance.now() - start
}

export async function checkInteractions({ env, chrome, headless, work, out }) {
  const evidence = { mode: 'unthrottled browser; not a Lighthouse score', checks: [] }
  await withChrome(chrome, work, headless, async (page) => {
    await page.setViewport(settings('desktop').screenEmulation)
    const errors = []
    const cdp = await page.createCDPSession()
    await cdp.send('Network.enable')
    page.on('pageerror', (error) => errors.push(error.message))
    const desktop = (surface) => cases.find((test) => test.surface === surface && test.device === 'desktop')
    const url = (surface) => env.origin + desktop(surface).path
    const enter = async (surface) => {
      await page.goto(url(surface), { waitUntil: 'domcontentloaded' })
      await verifySurface(page, desktop(surface))
    }
    await enter('home')
    const initialHero = await verifySurface(page, desktop('home'))
    const revisitStarted = performance.now()
    await page.reload({ waitUntil: 'domcontentloaded' })
    await verifySurface(page, desktop('home'))
    evidence.revisitHomeMs = performance.now() - revisitStarted
    evidence.initialHero = initialHero

    evidence.spaHomeToPlaybackMs = await spa(page, heroAction, env.origin + '/recordings/1', () =>
      page.waitForFunction(() => [...document.querySelectorAll('main video')].some(
        (video) => video.readyState >= 1 && video.videoWidth === 1920 && !video.error)))
    evidence.checks.push('home hero and playback link to real encoded video')

    await enter('programs-list')
    const accordion = `${programRow} button[aria-expanded]`
    await page.focus(accordion)
    await page.keyboard.press('Enter')
    await page.waitForFunction((selector) => document.querySelector(selector)?.getAttribute('aria-expanded') === 'true', {}, accordion)
    evidence.checks.push('program list selection via keyboard')

    await enter('programs-grid')
    await page.focus(gridCell)
    const getFocus = () => document.activeElement?.getAttribute('data-program-id')
    const before = await page.evaluate(getFocus)
    assert.ok(before, 'grid cell is not focused')
    await page.keyboard.press('ArrowRight')
    await page.waitForFunction((id) => {
      const next = document.activeElement?.getAttribute('data-program-id')
      return next && next !== id
    }, {}, before)
    await page.keyboard.press('Enter')
    await page.waitForSelector('[role="dialog"]', { visible: true })
    await page.keyboard.press('Escape')
    await page.waitForSelector('[role="dialog"]', { hidden: true })
    evidence.checks.push('program grid arrow movement and selection dialog')

    await enter('recordings')
    const rows = 'main a[href^="/recordings/"]'
    const beforeScroll = await page.$$eval(rows, (links) => [...new Set(links.map((link) => link.pathname))])
    const nextPage = page.waitForResponse((response) => {
      const url = new URL(response.url())
      return url.origin === env.origin && url.pathname === '/api/recordings' &&
        url.searchParams.has('before') && url.searchParams.has('beforeId') && response.status() === 200
    }, { timeout: READY_TIMEOUT })
    // The list sentinel is after the final recording, not the final row itself.
    const scroll = await page.$$eval(rows, (links) => {
      let target = links.at(-1).parentElement
      while (target && (!/^(?:auto|scroll)$/.test(getComputedStyle(target).overflowY) ||
          target.scrollHeight <= target.clientHeight)) target = target.parentElement
      target ??= document.scrollingElement
      const before = target.scrollTop
      target.scrollTop = target.scrollHeight
      return { before, after: target.scrollTop }
    })
    const response = await nextPage
    assert.ok(scroll.after > scroll.before, 'recording viewport did not scroll')
    const added = (await response.json()).map(({ id }) => `/recordings/${id}`).filter((path) => !beforeScroll.includes(path))
    assert.ok(added.length, 'recording cursor returned no new rows')
    await page.waitForFunction((paths, selector) => [...document.querySelectorAll(selector)].some(
      (link) => paths.includes(link.pathname)), {}, added, rows)
    await page.focus(searchInput)
    await page.type(searchInput, titleMarker)
    await page.keyboard.press('Enter')
    await page.waitForFunction((marker, selector) =>
      new Set([...document.querySelectorAll(selector)].map((link) => link.href)).size === 1 &&
        document.querySelector('main')?.textContent.includes(marker), {}, titleMarker, rows)
    evidence.checks.push('recordings pagination from scrolling and unique search')

    const event = new Promise((resolve) => cdp.on('Network.eventSourceMessageReceived', (data) => {
      if (data.eventName === 'recordings') resolve(data.eventName)
    }))
    await env.changeRecording()
    const timeout = AbortSignal.timeout(8_000)
    evidence.sseEvent = await Promise.race([event, new Promise((_, reject) =>
      timeout.addEventListener('abort', () => reject(new Error('recordings SSE event not delivered')), { once: true }))])
    await page.waitForFunction(() => document.querySelector('main')?.textContent.includes('ＳＳＥ更新済み'), { timeout: 8_000 })
    evidence.checks.push('real PostgreSQL notification, SSE delivery and UI re-render without reload')
    assert.deepEqual(errors, [], 'interaction browser page errors')
    const path = join(out, 'interactions.png')
    await page.screenshot({ path })
    evidence.screenshot = 'interactions.png'
  })
  return evidence
}

export async function preflightChrome(chrome, headless, work, transport) {
  return withChrome(chrome, work, headless, async (page, running) => ({
    ...running,
    media: await page.evaluate(() => ({ h264: document.createElement('video').canPlayType('video/mp4; codecs="avc1.42E01E"') })),
  }), transport)
}

const tlsViewport = { width: 412, height: 823, deviceScaleFactor: 1.75, isMobile: true, hasTouch: true }
const tlsLink = { offline: false, latency: 150, downloadThroughput: 204800, uploadThroughput: 96000 }
export const TLS_MOBILE_SETTINGS = { viewport: tlsViewport, link: tlsLink, cpuSlowdown: 4 }

function startProgramControlObserver(documentURL) {
  if (window.top !== window || location.href !== documentURL) return
  const selector = 'li[data-site][data-program-id] [data-testid="program-row"] button[aria-expanded]'
  let previous
  const until = performance.now() + 15_000
  function scan() {
    if (performance.now() > until) return
    const visible = []
    for (const button of document.querySelectorAll(selector)) {
      const rect = button.getBoundingClientRect()
      const left = Math.max(0, rect.left), right = Math.min(innerWidth, rect.right)
      const top = Math.max(0, rect.top), bottom = Math.min(innerHeight, rect.bottom)
      if ((right - left) < 4 || (bottom - top) < 4 || !button.checkVisibility() || button.disabled || button.tabIndex < 0) continue
      if (!button.contains(document.elementFromPoint((left + right) / 2, (top + bottom) / 2))) continue
      const row = button.closest('li[data-site][data-program-id]')
      visible.push({ id: row.dataset.site + ':' + row.dataset.programId, text: button.textContent.trim() })
    }
    const identity = JSON.stringify(visible.map(p => p.id))
    const t = performance.now()
    if (previous?.identity === identity && visible.length > 1 && visible.some(x => x.text.includes('雲の向こうへ'))) {
      window.__tlsProgramsReady = { firstFrameMs: previous.t, readyMs: t, visible }
      return
    }
    previous = { identity, t }
    requestAnimationFrame(scan)
  }
  requestAnimationFrame(scan)
}

export async function checkUntrustedChrome(chrome, work, headless, proxy) {
  return withChrome(chrome, work, headless, async (page) => {
    await assert.rejects(() => page.goto(proxy.origin + '/readyz'), /ERR_CERT_AUTHORITY_INVALID/,
      'isolated Chrome without the fixture leaf must reject it')
    return true
  }, chromeTLSOptions(proxy.untrustedHome, 'h2'))
}

export async function measureTLSPrograms({ proxy, protocol, chrome, work, headless, env, iteration }) {
  const result = { protocol, iteration }
  try {
    await withChrome(chrome, work, headless, async (page, running) => {
      const cdp = await page.createCDPSession()
      const requests = new Map()
      const errors = []
      result.browser = running.product
      result.requests = []
      const documentURL = proxy.origin + '/programs?view=list'
      page.on('pageerror', (error) => errors.push(error.message))
      await page.setViewport(tlsViewport)
      await page.evaluateOnNewDocument(startProgramControlObserver, documentURL)
      cdp.on('Network.requestWillBeSent', ({ request, requestId, timestamp, type }) => {
        if (!request.url.startsWith(proxy.origin + '/')) return
        requests.set(requestId, { url: request.url, type, issue: timestamp, priority: request.initialPriority })
      })
      cdp.on('Network.responseReceived', ({ response, requestId }) => {
        const item = requests.get(requestId)
        if (item) Object.assign(item, { status: response.status, protocol: response.protocol,
          connectionId: response.connectionId, tls: response.securityDetails?.protocol, timing: response.timing,
          fromDiskCache: response.fromDiskCache, fromServiceWorker: response.fromServiceWorker })
      })
      cdp.on('Network.loadingFailed', ({ requestId, errorText }) => {
        const item = requests.get(requestId)
        if (item) item.failure = errorText
      })
      cdp.on('Network.loadingFinished', ({ requestId, timestamp, encodedDataLength }) => {
        const item = requests.get(requestId)
        if (item) Object.assign(item, { end: timestamp, encodedDataLength })
      })
      try {
        await cdp.send('Network.enable')
        await cdp.send('Network.setCacheDisabled', { cacheDisabled: true })
        await cdp.send('Network.emulateNetworkConditions', tlsLink)
        await cdp.send('Emulation.setCPUThrottlingRate', { rate: TLS_MOBILE_SETTINGS.cpuSlowdown })
        await page.goto(documentURL, { waitUntil: 'domcontentloaded' })
        await page.waitForFunction(() => window.__tlsProgramsReady !== undefined)
        const snapshot = await page.evaluate(() => ({
          ready: window.__tlsProgramsReady,
          navigation: performance.getEntriesByType('navigation')[0]?.toJSON(),
          resources: performance.getEntriesByType('resource').map(x => x.toJSON()),
        }))
        result.requests = [...requests.values()]
        result.render = snapshot.ready
        const entry = proxy.origin + new URL(env.bundle.scriptURL).pathname
        Object.assign(result, readTLSProgramSample(snapshot, result.requests, { documentURL, entry, protocol }))

        const first = 'li[data-site][data-program-id] [data-testid="program-row"] button[aria-expanded]'
        await page.focus(first)
        await page.keyboard.press('Enter')
        await page.waitForFunction((selector) => document.querySelector(selector)?.getAttribute('aria-expanded') === 'true', {}, first)
        assert.deepEqual(errors, [], 'transport sample page errors')
        result.keyboard = true
      } finally {
        if (!result.requests.length) result.requests = [...requests.values()]
        await cdp.detach().catch(() => {})
      }
    }, chromeTLSOptions(proxy.home, protocol))
  } catch (error) {
    result.error = String(error?.stack ?? error)
  }
  return result
}
