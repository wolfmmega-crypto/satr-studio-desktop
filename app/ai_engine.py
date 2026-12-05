"""Prism and Silk for the Windows app: Real-ESRGAN (upscale) and RIFE 4.26 (real in-between frames).

Both run on the graphics card through Vulkan (ncnn builds: Real-ESRGAN by xinntao, BSD-3; rife-ncnn-vulkan
by nihui, MIT, built from the TNTwise fork for the 4.26 models). They are not inside the exe: the first time, the app downloads satr-ai-windows.zip from
this app's own GitHub release and checks its sha256 against the digest GitHub publishes.

Pipeline: source -> JPEG frames (HDR tone-map + denoise here) -> Real-ESRGAN -> RIFE -> frames dir.
The normal encoder then reads the frames dir (see builder.build_command(frames=...))."""
from __future__ import annotations

import hashlib
import json
import os
import shutil
import subprocess
import sys
import threading
import time
import urllib.request
import zipfile
from pathlib import Path

from .config import user_data_dir
from .ffmpeg_utils import CREATE_NO_WINDOW, toolchain
from .license import APP_VERSION

REPO = "wolfmmega-crypto/satr-studio-desktop"
ASSET = "satr-ai-windows.zip"
UA = {"User-Agent": f"SatrStudioDesktop/{APP_VERSION}", "Accept": "application/vnd.github+json"}
EXE = ".exe" if sys.platform.startswith("win") else ""
AI_DIR = Path(os.environ.get("SATR_AI_DIR") or user_data_dir() / "ai")
ESRGAN = AI_DIR / f"realesrgan-ncnn-vulkan{EXE}"
RIFE = AI_DIR / f"rife-ncnn-vulkan{EXE}"
SILK_MODELS = {"silk": AI_DIR / "rife-v4.26", "ultra": AI_DIR / "rife-v4.26-large"}
MODELS = {"fast": ("realesr-animevideov3", 2), "quality": ("realesrgan-x4plus", 4)}

state = {"status": "idle", "progress": 0, "error": ""}


def installed() -> bool:
    return ESRGAN.is_file() and RIFE.is_file() and all((m / "flownet.bin").is_file() for m in SILK_MODELS.values()) \
        and (AI_DIR / "models" / "realesrgan-x4plus.bin").is_file()


def status() -> dict:
    return {"installed": installed(), **state}


def _install() -> None:
    try:
        state.update(status="downloading", progress=0, error="")
        req = urllib.request.Request(f"https://api.github.com/repos/{REPO}/releases/latest", headers=UA)
        with urllib.request.urlopen(req, timeout=15) as r:
            rel = json.load(r)
        asset = next((a for a in rel.get("assets", []) if a.get("name") == ASSET), None)
        if not asset:
            raise RuntimeError("محركات بريزم وسِلك غير موجودة في آخر نسخة")
        url = asset["browser_download_url"]
        if not url.startswith(f"https://github.com/{REPO}/releases/download/"):
            raise RuntimeError("رابط غير متوقع")
        want = (asset.get("digest") or "").removeprefix("sha256:").lower()
        tmp = AI_DIR.with_name("ai-download.zip")
        h = hashlib.sha256()
        with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=60) as r, open(tmp, "wb") as f:
            total = int(r.headers.get("Content-Length") or 0)
            done = 0
            while chunk := r.read(1 << 16):
                f.write(chunk)
                h.update(chunk)
                done += len(chunk)
                if total:
                    state["progress"] = int(done * 95 / total)
        if not want or h.hexdigest() != want:
            tmp.unlink(missing_ok=True)
            raise RuntimeError("الملف اللي نزل ما يطابق النسخة الرسمية، ما ركّبته")
        state.update(status="installing", progress=96)
        new = AI_DIR.with_name("ai-new")
        shutil.rmtree(new, ignore_errors=True)
        with zipfile.ZipFile(tmp) as z:
            for m in z.namelist():  # no absolute paths or ".." in the archive
                if m.startswith(("/", "\\")) or ".." in Path(m).parts:
                    raise RuntimeError("ملف غير صالح")
            z.extractall(new)
        tmp.unlink(missing_ok=True)
        shutil.rmtree(AI_DIR, ignore_errors=True)
        new.rename(AI_DIR)
        state.update(status="done", progress=100)
    except Exception as e:  # noqa: BLE001 - shown to the user
        state.update(status="error", error=str(e))


def install() -> dict:
    if state["status"] in ("downloading", "installing"):
        return status()
    threading.Thread(target=_install, daemon=True).start()
    return {"started": True}


