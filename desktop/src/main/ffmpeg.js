"use strict";

const { spawn, spawnSync } = require("node:child_process");
const { existsSync } = require("node:fs");
const path = require("node:path");
const { gradingFilter } = require("./grading.js");

/** Detail-preserving pre-filter (denoise then high-frequency sharpening). */
const BASE_FILTER =
  "hqdn3d=1.2:1.2:2.5:2.5," +
  "smartblur=luma_radius=1:luma_strength=-0.7:luma_threshold=3:chroma_radius=1:chroma_strength=-0.4:chroma_threshold=6";

/** NVENC: VBR with a quality target, so maxrate/bufsize actually cap bitrate spikes (constqp ignores them). */
const NVENC_ARGS = [
  "-c:v", "h264_nvenc", "-preset", "p7", "-tune", "hq", "-profile:v", "high", "-level", "4.2",
  "-rc", "vbr", "-cq", "19", "-b:v", "12M", "-maxrate", "15M", "-bufsize", "30M",
  "-g", "120", "-keyint_min", "60",
];

/** CPU fallback with the same targets: CRF 19 inside the same VBV cap. */
const X264_ARGS = [
  "-c:v", "libx264", "-preset", "slow", "-profile:v", "high", "-level", "4.2",
  "-crf", "19", "-maxrate", "15M", "-bufsize", "30M",
  "-g", "120", "-keyint_min", "60",
];

const COLOR_ARGS = ["-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709"];

function binary(name) {
  const exe = process.platform === "win32" ? `${name}.exe` : name;
  const env = process.env[`SATR_${name.toUpperCase()}`];
  if (env) return env;
  if (process.resourcesPath) {
    const bundled = path.join(process.resourcesPath, "ffmpeg", exe);
    if (existsSync(bundled)) return bundled;
  }
  return exe;
}

function parseRate(rate) {
  if (!rate || rate === "0/0") return 0;
  const [a, b] = String(rate).split("/").map(Number);
  return b ? a / b : a;
}

/** Stream summary used by the UI and the pipelines. */
function probe(file) {
  const r = spawnSync(binary("ffprobe"), ["-v", "error", "-show_format", "-show_streams", "-of", "json", file], { encoding: "utf8", maxBuffer: 32 << 20 });
  if (r.status !== 0) throw new Error(`ffprobe failed: ${(r.stderr || "").trim()}`);
  const j = JSON.parse(r.stdout);
  const v = j.streams.find((s) => s.codec_type === "video");
  if (!v) throw new Error("no video stream in this file");
  const audio = j.streams.filter((s) => s.codec_type === "audio");
  const fps = parseRate(v.avg_frame_rate) || parseRate(v.r_frame_rate);
  return {
    width: v.width,
    height: v.height,
    fps: Math.round(fps * 1000) / 1000,
    duration: Number(j.format.duration || v.duration || 0),
    videoCodec: v.codec_name,
    profile: v.profile,
    level: v.level,
    pixFmt: v.pix_fmt,
    colorTransfer: v.color_transfer || null,
    colorPrimaries: v.color_primaries || null,
    bitrate: Number(j.format.bit_rate || 0),
    hasAudio: audio.length > 0,
    audio: audio.map((a) => ({ codec: a.codec_name, bitrate: Number(a.bit_rate || 0), channels: a.channels, sampleRate: Number(a.sample_rate || 0) })),
    size: Number(j.format.size || 0),
  };
}

let nvencCache = null;

/** True when this machine can actually open an NVENC session (being listed in -encoders is not enough). */
function hasNvenc() {
  if (nvencCache !== null) return nvencCache;
  const r = spawnSync(binary("ffmpeg"), ["-hide_banner", "-v", "error", "-f", "lavfi", "-i", "color=black:s=256x256:d=0.1", "-c:v", "h264_nvenc", "-f", "null", "-"], { encoding: "utf8" });
  nvencCache = r.status === 0;
  return nvencCache;
}

/** Output size that fits inside maxW x maxH, keeping aspect ratio and even dimensions. */
function fitInside(w, h, maxW, maxH) {
  const k = Math.min(1, maxW / w, maxH / h);
  const even = (n) => Math.max(2, Math.round((n * k) / 2) * 2);
  return { width: even(w), height: even(h) };
}

/**
 * Builds the -vf chain: [scale] > denoise/sharpen > [grading] > [motion blur] > yuv420p.
 * `motionBlurTo` blends frame pairs and halves the rate (input must be at 2x the target).
 */
