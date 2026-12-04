// Checks that the vendored player puts presentation time zero on the first video picture.
//
// Synthetic mode (no arguments): ffmpeg makes a 12 second transport stream whose sound starts
// about half a second before its picture, and whose every frame shows its own number as a row of
// black and white blocks. The player is asked for frame k at (k + 0.5) / 25 s, paused there, and
// the number read back from the displayed frame has to be k. The seekable length has to match the
// picture span to within one frame.
//
// Recording mode (--recording FILE --boundaries MS,MS,... --out DIR): for each boundary, the player
// makes the seek the frontend makes (chapterBoundaryMsToSeekSeconds in web/src/lib/chapters.ts),
// the displayed frame is taken at 320x180, and it is compared with the decoded frames around the
// boundary's own frame. The offset of the best match is reported in frames. Frames and images go
// under --out and nothing leaves the machine.
//
// Needs ffmpeg/ffprobe, Google Chrome, and `corepack pnpm install` in web/.
// MPEG2TOH264_PLAYER_DIST overrides the player build under test (used to check that this script
// fails on a broken build). MPEG2TOH264_CHROME_PATH and MPEG2TOH264_HEADLESS opt into a headless
// or explicit Chrome for Linux CI.
import { execFile } from "node:child_process";
import { closeSync, createReadStream, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { chromium } from "playwright";

const execFileP = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const distDir = resolve(process.env.MPEG2TOH264_PLAYER_DIST ?? join(here, "../player/dist"));
const TYPES = { ".js": "text/javascript", ".html": "text/html; charset=utf-8" };

const FPS = 25;
const SYNTH_FRAMES = 12 * FPS;
const SYNTH_WIDTH = 320;
const SYNTH_HEIGHT = 240;
const MARK_COLUMNS = 12;
const MARK_WIDTH = 20;
const MARK_HEIGHT = 40;
// Start, the second frame, the middle, and the end, as the spec asks.
const SYNTH_KS = [0, 1, 2, 149, 150, 287, 298];
// The frontend's frame length (web/src/lib/chapters.ts FRAME_SECONDS), which is what a boundary is quantised to.
const FRAME_SECONDS = 1001 / 30000;
const REF_WIDTH = 320;
const REF_HEIGHT = 180;
const REF_HALF_WINDOW = 2;
const MAX_OFFSET_FRAMES = 1;
// Two references this close are the same picture: re-encoded copies of one picture measure 0.04-0.19 apart, different pictures tens apart.
const IDENTICAL_MAE = 0.5;
// A 1080i recording opens far slower than the synthetic clip; 30 s timed out.
const LOAD_TIMEOUT_MS = 180_000;

const PAGE = `<!doctype html>
<meta charset="utf-8">
<title>time zero</title>
<video id="v" width="320" muted playsinline></video>
<script type="module">
import { Mpeg2TsPlayer } from "/player/index.js";
const params = new URLSearchParams(location.search);
const video = document.getElementById("v");
const player = new Mpeg2TsPlayer(video, { zeroAtFirstVideo: params.get("zero") !== "0" });
const canvas = document.createElement("canvas");
const context = canvas.getContext("2d", { willReadFrequently: true });
window.video = video;
window.seekable = null;
window.errors = [];
player.addEventListener("seekable", (e) => { window.seekable = e.detail.duration; });
player.addEventListener("error", (e) => window.errors.push(String(e.detail.error)));
window.loaded = player.load("/input.ts").then(() => "opened", (e) => "error: " + e.message);
// Seek, let the frame at that time be shown, pause, and return its luminance.
window.grab = async (seconds, width, height) => {
  canvas.width = width;
  canvas.height = height;
  // Paused first, so no frame is shown between the seek and the capture.
  video.pause();
  const seeked = new Promise((done, fail) => {
    const timer = setTimeout(() => fail(new Error("seek to " + seconds + " s did not finish while paused")), 20000);
    video.addEventListener("seeked", () => { clearTimeout(timer); done(); }, { once: true });
  });
  // The frame callback is armed before the seek, because a paused seek presents its frame before it finishes.
  const shown = new Promise((done, fail) => {
    const timer = setTimeout(() => fail(new Error("no frame was presented at " + seconds + " s while paused")), 5000);
    video.requestVideoFrameCallback((now, metadata) => { clearTimeout(timer); done(metadata.mediaTime); });
  });
  video.currentTime = seconds;
  await seeked;
  const mediaTime = await shown;
  context.drawImage(video, 0, 0, width, height);
  const { data } = context.getImageData(0, 0, width, height);
  const gray = new Uint8Array(width * height);
  for (let i = 0; i < gray.length; i++) {
    gray[i] = (data[4 * i] * 299 + data[4 * i + 1] * 587 + data[4 * i + 2] * 114) / 1000;
  }
  return { gray: Array.from(gray), mediaTime };
};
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
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(label + " timed out after " + ms + " ms")), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function ffprobeLines(args) {
  const { stdout } = await execFileP("ffprobe", ["-v", "error", ...args]);
  return stdout.split("\n").filter((line) => line.length > 0);
}

// The stream's first packet on each kind: the sound and the picture's own timestamps, in 90 kHz ticks.
async function firstPts(file, kind) {
  const [line] = await ffprobeLines([
    "-select_streams", kind, "-show_entries", "packet=pts", "-of", "csv=p=0", "-read_intervals", "%+#1", file,
  ]);
  return Number(line);
}

async function makeSynthetic(file) {
  // The picture's clock starts after the sound's, which is what the 0.5 s offset does.
  await execFileP("ffmpeg", [
    "-v", "error", "-y",
    "-itsoffset", "0.5",
    "-f", "lavfi",
    "-i", `color=c=black:s=${SYNTH_WIDTH}x${SYNTH_HEIGHT}:r=${FPS},geq=lum='if(lt(Y\\,${MARK_HEIGHT})\\,255*mod(floor(N/pow(2\\,floor(X/${MARK_WIDTH})))\\,2)\\,128)':cb=128:cr=128,format=yuv420p`,
    "-f", "lavfi", "-i", "sine=frequency=1000:sample_rate=48000",
    // -t counts the output clock, from which the picture is 0.5 s late, so it
    // runs that much longer to hold SYNTH_FRAMES pictures.
    "-t", String(SYNTH_FRAMES / FPS + 0.5),
    "-c:v", "mpeg2video", "-b:v", "4M", "-g", "15", "-bf", "2",
    "-c:a", "aac", "-b:a", "128k", "-ar", "48000",
    "-f", "mpegts", file,
  ]);
}

// The video packets of a file, in file order: byte position, PTS (NaN when absent) and whether
// the packet opens on an intra picture. JSON, because ffprobe's CSV puts the fields in section
// order, not in the order they were asked for.
async function videoPackets(file) {
  const { stdout } = await execFileP("ffprobe", [
    "-v", "error", "-select_streams", "v:0", "-show_entries", "packet=pts,pos,flags", "-of", "json", file,
  ]);
  return JSON.parse(stdout).packets.map((packet) => ({
    pos: Number(packet.pos),
    pts: packet.pts === undefined ? NaN : Number(packet.pts),
    key: packet.flags.includes("K"),
  }));
}

// The video frames of a file, as their PTS and picture type, in the order ffprobe lists them.
async function videoFrames(file) {
  const lines = await ffprobeLines([
    "-select_streams", "v:0", "-show_entries", "frame=pts,pict_type", "-of", "csv=p=0", file,
  ]);
  return lines
    .map((line) => {
      const [pts, type] = line.split(",");
      return { pts: Number(pts), type };
    })
    .filter((frame) => Number.isFinite(frame.pts));
}

// A copy of the clip from byte `at` on, behind the program association (PID 0) and the program map
// (PID 0x1000, where ffmpeg puts it) that the clip carries near its start, so a session can find
// the streams there.
function cutClip(file, at, out) {
  const data = readFileSync(file);
  const pid = (at) => ((data[at + 1] & 0x1f) << 8) | data[at + 2];
  const first = new Map();
  for (let packet = 0; packet + 188 <= Math.min(data.length, 200 * 188); packet += 188) {
    if ((pid(packet) === 0 || pid(packet) === 0x1000) && !first.has(pid(packet))) {
      first.set(pid(packet), data.subarray(packet, packet + 188));
    }
  }
  if (first.size < 2) throw new Error("the clip has no program association and program map near its start");
  writeFileSync(out, Buffer.concat([first.get(0), first.get(0x1000), data.subarray(at)]));
}

// Cut variants: a clip that starts on a P picture, and one that starts on the second intra picture,
// whose leading B pictures refer to a group the file does not have. Each is checked the way the
// synthetic clip is, against the timestamps of its own packets. A frame's number is its PTS relative
// to the first frame of the original clip, in frames.
//
// Each cut is checked before it is played: the first packet of the cut file must be what the
// variant's label says, and the cut must have the leading pictures the variant is about. A cut that
// does not match its label is an error, not a pass.
async function checkCut(label, file) {
  const packets = await videoPackets(file);
  const head = packets.slice(0, 4).map((p) => `pts ${p.pts} ${p.key ? "K" : "-"}`);
  log(`  ${label}: first video packets ${head.join(", ")}`);
  const [first] = packets;
  if (label === "starts on a P picture") {
    if (first.key) throw new Error(`${label}: the cut's first video packet is intra (pts ${first.pts})`);
    return;
  }
  if (!first.key) throw new Error(`${label}: the cut's first video packet is not intra (pts ${first.pts})`);
  // The leading B pictures come after the intra picture in the file, before the next intra picture,
  // and display before it.
  const nextIntra = packets.findIndex((p, i) => i > 0 && p.key);
  const span = packets.slice(1, nextIntra < 0 ? undefined : nextIntra);
  if (!span.some((p) => Number.isFinite(p.pts) && p.pts < first.pts)) {
    throw new Error(`${label}: no picture before the next intra picture displays before its pts ${first.pts}`);
  }
}

