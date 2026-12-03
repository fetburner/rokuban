// Checks that the vendored player follows an input that is still being written.
//
// The server here stands in for a recording in progress: /grow.ts shows a
// prefix of a 40 second transport stream that grows from 25% to 100% over 20
// seconds after the server starts. A control page with follow off has to end
// near the first visible length, and a page with follow on has to read past it.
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
const GROW_SECONDS = 20;
const FIRST_SHARE = 0.25;
const TYPES = { ".js": "text/javascript", ".html": "text/html; charset=utf-8" };

const PAGE = `<!doctype html>
<meta charset="utf-8">
<title>follow</title>
<video id="v" width="640"></video>
<script type="module">
import { Mpeg2TsPlayer } from "/player/index.js";
const follow = new URLSearchParams(location.search).get("follow") === "1";
const video = document.getElementById("v");
const player = new Mpeg2TsPlayer(video, { follow });
window.video = video;
window.player = player;
window.seekables = [];
window.ended = false;
window.errors = [];
player.addEventListener("seekable", (e) => window.seekables.push(e.detail.duration));
player.addEventListener("error", (e) => window.errors.push(String(e.detail.error)));
video.addEventListener("ended", () => { window.ended = true; });
window.loaded = player.load("/grow.ts").then(() => "opened", (e) => "error: " + e.message);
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
  const dir = mkdtempSync(join(tmpdir(), "exp-a-follow-"));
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

// One server per scenario, so that the growth clock starts when that scenario does.
function startServer(clip) {
  const startedAt = Date.now();
  const visibleBytes = () => {
    const share = Math.min(
      1,
      FIRST_SHARE + ((1 - FIRST_SHARE) * (Date.now() - startedAt)) / (GROW_SECONDS * 1000),
    );
    return Math.floor(clip.bytes.length * share);
  };
  const growing = (req, res) => {
    const size = visibleBytes();
    res.setHeader("Content-Type", "video/MP2T");
    res.setHeader("Accept-Ranges", "bytes");
    res.setHeader("Cache-Control", "no-store");
    const range = req.headers.range;
    if (!range) {
      res.writeHead(200, { "Content-Length": size });
      res.end(clip.bytes.subarray(0, size));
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
    if (url.pathname === "/grow.ts") {
      growing(req, res);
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
        startedAt,
        close: () => server.close(),
      });
    });
  });
}

async function openPlayer(browser, server, follow) {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    page.on("pageerror", (error) => log("  page error: " + error.message));
    await page.goto(server.origin + "/index.html?follow=" + (follow ? 1 : 0), { timeout: 15_000 });
    const loaded = await withTimeout(page.evaluate(() => window.loaded), 15_000, "player.load");
    if (loaded !== "opened") throw new Error("load failed: " + loaded);
    await withTimeout(page.evaluate(async () => { window.video.muted = true; await window.video.play(); }), 15_000, "video.play");
    return {
      page,
      close: () => context.close(),
      snapshot: () => page.evaluate(() => ({ t: window.video.currentTime, seekables: [...window.seekables], ended: window.ended, errors: [...window.errors] })),
    };
  } catch (error) {
    await context.close();
    throw error;
  }
}

async function runControl(browser, clip, total) {
  log("control: follow=false, expect an end near the first visible length");
  const server = await startServer(clip);
  let player;
  try {
    player = await openPlayer(browser, server, false);
    const deadline = Date.now() + 40_000;
    let snap;
    while (Date.now() < deadline) {
      snap = await player.snapshot();
      if (snap.ended || snap.errors.length) break;
      await sleep(250);
    }
    if (!snap?.ended) return `control: no ended event within 40 s (playhead ${snap?.t})`;
    if (!(snap.t < 0.6 * total)) return `control: ended at ${snap.t.toFixed(2)} s, not under 60% of ${total.toFixed(2)} s`;
    log(`  PASS control: ended at ${snap.t.toFixed(2)} s (total ${total.toFixed(2)} s)`);
    return null;
  } finally {
    if (player) await player.close();
    server.close();
  }
}

async function runFollow(browser, clip) {
  log("follow: follow=true across a growing input");
  const server = await startServer(clip);
  let player;
  try {
    player = await openPlayer(browser, server, true);
    // 1. Playback passes the first visible length.
    const passDeadline = Date.now() + 30_000;
    let snap = await player.snapshot();
    let first = null;
    while (Date.now() < passDeadline) {
      snap = await player.snapshot();
      if (snap.errors.length) return `follow: player error: ${snap.errors[0]}`;
      if (first === null && snap.seekables.length) first = snap.seekables[0];
      if (first !== null && snap.t > first + 5) break;
      await sleep(250);
    }
    if (first === null) return "follow: no seekable duration was reported";
    if (!(snap.t > first + 5)) return `follow: playhead stopped at ${snap.t.toFixed(2)} s, first visible length ${first.toFixed(2)} s`;
    log(`  PASS 1: playhead ${snap.t.toFixed(2)} s > first visible ${first.toFixed(2)} s + 5 s`);

    // 2. The length grows: a later seekable is longer than the first.
    // Wait until the input is fully visible and playback is far enough in that
    // the end is about to be reached, so step 3 can wait for ended.
    const grownDeadline = Date.now() + 60_000;
    while (Date.now() < grownDeadline) {
      snap = await player.snapshot();
      if (snap.errors.length) return `follow: player error: ${snap.errors[0]}`;
      const fullyVisible = Date.now() - server.startedAt >= GROW_SECONDS * 1000 + 1000;
      if (fullyVisible && snap.t >= CLIP_SECONDS * 0.7) break;
      await sleep(250);
    }
    const fullyVisible = Date.now() - server.startedAt >= GROW_SECONDS * 1000 + 1000;
    if (!fullyVisible) return "follow: input did not become fully visible before the deadline";
    if (!(snap.t >= CLIP_SECONDS * 0.7)) return `follow: playhead stalled at ${snap.t.toFixed(2)} s before 70% of the clip`;
    const longer = snap.seekables.slice(1).filter((duration) => duration > first);
    if (longer.length === 0) return `follow: seekable durations ${JSON.stringify(snap.seekables)} never grew past ${first.toFixed(2)} s`;
    log(`  PASS 2: seekable durations ${JSON.stringify(snap.seekables.map((d) => +d.toFixed(2)))}`);

    // 3. Once following is off, the conversion ends at the last byte and playback ends with it.
    await player.page.evaluate(() => {
      window.player.follow = false;
    });
    const offAt = Date.now();
    const endDeadline = offAt + 15_000;
    while (Date.now() < endDeadline) {
      snap = await player.snapshot();
      if (snap.ended) break;
      await sleep(250);
    }
    if (!snap.ended) return `follow: no ended event within 15 s of follow=false (playhead ${snap.t.toFixed(2)} s)`;
    log(`  PASS 3: ended ${((Date.now() - offAt) / 1000).toFixed(1)} s after follow=false (playhead ${snap.t.toFixed(2)} s)`);
    return null;
  } finally {
    if (player) await player.close();
    server.close();
  }
}

async function main() {
  const clip = await makeClip();
  log(`clip: ${clip.seconds.toFixed(2)} s, ${clip.bytes.length} bytes`);
  const chromePath = process.env.MPEG2TOH264_CHROME_PATH;
  const headless = process.env.MPEG2TOH264_HEADLESS === "1";
  const browser = await chromium.launch(
    chromePath
      ? { executablePath: chromePath, headless }
      : { channel: "chrome", headless: false },
  );
  const failures = [];
  try {
    const control = await runControl(browser, clip, clip.seconds);
    if (control) failures.push(control);
    const follow = await runFollow(browser, clip);
    if (follow) failures.push(follow);
  } finally {
    await browser.close();
    rmSync(clip.dir, { recursive: true, force: true });
  }
  if (failures.length) {
    for (const failure of failures) log(`FAIL ${failure}`);
    process.exitCode = 1;
    return;
  }
  log("OK follow");
}

main().catch((error) => {
  log(`FAIL ${error.stack ?? error}`);
  process.exitCode = 1;
});
