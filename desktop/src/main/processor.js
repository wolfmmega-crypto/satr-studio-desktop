"use strict";

const fs = require("node:fs");
const path = require("node:path");
const ff = require("./ffmpeg.js");
const { buildCube, RECIPES } = require("./grading.js");

/** Presets fill the cards; every card can still be toggled on its own afterwards. */
const PRESETS = {
  quick: {
    shield: { on: true, faststart: true, color: true },
    smooth: { on: true, mode: "protect", targetFps: 60, motionBlur: false },
    color: { on: false, mode: "satr", recipe: "clean", strength: 1 },
    upscale: { on: false },
  },
  balanced: {
    shield: { on: true, faststart: true, color: true },
    smooth: { on: true, mode: "protect", targetFps: 60, motionBlur: false },
    color: { on: true, mode: "satr", recipe: "clean", strength: 1 },
    upscale: { on: false },
  },
  max: {
    shield: { on: true, faststart: true, color: true },
    smooth: { on: true, mode: "rife", targetFps: 60, motionBlur: false },
    color: { on: true, mode: "satr", recipe: "clean", strength: 1 },
    upscale: { on: true },
  },
};

function needsEncode(cards) {
  return cards.color.on || cards.upscale.on || (cards.smooth.on && cards.smooth.mode === "rife");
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
    const grading = cards.color.on ? { mode: cards.color.mode, recipe: cards.color.recipe } : { mode: "off" };
    if (cards.color.on && cards.color.mode === "recipe") {
      cubePath = path.join(job.workDir, `${cards.color.recipe}-${stamp}.cube`);
      fs.writeFileSync(cubePath, buildCube(cards.color.recipe, { strength: cards.color.strength ?? 1 }));
      steps.push(`وصفة ${RECIPES[cards.color.recipe].label} عبر ملف .cube`);
    } else if (cards.color.on) {
      steps.push("بصمة سَطر السينمائية");
    }

    const useRife = cards.smooth.on && cards.smooth.mode === "rife";
    const useUpscale = cards.upscale.on;
    const box = targetBox(info.width, info.height);
    const encodeJob = { input: job.input, output: encoded, info, encoder, dualAudio: true, grading, cubePath };
    if (job.previewSeconds) encodeJob.duration = Math.min(job.previewSeconds, info.duration || job.previewSeconds);

    if (useRife || useUpscale) {
      onStage("ai");
      const upscaler = useUpscale ? await job.ai.createUpscaler(job.models?.esrgan) : null;
      const interpolator = useRife ? await job.ai.createInterpolator(job.models?.rife) : null;
      const target = cards.smooth.targetFps;
      const blur = useRife && cards.smooth.motionBlur;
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
      if (upscaler) steps.push(`رفع الدقة 2x (Real-ESRGAN، ${upscaler.provider.toUpperCase()}، مربعات ${upscaler.tile}px)`);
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
  if (cards.shield.on || (cards.smooth.on && cards.smooth.mode === "protect")) {
    const { normalizeMp4 } = await loadPatcher();
    const src = new Uint8Array(fs.readFileSync(current));
    const res = await normalizeMp4(src, {
      faststart: cards.shield.on ? cards.shield.faststart !== false : true,
      color: cards.shield.on && cards.shield.color ? "bt709" : null,
      timescaleMultiplier: cards.smooth.on && cards.smooth.mode === "protect" ? "auto" : 1,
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

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

/** Self-contained, shareable HTML report in the Satr identity. */
function reportHtml(r) {
  const rows = r.checks
    .map((c) => `<tr><td>${escapeHtml(c.label)}</td><td dir="ltr">${escapeHtml(c.value)}</td><td class="${c.ok ? "ok" : "bad"}">${c.ok ? "مطابق" : "راجع"}</td></tr>`)
    .join("");
  const steps = r.steps.map((s) => `<li>${escapeHtml(s)}</li>`).join("");
  return `<!DOCTYPE html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><title>تقرير جودة سَطر</title>
<style>body{margin:0;background:#0A0A0A;color:#FFFFFF;font-family:Tahoma,Arial,sans-serif;padding:40px}
.card{max-width:720px;margin:auto;background:#121212;border:1px solid #262626;border-radius:16px;padding:32px}
h1{color:#D4AF37;font-size:22px;margin:0 0 4px}.sub{color:#9a9a9a;font-size:13px;margin-bottom:24px}
.score{font-size:48px;color:#D4AF37;font-weight:bold}table{width:100%;border-collapse:collapse;margin:20px 0}
td{padding:10px;border-bottom:1px solid #262626;font-size:14px}.ok{color:#D4AF37}.bad{color:#ff6b6b}
li{color:#cfcfcf;font-size:14px;margin:6px 0}</style></head><body><div class="card">
<h1>تقرير جودة سَطر ستوديو</h1>
<div class="sub">اللاعب: ${escapeHtml(r.playerName || "غير محدد")} · الملف: ${escapeHtml(r.inputName)} · ${escapeHtml(new Date(r.createdAt).toLocaleString("ar"))}</div>
<div class="score">${r.score}/100</div>
<table>${rows}</table><h1 style="font-size:16px">المراحل المنفذة</h1><ul>${steps}</ul>
<div class="sub">مدة المعالجة: ${r.seconds} ثانية</div></div></body></html>`;
}

module.exports = { PRESETS, needsEncode, processVideo, buildReport, reportHtml };
