"use strict";

const { createSession, tensorType } = require("./ort.js");
const { float32ToFloat16, float16ToFloat32, regionToCHW, chwToRegion } = require("./tensor.js");

const ALIGN = 32;

/**
 * RIFE v4.x frame interpolation. Supports the two common ONNX export layouts:
 *  - three inputs (img0, img1, timestep), timestep shaped [1], [1,1,1,1] or [1,1,H,W]
 *  - one 7-channel input: img0 (3) + img1 (3) + a timestep plane (1)
 * Frames are edge-padded to a multiple of 32, as the flow network requires.
 */
class Interpolator {
  constructor(session, ort, provider) {
    this.session = session;
    this.ort = ort;
    this.provider = provider;
    this.outputName = session.outputNames[0];
    const meta = session.inputMetadata ?? [];
    this.type = tensorType(meta[0]);
    if (session.inputNames.length >= 3) {
      const find = (re, fallback) => session.inputNames.find((n) => re.test(n)) ?? session.inputNames[fallback];
      this.layout = "split";
      this.names = { img0: find(/img0|frame0|i0/i, 0), img1: find(/img1|frame1|i1/i, 1), t: find(/time|step|^t$/i, 2) };
      const tMeta = meta.find((m) => m.name === this.names.t);
      this.timestepShape = tMeta && tMeta.isTensor ? tMeta.shape : [1];
    } else {
      const shape = meta[0]?.shape ?? [];
      this.layout = shape[1] === 6 ? "concat6" : "concat7";
      this.inputName = session.inputNames[0];
    }
  }

  static async create(modelPath, options = {}) {
    const { session, provider, ort } = await createSession(modelPath, options);
    return new Interpolator(session, ort, provider);
  }

  tensor(values, dims) {
    const data = this.type === "float16" ? float32ToFloat16(values) : values;
    return new this.ort.Tensor(this.type, data, dims);
  }

  /** Returns the frame at time t (0..1) between frames a and b (rgb24, same size). */
  async interpolate(a, b, t) {
    const { width, height } = a;
    const pw = Math.ceil(width / ALIGN) * ALIGN;
    const ph = Math.ceil(height / ALIGN) * ALIGN;
    const x0 = regionToCHW(a, 0, 0, width, height, pw, ph);
    const x1 = regionToCHW(b, 0, 0, width, height, pw, ph);
    const plane = pw * ph;
    let feeds;
    if (this.layout === "split") {
      const ts = this.timestepShape;
      const full = ts.length === 4 && (ts[2] !== 1 || ts[3] !== 1);
      const tDims = full ? [1, 1, ph, pw] : ts.length === 4 ? [1, 1, 1, 1] : [1];
      feeds = {
        [this.names.img0]: this.tensor(x0, [1, 3, ph, pw]),
        [this.names.img1]: this.tensor(x1, [1, 3, ph, pw]),
        [this.names.t]: this.tensor(new Float32Array(full ? plane : 1).fill(t), tDims),
      };
    } else {
      const channels = this.layout === "concat6" ? 6 : 7;
      const x = new Float32Array(channels * plane);
      x.set(x0, 0);
      x.set(x1, 3 * plane);
      if (channels === 7) x.fill(t, 6 * plane);
      feeds = { [this.inputName]: this.tensor(x, [1, channels, ph, pw]) };
    }
    const out = (await this.session.run(feeds))[this.outputName];
    const values = out.type === "float16" ? float16ToFloat32(out.data) : out.data;
    const frame = { width, height, data: new Uint8Array(width * height * 3) };
    chwToRegion(values, pw, ph, 0, 0, width, height, frame, 0, 0);
    return frame;
  }
}

module.exports = { Interpolator, ALIGN };
