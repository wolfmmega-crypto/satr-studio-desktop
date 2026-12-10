"""FastAPI application: REST API + SSE + static frontend."""
from __future__ import annotations

import asyncio
import threading
import json
import os
import re
import shutil
import subprocess
import sys
import uuid
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import Depends, FastAPI, File, HTTPException, Request, UploadFile
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import FileResponse, Response, StreamingResponse
from fastapi.responses import HTMLResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from . import builder
from .builder import build_preview_command
from .config import CONFIG
from .ffmpeg_utils import BASE_DIR, CREATE_NO_WINDOW, RES_DIR, probe, toolchain
from .jobs import JobManager
from .license import LicenseError, licenses
from .models import JobRequest, PostRequest, PreviewRequest
from .presets import PRESETS
from .tiktok import TikTokError, poster

def _default_workspace() -> Path:
    if getattr(sys, "frozen", False):  # the exe may sit in Downloads: keep videos in the user's Videos folder
        return Path.home() / "Videos" / "Satr Studio"
    return BASE_DIR / "workspace"


WORKSPACE = Path(os.environ.get("SATR_WORKSPACE") or _default_workspace())
UPLOAD_DIR = WORKSPACE / "uploads"
OUTPUT_DIR = WORKSPACE / "outputs"
LUT_DIR = WORKSPACE / "luts"
STATIC_DIR = RES_DIR / "static"
ALLOWED_EXT = {".mp4", ".mov", ".m4v", ".mkv", ".webm", ".avi", ".flv", ".wmv", ".mts", ".m2ts", ".ts", ".3gp"}
from .image_engine import IMG_EXT, is_image  # noqa: E402  image mode: photos go through the same tools

FILES: dict[str, dict] = {}
manager = JobManager(OUTPUT_DIR, workers=max(1, int(os.environ.get("SATR_WORKERS", "1"))))


@asynccontextmanager
async def lifespan(app: FastAPI):
    UPLOAD_DIR.mkdir(parents=True, exist_ok=True)
    OUTPUT_DIR.mkdir(parents=True, exist_ok=True)
    LUT_DIR.mkdir(parents=True, exist_ok=True)
    builder.LUT_DIR = LUT_DIR
    # instant start: use the cached FFmpeg/GPU check, or run it in the background while the window opens
    if not toolchain.load_cached():
        threading.Thread(target=toolchain.detect, daemon=True).start()
    loop = asyncio.get_running_loop()
    from . import updater

    updater.start_background()  # silent: downloads new versions in the background, installs on close
    manager.start(loop)
    poster.on_job_update = manager._emit
    poster.on_status = lambda st: broadcast({"type": "tiktok", "status": st})
    manager.on_done = lambda job: poster.enqueue_post(job) if job.get("auto_post") else None
    licenses.on_change = lambda st: broadcast({"type": "license", "license": st})
    licenses.start_background_checks()
    yield


app = FastAPI(title="Satr Studio", lifespan=lifespan, docs_url=None, redoc_url=None)

_LOCAL_HOSTS = {"127.0.0.1", "localhost"}


@app.middleware("http")
async def local_only(request: Request, call_next):
    """The engine listens on 127.0.0.1, but any web page open in the browser can still send requests to it.
    Refuse a Host that is not local (DNS rebinding) and any request a different site started."""
    host = (request.headers.get("host") or "").rsplit(":", 1)[0].strip("[]").lower()
    if host not in _LOCAL_HOSTS:
        return Response("forbidden host", status_code=403)
    origin = request.headers.get("origin")
    if origin:
        o = origin.split("://", 1)[-1].rsplit(":", 1)[0].lower()
        if o not in _LOCAL_HOSTS:
            return Response("forbidden origin", status_code=403)
    if request.headers.get("sec-fetch-site") == "cross-site":
        return Response("forbidden", status_code=403)
    return await call_next(request)


