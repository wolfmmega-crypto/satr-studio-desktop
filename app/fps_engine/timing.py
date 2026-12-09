"""Frame timing from the container: CFR / VFR detection, interval statistics and PTS / DTS checks.

Works on the integer packet timestamps ffprobe reports (in the stream time base), so the
numbers are exact rather than rounded seconds. Packets are sorted by PTS to get the
presentation order (B-frames are stored out of order).
"""
from __future__ import annotations

import json
import math
import re
import statistics
from fractions import Fraction
from pathlib import Path

from ..ffmpeg_utils import run, toolchain

# rates people actually record and export at; a measured rate within 1.5% snaps to one of these
STANDARD_RATES = (Fraction(24000, 1001), Fraction(24), Fraction(25), Fraction(30000, 1001), Fraction(30),
                  Fraction(48), Fraction(50), Fraction(60000, 1001), Fraction(60), Fraction(90), Fraction(100),
                  Fraction(120000, 1001), Fraction(120), Fraction(144), Fraction(165), Fraction(240))


def _frac(value) -> Fraction | None:
    try:
        f = Fraction(str(value))
        return f if f > 0 else None
    except (ValueError, ZeroDivisionError, TypeError):
        return None


def snap_rate(fps: float, tolerance: float = 0.015) -> Fraction:
    """Nearest standard rate within `tolerance` (relative), else the measured rate rounded to 1/1000."""
    if fps <= 0:
        return Fraction(30)
    best = min(STANDARD_RATES, key=lambda r: abs(float(r) - fps))
    if abs(float(best) - fps) / fps <= tolerance:
        return best
    return Fraction(round(fps * 1000), 1000)


def read_packets(path: str | Path) -> dict:
    """Video stream header and every video packet's pts / dts / duration (ticks) and key flag."""
    ffprobe = toolchain.ffprobe
    if not ffprobe:
        raise RuntimeError("ffprobe not found")
    r = run([ffprobe, "-v", "error", "-select_streams", "v:0", "-print_format", "json",
             "-show_entries", "stream=codec_name,time_base,r_frame_rate,avg_frame_rate,nb_frames,duration,"
                              "start_time,width,height,pix_fmt,color_space,color_transfer,color_primaries,"
                              "color_range,profile,level",
             "-show_entries", "packet=pts,dts,duration,flags", str(path)], timeout=600)
    if r.returncode != 0:
        raise RuntimeError(f"ffprobe failed: {r.stderr.strip()[-300:]}")
    data = json.loads(r.stdout or "{}")
    streams = data.get("streams") or []
    if not streams:
        raise RuntimeError("no video stream")
    return {"stream": streams[0], "packets": data.get("packets") or []}


def analyze_timing(path: str | Path) -> dict:
    """Timing report for the first video stream of `path`.

    kind: "cfr" (every interval within one tick / 0.5% of the median), "near_cfr" (at most 1% of
    intervals off, e.g. a single dropped frame) or "vfr".
    """
    raw = read_packets(path)
    st, packets = raw["stream"], raw["packets"]
    tb = _frac(st.get("time_base")) or Fraction(1, 90000)

    def _i(v):
        try:
            return int(v)
        except (TypeError, ValueError):
            return None

    pts_raw = [_i(p.get("pts")) for p in packets]
    dts_raw = [_i(p.get("dts")) for p in packets]
    durs = [_i(p.get("duration")) for p in packets]
    missing_pts = sum(1 for p in pts_raw if p is None)
    pts = sorted(p for p in pts_raw if p is not None)
    n = len(packets)

    # decode order checks
    dts = [d for d in dts_raw if d is not None]
    dts_non_monotonic = sum(1 for a, b in zip(dts, dts[1:]) if b <= a)
    pts_before_dts = sum(1 for p, d in zip(pts_raw, dts_raw) if p is not None and d is not None and p < d)
    duplicate_pts = len(pts) - len(set(pts))

    report: dict = {
        "path": str(path),
        "codec": st.get("codec_name"),
        "width": st.get("width"), "height": st.get("height"), "pix_fmt": st.get("pix_fmt"),
        "profile": st.get("profile"), "level": st.get("level"),
        "color": {k: st.get(k) for k in ("color_space", "color_transfer", "color_primaries", "color_range")},
        "time_base": f"{tb.numerator}/{tb.denominator}",
        "declared": {
            "r_frame_rate": st.get("r_frame_rate"),
            "avg_frame_rate": st.get("avg_frame_rate"),
            "nb_frames": _i(st.get("nb_frames")),
            "fps": float(_frac(st.get("avg_frame_rate")) or _frac(st.get("r_frame_rate")) or 0),
        },
        "frame_count": n,
        "pts_dts": {
            "missing_pts": missing_pts,
            "duplicate_pts": duplicate_pts,
            "dts_non_monotonic": dts_non_monotonic,
            "pts_before_dts": pts_before_dts,
            "ok": missing_pts == 0 and duplicate_pts == 0 and dts_non_monotonic == 0 and pts_before_dts == 0,
        },
    }
    if len(pts) < 2:
        report.update(kind="unknown", measured_fps=0.0, duration=0.0, intervals={})
        return report

    iv = [b - a for a, b in zip(pts, pts[1:])]
    med = _grid_interval(iv)
    tol = max(1.0, 0.005 * med)  # one tick covers time-base rounding (e.g. 16/17 ms at 1/1000)
    off = [d for d in iv if abs(d - med) > tol]
    last_dur = next((d for d in reversed(durs) if d), None) or med
    span_ticks = pts[-1] - pts[0] + last_dur
    duration = float(span_ticks * tb)
    measured = n / duration if duration > 0 else 0.0
    ms = [float(d * tb) * 1000 for d in iv]
    mean_ms = statistics.fmean(ms)
    stdev_ms = statistics.pstdev(ms)
    nominal = 1000 / (float(med * tb) * 1000) if med > 0 else 0.0
    off_share = len(off) / len(iv)
    kind = "cfr" if not off else ("near_cfr" if off_share <= 0.01 else "vfr")

    report.update(
        kind=kind,
        duration=round(duration, 6),
        measured_fps=round(measured, 4),            # frames / time they occupy
        nominal_fps=round(nominal, 4),              # from the most common frame interval
        snapped_rate=str(snap_rate(nominal)),
        intervals={
            "count": len(iv),
            "median_ms": round(float(med * tb) * 1000, 4),
            "mean_ms": round(mean_ms, 4),
            "stdev_ms": round(stdev_ms, 4),
            "min_ms": round(min(ms), 4),
            "max_ms": round(max(ms), 4),
            "off_grid": len(off),
            # share of frame intervals that land on the nominal grid (one tick tolerance)
            "consistency_pct": round(100 * (1 - off_share), 3),
            "long_gaps": sum(1 for d in iv if d > 1.5 * med),    # dropped / missing frames
            "short_gaps": sum(1 for d in iv if d < 0.5 * med),   # bunched frames
        },
    )
    decl = report["declared"]["fps"]
    report["declared_vs_measured_pct"] = round(abs(decl - measured) / measured * 100, 3) if decl and measured else None
    return report


