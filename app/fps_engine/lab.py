"""Upload simulation lab: what is left of a clip after a short-video platform re-encodes it.

TikTok does not publish its transcoding pipeline, so this does NOT reproduce it, and no preset here
is claimed to match TikTok's encoder. The lab
re-encodes each candidate with an *assumed* platform-like H.264 ladder rung (frame-rate cap,
1080x1920, bitrate-capped single pass) and measures every candidate against the same reference.
That answers a narrower but testable question: under the same lossy re-encode, which export
keeps more of the picture and motion? Tune SIM_PROFILES to match what you measure on real uploads.
"""
from __future__ import annotations

import re
import time
from fractions import Fraction
from pathlib import Path

from ..ffmpeg_utils import run, toolchain
from .metrics import bitrate_kbps, compare
from .pipeline import SCALE_FLAGS
from .timing import analyze_timing, resample_filter

# assumptions, not measured TikTok settings: a configurable ladder for "what if the platform did X"
SIM_PROFILES: dict[str, dict] = {
    "sim60": {"label": "assumed 1080p H.264, ≤60 fps, ~4 Mbps", "fps_cap": 60, "kbps": 4000, "max_kbps": 5000},
    "sim30": {"label": "assumed 1080p H.264, ≤30 fps, ~2.5 Mbps", "fps_cap": 30, "kbps": 2500, "max_kbps": 3200},
    "1080p_hi": {"label": "1080p H.264, ≤60 fps, 6 Mbps", "fps_cap": 60, "kbps": 6000, "max_kbps": 7500},
    "1080p_std": {"label": "1080p H.264, ≤60 fps, 3.5 Mbps", "fps_cap": 60, "kbps": 3500, "max_kbps": 4400},
    "1080p_h265": {"label": "1080p H.265, ≤60 fps, 2.5 Mbps", "fps_cap": 60, "kbps": 2500, "max_kbps": 3200,
                   "codec": "hevc"},
    "720p": {"label": "720p H.264, ≤60 fps, 2 Mbps", "fps_cap": 60, "kbps": 2000, "max_kbps": 2500,
             "width": 720, "height": 1280},
    "540p_low": {"label": "540p H.264, ≤30 fps, 1 Mbps", "fps_cap": 30, "kbps": 1000, "max_kbps": 1300,
                 "width": 540, "height": 960},
}
_CUSTOM = re.compile(r"^(\d{3,4})x(\d{3,4})@(\d{2,3}):(\d{3,5})(?::(h264|hevc))?$")


def resolve_profile(name: str) -> dict:
    """A named preset, or a custom rung written as WIDTHxHEIGHT@FPS:KBPS[:h264|hevc] (e.g. 1080x1920@60:3000)."""
    if name in SIM_PROFILES:
        prof = dict(SIM_PROFILES[name])
    else:
        m = _CUSTOM.match(name.strip())
        if not m:
            raise ValueError(f"unknown simulation profile {name!r}")
        w, h, fps, kbps, codec = int(m[1]), int(m[2]), int(m[3]), int(m[4]), m[5] or "h264"
        if not (240 <= min(w, h) and max(w, h) <= 3840 and 10 <= fps <= 120 and 200 <= kbps <= 50000):
            raise ValueError(f"custom profile out of range: {name!r}")
        prof = {"label": f"custom {w}x{h} {codec.upper()}, ≤{fps} fps, {kbps} kbps", "fps_cap": fps, "kbps": kbps,
                "max_kbps": int(kbps * 1.25), "width": w - w % 2, "height": h - h % 2, "codec": codec}
    prof.setdefault("width", 1080)
    prof.setdefault("height", 1920)
    prof.setdefault("codec", "h264")
    return prof


def fit_filter(width: int = 1080, height: int = 1920) -> str:
    return (f"scale={width}:{height}:force_original_aspect_ratio=decrease:force_divisible_by=2:flags={SCALE_FLAGS},"
            f"pad={width}:{height}:(ow-iw)/2:(oh-ih)/2:color=black,format=yuv420p,setsar=1")


