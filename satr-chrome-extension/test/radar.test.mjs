import { beforeAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const radar = require("../radar.js");
const work = join(tmpdir(), "satr-radar-test");
mkdirSync(work, { recursive: true });

let hasFfmpeg = true;
try {
  execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
} catch {
  hasFfmpeg = false;
}

/** Byte-range reader over a Buffer that records every range it was asked for. */
function reader(buf) {
  const calls = [];
  const read = async (s, e) => {
    calls.push([s, e]);
    return new Uint8Array(buf.buffer, buf.byteOffset + s, e - s);
  };
  return { read, calls };
}

function make(name, args) {
  const out = join(work, name);
  execFileSync("ffmpeg", ["-v", "error", "-y", ...args, out]);
  return readFileSync(out);
}

const noisy = (w, h, fps, s) => ["-f", "lavfi", "-i", `testsrc2=size=${w}x${h}:rate=${fps}:duration=${s},noise=alls=40:allf=t`];
const tone = (s) => ["-f", "lavfi", "-i", `sine=frequency=440:duration=${s}:sample_rate=48000`];
const bt709 = ["-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709"];

(hasFfmpeg ? describe : describe.skip)("pre-flight quality radar on real files", () => {
  let ideal, moovAtEnd, weak, hevcRotated;

  beforeAll(() => {
    ideal = make("ideal.mp4", [...noisy(1080, 1920, 60, 2), ...tone(2), "-c:v", "libx264", "-profile:v", "high", "-level", "4.2", "-b:v", "9M", "-maxrate", "10M", "-bufsize", "20M", "-pix_fmt", "yuv420p", ...bt709, "-c:a", "aac", "-b:a", "192k", "-shortest", "-movflags", "+faststart"]);
    moovAtEnd = make("moov-end.mp4", [...noisy(1080, 1920, 60, 2), ...tone(2), "-c:v", "libx264", "-profile:v", "high", "-b:v", "9M", "-maxrate", "10M", "-bufsize", "20M", "-pix_fmt", "yuv420p", ...bt709, "-c:a", "aac", "-shortest"]);
    weak = make("weak.mp4", ["-f", "lavfi", "-i", "testsrc2=size=720x1280:rate=30:duration=2", "-c:v", "libx264", "-profile:v", "baseline", "-b:v", "1M", "-pix_fmt", "yuv420p"]);
    const landscape = make("landscape.mp4", ["-f", "lavfi", "-i", "testsrc2=size=1920x1080:rate=30:duration=1", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "+faststart"]);
    writeFileSync(join(work, "landscape.mp4"), landscape);
    hevcRotated = make("rotated.mp4", ["-display_rotation", "90", "-i", join(work, "landscape.mp4"), "-c", "copy", "-movflags", "+faststart"]);
  });

  it("reads only the first 768 KB when moov is at the start", async () => {
    const { read, calls } = reader(ideal);
    const r = await radar.analyze(read, ideal.length);
    expect(calls).toEqual([[0, Math.min(768 * 1024, ideal.length)]]);
    expect(r.ok).toBe(true);
    expect(r.moovInHead).toBe(true);
    expect(r.metrics).toMatchObject({ width: 1080, height: 1920, fps: 60, codec: "avc1", profile: "High", level: 4.2, faststart: true, hdr: false, audioTracks: 1 });
    expect(r.metrics.duration).toBeCloseTo(2, 1);
  });

  it("an ideal 1080x1920 60 fps H.264 High bt709 file scores at the top", async () => {
    const r = await radar.analyze(reader(ideal).read, ideal.length);
    expect(r.items.find((i) => i.key === "color").value).toBe("bt709");
    expect(r.score).toBeGreaterThanOrEqual(95);
    expect(r.tone).toBe("good");
    expect(r.verdict).toContain("مرتفع");
  });

  it("finds moov at the end through the top-level sizes and costs the faststart points", async () => {
    const { read, calls } = reader(moovAtEnd);
    const r = await radar.analyze(read, moovAtEnd.length);
    expect(r.ok).toBe(true);
    expect(r.moovInHead).toBe(false);
    expect(calls.length).toBe(3);
    expect(calls[2][1]).toBe(moovAtEnd.length);
    const fast = r.items.find((i) => i.key === "faststart");
    expect(fast.points).toBe(0);
    expect(r.tips.join(" ")).toContain("moov");
    const best = await radar.analyze(reader(ideal).read, ideal.length);
    expect(best.score - r.score).toBe(15);
  });

  it("a 720p 30 fps Baseline file without audio scores low with useful tips", async () => {
    const r = await radar.analyze(reader(weak).read, weak.length);
    expect(r.metrics).toMatchObject({ width: 720, height: 1280, fps: 30, profile: "Baseline", audioTracks: 0 });
    expect(r.score).toBeLessThan(65);
    expect(r.tone).toBe("bad");
    expect(r.tips.length).toBeGreaterThan(0);
    for (const i of r.items) expect(i.points).toBeLessThanOrEqual(i.max);
  });

  it("swaps width and height for a rotated track", async () => {
    const r = await radar.analyze(reader(hevcRotated).read, hevcRotated.length);
    expect([r.metrics.width, r.metrics.height]).toEqual([1080, 1920]);
  });

  it("rejects files that are not MP4 / MOV", async () => {
    const junk = Buffer.from("not a video at all, just text".repeat(100));
    const r = await radar.analyze(reader(junk).read, junk.length);
    expect(r.ok).toBe(false);
    expect(r.score).toBe(0);
  });
});

describe("scoring rules", () => {
  const base = { fileSize: (8e6 / 8) * 10, duration: 10, faststart: true, tracks: [{ handler: "vide", codec: "avc1", profile: 100, level: 42, width: 1080, height: 1920, fps: 60, duration: 10, primaries: "bt709", transfer: "bt709" }, { handler: "soun", codec: "mp4a" }] };
  const clone = () => JSON.parse(JSON.stringify(base));

  it("weights add up to 100", () => {
    const r = radar.score(clone());
    expect(r.items.reduce((s, i) => s + i.max, 0)).toBe(100);
    expect(r.score).toBe(100);
  });

  it("penalises HDR, high bitrate and level above 4.2", () => {
    const m = clone();
    m.tracks[0].transfer = "hlg";
    m.tracks[0].level = 51;
    m.fileSize = (40e6 / 8) * 10;
    const r = radar.score(m);
    expect(r.items.find((i) => i.key === "color").points).toBe(2);
    expect(r.items.find((i) => i.key === "bitrate").points).toBe(5);
    expect(r.items.find((i) => i.key === "level").points).toBe(2);
    expect(r.score).toBe(100 - 8 - 10 - 3);
    expect(r.tone).toBe("mid");
  });

  it("HEVC sits between H.264 High and unknown codecs", () => {
    const m = clone();
    m.tracks[0].codec = "hvc1";
    expect(radar.score(m).items.find((i) => i.key === "codec").points).toBe(8);
    m.tracks[0].codec = "vp09";
    expect(radar.score(m).items.find((i) => i.key === "codec").points).toBe(0);
  });

  it("without a video track the score is zero", () => {
    expect(radar.score({ fileSize: 10, duration: 1, faststart: true, tracks: [{ handler: "soun", codec: "mp4a" }] }).score).toBe(0);
  });
});

describe("post-upload CDN verification helpers", () => {
  it("computes the kept share and the bitrates", () => {
    const r = radar.retention({ sourceBytes: 20e6, cdnBytes: 15e6, duration: 20 });
    expect(r.pct).toBe(75);
    expect(r.cdnMbps).toBeCloseTo(6, 5);
    expect(r.sourceMbps).toBeCloseTo(8, 5);
    expect(r.tone).toBe("good");
    expect(radar.retention({ sourceBytes: 20e6, cdnBytes: 5e6, duration: 20 }).tone).toBe("bad");
    expect(radar.retention({ sourceBytes: 0, cdnBytes: 5 })).toBe(null);
  });

  it("extracts play URLs from nested TikTok API payloads", () => {
    const json = {
      status_code: 0,
      item: {
        video: {
          play_addr: { url_list: ["https://v16-webapp.tiktokcdn.com/abc/video.mp4", "https://v19.tiktokcdn.com/abc/video.mp4"] },
          playAddr: "https://v16-webapp-prime.tiktok.com/video/tos/play.mp4?x=1",
          cover: { url_list: ["https://p16.tiktokcdn.com/cover.jpeg"] },
        },
        share_url: "https://www.tiktok.com/@u/video/1",
      },
      play_url: "https://v77.tiktokcdn-us.com/x.mp4",
    };
    const urls = radar.extractPlayUrls(json);
    expect(urls).toContain("https://v16-webapp.tiktokcdn.com/abc/video.mp4");
    expect(urls).toContain("https://v16-webapp-prime.tiktok.com/video/tos/play.mp4?x=1");
    expect(urls).toContain("https://v77.tiktokcdn-us.com/x.mp4");
    expect(urls.some((u) => u.includes("cover"))).toBe(false);
    expect(urls.some((u) => u.includes("share"))).toBe(false);
  });
});
