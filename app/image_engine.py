"""Image mode: the same enhancement as video (Prism upscale, denoise, smart sharpen, colour looks, LUT) for photos.

Unlike video, a photo keeps its own shape (no 9:16 crop). Prism makes it 2x (Prism) or 4x (Prism Ultra) bigger,
capped at 8192 px on the long side, with the Real-ESRGAN x4plus photo model. Then one FFmpeg pass applies the filters.
"""
from __future__ import annotations

import shutil
from pathlib import Path

from .builder import look_filters
from .ffmpeg_utils import toolchain

IMG_EXT = {".png", ".jpg", ".jpeg", ".webp", ".bmp", ".tif", ".tiff"}
MAX_SIDE = 8192


def is_image(name: str | Path) -> bool:
    return Path(str(name)).suffix.lower() in IMG_EXT


def out_ext(src: str | Path) -> str:
    """JPEG stays JPEG (small, for sharing); everything else becomes lossless PNG."""
    return ".jpg" if Path(str(src)).suffix.lower() in (".jpg", ".jpeg") else ".png"


def _denoise(s) -> str:
    from .builder import DENOISE_STEPS

    lvl = s.denoise_level if s.denoise_level is not None else DENOISE_STEPS.get(s.denoise, 0)
    if lvl <= 0:
        return ""
    k = lvl / 100  # spatial only: a photo has no neighbouring frames
    return f"hqdn3d={0.6 + 6.5 * k:.2f}:{0.5 + 5.5 * k:.2f}:0:0"


def filters(s, target: tuple[int, int] | None, plain: bool = False, notes: list[str] | None = None) -> str:
    notes = notes if notes is not None else []
    vf: list[str] = []
    if not plain:
        dn = _denoise(s)
        if dn:
            vf.append(dn)
            notes.append("إزالة تشويش للصورة")
        vf += look_filters(s, notes)
    if target:
        vf.append(f"scale={target[0]}:{target[1]}:flags=lanczos")
    vf.append(f"scale=w='min(iw,{MAX_SIDE})':h='min(ih,{MAX_SIDE})':force_original_aspect_ratio=decrease")
    return ",".join(vf)


def target_size(w: int, h: int, s) -> tuple[int, int] | None:
    factor = {"fast": 2, "quality": 4}.get(s.ai_upscale, 1)
    if factor == 1:
        return None
    k = min(factor, MAX_SIDE / max(w, h))
    return max(2, int(w * k) // 2 * 2), max(2, int(h * k) // 2 * 2)


def encode_args(ext: str) -> list[str]:
    return ["-q:v", "2", "-pix_fmt", "yuvj444p"] if ext == ".jpg" else ["-pix_fmt", "rgb24"]


def preview_command(src: str, s, original: bool) -> list[str]:
    """Quick before/after preview (Prism itself is skipped here: it runs in the real export)."""
    vf = filters(s, None, plain=original) + ",scale=w='min(iw,1600)':h='min(ih,1600)':force_original_aspect_ratio=decrease"
    return [toolchain.ffmpeg, "-hide_banner", "-nostdin", "-loglevel", "error", "-i", src, "-vf", vf,
            "-frames:v", "1", "-f", "image2pipe", "-c:v", "mjpeg", "-q:v", "3", "pipe:1"]


def process(job: dict, s, out: Path, work: Path, procs: dict, emit) -> list[str]:
    """Enhance one photo into out. Returns notes. Raises on failure, InterruptedError on cancel."""
    from . import ai_engine

    v = job["src_info"]["video"]
    w, h = int(v["width"]), int(v["height"])
    src = job["src_path"]
    notes: list[str] = []
    shutil.rmtree(work, ignore_errors=True)
    work.mkdir(parents=True, exist_ok=True)
    target = target_size(w, h, s)
    if target:
        if not ai_engine.installed():
            job["stage"] = "⬇️ تنزيل محركات بريزم (مرة وحدة)…"
            emit(job)
            ai_engine._install()
            if not ai_engine.installed():
                raise RuntimeError(ai_engine.state.get("error") or "ما قدرت أنزّل محركات بريزم")
        # x4plus is the photo model; shrink very big photos first so the GPU pass stays quick
        cap = 1024 if s.ai_upscale == "fast" else 1536
        inp = src
        if min(w, h) > cap or not src.lower().endswith((".png", ".jpg", ".jpeg", ".webp")):
            k = min(1.0, cap / min(w, h))
            inp = str(work / "in.png")
            ai_engine._run([toolchain.ffmpeg, "-hide_banner", "-nostdin", "-y", "-loglevel", "error", "-i", src,
                            "-vf", f"scale={max(2, int(w * k))}:{max(2, int(h * k))}:flags=lanczos",
                            "-frames:v", "1", inp], job, procs)
        job["stage"] = "💎 بريزم يعيد بناء التفاصيل"
        job["progress"] = 15.0
        emit(job)
        up = work / "up.png"
        ai_engine._run([str(ai_engine.ESRGAN), "-i", inp, "-o", str(up), "-n", "realesrgan-x4plus", "-s", "4",
                        "-m", str(ai_engine.AI_DIR / "models"), "-f", "png"], job, procs)
        src = str(up)
        notes.append(f"💎 {'بريزم ألترا ×4' if s.ai_upscale == 'quality' else 'بريزم ×2'}: {w}x{h} → {target[0]}x{target[1]}")
    job["stage"] = "🎨 تحسين الصورة"
    job["progress"] = 80.0
    emit(job)
    ext = out.suffix.lower()
    vf = filters(s, target, notes=notes)
    ai_engine._run([toolchain.ffmpeg, "-hide_banner", "-nostdin", "-y", "-loglevel", "error", "-i", src,
                    "-vf", vf, "-frames:v", "1", *encode_args(ext), str(out)], job, procs)
    return notes
