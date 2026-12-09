"""Synchronized before / after preview: both clips side by side on one clock, rendered to one MP4.

Each side is sampled at the same output rate by timestamp, so frame k of the left half and frame k
of the right half show the same instant. An optional slow-motion factor stretches timestamps (it
does not invent frames): at 4x, a 60 fps comparison plays at 15 real frames per second, so a duplicate,
a drop or a ghosted frame stays on screen long enough to see.
"""
from __future__ import annotations

from fractions import Fraction
from pathlib import Path

from ..ffmpeg_utils import run, toolchain
from .pipeline import SCALE_FLAGS
from .timing import analyze_timing, resample_filter

FONT_CANDIDATES = (
    "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
    "C:/Windows/Fonts/arialbd.ttf",
    "/System/Library/Fonts/Supplemental/Arial Bold.ttf",
)


def _font() -> str | None:
    for f in FONT_CANDIDATES:
        if Path(f).exists():
            return f.replace("\\", "/").replace(":", "\\:")
    return None


def _label(text: str) -> str:
    font = _font()
    if not font:
        return ""
    safe = text.replace("\\", "").replace("'", "").replace(":", " ").replace(",", " ")
    return (f",drawtext=fontfile='{font}':text='{safe}':x=16:y=16:fontsize=h/24:fontcolor=white"
            ":box=1:boxcolor=black@0.6:boxborderw=8")


def side_by_side(before: str | Path, after: str | Path, out: str | Path, fps: float | None = None,
                 height: int = 720, slow: float = 1.0, labels: tuple[str, str] = ("BEFORE", "AFTER"),
                 seconds: float | None = None) -> dict:
    """Render `before | after` at `fps` (default: the higher of the two rates) and `height` per side."""
    tb, ta = analyze_timing(before), analyze_timing(after)
    fb, fa = float(tb["nominal_fps"] or 30), float(ta["nominal_fps"] or 30)
    rate = Fraction(fps or max(fb, fa)).limit_denominator(1001)
    height -= height % 2

    def chain(t: dict, f: float, label: str) -> str:
        return (f"setpts=PTS-STARTPTS,{resample_filter(f, rate, t['kind'] == 'cfr')},"
                f"scale=-2:{height}:flags={SCALE_FLAGS},setsar=1,format=yuv420p{_label(label)}")
    slow = max(1.0, float(slow))
    post = f",setpts={slow}*PTS" if slow > 1 else ""
    fc = (f"[0:v]{chain(tb, fb, labels[0])}[l];[1:v]{chain(ta, fa, labels[1])}[r];"
          f"[l][r]hstack=inputs=2:shortest=1{post},format=yuv420p[v]")
    out_rate = rate / Fraction(slow).limit_denominator(100)
    args = [toolchain.ffmpeg, "-hide_banner", "-nostdin", "-y", "-loglevel", "error"]
    if seconds:
        args += ["-t", str(seconds)]
    args += ["-i", str(before)]
    if seconds:
        args += ["-t", str(seconds)]
    args += ["-i", str(after), "-filter_complex", fc, "-map", "[v]", "-an",
             "-c:v", "libx264", "-preset", "veryfast", "-crf", "16", "-fps_mode", "cfr", "-r", str(out_rate),
             "-movflags", "+faststart", str(out)]
    r = run(args, timeout=3600)
    if r.returncode != 0:
        raise RuntimeError(f"preview failed: {r.stderr.strip()[-400:]}")
    t = analyze_timing(out)
    return {"path": str(out), "compare_fps": float(rate), "playback_fps": round(float(out_rate), 3),
            "slow_motion": slow, "frames": t["frame_count"], "labels": list(labels)}
