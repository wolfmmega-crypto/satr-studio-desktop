"""Full-reference quality metrics with FFmpeg: SSIM, PSNR and VMAF (when the build has libvmaf).

Both clips are brought to the same size and sampled at the same frame rate by timestamp, so a
frame is always compared with the reference frame shown at the same moment.
"""
from __future__ import annotations

import json
import os
import re
import tempfile
from functools import lru_cache
from pathlib import Path

from ..ffmpeg_utils import run, toolchain
from .timing import analyze_timing, resample_filter


@lru_cache(maxsize=4)
def _filters(ffmpeg: str) -> str:
    return run([ffmpeg, "-hide_banner", "-filters"]).stdout


def has_vmaf() -> bool:
    return bool(toolchain.ffmpeg) and " libvmaf " in _filters(toolchain.ffmpeg)


def compare(dist: str | Path, ref: str | Path, fps: float, width: int, height: int,
            ref_filter: str | None = None, vmaf: bool = True, timeout: int = 3600) -> dict:
    """SSIM (All), PSNR (average, dB) and VMAF (mean) of `dist` against `ref`.

    ref_filter: extra filter for the reference before sampling (e.g. the same fit / pad the export used).
    """
    use_vmaf = vmaf and has_vmaf()
    size = f"scale={width}:{height}:flags=bicubic,format=yuv420p,setsar=1"

    def sampler(path) -> str:
        t = analyze_timing(path)
        return resample_filter(float(t.get("nominal_fps") or fps), fps, t.get("kind") == "cfr")
    norm_d = f"{sampler(dist)},{size}"
    refc = ",".join(x for x in ("setpts=PTS-STARTPTS", sampler(ref), ref_filter, size) if x)
    n_ref = 3 if use_vmaf else 2
    labels = "".join(f"[r{i}]" for i in range(n_ref))
    fc = (f"[0:v]setpts=PTS-STARTPTS,{norm_d}[d];[1:v]{refc},split={n_ref}{labels};"
          "[d][r0]ssim=shortest=1[x];[x][r1]psnr=shortest=1")
    log = None
    if use_vmaf:
        fd, log = tempfile.mkstemp(suffix=".json")
        os.close(fd)
        path = log.replace("\\", "/").replace(":", "\\\\:")
        fc += f"[y];[y][r2]libvmaf=shortest=1:n_threads={os.cpu_count() or 4}:log_fmt=json:log_path={path}"
    r = run([toolchain.ffmpeg, "-hide_banner", "-nostdin", "-i", str(dist), "-i", str(ref),
             "-filter_complex", fc, "-an", "-f", "null", "-"], timeout=timeout)
    if r.returncode != 0:
        raise RuntimeError(f"metrics failed: {r.stderr.strip()[-400:]}")
    out: dict = {"ssim": None, "psnr": None, "vmaf": None,
                 "vmaf_note": None if use_vmaf else "this FFmpeg build has no libvmaf"}
    m = re.search(r"SSIM .*All:([\d.]+)", r.stderr)
    if m:
        out["ssim"] = round(float(m.group(1)), 5)
    m = re.search(r"PSNR .*average:([\d.]+|inf)", r.stderr)
    if m:
        out["psnr"] = float("inf") if m.group(1) == "inf" else round(float(m.group(1)), 3)
    if log:
        try:
            data = json.loads(Path(log).read_text(encoding="utf-8"))
            out["vmaf"] = round(float(data["pooled_metrics"]["vmaf"]["mean"]), 3)
            out["frames_compared"] = len(data.get("frames", []))
        except (OSError, ValueError, KeyError):
            m = re.search(r"VMAF score: ([\d.]+)", r.stderr)
            out["vmaf"] = round(float(m.group(1)), 3) if m else None
        finally:
            Path(log).unlink(missing_ok=True)
    return out


def bitrate_kbps(path: str | Path) -> dict:
    """Video bitrate from the stream's own packet sizes over its duration, plus the container total."""
    r = run([toolchain.ffprobe, "-v", "error", "-select_streams", "v:0", "-show_entries", "packet=size",
             "-show_entries", "format=duration,bit_rate,size", "-of", "json", str(path)], timeout=300)
    data = json.loads(r.stdout or "{}")
    fmt = data.get("format", {})
    dur = float(fmt.get("duration") or 0)
    vbytes = sum(int(p.get("size") or 0) for p in data.get("packets", []))
    return {"video_kbps": round(vbytes * 8 / dur / 1000, 1) if dur else None,
            "total_kbps": round(int(fmt.get("bit_rate") or 0) / 1000, 1),
            "size_bytes": int(fmt.get("size") or 0)}
