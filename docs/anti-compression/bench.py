"""Anti-compression benchmark: which pre-upload export keeps the most after a platform-style re-encode.

Simulated re-encodes only (app.fps_engine.lab): TikTok's real encoder, ladder and decisions are not public.
"""
import json
import subprocess
import sys
import time
from pathlib import Path

sys.path.insert(0, "/home/user/satr-studio-desktop")
from app.ffmpeg_utils import toolchain  # noqa: E402
from app.fps_engine.artifacts import detail_report  # noqa: E402
from app.fps_engine import lab  # noqa: E402
from app.fps_engine.lab import compare_candidates  # noqa: E402
from app.fps_engine.metrics import bitrate_kbps  # noqa: E402

_sim = lab.simulate


def _cached(src, out, profile="sim60"):  # resume after a restart: reuse finished simulations
    if Path(out).exists() and Path(out).stat().st_size > 10000:
        prof = lab.resolve_profile(profile)
        return {"profile": profile, "label": prof["label"], "size": f"{prof['width']}x{prof['height']}",
                "codec": prof["codec"], "cached": True, **bitrate_kbps(out)}
    return _sim(src, out, profile)


lab.simulate = _cached

toolchain.detect()
W = Path(__file__).parent / "work"
W.mkdir(exist_ok=True)
SRC = "/home/user/satr-studio-desktop/static/assets/demo-gameplay.mp4"
PAD = "scale=1080:1920:force_original_aspect_ratio=decrease:flags=lanczos,pad=1080:1920:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1"


def ff(*a):
    subprocess.run(["ffmpeg", "-v", "error", "-y", *a], check=True)


ref = W / "ref.mkv"        # the clean master, 1080x1920 60 fps, lossless
grain = W / "grain.mkv"    # the same master with capture-like grain, lossless
if not ref.exists():
    ff("-ss", "2", "-t", "4", "-i", SRC, "-vf", f"{PAD},format=yuv420p", "-an", "-c:v", "libx264", "-qp", "0",
       "-preset", "veryfast", str(ref))
    ff("-i", str(ref), "-vf", "noise=alls=6:allf=t,format=yuv420p", "-c:v", "libx264", "-qp", "0", "-preset",
       "veryfast", str(grain))

X264 = ["-c:v", "libx264", "-preset", "slow", "-pix_fmt", "yuv420p", "-g", "120", "-an"]
CANDS = {
    # name: (source, extra args)
    "crf18": (ref, [*X264, "-crf", "18"]),
    "crf12": (ref, [*X264, "-crf", "12"]),
    "cbr16": (ref, [*X264, "-b:v", "16M", "-maxrate", "16M", "-bufsize", "16M", "-x264-params", "nal-hrd=cbr"]),
    "cbr6": (ref, [*X264, "-b:v", "6M", "-maxrate", "6M", "-bufsize", "6M", "-x264-params", "nal-hrd=cbr"]),
    "hevc10_crf16": (ref, ["-c:v", "libx265", "-preset", "medium", "-pix_fmt", "yuv420p10le", "-crf", "16",
                           "-tag:v", "hvc1", "-x265-params", "log-level=error", "-an"]),
    "x264_444_crf12": (ref, ["-c:v", "libx264", "-preset", "slow", "-pix_fmt", "yuv444p", "-crf", "12", "-an"]),
    "up4k_crf16": (ref, ["-vf", "scale=2160:3840:flags=lanczos", *X264, "-crf", "16"]),
    "sharpen_cas_crf12": (ref, ["-vf", "cas=0.5", *X264, "-crf", "12"]),
    "fps30_crf12": (ref, ["-vf", "fps=30", *X264, "-crf", "12"]),
    "grain_crf12": (grain, [*X264, "-crf", "12"]),
    "grain_dn_light_crf12": (grain, ["-vf", "hqdn3d=2.0:1.5:3.0:2.5", *X264, "-crf", "12"]),
    "grain_dn_deep_crf12": (grain, ["-vf", "nlmeans=s=1.5:p=5:r=9,unsharp=5:5:0.25:5:5:0", *X264, "-crf", "12"]),
    "smooth_pre_blur_crf12": (ref, ["-vf", "gblur=sigma=0.6", *X264, "-crf", "12"]),
}
PROFILES = ("sim60", "1080p_std", "1080p_h265", "720p")

paths = {}
enc_time = {}
for name, (src, args) in CANDS.items():
    out = W / f"{name}.mp4"
    t0 = time.perf_counter()
    if not out.exists():
        ff("-i", str(src), *args, str(out))
    enc_time[name] = round(time.perf_counter() - t0, 1)
    paths[name] = out
    print("encoded", name, flush=True)

rep = compare_candidates(paths, ref, W / "sim", profiles=PROFILES, eval_fps=60, vmaf=False)
for name in paths:
    row = rep["results"][name]
    row["encode_s"] = enc_time[name]
    for prof, sim in row["after"].items():
        d = detail_report(W / "sim" / f"{name}.{prof}.mp4", ref, 60, width=720)
        sim["detail"] = {k: d[k] for k in ("hud_text", "weapon", "fine_detail", "fast_camera", "whole")}
    print("scored", name, flush=True)
(Path(__file__).parent / "report.json").write_text(json.dumps(rep, indent=1, default=str))
print("done")