async function variants(browser) {
  const dir = mkdtempSync(join(tmpdir(), "time-zero-cut-"));
  const original = join(dir, "marks.ts");
  const failures = [];
  try {
    await makeSynthetic(original);
    const frameTicks = 90000 / FPS;
    // The first frame of the original clip is frame 0 of the marks.
    const origin = Math.min(...(await videoFrames(original)).map((frame) => frame.pts));
    const packets = await videoPackets(original);
    const firstP = packets.findIndex((packet) => !packet.key);
    const secondIntra = packets.filter((packet) => packet.key)[1];
    const cuts = [
      ["starts on a P picture", packets[firstP]],
      ["starts on an intra picture with leading B pictures", secondIntra],
    ];
    for (const [label, packet] of cuts) {
      const file = join(dir, `${label.replace(/\W+/g, "-")}.ts`);
      cutClip(original, packet.pos, file);
      await checkCut(label, file);
      const first = await firstPts(file, "v:0");
      // Frames that display from the first intra picture on, which are the ones the session can show.
      const frames = await videoFrames(file);
      const intra = frames.find((frame) => frame.type === "I").pts;
      const eligible = frames.filter((frame) => frame.pts >= intra).sort((a, b) => a.pts - b.pts);
      const picks = [0, 1, 2, Math.floor(eligible.length / 2), eligible.length - 2].map((i) => eligible[i]);
      // The first pick is the cut's own intra picture (when the cut starts on one), which displays at the cut's start.
      if (label !== "starts on a P picture" && picks[0].pts !== intra) throw new Error(`${label}: the first pick is not the intra picture`);
      const served = await startServer(file);
      try {
        const { page, close } = await openPage(browser, served.origin, true);
        try {
          for (const pick of picks) {
            const seconds = (pick.pts - first) / 90000 + 0.5 / FPS;
            const { gray, mediaTime } = await page.evaluate(([s, w, h]) => window.grab(s, w, h), [seconds, SYNTH_WIDTH, SYNTH_HEIGHT]);
            const want = Math.round((pick.pts - origin) / frameTicks);
            const got = readMarks(gray, SYNTH_WIDTH);
            if (got !== want) failures.push(`${label}: frame ${want} at ${seconds.toFixed(3)} s shows ${got}`);
            else log(`  PASS ${label}: frame ${want} at ${seconds.toFixed(3)} s, shown at ${mediaTime.toFixed(3)} s`);
          }
        } finally {
          await close();
        }
      } finally {
        served.close();
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return failures;
}

// Read the frame number the blocks of a synthetic frame spell out.
function readMarks(gray, width) {
  let value = 0;
  for (let column = 0; column < MARK_COLUMNS; column++) {
    const cx = column * MARK_WIDTH + MARK_WIDTH / 2;
    const cy = MARK_HEIGHT / 2;
    let sum = 0;
    for (let y = cy - 2; y <= cy + 2; y++) for (let x = cx - 2; x <= cx + 2; x++) sum += gray[y * width + x];
    if (sum / 25 >= 128) value |= 1 << column;
  }
  return value;
}

// Serve a file with byte ranges, which is what the player reads with.
function serveFile(req, res, file) {
  const { size } = statSync(file);
  res.setHeader("Content-Type", "video/MP2T");
  res.setHeader("Accept-Ranges", "bytes");
  const range = req.headers.range;
  if (!range) {
    res.writeHead(200, { "Content-Length": size });
    createReadStream(file).pipe(res);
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
  res.writeHead(206, { "Content-Range": `bytes ${start}-${end}/${size}`, "Content-Length": end - start + 1 });
  createReadStream(file, { start, end }).pipe(res);
}

function startServer(file) {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    if (url.pathname === "/index.html") {
      res.writeHead(200, { "Content-Type": TYPES[".html"] }).end(PAGE);
      return;
    }
    if (url.pathname === "/input.ts") {
      serveFile(req, res, file);
      return;
    }
    if (url.pathname.startsWith("/player/")) {
      const path = resolve(distDir, url.pathname.slice("/player/".length));
      if (!path.startsWith(distDir + sep)) {
        res.writeHead(403).end();
        return;
      }
      try {
        const body = await readFile(path);
        res.writeHead(200, { "Content-Type": TYPES[extname(path)] ?? "application/octet-stream" }).end(body);
      } catch {
        res.writeHead(404).end();
      }
      return;
    }
    res.writeHead(404).end();
  });
  return new Promise((listening) => {
    server.listen(0, "127.0.0.1", () => {
      listening({ origin: `http://127.0.0.1:${server.address().port}`, close: () => server.close() });
    });
  });
}

// Open the page with the player loaded. `zero` is what the page asks the player for.
async function openPage(browser, origin, zero) {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    page.on("pageerror", (error) => log("  page error: " + error.message));
    await page.goto(origin + "/index.html?zero=" + (zero ? 1 : 0), { timeout: 15_000 });
    // A 1080i recording takes well over the synthetic clip's time to open.
    const loaded = await withTimeout(page.evaluate(() => window.loaded), LOAD_TIMEOUT_MS, "player.load");
    if (loaded !== "opened") throw new Error("load failed: " + loaded);
    return { page, close: () => context.close() };
  } catch (error) {
    await context.close();
    throw error;
  }
}

// Returns the length the player reported in its seekable event, and the length the video element
// itself reports (seekable.end(0) - seekable.start(0)), which is the value the frontend reads.
async function waitForSeekable(page) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const { event, element, errors } = await page.evaluate(() => {
      const ranges = document.getElementById("v").seekable;
      return {
        event: window.seekable,
        element: ranges.length ? ranges.end(0) - ranges.start(0) : null,
        errors: [...window.errors],
      };
    });
    if (errors.length) throw new Error("player error: " + errors[0]);
    if (event !== null) return { event, element };
    await sleep(250);
  }
  return null;
}

