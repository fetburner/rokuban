// Checks that a seek made while an earlier seek is still reading lands and plays.
//
// A seek outside the buffer has the worker throw the buffer away and read the
// input again. A second seek into the old buffer, made before it is thrown
// away, used to be left to Media Source Extensions and stall in `seeking` when
// the buffer went. The page here makes the second seek from the first seek's
// `seeking` listener, which is the timing that loses the buffer mid-seek, with
// the MediaSource in the worker and on the page.
//
// The second check seeks to just past what is converted, while the conversion
// is running. The conversion may fill the buffer up to there before the read
// throws it away, and the seek then lands, or is landing, in media that goes.
// Whether it does is a race, so it is run EDGE_SEEKS times.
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
// Far enough past the start that the buffer cannot reach it before the seek.
const FIRST_SEEK_SECONDS = 30;
// How far ahead of the playhead the second seek lands, inside the old buffer.
const SECOND_SEEK_AHEAD_SECONDS = 2;
const EDGE_SEEKS = 36;
const TYPES = { ".js": "text/javascript", ".html": "text/html; charset=utf-8" };

const PAGE = `<!doctype html>
<meta charset="utf-8">
<title>seek during seek</title>
<video id="v" width="640"></video>
<script type="module">
import { Mpeg2TsPlayer } from "/player/index.js";
const mediaSource = new URLSearchParams(location.search).get("mediaSource");
const video = document.getElementById("v");
const player = new Mpeg2TsPlayer(video, { mediaSource });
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

async function makeClip() {
  const dir = mkdtempSync(join(tmpdir(), "exp-a-seek-"));
  const out = join(dir, "out.ts");
  await execFileP("ffmpeg", [
    "-v", "error", "-y",
    "-f", "lavfi", "-i", "testsrc2=size=720x480:rate=30000/1001",
    "-f", "lavfi", "-i", "sine=frequency=1000:sample_rate=48000",
    "-t", String(CLIP_SECONDS),
    "-c:v", "mpeg2video", "-b:v", "4M", "-g", "15", "-bf", "2",
    "-c:a", "aac", "-b:a", "128k", "-ar", "48000",
    "-f", "mpegts", out,
  ]);
  const { stdout } = await execFileP("ffprobe", [
    "-v", "error", "-show_entries", "format=duration",
    "-of", "csv=p=0", out,
  ]);
  return { dir, path: out, bytes: readFileSync(out), seconds: Number(stdout) };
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
        return { t: video.currentTime, seeking: video.seeking, paused: video.paused, readyState: video.readyState, buffered, errors: [...window.errors] };
      }),
    };
  } catch (error) {
    await context.close();
    throw error;
  }
}

async function runSeekDuringSeek(browser, server, mediaSource) {
  log(`${mediaSource}: second seek into the old buffer from the first seek's seeking listener`);
  let player;
  try {
    player = await openPlayer(browser, server, mediaSource);
    // 1. Play until the buffer reaches past where the second seek will land.
    const bufferedDeadline = Date.now() + 15_000;
    let snap;
    while (Date.now() < bufferedDeadline) {
      snap = await player.snapshot();
      if (snap.errors.length) return `${mediaSource}: player error: ${snap.errors[0]}`;
      if (snap.t >= 1 && snap.buffered.some(([start, end]) => start <= snap.t && end >= snap.t + SECOND_SEEK_AHEAD_SECONDS + 1)) break;
      await sleep(250);
    }
    if (!(snap.t >= 1)) return `${mediaSource}: playback did not start (${JSON.stringify(snap)})`;

    // 2. Seek outside the buffer, and from its seeking listener seek back into
    // the buffer it is about to throw away.
    const seeks = await player.page.evaluate(({ first, ahead }) => {
      const video = window.video;
      const inBuffer = (time) => {
        for (let i = 0; i < video.buffered.length; i++) {
          if (time >= video.buffered.start(i) && time < video.buffered.end(i)) return true;
        }
        return false;
      };
      const second = video.currentTime + ahead;
      const result = { first, second, firstBuffered: inBuffer(first), secondBuffered: inBuffer(second) };
      video.addEventListener("seeking", () => { video.currentTime = second; }, { once: true });
      video.currentTime = first;
      return result;
    }, { first: FIRST_SEEK_SECONDS, ahead: SECOND_SEEK_AHEAD_SECONDS });
    if (seeks.firstBuffered) return `${mediaSource}: the first seek target ${seeks.first} s was already buffered`;
    if (!seeks.secondBuffered) return `${mediaSource}: the second seek target ${seeks.second.toFixed(2)} s was not buffered`;

    // 3. The second seek ends and playback goes on from where it landed.
    const playDeadline = Date.now() + 15_000;
    while (Date.now() < playDeadline) {
      snap = await player.snapshot();
      if (snap.errors.length) return `${mediaSource}: player error: ${snap.errors[0]}`;
      if (!snap.seeking && !snap.paused && snap.t >= seeks.second + 1) break;
      await sleep(250);
    }
    if (snap.seeking || snap.paused || !(snap.t >= seeks.second + 1)) {
      return `${mediaSource}: playback did not go on from the second seek at ${seeks.second.toFixed(2)} s within 15 s (${JSON.stringify(snap)})`;
    }
    if (!(snap.t < seeks.second + 5)) {
      return `${mediaSource}: playback went on from ${snap.t.toFixed(2)} s, not from the second seek at ${seeks.second.toFixed(2)} s`;
    }
    log(`  PASS: second seek to ${seeks.second.toFixed(2)} s played on to ${snap.t.toFixed(2)} s`);
    return null;
  } finally {
    if (player) await player.close();
  }
}