def broadcast(msg: dict) -> None:
    """Send a non-job message to every open SSE stream (callable from any thread)."""
    if not manager.loop:
        return

    def push() -> None:
        for q in list(manager.listeners):
            try:
                q.put_nowait(msg)
            except asyncio.QueueFull:
                pass

    manager.loop.call_soon_threadsafe(push)


def require_license() -> None:
    """Processing, preview and export only work with an active license."""
    if not licenses.is_active():
        raise HTTPException(402, "license_required")


def _public_file(f: dict) -> dict:
    return {k: f[k] for k in ("id", "name", "info")}


# --------------------------------------------------------------------- system
@app.get("/api/system")
async def system(refresh: bool = False):
    if refresh or not toolchain.info.get("detected"):
        await run_in_threadpool(toolchain.detect, refresh)
    info = dict(toolchain.info)
    info["output_dir"] = str(OUTPUT_DIR)
    info["platform"] = sys.platform
    return info


@app.get("/api/presets")
def presets():
    return PRESETS


# ---------------------------------------------------------------------- files
class AnalyzeRequest(BaseModel):
    file_id: str


@app.post("/api/analyze", dependencies=[Depends(require_license)])
async def analyze_clip(req: AnalyzeRequest):
    f = FILES.get(req.file_id)
    if not f:
        raise HTTPException(404, "File not found")
    from .autotune import analyze
    return await run_in_threadpool(analyze, f["path"], f["info"])


# ------------------------------------------------------------ SATR FPS Engine
class FpsAnalyzeRequest(BaseModel):
    file_id: str
    deep: bool = False  # also count distinct frames (decodes the whole clip)


class FpsLabRequest(BaseModel):
    job_id: str
    profiles: list[str] = Field(default_factory=lambda: ["sim60"])


@app.get("/api/fps/capabilities")
def fps_capabilities():
    from .fps_engine import lab
    from .fps_engine.metrics import has_vmaf
    from .fps_engine.pipeline import MODES, rife_available
    from .fps_engine.profiles import PROFILES
    return {"modes": MODES, "profiles": {k: v.label for k, v in PROFILES.items()},
            "nvenc": toolchain.info.get("nvenc"), "gpu": toolchain.info.get("gpu"),
            "rife": rife_available(), "vmaf": has_vmaf(),
            "lab_profiles": {k: v["label"] for k, v in lab.SIM_PROFILES.items()}}


@app.post("/api/fps/analyze", dependencies=[Depends(require_license)])
async def fps_analyze(req: FpsAnalyzeRequest):
    f = FILES.get(req.file_id)
    if not f:
        raise HTTPException(404, "File not found")
    from .fps_engine.timing import analyze_timing, effective_motion_fps

    def work() -> dict:
        t = analyze_timing(f["path"])
        if req.deep:
            t["effective"] = effective_motion_fps(f["path"], t.get("duration"))
        return t
    try:
        return await run_in_threadpool(work)
    except RuntimeError as e:
        raise HTTPException(400, str(e))


@app.post("/api/fps/lab", dependencies=[Depends(require_license)])
async def fps_lab(req: FpsLabRequest):
    """Simulated platform re-encode of a finished export and of its untouched source, scored against the source."""
    from .fps_engine import lab
    job = manager.get(req.job_id)
    if not job or job.get("status") != "done" or not job.get("output_path"):
        raise HTTPException(404, "Finished job not found")
    bad = []
    for p in req.profiles:
        try:
            lab.resolve_profile(p)
        except ValueError:
            bad.append(p)
    if bad or not req.profiles:
        raise HTTPException(400, f"Unknown lab profiles: {bad}")
    work = OUTPUT_DIR / "_lab" / req.job_id
    try:
        return await run_in_threadpool(lab.compare_candidates,
                                       {"satr": job["output_path"], "source": job["src_path"]},
                                       job["src_path"], work, tuple(req.profiles))
    except RuntimeError as e:
        raise HTTPException(500, str(e))
    finally:
        shutil.rmtree(work, ignore_errors=True)


class SatrDiagnoseRequest(BaseModel):
    file_id: str
    deep: bool = False


