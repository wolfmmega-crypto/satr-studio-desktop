import { execFileSync, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const require = createRequire(import.meta.url);
export const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;
export const workDir = join(tmpdir(), "satr-desktop-tests");
mkdirSync(workDir, { recursive: true });

export const MODELS = join(import.meta.dirname, "models");

/** Generates (once) a test clip: lavfi pattern + optional sine audio. */
export function clip(name, { w = 360, h = 640, fps = 30, seconds = 2, audio = true } = {}) {
  const path = join(workDir, name);
  if (existsSync(path)) return path;
  const args = ["-v", "error", "-y", "-f", "lavfi", "-i", `testsrc2=size=${w}x${h}:rate=${fps}:duration=${seconds}`];
  if (audio) args.push("-f", "lavfi", "-i", `sine=frequency=440:sample_rate=48000:duration=${seconds}`, "-c:a", "aac", "-b:a", "128k");
  args.push("-c:v", "libx264", "-pix_fmt", "yuv420p", "-shortest", path);
  execFileSync("ffmpeg", args);
  return path;
}

export function ffprobeJson(path) {
  return JSON.parse(execFileSync("ffprobe", ["-v", "error", "-show_format", "-show_streams", "-of", "json", path]).toString());
}

export function frameCount(path) {
  return Number(
    execFileSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-count_frames", "-show_entries", "stream=nb_read_frames", "-of", "csv=p=0", path])
      .toString()
      .trim(),
  );
}

export function decodeErrors(path) {
  return spawnSync("ffmpeg", ["-v", "error", "-i", path, "-f", "null", "-"]).stderr.toString().trim();
}

/** Deterministic rgb24 test frame. */
export function patternFrame(width, height, seed = 1) {
  const data = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 3;
      data[i] = (x * 7 + seed * 13) & 255;
      data[i + 1] = (y * 5 + seed * 29) & 255;
      data[i + 2] = ((x ^ y) * 3 + seed) & 255;
    }
  }
  return { width, height, data };
}

export function nearest2x(frame) {
  const W = frame.width * 2;
  const H = frame.height * 2;
  const data = new Uint8Array(W * H * 3);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const s = ((y >> 1) * frame.width + (x >> 1)) * 3;
      const d = (y * W + x) * 3;
      data[d] = frame.data[s];
      data[d + 1] = frame.data[s + 1];
      data[d + 2] = frame.data[s + 2];
    }
  }
  return { width: W, height: H, data };
}
