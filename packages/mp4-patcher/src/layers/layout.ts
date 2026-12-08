import { Mp4Error, Writer } from "../bytes.js";
import { type Box, type BoxSpan, boxSize, serializeBox } from "../boxes.js";
import { buildChunkOffsets, parseChunkOffsets } from "../tables.js";
import { chunkOffsetBox, getTracks } from "../track.js";

const PADDING_TYPES = new Set(["free", "skip", "wide"]);

export interface LayoutOptions {
  /** Put moov before mdat (progressive playback). Default true. */
  faststart: boolean;
  /** Store every chunk offset table as co64. Default false (co64 only where needed). */
  forceCo64: boolean;
  /** Drop top-level free/skip/wide padding. Default true. */
  dropPadding: boolean;
  /** Pad so the first mdat payload starts on this byte boundary (0 disables). */
  alignMdat: number;
}

export interface LayoutResult {
  data: Uint8Array;
  order: string[];
  co64Tracks: number[];
  moovBeforeMdat: boolean;
}

interface Planned {
  span: BoxSpan;
  newStart: number;
}

/**
 * Rebuilds the top-level structure (ftyp, moov, media) and re-indexes every stco/co64 entry so it
 * points at the same sample bytes in the new layout. Offsets are recomputed from the originals,
 * and moov is re-serialized until its size is stable (an stco -> co64 switch changes it).
 */
export function rebuildLayout(src: Uint8Array, boxes: BoxSpan[], moov: Box, opt: LayoutOptions): LayoutResult {
  const ftyp = boxes.filter((b) => b.type === "ftyp");
  const media = boxes.filter((b) => b.type !== "ftyp" && b.type !== "moov" && !(opt.dropPadding && PADDING_TYPES.has(b.type)));
  const tracks = getTracks(moov);
  const original = tracks.map((t) => {
    const b = chunkOffsetBox(t.stbl);
    return parseChunkOffsets(b.type, b.payload!).offsets;
  });

  const containing = (off: number): BoxSpan => {
    for (const b of boxes) if (off >= b.start && off < b.start + b.size) return b;
    throw new Mp4Error(`chunk offset ${off} is outside every top-level atom`);
  };
  const owners = original.map((offs) => offs.map(containing));
  for (const list of owners) {
    for (const o of list) {
      if (o.type === "moov" || o.type === "ftyp" || (opt.dropPadding && PADDING_TYPES.has(o.type))) {
        throw new Mp4Error(`sample data stored inside a '${o.type}' atom cannot be relocated`);
      }
    }
  }

  let moovSize = boxSize(moov);
  let co64Tracks: number[] = [];
  for (let pass = 0; pass < 4; pass++) {
    let cursor = ftyp.reduce((a, b) => a + b.size, 0);
    const before = opt.faststart ? [] : media;
    const after = opt.faststart ? media : [];
    const planned: Planned[] = [];
    for (const b of before) {
      planned.push({ span: b, newStart: cursor });
      cursor += b.size;
    }
    const moovStart = cursor;
    cursor += moovSize;
    let pad = 0;
    const firstMdat = after.find((b) => b.type === "mdat");
    if (opt.alignMdat > 0 && firstMdat && (cursor + firstMdat.headerSize) % opt.alignMdat !== 0) {
      // a free atom is at least 8 bytes, so size it to land the mdat payload on the boundary
      const payloadAt = cursor + 8 + firstMdat.headerSize;
      pad = (opt.alignMdat - (payloadAt % opt.alignMdat)) % opt.alignMdat;
      cursor += pad + 8;
    }
    const withFree = opt.alignMdat > 0 && firstMdat !== undefined && (cursor - moovStart - moovSize) > 0;
    for (const b of after) {
      planned.push({ span: b, newStart: cursor });
      cursor += b.size;
    }
    const moved = new Map(planned.map((p) => [p.span, p.newStart]));

    co64Tracks = [];
    tracks.forEach((t, i) => {
      const next = original[i].map((o, j) => o - owners[i][j].start + moved.get(owners[i][j])!);
      const built = buildChunkOffsets(next, opt.forceCo64);
      const box = chunkOffsetBox(t.stbl);
      box.type = built.type;
      box.payload = built.payload;
      if (built.type === "co64") co64Tracks.push(t.index);
    });

    const size = boxSize(moov);
    if (size !== moovSize) {
      moovSize = size;
      continue;
    }

    const out = new Uint8Array(cursor);
    let w = 0;
    for (const b of ftyp) {
      out.set(src.subarray(b.start, b.start + b.size), w);
      w += b.size;
    }
    for (const b of before) {
      out.set(src.subarray(b.start, b.start + b.size), moved.get(b)!);
    }
    out.set(serializeBox(moov), moovStart);
    if (withFree) {
      const free = new Writer(pad + 8).u32(pad + 8).fourcc("free").zeros(pad).finish();
      out.set(free, moovStart + moovSize);
    }
    for (const b of after) {
      out.set(src.subarray(b.start, b.start + b.size), moved.get(b)!);
    }
    const order = [...ftyp, ...before].map((b) => b.type);
    order.push("moov");
    if (withFree) order.push("free");
    order.push(...after.map((b) => b.type));
    return { data: out, order, co64Tracks, moovBeforeMdat: opt.faststart || !media.some((b) => b.type === "mdat") };
  }
  throw new Mp4Error("moov size did not stabilise while re-indexing chunk offsets");
}
