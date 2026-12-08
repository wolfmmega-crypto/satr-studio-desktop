"""Post-export check of the high-fidelity 60 fps mode: ffprobe reads back what the file really holds."""
from __future__ import annotations

import json
from pathlib import Path

from .ffmpeg_utils import run, toolchain

TARGET_MBPS = 14.0


def _rate(r: str | None) -> float:
    try:
        n, d = (r or "0/1").split("/")
        return float(n) / float(d) if float(d) else 0.0
    except ValueError:
        return 0.0


def verify_hifi60(path: str | Path) -> dict:
    """Returns {"ok": bool, "checks": [{"name", "expected", "actual", "ok"}]}.

    Frame rate is checked three ways: the declared rate (r_frame_rate), the average rate, and the real
    frame count against the duration, so a file whose header and content disagree fails the check."""
    p = run([toolchain.ffprobe, "-v", "error", "-count_packets", "-select_streams", "v:0",
             "-show_entries", "stream=codec_name,profile,level,width,height,pix_fmt,field_order,r_frame_rate,"
             "avg_frame_rate,nb_read_packets,duration,bit_rate,color_space,color_primaries,color_transfer,color_range",
             "-show_entries", "format=duration,bit_rate", "-of", "json", str(path)], timeout=120)
    if p.returncode != 0:
        return {"ok": False, "checks": [{"name": "ffprobe", "expected": "قراءة الملف", "actual": "تعذرت القراءة", "ok": False}]}
    data = json.loads(p.stdout or "{}")
    v = (data.get("streams") or [{}])[0]
    fmt = data.get("format") or {}
    dur = float(v.get("duration") or fmt.get("duration") or 0)
    frames = int(v.get("nb_read_packets") or 0)
    real_fps = frames / dur if dur > 0 else 0.0
    vbr = float(v.get("bit_rate") or 0) / 1e6
    color = "/".join(str(v.get(k) or "?") for k in ("color_primaries", "color_transfer", "color_space"))

    def check(name, expected, actual, ok):
        return {"name": name, "expected": expected, "actual": actual, "ok": bool(ok)}

    checks = [
        check("الترميز", "H.264 High", f"{v.get('codec_name')} {v.get('profile')}",
              v.get("codec_name") == "h264" and v.get("profile") == "High"),
        check("المستوى", "4.2", f"{(v.get('level') or 0) / 10:g}", v.get("level") == 42),
        check("الدقة", "1080×1920", f"{v.get('width')}×{v.get('height')}", (v.get("width"), v.get("height")) == (1080, 1920)),
        check("الفريمات المعلنة", "60", f"{_rate(v.get('r_frame_rate')):g}", abs(_rate(v.get("r_frame_rate")) - 60) < 0.01),
        check("متوسط الفريمات", "60", f"{_rate(v.get('avg_frame_rate')):.3f}", abs(_rate(v.get("avg_frame_rate")) - 60) < 0.05),
        check("الفريمات الفعلية", "60 (عدد الإطارات ÷ المدة)", f"{real_fps:.2f} ({frames} إطار)", abs(real_fps - 60) < 0.5),
        check("الألوان", "bt709/bt709/bt709", color, color == "bt709/bt709/bt709"),
        check("مدى الألوان", "tv", str(v.get("color_range")), v.get("color_range") == "tv"),
        check("صيغة البكسل", "yuv420p", str(v.get("pix_fmt")), v.get("pix_fmt") == "yuv420p"),
        check("معدل البت", f"{TARGET_MBPS:g} Mbps", f"{vbr:.1f} Mbps", abs(vbr - TARGET_MBPS) <= TARGET_MBPS * 0.12),
    ]
    head = Path(path).read_bytes()[:4096] if Path(path).exists() else b""
    moov, mdat = head.find(b"moov"), head.find(b"mdat")
    checks.append(check("Fast Start", "moov قبل mdat", "نعم" if 0 <= moov and (mdat < 0 or moov < mdat) else "لا",
                        0 <= moov and (mdat < 0 or moov < mdat)))
    return {"ok": all(c["ok"] for c in checks), "checks": checks}
