import { describe, expect, it } from "vitest";
import { join } from "node:path";
import { clip, ffprobeJson, hasFfmpeg, require, workDir } from "./helpers.mjs";

const ff = require("../src/main/ffmpeg.js");

const info = { width: 1080, height: 1920, fps: 60, duration: 12.5, hasAudio: true };

describe("encode command", () => {
  it("uses NVENC VBR with the bitrate cap, level 4.2 and BT.709 tags", () => {
    const args = ff.buildEncodeArgs({ input: "in.mp4", output: "out.mp4", info, encoder: "nvenc", dualAudio: true, grading: { mode: "off" } });
    const s = args.join(" ");
    expect(s).toContain("-c:v h264_nvenc -preset p7 -tune hq -profile:v high -level 4.2 -rc vbr -cq 19 -b:v 12M -maxrate 15M -bufsize 30M -g 120 -keyint_min 60");
    expect(s).not.toContain("constqp");
    expect(s).toContain("-colorspace bt709 -color_primaries bt709 -color_trc bt709");
    expect(s).toContain("-movflags +faststart");
  });

  it("builds the exact detail filter and ends the chain with yuv420p", () => {
    const args = ff.buildEncodeArgs({ input: "in.mp4", output: "o.mp4", info, encoder: "x264", grading: { mode: "off" } });
    expect(args[args.indexOf("-vf") + 1]).toBe(
      "hqdn3d=1.2:1.2:2.5:2.5,smartblur=luma_radius=1:luma_strength=-0.7:luma_threshold=3:chroma_radius=1:chroma_strength=-0.4:chroma_threshold=6,format=yuv420p",
    );
  });

  it("maps a 192k main track plus a bounded 64k silent track and stops with -shortest", () => {
    const args = ff.buildEncodeArgs({ input: "in.mp4", output: "o.mp4", info, encoder: "x264", dualAudio: true, grading: { mode: "off" } });
    const s = args.join(" ");
    expect(s).toContain("-f lavfi -t 12.500 -i anullsrc=r=44100:cl=stereo");
    expect(s).toContain("-map 0:v:0 -map 0:a:0 -c:a:0 aac -b:a:0 192k -map 1:a -c:a:1 aac -b:a:1 64k");
    expect(args).toContain("-shortest");
  });

  it("maps audio from the second input when video arrives as raw frames", () => {
    const args = ff.buildEncodeArgs({ input: "in.mp4", output: "o.mp4", info, encoder: "x264", dualAudio: true, grading: { mode: "off" }, raw: { width: 720, height: 1280, fps: 60 } });
    const s = args.join(" ");
    expect(s).toContain("-f rawvideo -pix_fmt rgb24 -s 720x1280 -r 60 -i pipe:0 -i in.mp4");
    expect(s).toContain("-map 0:v:0 -map 1:a:0");
    expect(s).toContain("-map 2:a");
  });

  it("fits outputs inside 1080x1920 with even sizes", () => {
    expect(ff.fitInside(1440, 2560, 1080, 1920)).toEqual({ width: 1080, height: 1920 });
    expect(ff.fitInside(721, 1281, 1080, 1920)).toEqual({ width: 722, height: 1282 });
  });

  (hasFfmpeg ? it : it.skip)("encodes for real: High@4.2, BT.709, two AAC tracks, same duration", async () => {
    const src = clip("enc.mp4");
    const out = join(workDir, "enc-out.mp4");
    const meta = ff.probe(src);
    let last = 0;
    await ff.run(ff.buildEncodeArgs({ input: src, output: out, info: meta, encoder: "x264", dualAudio: true, grading: { mode: "satr" } }), {
      duration: meta.duration,
      onProgress: (p) => (last = p),
    });
    expect(last).toBe(1);
    const p = ffprobeJson(out);
    const v = p.streams.find((s) => s.codec_type === "video");
    const a = p.streams.filter((s) => s.codec_type === "audio");
    expect(v.profile).toBe("High");
    expect(v.level).toBe(42);
    expect(v.color_primaries).toBe("bt709");
    expect(a.length).toBe(2);
    expect(Number(a[0].bit_rate)).toBeGreaterThan(100000);
    expect(Number(a[1].bit_rate)).toBeLessThan(80000);
    expect(Math.abs(Number(p.format.duration) - meta.duration)).toBeLessThan(0.1);
  });
});
