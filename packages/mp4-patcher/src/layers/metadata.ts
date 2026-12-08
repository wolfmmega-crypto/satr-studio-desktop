import { Writer, fourcc, utf8, view } from "../bytes.js";
import { type Box, child, scanBoxes, serializeBox } from "../boxes.js";
import { getTracks } from "../track.js";

export type ColorProfile = "bt709" | "bt2020-pq" | "bt2020-hlg";

const PROFILES: Record<ColorProfile, [number, number, number]> = {
  // colour_primaries, transfer_characteristics, matrix_coefficients (ITU-T H.273)
  bt709: [1, 1, 1],
  "bt2020-pq": [9, 16, 9],
  "bt2020-hlg": [9, 18, 9],
};

function colrBox(profile: ColorProfile, fullRange: boolean): Box {
  const [p, t, m] = PROFILES[profile];
  const w = new Writer(11);
  w.fourcc("nclx").u16(p).u16(t).u16(m).u8(fullRange ? 0x80 : 0);
  return { type: "colr", payload: w.finish() };
}

/**
 * Writes a 'colr' (nclx) atom into every video sample entry, replacing an existing one.
 * Returns the number of sample entries updated.
 */
export function setColorInfo(moov: Box, profile: ColorProfile, fullRange = false): number {
  let updated = 0;
  for (const t of getTracks(moov)) {
    if (t.handler !== "vide") continue;
    const stsdBox = t.stbl.children!.find((c) => c.type === "stsd")!;
    const p = stsdBox.payload!;
    const dv = view(p);
    const count = dv.getUint32(4);
    const out = new Writer(p.length + 32);
    out.bytes(p.subarray(0, 8));
    let pos = 8;
    for (let i = 0; i < count; i++) {
      const size = dv.getUint32(pos);
      const type = fourcc(p, pos + 4);
      const fixed = 8 + 8 + 70; // header + SampleEntry + VisualSampleEntry fields
      const kids = scanBoxes(p, pos + fixed, pos + size).filter((k) => k.type !== "colr");
      const body: Uint8Array[] = kids.map((k) => p.subarray(k.start, k.start + k.size));
      body.push(serializeBox(colrBox(profile, fullRange)));
      const total = fixed + body.reduce((a, b) => a + b.length, 0);
      out.u32(total).fourcc(type).bytes(p.subarray(pos + 8, pos + fixed));
      for (const b of body) out.bytes(b);
      pos += size;
      updated++;
    }
    stsdBox.payload = out.finish();
  }
  return updated;
}

export interface ToolMetadata {
  encoder?: string;
  title?: string;
  comment?: string;
}

function textItem(type: string, value: string): Box {
  const w = new Writer();
  const data = utf8(value);
  w.u32(16 + data.length).fourcc("data").u32(1).u32(0).bytes(data);
  return { type, payload: w.finish() };
}

/**
 * Writes standard iTunes-style tags (moov/udta/meta/ilst): encoder (©too), title (©nam), comment (©cmt).
 * Existing udta children other than 'meta' are kept.
 */
export function setToolMetadata(moov: Box, md: ToolMetadata): string[] {
  const items: Box[] = [];
  if (md.encoder) items.push(textItem("©too", md.encoder));
  if (md.title) items.push(textItem("©nam", md.title));
  if (md.comment) items.push(textItem("©cmt", md.comment));
  if (!items.length) return [];

  const hdlr = new Writer(25);
  hdlr.u32(0).u32(0).fourcc("mdir").fourcc("appl").u32(0).u32(0).u8(0);
  const ilst: Box = { type: "ilst", children: items };
  const metaBody = new Writer();
  metaBody.u32(0);
  metaBody.bytes(serializeBox({ type: "hdlr", payload: hdlr.finish() }));
  metaBody.bytes(serializeBox(ilst));
  const meta: Box = { type: "meta", payload: metaBody.finish() };

  let udta = child(moov, "udta");
  if (!udta) {
    udta = { type: "udta", children: [] };
    moov.children!.push(udta);
  }
  udta.children = [...(udta.children ?? []).filter((c) => c.type !== "meta"), meta];
  return items.map((i) => i.type);
}
