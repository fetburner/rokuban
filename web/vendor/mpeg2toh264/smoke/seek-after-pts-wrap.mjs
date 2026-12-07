// Checks that a seek past a PTS wrap in the middle of the input lands and plays.
//
// A broadcast's PTS is 33 bits and wraps every 26.5 hours, so a recording can
// wrap partway through. A seek reopens the input with the time origin the
// first read fixed, and the stream after the wrap carries small timestamps
// that are still after that origin. With `zeroAtFirstVideo`, comparing them as
// plain numbers put everything after the wrap before the origin and clipped
// the video away. Without the fix, a seek past the wrap did not play on from
// its target: in real Chrome it ended the element in one run and played on
// from before the wrap in others, with the MediaSource in the worker and on
// the page. A seek to before the wrap passes with and without the fix, so this
// seeks to both sides: the one after the wrap is the check, and the one before
// it shows the input is otherwise sound.
//
// The input is a synthetic MPEG-2 + AAC transport stream whose timestamps start
// about 25 s before the wrap (`ffmpeg -output_ts_offset`). ffprobe corrects a
// wrap in the values it prints, so the script reads the PES headers itself and
// refuses to run unless the wrap is there, between the two seek targets.
//
// Needs ffmpeg/ffprobe, Google Chrome, and `corepack pnpm install` in web/.
// MPEG2TOH264_PLAYER_DIST overrides the player build under test (used to check
// that this script fails on a broken build). MPEG2TOH264_CHROME_PATH and
// MPEG2TOH264_HEADLESS opt into a headless/explicit Chrome for Linux CI.
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { chromium } from "playwright";

const execFileP = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const distDir = resolve(
  process.env.MPEG2TOH264_PLAYER_DIST ?? join(here, "../player/dist"),
);
const CLIP_SECONDS = 40;
// The first timestamp, in seconds. 2^33 ticks of 90 kHz is 95443.7 s, and ffmpeg
// starts the video a little over a second after the offset, so the wrap falls
// about 24 s into the input.
const TS_OFFSET_SECONDS = 95418;
const PTS_CLOCK = 2 ** 33;
// Where the two seeks land, in seconds from the first video picture. Both are
// outside what the first read buffers, so the worker reads again; a run where
// the buffer already holds one fails and says so.
const BEFORE_WRAP_SECONDS = 16;
const AFTER_WRAP_SECONDS = 32;
// The wrap has to be clear of both targets by at least this much.
const WRAP_MARGIN_SECONDS = 2;
const TYPES = { ".js": "text/javascript", ".html": "text/html; charset=utf-8" };

const PAGE = `<!doctype html>
<meta charset="utf-8">
<title>seek after pts wrap</title>
<video id="v" width="640"></video>
<script type="module">
import { Mpeg2TsPlayer } from "/player/index.js";
const mediaSource = new URLSearchParams(location.search).get("mediaSource");
const video = document.getElementById("v");
const player = new Mpeg2TsPlayer(video, { mediaSource, zeroAtFirstVideo: true });
window.video = video;
window.player = player;
window.errors = [];
player.addEventListener("error", (e) => window.errors.push(String(e.detail.error)));
window.loaded = player.load("/clip.ts").then(() => "opened", (e) => "error: " + e.message);
</script>
`;

function log(message) {
  console.log(message);
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

async function withTimeout(promise, ms, label) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(label + " timed out after " + ms + " ms")), ms); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// The raw PTS of every video PES that has one, in file order, with the offset
// of its packet. Read from the headers because ffprobe prints them unwrapped.
function videoTimestamps(bytes) {
  const out = [];
  for (let at = 0; at + 188 <= bytes.length; at += 188) {
    if (bytes[at] !== 0x47 || !(bytes[at + 1] & 0x40)) continue;
    const control = (bytes[at + 3] >> 4) & 3;
    if (!(control & 1)) continue;
    let payload = at + 4;
    if (control & 2) payload += 1 + bytes[at + 4];
    if (bytes[payload] !== 0 || bytes[payload + 1] !== 0 || bytes[payload + 2] !== 1) continue;
    if ((bytes[payload + 3] & 0xf0) !== 0xe0 || !(bytes[payload + 7] & 0x80)) continue;
    const p = payload + 9;
    const pts =
      ((bytes[p] >> 1) & 7) * 2 ** 30 +
      bytes[p + 1] * 2 ** 22 +
      (bytes[p + 2] >> 1) * 2 ** 15 +
      bytes[p + 3] * 2 ** 7 +
      (bytes[p + 4] >> 1);
    out.push(pts);
  }
  return out;
}