class SatrPreviewRequest(BaseModel):
    job_id: str
    slow: float = Field(1.0, ge=1.0, le=8.0)


@app.post("/api/satr/diagnose", dependencies=[Depends(require_license)])
async def satr_diagnose(req: SatrDiagnoseRequest):
    """Codec, fps, resolution, bitrate, HDR, audio and timestamps, plus why each SATR mode can or can't run."""
    f = FILES.get(req.file_id)
    if not f:
        raise HTTPException(404, "File not found")
    from .fps_engine.diagnose import diagnose
    try:
        rep = await run_in_threadpool(diagnose, f["path"], req.deep)
    except RuntimeError as e:
        raise HTTPException(400, str(e))
    rep.pop("_hdr_side", None)
    return rep


@app.post("/api/satr/preview", dependencies=[Depends(require_license)])
async def satr_preview(req: SatrPreviewRequest):
    """Render source | output side by side on one clock (optionally slowed down) for frame-accurate comparison."""
    job = manager.get(req.job_id)
    if not job or job.get("status") != "done" or not job.get("output_path") or job["src_info"].get("image"):
        raise HTTPException(404, "Finished video job not found")
    from .fps_engine.preview import side_by_side
    out = OUTPUT_DIR / "_preview" / f"{req.job_id}.mp4"
    out.parent.mkdir(parents=True, exist_ok=True)
    try:
        r = await run_in_threadpool(side_by_side, job["src_path"], job["output_path"], out, None, 720, req.slow,
                                    ("SOURCE", "SATR"), 30)
    except RuntimeError as e:
        raise HTTPException(500, str(e))
    r.pop("path", None)
    return {**r, "url": f"/api/satr/preview/{req.job_id}"}


@app.get("/api/satr/preview/{job_id}", dependencies=[Depends(require_license)])
def satr_preview_file(job_id: str):
    p = OUTPUT_DIR / "_preview" / f"{Path(job_id).name}.mp4"
    if not p.exists():
        raise HTTPException(404, "No preview")
    return FileResponse(p, media_type="video/mp4")


@app.get("/api/ai")
async def ai_status():
    from . import ai_engine
    return ai_engine.status()


@app.post("/api/ai/install", dependencies=[Depends(require_license)])
async def ai_install():
    from . import ai_engine
    return ai_engine.install()


@app.post("/api/inspect")
async def inspect(file: UploadFile = File(...)):
    """Read a video's specs for the file-check panel; the copy is deleted straight away."""
    if not await run_in_threadpool(lambda: toolchain.ok):
        raise HTTPException(503, "FFmpeg غير مثبت")
    ext = Path(file.filename or "v.mp4").suffix.lower()
    if ext not in ALLOWED_EXT:
        raise HTTPException(400, f"صيغة غير مدعومة: {ext or '?'}")
    tmp = UPLOAD_DIR / f"check-{uuid.uuid4().hex[:8]}{ext}"

    def save() -> None:
        with tmp.open("wb") as out:
            shutil.copyfileobj(file.file, out, 8 * 1024 * 1024)

    try:
        await run_in_threadpool(save)
        info = await run_in_threadpool(probe, tmp)
    finally:
        tmp.unlink(missing_ok=True)
    v = (info or {}).get("video")
    if not v:
        raise HTTPException(400, "الملف ما فيه فيديو")
    return {"width": v["width"], "height": v["height"], "fps": v["fps"], "tbr": v.get("tbr", 0),
            "codec": v["codec"], "bitrate": v.get("bitrate") or info.get("total_bitrate") or 0,
            "pix": v.get("pix_fmt") or "", "size": info.get("size", 0), "duration": info.get("duration", 0)}


