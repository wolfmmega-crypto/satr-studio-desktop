"use strict";

const f32 = new Float32Array(1);
const u32 = new Uint32Array(f32.buffer);

/** IEEE 754 binary32 -> binary16 with round-to-nearest-even. */
function toHalf(v) {
  f32[0] = v;
  const x = u32[0];
  const sign = (x >>> 16) & 0x8000;
  const exp = (x >>> 23) & 0xff;
  let mant = x & 0x7fffff;
  if (exp === 0xff) return sign | 0x7c00 | (mant ? 0x200 : 0);
  let e = exp - 127 + 15;
  if (e >= 0x1f) return sign | 0x7c00;
  if (e <= 0) {
    if (e < -10) return sign;
    mant |= 0x800000;
    const shift = 14 - e;
    let half = mant >>> shift;
    const rem = mant & ((1 << shift) - 1);
    const mid = 1 << (shift - 1);
    if (rem > mid || (rem === mid && (half & 1))) half++;
    return sign | half;
  }
  let half = (e << 10) | (mant >>> 13);
  const rem = mant & 0x1fff;
  if (rem > 0x1000 || (rem === 0x1000 && (half & 1))) half++;
  return sign | half;
}

function fromHalf(h) {
  const sign = h & 0x8000 ? -1 : 1;
  const exp = (h >>> 10) & 0x1f;
  const mant = h & 0x3ff;
  if (exp === 0) return sign * mant * 2 ** -24;
  if (exp === 0x1f) return mant ? NaN : sign * Infinity;
  return sign * (1 + mant / 1024) * 2 ** (exp - 15);
}

function float32ToFloat16(src) {
  const out = new Uint16Array(src.length);
  for (let i = 0; i < src.length; i++) out[i] = toHalf(src[i]);
  return out;
}

function float16ToFloat32(src) {
  const out = new Float32Array(src.length);
  for (let i = 0; i < src.length; i++) out[i] = fromHalf(src[i]);
  return out;
}

/**
 * Copies a region of an interleaved rgb24 frame into planar CHW float32 (0..1),
 * padding to padW x padH by repeating the edge pixels.
 */
function regionToCHW(frame, x, y, w, h, padW = w, padH = h) {
  const { data, width } = frame;
  const plane = padW * padH;
  const out = new Float32Array(3 * plane);
  for (let j = 0; j < padH; j++) {
    const sy = y + Math.min(j, h - 1);
    for (let i = 0; i < padW; i++) {
      const sx = x + Math.min(i, w - 1);
      const s = (sy * width + sx) * 3;
      const d = j * padW + i;
      out[d] = data[s] / 255;
      out[plane + d] = data[s + 1] / 255;
      out[2 * plane + d] = data[s + 2] / 255;
    }
  }
  return out;
}

/** Writes a region of a planar CHW float tensor (width tw) into an rgb24 frame at (dx, dy). */
function chwToRegion(chw, tw, th, sx, sy, w, h, dst, dx, dy) {
  const plane = tw * th;
  for (let j = 0; j < h; j++) {
    for (let i = 0; i < w; i++) {
      const s = (sy + j) * tw + (sx + i);
      const d = ((dy + j) * dst.width + (dx + i)) * 3;
      dst.data[d] = clampByte(chw[s]);
      dst.data[d + 1] = clampByte(chw[plane + s]);
      dst.data[d + 2] = clampByte(chw[2 * plane + s]);
    }
  }
}

function clampByte(v) {
  const n = Math.round(v * 255);
  return n < 0 ? 0 : n > 255 ? 255 : n;
}

module.exports = { toHalf, fromHalf, float32ToFloat16, float16ToFloat32, regionToCHW, chwToRegion };