# ------------------------------------------------------------------ processing
def _count(d: Path) -> int:
    try:
        return sum(1 for _ in d.iterdir())
    except OSError:
        return 0


def _run(cmd: list[str], job: dict, procs: dict, watch: Path | None = None, total: int = 0,
         lo: float = 0, hi: float = 0, emit=None) -> None:
    proc = subprocess.Popen(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, stdin=subprocess.DEVNULL,
                            creationflags=CREATE_NO_WINDOW)
    procs[job["id"]] = proc
    err: list[bytes] = []
    t = threading.Thread(target=lambda: err.extend(proc.stderr.readlines()), daemon=True)  # type: ignore[union-attr]
    t.start()
    while proc.poll() is None:
        if job["status"] == "canceled":
            proc.terminate()
            break
        if watch is not None and total:
            job["progress"] = round(lo + (hi - lo) * min(1.0, _count(watch) / total), 1)
            job["elapsed"] = round(time.time() - job["started"], 1)
            if emit:
                emit(job)
        time.sleep(0.5)
    t.join(timeout=2)
    procs.pop(job["id"], None)
    if job["status"] == "canceled":
        raise InterruptedError
    if proc.returncode != 0:
        tail = b"".join(err[-6:]).decode("utf-8", "replace").strip()
        raise RuntimeError(f"{Path(cmd[0]).name} فشل: {tail[-400:]}")


def prepare(job: dict, s, work: Path, procs: dict, emit) -> dict:
    """Make the AI frames for one job. Returns {pattern, fps, width, height, notes}."""
    info = job["src_info"]
    v = info["video"]
    src_fps = float(v.get("fps") or 30)
    dur = float(info.get("duration") or 0)
    shutil.rmtree(work, ignore_errors=True)
    raw, up, mid = work / "raw", work / "up", work / "rife"
    for d in (raw, up, mid):
        d.mkdir(parents=True, exist_ok=True)
    notes: list[str] = []
    total = max(1, int(round(dur * src_fps)))

    # 1) frames (tone-map + denoise once, here)
    vf = [f"fps={src_fps:g}"]
    if v.get("hdr") and s.hdr_tonemap and toolchain.has_filter("zscale"):
        vf.append("zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=hable:desat=0,"
                  "zscale=t=bt709:m=bt709:r=tv,format=yuv420p")
    from .builder import denoise_filter
    dn = denoise_filter(s)
    if dn:
        vf.append(dn)
    w, h = int(v["width"]), int(v["height"])
    model = MODELS.get(s.ai_upscale)
    short = min(w, h)
    if model and model[1] == 4 and short > 540:  # x4 model: shrink first so the result is about 2x 1080p
        k = 540 / short
        w, h = int(w * k) // 2 * 2, int(h * k) // 2 * 2
        vf.append(f"scale={w}:{h}:flags=lanczos")
    job["stage"] = "استخراج الفريمات"
    _run([toolchain.ffmpeg, "-hide_banner", "-nostdin", "-y", "-loglevel", "error", "-i", job["src_path"],
          "-vf", ",".join(vf), "-q:v", "2", "-an", str(raw / "%08d.jpg")], job, procs, raw, total, 0, 10, emit)
    frames = _count(raw) or total
    cur = raw

    # 2) Real-ESRGAN
    if model and min(v["width"], v["height"]) < 2160:
        job["stage"] = "💎 بريزم يعيد بناء التفاصيل"
        name, scale = model
        _run([str(ESRGAN), "-i", str(raw), "-o", str(up), "-n", name, "-s", str(scale),
              "-m", str(AI_DIR / "models"), "-f", "jpg"], job, procs, up, frames, 10, 60 if s.silk != "off" else 90, emit)
        shutil.rmtree(raw, ignore_errors=True)
        w, h = w * scale, h * scale
        cur = up
        notes.append(f"💎 {'بريزم' if scale == 2 else 'بريزم ألترا'} ×{scale}")

    # 3) RIFE
    fps = src_fps
    if s.silk != "off":
        job["stage"] = "🪶 سِلك يولّد الفريمات"
        _run([str(RIFE), "-i", str(cur), "-o", str(mid), "-m", str(SILK_MODELS[s.silk]), "-f", "jpg"],
             job, procs, mid, frames * 2, 60 if model else 10, 90, emit)
        shutil.rmtree(cur, ignore_errors=True)
        cur, fps = mid, src_fps * 2
        notes.append(f"🪶 {'سِلك ألترا' if s.silk == 'ultra' else 'سِلك'} {src_fps:g} → {fps:g} فريم")
    job["stage"] = "الترميز"
    return {"pattern": str(cur / "%08d.jpg"), "fps": fps, "width": w, "height": h, "notes": notes}