@app.post("/api/lut", dependencies=[Depends(require_license)])
async def upload_lut(file: UploadFile = File(...)):
    name = Path(file.filename or "look.cube").name
    if Path(name).suffix.lower() != ".cube":
        raise HTTPException(400, "اختر ملف LUT بصيغة .cube")
    data = await file.read(20 * 1024 * 1024 + 1)
    if len(data) > 20 * 1024 * 1024 or b"LUT_3D_SIZE" not in data[:65536]:
        raise HTTPException(400, "ملف LUT غير صالح (لازم 3D .cube وأقل من 20MB)")
    lid = uuid.uuid4().hex[:12]
    (LUT_DIR / f"{lid}.cube").write_bytes(data)
    return {"id": lid, "name": name}


@app.post("/api/upload", dependencies=[Depends(require_license)])
async def upload(file: UploadFile = File(...)):
    if not await run_in_threadpool(lambda: toolchain.ok):
        raise HTTPException(503, "FFmpeg غير مثبت – لا يمكن تحليل الفيديو")
    name = Path(file.filename or "video.mp4").name
    ext = Path(name).suffix.lower()
    if ext not in ALLOWED_EXT and ext not in IMG_EXT:
        raise HTTPException(400, f"صيغة غير مدعومة: {ext or '?'}")
    fid = uuid.uuid4().hex[:12]
    dest = UPLOAD_DIR / f"{fid}{ext}"

    def save() -> None:
        with dest.open("wb") as out:
            shutil.copyfileobj(file.file, out, 8 * 1024 * 1024)

    await run_in_threadpool(save)
    info = await run_in_threadpool(probe, dest)
    if not info or not info.get("video"):
        dest.unlink(missing_ok=True)
        raise HTTPException(400, "الملف لا يحتوي على صورة أو فيديو صالح")
    if is_image(name):
        info.update(image=True, duration=0, audio=None)
    FILES[fid] = {"id": fid, "name": name, "path": str(dest), "info": info}
    return _public_file(FILES[fid])


@app.get("/api/files")
def list_files():
    return [_public_file(f) for f in FILES.values()]


@app.delete("/api/files/{fid}")
def delete_file(fid: str):
    f = FILES.pop(fid, None)
    if not f:
        raise HTTPException(404, "File not found")
    busy = any(j["file_id"] == fid and j["status"] in ("queued", "running") for j in manager.jobs.values())
    if not busy:
        Path(f["path"]).unlink(missing_ok=True)
    return {"ok": True}


# ----------------------------------------------------------------------- jobs
@app.post("/api/jobs", dependencies=[Depends(require_license)])
def create_jobs(req: JobRequest):
    try:
        for fid in req.file_ids:
            licenses.check_before_job((FILES.get(fid) or {}).get("info"))
    except LicenseError as e:
        raise HTTPException(402, e.message_ar)
    if not toolchain.ok:
        raise HTTPException(503, "FFmpeg غير مثبت")
    missing = [fid for fid in req.file_ids if fid not in FILES]
    if missing:
        raise HTTPException(404, f"Unknown file ids: {missing}")
    if not req.file_ids:
        raise HTTPException(400, "لم يتم اختيار أي فيديو")
    jobs = [manager.public(manager.submit(FILES[fid], req.settings)) for fid in req.file_ids]
    return {"jobs": jobs}


# -------------------------------------------------------------------- preview
@app.post("/api/preview", dependencies=[Depends(require_license)])
async def preview(req: PreviewRequest):
    f = FILES.get(req.file_id)
    if not f:
        raise HTTPException(404, "File not found")
    dur = float(f["info"].get("duration") or 0)
    t = dur / 2 if req.t < 0 else min(req.t, max(0.0, dur - 0.1))
    if f["info"].get("image"):
        from .image_engine import preview_command
        cmd = preview_command(f["path"], req.settings, req.original)
    else:
        cmd = build_preview_command(f["path"], f["info"], req.settings, t, req.original)

    def run() -> subprocess.CompletedProcess:
        return subprocess.run(cmd, capture_output=True, timeout=60, stdin=subprocess.DEVNULL,
                              creationflags=CREATE_NO_WINDOW)

    r = await run_in_threadpool(run)
    if r.returncode != 0 or not r.stdout:
        raise HTTPException(500, r.stderr.decode("utf-8", "replace")[-400:] or "preview failed")
    return Response(r.stdout, media_type="image/jpeg", headers={"Cache-Control": "no-store"})