def simulate(src: str | Path, out: str | Path, profile: str = "sim60") -> dict:
    """Re-encode `src` the way the assumed platform profile would. Returns the output's measured rate."""
    prof = resolve_profile(profile)
    t = analyze_timing(src)
    fps = min(float(t["nominal_fps"] or 30), prof["fps_cap"])
    rate = Fraction(fps).limit_denominator(1001)
    vf = (f"setpts=PTS-STARTPTS,{resample_filter(float(t['nominal_fps'] or 30), rate, t['kind'] == 'cfr')},"
          f"{fit_filter(prof['width'], prof['height'])}")
    if prof["codec"] == "hevc":
        venc = ["-c:v", "libx265", "-preset", "medium", "-tag:v", "hvc1",
                "-x265-params", f"log-level=error:vbv-maxrate={prof['max_kbps']}:vbv-bufsize={prof['max_kbps'] * 2}"]
    else:
        venc = ["-c:v", "libx264", "-preset", "medium", "-profile:v", "high",
                "-maxrate", f"{prof['max_kbps']}k", "-bufsize", f"{prof['max_kbps'] * 2}k"]
    t0 = time.perf_counter()
    r = run([toolchain.ffmpeg, "-hide_banner", "-nostdin", "-y", "-loglevel", "error", "-i", str(src),
             "-map", "0:v:0", "-map", "0:a:0?", "-vf", vf, *venc, "-b:v", f"{prof['kbps']}k",
             "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "128k",
             "-movflags", "+faststart", str(out)], timeout=3600)
    if r.returncode != 0:
        raise RuntimeError(f"simulation failed: {r.stderr.strip()[-400:]}")
    return {"profile": profile, "label": prof["label"], "fps": round(fps, 3),
            "size": f"{prof['width']}x{prof['height']}", "codec": prof["codec"],
            "elapsed": round(time.perf_counter() - t0, 2), **bitrate_kbps(out)}


def compare_candidates(candidates: dict[str, str | Path], reference: str | Path, work: Path,
                       profiles: tuple[str, ...] = ("sim60",), eval_fps: float | None = None,
                       vmaf: bool = True) -> dict:
    """Run every candidate through each simulated profile and score it against `reference`.

    eval_fps: rate both sides are sampled at after the re-encode. Default: the lower of the reference
    rate and the profile's frame-rate cap, the same for every candidate. With a high-rate
    ground-truth reference, interpolated frames are scored against the real ones; with the source
    itself as reference, the source's own rate bounds it. "before" scores each candidate at its own
    rate (bounded by the reference) to show what it brings to the upload.
    """
    work.mkdir(parents=True, exist_ok=True)
    ref_fps = float(analyze_timing(reference)["nominal_fps"])
    rows: dict = {}
    for name, path in candidates.items():
        cand_fps = float(analyze_timing(path)["nominal_fps"])
        before_fps = eval_fps or min(ref_fps, cand_fps)
        row: dict = {"path": str(path), "fps": cand_fps,
                     "before": {"eval_fps": before_fps, **bitrate_kbps(path),
                                **compare(path, reference, before_fps, 1080, 1920, ref_filter=fit_filter(), vmaf=vmaf)},
                     "after": {}}
        for prof in profiles:
            sim_out = work / f"{Path(path).stem}.{prof}.mp4"
            sim = simulate(path, sim_out, prof)
            # every candidate in a profile is scored on the same clock, so a lower-rate upload is
            # judged on the moments it has no new frame for, too
            spec = resolve_profile(prof)
            fps = eval_fps or min(ref_fps, spec["fps_cap"])
            sim["eval_fps"] = fps
            # scored at the profile's own size against the reference fitted the same way: the loss a
            # viewer sees at that rung (upscaling the rung back to 1080p would add scaler blur to the score)
            sim.update(compare(sim_out, reference, fps, spec["width"], spec["height"],
                               ref_filter=fit_filter(spec["width"], spec["height"]), vmaf=vmaf))
            sim["timing"] = _timing_summary(sim_out)
            row["after"][prof] = sim
        rows[name] = row
    return {"reference": str(reference), "reference_fps": ref_fps,
            "profiles": {p: resolve_profile(p) for p in profiles},
            "disclaimer": "Simulated re-encode with assumed settings; TikTok's real pipeline is not public.",
            "results": rows}


def _timing_summary(path: str | Path) -> dict:
    t = analyze_timing(path)
    return {"frames": t["frame_count"], "fps": t["measured_fps"], "kind": t["kind"],
            "stdev_ms": t["intervals"].get("stdev_ms")}
