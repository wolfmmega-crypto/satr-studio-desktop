import { Mp4Error, U32_MAX, Writer, readI64, readU64, view } from "./bytes.js";
import type { Box } from "./boxes.js";

function header(p: Uint8Array): { version: number; flags: number } {
  if (p.length < 4) throw new Mp4Error("full box payload too short");
  return { version: p[0], flags: (p[1] << 16) | (p[2] << 8) | p[3] };
}

function writeHeader(w: Writer, version: number, flags: number): void {
  w.u8(version).u8((flags >> 16) & 0xff).u8((flags >> 8) & 0xff).u8(flags & 0xff);
}

function checkLen(p: Uint8Array, need: number, what: string): void {
  if (p.length < need) throw new Mp4Error(`${what} is truncated (${p.length} < ${need} bytes)`);
}

/* ------------------------------------------------------------------ stts */
export interface SttsEntry {
  count: number;
  delta: number;
}

export function parseStts(p: Uint8Array): SttsEntry[] {
  const dv = view(p);
  const n = dv.getUint32(4);
  checkLen(p, 8 + n * 8, "stts");
  const out: SttsEntry[] = [];
  for (let i = 0; i < n; i++) out.push({ count: dv.getUint32(8 + i * 8), delta: dv.getUint32(12 + i * 8) });
  return out;
}

export function buildStts(entries: SttsEntry[]): Uint8Array {
  const w = new Writer(8 + entries.length * 8);
  writeHeader(w, 0, 0);
  w.u32(entries.length);
  for (const e of entries) w.u32(e.count).u32(e.delta);
  return w.finish();
}

export function sttsTotals(entries: SttsEntry[]): { samples: number; duration: number } {
  let samples = 0;
  let duration = 0;
  for (const e of entries) {
    samples += e.count;
    duration += e.count * e.delta;
  }
  return { samples, duration };
}

/** Collapses adjacent entries with the same delta. */
export function compactStts(entries: SttsEntry[]): SttsEntry[] {
  const out: SttsEntry[] = [];
  for (const e of entries) {
    if (e.count === 0) continue;
    const last = out[out.length - 1];
    if (last && last.delta === e.delta) last.count += e.count;
    else out.push({ ...e });
  }
  return out;
}

/* ------------------------------------------------------------------ ctts */
export interface CttsTable {
  version: number;
  entries: { count: number; offset: number }[];
}

export function parseCtts(p: Uint8Array): CttsTable {
  const { version } = header(p);
  const dv = view(p);
  const n = dv.getUint32(4);
  checkLen(p, 8 + n * 8, "ctts");
  const entries = [];
  for (let i = 0; i < n; i++) {
    const count = dv.getUint32(8 + i * 8);
    const offset = version === 1 ? dv.getInt32(12 + i * 8) : dv.getUint32(12 + i * 8);
    entries.push({ count, offset });
  }
  return { version, entries };
}

export function buildCtts(t: CttsTable): Uint8Array {
  const version = t.entries.some((e) => e.offset < 0) ? 1 : t.version;
  const w = new Writer(8 + t.entries.length * 8);
  writeHeader(w, version, 0);
  w.u32(t.entries.length);
  for (const e of t.entries) {
    w.u32(e.count);
    if (version === 1) w.i32(e.offset);
    else w.u32(e.offset);
  }
  return w.finish();
}

/* ------------------------------------------------------------------ stsz */
export interface StszTable {
  sampleSize: number;
  count: number;
  sizes: number[];
}

export function parseStsz(p: Uint8Array): StszTable {
  const dv = view(p);
  checkLen(p, 12, "stsz");
  const sampleSize = dv.getUint32(4);
  const count = dv.getUint32(8);
  if (sampleSize !== 0) return { sampleSize, count, sizes: new Array(count).fill(sampleSize) };
  checkLen(p, 12 + count * 4, "stsz");
  const sizes = new Array<number>(count);
  for (let i = 0; i < count; i++) sizes[i] = dv.getUint32(12 + i * 4);
  return { sampleSize, count, sizes };
}

export function buildStsz(sizes: number[]): Uint8Array {
  const uniform = sizes.length > 0 && sizes.every((s) => s === sizes[0]);
  const w = new Writer(12 + (uniform ? 0 : sizes.length * 4));
  writeHeader(w, 0, 0);
  if (uniform) {
    w.u32(sizes[0]).u32(sizes.length);
  } else {
    w.u32(0).u32(sizes.length);
    for (const s of sizes) w.u32(s);
  }
  return w.finish();
}