# -------------------------------------------------------------------- license
class ActivateBody(BaseModel):
    key: str = Field(..., max_length=40)


@app.get("/api/app")
def app_info():
    info = licenses.info or licenses.fetch_info() or {}
    purchase = CONFIG["PURCHASE_URL"]  # the studio's buy popup: pay online or order on Instagram, then claim the code
    insta = info.get("instagram_url") or CONFIG["INSTAGRAM_URL"]
    return {"name": CONFIG["APP_NAME"], "price": info.get("price_label") or CONFIG["PRICE_LABEL"],
            "purchase_url": purchase, "instagram_url": insta, "contact_url": CONFIG["CONTACT_URL"] or insta,
            "license": licenses.status()}


@app.get("/api/status-banner")
async def status_banner():
    """The system status line the admin turns on from the panel (empty when off)."""
    info = await run_in_threadpool(licenses.fetch_info) or {}
    return {"text": str(info.get("status_banner") or "")[:200]}


# --------------------------------------------------------------------- update
@app.get("/api/update")
async def update_check():
    from . import updater
    try:
        return await run_in_threadpool(updater.check)
    except Exception:
        raise HTTPException(502, "ما قدرت أوصل لسيرفر التحديثات. تأكد من الإنترنت")


@app.post("/api/update")
async def update_install():
    from . import updater
    info = await run_in_threadpool(updater.check)
    if not info["available"]:
        return {"status": "latest", **info}
    try:
        return updater.install(info["url"], info.get("sha256", ""))
    except RuntimeError as e:
        raise HTTPException(400, str(e))


@app.get("/api/update/state")
def update_state():
    from . import updater
    return updater.state


@app.post("/api/license/activate")
async def license_activate(body: ActivateBody):
    try:
        return await run_in_threadpool(licenses.activate, body.key)
    except LicenseError as e:
        raise HTTPException(400, e.message_ar)


@app.post("/api/license/deactivate")
def license_deactivate():
    licenses.deactivate()
    return licenses.status()


# --------------------------------------------------------------------- tiktok
@app.get("/api/tiktok")
def tiktok_status():
    return poster.status()


@app.post("/api/tiktok/link", dependencies=[Depends(require_license)])
def tiktok_link():
    if poster.busy:
        raise HTTPException(409, "المتصفح مشغول بمهمة أخرى")
    poster.request_link()
    return {"ok": True}


@app.post("/api/tiktok/unlink")
def tiktok_unlink():
    try:
        poster.unlink()
    except TikTokError:
        raise HTTPException(409, "المتصفح مشغول بمهمة أخرى")
    return poster.status()


@app.post("/api/jobs/{job_id}/post", dependencies=[Depends(require_license)])
def post_job(job_id: str, req: PostRequest):
    job = manager.get(job_id)
    if not job or job["status"] != "done" or not job.get("output_path"):
        raise HTTPException(404, "الفيديو غير جاهز")
    if job.get("post_status") in ("queued", "uploading", "publishing", "awaiting_review"):
        raise HTTPException(409, "هذا الفيديو قيد النشر الحين")
    poster.post_now(job, req.caption.strip(), req.post_mode)
    return {"ok": True}


@app.get("/api/jobs")
def list_jobs():
    return manager.list()


@app.post("/api/jobs/{job_id}/cancel")
def cancel_job(job_id: str):
    if not manager.cancel(job_id):
        raise HTTPException(400, "لا يمكن إلغاء هذه المهمة")
    return {"ok": True}


@app.delete("/api/jobs/{job_id}")
def remove_job(job_id: str):
    if not manager.remove(job_id):
        raise HTTPException(400, "لا يمكن حذف مهمة قيد التنفيذ")
    return {"ok": True}


