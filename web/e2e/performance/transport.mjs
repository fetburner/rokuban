import assert from 'node:assert/strict'
import { createHash, randomBytes, X509Certificate } from 'node:crypto'
import { mkdir, readFile } from 'node:fs/promises'
import { Agent, request as httpRequest } from 'node:http'
import { connect, createSecureServer } from 'node:http2'
import { request as httpsRequest } from 'node:https'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { gunzipSync } from 'node:zlib'
import { command, getResponse } from './environment.mjs'

const loopback = '127.0.0.1'
export const tlsProtocols = ['http/1.1', 'h2']
const hopHeaders = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade'])
const hash = (data) => createHash('sha256').update(data).digest('hex')

function forward(headers) {
  const excluded = new Set([...hopHeaders, ...String(headers.connection ?? '').toLowerCase().split(',').map(s => s.trim())])
  return Object.fromEntries(Object.entries(headers).filter(([name, value]) =>
    !name.startsWith(':') && value !== undefined && !excluded.has(name)))
}

export function chromeTLSOptions(home, protocol) {
  assert.ok(tlsProtocols.includes(protocol), 'unsupported TLS profile')
  return {
    env: { ...process.env, HOME: home, XDG_DATA_HOME: join(home, '.local/share'),
      XDG_CONFIG_HOME: join(home, '.config'), XDG_CACHE_HOME: join(home, '.cache') },
    args: protocol === 'http/1.1' ? ['--disable-http2'] : [],
  }
}

export async function launchTLSProxy({ origin, work, cleanups }) {
  assert.equal(process.platform, 'linux', 'TLS profile uses isolated Linux Chrome NSS trust')
  const upstream = new URL(origin)
  assert.ok(upstream.protocol === 'http:' && upstream.hostname === loopback && upstream.port &&
    upstream.href === origin + '/', 'TLS proxy upstream must be the isolated Go loopback origin')

  const dir = join(work, 'transport')
  const home = join(dir, 'home')
  const untrustedHome = join(dir, 'untrusted-home')
  const db = join(home, '.local/share/pki/nssdb')
  await mkdir(db, { recursive: true, mode: 0o700 })
  await mkdir(untrustedHome, { mode: 0o700 })
  const leafPath = join(dir, 'leaf.crt'), keyPath = join(dir, 'leaf.key')
  const nonce = randomBytes(12).toString('hex')
  await command('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-days', '1',
    '-subj', '/CN=rokuban-transport-' + nonce, '-addext', 'subjectAltName=IP:' + loopback,
    '-addext', 'basicConstraints=critical,CA:FALSE', '-addext', 'extendedKeyUsage=serverAuth',
    '-keyout', keyPath, '-out', leafPath], { timeout: 15_000 })
  // Trust only the leaf in the disposable browser home, not an issuer or system store.
  await command('certutil', ['-N', '-d', 'sql:' + db, '--empty-password'])
  await command('certutil', ['-A', '-d', 'sql:' + db, '-t', 'P,,', '-n', 'rokuban-fixture', '-i', leafPath])
  const cert = await readFile(leafPath)
  const agent = new Agent({ keepAlive: true })
  const sockets = new Set()
  const server = createSecureServer({ allowHTTP1: true, key: await readFile(keyPath), cert }, (req, res) => {
    if ((req.headers[':authority'] ?? req.headers.host) !== loopback + ':' + server.address().port ||
        !req.url?.startsWith('/') || req.url.startsWith('//')) {
      res.writeHead(421).end()
      return
    }
    const proxyRequest = httpRequest(upstream, { method: req.method, path: req.url, agent,
      headers: { ...forward(req.headers), host: upstream.host } }, (body) => {
      res.writeHead(body.statusCode, forward(body.headers))
      body.on('error', (error) => res.destroy(error))
      body.pipe(res)
    })
    proxyRequest.on('error', (error) => {
      if (res.destroyed) return
      if (res.headersSent) res.destroy(error)
      else res.writeHead(502).end()
    })
    res.once('close', () => proxyRequest.destroy())
    req.once('error', (error) => proxyRequest.destroy(error))
    req.pipe(proxyRequest)
  })
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
  })
  cleanups.push(async () => {
    agent.destroy()
    for (const socket of sockets) socket.destroy()
    if (server.listening) await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, loopback, resolve)
  })
  return {
    origin: 'https://' + loopback + ':' + server.address().port, home, untrustedHome, cert,
    fingerprint: new X509Certificate(cert).fingerprint256,
  }
}

function readTLS(peer, protocol, path, headers, signal, ca = peer.cert) {
  const origin = peer.origin
  if (protocol === 'http/1.1') {
    return new Promise((resolve, reject) => {
      const req = httpsRequest(origin + path, { headers, ca, signal, ALPNProtocols: [protocol], agent: false }, (res) => {
        if (req.socket.alpnProtocol !== protocol || res.httpVersion !== '1.1') {
          res.destroy()
          reject(new Error('TLS peer did not negotiate HTTP/1.1'))
          return
        }
        resolve({ status: res.statusCode, headers: res.headers, body: res, close: () => res.destroy() })
      })
      req.once('error', reject).end()
    })
  }
  assert.equal(protocol, 'h2')
  return new Promise((resolve, reject) => {
    const client = connect(origin, { ca })
    const abort = () => client.destroy(new Error('HTTP/2 probe timed out'))
    signal.addEventListener('abort', abort, { once: true })
    client.on('error', reject).once('close', () => signal.removeEventListener('abort', abort))
    client.once('connect', () => {
      if (client.alpnProtocol !== protocol) {
        client.destroy()
        reject(new Error('TLS peer did not negotiate h2'))
        return
      }
      const body = client.request({ ':path': path, ...headers })
      body.on('error', reject)
      body.once('response', (headers) => resolve({
        status: headers[':status'], headers, body, close: () => { body.close(); client.destroy() },
      }))
    })
  })
}

