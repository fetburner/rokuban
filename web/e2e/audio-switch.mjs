// 音声切替の判定（live-audio.mjs・recording-audio.mjs）が共有する部品。合成 TS の作成と、
// 「聞こえている音」の記録・集計だけを置く。何を NG とするかは各スクリプトに書く。
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'

/** 主（標準）と副の音の高さ。どちらも左右同じ音にする。 */
export const MAIN_HZ = 440
export const SUB_HZ = 880

const VIDEO_INPUT = ['-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=30000/1001']
const VIDEO_CODEC = ['-c:v', 'mpeg2video', '-b:v', '500k', '-g', '15', '-bf', '2', '-pix_fmt', 'yuv420p']

function ffmpeg(args) {
  execFileSync('ffmpeg', ['-hide_banner', '-nostats', '-loglevel', 'error', '-y', ...args], { stdio: 'ignore' })
}

/** buildOnce は `file` が無いときだけ `build(書き込み先)` で作る。同時に走る判定に書きかけを読ませない。 */
function buildOnce(file, build) {
  if (existsSync(file) && statSync(file).size > 0) return file
  mkdirSync(path.dirname(file), { recursive: true })
  const work = mkdtempSync(path.join(path.dirname(file), 'work-'))
  try {
    const partial = path.join(work, path.basename(file))
    build(partial, work)
    renameSync(partial, file)
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
  return file
}

/** ensureTwoStreamTs は、映像と音声 2 本（1 本目が MAIN_HZ、2 本目が SUB_HZ）の TS を一度だけ作る。 */
export function ensureTwoStreamTs(file, seconds) {
  return buildOnce(file, (out) => ffmpeg([
    ...VIDEO_INPUT,
    '-f', 'lavfi', '-i', `sine=frequency=${MAIN_HZ}:sample_rate=48000`,
    '-f', 'lavfi', '-i', `sine=frequency=${SUB_HZ}:sample_rate=48000`,
    '-map', '0:v', '-map', '1:a', '-map', '2:a',
    '-t', String(seconds),
    ...VIDEO_CODEC,
    '-c:a', 'aac', '-b:a', '64k', '-ac', '2',
    '-f', 'mpegts', out,
  ]))
}

/**
 * ensureTwoRateTs は、サンプリング周波数の違う音声 2 本の TS を一度だけ作る。1 本目は MAIN_HZ のままで、
 * 2 本目は `changeAt` 秒で SUB_HZ から MAIN_HZ へ高さが変わる。変わる音が聞こえた再生位置から、映像とのずれが読める。
 */
export function ensureTwoRateTs(file, seconds, { mainRate, subRate, changeAt }) {
  const sub = `aevalsrc='0.125*sin(2*PI*if(lt(t,${changeAt}),${SUB_HZ},${MAIN_HZ})*t)':s=${subRate}`
  return buildOnce(file, (out) => ffmpeg([
    ...VIDEO_INPUT,
    '-f', 'lavfi', '-i', `sine=frequency=${MAIN_HZ}:sample_rate=${mainRate}`,
    '-f', 'lavfi', '-i', sub,
    '-map', '0:v', '-map', '1:a', '-map', '2:a',
    '-t', String(seconds),
    ...VIDEO_CODEC,
    '-c:a', 'aac', '-b:a', '64k', '-ac', '2',
    '-f', 'mpegts', out,
  ]))
}

/** adtsFrames は ADTS（CRC なし）を、ヘッダを含むフレームに分ける。 */
function adtsFrames(bytes) {
  const frames = []
  for (let at = 0; at + 7 <= bytes.length;) {
    const length = ((bytes[at + 3] & 3) << 11) | (bytes[at + 4] << 3) | (bytes[at + 5] >> 5)
    frames.push(bytes.subarray(at, at + length))
    at += length
  }
  return frames
}

/**
 * singleChannelElement は、モノラルのフレームの SCE のビット列を、番号（element_instance_tag）を付け替えて返す。
 * ffmpeg の AAC は SCE の後に END（3 ビットの 1）と 0 の詰め物を置くので、最後の 1 が END の末尾になる。
 */
function singleChannelElement(frame, tag) {
  const bits = [...frame.subarray(7)].map((byte) => byte.toString(2).padStart(8, '0')).join('')
  const end = bits.lastIndexOf('1') - 2
  if (!bits.startsWith('000') || bits.slice(end, end + 3) !== '111') {
    throw new Error('ffmpeg の AAC が SCE 1 つと END の並びになっていない')
  }
  return `000${tag.toString(2).padStart(4, '0')}${bits.slice(7, end)}`
}

/** dualMonoFrame は、2 つのモノラルのフレームを、SCE を 2 つ持つ 1 フレーム（channel_configuration 0）にまとめる。 */
function dualMonoFrame(main, sub) {
  const bits = `${singleChannelElement(main, 0)}${singleChannelElement(sub, 1)}111`
  const payload = bits.padEnd(Math.ceil(bits.length / 8) * 8, '0').match(/.{8}/g).map((byte) => parseInt(byte, 2))
  const length = payload.length + 7
  // AAC LC、48 kHz、channel_configuration 0、バッファの空きは「可変」。
  const header = [0xff, 0xf1, 0x4c, (length >> 11) & 3, (length >> 3) & 0xff, ((length & 7) << 5) | 0x1f, 0xfc]
  return Buffer.from([...header, ...payload])
}

/**
 * ensureDualMonoTs は、映像と二重音声（1 本の音声の中に主 MAIN_HZ と副 SUB_HZ）の TS を一度だけ作る。
 * ffmpeg は二重音声を符号化できないので、モノラル 2 本を符号化してから 1 本にまとめる。先頭の約 1 秒は
 * MAIN_HZ のモノラルにする。二重音声から始めると、ffmpeg が音声の形式を読めずに多重化を断るためである。
 */
export function ensureDualMonoTs(file, seconds) {
  return buildOnce(file, (out, work) => {
    const mono = (hz) => {
      const encoded = path.join(work, `${hz}.aac`)
      ffmpeg([
        '-f', 'lavfi', '-i', `sine=frequency=${hz}:sample_rate=48000`, '-t', String(seconds),
        '-ac', '1', '-c:a', 'aac', '-b:a', '64k', '-flags:a', '+bitexact', '-f', 'adts', encoded,
      ])
      return adtsFrames(readFileSync(encoded))
    }
    const main = mono(MAIN_HZ)
    const sub = mono(SUB_HZ)
    const HEAD_FRAMES = 47
    const sound = path.join(work, 'dual-mono.aac')
    writeFileSync(sound, Buffer.concat(main.map((frame, i) =>
      i < HEAD_FRAMES || sub[i] === undefined ? frame : dualMonoFrame(frame, sub[i]))))
    ffmpeg([
      ...VIDEO_INPUT, '-f', 'aac', '-i', sound,
      '-map', '0:v', '-map', '1:a', '-t', String(seconds),
      ...VIDEO_CODEC, '-c:a', 'copy', '-f', 'mpegts', out,
    ])
  })
}

/**
 * startToneRecorder は <video> の音を左右別に 10 ms ごとに測り、映像のフレームが出た時刻とともに記録し続ける。
 * 記録は `window.__tones`（時刻と再生位置と、左右それぞれの MAIN_HZ・SUB_HZ の強さ）と `window.__frames` に残る。
 * 1 回の窓は約 43 ms で、遅れの測定はそのぶん長めに出る。
 */
export async function startToneRecorder(page) {
  await page.evaluate(async ([mainHz, subHz]) => {
    const video = document.querySelector('video')
    const ctx = new AudioContext({ sampleRate: 48000 })
    const source = ctx.createMediaElementSource(video)
    const splitter = ctx.createChannelSplitter(2)
    source.connect(splitter)
    source.connect(ctx.destination)
    const sides = [0, 1].map((channel) => {
      const analyser = ctx.createAnalyser()
      analyser.fftSize = 2048
      splitter.connect(analyser, channel)
      return analyser
    })
    await ctx.resume()
    const samples = new Float32Array(2048)
    const strength = (hz) => {
      let re = 0
      let im = 0
      for (let i = 0; i < samples.length; i++) {
        const phase = (2 * Math.PI * hz * i) / ctx.sampleRate
        re += samples[i] * Math.cos(phase)
        im += samples[i] * Math.sin(phase)
      }
      return Math.hypot(re, im) / (samples.length / 2)
    }
    window.__tones = []
    window.__frames = []
    setInterval(() => {
      const row = { at: performance.now(), position: video.currentTime, sides: [] }
      for (const analyser of sides) {
        analyser.getFloatTimeDomainData(samples)
        row.sides.push([strength(mainHz), strength(subHz)])
      }
      window.__tones.push(row)
    }, 10)
    const onFrame = (now) => {
      window.__frames.push(now)
      video.requestVideoFrameCallback(onFrame)
    }
    video.requestVideoFrameCallback(onFrame)
    await video.play()
  }, [MAIN_HZ, SUB_HZ])
}

/** readAhead は再生位置から、そこを含むバッファの終端までの秒数を返す。 */
export const readAhead = (page) => page.evaluate(() => {
  const { buffered, currentTime } = document.querySelector('video')
  for (let i = 0; i < buffered.length; i++) {
    if (buffered.start(i) <= currentTime && currentTime <= buffered.end(i)) return buffered.end(i) - currentTime
  }
  return 0
})

export const position = (page) => page.evaluate(() => document.querySelector('video').currentTime)

/** openAudioMenu は設定メニューの「音声」を開き、選択肢を押せる状態にする。 */
export async function openAudioMenu(page, settingsLabel) {
  // 再生中に操作しないとバーが隠れる（usePlayerFrame）。ポインタを映像に載せて出してから押す。
  await page.getByTestId('recording-player-frame').hover()
  await page.getByRole('button', { name: settingsLabel, exact: true }).click()
  await page.getByRole('menuitem', { name: '音声', exact: true }).click()
}

const LABELS = { standard: '標準', main: '主音声', sub: '副音声' }

/**
 * chooseAudio は音声を選び、選択肢が押された瞬間のページの時計（performance.now）を返す。
 * Playwright の click が戻るまでの時間を、遅れに数えないためである。
 */
export async function chooseAudio(page, settingsLabel, choice) {
  await openAudioMenu(page, settingsLabel)
  await page.evaluate(() => {
    window.addEventListener('click', () => { window.__chosenAt = performance.now() }, { capture: true, once: true })
  })
  await page.getByRole('menuitemradio', { name: LABELS[choice], exact: true }).click()
  return page.evaluate(() => window.__chosenAt)
}

/** mainToneFrom は `since` 以降で、左右とも MAIN_HZ だけになった最初の再生位置を返す（ならなければ null）。 */
export const mainToneFrom = (page, since) => page.evaluate((from) =>
  window.__tones.find((row) => row.at >= from && row.sides.every(([main, sub]) => main > 0.02 && main > sub * 4))?.position ?? null
, since)

/**
 * soundSince は `since` 以降の記録を集計する。
 *   latencyMs  左右とも `choice` の音だけになるまでの時間（ならなければ null）
 *   strayMs    なった後に、もう一方の音が混ざっていた時間
 *   quietMs    なった後に、どちらの音も出ていなかった時間
 *   frameGapMs 選んだ直前から後で、映像のフレームの間隔の最大
 */
export const soundSince = (page, choice, since) => page.evaluate(([wantSub, from]) => {
  const LOUD = 0.02
  const rows = window.__tones.filter((row) => row.at >= from)
  const heard = (row, sub) => row.sides.some((side) => side[sub ? 1 : 0] > LOUD)
  const only = (row) => row.sides.every((side) => {
    const [want, other] = wantSub ? [side[1], side[0]] : side
    return want > LOUD && want > other * 4
  })
  const first = rows.findIndex(only)
  // 切り替わる境目は 1 つの窓に両方の音が入る。窓（43 ms）が通り過ぎた後から数える。
  const settled = first < 0 ? [] : rows.filter((row) => row.at > rows[first].at + 60)
  const duration = (match) => Math.round(settled.reduce((sum, row, i) =>
    sum + (match(row) ? row.at - (settled[i - 1]?.at ?? row.at) : 0), 0))
  const frames = window.__frames.filter((at) => at >= from - 300)
  return {
    latencyMs: first < 0 ? null : Math.round(rows[first].at - from),
    strayMs: duration((row) => heard(row, !wantSub)),
    quietMs: duration((row) => !heard(row, false) && !heard(row, true)),
    frameGapMs: Math.round(frames.reduce((gap, at, i) => Math.max(gap, at - (frames[i - 1] ?? at)), 0)),
  }
}, [choice === 'sub', since])
