"""FFmpeg / FFprobe discovery, hardware capability detection and media probing."""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import threading
from fractions import Fraction
from pathlib import Path

if getattr(sys, "frozen", False):
    # PyInstaller: bundled files live in _MEIPASS, user data next to the .exe
    BASE_DIR = Path(sys.executable).resolve().parent
    RES_DIR = Path(getattr(sys, "_MEIPASS", BASE_DIR))
else:
    BASE_DIR = RES_DIR = Path(__file__).resolve().parent.parent
IS_WINDOWS = os.name == "nt"
# Prevent black console windows popping up for every ffmpeg call on Windows
CREATE_NO_WINDOW = 0x08000000 if IS_WINDOWS else 0


def find_binary(name: str) -> str | None:
    """Look for ffmpeg/ffprobe: ./bin, ./ffmpeg/bin, <NAME>_PATH env var, then PATH."""
    exe = name + (".exe" if IS_WINDOWS else "")
    for candidate in (BASE_DIR / "bin" / exe, RES_DIR / "bin" / exe, BASE_DIR / "ffmpeg" / "bin" / exe):
        if candidate.is_file():
            return str(candidate)
    env = os.environ.get(f"{name.upper()}_PATH")
    if env and Path(env).is_file():
        return env
    return shutil.which(name)


def run(cmd: list[str], timeout: int = 30) -> subprocess.CompletedProcess:
    return subprocess.run(
        cmd,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=timeout,
        stdin=subprocess.DEVNULL,
        creationflags=CREATE_NO_WINDOW,
    )


