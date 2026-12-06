/** Temporary #2510 observer. Never enable it for the 5-run acceptance. */
import { writeFileSync } from 'node:fs'
import { performance } from 'node:perf_hooks'

const tracePath = process.env.E2E_LIVE_B1_TRACE_FILE
const wall = () => performance.timeOrigin + performance.now()
let relayActive = false
const requests = []
let ordinal = 0

export function addRelayTrace(res, mode, path, expectedBytes) {
  if (!relayActive || mode !== 'end') return null
  const item = { id: ++ordinal, at: wall(), mode, path, expectedBytes, bytesWritten: 0,
    drainWaits: 0, sentEnd: false, lifecycle: [] }
  requests.push(item)
  const event = (type) => item.lifecycle.push({
    at: wall(), type, bytesWritten: item.bytesWritten, status: res.statusCode,
    writableEnded: res.writableEnded, writableFinished: res.writableFinished,
  })
  res.once('finish', () => event('finish'))
  res.once('close', () => event('close'))
  return item
}

function observeDocument() {
  if (window.__rokubanB1Trace) throw new Error('B1 observer already installed')
  const listeners = new AbortController()
  const started = performance.timeOrigin + performance.now()
  const clock = () => performance.timeOrigin + performance.now()
  const media = new WeakMap()
  const events = []
  const samples = []
  let serial = 0
  const record = (list, value, capacity) => {
    if (list.length === capacity) list.shift()
    list.push({ at: clock(), ...value })
  }
  const ranges = (range) => Array.from({ length: range.length }, (_, i) => [range.start(i), range.end(i)])
  const n = (value) => Number.isFinite(value) ? value : String(value)
  const id = (v) => {
    if (!media.has(v)) media.set(v, ++serial)
    return media.get(v)
  }
  function mediaSnapshot(v = document.querySelector('video')) {
    if (!v) return null
    return {
      id: id(v), currentTime: n(v.currentTime), duration: n(v.duration), paused: v.paused, readyState: v.readyState,
      networkState: v.networkState, ended: v.ended, seeking: v.seeking, playbackRate: v.playbackRate,
      buffered: ranges(v.buffered), seekable: ranges(v.seekable), played: ranges(v.played), visibility: document.visibilityState,
      mediaError: v.error ? { code: v.error.code, message: v.error.message } : null,
      sourceKind: v.srcObject ? 'srcObject' : v.currentSrc?.split(':')[0] || null,
    }
  }
  window.__rokubanB1Trace = {
    sample: (label) => ({
      label, at: clock(), started,
      media: mediaSnapshot(),
      visibility: document.visibilityState,
      matchingLines: (document.body?.textContent ?? '').match(/(?:ライブ視聴でエラーが発生しました。|いま視聴できません[（(][^)）]*[)）]。?|録画サーバーの自宅側に接続できません。|再読み込み|先読み\d+秒)/g),
      events, samples,
    }),
    stop: () => {
      clearInterval(timer)
      listeners.abort()
      if (EventTarget.prototype.dispatchEvent === dispatch) EventTarget.prototype.dispatchEvent = original
      if (mse && mse.prototype.endOfStream === endOfStream) mse.prototype.endOfStream = end
      delete window.__rokubanB1Trace
    },
  }
  let stats = null, progress = null
  const timer = setInterval(() => record(samples, { video: mediaSnapshot(), stats, progress }, 2_000), 2_000)
  for (const name of ['play','playing','pause','waiting','stalled','loadedmetadata','loadeddata','canplay','ended','error','seeking','seeked','durationchange','emptied']) {
    document.addEventListener(name, (event) => {
      if (event.target instanceof HTMLVideoElement) {
        record(events, { kind: 'media', event: name, video: mediaSnapshot(event.target) }, 256)
      }
    }, { capture: true, passive: true, signal: listeners.signal })
  }
  document.addEventListener('visibilitychange', () => record(events, { kind: 'visibility', visibility: document.visibilityState }, 256), { passive: true, signal: listeners.signal })

  // Capture public player events, including before the synchronous completed handler destroys the media.
  const original = EventTarget.prototype.dispatchEvent
  const dispatch = function(event) {
    try {
      if (event instanceof CustomEvent && ['statechange', 'error', 'progress', 'stats', 'mark'].includes(event.type)
          && this.video instanceof HTMLVideoElement && event.detail) {
        const detail = event.detail
        if (event.type === 'stats') {
          stats = {
            videoFrames: detail.videoFrames, audioFrames: detail.audioFrames, convertingMs: detail.convertingMs,
            readingMs: detail.readingMs, waitingMs: detail.waitingMs, totalFps: detail.totalFps,
            errors: detail.errors, dropped: detail.dropped,
          }
        } else if (event.type === 'progress') {
          progress = { bytesRead: detail.bytesRead, totalBytes: detail.totalBytes }
        } else {
          record(events, {
            kind: 'player', event: event.type, state: detail.state, mark: detail.name,
            message: detail.error?.message, video: mediaSnapshot(this.video), stats, progress,
          }, 256)
        }
      }
    } catch {
      // Diagnostics cannot block or change the original dispatch.
    }
    return Reflect.apply(original, this, [event])
  }

  EventTarget.prototype.dispatchEvent = dispatch

  // Worker-owned MSE is not observed by this main-realm hook.
  const mse = typeof MediaSource === 'undefined' ? null : MediaSource
  const end = mse?.prototype.endOfStream
  const endOfStream = function(...args) {
    try { record(events, { kind: 'mse', event: 'endOfStream-main', readyState: this.readyState, video: mediaSnapshot() }, 256) } catch {}
    return Reflect.apply(end, this, args)
  }
  if (mse) mse.prototype.endOfStream = endOfStream
  return { installed: true, at: clock(), readyState: document.readyState, url: location.href }
}

