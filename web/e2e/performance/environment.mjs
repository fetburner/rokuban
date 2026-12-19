import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { mkdir, open, readFile, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { makeMedia } from './assets.mjs'
import { FIXTURE, validateFixture } from './protocol.mjs'

const exec = promisify(execFile)
const here = fileURLToPath(new URL('.', import.meta.url))
const loopback = '127.0.0.1'
const database = 'rokuban_perf'

export async function command(file, args, options = {}) {
  const result = await exec(file, args, { maxBuffer: 16 * 1024 * 1024, timeout: 180_000, ...options })
  return result.stdout.trim()
}

export async function build(root, work, commit) {
  const source = join(work, 'src')
  await mkdir(source)
  const tar = join(work, 'source.tar')
  await command('git', ['archive', '--format=tar', '--output', tar, commit], { cwd: root })
  await command('tar', ['xf', tar, '-C', source])
  const expectedNode = (await readFile(join(source, '.node-version'), 'utf8')).trim()
  assert.equal(process.versions.node, expectedNode, 'use the repository-pinned Node.js (see .node-version)')
  const goMod = await readFile(join(source, 'go.mod'), 'utf8')
  const expectedGo = goMod.match(/^go (\d+\.\d+\.\d+)$/m)?.[1]
  assert.ok(expectedGo, 'cannot determine pinned Go version from go.mod')
  const env = { ...process.env, NODE_ENV: 'production', GOENV: 'off', GOWORK: 'off', GOFLAGS: '',
    GOTOOLCHAIN: 'go' + expectedGo, CGO_ENABLED: '0' }
  for (const key of Object.keys(env)) if (key.startsWith('VITE_')) delete env[key]
  console.log('Build: installing locked Web dependencies')
  await command('corepack', ['pnpm', 'install', '--frozen-lockfile', '--prod=false'], { cwd: join(source, 'web'), env, timeout: 480_000 })
  console.log('Build: Web production bundle')
  await command('corepack', ['pnpm', 'build'], { cwd: join(source, 'web'), env, timeout: 300_000 })
  const binary = join(work, 'rokuban')
  console.log('Build: production Go binary')
  await command('go', ['build', '-buildvcs=false', '-trimpath', '-o', binary, './cmd/rokuban'], { cwd: source, env, timeout: 600_000 })
  const builtGo = await command('go', ['version', binary], { cwd: source, env })
  assert.equal(builtGo.split(': ').at(-1), 'go' + expectedGo, 'Go compiler in built binary')
  return { binary, source, env, dist: join(source, 'web/dist'), goVersion: 'go' + expectedGo }
}

export async function unusedPort() {
  const server = createServer()
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, loopback, resolve))
  const { port } = server.address()
  await new Promise((resolve, reject) => server.close((err) => err ? reject(err) : resolve()))
  return port
}

export async function awaitHTTP(url, process, timeout = 30_000) {
  const deadline = Date.now() + timeout
  for (;;) {
    assert.ok(process?.exitCode == null && process?.signalCode == null, `server exited before ${url} was ready`)
    const response = await fetch(url, { signal: AbortSignal.timeout(1000) }).catch(() => null)
    if (response) {
      await response.body?.cancel()
      if (response.ok) return
    }
    assert.ok(Date.now() < deadline, `readiness timed out: ${url}`)
    await wait(250)
  }
}

export async function stopChild(child) {
  if (child?.pid == null || child.exitCode != null || child.signalCode != null) return
  const exited = new Promise((resolve) => child.once('exit', resolve))
  child.kill('SIGTERM')
  await Promise.race([exited, wait(5000, null, { ref: false })])
  if (child.exitCode == null && child.signalCode == null) {
    child.kill('SIGKILL')
    await exited
  }
}

export async function outputProcess(file, args, logPath, env) {
  const output = await open(logPath, 'a', 0o600)
  try {
    const child = spawn(file, args, { env, stdio: ['ignore', output.fd, output.fd] })
    await new Promise((resolve, reject) => child.once('spawn', resolve).once('error', reject))
    return child
  } finally {
    await output.close()
  }
}

export async function getResponse(url, options = {}) {
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(10_000), ...options })
  assert.ok(response.ok, `HTTP ${response.status} for ${url}`)
  return response
}

async function jsonArray(origin, path) {
  const response = await getResponse(origin + path)
  const value = await response.json()
  assert.ok(Array.isArray(value), `expected JSON array at ${path}`)
  return value
}

function digest(content) {
  return createHash('sha256').update(content).digest('hex')
}

async function fingerprint(origin, dist) {
  const index = await readFile(join(dist, 'index.html'), 'utf8')
  const [, asset] = index.match(/<script\b[^>]*?src="(\/assets\/[^"]+\.js)"[^>]*>/) ?? []
  assert.ok(asset, 'production bundle missing from index.html')
  for (const path of ['/', '/programs?view=list', '/programs?view=grid', '/recordings']) {
    const body = await (await getResponse(origin + path)).text()
    assert.equal(digest(body), digest(index), `wrong Go-embedded index at ${path}`)
  }
  const scriptURL = origin + asset
  const local = await readFile(join(dist, asset.slice(1)))
  assert.equal(digest(Buffer.from(await (await getResponse(scriptURL)).arrayBuffer())), digest(local), 'wrong Go-embedded JavaScript')
  return { scriptURL, scriptSha256: digest(local), indexSha256: digest(index) }
}

