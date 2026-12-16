from pathlib import Path
import sys
p=Path(sys.argv[1])
s=p.read_text()
a="""  await page.route((url) => url.pathname === recordingTsUrl(3), async (route) => {
    const request = route.request()
"""
b="""  let probeTsResponses = 0
  const probeRequests = []
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === recordingTsUrl(3)) {
      const observation = { pagePath: new URL(page.url()).pathname, method: request.method(), range: request.headers().range ?? null }
      probeRequests.push(observation)
    }
  })
  page.on('response', (response) => {
    const request = response.request()
    if (new URL(request.url()).pathname === recordingTsUrl(3) && response.status() === 206 && request.method() === 'GET' && request.headers().range !== undefined) {
      probeTsResponses++
    }
  })
  await page.route((url) => url.pathname === recordingTsUrl(3), async (route) => {
    const request = route.request()
"""
assert s.count(a)==1
s=s.replace(a,b)
a="""  })
  await page.getByRole('button', { name: '全画面表示' }).click()
  const entered = await page
"""
b="""  })
  const prefetchStatus = await page.evaluate(async (url) => {
    const result = await fetch(url, { headers: { Range: 'bytes=0-0' } })
    await result.arrayBuffer()
    return result.status
  }, recordingTsUrl(3))
  if (prefetchStatus !== 206) throw new Error('probe invalid: pre-handoff Range was not served')
  log('PROBE2531 pre-handoff Range: 206')
  await page.getByRole('button', { name: '全画面表示' }).click()
  const entered = await page
"""
assert s.count(a)==1
s=s.replace(a,b)
a="""        return v && !v.paused && v.currentTime > 0.5
      }, undefined, { timeout: 15000 })
      .then(() => true).catch(() => false)
    if (!playing) {"""
b="""        return v && !v.paused && v.currentTime > 1e9
      }, undefined, { timeout: 15000 })
      .then(() => true).catch(() => false)
    if (!playing) {
      log(`PROBE2531 request/response trace: ${JSON.stringify({ probeRequests, probeTsResponses })}`)"""
assert s.count(a)==1
p.write_text(s.replace(a,b))