@app.get("/api/jobs/{job_id}/log")
def job_log(job_id: str):
    p = manager.log_dir / f"{job_id}.log"
    if not p.exists():
        raise HTTPException(404, "No log")
    return FileResponse(p, media_type="text/plain; charset=utf-8")


@app.get("/api/download/{job_id}", dependencies=[Depends(require_license)])
def download(job_id: str, inline: bool = False):
    job = manager.get(job_id)
    if not job or job["status"] != "done" or not job.get("output_path"):
        raise HTTPException(404, "Output not ready")
    path = Path(job["output_path"])
    if not path.exists():
        raise HTTPException(410, "Output file was removed")
    mt = {".jpg": "image/jpeg", ".png": "image/png"}.get(path.suffix.lower(), "video/mp4")
    if inline:
        return FileResponse(path, media_type=mt)
    return FileResponse(path, media_type=mt, filename=path.name)


TIKTOK_UPLOAD_URL = "https://www.tiktok.com/tiktokstudio/upload"


_TT_CODECS = {"h264": "H.264", "h265_hvc1": "H.265", "bytevc1": "H.265", "h265": "H.265"}


def _tiktok_page_streams(url: str) -> list[dict]:
    """TikTok's own video page lists every stream it serves (fps, size, codec, bitrate) in its
    rehydration JSON; this is more exact than yt-dlp, which often leaves fps empty."""
    import urllib.request
    req = urllib.request.Request(url, headers={
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36",
        "Accept-Language": "en-US,en;q=0.9"})
    with urllib.request.urlopen(req, timeout=20) as r:
        html = r.read(4_000_000).decode("utf-8", "replace")
    m = re.search(r'<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__"[^>]*>(.*?)</script>', html, re.S)
    if not m:
        return []
    video = (json.loads(m.group(1)).get("__DEFAULT_SCOPE__", {}).get("webapp.video-detail", {})
             .get("itemInfo", {}).get("itemStruct", {}).get("video") or {})
    out = []
    for b in video.get("bitrateInfo") or []:
        pa = b.get("PlayAddr") or {}
        out.append({"width": pa.get("Width") or 0, "height": pa.get("Height") or 0, "fps": b.get("BitrateFPS") or 0,
                    "tbr": (b.get("Bitrate") or 0) / 1000,
                    "codec": _TT_CODECS.get(str(b.get("CodecType") or "").lower(), b.get("CodecType") or "")})
    if out and video.get("VQScore") is not None:
        out[0]["vq"] = video.get("VQScore")
    return out


def _ytdlp_streams(url: str) -> list[dict]:
    import yt_dlp
    with yt_dlp.YoutubeDL({"quiet": True, "skip_download": True, "no_warnings": True}) as ydl:
        info = ydl.extract_info(url, download=False)
    fmts = [f for f in (info.get("formats") or []) if f.get("vcodec") not in (None, "none")] or [info]
    return [{"width": f.get("width") or 0, "height": f.get("height") or 0, "fps": f.get("fps") or info.get("fps") or 0,
             "tbr": f.get("tbr") or f.get("vbr") or 0, "codec": f.get("vcodec") or ""} for f in fmts]


class TikTokCheck(BaseModel):
    url: str


