import { Mp4Error, U32_MAX, Writer, fourcc, readU64, view } from "./bytes.js";

export interface BoxSpan {
  type: string;
  start: number;
  size: number;
  headerSize: number;
}

/** In-memory atom. Containers carry children, everything else carries its raw payload (no header). */
export interface Box {
  type: string;
  children?: Box[];
  payload?: Uint8Array;
}

const CONTAINERS = new Set(["moov", "trak", "mdia", "minf", "stbl", "dinf", "edts", "udta", "mvex"]);

/** Lists sibling atoms in [start, end). Handles 64-bit largesize (size == 1) and to-end-of-file (size == 0). */
export function scanBoxes(u8: Uint8Array, start = 0, end = u8.length): BoxSpan[] {
  const dv = view(u8);
  const out: BoxSpan[] = [];
  let pos = start;
  while (pos + 8 <= end) {
    let size = dv.getUint32(pos);
    const type = fourcc(u8, pos + 4);
    let headerSize = 8;
    if (size === 1) {
      if (pos + 16 > end) throw new Mp4Error(`truncated largesize header for '${type}' at ${pos}`);
      size = readU64(dv, pos + 8);
      headerSize = 16;
    } else if (size === 0) {
      size = end - pos;
    }
    if (size < headerSize || pos + size > end) {
      throw new Mp4Error(`invalid size ${size} for '${type}' at offset ${pos}`);
    }
    out.push({ type, start: pos, size, headerSize });
    pos += size;
  }
  return out;
}

export function parseBox(u8: Uint8Array, span: BoxSpan): Box {
  const bodyStart = span.start + span.headerSize;
  const bodyEnd = span.start + span.size;
  if (CONTAINERS.has(span.type)) {
    return { type: span.type, children: scanBoxes(u8, bodyStart, bodyEnd).map((s) => parseBox(u8, s)) };
  }
  return { type: span.type, payload: u8.slice(bodyStart, bodyEnd) };
}

export function boxSize(b: Box): number {
  let body = 0;
  if (b.payload) body = b.payload.length;
  else for (const c of b.children ?? []) body += boxSize(c);
  return body + 8 > U32_MAX ? body + 16 : body + 8;
}

function writeBox(w: Writer, b: Box): void {
  const size = boxSize(b);
  if (size > U32_MAX) {
    w.u32(1).fourcc(b.type).u64(size);
  } else {
    w.u32(size).fourcc(b.type);
  }
  if (b.payload) w.bytes(b.payload);
  else for (const c of b.children ?? []) writeBox(w, c);
}

export function serializeBox(b: Box): Uint8Array {
  const w = new Writer(Math.min(boxSize(b), 1 << 20));
  writeBox(w, b);
  return w.finish();
}

export function child(b: Box, type: string): Box | undefined {
  return b.children?.find((c) => c.type === type);
}

export function childrenOf(b: Box, type: string): Box[] {
  return b.children?.filter((c) => c.type === type) ?? [];
}

/** Follows a slash-separated path of atom types, e.g. "mdia/minf/stbl". */
export function at(b: Box, path: string): Box | undefined {
  let cur: Box | undefined = b;
  for (const t of path.split("/")) {
    if (!cur) return undefined;
    cur = child(cur, t);
  }
  return cur;
}

export function need(b: Box, path: string): Box {
  const r = at(b, path);
  if (!r) throw new Mp4Error(`missing atom '${path}' under '${b.type}'`);
  return r;
}

export function needPayload(b: Box, path: string): Uint8Array {
  const r = need(b, path);
  if (!r.payload) throw new Mp4Error(`atom '${path}' has no payload`);
  return r.payload;
}

export function removeChildren(b: Box, types: string[]): void {
  if (b.children) b.children = b.children.filter((c) => !types.includes(c.type));
}

export interface TopLevel {
  boxes: BoxSpan[];
  moov: BoxSpan;
  ftyp?: BoxSpan;
}

export function topLevel(u8: Uint8Array): TopLevel {
  const boxes = scanBoxes(u8);
  const moovs = boxes.filter((b) => b.type === "moov");
  if (moovs.length === 0) throw new Mp4Error("no 'moov' atom found: not an MP4/MOV file");
  if (moovs.length > 1) throw new Mp4Error("more than one top-level 'moov' atom");
  return { boxes, moov: moovs[0], ftyp: boxes.find((b) => b.type === "ftyp") };
}

export function readMoov(u8: Uint8Array, span: BoxSpan): Box {
  return parseBox(u8, span);
}
