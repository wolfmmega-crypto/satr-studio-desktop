"""Broadcast CBR presets (tiktok_mode "broadcast60" / "broadcast30"): the Visual Enhancement Pipeline.

Video chain, in this order, before the encoder:
  [HDR tone-map or BT.709 colour fix when the source needs it]
  -> deband                      (removes gradient banding in dark scenes)
  -> hqdn3d=1.5:1.5:6:6          (cleans noise before sharpening, so it is not amplified)
  -> scale 1080x1920 lanczos + black pad + setsar=1
  -> cas=0.6                     (contrast-adaptive sharpening)
  -> format=yuv420p
Encoder: libx264 High@4.2, CBR (min = max = target, buffer 2x), constant frame rate, BT.709 tags,
AAC 320 kbps 44.1 kHz with aresample async, +faststart.
After the export, verify() reads the file back with ffprobe and checks every promised property.
"""
from __future__ import annotations

import json
from pathlib import Path

from .ffmpeg_utils import probe, run, toolchain

BROADCAST = {
    "broadcast60": {"fps": 60, "mbps": 20, "label": "البث الفائق 1080p60 CBR"},
    "broadcast30": {"fps": 30, "mbps": 14, "label": "البث القياسي 1080p30 CBR"},
}
W, H = 1080, 1920

DEBAND = "deband"
DENOISE = "hqdn3d=1.5:1.5:6:6"
SCALE_PAD = (f"scale={W}:{H}:force_original_aspect_ratio=decrease:flags=lanczos,"
             f"pad={W}:{H}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1")
CAS = "cas=0.6"
CAS_FALLBACK = "unsharp=5:5:0.8:3:3:0.0"  # FFmpeg builds older than 4.4 have no cas
AUDIO_FILTER = "aresample=async=1:first_pts=0"


def is_broadcast(s) -> bool:
    return bool(s) and getattr(s, "tiktok_mode", None) in BROADCAST


def enhancement_chain(v: dict, notes: list[str] | None = None, still: bool = False, fps: int = 60) -> str:
    """The full -vf for a broadcast export. still=True drops the frame-rate step (single preview frame)."""
    from .builder import SAFEPASS_TONEMAP, _zs_input, color_fix, is_hdr  # late import: builder imports us
    notes = notes if notes is not None else []
    chain: list[str] = []
    zs = toolchain.has_filter("zscale")
    if is_hdr(v) and zs and toolchain.has_filter("tonemap"):
        chain.append(SAFEPASS_TONEMAP.replace("zscale=t=linear", f"zscale={_zs_input(v, True)}:t=linear", 1))
        notes.append("HDR إلى BT.709 قبل سلسلة التحسين")
    elif zs and (fix := color_fix(v)):
        chain.append(fix)
        notes.append("ألوان المصدر تحوّلت إلى BT.709 قبل سلسلة التحسين")
    if not still:
        chain.append(f"fps={fps}")  # CFR at the source resolution: every later filter sees the final frame count
    if toolchain.has_filter("deband"):
        chain.append(DEBAND)
    chain.append(DENOISE)
    chain.append(SCALE_PAD)
    chain.append(CAS if toolchain.has_filter("cas") else CAS_FALLBACK)
    chain.append("format=yuv420p")
    notes.append("سلسلة التحسين: deband ثم hqdn3d ثم lanczos ثم cas=0.6 ثم yuv420p")
    return ",".join(chain)


def encoder_args(fps: int, mbps: int) -> list[str]:
    gop = str(fps * 2)
    return ["-c:v", "libx264", "-preset", "slow", "-profile:v", "high", "-level:v", "4.2",
            "-b:v", f"{mbps}M", "-minrate", f"{mbps}M", "-maxrate", f"{mbps}M", "-bufsize", f"{mbps * 2}M",
            "-x264-params", "nal-hrd=cbr:force-cfr=1",
            "-g", gop, "-keyint_min", str(fps), "-sc_threshold", "0",
            "-fps_mode", "cfr", "-r", str(fps), "-pix_fmt", "yuv420p",
            "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv"]


AUDIO_ARGS = ["-af", AUDIO_FILTER, "-c:a", "aac", "-b:a", "320k", "-ar", "44100", "-ac", "2"]


def build_command(src: str, out: str, info: dict, s) -> tuple[list[str], dict]:
    spec = BROADCAST[s.tiktok_mode]
    fps, mbps = spec["fps"], spec["mbps"]
    notes: list[str] = []
    vf = enhancement_chain(info.get("video") or {}, notes, fps=fps)
    cmd = [toolchain.ffmpeg, "-hide_banner", "-nostdin", "-y", "-loglevel", "error", "-progress", "pipe:1", "-nostats",
           "-i", src, "-map", "0:v:0", "-vf", vf, *encoder_args(fps, mbps)]
    cmd += ["-map", "0:a:0", *AUDIO_ARGS] if info.get("audio") else ["-an"]
    cmd += ["-map_metadata", "-1", "-max_muxing_queue_size", "2048", "-movflags", "+faststart", out]
    head = f"{spec['label']}: 1080x1920 · {fps}fps CFR · H.264 High@4.2 · CBR {mbps} Mbps · AAC 320k/44.1kHz"
    return cmd, {"encoder": "libx264", "gpu": False, "out_fps": float(fps), "notes": [head, *notes]}