/* ------------------------------------------------------------------ stsc */
export interface StscEntry {
  firstChunk: number;
  samplesPerChunk: number;
  descriptionIndex: number;
}

export function parseStsc(p: Uint8Array): StscEntry[] {
  const dv = view(p);
  const n = dv.getUint32(4);
  checkLen(p, 8 + n * 12, "stsc");
  const out: StscEntry[] = [];
  for (let i = 0; i < n; i++) {
    out.push({
      firstChunk: dv.getUint32(8 + i * 12),
      samplesPerChunk: dv.getUint32(12 + i * 12),
      descriptionIndex: dv.getUint32(16 + i * 12),
    });
  }
  return out;
}

export function buildStsc(entries: StscEntry[]): Uint8Array {
  const w = new Writer(8 + entries.length * 12);
  writeHeader(w, 0, 0);
  w.u32(entries.length);
  for (const e of entries) w.u32(e.firstChunk).u32(e.samplesPerChunk).u32(e.descriptionIndex);
  return w.finish();
}

/** Samples in each chunk, expanded from the run-length stsc table. */
export function samplesPerChunk(stsc: StscEntry[], chunkCount: number): number[] {
  const out = new Array<number>(chunkCount).fill(0);
  for (let i = 0; i < stsc.length; i++) {
    const from = stsc[i].firstChunk;
    const to = i + 1 < stsc.length ? stsc[i + 1].firstChunk : chunkCount + 1;
    if (from < 1 || to < from) throw new Mp4Error("stsc first_chunk values are not increasing");
    for (let c = from; c < to && c <= chunkCount; c++) out[c - 1] = stsc[i].samplesPerChunk;
  }
  return out;
}

/* ------------------------------------------------------------ stco / co64 */
export interface ChunkOffsets {
  is64: boolean;
  offsets: number[];
}

export function parseChunkOffsets(type: string, p: Uint8Array): ChunkOffsets {
  const dv = view(p);
  const n = dv.getUint32(4);
  const is64 = type === "co64";
  checkLen(p, 8 + n * (is64 ? 8 : 4), type);
  const offsets = new Array<number>(n);
  for (let i = 0; i < n; i++) offsets[i] = is64 ? readU64(dv, 8 + i * 8) : dv.getUint32(8 + i * 4);
  return { is64, offsets };
}

/** Builds 'stco' when every offset fits in 32 bits, otherwise (or when forced) 'co64'. */
export function buildChunkOffsets(offsets: number[], force64 = false): { type: "stco" | "co64"; payload: Uint8Array } {
  const is64 = force64 || offsets.some((o) => o > U32_MAX);
  const w = new Writer(8 + offsets.length * (is64 ? 8 : 4));
  writeHeader(w, 0, 0);
  w.u32(offsets.length);
  for (const o of offsets) {
    if (is64) w.u64(o);
    else w.u32(o);
  }
  return { type: is64 ? "co64" : "stco", payload: w.finish() };
}

/* ------------------------------------------------------------------ stss */
export function parseStss(p: Uint8Array): number[] {
  const dv = view(p);
  const n = dv.getUint32(4);
  checkLen(p, 8 + n * 4, "stss");
  const out = new Array<number>(n);
  for (let i = 0; i < n; i++) out[i] = dv.getUint32(8 + i * 4);
  return out;
}

export function buildStss(samples: number[]): Uint8Array {
  const w = new Writer(8 + samples.length * 4);
  writeHeader(w, 0, 0);
  w.u32(samples.length);
  for (const s of samples) w.u32(s);
  return w.finish();
}

/* ------------------------------------------------------------------ elst */
export interface ElstEntry {
  segmentDuration: number;
  mediaTime: number;
  rate: number;
}

export function parseElst(p: Uint8Array): { version: number; entries: ElstEntry[] } {
  const { version } = header(p);
  const dv = view(p);
  const n = dv.getUint32(4);
  const step = version === 1 ? 20 : 12;
  checkLen(p, 8 + n * step, "elst");
  const entries: ElstEntry[] = [];
  for (let i = 0; i < n; i++) {
    const o = 8 + i * step;
    if (version === 1) {
      entries.push({ segmentDuration: readU64(dv, o), mediaTime: readI64(dv, o + 8), rate: dv.getUint32(o + 16) });
    } else {
      entries.push({ segmentDuration: dv.getUint32(o), mediaTime: dv.getInt32(o + 4), rate: dv.getUint32(o + 8) });
    }
  }
  return { version, entries };
}

