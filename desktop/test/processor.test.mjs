import { describe, expect, it } from "vitest";
import { join } from "node:path";
import { MODELS, clip, decodeErrors, ffprobeJson, hasFfmpeg, require, workDir } from "./helpers.mjs";

const { PRESETS, needsEncode, processVideo, reportHtml } = require("../src/main/processor.js");
const { Upscaler } = require("../src/main/ai/esrgan.js");
const { Interpolator } = require("../src/main/ai/rife.js");

const clone = (o) => JSON.parse(JSON.stringify(o));
const ai = {
  createUpscaler: () => Upscaler.create(join(MODELS, "up2x.onnx"), { providers: ["cpu"] }),
  createInterpolator: () => Interpolator.create(join(MODELS, "blend3.onnx"), { providers: ["cpu"] }),
};

function videoStream(path) {
  return ffprobeJson(path).streams.find((s) => s.codec_type === "video");
}

describe("presets", () => {
  it("quick never re-encodes, balanced and max do", () => {
    expect(needsEncode(PRESETS.quick)).toBe(false);
    expect(needsEncode(PRESETS.balanced)).toBe(true);
    expect(needsEncode(PRESETS.max)).toBe(true);
  });
});

(hasFfmpeg ? describe : describe.skip)("processVideo end to end", () => {
  it("quick: container pass only, 60 fps timescale doubled, frames untouched", async () => {
    const src = clip("p-quick.mp4", { fps: 60, seconds: 2 });
    const out = join(workDir, "p-quick-out.mp4");
    const r = await processVideo({ input: src, output: out, cards: clone(PRESETS.quick), playerName: "Abu Fahad", workDir });
    expect(r.encoder).toBe(null);
    const before = videoStream(src);
    const after = videoStream(out);
    expect(after.codec_name).toBe(before.codec_name);
    expect(after.nb_frames).toBe(before.nb_frames);
    const ts = (s) => Number(s.time_base.split("/")[1]);
    expect(ts(after)).toBe(ts(before) * 2);
    expect(after.r_frame_rate).toBe("60/1");
    expect(r.normalized.actions.join(" ")).toContain("timescale");
    expect(decodeErrors(out)).toBe("");
  });

  it("balanced: Satr cinematic encode + dual audio + shield, report carries the player name", async () => {
    const src = clip("p-bal.mp4");
    const out = join(workDir, "p-bal-out.mp4");
    const stages = [];
    const r = await processVideo(
      { input: src, output: out, cards: clone(PRESETS.balanced), playerName: "Abu Fahad", workDir, encoder: "x264" },
      { onStage: (s) => stages.push(s) },
    );
    expect(stages).toEqual(["encode", "shield"]);
    const p = ffprobeJson(out);
    expect(p.format.tags.encoder).toBe("Satr Studio");
    expect(p.format.tags.comment).toBe("Satr Studio · Abu Fahad");
    expect(p.streams.filter((s) => s.codec_type === "audio").length).toBe(2);
    expect(videoStream(out).level).toBe(42);
    expect(r.playerName).toBe("Abu Fahad");
    expect(r.checks.find((c) => c.label === "مساحة اللون").ok).toBe(true);
    expect(reportHtml(r)).toContain("Abu Fahad");
    expect(decodeErrors(out)).toBe("");
  });

  it("recipe grading writes a .cube and applies it", async () => {
    const src = clip("p-bal.mp4");
    const out = join(workDir, "p-recipe-out.mp4");
    const cards = clone(PRESETS.balanced);
    cards.color = { on: true, recipe: "warzone", strength: 0.8 };
    const r = await processVideo({ input: src, output: out, cards, playerName: "", workDir, encoder: "x264" });
    expect(r.steps[0]).toContain("Warzone / COD");
    expect(decodeErrors(out)).toBe("");
  });

  it("Satr look at 50% strength and anime content still encode cleanly", async () => {
    const src = clip("p-bal.mp4");
    const out = join(workDir, "p-satr50-out.mp4");
    const cards = clone(PRESETS.balanced);
    cards.color.strength = 0.5;
    const r = await processVideo({ input: src, output: out, cards, playerName: "", workDir, encoder: "x264" });
    expect(r.steps[0]).toContain("50%");
    expect(decodeErrors(out)).toBe("");
  });

  it("max: AI upscale + RIFE 30 -> 60 with the injected ONNX models", async () => {
    const src = clip("p-max.mp4", { w: 120, h: 208, fps: 30, seconds: 1 });
    const out = join(workDir, "p-max-out.mp4");
    const r = await processVideo({ input: src, output: out, cards: clone(PRESETS.max), playerName: "Abu Fahad", workDir, encoder: "x264", ai });
    const v = videoStream(out);
    expect([v.width, v.height]).toEqual([240, 416]);
    expect(v.r_frame_rate).toBe("60/1");
    expect(r.ai.upscaler.provider).toBe("cpu");
    expect(r.ai.frames).toBe(60);
    expect(decodeErrors(out)).toBe("");
  });
});