class Toolchain:
    """Holds everything we know about the local FFmpeg build and GPU."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self.info: dict = {"ok": False, "detected": False}

    # convenience accessors -------------------------------------------------
    @property
    def ok(self) -> bool:
        if not self.info.get("detected"):
            self.detect()  # waits for the start-up check if it is still running
        return bool(self.info.get("ok"))

    # start-up cache: the GPU test encodes take seconds, so they run once per FFmpeg build, not every launch
    @staticmethod
    def _cache_file() -> Path:
        root = Path(os.environ.get("APPDATA") or Path.home() / ".config")
        return Path(os.environ.get("SATR_DATA_DIR") or root / "SatrStudio") / "toolchain.json"

    @staticmethod
    def _signature(path: str | None) -> str:
        try:
            st = Path(path).stat()  # type: ignore[arg-type]
            return f"{path}|{st.st_size}|{int(st.st_mtime)}"
        except (OSError, TypeError):
            return ""

    def load_cached(self) -> bool:
        try:
            data = json.loads(self._cache_file().read_text(encoding="utf-8"))
            if data.get("ok") and data.get("cache_v") == 3 and data.get("sig") and data["sig"] == self._signature(find_binary("ffmpeg")) \
                    and Path(data.get("ffprobe") or "").is_file():
                self.info = data
                return True
        except (OSError, ValueError, TypeError):
            pass
        return False

    @property
    def ffmpeg(self) -> str | None:
        return self.info.get("ffmpeg")

    @property
    def ffprobe(self) -> str | None:
        return self.info.get("ffprobe")

    def has_encoder(self, name: str) -> bool:
        return name in self.info.get("encoders", [])

    def nvenc_ok(self, codec: str) -> bool:
        return bool(self.info.get("nvenc", {}).get(codec))

    def has_filter(self, name: str) -> bool:
        return name in self.info.get("filters", [])

    # detection ---------------------------------------------------------------
    def detect(self, force: bool = False) -> dict:
        with self._lock:
            if not force and (self.info.get("detected") or self.load_cached()):
                return self.info
            info: dict = {
                "ok": False,
                "detected": True,
                "ffmpeg": find_binary("ffmpeg"),
                "ffprobe": find_binary("ffprobe"),
                "version": None,
                "encoders": [],
                "filters": [],
                "nvenc": {"h264": False, "hevc": False, "av1": False},
                "gpu": None,
                "error": None,
            }
            if not info["ffmpeg"] or not info["ffprobe"]:
                missing = [n for n in ("ffmpeg", "ffprobe") if not info[n]]
                info["error"] = f"Not found: {', '.join(missing)}"
                self.info = info
                return info
            try:
                ver = run([info["ffmpeg"], "-hide_banner", "-version"]).stdout.splitlines()
                info["version"] = ver[0].replace("ffmpeg version ", "").split(" Copyright")[0] if ver else "?"

                enc_out = run([info["ffmpeg"], "-hide_banner", "-encoders"]).stdout
                wanted = ("h264_nvenc", "hevc_nvenc", "av1_nvenc", "libx264", "libx265", "libsvtav1", "libaom-av1", "aac")
                info["encoders"] = [w for w in wanted if f" {w} " in enc_out]

                flt_out = run([info["ffmpeg"], "-hide_banner", "-filters"]).stdout
                wanted_f = ("minterpolate", "zscale", "tonemap", "gblur", "loudnorm", "unsharp", "hqdn3d", "cas", "deband")
                info["filters"] = [f for f in wanted_f if f" {f} " in flt_out]

                # NVENC compiled in != NVENC usable. Do a real 1-frame test encode.
                # av1_nvenc only works on RTX 40-series (Ada) and newer, so this test matters most for AV1
                for codec, enc in (("h264", "h264_nvenc"), ("hevc", "hevc_nvenc"), ("av1", "av1_nvenc")):
                    if enc in info["encoders"]:
                        test = run(
                            [info["ffmpeg"], "-hide_banner", "-loglevel", "error", "-f", "lavfi",
                             "-i", "color=c=black:s=640x360:r=30", "-frames:v", "5",
                             "-pix_fmt", "yuv420p", "-c:v", enc, "-f", "null", "-"],
                            timeout=25,
                        )
                        info["nvenc"][codec] = test.returncode == 0

                smi = shutil.which("nvidia-smi")
                if smi:
                    try:
                        r = run([smi, "--query-gpu=name,driver_version", "--format=csv,noheader"], timeout=10)
                        if r.returncode == 0 and r.stdout.strip():
                            info["gpu"] = r.stdout.strip().splitlines()[0]
                    except Exception:
                        pass
                info["ok"] = True
                info["sig"] = self._signature(info["ffmpeg"])
                info["cache_v"] = 3
                try:
                    f = self._cache_file()
                    f.parent.mkdir(parents=True, exist_ok=True)
                    f.write_text(json.dumps(info), encoding="utf-8")
                except OSError:
                    pass
            except Exception as exc:  # pragma: no cover - defensive
                info["error"] = f"FFmpeg check failed: {exc}"
            self.info = info
            return info


toolchain = Toolchain()


# ---------------------------------------------------------------------------
# ffprobe
# ---------------------------------------------------------------------------
def _fps(value: str | None) -> float:
    try:
        if not value or value in ("0/0", "N/A"):
            return 0.0
        return float(Fraction(value))
    except (ValueError, ZeroDivisionError):
        return 0.0


def _int(value) -> int | None:
    try:
        return int(float(value))
    except (TypeError, ValueError):
        return None


def probe(path: str | Path) -> dict | None:
    if not toolchain.ffprobe:
        return None
    r = run([toolchain.ffprobe, "-v", "error", "-print_format", "json",
             "-show_format", "-show_streams", str(path)], timeout=60)
    if r.returncode != 0:
        return None
    try:
        data = json.loads(r.stdout or "{}")
    except json.JSONDecodeError:
        return None

    fmt = data.get("format", {})
    streams = data.get("streams", [])
    v = next((s for s in streams if s.get("codec_type") == "video"
              and not s.get("disposition", {}).get("attached_pic")), None)
    a = next((s for s in streams if s.get("codec_type") == "audio"), None)

    duration = float(fmt.get("duration") or (v or {}).get("duration") or 0)
    size = _int(fmt.get("size")) or (Path(path).stat().st_size if Path(path).exists() else 0)
    result: dict = {
        "duration": duration,
        "size": size,
        "container": fmt.get("format_name"),
        "total_bitrate": _int(fmt.get("bit_rate")),
        "video": None,
        "audio": None,
    }

    if v:
        rotation = 0
        for sd in v.get("side_data_list", []) or []:
            if "rotation" in sd:
                rotation = _int(sd["rotation"]) or 0
        rotation = rotation or _int(v.get("tags", {}).get("rotate")) or 0
        w, h = v.get("width") or 0, v.get("height") or 0
        if abs(rotation) % 180 == 90:  # ffmpeg auto-rotates, so the *display* size is swapped
            w, h = h, w
        fps = _fps(v.get("avg_frame_rate")) or _fps(v.get("r_frame_rate"))
        vbr = _int(v.get("bit_rate"))
        if not vbr and result["total_bitrate"]:
            vbr = result["total_bitrate"] - (_int((a or {}).get("bit_rate")) or 0)
        transfer = v.get("color_transfer") or ""
        result["video"] = {
            "codec": v.get("codec_name"),
            "profile": v.get("profile"),
            "level": v.get("level"),
            "width": w,
            "height": h,
            "rotation": rotation,
            "fps": round(fps, 3),
            "fps_raw": v.get("avg_frame_rate") or v.get("r_frame_rate"),
            "tbr": round(_fps(v.get("r_frame_rate")) or fps, 3),
            "bitrate": vbr,
            "pix_fmt": v.get("pix_fmt"),
            "color_space": v.get("color_space"),
            "color_transfer": transfer,
            "color_primaries": v.get("color_primaries"),
            "color_range": v.get("color_range"),
            "hdr": transfer in ("smpte2084", "arib-std-b67"),
            "bit_depth": _int(v.get("bits_per_raw_sample")),
        }
    if a:
        result["audio"] = {
            "codec": a.get("codec_name"),
            "sample_rate": _int(a.get("sample_rate")),
            "channels": a.get("channels"),
            "bitrate": _int(a.get("bit_rate")),
        }
    return result
