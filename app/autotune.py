"""Smart auto-tune: measures a few seconds of the clip and picks the settings.

Noise: average difference between each frame and a median-filtered copy (480p, 5 fps).
Light and colour: ffmpeg signalstats (YAVG 0-255, SATAVG).
The same rules run in the web studio (satr-studio/app.js, autoTune)."""
from __future__ import annotations

import re
import subprocess

from .ffmpeg_utils import CREATE_NO_WINDOW, toolchain

NOISE_GRAPH = ("fps=5,scale=480:-2,format=yuv420p,split[a][b];[b]median=radius=2[d];"
               "[a][d]blend=all_mode=difference,signalstats,metadata=print")
LOOK_GRAPH = "fps=5,scale=480:-2,format=yuv420p,signalstats,metadata=print"


def _avg(log: str, key: str) -> float | None:
    vals = [float(x) for x in re.findall(rf"lavfi\.signalstats\.{key}=([\d.]+)", log)]
    return sum(vals) / len(vals) if vals else None


def _measure(path: str, start: float, graph: str) -> str:
    cmd = [toolchain.ffmpeg, "-hide_banner", "-nostdin", "-v", "info", "-ss", f"{start:.2f}", "-t", "3",
           "-i", path, "-filter_complex", graph, "-an", "-f", "null", "-"]
    r = subprocess.run(cmd, capture_output=True, text=True, timeout=120, creationflags=CREATE_NO_WINDOW)
    return r.stderr


def decide(m: float, y: float, sat: float, w: int, h: int, fps: float) -> tuple[dict, list[str]]:
    short = min(w, h)
    notes: list[str] = []
    s: dict = {"width": 1080, "height": 1920, "fit_mode": "blur", "fps": 60, "tiktok_mode": "size",
               "color_preset": "none", "warmth": 0.0, "brightness": 0.0, "saturation": 1.0, "contrast": 1.03}
    lvl = max(10, min(75, round(((m - 0.6) * 14 + 10) / 5) * 5))
    if short < 720:
        lvl = min(80, lvl + 10)
    s["denoise_level"] = lvl
    notes.append(f"التشويش {'عالي' if lvl >= 40 else 'متوسط' if lvl >= 25 else 'قليل'} → مانع التشويش {lvl}")
    sharp = 0.45 if short < 1080 else 0.3
    if lvl >= 40:
        sharp -= 0.1
    s["sharpen"] = round(max(0.15, min(0.6, sharp)), 2)
    if short < 1080:
        notes.append(f"الدقة {short}p → تكبير لـ1080p مع حدة {s['sharpen']}")
    if y < 70:
        s["gamma"] = 1.3; notes.append("المقطع مظلم وايد → رفعنا الإضاءة")
    elif y < 95:
        s["gamma"] = 1.15; notes.append("المقطع مظلم شوي → رفعنا الإضاءة شوي")
    elif y > 175:
        s["gamma"] = 0.88; notes.append("المقطع فاتح وايد → خففنا الإضاءة")
    elif y > 155:
        s["gamma"] = 0.94; notes.append("المقطع فاتح شوي → خففنا الإضاءة شوي")
    else:
        s["gamma"] = 1.0
    if sat < 25:
        s["vibrance"] = 0.45; s["saturation"] = 1.06; notes.append("الألوان باهتة → زدنا حيويتها")
    elif sat < 45:
        s["vibrance"] = 0.25; notes.append("الألوان عادية → حيوية خفيفة")
    elif sat > 90:
        s["vibrance"] = 0.0; notes.append("الألوان قوية أصلاً → ما لمسناها")
    else:
        s["vibrance"] = 0.15
    if fps < 50:
        s["interpolation"] = "mci"; notes.append(f"{round(fps)} فريم → 60 فريم حقيقي (MCI)")
    else:
        s["interpolation"] = "none"; notes.append("المقطع 60 فريم أصلاً → بدون توليد")
    return s, notes


def analyze(path: str, info: dict) -> dict:
    v = info.get("video") or {}
    dur = float(info.get("duration") or 0)
    start = max(0.0, dur / 2 - 1.5)
    m = _avg(_measure(path, start, NOISE_GRAPH), "YAVG") or 1.0
    look = _measure(path, start, LOOK_GRAPH)
    y = _avg(look, "YAVG") or 120.0
    sat = _avg(look, "SATAVG") or 50.0
    settings, notes = decide(m, y, sat, int(v.get("width") or 1080), int(v.get("height") or 1920),
                             float(v.get("fps") or 30))
    return {"settings": settings, "notes": notes, "measured": {"noise": round(m, 3), "light": round(y, 1),
                                                                "colour": round(sat, 1)}}
