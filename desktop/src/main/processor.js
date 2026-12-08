"use strict";

const fs = require("node:fs");
const path = require("node:path");
const ff = require("./ffmpeg.js");
const { buildCube, RECIPES } = require("./grading.js");
const { reportHtml } = require("./report.js");

/**
 * Presets fill the cards; every card can still be toggled on its own afterwards.
 * shield  { on }                                   container compliance (faststart, isom, durations, bt709, tags)
 * smooth  { on, motion, targetFps }                motion: protect (source frames) | rife | blur (rife + motion blur)
 * color   { on, recipe, strength }                 recipe: "satr" or one of RECIPES, strength 0..1
 * upscale { on, content }                          content: games | anime | real
 */
const PRESETS = {
  quick: {
    shield: { on: true },
    smooth: { on: true, motion: "protect", targetFps: 60 },
    color: { on: false, recipe: "satr", strength: 1 },
    upscale: { on: false, content: "games" },
  },
  balanced: {
    shield: { on: true },
    smooth: { on: true, motion: "protect", targetFps: 60 },
    color: { on: true, recipe: "satr", strength: 1 },
    upscale: { on: false, content: "games" },
  },
  max: {
    shield: { on: true },
    smooth: { on: true, motion: "rife", targetFps: 60 },
    color: { on: true, recipe: "satr", strength: 1 },
    upscale: { on: true, content: "games" },
  },
};

const CONTENT_LABELS = { games: "ألعاب", anime: "أنيميشن", real: "واقعي" };

const usesRife = (cards) => cards.smooth.on && (cards.smooth.motion === "rife" || cards.smooth.motion === "blur");
const protects = (cards) => cards.smooth.on && cards.smooth.motion === "protect";

function needsEncode(cards) {
  return cards.color.on || cards.upscale.on || usesRife(cards);
}

function targetBox(w, h) {
  return h >= w ? { maxW: 1080, maxH: 1920 } : { maxW: 1920, maxH: 1080 };
}

async function loadPatcher() {
  return import("@satr/mp4-patcher");
}

/**
 * Runs one export. `job`:
 *   input, output, cards, playerName, workDir,
 *   models: { esrgan, rife } paths, ai: { createUpscaler, createInterpolator } (injectable for tests),
 *   encoder: "nvenc" | "x264" | "auto"
 */
