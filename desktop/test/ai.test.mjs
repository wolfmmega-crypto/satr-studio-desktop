import { describe, expect, it } from "vitest";
import { join } from "node:path";
import { MODELS, clip, ffprobeJson, frameCount, hasFfmpeg, nearest2x, patternFrame, require, workDir } from "./helpers.mjs";

const { toHalf, fromHalf, float32ToFloat16, float16ToFloat32 } = require("../src/main/ai/tensor.js");
const { planTiles, upscaleTiled } = require("../src/main/ai/tiling.js");
const { createSession, defaultProviders } = require("../src/main/ai/ort.js");
const { Upscaler } = require("../src/main/ai/esrgan.js");
const { Interpolator } = require("../src/main/ai/rife.js");
const { frameSchedule, runAiPipeline } = require("../src/main/ai/pipeline.js");
const ff = require("../src/main/ffmpeg.js");

const cpu = { providers: ["cpu"] };

describe("fp16", () => {
  it("round-trips exactly representable values and rounds to nearest even", () => {
    for (const v of [0, 1, -2, 0.5, 0.25, 65504, -(2 ** -14)]) expect(fromHalf(toHalf(v))).toBe(v);
    expect(toHalf(1e9)).toBe(0x7c00);
    const xs = Float32Array.from({ length: 256 }, (_, i) => i / 255);
    const back = float16ToFloat32(float32ToFloat16(xs));
    for (let i = 0; i < xs.length; i++) expect(Math.abs(back[i] - xs[i])).toBeLessThan(5e-4);
  });
});

describe("tiling", () => {
  it("covers every pixel exactly once with 512 px cores", () => {
    const tiles = planTiles(1100, 700, 512, 16);
    expect(tiles.length).toBe(6);
    const seen = new Uint8Array(1100 * 700);
    for (const t of tiles) {
      expect(t.w).toBeLessThanOrEqual(512);
      expect(t.iw).toBeLessThanOrEqual(512 + 32);
      for (let y = t.y; y < t.y + t.h; y++) for (let x = t.x; x < t.x + t.w; x++) seen[y * 1100 + x]++;
    }
    expect(seen.every((v) => v === 1)).toBe(true);
  });

  it("stitches tiles seamlessly (JS reference model)", async () => {
    const frame = patternFrame(300, 170);
    const nearestCHW = (chw, w, h) => {
      const out = new Float32Array(3 * 4 * w * h);
      for (let c = 0; c < 3; c++)
        for (let y = 0; y < 2 * h; y++)
          for (let x = 0; x < 2 * w; x++) out[c * 4 * w * h + y * 2 * w + x] = chw[c * w * h + (y >> 1) * w + (x >> 1)];
      return out;
    };
    const out = await upscaleTiled(frame, 2, async (c, w, h) => nearestCHW(c, w, h), { tile: 64, overlap: 8 });
    expect(Buffer.from(out.data).equals(Buffer.from(nearest2x(frame).data))).toBe(true);
  });
});

describe("onnxruntime-node sessions", () => {
  it("tries DirectML before the CPU on Windows only", () => {
    expect(defaultProviders("win32")).toEqual(["dml", "cpu"]);
    expect(defaultProviders("linux")).toEqual(["cpu"]);
  });

  it("falls back to the next provider when one fails", async () => {
    const tried = [];
    const fakeOrt = {
      InferenceSession: {
        create: async (_m, o) => {
          tried.push(o.executionProviders[0]);
          if (o.executionProviders[0] === "dml") throw new Error("DirectML is not available");
          return { inputNames: ["input"], outputNames: ["output"] };
        },
      },
    };
    const r = await createSession("m.onnx", { providers: ["dml", "cpu"], ort: fakeOrt });
    expect(tried).toEqual(["dml", "cpu"]);
    expect(r.provider).toBe("cpu");
  });

  it("Real-ESRGAN contract: FP32 model through 512 px tiles equals a full-frame upscale", async () => {
    const up = await Upscaler.create(join(MODELS, "up2x.onnx"), cpu);
    expect(up.provider).toBe("cpu");
    expect(up.tile).toBe(512);
    const frame = patternFrame(1100, 700);
    const out = await up.upscale(frame);
    expect(out.width).toBe(2200);
    expect(Buffer.from(out.data).equals(Buffer.from(nearest2x(frame).data))).toBe(true);
  });

  it("Real-ESRGAN contract: FP16 model gets float16 tensors", async () => {
    const up = await Upscaler.create(join(MODELS, "up2x_fp16.onnx"), cpu);
    expect(up.type).toBe("float16");
    const frame = patternFrame(130, 90, 3);
    const out = await up.upscale(frame);
    const ref = nearest2x(frame).data;
    let maxDiff = 0;
    for (let i = 0; i < ref.length; i++) maxDiff = Math.max(maxDiff, Math.abs(out.data[i] - ref[i]));
    expect(maxDiff).toBeLessThanOrEqual(1);
  });

  for (const model of ["blend7.onnx", "blend3.onnx"]) {
    it(`RIFE contract (${model}): pads to 32 px and returns the midpoint`, async () => {
      const rife = await Interpolator.create(join(MODELS, model), cpu);
      expect(rife.layout).toBe(model === "blend7.onnx" ? "concat7" : "split");
      const a = patternFrame(100, 70, 1);
      const b = patternFrame(100, 70, 9);
      const mid = await rife.interpolate(a, b, 0.5);
      expect(mid.width).toBe(100);
      for (let i = 0; i < a.data.length; i += 997) expect(Math.abs(mid.data[i] - (a.data[i] + b.data[i]) / 2)).toBeLessThanOrEqual(1);
      const same = await rife.interpolate(a, b, 0);
      expect(Buffer.from(same.data).equals(Buffer.from(a.data))).toBe(true);
    });
  }
});

describe("frame schedule", () => {
  it("doubles 30 -> 60 with midpoints and keeps 60 -> 60 one to one", () => {
    const s = frameSchedule(3, 30, 60);
    expect(s).toEqual([{ i: 0, t: 0 }, { i: 0, t: 0.5 }, { i: 1, t: 0 }, { i: 1, t: 0.5 }, { i: 2, t: 0 }, { i: 2, t: 0 }]);
    expect(frameSchedule(4, 60, 60).every((e, k) => e.i === k && e.t === 0)).toBe(true);
    expect(frameSchedule(10, 30, 120).length).toBe(40);
  });
});

(hasFfmpeg ? describe : describe.skip)("streaming AI pipeline", () => {
  it("decodes, upscales 2x, interpolates 30 -> 60 and encodes with dual audio", async () => {
    const src = clip("ai-src.mp4", { w: 96, h: 160, fps: 30, seconds: 2 });
    const info = ff.probe(src);
    const out = join(workDir, "ai-out.mp4");
    const upscaler = await Upscaler.create(join(MODELS, "up2x.onnx"), cpu);
    const interpolator = await Interpolator.create(join(MODELS, "blend7.onnx"), cpu);
    const r = await runAiPipeline({
      input: src, info, upscaler, interpolator, outFps: 60,
      encodeJob: { input: src, output: out, info, encoder: "x264", dualAudio: true, grading: { mode: "off" } },
    });
    expect(r).toMatchObject({ width: 192, height: 320, fps: 60, frames: 120 });
    const p = ffprobeJson(out);
    const v = p.streams.find((s) => s.codec_type === "video");
    expect([v.width, v.height]).toEqual([192, 320]);
    expect(v.r_frame_rate).toBe("60/1");
    expect(frameCount(out)).toBe(120);
    expect(p.streams.filter((s) => s.codec_type === "audio").length).toBe(2);
  });
});