export async function traceB1(page, streamPath) {
  if (!tracePath) return null
  relayActive = true
  const protocol = await page.context().newCDPSession(page)
  await protocol.send('Network.enable')
  const cdpIds = new Set()
  const network = []
  const playIds = new WeakMap()
  let playSerial = 0
  const match = (url) => { try { return new URL(url).pathname === streamPath } catch { return false } }
  const protocolEvent = (event, info) => network.push({ at: wall(), event, ...info })
  protocol.on('Network.requestWillBeSent', (e) => {
    if (!match(e.request.url)) return
    cdpIds.add(e.requestId)
    protocolEvent('request', {
      id: e.requestId, initiator: e.initiator.type,
      topFrame: e.initiator.stack?.callFrames?.[0]?.functionName, documentURL: e.documentURL,
    })
  })
  protocol.on('Network.responseReceived', (e) => {
    if (cdpIds.has(e.requestId)) protocolEvent('headers', { id: e.requestId, status: e.response.status })
  })
  protocol.on('Network.loadingFinished', (e) => {
    if (cdpIds.has(e.requestId)) protocolEvent('finished', { id: e.requestId, networkBytes: e.encodedDataLength })
  })
  protocol.on('Network.loadingFailed', (e) => {
    if (cdpIds.has(e.requestId)) protocolEvent('failed', { id: e.requestId, canceled: e.canceled, error: e.errorText })
  })
  const onRequest = (request) => {
    if (!match(request.url())) return
    const id = ++playSerial
    playIds.set(request, id)
    protocolEvent('pw-request', { id, resourceType: request.resourceType() })
  }
  const onResponse = (response) => {
    const id = playIds.get(response.request())
    if (id) protocolEvent('pw-headers', { id, status: response.status() })
  }
  const onFinished = (request) => {
    const id = playIds.get(request)
    if (id) protocolEvent('pw-finished', { id, timing: request.timing() })
  }
  const onFailed = (request) => {
    const id = playIds.get(request)
    if (id) protocolEvent('pw-failed', { id, error: request.failure()?.errorText })
  }
  const callbacks = { request: onRequest, response: onResponse, requestfinished: onFinished, requestfailed: onFailed }
  for (const [type, hook] of Object.entries(callbacks)) page.on(type, hook)
  const trace = { schemaVersion: 1, outcome: null, armAt: wall(), streamPath, snapshots: [], bounds: [] }
  const bound = (label) => trace.bounds.push({ label, at: wall() })
  return {
    bound,
    install: async () => {
      // Same URL can still reload. Install only in the actual B1 document, after goto and before play.
      trace.installation = await page.evaluate(observeDocument)
        .catch((err) => ({ installed: false, error: String(err) }))
    },
    save: async (label, verdict, reloadVisible = null) => {
      trace.outcome ??= verdict ? 'success' : 'timeout'
      const browser = await page.evaluate((tag) => window.__rokubanB1Trace?.sample(tag) ?? null, label)
        .catch((err) => ({ failure: String(err) }))
      trace.snapshots.push({ label, verdict, reloadVisible, wall: wall(), browser })
      writeFileSync(tracePath, JSON.stringify({ ...trace, requests, network }, null, 2) + '\n')
    },
    finish: async () => {
      relayActive = false
      await page.evaluate(() => window.__rokubanB1Trace?.stop()).catch(() => {})
      for (const [type, hook] of Object.entries(callbacks)) page.off(type, hook)
      await protocol.detach()
    },
  }
}

export const failureGrace = Math.max(0, Math.min(20_000, Number(process.env.E2E_LIVE_B1_FAILURE_GRACE_MS) || 0))
