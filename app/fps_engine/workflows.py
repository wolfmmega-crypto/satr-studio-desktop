"""SATR workflows: Turbo, Turbo Safe, Studio, Native Preservation, Gaming Motion and TikTok Preparation.

Independent implementations of the capability list in docs/fps-engine.md. No mode changes a frame
rate by editing metadata; every mode checks its own output by reading the file back.
"""
from __future__ import annotations

import subprocess
import time
from pathlib import Path

from ..ffmpeg_utils import CREATE_NO_WINDOW, probe, run, toolchain
from . import pipeline
from .diagnose import TURBO_AUDIO, diagnose
from .profiles import encoder_args, pick_encoder
from .timing import analyze_timing
from .validate import validate

WORKFLOWS = {
    "turbo": "Turbo (stream copy)",
    "turbo_safe": "Turbo Safe (copy when compatible, verified)",
    "studio": "Studio (re-encode)",
    "preserve": "Native Preservation",
    "gaming_motion": "Gaming Motion",
    "tiktok_prep": "TikTok Preparation",
}


class WorkflowError(RuntimeError):
    def __init__(self, message: str, reasons: list[str] | None = None):
        super().__init__(message + (": " + "; ".join(reasons) if reasons else ""))
        self.reasons = reasons or []


def _ff(args: list[str], timeout: int = 7200) -> None:
    r = subprocess.run([toolchain.ffmpeg, "-hide_banner", "-nostdin", "-y", "-loglevel", "error", *args],
                       capture_output=True, text=True, errors="replace", stdin=subprocess.DEVNULL,
                       creationflags=CREATE_NO_WINDOW, timeout=timeout)
    if r.returncode != 0:
        raise WorkflowError("FFmpeg failed", [(r.stderr or "").strip()[-500:]])


# ------------------------------------------------------------------ integrity
def decoded_hash(path: str | Path, stream: str = "v:0") -> str | None:
    """MD5 over every decoded frame (video) or sample (audio) of one stream: equal hashes = identical content."""
    r = run([toolchain.ffmpeg, "-hide_banner", "-nostdin", "-v", "error", "-i", str(path), "-map", f"0:{stream}",
             "-f", "streamhash", "-hash", "md5", "-"], timeout=3600)
    line = next((ln for ln in (r.stdout or "").splitlines() if "MD5=" in ln), "")
    return line.split("MD5=")[-1].strip() or None


def decode_errors(path: str | Path) -> list[str]:
    r = run([toolchain.ffmpeg, "-hide_banner", "-nostdin", "-v", "error", "-i", str(path), "-f", "null", "-"], timeout=3600)
    return [ln for ln in (r.stderr or "").splitlines() if ln.strip()][:20]


def atom_order(path: str | Path) -> list[str]:
    """Top-level MP4 boxes in file order (faststart = moov before mdat)."""
    names = []
    with open(path, "rb") as f:
        while True:
            head = f.read(8)
            if len(head) < 8:
                break
            size, name = int.from_bytes(head[:4], "big"), head[4:8].decode("latin-1")
            if size == 1:
                size = int.from_bytes(f.read(8), "big")
                f.seek(size - 16, 1)
            elif size == 0:
                names.append(name)
                break
            else:
                f.seek(size - 8, 1)
            names.append(name)
    return names


def _c(name: str, ok: bool, actual, expected) -> dict:
    return {"name": name, "ok": bool(ok), "actual": actual, "expected": expected}


