import { Mp4Error } from "../bytes.js";
import { type Box, at, need, needPayload } from "../boxes.js";
import {
  buildCtts,
  buildElst,
  buildStts,
  getTime,
  parseCtts,
  parseElst,
  parseStts,
  setTime,
  sttsTotals,
} from "../tables.js";
import { type Track, getTracks } from "../track.js";

export interface TrackDurations {
  track: number;
  handler: string;
  timescale: number;
  mdhd: number;
  stts: number;
  tkhd: number;
}

export interface DurationReport {
  movieTimescale: number;
  mvhd: number;
  tracks: TrackDurations[];
}

export function readDurations(moov: Box): DurationReport {
  const mv = getTime(need(moov, "mvhd"), "mvhd");
  return {
    movieTimescale: mv.timescale!,
    mvhd: mv.duration,
    tracks: getTracks(moov).map((t) => {
      const md = getTime(t.mdhd, "mdhd");
      return {
        track: t.index,
        handler: t.handler,
        timescale: md.timescale!,
        mdhd: md.duration,
        stts: sttsTotals(parseStts(needPayload(t.stbl, "stts"))).duration,
        tkhd: getTime(t.tkhd, "tkhd").duration,
      };
    }),
  };
}

/** Rescales one track's media timescale by an exact integer ratio (like ffmpeg -video_track_timescale). */
export function rescaleTrack(t: Track, newTimescale: number): void {
  const md = getTime(t.mdhd, "mdhd");
  const old = md.timescale!;
  if (newTimescale === old) return;
  if (newTimescale % old !== 0) {
    throw new Mp4Error(`timescale ${newTimescale} is not an integer multiple of ${old}`);
  }
  const k = newTimescale / old;
  setTime(t.mdhd, "mdhd", { timescale: newTimescale, duration: md.duration * k });

  const sttsBox = need(t.stbl, "stts");
  sttsBox.payload = buildStts(parseStts(sttsBox.payload!).map((e) => ({ count: e.count, delta: e.delta * k })));

  const cttsBox = at(t.stbl, "ctts");
  if (cttsBox?.payload) {
    const c = parseCtts(cttsBox.payload);
    cttsBox.payload = buildCtts({ version: c.version, entries: c.entries.map((e) => ({ ...e, offset: e.offset * k })) });
  }

  const elstBox = at(t.trak, "edts/elst");
  if (elstBox?.payload) {
    const { entries } = parseElst(elstBox.payload);
    elstBox.payload = buildElst(entries.map((e) => ({ ...e, mediaTime: e.mediaTime >= 0 ? e.mediaTime * k : e.mediaTime })));
  }
}

/**
 * Makes durations agree the way ISO/IEC 14496-12 defines them:
 * mdhd = sum of stts, tkhd = edit list total (or the media duration in movie units), mvhd = longest track.
 */
export function syncDurations(moov: Box): void {
  const mvhd = need(moov, "mvhd");
  const movieTs = getTime(mvhd, "mvhd").timescale!;
  let longest = 0;
  for (const t of getTracks(moov)) {
    const md = getTime(t.mdhd, "mdhd");
    const media = sttsTotals(parseStts(needPayload(t.stbl, "stts"))).duration;
    if (media <= 0) throw new Mp4Error(`track ${t.index} has an empty stts`);
    setTime(t.mdhd, "mdhd", { duration: media });

    const elstBox = at(t.trak, "edts/elst");
    let tk: number;
    if (elstBox?.payload) {
      tk = parseElst(elstBox.payload).entries.reduce((a, e) => a + e.segmentDuration, 0);
    } else {
      tk = Math.round((media * movieTs) / md.timescale!);
    }
    setTime(t.tkhd, "tkhd", { duration: tk });
    longest = Math.max(longest, tk);
  }
  setTime(mvhd, "mvhd", { duration: longest });
}