async function bytes(proxy, protocol, path, headers = {}) {
  const signal = AbortSignal.timeout(8000)
  const response = protocol === 'direct' ? await new Promise((resolve, reject) => {
    httpRequest(proxy.origin + path, { headers, signal }, res =>
      resolve({ status: res.statusCode, headers: res.headers, body: res, close: () => res.destroy() })).once('error', reject).end()
  }) : await readTLS(proxy, protocol, path, headers, signal)
  try {
    const chunks = []
    for await (const part of response.body) chunks.push(part)
    return { ...response, raw: Buffer.concat(chunks) }
  } finally {
    response.close()
  }
}

async function ensureNotification(proxy, protocol, notify) {
  const response = await readTLS(proxy, protocol, '/api/events', {}, AbortSignal.timeout(8000))
  let done = false
  const retry = (async () => {
    try {
      while (!done) {
        await notify()
        if (!done) await wait(250)
      }
    } catch (error) {
      response.body.destroy(error)
    }
  })()
  try {
    assert.equal(response.status, 200)
    assert.match(response.headers['content-type'], /^text\/event-stream\b/)
    let received = ''
    for await (const chunk of response.body) {
      received += chunk.toString()
      if (received.includes('event: recordings\n')) return 'recordings'
    }
    throw new Error('proxy closed before the Go notifier SSE event')
  } finally {
    done = true
    response.close()
    await retry
  }
}

export async function verifyTLSProxy(proxy, env) {
  await assert.rejects(() => readTLS(proxy, 'http/1.1', '/readyz', {}, AbortSignal.timeout(5000), null),
    { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' })
  const get = (path, options) => getResponse(env.origin + path, options)
  const asset = new URL(env.bundle.scriptURL).pathname
  const programs = '/programs?view=list'
  const start = new Date(Math.floor(Date.parse(env.anchor) / 3_600_000) * 3_600_000)
  const end = new Date(start.getTime() + 6 * 3_600_000)
  const epg = '/api/sites/default/programs?' + new URLSearchParams({ start: start.toISOString(), end: end.toISOString() })
  const gzip = { 'accept-encoding': 'gzip' }
  const [recordings, directIndex, directScript, directEPG] = await Promise.all([
    get('/api/recordings?status=finished&limit=50').then(r => r.json()),
    bytes(env, 'direct', programs, gzip), bytes(env, 'direct', asset, gzip), bytes(env, 'direct', epg, gzip),
  ])
  const decode = (r) => r.headers['content-encoding'] === 'gzip' ? gunzipSync(r.raw) : r.raw
  const html = decode(directIndex)
  assert.equal(hash(html), env.bundle.indexSha256, 'direct index hash')
  assert.equal(hash(decode(directScript)), env.bundle.scriptSha256, 'direct bundle hash')
  assert.ok(JSON.parse(decode(directEPG)).length > 0, 'empty EPG preflight')
  const [, stylesheet] = html.toString().match(/<link[^>]+rel="stylesheet"[^>]+href="(\/assets\/[^"]+\.css)"/) ?? []
  assert.ok(stylesheet, 'fixture index lacks embedded stylesheet')
  const directCSS = await bytes(env, 'direct', stylesheet, gzip)
  for (const r of [directScript, directCSS, directEPG]) assert.equal(r.headers['content-encoding'], 'gzip')

  const path = recordings.find(r => r.id === 1)?.media?.encoded?.find(m => m.profile === 'fixture-1080p')?.url
  assert.ok(path?.startsWith('/api/') && !path.startsWith('//'), 'missing real encoded Range route')
  const range = { range: 'bytes=0-1023' }
  const directRange = await bytes(env, 'direct', path, range)
  assert.equal(directRange.status, 206)
  assert.equal(directRange.raw.length, 1024)

  const sameResponse = (expected, actual, status) => {
    assert.equal(expected.status, status)
    assert.equal(actual.status, status)
    for (const header of ['content-type', 'content-encoding', 'cache-control', 'vary', 'content-range']) {
      assert.equal(actual.headers[header], expected.headers[header], 'proxy changed ' + header)
    }
    assert.equal(hash(actual.raw), hash(expected.raw), 'proxy changed encoded body')
    return { gzip: actual.headers['content-encoding'] === 'gzip',
      bytes: actual.raw.length, encodedSha256: hash(actual.raw), decodedSha256: hash(decode(actual)),
      cacheControl: actual.headers['cache-control'] ?? null }
  }
  const results = {}
  for (const protocol of tlsProtocols) {
    const [html, js, css, data, video] = await Promise.all([
      bytes(proxy, protocol, programs, gzip), bytes(proxy, protocol, asset, gzip),
      bytes(proxy, protocol, stylesheet, gzip), bytes(proxy, protocol, epg, gzip), bytes(proxy, protocol, path, range),
    ])
    results[protocol] = { index: sameResponse(directIndex, html, 200), script: sameResponse(directScript, js, 200),
      stylesheet: sameResponse(directCSS, css, 200), epg: sameResponse(directEPG, data, 200),
      range: { ...sameResponse(directRange, video, 206), path, header: video.headers['content-range'] },
      sse: await ensureNotification(proxy, protocol, env.notifyRecordings) }
  }
  assert.deepEqual(results['http/1.1'], results.h2, 'two proxy transports returned different fixture bytes')
  return { untrustedRejected: true, epgWindow: [start.toISOString(), end.toISOString()], results }
}
