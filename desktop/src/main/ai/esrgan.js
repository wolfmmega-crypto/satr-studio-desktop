"use strict";

const { createSession, staticSize, tensorType } = require("./ort.js");
const { float32ToFloat16, float16ToFloat32 } = require("./tensor.js");
const { upscaleTiled } = require("./tiling.js");

/** Edge-pads a CHW tensor from w x h to pw x ph. */
function padCHW(chw, w, h, pw, ph) {
  if (w === pw && h === ph) return chw;
  const out = new Float32Array(3 * pw * ph);
  for (let c = 0; c < 3; c++) {
    for (let j = 0; j < ph; j++) {
      const sy = Math.min(j, h - 1);
      for (let i = 0; i < pw; i++) out[c * pw * ph + j * pw + i] = chw[c * w * h + sy * w + Math.min(i, w - 1)];
    }
  }
  return out;
}

/** Crops the top-left w x h of a CHW tensor sized pw x ph. */
function cropCHW(chw, pw, ph, w, h) {
  if (w === pw && h === ph) return chw;
  const out = new Float32Array(3 * w * h);
  for (let c = 0; c < 3; c++) {
    for (let j = 0; j < h; j++) {
      out.set(chw.subarray(c * pw * ph + j * pw, c * pw * ph + j * pw + w), c * w * h + j * w);
    }
  }
  return out;
}

/**
 * Real-ESRGAN x2plus (FP16 or FP32 ONNX, NCHW RGB 0..1). Frames are processed in 512 px tiles so a
 * 1080p or 4K frame never has to fit in GPU memory at once.
 */
class Upscaler {
  constructor(session, ort, provider, { scale = 2, tile = 512, overlap = 16 } = {}) {
    this.session = session;
    this.ort = ort;
    this.provider = provider;
    this.scale = scale;
    this.overlap = overlap;
    const meta = session.inputMetadata?.[0];
    this.inputName = session.inputNames[0];
    this.outputName = session.outputNames[0];
    this.type = tensorType(meta);
    this.fixed = staticSize(meta);
    // a model exported with a fixed input size dictates the tile size (minus the overlap on both sides)
    this.tile = this.fixed ? Math.min(this.fixed.w, this.fixed.h) - 2 * overlap : tile;
  }

  static async create(modelPath, options = {}) {
    const { session, provider, ort } = await createSession(modelPath, options);
    return new Upscaler(session, ort, provider, options);
  }

  async runTile(chw, w, h) {
    const pw = this.fixed ? this.fixed.w : w;
    const ph = this.fixed ? this.fixed.h : h;
    const padded = padCHW(chw, w, h, pw, ph);
    const data = this.type === "float16" ? float32ToFloat16(padded) : padded;
    const input = new this.ort.Tensor(this.type, data, [1, 3, ph, pw]);
    const out = (await this.session.run({ [this.inputName]: input }))[this.outputName];
    const values = out.type === "float16" ? float16ToFloat32(out.data) : out.data;
    return cropCHW(values, pw * this.scale, ph * this.scale, w * this.scale, h * this.scale);
  }

  upscale(frame) {
    return upscaleTiled(frame, this.scale, (c, w, h) => this.runTile(c, w, h), { tile: this.tile, overlap: this.overlap });
  }
}

module.exports = { Upscaler, padCHW, cropCHW };
