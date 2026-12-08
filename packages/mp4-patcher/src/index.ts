import { Mp4Error, tick, toU8 } from "./bytes.js";
import { type BoxSpan, readMoov, scanBoxes, topLevel } from "./boxes.js";
import { type DurationReport, readDurations, rescaleTrack, syncDurations } from "./layers/durations.js";
import { brandIsom } from "./layers/ftyp.js";
import { rebuildLayout } from "./layers/layout.js";
import { type ColorProfile, type ToolMetadata, setColorInfo, setToolMetadata } from "./layers/metadata.js";
import { getTime } from "./tables.js";
import { getTracks, typicalDelta } from "./track.js";
import { type Issue, type Mp4Report, inspectMp4, newIssues } from "./verify.js";

export type ProgressFn = (fraction: number, stage: string) => void;

export interface NormalizeOptions {
  /** moov before mdat for progressive playback. Default true. */
  faststart?: boolean;
  /** Store chunk offsets as co64 even when they fit in 32 bits. Default false. */
  forceCo64?: boolean;
  /** Drop top-level free/skip/wide padding. Default true. */
  dropPadding?: boolean;
  /** Align the first mdat payload to this many bytes (e.g. 4096). Default 0 (off). */
  alignMdat?: number;
  /** Major brand 'isom'. Default true. */
  isomBrand?: boolean;
  /** Recompute mdhd/tkhd/mvhd from the sample tables. Default true. */
  syncDurations?: boolean;
  /**
   * Multiply each video track's timescale by an exact integer, scaling stts/ctts/elst with it
   * (the duration in seconds and the frame rate stay identical). 'auto' uses 2 for ~60 fps and 4 for ~120 fps.
   */
  timescaleMultiplier?: number | "auto";
  /** Write a 'colr' nclx atom on every video sample entry. Default null (leave as is). */
  color?: ColorProfile | null;
  /** Mark the colour as full range in 'colr'. Default false (video/limited range). */
  fullRange?: boolean;
  /** Standard tool tags written to moov/udta/meta/ilst. */
  metadata?: ToolMetadata;
  onProgress?: ProgressFn;
}

export interface NormalizeResult {
  data: Uint8Array;
  actions: string[];
  before: Mp4Report;
  after: Mp4Report;
  durationsBefore: DurationReport;
  durationsAfter: DurationReport;
}

function scanFtyp(u8: Uint8Array): BoxSpan | undefined {
  return scanBoxes(u8).find((b) => b.type === "ftyp");
}

function multiplierFor(fps: number): number {
  if (fps >= 100) return 4;
  if (fps >= 45) return 2;
  return 1;
}

/**
 * Container compliance pass. Returns a new buffer; the input is never modified.
 * Throws Mp4Error when the input is not a readable MP4 or the result would add a structural error.
 */
export async function normalizeMp4(input: ArrayBuffer | Uint8Array, options: NormalizeOptions = {}): Promise<NormalizeResult> {
  const opt = {
    faststart: true,
    forceCo64: false,
    dropPadding: true,
    alignMdat: 0,
    isomBrand: true,
    syncDurations: true,
    timescaleMultiplier: 1 as number | "auto",
    color: null as ColorProfile | null,
    fullRange: false,
    ...options,
  };
  const progress: ProgressFn = (f, s) => opt.onProgress?.(Math.min(1, Math.max(0, f)), s);
  const src = toU8(input);
  const actions: string[] = [];

  progress(0, "inspect");
  const before = inspectMp4(src);
  if (before.issues.some((i) => i.code === "unreadable")) {
    throw new Mp4Error(before.issues.find((i) => i.code === "unreadable")!.message);
  }
  await tick();

  progress(0.1, "parse");
  const top = topLevel(src);
  const moov = readMoov(src, top.moov);
  const durationsBefore = readDurations(moov);
  await tick();

  progress(0.25, "timescale");
  for (const t of getTracks(moov)) {
    if (t.handler !== "vide") continue;
    const ts = getTime(t.mdhd, "mdhd").timescale!;
    const k = opt.timescaleMultiplier === "auto" ? multiplierFor(ts / typicalDelta(t.stbl)) : opt.timescaleMultiplier;
    if (!Number.isInteger(k) || k < 1) throw new Mp4Error(`invalid timescale multiplier ${k}`);
    if (k > 1) {
      rescaleTrack(t, ts * k);
      actions.push(`video track ${t.index}: timescale ${ts} -> ${ts * k}`);
    }
  }

  progress(0.4, "durations");
  if (opt.syncDurations) {
    syncDurations(moov);
    actions.push("durations synced (mdhd = stts, tkhd = media/edit list, mvhd = longest track)");
  }

  progress(0.5, "metadata");
  if (opt.color) {
    const n = setColorInfo(moov, opt.color, opt.fullRange);
    if (n) actions.push(`colr nclx ${opt.color}${opt.fullRange ? " full range" : ""} on ${n} sample entr${n === 1 ? "y" : "ies"}`);
  }
  if (opt.metadata) {
    const tags = setToolMetadata(moov, opt.metadata);
    if (tags.length) actions.push(`udta/meta tags: ${tags.join(", ")}`);
  }
  await tick();

  progress(0.65, "layout");
  const layout = rebuildLayout(src, top.boxes, moov, opt);
  actions.push(`layout: ${layout.order.join(" > ")}`);
  if (layout.co64Tracks.length) actions.push(`co64 on track(s) ${layout.co64Tracks.join(", ")}`);
  const out = layout.data;

  if (opt.isomBrand) {
    const r = brandIsom(out, scanFtyp(out));
    if (r.applied && r.before !== "isom") actions.push(`ftyp major brand ${r.before.trim() || "?"} -> isom`);
  }
  await tick();

  progress(0.85, "verify");
  const after = inspectMp4(out);
  const added = newIssues(before, after).filter((i) => i.severity === "error");
  if (added.length) throw new Mp4Error(`normalization would add errors: ${added.map((i) => i.message).join("; ")}`);
  const durationsAfter = readDurations(readMoov(out, topLevel(out).moov));

  progress(1, "done");
  return { data: out, actions, before, after, durationsBefore, durationsAfter };
}

export { inspectMp4, newIssues, Mp4Error };
export type { ColorProfile, DurationReport, Issue, Mp4Report, ToolMetadata };
export type { TrackSummary } from "./verify.js";