def _grid_interval(iv: list[int]) -> float:
    """The capture clock's frame interval, in ticks.

    A game recorder that drops frames leaves gaps of 2, 3... base intervals; when it drops a lot,
    the median interval is the gap, not the clock. Take the short end of the distribution as the
    candidate grid and keep it if nearly every interval is a whole multiple of it.
    """
    srt = sorted(d for d in iv if d > 0)
    if not srt:
        return 0.0
    med = statistics.median(srt)
    lows = [d for d in srt[: max(1, len(srt) // 10)]]
    base = statistics.median(lows)
    if base <= 0 or base >= med * 0.75:
        return med
    near = [d for d in srt if abs(d - base) <= max(1.0, 0.15 * base)]
    base = statistics.median(near) if near else base
    on_grid = sum(1 for d in srt if abs(d / base - round(d / base)) <= 0.15)
    return base if on_grid / len(srt) >= 0.9 else med


def effective_motion_fps(path: str | Path, duration: float | None = None, timeout: int = 900) -> dict:
    """Rate of frames that actually differ from the previous one (FFmpeg mpdecimate).

    A 60 fps file made by doubling each 30 fps frame measures about 30 here. Content-dependent:
    a static menu also counts as repeated frames, so treat it as an indicator, not a hard limit.
    """
    ffmpeg = toolchain.ffmpeg
    if not ffmpeg:
        raise RuntimeError("ffmpeg not found")
    r = run([ffmpeg, "-hide_banner", "-nostdin", "-i", str(path), "-map", "0:v:0",
             "-vf", "mpdecimate=hi=768:lo=320:frac=0.33", "-fps_mode", "vfr", "-an", "-f", "null", "-"],
            timeout=timeout)
    frames = [int(m) for m in re.findall(r"frame=\s*(\d+)", r.stderr or "")]
    unique = frames[-1] if frames else 0
    if duration is None:
        duration = analyze_timing(path).get("duration") or 0
    return {"unique_frames": unique, "duration": duration,
            "effective_fps": round(unique / duration, 3) if duration else 0.0}


def frame_ticks(rate: Fraction) -> tuple[int, int]:
    """MP4 track timescale with a whole number of ticks per frame for `rate` (e.g. 60 -> 10020 / 167)."""
    mult = max(1, math.ceil(10000 / rate.numerator))
    timescale = rate.numerator * mult
    return timescale, rate.denominator * mult


def resample_filter(src_fps: float, dst: Fraction | float, src_cfr: bool = True) -> str:
    """Filter that puts frames on an exact `dst` grid.

    Integer-ratio reduction of a CFR stream (120 -> 60, 120 -> 30) uses framestep, which keeps
    frames 0, n, 2n... exactly. FFmpeg's fps filter would map several input frames to one output
    slot and keep the last, i.e. the frame shown just after the right instant. Everything else
    (same rate, VFR, non-integer ratios, increases) uses the fps filter, which places frames by
    their real timestamps.
    """
    dst = Fraction(dst).limit_denominator(1001)
    rate = f"{dst.numerator}/{dst.denominator}"
    if src_cfr and src_fps > 0:
        n = src_fps / float(dst)
        if n > 1.5 and abs(n - round(n)) < 0.01:
            return f"framestep={round(n)},fps=fps={rate}"
    return f"fps=fps={rate}"
