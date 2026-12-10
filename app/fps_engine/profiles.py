"""Export profiles: 60 / 120 fps, H.264 / H.265, CPU (libx264 / libx265) or NVENC (RTX).

Bitrates are generous on purpose: a platform re-encodes the upload, and a cleaner input
(fewer blocks, no smeared detail in fast camera turns) gives its encoder less noise to waste
bits on. The caps keep files within normal upload limits.
"""
from __future__ import annotations

from dataclasses import dataclass
from fractions import Fraction

from ..ffmpeg_utils import toolchain

CODECS = ("h264", "hevc")
QUALITIES = ("max", "balanced")


@dataclass(frozen=True)
class Profile:
    id: str
    fps: int
    width: int = 1080
    height: int = 1920
    label: str = ""


PROFILES: dict[str, Profile] = {
    "1080p60": Profile("1080p60", 60, label="1080×1920 · 60 fps"),
    "1080p120": Profile("1080p120", 120, label="1080×1920 · 120 fps"),
}


def _rates(codec: str, fps: float, quality: str) -> dict:
    """Quality target (CRF / CQ) and VBV cap in Mbit/s for a 1080x1920 output."""
    hi = fps > 75
    if codec == "h264":
        rc = {"crf": 16, "cq": 18, "avg": 28 if hi else 20, "max": 50 if hi else 35}
    else:  # HEVC needs roughly 30% fewer bits for the same picture
        rc = {"crf": 18, "cq": 20, "avg": 20 if hi else 14, "max": 36 if hi else 25}
    if quality == "balanced":
        rc = {**rc, "crf": rc["crf"] + 3, "cq": rc["cq"] + 3, "avg": rc["avg"] * 0.6, "max": rc["max"] * 0.6}
    return rc


def h264_level(width: int, height: int, fps: float) -> str:
    """Lowest H.264 level whose macroblock rate fits (4.2 for 1080p60, 5.1 for 1080p120)."""
    mbps = ((width + 15) // 16) * ((height + 15) // 16) * fps
    for level, limit in (("4.1", 245760), ("4.2", 522240), ("5.1", 983040), ("5.2", 2073600), ("6.1", 8355840)):
        if mbps <= limit:
            return level
    return "6.2"


def pick_encoder(codec: str, encoder: str) -> tuple[str, bool]:
    """(ffmpeg encoder name, is_gpu). encoder: auto | gpu | cpu. "gpu" falls back to CPU if NVENC is unusable."""
    nv = {"h264": "h264_nvenc", "hevc": "hevc_nvenc"}[codec]
    sw = {"h264": "libx264", "hevc": "libx265"}[codec]
    if encoder in ("auto", "gpu") and toolchain.nvenc_ok(codec):
        return nv, True
    return sw, False


def encoder_args(codec: str, name: str, rate: Fraction, width: int, height: int, quality: str = "max",
                 crf: int | None = None, bitrate_mbps: float | None = None, rc_mode: str = "vbr",
                 maxrate_mbps: float | None = None, bufsize_mbps: float | None = None,
                 gop: int | None = None, bframes: int | None = None) -> list[str]:
    """Encoder arguments. crf / bitrate_mbps (Studio mode) replace the profile's quality target or switch
    to an average bitrate (VBR, cap 1.5x, buffer 2x)."""
    fps = float(rate)
    rc = _rates(codec, fps, quality)
    if crf is not None:
        rc = {**rc, "crf": crf, "cq": crf}
    if bitrate_mbps:
        rc = {**rc, "avg": bitrate_mbps, "max": round(bitrate_mbps * 1.5, 2)}
    if bitrate_mbps and maxrate_mbps:
        rc = {**rc, "max": max(maxrate_mbps, bitrate_mbps)}
    cbr = rc_mode == "cbr" and bool(bitrate_mbps)
    gop = gop or max(1, round(fps * 2))   # a keyframe every 2 s
    avg, mx = f"{rc['avg']:g}M", f"{rc['max']:g}M"
    buf = f"{bufsize_mbps:g}M" if bufsize_mbps else f"{rc['max'] * 2:g}M"
    if name == "libx264":
        target = ["-b:v", avg] if bitrate_mbps else ["-crf", str(rc["crf"])]
        return ["-c:v", "libx264", "-preset", "slow" if quality == "max" else "medium",
                *target, "-maxrate", mx, "-bufsize", buf,
                "-profile:v", "high", "-level:v", h264_level(width, height, fps),
                "-g", str(gop), "-keyint_min", str(max(1, round(fps / 2))), "-bf", str(3 if bframes is None else bframes),
                *(["-nal-hrd", "cbr"] if cbr else []),
                # aq-mode 3 keeps dark areas (common in games) from banding; light deblock keeps HUD text sharp
                "-x264-params", "aq-mode=3:aq-strength=0.8:deblock=-1,-1"]
    if name == "libx265":
        target = f"bitrate={int(rc['avg'] * 1000)}" if bitrate_mbps else f"crf={rc['crf']}"
        params = (f"{target}:vbv-maxrate={int(rc['max'] * 1000)}:vbv-bufsize={int(rc['max'] * 2000)}:"
                  f"keyint={gop}:min-keyint={max(1, round(fps / 2))}:aq-mode=3:bframes=4:log-level=error:"
                  "colorprim=bt709:transfer=bt709:colormatrix=bt709:range=limited")
        return ["-c:v", "libx265", "-preset", "slow" if quality == "max" else "medium",
                "-profile:v", "main", "-x265-params", params, "-tag:v", "hvc1"]
    if name in ("h264_nvenc", "hevc_nvenc"):
        args = ["-c:v", name, "-preset", "p7" if quality == "max" else "p5", "-tune", "hq",
                "-rc", "cbr" if cbr else "vbr", *([] if bitrate_mbps else ["-cq", str(rc["cq"])]),
                "-b:v", avg, "-maxrate", mx, "-bufsize", buf,
                "-multipass", "fullres", "-rc-lookahead", "32", "-spatial_aq", "1", "-temporal_aq", "1",
                "-aq-strength", "8", "-bf", str(3 if bframes is None else bframes), "-b_ref_mode", "middle", "-g", str(gop)]
        if name == "h264_nvenc":
            args += ["-profile:v", "high", "-level:v", h264_level(width, height, fps)]
        else:
            args += ["-profile:v", "main", "-tag:v", "hvc1"]
        return args
    raise ValueError(f"unsupported encoder {name}")


# colour tags written on every output: BT.709, limited range (what phones and browsers expect)
COLOR_ARGS = ["-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv"]
