import { fourcc } from "./bytes.js";
import { type Box, at, need, needPayload, readMoov, scanBoxes, topLevel } from "./boxes.js";
import { readDurations } from "./layers/durations.js";
import { getTime, parseElst, parseStts, sttsTotals } from "./tables.js";
import { getTracks, sampleLayout, typicalDelta } from "./track.js";

export type Severity = "error" | "warning";

export interface Issue {
  code: string;
  severity: Severity;
  track?: number;
  message: string;
}

export interface TrackSummary {
  index: number;
  handler: string;
  codec: string;
  timescale: number;
  samples: number;
  chunks: number;
  offsetTable: "stco" | "co64";
  durationSec: number;
  fps?: number;
  color?: string;
}

export interface Mp4Report {
  ok: boolean;
  size: number;
  majorBrand: string;
  compatibleBrands: string[];
  topLevel: string[];
  moovBeforeMdat: boolean;
  movieTimescale: number;
  durationSec: number;
  tracks: TrackSummary[];
  issues: Issue[];
}

function colorOf(trak: Box): string | undefined {
  const stsd = at(trak, "mdia/minf/stbl/stsd")?.payload;
  if (!stsd) return undefined;
  const entrySize = new DataView(stsd.buffer, stsd.byteOffset).getUint32(8);
  try {
    const kid = scanBoxes(stsd, 8 + 8 + 8 + 70, 8 + entrySize).find((k) => k.type === "colr");
    if (!kid) return undefined;
    const b = kid.start + kid.headerSize;
    if (fourcc(stsd, b) !== "nclx") return fourcc(stsd, b);
    const dv = new DataView(stsd.buffer, stsd.byteOffset + b);
    return `nclx ${dv.getUint16(4)}/${dv.getUint16(6)}/${dv.getUint16(8)}`;
  } catch {
    return undefined;
  }
}

/** Structural and timing audit of an MP4. Never throws for a damaged file: problems become issues. */
export function inspectMp4(input: Uint8Array): Mp4Report {
  const issues: Issue[] = [];
  const report: Mp4Report = {
    ok: false,
    size: input.length,
    majorBrand: "",
    compatibleBrands: [],
    topLevel: [],
    moovBeforeMdat: false,
    movieTimescale: 0,
    durationSec: 0,
    tracks: [],
    issues,
  };
  let moov: Box;
  let mdats: { start: number; end: number }[];
  try {
    const top = topLevel(input);
    report.topLevel = top.boxes.map((b) => b.type);
    mdats = top.boxes.filter((b) => b.type === "mdat").map((b) => ({ start: b.start, end: b.start + b.size }));
    const firstMdat = top.boxes.findIndex((b) => b.type === "mdat");
    report.moovBeforeMdat = firstMdat < 0 || top.boxes.indexOf(top.moov) < firstMdat;
    if (top.ftyp) {
      const s = top.ftyp.start + top.ftyp.headerSize;
      report.majorBrand = fourcc(input, s);
      for (let o = s + 8; o + 4 <= top.ftyp.start + top.ftyp.size; o += 4) report.compatibleBrands.push(fourcc(input, o));
    } else {
      issues.push({ code: "no_ftyp", severity: "warning", message: "file has no 'ftyp' atom" });
    }
    moov = readMoov(input, top.moov);
  } catch (e) {
    issues.push({ code: "unreadable", severity: "error", message: (e as Error).message });
    return report;
  }

  try {
    const mv = getTime(need(moov, "mvhd"), "mvhd");
    report.movieTimescale = mv.timescale!;
    report.durationSec = mv.timescale ? mv.duration / mv.timescale : 0;
    if (!mv.timescale || mv.duration <= 0) {
      issues.push({ code: "mvhd_zero", severity: "error", message: "mvhd has a zero timescale or duration" });
    }
  } catch (e) {
    issues.push({ code: "mvhd_unreadable", severity: "error", message: (e as Error).message });
  }

  let tracks;
  try {
    tracks = getTracks(moov);
  } catch (e) {
    issues.push({ code: "trak_unreadable", severity: "error", message: (e as Error).message });
    return report;
  }
  if (!tracks.length) issues.push({ code: "no_tracks", severity: "error", message: "moov contains no tracks" });

  for (const t of tracks) {
    try {
      const md = getTime(t.mdhd, "mdhd");
      const stts = sttsTotals(parseStts(needPayload(t.stbl, "stts")));
      const layout = sampleLayout(t.stbl);
      const summary: TrackSummary = {
        index: t.index,
        handler: t.handler,
        codec: t.codec,
        timescale: md.timescale!,
        samples: layout.sizes.length,
        chunks: layout.chunkOffsets.offsets.length,
        offsetTable: layout.chunkOffsets.is64 ? "co64" : "stco",
        durationSec: md.timescale ? md.duration / md.timescale : 0,
      };
      if (t.handler === "vide") {
        summary.fps = Math.round((md.timescale! / typicalDelta(t.stbl)) * 1000) / 1000;
        summary.color = colorOf(t.trak);
      }
      report.tracks.push(summary);

      if (md.duration <= 0) issues.push({ code: "mdhd_zero", severity: "error", track: t.index, message: "mdhd duration is zero" });
      if (stts.samples !== layout.sizes.length) {
        issues.push({
          code: "sample_count",
          severity: "error",
          track: t.index,
          message: `stts lists ${stts.samples} samples, stsz lists ${layout.sizes.length}`,
        });
      }
      if (stts.duration !== md.duration) {
        issues.push({
          code: "mdhd_stts_mismatch",
          severity: "warning",
          track: t.index,
          message: `mdhd duration ${md.duration} != stts total ${stts.duration}`,
        });
      }
      const elst = at(t.trak, "edts/elst")?.payload;
      if (!elst && report.movieTimescale) {
        const expected = Math.round((md.duration * report.movieTimescale) / md.timescale!);
        const tk = getTime(t.tkhd, "tkhd").duration;
        if (Math.abs(tk - expected) > 1) {
          issues.push({ code: "tkhd_mismatch", severity: "warning", track: t.index, message: `tkhd ${tk} != media ${expected}` });
        }
      } else if (elst) {
        parseElst(elst);
      }
      for (let i = 0; i < layout.offsets.length; i++) {
        const a = layout.offsets[i];
        const b = a + layout.sizes[i];
        if (!mdats!.some((m) => a >= m.start && b <= m.end)) {
          issues.push({
            code: "sample_outside_mdat",
            severity: "error",
            track: t.index,
            message: `sample ${i + 1} [${a}, ${b}) is not inside an mdat`,
          });
          break;
        }
      }
    } catch (e) {
      issues.push({ code: "track_unreadable", severity: "error", track: t.index, message: (e as Error).message });
    }
  }

  try {
    const d = readDurations(moov);
    const longest = Math.max(0, ...d.tracks.map((x) => x.tkhd));
    if (d.mvhd !== longest) {
      issues.push({ code: "mvhd_mismatch", severity: "warning", message: `mvhd ${d.mvhd} != longest track ${longest}` });
    }
  } catch {
    /* already reported per track */
  }

  report.ok = !issues.some((i) => i.severity === "error");
  return report;
}

/** Issues present in `after` that were not already present in `before`. */
export function newIssues(before: Mp4Report, after: Mp4Report): Issue[] {
  const key = (i: Issue) => `${i.code}:${i.track ?? ""}`;
  const seen = new Set(before.issues.map(key));
  return after.issues.filter((i) => !seen.has(key(i)));
}