async function verifyAPI(origin, anchor, mediaSizes) {
  const [services, bookings, shelves, recent, resume, epg] = await Promise.all([
    jsonArray(origin, '/api/sites/default/services'),
    jsonArray(origin, '/api/reservations'),
    jsonArray(origin, '/api/recording-shelves'),
    jsonArray(origin, '/api/recordings?status=finished&limit=50'),
    jsonArray(origin, '/api/recordings/continue-watching'),
    jsonArray(origin, `/api/sites/default/programs?start=${encodeURIComponent(anchor)}&end=${encodeURIComponent(new Date(Date.parse(anchor) + 60 * 60_000).toISOString())}`),
  ])
  assert.equal(services.length, FIXTURE.services, 'API services')
  assert.equal(bookings.length, FIXTURE.reservations, 'API reservations')
  assert.equal(shelves.length, FIXTURE.series, 'API recording shelves')
  assert.equal(recent.length, 50, 'API recent recordings')
  assert.ok(recent.some((r) => r.title.includes('計測限定の見つけ方')), 'fixture recording title')
  assert.equal(epg.length, FIXTURE.services * 2, 'API EPG one-hour window')
  assert.ok(resume.some((r) => r.id === 1), 'API continue-watching fixture')
  const { media } = recent.find((r) => r.id === 1)
  const { poster, small, xsmall, video } = mediaSizes[0]
  for (const [path, bytes] of [[media.thumbnailUrl, poster], [media.thumbnailSmallUrl, small], [media.thumbnailXsmallUrl, xsmall]]) {
    const image = await getResponse(origin + path)
    assert.equal(image.headers.get('content-type'), 'image/jpeg')
    assert.equal((await image.arrayBuffer()).byteLength, bytes, `thumbnail body size: ${path}`)
  }
  const encoded = media.encoded.find(({ profile }) => profile === 'fixture-1080p')
  assert.ok(encoded, 'API encoded playback route')
  const range = await getResponse(origin + encoded.url, { headers: { Range: 'bytes=0-1023' } })
  assert.equal(range.status, 206, 'Go streamer Range status')
  assert.equal(range.headers.get('content-range'), `bytes 0-1023/${video}`)
  assert.equal((await range.arrayBuffer()).byteLength, 1024)
  return { services: services.length, reservations: bookings.length, shelves: shelves.length,
    recent: recent.length, epgInOneHour: epg.length, resume: resume.length, mediaId: 1 }
}

// awaitRecordingsEvent reads an SSE body until the Go notifier delivers a
// recordings event, then closes it. The initial SSE bytes precede subscriber
// registration; gently retry if the first external notification races that handshake.
export async function awaitRecordingsEvent(body, sendEvent, close) {
  let done = false
  const event = (async () => {
    const decoder = new TextDecoder()
    let text = ''
    for await (const chunk of body) {
      text += decoder.decode(chunk, { stream: true })
      if (text.includes('event: recordings\n')) return 'recordings'
    }
    throw new Error('SSE closed before the test event')
  })()
  const ping = (async () => {
    while (!done) {
      await sendEvent()
      if (!done) await wait(250)
    }
  })()
  try {
    return await Promise.race([event, ping])
  } finally {
    done = true
    close()
    await Promise.allSettled([event, ping])
  }
}

async function verifySSE(origin, sendEvent) {
  const controller = new AbortController()
  const signal = AbortSignal.any([AbortSignal.timeout(5000), controller.signal])
  try {
    const response = await getResponse(origin + '/api/events', { signal })
    assert.match(response.headers.get('content-type') ?? '', /^text\/event-stream\b/, 'SSE content type')
    return await awaitRecordingsEvent(response.body, sendEvent, () => controller.abort())
  } finally {
    controller.abort()
  }
}