function videoFilter({ scaleTo, grading, cubePath, motionBlurTo }) {
  const parts = [];
  if (scaleTo) parts.push(`scale=${scaleTo.width}:${scaleTo.height}:flags=lanczos`);
  parts.push(BASE_FILTER);
  const g = gradingFilter(grading, cubePath);
  if (g) parts.push(g);
  if (motionBlurTo) parts.push(`tmix=frames=2:weights='1 1',fps=${motionBlurTo}`);
  parts.push("format=yuv420p");
  return parts.join(",");
}

/**
 * Full encode command.
 * job.input        source file (video, and audio unless raw)
 * job.raw          {width, height, fps}: video comes as rgb24 frames on stdin (AI path)
 * job.info         probe() of the source
 * job.encoder      "nvenc" | "x264"
 * job.dualAudio    add a 64k silent AAC track next to the 192k main track
 */
function buildEncodeArgs(job) {
  const { input, output, info } = job;
  const args = ["-hide_banner", "-y", "-nostats", "-progress", "pipe:1", "-v", "error"];
  let videoIdx = 0;
  let audioIdx = 0;
  if (job.raw) {
    args.push("-f", "rawvideo", "-pix_fmt", "rgb24", "-s", `${job.raw.width}x${job.raw.height}`, "-r", String(job.raw.fps), "-i", "pipe:0");
    args.push("-i", input);
    audioIdx = 1;
  } else {
    args.push("-i", input);
  }
  let inputs = job.raw ? 2 : 1;
  let silentIdx = -1;
  if (job.dualAudio) {
    // bounded by the source duration and -shortest, so the endless lavfi source can never stall the encode
    const dur = Math.max(0.1, info.duration || 0).toFixed(3);
    args.push("-f", "lavfi", "-t", dur, "-i", "anullsrc=r=44100:cl=stereo");
    silentIdx = inputs++;
  }

  args.push("-vf", videoFilter(job));
  args.push("-map", `${videoIdx}:v:0`);
  let a = 0;
  if (info.hasAudio) {
    args.push("-map", `${audioIdx}:a:0`, `-c:a:${a}`, "aac", `-b:a:${a}`, "192k");
    a++;
  }
  if (silentIdx >= 0) {
    args.push("-map", `${silentIdx}:a`, `-c:a:${a}`, "aac", `-b:a:${a}`, "64k");
    a++;
  }
  args.push(...(job.encoder === "nvenc" ? NVENC_ARGS : X264_ARGS), ...COLOR_ARGS);
  if (silentIdx >= 0) args.push("-shortest");
  if (job.duration) args.push("-t", String(job.duration));
  args.push("-movflags", "+faststart", output);
  return args;
}

/** Decodes the source to rgb24 frames on stdout (AI path). */
function buildDecodeArgs(input, { width, height } = {}) {
  const args = ["-hide_banner", "-v", "error", "-i", input, "-map", "0:v:0"];
  if (width && height) args.push("-vf", `scale=${width}:${height}:flags=lanczos`);
  args.push("-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1");
  return args;
}

/**
 * Runs ffmpeg. Resolves when it exits cleanly; rejects with the tail of stderr otherwise.
 * When `stdinWriter` is given it receives the child's stdin stream (AI path).
 */
function run(args, { duration = 0, onProgress, signal, stdinWriter } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(binary("ffmpeg"), args, { stdio: [stdinWriter ? "pipe" : "ignore", "pipe", "pipe"], windowsHide: true });
    let err = "";
    let buf = "";
    child.stderr.on("data", (d) => {
      err = (err + d.toString()).slice(-8000);
    });
    child.stdout.on("data", (d) => {
      buf += d.toString();
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line.startsWith("out_time_us=") && duration > 0 && onProgress) {
          const t = Number(line.slice(12)) / 1e6;
          if (Number.isFinite(t)) onProgress(Math.min(1, t / duration));
        }
      }
    });
    const abort = () => child.kill("SIGKILL");
    if (signal) {
      if (signal.aborted) abort();
      signal.addEventListener("abort", abort, { once: true });
    }
    child.on("error", reject);
    child.on("close", (code) => {
      if (signal) signal.removeEventListener("abort", abort);
      if (signal?.aborted) return reject(new Error("cancelled"));
      if (code === 0) {
        onProgress?.(1);
        resolve();
      } else {
        reject(new Error(`ffmpeg exited with code ${code}: ${err.trim().split("\n").slice(-6).join("\n")}`));
      }
    });
    if (stdinWriter) {
      child.stdin.on("error", () => {});
      stdinWriter(child.stdin, child).catch((e) => {
        child.kill("SIGKILL");
        reject(e);
      });
    }
  });
}

module.exports = {
  BASE_FILTER,
  NVENC_ARGS,
  X264_ARGS,
  COLOR_ARGS,
  binary,
  probe,
  hasNvenc,
  fitInside,
  videoFilter,
  buildEncodeArgs,
  buildDecodeArgs,
  run,
};