// Seconds after the first video picture at which the timestamps wrap, or null
// when they do not. A B picture is written after the picture it displays
// before, so a step back is only a wrap when it is most of the clock.
function wrapSeconds(timestamps) {
  for (let i = 1; i < timestamps.length; i++) {
    if (timestamps[i - 1] - timestamps[i] > PTS_CLOCK / 2) {
      return ((timestamps[i] + PTS_CLOCK - timestamps[0]) % PTS_CLOCK) / 90_000;
    }
  }
  return null;
}

async function makeClip() {
  const dir = mkdtempSync(join(tmpdir(), "exp-a-wrap-"));
  const out = join(dir, "out.ts");
  await execFileP("ffmpeg", [
    "-v", "error", "-y",
    "-f", "lavfi", "-i", "testsrc2=size=720x480:rate=30000/1001",
    "-f", "lavfi", "-i", "sine=frequency=1000:sample_rate=48000",
    "-t", String(CLIP_SECONDS),
    "-c:v", "mpeg2video", "-b:v", "4M", "-g", "15", "-bf", "2",
    "-c:a", "aac", "-b:a", "128k", "-ar", "48000",
    "-output_ts_offset", String(TS_OFFSET_SECONDS),
    "-f", "mpegts", out,
  ]);
  const { stdout } = await execFileP("ffprobe", [
    "-v", "error", "-show_entries", "format=duration",
    "-of", "csv=p=0", out,
  ]);
  const bytes = readFileSync(out);
  return { dir, path: out, bytes, seconds: Number(stdout), wrap: wrapSeconds(videoTimestamps(bytes)) };
}

function startServer(clip) {
  const serveClip = (req, res) => {
    const size = clip.bytes.length;
    res.setHeader("Content-Type", "video/MP2T");
    res.setHeader("Accept-Ranges", "bytes");
    res.setHeader("Cache-Control", "no-store");
    const range = req.headers.range;
    if (!range) {
      res.writeHead(200, { "Content-Length": size });
      res.end(clip.bytes);
      return;
    }
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (!match) {
      res.writeHead(400).end();
      return;
    }
    let start;
    let end;
    if (match[1] === "") {
      start = Math.max(0, size - Number(match[2]));
      end = size - 1;
    } else {
      start = Number(match[1]);
      end = match[2] === "" ? size - 1 : Math.min(Number(match[2]), size - 1);
    }
    if (start >= size) {
      res.writeHead(416, { "Content-Range": `bytes */${size}` }).end();
      return;
    }
    res.writeHead(206, {
      "Content-Range": `bytes ${start}-${end}/${size}`,
      "Content-Length": end - start + 1,
    });
    res.end(clip.bytes.subarray(start, end + 1));
  };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    if (url.pathname === "/index.html") {
      res.writeHead(200, { "Content-Type": TYPES[".html"] }).end(PAGE);
      return;
    }
    if (url.pathname === "/clip.ts") {
      serveClip(req, res);
      return;
    }
    if (url.pathname.startsWith("/player/")) {
      const file = resolve(distDir, url.pathname.slice("/player/".length));
      if (!file.startsWith(distDir + sep)) {
        res.writeHead(403).end();
        return;
      }
      try {
        const body = await readFile(file);
        res.writeHead(200, { "Content-Type": TYPES[extname(file)] ?? "application/octet-stream" }).end(body);
      } catch {
        res.writeHead(404).end();
      }
      return;
    }
    res.writeHead(404).end();
  });
  return new Promise((listening) => {
    server.listen(0, "127.0.0.1", () => {
      listening({
        origin: `http://127.0.0.1:${server.address().port}`,
        close: () => server.close(),
      });
    });
  });
}

async function openPlayer(browser, server, mediaSource) {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    page.on("pageerror", (error) => log("  page error: " + error.message));
    await page.goto(server.origin + "/index.html?mediaSource=" + mediaSource, { timeout: 15_000 });
    const loaded = await withTimeout(page.evaluate(() => window.loaded), 15_000, "player.load");
    if (loaded !== "opened") throw new Error("load failed: " + loaded);
    await withTimeout(page.evaluate(async () => { window.video.muted = true; await window.video.play(); }), 15_000, "video.play");
    return {
      page,
      close: () => context.close(),
      snapshot: () => page.evaluate(() => {
        const video = window.video;
        const buffered = [];
        for (let i = 0; i < video.buffered.length; i++) buffered.push([+video.buffered.start(i).toFixed(2), +video.buffered.end(i).toFixed(2)]);
        return {
          t: video.currentTime, duration: video.duration, seeking: video.seeking, paused: video.paused,
          ended: video.ended, readyState: video.readyState, buffered, errors: [...window.errors],
        };
      }),
    };
  } catch (error) {
    await context.close();
    throw error;
  }
}