// Seeks to just past the buffer's end while it is being filled, each on a page of its own.
async function runSeeksPastEdge(browser, server, mediaSource) {
  log(`${mediaSource}: ${EDGE_SEEKS} seeks to just past what is converted`);
  const attempt = async (index) => {
    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      await page.goto(server.origin + "/index.html?mediaSource=" + mediaSource, { timeout: 15_000 });
      return await withTimeout(page.evaluate(async (ahead) => {
        const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        const video = window.video;
        const ends = () => [...Array(video.buffered.length).keys()].map((i) => [video.buffered.start(i), video.buffered.end(i)]);
        video.muted = true;
        while (!(ends().at(-1)?.[1] >= 1.5)) await pause(2);
        void video.play().catch(() => {});
        const target = ends().at(-1)[1] + ahead;
        video.currentTime = target;
        const deadline = performance.now() + 5_000;
        while (performance.now() < deadline) {
          await pause(20);
          if (!video.seeking && video.currentTime > target + 0.8) return null;
        }
        return JSON.stringify({ target, t: video.currentTime, seeking: video.seeking, readyState: video.readyState, buffered: ends(), errors: window.errors });
      }, 0.02 + (index % 8) * 0.15), 25_000, "seek past the edge");
    } finally {
      await context.close();
    }
  };
  const stuck = [];
  // Three at a time keeps the conversion slow enough to be caught at it.
  for (let index = 0; index < EDGE_SEEKS; index += 3) {
    const results = await Promise.all([index, index + 1, index + 2].map(attempt));
    stuck.push(...results.filter((result) => result !== null));
  }
  if (stuck.length) return `${mediaSource}: ${stuck.length} of ${EDGE_SEEKS} seeks past the edge did not play on, the first ${stuck[0]}`;
  log(`  PASS: all ${EDGE_SEEKS} played on`);
  return null;
}

async function main() {
  const clip = await makeClip();
  log(`clip: ${clip.seconds.toFixed(2)} s, ${clip.bytes.length} bytes`);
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
      const failure = await runSeekDuringSeek(browser, server, mediaSource);
      if (failure) failures.push(failure);
      const edge = await runSeeksPastEdge(browser, server, mediaSource);
      if (edge) failures.push(edge);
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
  log("OK seek-during-seek");
}

main().catch((error) => {
  log(`FAIL ${error.stack ?? error}`);
  process.exitCode = 1;
});
