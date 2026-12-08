import { fourcc, view, writeFourcc } from "../bytes.js";
import type { BoxSpan } from "../boxes.js";

/**
 * Layer 1: rewrites the 'ftyp' major brand to 'isom' in place (same size, so no offset moves).
 * QuickTime 'qt  ' compatible brands are replaced with 'isom' too.
 */
export function brandIsom(out: Uint8Array, ftyp: BoxSpan | undefined): { applied: boolean; before: string } {
  if (!ftyp || ftyp.size < ftyp.headerSize + 8) return { applied: false, before: "" };
  const body = ftyp.start + ftyp.headerSize;
  const before = fourcc(out, body);
  writeFourcc(out, body, "isom");
  view(out).setUint32(body + 4, 0x200);
  for (let o = body + 8; o + 4 <= ftyp.start + ftyp.size; o += 4) {
    if (fourcc(out, o) === "qt  ") writeFourcc(out, o, "isom");
  }
  return { applied: true, before };
}
