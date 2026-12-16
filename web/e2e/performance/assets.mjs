import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { link, mkdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { FIXTURE } from './protocol.mjs'

async function dimensions(path, run) {
  const json = await run('ffprobe', ['-v', 'error', '-select_streams', 'v:0',
    '-show_entries', 'stream=width,height,codec_name:format=duration', '-of', 'json', path])
  const { streams: [stream], format } = JSON.parse(json)
  return { ...stream, duration: Number(format?.duration) || null }
}

export async function makeMedia(work, mediaDir, run) {
  const source = join(work, 'asset-variants')
  await mkdir(source)
  await mkdir(join(mediaDir, 'encoded'), { recursive: true })
  await mkdir(join(mediaDir, 'thumbnails'))

  const sizes = []
  const frameDigests = new Set()
  const { imageVariants, videoWidth, videoHeight, smallWidth, smallHeight, xsmallWidth, xsmallHeight, recordings } = FIXTURE
  for (let variant = 1; variant <= imageVariants; variant++) {
    const video = join(source, `${variant}.mp4`)
    const poster = join(source, `${variant}.jpg`)
    const small = join(source, `${variant}-small.jpg`)
    const xsmall = join(source, `${variant}-xsmall.jpg`)
    // Vary motion phase and color; neither a flat rectangle nor 10,000 identical posters.
    await run('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i',
      `testsrc2=size=${videoWidth}x${videoHeight}:rate=30000/1001`,
      '-f', 'lavfi', '-i', `sine=frequency=${360 + variant * 13}:sample_rate=48000`,
      '-vf', `hue=h=${variant * 13}`, '-t', '8', '-c:v', 'libx264', '-threads', '2', '-preset', 'ultrafast',
      '-pix_fmt', 'yuv420p', '-b:v', '3M', '-g', '60', '-c:a', 'aac', '-movflags', '+faststart', video])
    await run('ffmpeg', ['-nostdin', '-v', 'error', '-ss', String((variant % 7) + 1), '-i', video, '-frames:v', '1', '-q:v', '2', poster])
    await run('ffmpeg', ['-nostdin', '-v', 'error', '-i', poster,
      '-vf', `scale=${smallWidth}:${smallHeight}:flags=lanczos,setsar=1`, '-frames:v', '1', '-q:v', '4', small])
    await run('ffmpeg', ['-nostdin', '-v', 'error', '-i', poster,
      '-vf', `scale=${xsmallWidth}:${xsmallHeight}:flags=lanczos,setsar=1`, '-frames:v', '1', '-q:v', '4', xsmall])

    const videoInfo = await dimensions(video, run)
    const posterInfo = await dimensions(poster, run)
    const smallInfo = await dimensions(small, run)
    const xsmallInfo = await dimensions(xsmall, run)
    assert.deepEqual([videoInfo.width, videoInfo.height, videoInfo.codec_name], [videoWidth, videoHeight, 'h264'], 'fixture video')
    assert.ok(videoInfo.duration >= 8 && videoInfo.duration < 9, 'fixture video duration')
    assert.deepEqual([posterInfo.width, posterInfo.height], [videoWidth, videoHeight], 'fixture hero JPEG')
    assert.deepEqual([smallInfo.width, smallInfo.height], [smallWidth, smallHeight], 'fixture card JPEG')
    assert.deepEqual([xsmallInfo.width, xsmallInfo.height], [xsmallWidth, xsmallHeight], 'fixture row JPEG')

    const digest = createHash('sha256').update(await readFile(poster)).digest('hex')
    frameDigests.add(digest)
    const sizesForVariant = await Promise.all([video, poster, small, xsmall].map(async (path) => (await stat(path)).size))
    sizes.push({ variant, video: sizesForVariant[0], poster: sizesForVariant[1], small: sizesForVariant[2], xsmall: sizesForVariant[3],
      videoInfo, posterInfo, smallInfo, xsmallInfo, posterSha256: digest })
  }
  assert.equal(frameDigests.size, imageVariants, 'fixture poster diversity')

  // All 30,000 DB rows have readable payloads under the exact production URL IDs.
  // Hard links keep the synthetic library small without reusing URLs or HTTP cache entries.
  for (let id = 1; id <= recordings; id++) {
    const variant = (id - 1) % imageVariants + 1
    await Promise.all([
      link(join(source, `${variant}.mp4`), join(mediaDir, 'encoded', `${id}.mp4`)),
      link(join(source, `${variant}.jpg`), join(mediaDir, 'thumbnails', `${id}.jpg`)),
      link(join(source, `${variant}-small.jpg`), join(mediaDir, 'thumbnails', `${id}_small.jpg`)),
      link(join(source, `${variant}-xsmall.jpg`), join(mediaDir, 'thumbnails', `${id}_xsmall.jpg`)),
    ])
  }
  return sizes
}