export async function launchEnvironment({ root, work, out, commit, cleanups }) {
  const pg = process.env.PG_BIN_DIR
  const pgBin = (name) => pg ? join(pg, name) : name
  const pgVersion = await command(pgBin('postgres'), ['--version'])
  assert.match(pgVersion, /\(PostgreSQL\) 17\.\d+\b/, 'use PostgreSQL 17')
  const ffmpegVersion = (await command('ffmpeg', ['-version'])).split('\n')[0]
  const { binary, source, env: buildEnv, dist, goVersion } = await build(root, work, commit)

  // Independent cluster without Unix sockets or caller credentials. A randomly generated
  // password prevents other local processes from mutating the fixture during a run.
  const locale = process.platform === 'darwin' ? 'en_US.UTF-8' : 'C.UTF-8'
  const datadir = join(work, 'pg')
  const password = randomBytes(24).toString('hex')
  const passwordFile = join(work, 'pg-password')
  await writeFile(passwordFile, password + '\n', { mode: 0o600 })
  const pgEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('PG')))
  console.log('Fixture: initializing dedicated PostgreSQL cluster')
  await command(pgBin('initdb'), ['-D', datadir, '-U', 'perf', '-A', 'scram-sha-256',
    '--pwfile', passwordFile, '--encoding=UTF8', '--locale-provider=libc', '--locale', locale], { env: pgEnv })
  const pgPort = await unusedPort()
  const postgresLog = join(out, 'postgres.log')
  cleanups.push(async () => {
    // postmaster.pid only exists for our freshly created data directory.
    await readFile(join(datadir, 'postmaster.pid')).then(
      () => command(pgBin('pg_ctl'), ['-D', datadir, '-m', 'fast', '-w', 'stop'], { env: pgEnv }),
      (err) => { if (err.code !== 'ENOENT') throw err },
    )
  })
  await command(pgBin('pg_ctl'), ['-D', datadir, '-l', postgresLog,
    '-o', `-h ${loopback} -p ${pgPort} -c unix_socket_directories='' -c timezone=UTC`, '-w', 'start'], { env: pgEnv })
  const psql = (args, name = database) => command(pgBin('psql'), ['-X', '-w', '-v', 'ON_ERROR_STOP=1',
    '-h', loopback, '-U', 'perf', '-p', String(pgPort), '-d', name, ...args], { env: { ...pgEnv, PGPASSWORD: password } })
  await psql(['-c', `CREATE DATABASE ${database}`], 'postgres')

  const mediaDir = join(work, 'media')
  const scratchDir = join(work, 'scratch')
  await mkdir(scratchDir)
  console.log('Fixture: generating 1080p video and two thumbnail sizes')
  const assets = await makeMedia(work, mediaDir, command)
  const appEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('ROKUBAN_')))
  const writeConfig = async (webPort, name) => {
    const path = join(work, `config-${name}.yml`)
    await writeFile(path, JSON.stringify({
      server: { listen: `${loopback}:${webPort}`, allowed_hosts: [loopback] },
      db: { host: loopback, port: pgPort, user: 'perf', password, database: name, sslmode: 'disable' },
      mirakcs: [{ site: 'default', url: 'http://127.0.0.1:1' }],
      storage: { stores: { perf: { kind: 'fs' } }, originals: [{ store: 'perf' }], derived: 'perf',
        media_dir: mediaDir, scratch_dir: scratchDir },
      live: { enabled: false },
    }), { mode: 0o600 })
    return path
  }
  // startServer runs one application process against a database of this cluster.
  const startServer = async ({ executable = binary, name = database } = {}) => {
    const webPort = await unusedPort()
    const origin = `http://${loopback}:${webPort}`
    const config = await writeConfig(webPort, name)
    const server = await outputProcess(executable, ['server', '--roles', 'api,notifier,streamer', '--config', config],
      join(out, 'rokuban.log'), appEnv)
    const stop = () => stopChild(server)
    cleanups.push(stop)
    await awaitHTTP(origin + '/readyz', server)
    return { origin, stop }
  }

  console.log('Fixture: applying migrations and loading data')
  await command(binary, ['migrate', 'up', '--config', await writeConfig(await unusedPort(), database)], { env: appEnv })
  const anchor = new Date(Math.floor(Date.now() / 1_800_000) * 1_800_000).toISOString()
  await psql(['-v', `anchor=${anchor}`, '-v', `assets=${JSON.stringify(assets)}`, '-f', join(here, 'seed.sql')])
  const counts = JSON.parse(await psql(['-Atf', join(here, 'fixture-counts.sql')]))
  validateFixture({ ...counts, imageVariants: assets.length,
    videoWidth: assets[0]?.videoInfo.width, videoHeight: assets[0]?.videoInfo.height,
    smallWidth: assets[0]?.smallInfo.width, smallHeight: assets[0]?.smallInfo.height,
    xsmallWidth: assets[0]?.xsmallInfo.width, xsmallHeight: assets[0]?.xsmallInfo.height })
  assert.equal(counts.activeMediaCopies, FIXTURE.recordings * 4, 'fixture active media copies')

  const { origin, stop: stopServer } = await startServer()
  console.log('Fixture: checking the embedded bundle, API, media and SSE')
  const bundle = await fingerprint(origin, dist)
  const api = await verifyAPI(origin, anchor, assets)
  const notifyRecordings = () => psql(['-c', "SELECT pg_notify('rokuban', 'recordings')"])
  api.sse = await verifySSE(origin, notifyRecordings)
  assert.equal(api.sse, 'recordings', 'SSE notification through Go notifier')
  return { origin, anchor, bundle, versions: { go: goVersion, postgres: pgVersion, ffmpeg: ffmpegVersion }, locale, counts, api, assets, notifyRecordings,
    psql, database, startServer, stopServer, binary, source, buildEnv,
    changeRecording: () => psql(['-c', "UPDATE recordings SET title = title || ' ＳＳＥ更新済み' WHERE id = 1"]) }
}