# ------------------------------------------------------------------ verification
def _moov_first(path: Path) -> bool | None:
    """True when the moov atom comes before mdat (+faststart), read from the top-level box headers."""
    try:
        with open(path, "rb") as f:
            size_total = path.stat().st_size
            pos = 0
            while pos + 8 <= size_total:
                f.seek(pos)
                hdr = f.read(16)
                size = int.from_bytes(hdr[:4], "big")
                kind = hdr[4:8]
                if size == 1:
                    size = int.from_bytes(hdr[8:16], "big")
                elif size == 0:
                    size = size_total - pos
                if kind == b"moov":
                    return True
                if kind == b"mdat":
                    return False
                if size < 8:
                    return None
                pos += size
    except OSError:
        return None
    return None


def _raw_streams(path: Path) -> dict:
    if not toolchain.ffprobe:
        return {}
    r = run([toolchain.ffprobe, "-v", "error", "-count_packets", "-print_format", "json",
             "-show_streams", "-show_format", str(path)], timeout=120)
    if r.returncode != 0:
        return {}
    try:
        return json.loads(r.stdout or "{}")
    except json.JSONDecodeError:
        return {}


def _decode_errors(path: Path, seconds: float = 4.0) -> str:
    """Decode the first seconds fully: any error from the decoder means a broken stream."""
    r = run([toolchain.ffmpeg, "-v", "error", "-nostdin", "-t", f"{seconds}", "-i", str(path),
             "-f", "null", "-"], timeout=120)
    return (r.stderr or "").strip() if r.returncode == 0 else (r.stderr or "decode failed").strip()


def verify(path: str | Path, mode: str) -> dict:
    """Read the export back with ffprobe and check it against the preset. Returns
    {"ok": bool, "label": str, "checks": [{"name", "expected", "actual", "ok"}]}, the format of app/verify.py,
    so the job card renders both the same way."""
    path = Path(path)
    spec = BROADCAST[mode]
    fps, mbps = spec["fps"], spec["mbps"]
    data = _raw_streams(path)
    info = probe(path) or {}
    streams = data.get("streams", [])
    v = next((x for x in streams if x.get("codec_type") == "video"), {}) or {}
    a = next((x for x in streams if x.get("codec_type") == "audio"), None)
    checks: list[dict] = []

    def add(name: str, ok: bool, value, want) -> None:
        checks.append({"name": name, "ok": bool(ok), "actual": str(value), "expected": str(want)})

    add("الترميز", v.get("codec_name") == "h264" and v.get("profile") == "High" and v.get("level") == 42,
        f"{v.get('codec_name')} {v.get('profile')}@{(v.get('level') or 0) / 10:g}", "h264 High@4.2")
    add("الأبعاد", (v.get("width"), v.get("height")) == (W, H), f"{v.get('width')}x{v.get('height')}", f"{W}x{H}")
    rv, av = (info.get("video") or {}).get("tbr"), (info.get("video") or {}).get("fps")
    add("معدل الإطارات CFR", bool(av) and abs(av - fps) < 0.01 and abs((rv or 0) - fps) < 0.01,
        f"{av} / {rv}", f"{fps} ثابت")
    add("صيغة البكسل", v.get("pix_fmt") == "yuv420p", v.get("pix_fmt"), "yuv420p")
    col = (v.get("color_space"), v.get("color_primaries"), v.get("color_transfer"))
    add("مساحة الألوان", col == ("bt709",) * 3 and v.get("color_range") == "tv",
        f"{'/'.join(str(c) for c in col)} {v.get('color_range')}", "bt709 tv")
    dur = float(v.get("duration") or data.get("format", {}).get("duration") or 0)  # video's own length
    pkts = int(v.get("nb_read_packets") or 0)
    expect = dur * fps
    add("اكتمال الإطارات", expect > 0 and abs(pkts - expect) <= max(2, expect * 0.01), pkts, f"~{round(expect)}")
    vbr = int(v.get("bit_rate") or 0)
    # CBR holds the rate over the VBV window: a whole file may differ from the target by at most one buffer
    # (bufsize = 2 s of data), which on a short clip is a large share, so the tolerance grows as clips shrink.
    tol = max(0.10, (2 * mbps * 1e6 / dur) / (mbps * 1e6) if dur else 1.0)
    tol = min(tol, 0.5)
    add("معدل البت CBR", vbr and abs(vbr - mbps * 1e6) <= mbps * 1e6 * tol, f"{vbr / 1e6:.2f} Mbps",
        f"{mbps} Mbps ±{round(tol * 100)}%")
    if a is not None:
        add("الصوت", a.get("codec_name") == "aac" and int(a.get("sample_rate") or 0) == 44100,
            f"{a.get('codec_name')} {a.get('sample_rate')}Hz {int(a.get('bit_rate') or 0) // 1000}k",
            "aac 44100Hz (هدف 320k)")
    add("faststart", _moov_first(path) is True, "moov أولاً" if _moov_first(path) else "moov بعد mdat", "moov أولاً")
    errs = _decode_errors(path)
    add("سلامة التدفق", not errs, errs[:160] or "بلا أخطاء فك", "بلا أخطاء فك")
    return {"ok": all(c["ok"] for c in checks), "label": spec["label"], "checks": checks}
