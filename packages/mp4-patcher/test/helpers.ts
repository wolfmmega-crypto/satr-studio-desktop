import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";

export const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0 && spawnSync("ffprobe", ["-version"]).status === 0;

const dir = join(tmpdir(), "satr-mp4-patcher-fixtures");

const SPECS: Record<string, string[]> = {
  // moov at the end (ffmpeg default), B-frames => ctts + edit list
  "v30.mp4": ["-f", "lavfi", "-i", "testsrc2=size=320x240:rate=30:duration=2", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100:duration=2",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "96k", "-shortest"],
  "v60.mp4": ["-f", "lavfi", "-i", "testsrc2=size=320x240:rate=60:duration=2", "-f", "lavfi", "-i", "sine=frequency=330:sample_rate=48000:duration=2",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", "-movflags", "+faststart"],
  "v120.mp4": ["-f", "lavfi", "-i", "testsrc2=size=320x240:rate=120:duration=1", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-bf", "0"],
};

export function fixture(name: keyof typeof SPECS | string): Uint8Array {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, name);
  if (!existsSync(path)) {
    execFileSync("ffmpeg", ["-v", "error", "-y", ...SPECS[name], path]);
  }
  return new Uint8Array(readFileSync(path));
}

export function save(name: string, data: Uint8Array): string {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, name);
  writeFileSync(path, data);
  return path;
}

export function sha(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

export interface Probe {
  format: { duration: string; tags?: Record<string, string> };
  streams: { codec_type: string; r_frame_rate: string; nb_frames?: string; duration?: string; color_primaries?: string; color_transfer?: string; color_space?: string }[];
}

export function probe(path: string): Probe {
  const out = execFileSync("ffprobe", ["-v", "error", "-show_format", "-show_streams", "-of", "json", path]);
  return JSON.parse(out.toString());
}

/** Full decode of every stream; returns ffmpeg's error log (empty when the file decodes cleanly). */
export function decodeErrors(path: string): string {
  const r = spawnSync("ffmpeg", ["-v", "error", "-i", path, "-f", "null", "-"]);
  return r.stderr.toString().trim();
}

export function countFrames(path: string): number {
  const out = execFileSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-count_frames", "-show_entries", "stream=nb_read_frames", "-of", "csv=p=0", path]);
  return Number(out.toString().trim());
}
