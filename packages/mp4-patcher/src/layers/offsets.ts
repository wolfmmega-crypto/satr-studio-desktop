import type { Box } from "../boxes.js";
import { buildChunkOffsets, parseChunkOffsets } from "../tables.js";
import { chunkOffsetBox, getTracks } from "../track.js";

function replaceOffsets(stbl: Box, offsets: number[], force64: boolean): "stco" | "co64" {
  const box = chunkOffsetBox(stbl);
  const built = buildChunkOffsets(offsets, force64);
  box.type = built.type;
  box.payload = built.payload;
  return built.type;
}

export function setChunkOffsets(stbl: Box, offsets: number[], keep64 = false): "stco" | "co64" {
  const current = chunkOffsetBox(stbl);
  return replaceOffsets(stbl, offsets, keep64 && current.type === "co64");
}

/**
 * Layer 7 (offset integrity): every track is re-encoded as 'stco' when all its offsets fit in 32 bits,
 * otherwise as 'co64'. `force64` promotes every track to 'co64'.
 */
export function finalizeChunkOffsets(moov: Box, force64: boolean): { co64Tracks: number[] } {
  const co64Tracks: number[] = [];
  for (const t of getTracks(moov)) {
    const box = chunkOffsetBox(t.stbl);
    const { offsets, is64 } = parseChunkOffsets(box.type, box.payload!);
    const type = replaceOffsets(t.stbl, offsets, force64 || (is64 && offsets.some((o) => o > 0xffffffff)));
    if (type === "co64") co64Tracks.push(t.index);
  }
  return { co64Tracks };
}

/** Adds `delta` to every chunk offset at or after `from` (used when the moov in front of mdat changes size). */
export function shiftChunkOffsets(moov: Box, from: number, delta: number): void {
  if (delta === 0) return;
  for (const t of getTracks(moov)) {
    const box = chunkOffsetBox(t.stbl);
    const { offsets, is64 } = parseChunkOffsets(box.type, box.payload!);
    const next = offsets.map((o) => (o >= from ? o + delta : o));
    replaceOffsets(t.stbl, next, is64);
  }
}