async function runSeek(browser, server, mediaSource, target) {
  const label = `${mediaSource}: seek to ${target} s`;
  log(label);
  let player;
  try {
    player = await openPlayer(browser, server, mediaSource);
    // 1. Play until the first read is under way and the length is known.
    const startDeadline = Date.now() + 15_000;
    let snap;
    while (Date.now() < startDeadline) {
      snap = await player.snapshot();
      if (snap.errors.length) return `${label}: player error: ${snap.errors[0]}`;
      if (snap.t >= 1 && Number.isFinite(snap.duration) && snap.duration > target + 5) break;
      await sleep(250);
    }
    if (!(snap.t >= 1)) return `${label}: playback did not start (${JSON.stringify(snap)})`;
    if (!(snap.duration > target + 5)) return `${label}: the length did not cover the target (${JSON.stringify(snap)})`;

    // 2. Seek outside the buffer, so the worker reads the input again.
    const buffered = await player.page.evaluate((time) => {
      const video = window.video;
      let inBuffer = false;
      for (let i = 0; i < video.buffered.length; i++) {
        if (time >= video.buffered.start(i) && time < video.buffered.end(i)) inBuffer = true;
      }
      video.currentTime = time;
      return inBuffer;
    }, target);
    if (buffered) return `${label}: the target was already buffered (${JSON.stringify(snap)})`;

    // 3. Playback goes on from the target. A seek that places what follows the
    // wrap before the origin ends the element or plays on from elsewhere instead.
    const playDeadline = Date.now() + 15_000;
    while (Date.now() < playDeadline) {
      snap = await player.snapshot();
      if (snap.errors.length) return `${label}: player error: ${snap.errors[0]}`;
      if (snap.ended) break;
      if (!snap.seeking && !snap.paused && snap.t >= target + 1) break;
      await sleep(250);
    }
    if (snap.ended || snap.seeking || snap.paused || !(snap.t >= target + 1)) {
      return `${label}: playback did not go on from ${target} s${snap.ended ? ", it ended" : ""} (${JSON.stringify(snap)})`;
    }
    if (!(snap.t < target + 5)) {
      return `${label}: playback went on from ${snap.t.toFixed(2)} s, not from the target (${JSON.stringify(snap)})`;
    }
    log(`  PASS: played on to ${snap.t.toFixed(2)} s`);
    return null;
  } finally {
    if (player) await player.close();
  }
}

async function main() {
  const clip = await makeClip();
  log(`clip: ${clip.seconds.toFixed(2)} s, ${clip.bytes.length} bytes, PTS wraps at ${clip.wrap === null ? "no point" : clip.wrap.toFixed(2) + " s"}`);
  const wrapsBetween =
    clip.wrap !== null &&
    clip.wrap > BEFORE_WRAP_SECONDS + WRAP_MARGIN_SECONDS &&
    clip.wrap < AFTER_WRAP_SECONDS - WRAP_MARGIN_SECONDS;
  if (!wrapsBetween) {
    rmSync(clip.dir, { recursive: true, force: true });
    log(`FAIL the clip's PTS has to wrap between the seek targets ${BEFORE_WRAP_SECONDS} s and ${AFTER_WRAP_SECONDS} s`);
    process.exitCode = 1;
    return;
  }
  const server = await startServer(clip);
  const chromePath = process.env.MPEG2TOH264_CHROME_PATH;
  const headless = process.env.MPEG2TOH264_HEADLESS === "1";
  const browser = await chromium.launch(
    chromePath
      ? { executablePath: chromePath, headless }
      : { channel: "chrome", headless: false },
  );
  const failures = [];
  try {
    for (const mediaSource of ["worker", "main"]) {
      for (const target of [BEFORE_WRAP_SECONDS, AFTER_WRAP_SECONDS]) {
        const failure = await runSeek(browser, server, mediaSource, target);
        if (failure) failures.push(failure);
      }
    }
  } finally {
    await browser.close();
    server.close();
    rmSync(clip.dir, { recursive: true, force: true });
  }
  if (failures.length) {
    for (const failure of failures) log(`FAIL ${failure}`);
    process.exitCode = 1;
    return;
  }
  log("OK seek-after-pts-wrap");
}

main().catch((error) => {
  log(`FAIL ${error.stack ?? error}`);
  process.exitCode = 1;
});