export function buildElst(entries: ElstEntry[]): Uint8Array {
  const v1 = entries.some((e) => e.segmentDuration > U32_MAX || e.mediaTime > 0x7fffffff);
  const w = new Writer(8 + entries.length * 20);
  writeHeader(w, v1 ? 1 : 0, 0);
  w.u32(entries.length);
  for (const e of entries) {
    if (v1) w.u64(e.segmentDuration).i64(e.mediaTime);
    else w.u32(e.segmentDuration).i32(e.mediaTime);
    w.u32(e.rate);
  }
  return w.finish();
}

/* -------------------------------------------- mvhd / mdhd / tkhd timing */
export type TimeBoxKind = "mvhd" | "mdhd" | "tkhd";

interface TimeLayout {
  version: number;
  timescaleAt: number | null;
  durationAt: number;
  durationBytes: 4 | 8;
}

function layout(kind: TimeBoxKind, p: Uint8Array): TimeLayout {
  const v = p[0];
  if (kind === "tkhd") {
    return v === 1
      ? { version: 1, timescaleAt: null, durationAt: 4 + 8 + 8 + 4 + 4, durationBytes: 8 }
      : { version: 0, timescaleAt: null, durationAt: 4 + 4 + 4 + 4 + 4, durationBytes: 4 };
  }
  return v === 1
    ? { version: 1, timescaleAt: 4 + 8 + 8, durationAt: 4 + 8 + 8 + 4, durationBytes: 8 }
    : { version: 0, timescaleAt: 4 + 4 + 4, durationAt: 4 + 4 + 4 + 4, durationBytes: 4 };
}

export interface TimeFields {
  timescale: number | null;
  duration: number;
}

export function readTime(kind: TimeBoxKind, p: Uint8Array): TimeFields {
  const l = layout(kind, p);
  checkLen(p, l.durationAt + l.durationBytes, kind);
  const dv = view(p);
  const duration = l.durationBytes === 8 ? readU64(dv, l.durationAt) : dv.getUint32(l.durationAt);
  return { timescale: l.timescaleAt === null ? null : dv.getUint32(l.timescaleAt), duration };
}

/** Re-encodes a version-0 header as version 1 (64-bit times) so large durations fit. */
function upgradeToV1(kind: TimeBoxKind, p: Uint8Array): Uint8Array {
  if (p[0] === 1) return p;
  const dv = view(p);
  const w = new Writer(p.length + 12);
  w.u8(1).bytes(p.subarray(1, 4));
  w.u64(dv.getUint32(4)).u64(dv.getUint32(8));
  if (kind === "tkhd") {
    w.u32(dv.getUint32(12)).u32(dv.getUint32(16)).u64(dv.getUint32(20));
    w.bytes(p.subarray(24));
  } else {
    w.u32(dv.getUint32(12)).u64(dv.getUint32(16));
    w.bytes(p.subarray(20));
  }
  return w.finish();
}

/** Returns a new payload with the given timing fields replaced. */
export function writeTime(kind: TimeBoxKind, p: Uint8Array, next: Partial<TimeFields>): Uint8Array {
  let out: Uint8Array = p.slice();
  if (next.duration !== undefined && next.duration > U32_MAX && out[0] === 0) out = upgradeToV1(kind, out);
  const l = layout(kind, out);
  const dv = view(out);
  if (next.timescale !== undefined && next.timescale !== null) {
    if (l.timescaleAt === null) throw new Mp4Error(`${kind} has no timescale`);
    if (next.timescale < 1 || next.timescale > U32_MAX) throw new Mp4Error(`timescale ${next.timescale} out of range`);
    dv.setUint32(l.timescaleAt, next.timescale);
  }
  if (next.duration !== undefined) {
    if (l.durationBytes === 8) dv.setBigUint64(l.durationAt, BigInt(next.duration));
    else dv.setUint32(l.durationAt, next.duration);
  }
  return out;
}

export function setTime(box: Box, kind: TimeBoxKind, next: Partial<TimeFields>): void {
  if (!box.payload) throw new Mp4Error(`${kind} has no payload`);
  box.payload = writeTime(kind, box.payload, next);
}

export function getTime(box: Box, kind: TimeBoxKind): TimeFields {
  if (!box.payload) throw new Mp4Error(`${kind} has no payload`);
  return readTime(kind, box.payload);
}
