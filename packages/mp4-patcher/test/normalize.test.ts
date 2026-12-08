import { describe, expect, it } from "vitest";
import { Mp4Error, inspectMp4, normalizeMp4 } from "../src/index.js";
import { readMoov, scanBoxes, topLevel } from "../src/boxes.js";
import { getTime, setTime } from "../src/tables.js";
import { getTracks } from "../src/track.js";
import { serializeBox } from "../src/boxes.js";
import { countFrames, decodeErrors, fixture, hasFfmpeg, probe, save, sha } from "./helpers.js";

const run = hasFfmpeg ? describe : describe.skip;

function fps(rate: string): number {
  const [a, b] = rate.split("/").map(Number);
  return a / b;
}

run("normalizeMp4 on real ffmpeg output", () => {
  it("moves moov in front of mdat, brands isom and leaves the input untouched", async () => {
    const src = fixture("v30.mp4");
    const before = sha(src);
    expect(inspectMp4(src).moovBeforeMdat).toBe(false);

    const res = await normalizeMp4(src);
    expect(sha(src)).toBe(before);
    expect(res.data).not.toBe(src);
    expect(res.after.moovBeforeMdat).toBe(true);
    expect(res.after.majorBrand).toBe("isom");
    expect(res.after.issues.filter((i) => i.severity === "error")).toEqual([]);

    const inPath = save("in30.mp4", src);
    const outPath = save("out30.mp4", res.data);
    expect(decodeErrors(outPath)).toBe("");
    expect(countFrames(outPath)).toBe(countFrames(inPath));
    expect(Number(probe(outPath).format.duration)).toBeCloseTo(Number(probe(inPath).format.duration), 3);
  });

  it("doubles the timescale of a 60 fps track and keeps fps and duration identical", async () => {
    const src = fixture("v60.mp4");
    const res = await normalizeMp4(src, { timescaleMultiplier: "auto" });
    const vin = res.durationsBefore.tracks.find((t) => t.handler === "vide")!;
    const vout = res.durationsAfter.tracks.find((t) => t.handler === "vide")!;
    expect(vout.timescale).toBe(vin.timescale * 2);
    expect(vout.mdhd).toBe(vout.stts);
    expect(vout.mdhd / vout.timescale).toBeCloseTo(vin.stts / vin.timescale, 9);
    expect(res.durationsAfter.mvhd).toBe(Math.max(...res.durationsAfter.tracks.map((t) => t.tkhd)));

    const outPath = save("out60.mp4", res.data);
    const p = probe(outPath);
    expect(fps(p.streams.find((s) => s.codec_type === "video")!.r_frame_rate)).toBe(60);
    expect(decodeErrors(outPath)).toBe("");
  });

  it("quadruples the timescale of a 120 fps track", async () => {
    const src = fixture("v120.mp4");
    const res = await normalizeMp4(src, { timescaleMultiplier: "auto" });
    const vin = res.durationsBefore.tracks[0];
    const vout = res.durationsAfter.tracks[0];
    expect(vout.timescale).toBe(vin.timescale * 4);
    expect(vout.mdhd).toBe(vout.stts);
    const outPath = save("out120.mp4", res.data);
    expect(fps(probe(outPath).streams[0].r_frame_rate)).toBe(120);
    expect(countFrames(outPath)).toBe(120);
  });

  it("repairs an mdhd duration that disagrees with stts", async () => {
    const src = fixture("v30.mp4").slice();
    const top = topLevel(src);
    const moov = readMoov(src, top.moov);
    const video = getTracks(moov).find((t) => t.handler === "vide")!;
    setTime(video.mdhd, "mdhd", { duration: getTime(video.mdhd, "mdhd").duration + 777 });
    const broken = serializeBox(moov);
    expect(broken.length).toBe(top.moov.size);
    src.set(broken, top.moov.start);

    expect(inspectMp4(src).issues.map((i) => i.code)).toContain("mdhd_stts_mismatch");
    const res = await normalizeMp4(src);
    expect(res.after.issues.map((i) => i.code)).not.toContain("mdhd_stts_mismatch");
    expect(res.after.issues.map((i) => i.code)).not.toContain("mvhd_mismatch");
  });

  it("forces co64 chunk offsets and still decodes", async () => {
    const res = await normalizeMp4(fixture("v30.mp4"), { forceCo64: true });
    expect(res.after.tracks.every((t) => t.offsetTable === "co64")).toBe(true);
    expect(decodeErrors(save("co64.mp4", res.data))).toBe("");
  });

  it("aligns the first mdat payload and writes colour and tool metadata", async () => {
    const res = await normalizeMp4(fixture("v60.mp4"), {
      alignMdat: 4096,
      color: "bt709",
      metadata: { encoder: "Satr Studio", title: "Test Clip" },
    });
    const mdat = scanBoxes(res.data).find((b) => b.type === "mdat")!;
    expect((mdat.start + mdat.headerSize) % 4096).toBe(0);

    const outPath = save("meta.mp4", res.data);
    const p = probe(outPath);
    const v = p.streams.find((s) => s.codec_type === "video")!;
    expect(v.color_primaries).toBe("bt709");
    expect(v.color_transfer).toBe("bt709");
    expect(v.color_space).toBe("bt709");
    expect(p.format.tags?.encoder).toBe("Satr Studio");
    expect(p.format.tags?.title).toBe("Test Clip");
    expect(decodeErrors(outPath)).toBe("");
  });

  it("reports progress monotonically up to 1", async () => {
    const seen: number[] = [];
    await normalizeMp4(fixture("v30.mp4"), { onProgress: (f) => seen.push(f) });
    expect(seen[0]).toBe(0);
    expect(seen[seen.length - 1]).toBe(1);
    for (let i = 1; i < seen.length; i++) expect(seen[i]).toBeGreaterThanOrEqual(seen[i - 1]);
  });
});

describe("input validation", () => {
  it("rejects data that is not an MP4", async () => {
    await expect(normalizeMp4(new Uint8Array(64))).rejects.toBeInstanceOf(Mp4Error);
  });
});
