"use strict";

const { spawn } = require("node:child_process");
const { once } = require("node:events");
const ff = require("../ffmpeg.js");

/** Pulls fixed-size frames out of a byte stream. */
class FrameReader {
  constructor(stream, frameSize) {
    this.frameSize = frameSize;
    this.chunks = [];
    this.buffered = 0;
    this.ended = false;
    this.waiters = [];
    stream.on("data", (d) => {
      this.chunks.push(d);
      this.buffered += d.length;
      this.wake();
      if (this.buffered > this.frameSize * 4) stream.pause();
    });
    stream.on("end", () => {
      this.ended = true;
      this.wake();
    });
    this.stream = stream;
  }

  wake() {
    const w = this.waiters;
    this.waiters = [];
    for (const f of w) f();
  }

  async next() {
    while (this.buffered < this.frameSize && !this.ended) {
      this.stream.resume();
      await new Promise((r) => this.waiters.push(r));
    }
    if (this.buffered < this.frameSize) return null;
    const out = Buffer.allocUnsafe(this.frameSize);
    let filled = 0;
    while (filled < this.frameSize) {
      const c = this.chunks[0];
      const take = Math.min(c.length, this.frameSize - filled);
      c.copy(out, filled, 0, take);
      filled += take;
      if (take === c.length) this.chunks.shift();
      else this.chunks[0] = c.subarray(take);
    }
    this.buffered -= this.frameSize;
    if (this.buffered <= this.frameSize * 2) this.stream.resume();
    return out;
  }
}

/**
 * Output frame schedule for a frame-rate change: output frame k sits at source position k * src / out.
 * Each entry says which source pair to blend and at what time (t = 0 means "copy frame i").
 */
function frameSchedule(sourceFrames, srcFps, outFps) {
  const total = Math.max(1, Math.floor((sourceFrames * outFps) / srcFps + 1e-9));
  const out = [];
  for (let k = 0; k < total; k++) {
    const pos = (k * srcFps) / outFps;
    let i = Math.floor(pos + 1e-9);
    let t = pos - i;
    if (t < 1e-6) t = 0;
    if (i >= sourceFrames - 1) {
      i = sourceFrames - 1;
      t = 0;
    }
    out.push({ i, t });
  }
  return out;
}

/**
 * Decode -> [Real-ESRGAN] -> [RIFE] -> encode, streaming rgb24 frames between two ffmpeg processes.
 * opts.upscaler / opts.interpolator may be null to skip that stage.
 */
async function runAiPipeline(opts) {
  const { input, info, upscaler, interpolator, outFps, onProgress, signal, encodeJob } = opts;
  const srcW = info.width;
  const srcH = info.height;
  const srcFps = info.fps;
  const sourceFrames = Math.max(1, Math.round(info.duration * srcFps));
  const frameSize = srcW * srcH * 3;
  const scale = upscaler ? upscaler.scale : 1;
  const W = srcW * scale;
  const H = srcH * scale;
  const fps = interpolator ? outFps : srcFps;
  const schedule = frameSchedule(sourceFrames, srcFps, fps);

  const decoder = spawn(ff.binary("ffmpeg"), ff.buildDecodeArgs(input), { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  let decodeErr = "";
  decoder.stderr.on("data", (d) => (decodeErr = (decodeErr + d).slice(-4000)));
  const kill = () => decoder.kill("SIGKILL");
  signal?.addEventListener("abort", kill, { once: true });
  const reader = new FrameReader(decoder.stdout, frameSize);

  const cache = new Map();
  let nextSource = 0;
  let exhausted = false;
  const getFrame = async (i) => {
    while (!cache.has(i) && !exhausted) {
      const raw = await reader.next();
      if (!raw) {
        exhausted = true;
        break;
      }
      let frame = { width: srcW, height: srcH, data: new Uint8Array(raw.buffer, raw.byteOffset, raw.length) };
      if (upscaler) frame = await upscaler.upscale(frame);
      cache.set(nextSource++, frame);
    }
    for (const k of cache.keys()) if (k < i) cache.delete(k);
    if (cache.has(i)) return cache.get(i);
    return cache.get(Math.max(...cache.keys(), 0)) ?? null;
  };

  let written = 0;
  const writer = async (stdin) => {
    for (let k = 0; k < schedule.length; k++) {
      if (signal?.aborted) throw new Error("cancelled");
      const { i, t } = schedule[k];
      const a = await getFrame(i);
      if (!a) break;
      let frame = a;
      if (t > 0 && interpolator) {
        const b = await getFrame(i + 1);
        if (b && b !== a) frame = await interpolator.interpolate(a, b, t);
      }
      if (!stdin.write(Buffer.from(frame.data.buffer, frame.data.byteOffset, frame.data.length))) await once(stdin, "drain");
      written++;
      onProgress?.(Math.min(0.99, (k + 1) / schedule.length));
    }
    stdin.end();
  };

  const args = ff.buildEncodeArgs({ ...encodeJob, raw: { width: W, height: H, fps } });
  try {
    await ff.run(args, { stdinWriter: writer, signal });
  } finally {
    signal?.removeEventListener("abort", kill);
    kill();
  }
  const [code] = decoder.exitCode === null ? await once(decoder, "close") : [decoder.exitCode];
  if (code && code !== 0 && !signal?.aborted && !exhausted) throw new Error(`decoder failed: ${decodeErr.trim()}`);
  onProgress?.(1);
  return { width: W, height: H, fps, frames: written };
}

module.exports = { FrameReader, frameSchedule, runAiPipeline };