def integrity(src: str | Path, out: str | Path, video_copied: bool, audio_copied: bool) -> dict:
    """Read-back checks for Turbo / Turbo Safe outputs."""
    ts, to = analyze_timing(src), analyze_timing(out)
    si, oi = probe(src) or {}, probe(out) or {}
    checks = []
    errs = decode_errors(out)
    checks.append(_c("Decodes without errors", not errs, "; ".join(errs[:3]) or "no errors", "no errors"))
    if video_copied:
        hs, ho = decoded_hash(src, "v:0"), decoded_hash(out, "v:0")
        checks.append(_c("Video identical to the source (decoded MD5)", hs and hs == ho, ho, hs))
    checks.append(_c("Frame count", ts["frame_count"] == to["frame_count"], to["frame_count"], ts["frame_count"]))
    checks.append(_c("Frame timing", ts["kind"] == to["kind"] and abs(ts["measured_fps"] - to["measured_fps"]) < 0.01,
                     f"{to['kind']} {to['measured_fps']:g} fps", f"{ts['kind']} {ts['measured_fps']:g} fps"))
    checks.append(_c("Duration", abs(ts["duration"] - to["duration"]) < 0.01, f"{to['duration']:.3f} s", f"{ts['duration']:.3f} s"))
    checks.append(_c("PTS / DTS order", to["pts_dts"]["ok"], to["pts_dts"], "all 0"))
    if si.get("audio"):
        if audio_copied:
            ha, hb = decoded_hash(src, "a:0"), decoded_hash(out, "a:0")
            checks.append(_c("Audio identical to the source (decoded MD5)", ha and ha == hb, hb, ha))
        else:
            checks.append(_c("Audio present", bool(oi.get("audio")), (oi.get("audio") or {}).get("codec"), "aac"))
    order = atom_order(out)
    checks.append(_c("Fast start (moov before mdat)",
                     "moov" in order and "mdat" in order and order.index("moov") < order.index("mdat"),
                     " ".join(order), "moov … mdat"))
    return {"ok": all(c["ok"] for c in checks), "label": "integrity", "checks": checks}


# ---------------------------------------------------------------------- Turbo
def _remux(src, out, codec: str, copy_audio: bool, has_audio: bool) -> None:
    args = ["-i", str(src), "-map", "0:v:0", "-map", "0:a:0?", "-c:v", "copy"]
    if codec == "hevc":
        args += ["-tag:v", "hvc1"]  # the tag Apple / TikTok players expect for H.265 in MP4
    if has_audio:
        args += ["-c:a", "copy"] if copy_audio else ["-c:a", "aac", "-b:a", "320k", "-ar", "48000"]
    args += ["-map_metadata", "0", "-movflags", "+faststart", str(out)]
    _ff(args)


def turbo(src, out) -> dict:
    """Stream copy into MP4: the encoded video and audio are not touched. Refuses incompatible sources."""
    t0 = time.perf_counter()
    d = diagnose(src)
    m = d["modes"]["turbo"]
    if not m["ok"]:
        raise WorkflowError("Turbo can't take this file", m["reasons"])
    _remux(src, out, d["video"]["codec"], True, bool(d["audio"]))
    elapsed = time.perf_counter() - t0
    v = integrity(src, out, True, True)
    return {"workflow": "turbo", "action": m["action"], "notes": m["notes"], "elapsed": round(elapsed, 3),
            "verify": v, "reencoded": False}


def turbo_safe(src, out, encoder: str = "auto") -> dict:
    """Copy what is compatible, re-encode only what is not, then verify the result."""
    t0 = time.perf_counter()
    d = diagnose(src)
    m = d["modes"]["turbo_safe"]
    v_ok = d["video"]["codec"] in {"h264", "hevc"} and d["video"]["field_order"] in ("progressive", "unknown") \
        and d["timestamps"]["pts_dts"]["ok"]
    a_ok = not d["audio"] or d["audio"]["codec"] in TURBO_AUDIO
    if v_ok:
        _remux(src, out, d["video"]["codec"], a_ok, bool(d["audio"]))
        verify = integrity(src, out, True, a_ok)
        res = {"reencoded": not a_ok and bool(d["audio"])}
        if not verify["ok"]:  # the copy did not survive its own read-back: re-encode instead
            failed = [c["name"] for c in verify["checks"] if not c["ok"]]
            Path(out).unlink(missing_ok=True)
            verify = preserve(src, out, encoder=encoder)["verify"]
            res = {"reencoded": True, "fallback": "preserve", "copy_failed": failed}
    else:  # fallback: Native Preservation re-encode keeps resolution, frame rate and timestamps
        res = preserve(src, out, encoder=encoder)
        verify = res["verify"]
        res = {"reencoded": True, "fallback": "preserve"}
    return {"workflow": "turbo_safe", "action": m["action"], "reasons": m["reasons"], "notes": m["notes"],
            "elapsed": round(time.perf_counter() - t0, 3), "verify": verify, **res}


