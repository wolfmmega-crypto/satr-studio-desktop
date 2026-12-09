"""Metadata consistency checks on a finished export, read back from the file itself.

Result shape matches app/verify.py and app/broadcast.py ({ok, label, checks: [{name, ok, actual, expected}]}),
so the studio shows it in the same panel.
"""
from __future__ import annotations

from pathlib import Path

from ..ffmpeg_utils import probe
from .timing import analyze_timing, effective_motion_fps


def _check(name: str, ok: bool, actual, expected, info: bool = False) -> dict:
    c = {"name": name, "ok": bool(ok), "actual": actual, "expected": expected}
    if info:
        c["info"] = True  # reported, not counted in the pass / fail
    return c


def validate(path: str | Path, out_fps: float, width: int | None = None, height: int | None = None,
             interpolated: bool = False, deep: bool = False) -> dict:
    t = analyze_timing(path)
    info = probe(path) or {}
    checks: list[dict] = []
    tol = 0.005 * out_fps

    checks.append(_check("Constant frame rate (CFR)", t["kind"] == "cfr",
                         f"{t['kind']} · {t['intervals'].get('consistency_pct', 0)}% on grid", "cfr · 100%"))
    checks.append(_check("Measured frame rate", abs(t["measured_fps"] - out_fps) <= tol,
                         f"{t['measured_fps']:g} fps", f"{out_fps:g} fps"))
    decl = t["declared"]
    from fractions import Fraction
    r_fps = float(Fraction(decl["r_frame_rate"])) if decl.get("r_frame_rate") not in (None, "0/0") else 0
    a_fps = float(Fraction(decl["avg_frame_rate"])) if decl.get("avg_frame_rate") not in (None, "0/0") else 0
    checks.append(_check("Declared rate = measured rate",
                         abs(r_fps - t["measured_fps"]) <= tol and abs(a_fps - t["measured_fps"]) <= tol,
                         f"r={decl.get('r_frame_rate')} avg={decl.get('avg_frame_rate')}",
                         f"{out_fps:g} fps in both"))
    expected_frames = round(t["duration"] * out_fps)
    checks.append(_check("Frame count = duration × rate", abs(t["frame_count"] - expected_frames) <= 1,
                         t["frame_count"], expected_frames))
    if decl.get("nb_frames") is not None:
        checks.append(_check("Header frame count = real packets", decl["nb_frames"] == t["frame_count"],
                             decl["nb_frames"], t["frame_count"]))
    pd = t["pts_dts"]
    checks.append(_check("PTS / DTS order", pd["ok"],
                         f"dup pts {pd['duplicate_pts']}, dts back-steps {pd['dts_non_monotonic']}, "
                         f"pts<dts {pd['pts_before_dts']}, missing {pd['missing_pts']}", "all 0"))
    iv = t["intervals"]
    checks.append(_check("Frame timing jitter", iv.get("stdev_ms", 99) <= 0.5,
                         f"σ {iv.get('stdev_ms')} ms (min {iv.get('min_ms')} / max {iv.get('max_ms')})",
                         "σ ≤ 0.5 ms"))

    a = info.get("audio")
    if a:
        vdur = t["duration"]
        adur = _audio_duration(path)
        if adur:
            # AAC adds up to one packet of priming / padding; allow one video frame + 50 ms
            ok = abs(adur - vdur) <= 1 / out_fps + 0.05
            checks.append(_check("Audio / video duration", ok, f"v {vdur:.3f} s · a {adur:.3f} s", "within 1 frame + 50 ms"))

    c = t["color"]
    checks.append(_check("Colour tags BT.709 / limited",
                         c.get("color_primaries") == "bt709" and c.get("color_transfer") == "bt709"
                         and c.get("color_space") == "bt709" and c.get("color_range") == "tv",
                         "/".join(str(c.get(k)) for k in ("color_primaries", "color_transfer", "color_space", "color_range")),
                         "bt709/bt709/bt709/tv"))
    checks.append(_check("Pixel format", t.get("pix_fmt") == "yuv420p", t.get("pix_fmt"), "yuv420p"))
    if width and height:
        checks.append(_check("Resolution", (t.get("width"), t.get("height")) == (width, height),
                             f"{t.get('width')}x{t.get('height')}", f"{width}x{height}"))
    if deep:
        eff = effective_motion_fps(path, t["duration"])
        # informational: static scenes legitimately repeat frames
        checks.append(_check("Distinct frames per second", eff["effective_fps"] >= 0.9 * out_fps,
                             f"{eff['effective_fps']:g} ({eff['unique_frames']} distinct)",
                             f"≈ {out_fps:g}" + (" (interpolated)" if interpolated else ""), info=True))

    ok = all(c["ok"] for c in checks if not c.get("info"))
    return {"ok": ok, "label": f"{out_fps:g} fps · {t['frame_count']} frames", "checks": checks, "timing": t}


def _audio_duration(path: str | Path) -> float | None:
    from ..ffmpeg_utils import run, toolchain
    r = run([toolchain.ffprobe, "-v", "error", "-select_streams", "a:0", "-show_entries", "packet=pts_time,duration_time",
             "-of", "csv=p=0", str(path)], timeout=300)
    rows = [ln.split(",") for ln in (r.stdout or "").split() if ln]
    try:
        vals = [(float(a), float(b or 0)) for a, b in rows]
    except ValueError:
        return None
    if not vals:
        return None
    start = min(v[0] for v in vals)
    end = max(v[0] + v[1] for v in vals)
    return end - start