@app.post("/api/tiktok-check")
def tiktok_check(body: TikTokCheck):
    """What TikTok actually serves for a published video: its own page first, yt-dlp as the fallback."""
    m = re.search(r"https?://(?:[\w-]+\.)*tiktok\.com/[^\s\"'<>]+", body.url or "", re.I)
    if not m:
        raise HTTPException(400, "الصق رابط مقطع من tiktok.com")
    url = m.group(0).rstrip(".,)>]")
    streams, source, err = [], "", ""
    for fn, name in ((_tiktok_page_streams, "صفحة تيك توك"), (_ytdlp_streams, "yt-dlp")):
        try:
            streams = [s for s in fn(url) if s.get("height")]
        except Exception as exc:  # noqa: BLE001
            err = str(exc)[:200]
            streams = []
        if streams:
            source = name
            break
    if not streams:
        raise HTTPException(502, f"تعذر قراءة المقطع (خاص أو محذوف أو محجوب): {err}")
    best = max(streams, key=lambda s: (s["fps"] or 0, s["width"] * s["height"], s["tbr"] or 0))
    w, h, fps, tbr = best["width"], best["height"], best["fps"], best["tbr"]
    report = f"المقطع يعمل الآن على سيرفر تيك توك بدقة {w}x{h}"
    if fps:
        report += f" ومعدل {round(fps)}fps" + (" ثابت" if round(fps) >= 59 else "")
    if tbr:
        report += f" وبت ريت {tbr / 1000:.1f}Mbps"
    if best.get("codec"):
        report += f" ({best['codec']})"
    if fps and round(fps) < 59:
        report += ". السيرفر ما وصّل نسخة 60 بعد: انتظر 10 دقائق وافحص مرة ثانية، وتأكد من تفعيل Upload HD."
    return {"report": report, "source": source, "best": best,
            "streams": sorted(streams, key=lambda s: (s["fps"] or 0, s["height"], s["tbr"] or 0), reverse=True)[:6]}


@app.post("/api/jobs/{job_id}/chrome-upload")
def chrome_upload(job_id: str):
    """Open TikTok Studio's upload page in the system default browser and show the finished file in its folder."""
    import webbrowser
    job = manager.get(job_id)
    if not job or job.get("status") != "done" or not job.get("output"):
        raise HTTPException(404, "الملف غير جاهز")
    out = str(job["output"])
    try:
        if sys.platform.startswith("win"):
            subprocess.Popen(["explorer", "/select,", out])
        elif sys.platform == "darwin":
            subprocess.Popen(["open", "-R", out])
        else:
            subprocess.Popen(["xdg-open", os.path.dirname(out)])
    except Exception:
        pass  # showing the folder is a convenience; the upload page still opens
    if not webbrowser.open(TIKTOK_UPLOAD_URL):
        raise HTTPException(500, "تعذر فتح المتصفح الافتراضي")
    return {"ok": True, "url": TIKTOK_UPLOAD_URL}


@app.get("/api/ext-download")
def ext_download():
    """Serve the Chrome extension folder as a ZIP file for browser-based installs."""
    import io
    import zipfile

    ext_dir = RES_DIR / "satr-chrome-extension"
    if not ext_dir.is_dir():
        ext_dir = BASE_DIR / "satr-chrome-extension"
    if not ext_dir.is_dir():
        raise HTTPException(404, "Chrome extension folder not found")

    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        for f in ext_dir.rglob("*"):
            if f.is_file():
                zf.write(f, f"satr-chrome-extension/{f.relative_to(ext_dir)}")
    buf.seek(0)
    return Response(
        content=buf.getvalue(),
        media_type="application/zip",
        headers={"Content-Disposition": 'attachment; filename="satr-chrome-extension.zip"'},
    )


class AudioProcessRequest(BaseModel):
    speed: float = Field(1.0, ge=0.5, le=2.0)
    reverb: bool = False