async function processVideo(job, { onProgress = () => {}, onStage = () => {}, signal, log = () => {} } = {}) {
  const started = Date.now();
  const cards = job.cards;
  const info = ff.probe(job.input);
  fs.mkdirSync(job.workDir, { recursive: true });
  const stamp = `${process.pid}-${Date.now()}`;
  const encoded = path.join(job.workDir, `encoded-${stamp}.mp4`);
  const steps = [];
  let current = job.input;
  let encoder = null;
  let ai = null;

  const encode = needsEncode(cards);
  const weight = encode ? 0.9 : 0;

  if (encode) {
    encoder = job.encoder && job.encoder !== "auto" ? job.encoder : ff.hasNvenc() ? "nvenc" : "x264";
    let cubePath = null;
    const strength = cards.color.strength ?? 1;
    const isSatr = cards.color.recipe === "satr";
    const grading = !cards.color.on ? { mode: "off" } : isSatr ? { mode: "satr", strength } : { mode: "recipe", recipe: cards.color.recipe };
    if (cards.color.on && !isSatr) {
      cubePath = path.join(job.workDir, `${cards.color.recipe}-${stamp}.cube`);
      fs.writeFileSync(cubePath, buildCube(cards.color.recipe, { strength }));
      steps.push(`وصفة ${RECIPES[cards.color.recipe].label} بشدة ${Math.round(strength * 100)}% عبر ملف .cube`);
    } else if (cards.color.on) {
      steps.push(`بصمة سَطر السينمائية بشدة ${Math.round(strength * 100)}%`);
    }

    const useRife = usesRife(cards);
    const useUpscale = cards.upscale.on;
    const box = targetBox(info.width, info.height);
    const encodeJob = { input: job.input, output: encoded, info, encoder, dualAudio: true, grading, cubePath };
    if (job.previewSeconds) encodeJob.duration = Math.min(job.previewSeconds, info.duration || job.previewSeconds);

    if (useRife || useUpscale) {
      onStage("ai");
      const content = cards.upscale.content || "games";
      const upscaler = useUpscale ? await job.ai.createUpscaler(content === "anime" && job.models?.esrganAnime ? job.models.esrganAnime : job.models?.esrgan) : null;
      const interpolator = useRife ? await job.ai.createInterpolator(job.models?.rife) : null;
      const target = cards.smooth.targetFps;
      const blur = useRife && cards.smooth.motion === "blur";
      const outFps = useRife ? (blur ? target * 2 : target) : info.fps;
      const scale = upscaler ? upscaler.scale : 1;
      const fit = ff.fitInside(info.width * scale, info.height * scale, box.maxW, box.maxH);
      if (fit.width !== info.width * scale || fit.height !== info.height * scale) encodeJob.scaleTo = fit;
      if (blur) encodeJob.motionBlurTo = target;
      const { runAiPipeline } = require("./ai/pipeline.js");
      const r = await runAiPipeline({
        input: job.input, info, upscaler, interpolator, outFps, signal, encodeJob,
        onProgress: (p) => onProgress(p * weight),
      });
      ai = {
        upscaler: upscaler ? { provider: upscaler.provider, tile: upscaler.tile } : null,
        interpolator: interpolator ? { provider: interpolator.provider } : null,
        frames: r.frames,
      };
      if (upscaler) steps.push(`رفع الدقة 2x لمحتوى ${CONTENT_LABELS[content] || content} (Real-ESRGAN، ${upscaler.provider.toUpperCase()}، مربعات ${upscaler.tile}px)`);
      if (interpolator) steps.push(`توليد فريمات ${target}fps (RIFE، ${interpolator.provider.toUpperCase()})${blur ? " مع نعومة حركة" : ""}`);
    } else {
      onStage("encode");
      const fit = ff.fitInside(info.width, info.height, box.maxW, box.maxH);
      if (fit.width !== info.width || fit.height !== info.height) encodeJob.scaleTo = fit;
      await ff.run(ff.buildEncodeArgs(encodeJob), { duration: info.duration, signal, onProgress: (p) => onProgress(p * weight) });
    }
    steps.push(`ترميز ${encoder === "nvenc" ? "NVENC" : "x264"} High@4.2 بحد 15M مع مسار صوت صامت 64k`);
    current = encoded;
  }

  onStage("shield");
  let normalized = null;
  if (cards.shield.on || protects(cards)) {
    const { normalizeMp4 } = await loadPatcher();
    const src = new Uint8Array(fs.readFileSync(current));
    const res = await normalizeMp4(src, {
      faststart: true,
      color: cards.shield.on ? "bt709" : null,
      timescaleMultiplier: protects(cards) ? "auto" : 1,
      metadata: cards.shield.on ? { encoder: "Satr Studio", comment: job.playerName ? `Satr Studio · ${job.playerName}` : undefined } : undefined,
      onProgress: (p) => onProgress(weight + p * (1 - weight)),
    });
    fs.writeFileSync(job.output, res.data);
    normalized = { actions: res.actions, issuesBefore: res.before.issues, issuesAfter: res.after.issues, durations: res.durationsAfter };
    steps.push("درع سَطر: موازنة المدد، moov في البداية، ftyp isom، بيانات اللون bt709");
  } else {
    fs.copyFileSync(current, job.output);
  }
  if (current === encoded) fs.rmSync(encoded, { force: true });

  onProgress(1);
  const out = ff.probe(job.output);
  log(`done in ${((Date.now() - started) / 1000).toFixed(1)}s`);
  return buildReport({ job, input: info, output: out, steps, encoder, ai, normalized, seconds: (Date.now() - started) / 1000 });
}

function buildReport({ job, input, output, steps, encoder, ai, normalized, seconds }) {
  const checks = [
    { label: "الدقة", value: `${output.width}x${output.height}`, ok: Math.max(output.width, output.height) >= 1920 || Math.min(output.width, output.height) >= 1080 },
    { label: "معدل الفريمات", value: `${output.fps} fps`, ok: output.fps >= 59 },
    { label: "الترميز", value: `${output.videoCodec} ${output.profile || ""}`.trim(), ok: output.videoCodec === "h264" },
    { label: "المستوى", value: output.level ? (output.level / 10).toFixed(1) : "-", ok: !output.level || output.level <= 42 },
    { label: "معدل البت", value: output.bitrate ? `${(output.bitrate / 1e6).toFixed(1)} Mbps` : "-", ok: output.bitrate === 0 || output.bitrate <= 16e6 },
    { label: "مساحة اللون", value: output.colorPrimaries || "غير محدد", ok: output.colorPrimaries === "bt709" },
    { label: "مسارات الصوت", value: String(output.audio.length), ok: output.audio.length >= 1 },
    { label: "المدة", value: `${output.duration.toFixed(2)} ث`, ok: Math.abs(output.duration - input.duration) < 0.25 },
  ];
  const score = Math.round((checks.filter((c) => c.ok).length / checks.length) * 100);
  return {
    playerName: job.playerName || "",
    createdAt: new Date().toISOString(),
    inputName: path.basename(job.input),
    outputPath: job.output,
    seconds: Math.round(seconds * 10) / 10,
    input,
    output,
    steps,
    encoder,
    ai,
    normalized,
    checks,
    score,
  };
}

module.exports = { PRESETS, CONTENT_LABELS, usesRife, protects, needsEncode, processVideo, buildReport, reportHtml };