# --------------------------------------------------------------------- Studio
def studio(src, out, codec: str = "h264", encoder: str = "auto", crf: int | None = None,
           bitrate_mbps: float | None = None, size: str = "source", target_fps: int = 0, quality: str = "max") -> dict:
    """High-quality re-encode with configurable codec, encoder and rate control. Frames are never invented here."""
    opts = pipeline.Options(mode="native", target_fps=target_fps, codec=codec, encoder=encoder, size=size,
                            quality=quality, crf=crf, bitrate_mbps=bitrate_mbps)
    p = pipeline.run(src, out, opts)
    v = validate(out, p["out_fps"], p["width"], p["height"])
    v.pop("timing", None)
    return {"workflow": "studio", "plan": _plan_summary(p), "elapsed": p["elapsed"], "verify": v, "reencoded": True}


# --------------------------------------------------------- Native Preservation
_PRESERVE_TAGS = {"color_primaries": "-color_primaries", "color_transfer": "-color_trc",
                  "color_space": "-colorspace", "color_range": "-color_range"}


def _x265_color(params: str, prim, trc, mat, rng, hdr10: bool, md: dict | None, cll: dict | None) -> str:
    base = params.replace("colorprim=bt709:transfer=bt709:colormatrix=bt709:range=limited", "")
    parts = [x for x in base.split(":") if x]
    if prim:
        parts.append(f"colorprim={prim}")
    if trc:
        parts.append(f"transfer={trc}")
    if mat:
        parts.append(f"colormatrix={mat}")
    parts.append(f"range={'full' if rng == 'pc' else 'limited'}")
    if hdr10:
        parts += ["hdr10=1", "hdr10-opt=1", "repeat-headers=1"]
        if md:
            parts.append(f"master-display={_master_display(md)}")
        if cll:
            parts.append(f"max-cll={cll.get('max_content', 0)},{cll.get('max_average', 0)}")
    return ":".join(parts)


def _master_display(md: dict) -> str:
    """ffprobe mastering-display side data (rationals) -> x265 master-display string (0.00002 / 0.0001 units)."""
    from fractions import Fraction

    def q(key: str, unit: int) -> int:
        try:
            return round(Fraction(str(md[key])) * unit)
        except (KeyError, ValueError, ZeroDivisionError):
            return 0
    return (f"G({q('green_x', 50000)},{q('green_y', 50000)})B({q('blue_x', 50000)},{q('blue_y', 50000)})"
            f"R({q('red_x', 50000)},{q('red_y', 50000)})WP({q('white_point_x', 50000)},{q('white_point_y', 50000)})"
            f"L({q('max_luminance', 10000)},{q('min_luminance', 10000)})")