@app.post("/api/audio-process")
async def audio_process(speed: float = 1.0, reverb: bool = False, file: UploadFile = File(...)):
    """Process audio: speed change and optional reverb via FFmpeg."""
    from .ffmpeg_utils import toolchain

    ffmpeg = toolchain().get("ffmpeg")
    if not ffmpeg:
        raise HTTPException(500, "FFmpeg not found")

    tmp_dir = Path(CONFIG.get("output_dir", "output")) / "audio_tmp"
    tmp_dir.mkdir(parents=True, exist_ok=True)
    uid = uuid.uuid4().hex[:8]
    ext = Path(file.filename or "audio.mp3").suffix or ".mp3"
    src = tmp_dir / f"src_{uid}{ext}"
    out = tmp_dir / f"satr_audio_{uid}.mp3"

    content = await file.read()
    src.write_bytes(content)

    try:
        filters = []
        if speed != 1.0:
            filters.append(f"atempo={speed}")
        if reverb:
            filters.append("aecho=0.8:0.88:60:0.4")
        af = ",".join(filters) if filters else "anull"
        cmd = [ffmpeg, "-y", "-i", str(src), "-vn", "-af", af, "-c:a", "libmp3lame", "-b:a", "192k", str(out)]
        proc = await run_in_threadpool(
            lambda: subprocess.run(cmd, capture_output=True, timeout=120,
                                   creationflags=CREATE_NO_WINDOW if sys.platform == "win32" else 0)
        )
        if proc.returncode != 0:
            raise HTTPException(500, f"FFmpeg error: {proc.stderr.decode(errors='replace')[-300:]}")
        return FileResponse(str(out), filename=out.name, media_type="audio/mpeg",
                            headers={"Content-Disposition": f'attachment; filename="{out.name}"'})
    finally:
        src.unlink(missing_ok=True)


@app.post("/api/open-ext-folder")
def open_ext_folder():
    """Open the Chrome extension folder in the OS file manager."""
    ext_dir = RES_DIR / "satr-chrome-extension"
    if not ext_dir.is_dir():
        ext_dir = BASE_DIR / "satr-chrome-extension"
    path = str(ext_dir)
    try:
        if sys.platform.startswith("win"):
            os.startfile(path)  # type: ignore[attr-defined]
        elif sys.platform == "darwin":
            subprocess.Popen(["open", path])
        else:
            subprocess.Popen(["xdg-open", path])
    except Exception as exc:
        raise HTTPException(500, f"Could not open folder: {exc}")
    return {"ok": True, "path": path}


@app.post("/api/open-output")
def open_output():
    """Open the outputs folder in the OS file manager (works because the server is local)."""
    path = str(OUTPUT_DIR)
    try:
        if sys.platform.startswith("win"):
            os.startfile(path)  # type: ignore[attr-defined]
        elif sys.platform == "darwin":
            subprocess.Popen(["open", path])
        else:
            subprocess.Popen(["xdg-open", path])
    except Exception as exc:
        raise HTTPException(500, f"Could not open folder: {exc}")
    return {"ok": True, "path": path}


# ------------------------------------------------------------------------ SSE
@app.get("/api/events")
async def events(request: Request):
    q = manager.subscribe()

    async def stream():
        try:
            yield f"data: {json.dumps({'type': 'snapshot', 'jobs': manager.list()}, ensure_ascii=False)}\n\n"
            while True:
                if await request.is_disconnected():
                    break
                try:
                    msg = await asyncio.wait_for(q.get(), timeout=15)
                    yield f"data: {json.dumps(msg, ensure_ascii=False)}\n\n"
                except asyncio.TimeoutError:
                    yield ": keep-alive\n\n"
        finally:
            manager.unsubscribe(q)

    return StreamingResponse(stream(), media_type="text/event-stream",
                             headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})


# --------------------------------------------------------------------- static
_NO_CACHE = {"Cache-Control": "no-cache, must-revalidate"}


@app.middleware("http")
async def _no_stale_ui(request, call_next):
    """The app window (WebView2) keeps its HTTP cache between versions: make it revalidate the UI files,
    so an update never shows the new page with an old app.js / CSS (or the old page)."""
    resp = await call_next(request)
    path = request.url.path
    if path == "/" or (path.startswith("/static/") and path.endswith((".html", ".js", ".css", ".webmanifest"))):
        resp.headers.update(_NO_CACHE)
    return resp


@app.get("/")
def index():
    """index.html with every local script / stylesheet URL stamped with the app version (cache-busting)."""
    import re as _re

    from .license import APP_VERSION

    html = (STATIC_DIR / "index.html").read_text(encoding="utf-8")
    html = _re.sub(r'((?:src|href)="/static/[^"?#]+\.(?:js|css))"', rf'\1?v={APP_VERSION}"', html)
    return HTMLResponse(html, headers=_NO_CACHE)


app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")
