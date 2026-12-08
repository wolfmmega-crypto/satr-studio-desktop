/**
 * End-to-end run of the built PWA (site/) in headless Chromium:
 * import -> cards -> WebCodecs + WebGL2 export -> mp4-patcher -> download, then the file is checked with ffprobe.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { serve } from "./server.mjs";

const require = createRequire(import.meta.url);
const SITE = join(import.meta.dirname, "..", "..", "site");
const work = join(tmpdir(), "satr-web-e2e");
mkdirSync(work, { recursive: true });

function loadPlaywright() {
  try {
    return require("playwright");
  } catch {
    const root = execFileSync("npm", ["root", "-g"], { encoding: "utf8" }).trim();
    return require(join(root, "playwright"));
  }
}

function hasFfmpeg() {
  try {
    execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function clip(name, { w, h, fps, seconds, rotate }) {
  const out = join(work, name);
  const final = rotate ? join(work, `r-${name}`) : out;
  if (existsSync(final)) return final;
  const args = ["-v", "error", "-y", "-f", "lavfi", "-i", `testsrc2=size=${w}x${h}:rate=${fps}:duration=${seconds}`, "-f", "lavfi", "-i", `sine=frequency=440:duration=${seconds}:sample_rate=48000`];
  args.push("-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "128k", "-shortest");
  args.push(out);
  execFileSync("ffmpeg", args);
  if (rotate) {
    execFileSync("ffmpeg", ["-v", "error", "-y", "-display_rotation", String(rotate), "-i", out, "-c", "copy", final]);
  }
  return out;
}

const probeJson = (f) => JSON.parse(execFileSync("ffprobe", ["-v", "error", "-show_streams", "-show_format", "-of", "json", f], { encoding: "utf8" }));
const countFrames = (f) => Number(execFileSync("ffprobe", ["-v", "error", "-count_frames", "-select_streams", "v:0", "-show_entries", "stream=nb_read_frames", "-of", "csv=p=0", f], { encoding: "utf8" }).trim());
const decodeErrors = (f) => execFileSync("ffmpeg", ["-v", "error", "-i", f, "-f", "null", "-"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

function atoms(buf) {
  const out = [];
  for (let o = 0; o + 8 <= buf.length; ) {
    let size = buf.readUInt32BE(o);
    const type = buf.toString("latin1", o + 4, o + 8);
    if (size === 1) size = Number(buf.readBigUInt64BE(o + 8));
    if (size === 0) size = buf.length - o;
    out.push(type);
    o += size;
  }
  return out;
}

function hasPlaywright() {
  try {
    loadPlaywright();
    return true;
  } catch {
    return false;
  }
}

const run = hasFfmpeg() && hasPlaywright() ? describe : describe.skip;

run("web / iOS PWA engine", () => {
  let browser, site, page;

  beforeAll(async () => {
    const { chromium } = loadPlaywright();
    site = await serve(SITE, { license: { customer: "E2E", plan: "pro", expires_at: null } });
    browser = await chromium.launch();
  });

  afterAll(async () => {
    await browser?.close();
    site?.server.close();
  });

  async function open() {
    const ctx = await browser.newContext({ acceptDownloads: true });
    page = await ctx.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(site.url + "/");
    await page.waitForSelector("#recipeGrid button");
    return { ctx, errors };
  }

  async function activate() {
    await page.click("#licenseChip");
    await page.fill("#licenseKey", "SATR-AB12-CD34-EF56");
    await page.click("#btnActivate");
    await page.waitForSelector("#licenseChip.on");
  }

  async function importClip(path) {
    const chooser = page.waitForEvent("filechooser");
    await page.click("#btnImport");
    await (await chooser).setFiles(path);
    await page.waitForSelector("#sourceInfo:not([hidden])");
  }

  async function exportAndSave(name) {
    await page.click("#btnExport");
    await page.waitForSelector("#report:not([hidden])", { timeout: 170_000 });
    const dl = page.waitForEvent("download");
    await page.click("#btnDownload");
    const download = await dl;
    expect(download.suggestedFilename()).toMatch(/-satr\.mp4$/);
    const out = join(work, name);
    await download.saveAs(out);
    const data = readFileSync(out);
    return { out, data };
  }

  it("balanced: Satr look, shield and faststart on a 30 fps portrait clip", async () => {
    const src = clip("w30.mp4", { w: 360, h: 640, fps: 30, seconds: 2 });
    const { ctx, errors } = await open();
    await activate();
    await importClip(src);
    expect(await page.textContent("#srcStats")).toContain("360x640");
    const { out, data } = await exportAndSave("w30-out.mp4");

    const top = atoms(data);
    expect(top[0]).toBe("ftyp");
    expect(top.indexOf("moov")).toBeLessThan(top.indexOf("mdat"));
    expect(data.toString("latin1", 8, 12)).toBe("isom");
    expect(data.includes(Buffer.from("colrnclx", "latin1"))).toBe(true);
    expect(data.includes(Buffer.from("Satr Studio", "latin1"))).toBe(true);

    const p = probeJson(out);
    const v = p.streams.find((s) => s.codec_type === "video");
    expect(v.codec_name).toBe("h264");
    expect([v.width, v.height]).toEqual([360, 640]);
    expect(v.color_primaries).toBe("bt709");
    expect(p.streams.filter((s) => s.codec_type === "audio").length).toBeGreaterThanOrEqual(1);
    expect(Math.abs(Number(p.format.duration) - 2)).toBeLessThan(0.15);
    expect(countFrames(out)).toBe(60);
    expect(decodeErrors(out)).toBe("");

    const score = await page.textContent("#reportScore");
    expect(score).toMatch(/^\d+\/100$/);
    expect(await page.getAttribute("#btnDownload", "download")).toBe("w30-satr.mp4");
    expect(errors).toEqual([]);
    await ctx.close();
  });

  it("60 fps source keeps its frames and gets a x2 timescale", async () => {
    const src = clip("w60.mp4", { w: 320, h: 568, fps: 60, seconds: 1 });
    const { ctx } = await open();
    await activate();
    await page.click("[data-preset='quick']");
    await importClip(src);
    const { out } = await exportAndSave("w60-out.mp4");
    const v = probeJson(out).streams.find((s) => s.codec_type === "video");
    expect(v.r_frame_rate).toBe("60/1");
    expect(Number(v.time_base.split("/")[1]) % 120).toBe(0);
    expect(countFrames(out)).toBe(60);
    await ctx.close();
  });

  it("recipe + 2x shader upscale fits the 1080x1920 box and honours rotation", async () => {
    const src = clip("wrot.mp4", { w: 640, h: 360, fps: 30, seconds: 1, rotate: 90 });
    const { ctx } = await open();
    await activate();
    await importClip(src);
    expect(await page.textContent("#srcStats")).toContain("360x640");
    await page.click("[data-card='upscale'] .card-head");
    await page.click("[data-seg='upscale.content'] [data-v='anime']");
    await page.click("[data-recipe='valorant']");
    await page.fill("#strength", "60");
    expect(await page.isVisible("#customBadge")).toBe(true);
    const { out } = await exportAndSave("wrot-out.mp4");
    const v = probeJson(out).streams.find((s) => s.codec_type === "video");
    expect([v.width, v.height]).toEqual([720, 1280]);
    const steps = await page.textContent("#reportSteps");
    expect(steps).toContain("Valorant");
    expect(steps).toContain("60%");
    expect(steps).toContain("أنيميشن");
    expect(decodeErrors(out)).toBe("");
    // orientation: compare with FFmpeg's own auto-rotated decode of the source
    const ssim = (r) => Number(/SSIM Y:([0-9.]+)/.exec(r)?.[1]);
    const res = spawnSync("ffmpeg", ["-v", "info", "-i", out, "-i", src, "-lavfi", "[1:v]scale=720:1280[ref];[0:v][ref]ssim", "-frames:v", "10", "-f", "null", "-"], { encoding: "utf8" }).stderr;
    expect(ssim(res)).toBeGreaterThan(0.85);
    await ctx.close();
  });
});