def preserve(src, out, codec: str = "auto", encoder: str = "auto", crf: int | None = None,
             bitrate_mbps: float | None = None) -> dict:
    """Re-encode keeping resolution, every frame and its original timestamp (CFR or VFR), colour tags and HDR."""
    t0 = time.perf_counter()
    d = diagnose(src)
    v = d["video"]
    notes = list(d["modes"]["preserve"]["notes"])
    high = v["bit_depth"] > 8 or bool(v["hdr"])
    if codec == "auto":
        codec = "hevc" if high else "h264"
    if high and codec == "h264":
        notes.append("H.264 can't carry 10-bit / HDR on most players: switched to H.265")
        codec = "hevc"
    name, gpu = pick_encoder(codec, encoder)
    from fractions import Fraction
    rate = Fraction(str(v.get("capture_fps") or 30)).limit_denominator(1001)
    args = ["-i", str(src), "-map", "0:v:0", "-map", "0:a:0?", "-fps_mode", "passthrough"]
    enc = encoder_args(codec, name, rate, v["width"], v["height"], "max", crf=crf, bitrate_mbps=bitrate_mbps)
    if high:
        if "-profile:v" in enc:
            enc[enc.index("-profile:v") + 1] = "main10"
        args += ["-pix_fmt", "p010le" if gpu else "yuv420p10le"]
    else:
        args += ["-pix_fmt", "yuv420p"]
    col = d["video"]["color"]
    prim, trc, mat, rng = col.get("primaries"), col.get("transfer"), col.get("matrix"), col.get("range")
    if name == "libx265":
        i = enc.index("-x265-params") + 1
        side = d.get("_hdr_side") or {}
        enc[i] = _x265_color(enc[i], prim, trc, mat, rng, v["hdr"] == "HDR10 / PQ",
                             side.get("mastering_display"), side.get("content_light"))
    args += enc
    for key, flag in _PRESERVE_TAGS.items():  # copy only tags the source really has
        val = {"color_primaries": prim, "color_transfer": trc, "color_space": mat, "color_range": rng}[key]
        if val and val != "unknown":
            args += [flag, val]
    a = d["audio"]
    if a:
        args += ["-c:a", "copy"] if a["codec"] in TURBO_AUDIO else ["-c:a", "aac", "-b:a", "320k", "-ar", "48000"]
    args += ["-map_metadata", "0", "-movflags", "+faststart", str(out)]
    _ff(args)
    elapsed = time.perf_counter() - t0

    ts, to = analyze_timing(src), analyze_timing(out)
    oi = probe(out)["video"]
    checks = [
        _c("Resolution kept", (oi["width"], oi["height"]) == (v["width"], v["height"]),
           f"{oi['width']}x{oi['height']}", f"{v['width']}x{v['height']}"),
        _c("Every frame kept", to["frame_count"] == ts["frame_count"], to["frame_count"], ts["frame_count"]),
        _c("Timing kept", to["kind"] == ts["kind"] and abs(to["measured_fps"] - ts["measured_fps"]) < 0.05
           # jitter must not grow; it may shrink when a coarse source clock (MKV's 1 ms) gets a finer MP4 timescale
           and (to["intervals"].get("stdev_ms") or 0) <= (ts["intervals"].get("stdev_ms") or 0) + 0.2,
           f"{to['kind']} {to['measured_fps']:g} fps σ {to['intervals'].get('stdev_ms')} ms",
           f"{ts['kind']} {ts['measured_fps']:g} fps σ {ts['intervals'].get('stdev_ms')} ms"),
        _c("Colour tags kept", all((oi.get(k) or "unknown") == (orig or "unknown") for k, orig in
                                   (("color_primaries", prim), ("color_transfer", trc), ("color_space", mat))),
           "/".join(str(oi.get(k)) for k in ("color_primaries", "color_transfer", "color_space")),
           "/".join(str(x) for x in (prim, trc, mat))),
        _c("Bit depth kept", (oi.get("bit_depth") or (10 if "10" in (oi.get("pix_fmt") or "") else 8)) >= v["bit_depth"],
           oi.get("pix_fmt"), f"{v['bit_depth']}-bit"),
        _c("PTS / DTS order", to["pts_dts"]["ok"], to["pts_dts"], "all 0"),
    ]
    errs = decode_errors(out)
    checks.append(_c("Decodes without errors", not errs, "; ".join(errs[:3]) or "no errors", "no errors"))
    return {"workflow": "preserve", "codec": codec, "encoder": name, "gpu": gpu, "notes": notes,
            "elapsed": round(elapsed, 3), "reencoded": True,
            "verify": {"ok": all(c["ok"] for c in checks), "label": "native preservation", "checks": checks}}


# --------------------------------------------------------------- Gaming Motion
def gaming_motion(src, out, target_fps: int = 60, engine: str = "minterpolate", motion_blur: bool = False,
                  codec: str = "h264", encoder: str = "auto", size: str = "source", analyze: bool = True) -> dict:
    """Generated in-between frames (minterpolate or RIFE), optional blur, and an artifact report on the result."""
    mode = {"minterpolate": "motion", "rife": "ai"}.get(engine)
    if not mode:
        raise WorkflowError("engine must be minterpolate or rife")
    opts = pipeline.Options(mode=mode, target_fps=target_fps, codec=codec, encoder=encoder, size=size,
                            motion_blur=motion_blur)
    try:
        p = pipeline.run(src, out, opts)
    except pipeline.PlanError as e:
        raise WorkflowError("Gaming Motion can't run", [str(e)]) from None
    v = validate(out, p["out_fps"], p["width"], p["height"], interpolated=p["interpolated"])
    v.pop("timing", None)
    res = {"workflow": "gaming_motion", "engine": engine, "plan": _plan_summary(p), "elapsed": p["elapsed"],
           "verify": v, "reencoded": True}
    if analyze:
        from .artifacts import analyze_motion
        res["artifacts"] = analyze_motion(out, interpolated_every=_interp_period(p))
    return res


