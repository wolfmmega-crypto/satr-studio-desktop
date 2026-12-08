"use strict";

const { regionToCHW, chwToRegion } = require("./tensor.js");

/**
 * Splits a frame into core tiles of at most `tile` px. Each tile is fed to the model with `overlap` px
 * of real context on every side (clipped at the frame edge); only the core is kept, so seams disappear.
 * Peak GPU memory is bounded by the (tile + 2 * overlap)^2 input instead of the whole frame.
 */
function planTiles(width, height, tile = 512, overlap = 16) {
  if (tile < 32) throw new Error("tile size must be at least 32 px");
  const tiles = [];
  for (let y = 0; y < height; y += tile) {
    for (let x = 0; x < width; x += tile) {
      const w = Math.min(tile, width - x);
      const h = Math.min(tile, height - y);
      const ix = Math.max(0, x - overlap);
      const iy = Math.max(0, y - overlap);
      const iw = Math.min(width, x + w + overlap) - ix;
      const ih = Math.min(height, y + h + overlap) - iy;
      tiles.push({ x, y, w, h, ix, iy, iw, ih });
    }
  }
  return tiles;
}

/**
 * Upscales an rgb24 frame tile by tile.
 * runTile(chw, w, h) must resolve to a CHW float tensor of (w * scale) x (h * scale).
 */
async function upscaleTiled(frame, scale, runTile, { tile = 512, overlap = 16 } = {}) {
  const out = { width: frame.width * scale, height: frame.height * scale, data: null };
  out.data = new Uint8Array(out.width * out.height * 3);
  for (const t of planTiles(frame.width, frame.height, tile, overlap)) {
    const input = regionToCHW(frame, t.ix, t.iy, t.iw, t.ih);
    const result = await runTile(input, t.iw, t.ih);
    const tw = t.iw * scale;
    const th = t.ih * scale;
    if (result.length !== 3 * tw * th) {
      throw new Error(`model returned ${result.length} values, expected ${3 * tw * th} for a ${scale}x tile`);
    }
    chwToRegion(result, tw, th, (t.x - t.ix) * scale, (t.y - t.iy) * scale, t.w * scale, t.h * scale, out, t.x * scale, t.y * scale);
  }
  return out;
}

module.exports = { planTiles, upscaleTiled };
