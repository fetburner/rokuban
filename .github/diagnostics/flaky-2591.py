from pathlib import Path
import sys

p = Path(sys.argv[1])
s = p.read_text()
before = "  await page.goBack()\n  await page.waitForURL('**/recordings/1', { timeout: 5000 })\n  await page.locator('video').waitFor()\n\n  log('\\n=== ② 終端カードが出て、ボタンが読める ===')\n  await playToEnd(page)"
after = """  const episode1File = (url) => url.pathname === '/api/media/recordings/1/file'
  let noteRequest
  const requestEntered = new Promise((resolve) => { noteRequest = resolve })
  let releaseMedia
  const delayed = new Promise((resolve) => { releaseMedia = resolve })
  const holdMedia = async (route) => {
    noteRequest(true)
    await delayed
    await route.fallback()
  }
  await page.route(episode1File, holdMedia)
  await page.goBack()
  await page.waitForURL('**/recordings/1', { timeout: 5000 })
  await page.locator('video').waitFor()
  let requestTimer
  const didEnter = await Promise.race([
    requestEntered,
    new Promise((resolve) => { requestTimer = setTimeout(() => resolve(false), 5000) }),
  ])
  clearTimeout(requestTimer)
  if (!didEnter) {
    releaseMedia()
    throw new Error('regression probe invalid: no post-back episode 1 media request')
  }
  const metadataPending = await page.locator('video').evaluate((v) => !Number.isFinite(v.duration))
  if (!metadataPending) {
    releaseMedia()
    throw new Error('regression probe invalid: metadata is already available')
  }
  log('REGRESSION_PROBE episode 1 media held and native duration non-finite')

  log('\\n=== ② 終端カードが出て、ボタンが読める ===')
  const releaseTimer = setTimeout(releaseMedia, 900)
  try {
    await playToEnd(page)
    log('REGRESSION_PROBE episode 1 playToEnd passed')
  } finally {
    clearTimeout(releaseTimer)
    releaseMedia()
    await page.unroute(episode1File, holdMedia)
  }"""
assert s.count(before)==1
p.write_text(s.replace(before, after))