def _interp_period(p: dict) -> int | None:
    """Every n-th output frame is an original when the rate ratio is a whole number (e.g. 30 -> 60: n=2)."""
    if not p.get("interpolated") or p.get("motion_blur") == "generated":
        return None
    from fractions import Fraction
    r = Fraction(p["out_rate"]) / Fraction(p["src_rate"])
    return int(r) if r.denominator == 1 else None


# ------------------------------------------------------------ TikTok preparation
UPLOAD_STEPS = [
    "Copy the file to your phone or open TikTok on the web (TikTok Studio upload page).",
    "Upload this file as it is. Trimming, filters or text added inside TikTok make it encode your clip again.",
    "If the app offers a high-quality / HD upload option, turn it on before posting.",
    "Post on a fast connection. A weak connection can make the app upload a reduced copy.",
]


def tiktok_prep(src, out, size: str = "1080x1920", fit: str = "pad", encoder: str = "auto") -> dict:
    """Upload-ready MP4: H.264 High, BT.709 SDR, CFR at the real rate capped to 60 by dropping frames, AAC, faststart."""
    opts = pipeline.Options(mode="native", target_fps=60, codec="h264", encoder=encoder, size=size, fit=fit,
                            quality="max", audio_kbps=256)
    p = pipeline.run(src, out, opts)
    v = validate(out, p["out_fps"], p["width"], p["height"])
    v.pop("timing", None)
    oi = probe(out)
    order = atom_order(out)
    extra = [
        _c("Container MP4 with fast start", "moov" in order and order.index("moov") < order.index("mdat"),
           " ".join(order), "moov before mdat"),
        _c("Video H.264 High 8-bit 4:2:0", oi["video"]["codec"] == "h264" and oi["video"]["profile"] == "High"
           and oi["video"]["pix_fmt"] == "yuv420p",
           f"{oi['video']['codec']} {oi['video']['profile']} {oi['video']['pix_fmt']}", "h264 High yuv420p"),
        _c("Frame rate ≤ 60 fps", oi["video"]["fps"] <= 60.01, f"{oi['video']['fps']:g}", "≤ 60"),
    ]
    if oi.get("audio"):
        extra.append(_c("Audio AAC 48 kHz", oi["audio"]["codec"] == "aac" and oi["audio"]["sample_rate"] == 48000,
                        f"{oi['audio']['codec']} {oi['audio']['sample_rate']}", "aac 48000"))
    v["checks"] += extra
    v["ok"] = all(c["ok"] for c in v["checks"] if not c.get("info"))
    return {"workflow": "tiktok_prep", "plan": _plan_summary(p), "elapsed": p["elapsed"], "verify": v,
            "reencoded": True, "file": {"size_mb": round(oi["size"] / 1e6, 2), "duration": round(oi["duration"], 3)},
            "upload_steps": UPLOAD_STEPS}


def _plan_summary(p: dict) -> dict:
    return {k: p.get(k) for k in ("mode", "src_rate", "out_rate", "interpolated", "motion_blur", "width", "height",
                                  "encoder", "gpu", "codec", "steps", "notes")}


def run_workflow(name: str, src, out, **kw) -> dict:
    fn = {"turbo": turbo, "turbo_safe": turbo_safe, "studio": studio, "preserve": preserve,
          "gaming_motion": gaming_motion, "tiktok_prep": tiktok_prep}.get(name)
    if not fn:
        raise WorkflowError(f"unknown workflow {name!r}")
    Path(out).parent.mkdir(parents=True, exist_ok=True)
    try:
        return fn(src, out, **kw)
    except Exception:
        Path(out).unlink(missing_ok=True)
        raise