async function synthetic(browser) {
  const dir = mkdtempSync(join(tmpdir(), "time-zero-"));
  const file = join(dir, "marks.ts");
  const failures = [];
  const server = await startServer(file);
  try {
    await makeSynthetic(file);
    const sound = await firstPts(file, "a:0");
    const picture = await firstPts(file, "v:0");
    log(`synthetic: sound starts ${((picture - sound) / 90000).toFixed(4)} s before the picture`);
    const { page, close } = await openPage(browser, server.origin, true);
    try {
      for (const k of SYNTH_KS) {
        const { gray, mediaTime } = await page.evaluate(([seconds, w, h]) => window.grab(seconds, w, h), [(k + 0.5) / FPS, SYNTH_WIDTH, SYNTH_HEIGHT]);
        const shown = readMarks(gray, SYNTH_WIDTH);
        if (shown !== k) failures.push(`frame ${k} at ${((k + 0.5) / FPS).toFixed(3)} s shows ${shown}`);
        else log(`  PASS frame ${k} at ${((k + 0.5) / FPS).toFixed(3)} s, shown at ${mediaTime.toFixed(3)} s`);
      }
      const seekable = await waitForSeekable(page);
      const span = SYNTH_FRAMES / FPS;
      // The judged value is the video element's own range, which the frontend reads. The event's value is logged next to it.
      // The length ends on the last picture's start, one frame short of its end; one 90 kHz tick of rounding is allowed on top.
      if (seekable === null || seekable.element === null) failures.push("no seekable range was reported");
      else {
        const { event, element } = seekable;
        const detail = `element ${element.toFixed(3)} s, event ${event.toFixed(3)} s, picture span ${span.toFixed(3)} s`;
        if (Math.abs(element - span) > 1 / FPS + 1 / 90000) failures.push(`seekable ${detail}`);
        else log(`  PASS seekable ${detail}`);
      }
    } finally {
      await close();
    }
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
  return failures;
}

// The 33-bit PTS clock wraps every 2^33 ticks (about 26.5 hours). A frame's offset from the first
// picture is taken around the wrap, so a recording that crosses it keeps its frames in order.
const WRAP = 2 ** 33;
const FRAME_TICKS = FRAME_SECONDS * 90000;

function unwrapOffset(raw, first) {
  return ((((raw - first + WRAP / 2) % WRAP) + WRAP) % WRAP) - WRAP / 2;
}

// The decoded frames with the given PTS values, scaled to the comparison size, keyed by the PTS as
// the stream has it (wrapped). ffmpeg writes the selected frames in time order, so they are read
// back in offset order.
async function referenceFrames(file, frames) {
  const unique = [...new Map(frames.map((f) => [f.raw, f])).values()].sort((a, b) => a.rel - b.rel);
  const select = unique.map((f) => `eq(pts,${f.raw})`).join("+");
  const out = join(mkdtempSync(join(tmpdir(), "time-zero-ref-")), "refs.gray");
  // -copyts keeps the stream's own timestamps, which the select compares against.
  await execFileP("ffmpeg", [
    "-v", "error", "-y", "-copyts", "-i", file,
    "-vf", `select='${select}',scale=${REF_WIDTH}:${REF_HEIGHT}`,
    "-fps_mode", "passthrough", "-f", "rawvideo", "-pix_fmt", "gray", out,
  ]);
  const all = readFileSync(out);
  rmSync(dirname(out), { recursive: true, force: true });
  const size = REF_WIDTH * REF_HEIGHT;
  if (all.length !== unique.length * size) {
    throw new Error(`ffmpeg returned ${all.length / size} reference frames for ${unique.length} asked for`);
  }
  const map = new Map();
  unique.forEach((f, index) => map.set(f.raw, all.subarray(index * size, (index + 1) * size)));
  return map;
}

function meanAbsoluteError(a, b) {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += Math.abs(a[i] - b[i]);
  return sum / a.length;
}

function writePgm(path, width, height, pixels) {
  writeFileSync(path, Buffer.concat([Buffer.from(`P5\n${width} ${height}\n255\n`), Buffer.from(pixels)]));
}

async function recording(browser, file, boundaries, outDir) {
  // A recording opens on its PAT. A file cut from the middle of one can carry video before its
  // first program map: ffprobe goes back for it, while the player cannot yet tell it is video, so
  // the two time zeros part and every frame is misjudged by the same few frames.
  const head = Buffer.alloc(3);
  const fd = openSync(file, "r");
  try {
    readSync(fd, head, 0, 3, 0);
  } finally {
    closeSync(fd);
  }
  if (head[0] !== 0x47 || (((head[1] & 0x1f) << 8) | head[2]) !== 0) {
    throw new Error(`${file} does not begin with a PAT: pass a whole recording, not a cut from its middle`);
  }
  mkdirSync(outDir, { recursive: true });
  const first = await firstPts(file, "v:0");
  const frames = (await ffprobeLines(["-select_streams", "v:0", "-show_entries", "frame=pts", "-of", "csv=p=0", file]))
    .filter((line) => /^\d+$/.test(line))
    .map((line) => ({ raw: Number(line), rel: unwrapOffset(Number(line), first) }))
    .sort((a, b) => a.rel - b.rel);
  if (frames.length === 0) throw new Error("the recording has no video frames");
  log(`recording: ${frames.length} video frames, first picture PES at ${first}`);

  const nearest = (position) =>
    frames.reduce((best, f) => (Math.abs(f.rel - position) < Math.abs(best.rel - position) ? f : best));
  // Each boundary needs the five frames n-2..n+2 of the grid, and each must be a real picture of the
  // recording: the nearest one may be at most half a frame from its grid position.
  const plan = boundaries.map((ms) => {
    const frame = Math.max(0, Math.round(ms / (FRAME_SECONDS * 1000)));
    const problems = [];
    const window = [];
    for (let j = -REF_HALF_WINDOW; j <= REF_HALF_WINDOW; j++) {
      const position = (frame + j) * FRAME_TICKS;
      const f = nearest(position);
      const gap = (f.rel - position) / FRAME_TICKS;
      if (Math.abs(gap) > 0.5) {
        problems.push(`frame ${frame + j} is not in the recording (nearest picture is ${gap.toFixed(2)} frames away)`);
      } else {
        window.push({ j, frame: f });
      }
    }
    return { ms, frame, problems, window, seek: (frame + 0.5) * FRAME_SECONDS };
  });
  const failures = plan.filter((p) => p.problems.length).map((p) => `boundary ${p.ms} ms: ${p.problems.join("; ")}`);
  const valid = plan.filter((p) => p.problems.length === 0);
  if (valid.length === 0) return failures;
  const refs = await referenceFrames(file, valid.flatMap((p) => p.window.map((w) => w.frame)));

  const server = await startServer(file);
  try {
    const { page, close } = await openPage(browser, server.origin, true);
    try {
      for (const p of valid) {
        const shot = await page.evaluate(([s, w, h]) => window.grab(s, w, h), [p.seek, REF_WIDTH, REF_HEIGHT]);
        const gray = Uint8Array.from(shot.gray);
        const { mediaTime } = shot;
        // The media time is a single-precision value (a frame start near 90 s is off by a few microseconds), so the bounds allow 0.1 ms.
        const inside = mediaTime >= p.frame * FRAME_SECONDS - 1e-4 && mediaTime < (p.frame + 1) * FRAME_SECONDS - 1e-4;
        log(
          `  boundary ${p.ms} ms: shown at ${mediaTime.toFixed(4)} s, frame ${p.frame} is [${(p.frame * FRAME_SECONDS).toFixed(4)}, ${((p.frame + 1) * FRAME_SECONDS).toFixed(4)}) s: ${inside ? "inside" : "outside"}`,
        );
        writePgm(join(outDir, `b${p.ms}-browser.pgm`), REF_WIDTH, REF_HEIGHT, gray);
        const scores = p.window.map(({ j, frame }) => {
          const ref = refs.get(frame.raw);
          writePgm(join(outDir, `b${p.ms}-ref${j}.pgm`), REF_WIDTH, REF_HEIGHT, ref);
          return { offset: j, error: meanAbsoluteError(gray, ref), ref };
        });
        scores.sort((a, b) => a.error - b.error);
        const [top] = scores;
        const signed = (j) => `${j >= 0 ? "+" : ""}${j}`;
        // The references that are the same picture as the best one cannot be told apart by pixels, so the
        // offset is taken as the one nearest zero among them.
        const group = scores.filter((s) => s === top || meanAbsoluteError(top.ref, s.ref) <= IDENTICAL_MAE);
        const reported = group.reduce((a, b) => (Math.abs(b.offset) < Math.abs(a.offset) ? b : a));
        const outside = scores.find((s) => !group.includes(s));
        const groupOffsets = group.map((s) => s.offset).sort((a, b) => a - b).map(signed).join("/");
        log(
          `  boundary ${p.ms} ms: frame ${p.frame}, best ${signed(reported.offset)} frames (MAE ${top.error.toFixed(2)}), ` +
            (group.length > 1 ? `${groupOffsets} identical, ` : "") +
            `outside best ${outside ? `${signed(outside.offset)} (MAE ${outside.error.toFixed(2)})` : "none"}`,
        );
        if (Math.abs(reported.offset) > MAX_OFFSET_FRAMES) failures.push(`boundary ${p.ms} ms is ${reported.offset} frames off`);
      }
    } finally {
      await close();
    }
  } finally {
    server.close();
  }
  return failures;
}

async function main() {
  const args = process.argv.slice(2);
  const option = (name) => {
    const at = args.indexOf(name);
    return at >= 0 ? args[at + 1] : undefined;
  };
  const recordingFile = option("--recording");
  const chromePath = process.env.MPEG2TOH264_CHROME_PATH;
  const headless = process.env.MPEG2TOH264_HEADLESS === "1";
  const browser = await chromium.launch(
    chromePath ? { executablePath: chromePath, headless } : { channel: "chrome", headless: false },
  );
  let failures;
  try {
    if (recordingFile) {
      const boundaries = (option("--boundaries") ?? "").split(",").filter(Boolean).map(Number);
      const outDir = option("--out");
      if (boundaries.length === 0 || !outDir) throw new Error("--recording needs --boundaries MS,... and --out DIR");
      failures = await recording(browser, resolve(recordingFile), boundaries, resolve(outDir));
    } else {
      failures = [...(await synthetic(browser)), ...(await variants(browser))];
    }
  } finally {
    await browser.close();
  }
  if (failures.length) {
    for (const failure of failures) log(`FAIL ${failure}`);
    process.exitCode = 1;
    return;
  }
  log("OK time-zero");
}

main().catch((error) => {
  log(`FAIL ${error.stack ?? error}`);
  process.exitCode = 1;
});
