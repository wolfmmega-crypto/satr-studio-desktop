import { Mp4Error, fourcc, view } from "./bytes.js";
import { type Box, at, childrenOf, need, needPayload, scanBoxes } from "./boxes.js";
import {
  type ChunkOffsets,
  parseChunkOffsets,
  parseStsc,
  parseStsz,
  parseStts,
  samplesPerChunk,
  sttsTotals,
} from "./tables.js";

export interface Track {
  trak: Box;
  index: number;
  handler: string;
  codec: string;
  mdhd: Box;
  tkhd: Box;
  stbl: Box;
}

export function getTracks(moov: Box): Track[] {
  return childrenOf(moov, "trak").map((trak, index) => {
    const hdlr = needPayload(trak, "mdia/hdlr");
    const stsd = needPayload(trak, "mdia/minf/stbl/stsd");
    return {
      trak,
      index,
      handler: fourcc(hdlr, 8),
      codec: stsd.length >= 16 ? fourcc(stsd, 12) : "????",
      mdhd: need(trak, "mdia/mdhd"),
      tkhd: need(trak, "tkhd"),
      stbl: need(trak, "mdia/minf/stbl"),
    };
  });
}

export function chunkOffsetBox(stbl: Box): Box {
  const b = at(stbl, "stco") ?? at(stbl, "co64");
  if (!b?.payload) throw new Mp4Error("track has neither 'stco' nor 'co64'");
  return b;
}

export function readChunkOffsets(stbl: Box): ChunkOffsets {
  const b = chunkOffsetBox(stbl);
  return parseChunkOffsets(b.type, b.payload!);
}

export interface SampleLayout {
  offsets: number[];
  sizes: number[];
  chunkOffsets: ChunkOffsets;
  perChunk: number[];
}

/** Absolute file offset and size of every sample in a track. */
export function sampleLayout(stbl: Box): SampleLayout {
  const { sizes } = parseStsz(needPayload(stbl, "stsz"));
  const stsc = parseStsc(needPayload(stbl, "stsc"));
  const chunkOffsets = readChunkOffsets(stbl);
  const perChunk = samplesPerChunk(stsc, chunkOffsets.offsets.length);
  const offsets: number[] = [];
  let s = 0;
  for (let c = 0; c < perChunk.length; c++) {
    let pos = chunkOffsets.offsets[c];
    for (let k = 0; k < perChunk[c]; k++) {
      if (s >= sizes.length) throw new Mp4Error("stsc describes more samples than stsz holds");
      offsets.push(pos);
      pos += sizes[s];
      s++;
    }
  }
  if (s !== sizes.length) throw new Mp4Error(`stsc covers ${s} samples but stsz holds ${sizes.length}`);
  return { offsets, sizes, chunkOffsets, perChunk };
}

export function sampleCount(stbl: Box): number {
  return sttsTotals(parseStts(needPayload(stbl, "stts"))).samples;
}

/** Most common frame delta of a track, in media timescale units. */
export function typicalDelta(stbl: Box): number {
  const entries = parseStts(needPayload(stbl, "stts"));
  let best = entries[0];
  for (const e of entries) if (!best || e.count > best.count) best = e;
  if (!best || best.delta === 0) throw new Mp4Error("cannot derive a frame duration from 'stts'");
  return best.delta;
}

/** NAL length field size (1, 2 or 4 bytes) from avcC / hvcC, or null for other codecs. */
export function nalLengthSize(stbl: Box): { family: "avc" | "hevc"; lengthSize: number } | null {
  const stsd = needPayload(stbl, "stsd");
  const dv = view(stsd);
  const entryStart = 8;
  const entrySize = dv.getUint32(entryStart);
  const codec = fourcc(stsd, entryStart + 4);
  const family = ["avc1", "avc3"].includes(codec) ? "avc" : ["hvc1", "hev1"].includes(codec) ? "hevc" : null;
  if (!family) return null;
  // sample entry (8) + VisualSampleEntry fields (70) precede the child atoms
  const childStart = entryStart + 8 + 8 + 70;
  const children = scanBoxes(stsd, childStart, entryStart + entrySize);
  const cfg = children.find((c) => c.type === (family === "avc" ? "avcC" : "hvcC"));
  if (!cfg) return null;
  const body = cfg.start + cfg.headerSize;
  const byte = family === "avc" ? stsd[body + 4] : stsd[body + 21];
  return { family, lengthSize: (byte & 3) + 1 };
}
