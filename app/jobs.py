"""Background job queue: runs FFmpeg, parses -progress output and broadcasts updates over SSE."""
from __future__ import annotations

import asyncio
import os
import queue
import re
import shutil
import subprocess
import threading
import time
import uuid
from pathlib import Path

from .builder import build_command
from .ffmpeg_utils import CREATE_NO_WINDOW, probe
from .models import Settings

PUBLIC_KEYS = ("id", "file_id", "filename", "status", "progress", "speed", "fps", "eta", "elapsed",
               "encoder", "gpu", "notes", "output", "output_size", "out_info", "error", "preset",
               "created", "started", "finished", "src_size", "verify", "auto_post", "post_status", "post_note", "stage", "src_info")


def _safe_stem(name: str) -> str:
    stem = Path(name).stem
    stem = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "_", stem).strip(" .")
    return stem[:80] or "video"


class JobManager:
    def __init__(self, output_dir: Path, workers: int = 1) -> None:
        self.output_dir = output_dir
        self.log_dir = output_dir / "_logs"
        self.workers = workers
        self.jobs: dict[str, dict] = {}
        self.q: "queue.Queue[str]" = queue.Queue()
        self.procs: dict[str, subprocess.Popen] = {}
        self.listeners: set[asyncio.Queue] = set()
        self.loop: asyncio.AbstractEventLoop | None = None
        self.lock = threading.RLock()
        self.on_done = lambda job: None  # set by main.py (auto-post)

    # ------------------------------------------------------------------ setup
    def start(self, loop: asyncio.AbstractEventLoop) -> None:
        self.loop = loop
        self.output_dir.mkdir(parents=True, exist_ok=True)
        self.log_dir.mkdir(parents=True, exist_ok=True)
        for _ in range(self.workers):
            threading.Thread(target=self._worker, daemon=True).start()

    # ------------------------------------------------------------- pub / sub
    def subscribe(self) -> asyncio.Queue:
        q: asyncio.Queue = asyncio.Queue(maxsize=500)
        self.listeners.add(q)
        return q

    def unsubscribe(self, q: asyncio.Queue) -> None:
        self.listeners.discard(q)

    @staticmethod
    def public(job: dict) -> dict:
        return {k: job.get(k) for k in PUBLIC_KEYS}

    def _emit(self, job: dict) -> None:
        if not self.loop:
            return
        msg = {"type": "job", "job": self.public(job)}

        def push() -> None:
            for q in list(self.listeners):
                try:
                    q.put_nowait(msg)
                except asyncio.QueueFull:
                    pass

        self.loop.call_soon_threadsafe(push)

    # ------------------------------------------------------------------- API
    def list(self) -> list[dict]:
        with self.lock:
            return [self.public(j) for j in sorted(self.jobs.values(), key=lambda j: j["created"])]

    def get(self, job_id: str) -> dict | None:
        return self.jobs.get(job_id)

    def submit(self, file: dict, settings: Settings) -> dict:
        job = {
            "id": uuid.uuid4().hex[:10],
            "file_id": file["id"],
            "filename": file["name"],
            "src_path": file["path"],
            "src_info": file["info"],
            "src_size": file["info"].get("size"),
            "settings": settings,
            "preset": settings.preset,
            "status": "queued",
            "progress": 0.0, "speed": None, "fps": None, "eta": None, "elapsed": 0,
            "encoder": None, "gpu": None, "notes": [],
            "output": None, "output_path": None, "output_size": None, "out_info": None,
            "error": None, "created": time.time(), "started": None, "finished": None,
            "auto_post": settings.auto_post, "post_status": None, "post_note": "",
        }
        with self.lock:
            self.jobs[job["id"]] = job
        self.q.put(job["id"])
        self._emit(job)
        return job

    def cancel(self, job_id: str) -> bool:
        job = self.jobs.get(job_id)
        if not job or job["status"] not in ("queued", "running"):
            return False
        job["status"] = "canceled"
        job["finished"] = time.time()
        proc = self.procs.get(job_id)
        if proc and proc.poll() is None:
            try:
                proc.terminate()
            except OSError:
                pass
        self._emit(job)
        return True

    def remove(self, job_id: str) -> bool:
        job = self.jobs.get(job_id)
        if not job or job["status"] in ("queued", "running"):
            return False
        with self.lock:
            self.jobs.pop(job_id, None)
        if self.loop:
            msg = {"type": "removed", "id": job_id}
            self.loop.call_soon_threadsafe(lambda: [q.put_nowait(msg) for q in list(self.listeners)])
        return True

    # ---------------------------------------------------------------- worker
    def _worker(self) -> None:
        while True:
            job_id = self.q.get()
            job = self.jobs.get(job_id)
            if not job or job["status"] != "queued":
                continue
            try:
                self._run(job)
            except Exception as exc:  # never kill the worker thread
                job["status"] = "error"
                job["error"] = f"Internal error: {exc}"
                job["finished"] = time.time()
                self._emit(job)

    def _unique_output(self, job: dict, ext: str = ".mp4") -> Path:
        base = f"SatrStudio_60fps_{_safe_stem(job['filename'])}"
        out = self.output_dir / f"{base}{ext}"
        i = 2
        while out.exists():
            out = self.output_dir / f"{base}_{i}{ext}"
            i += 1
        return out

    def _run(self, job: dict) -> None:
        s: Settings = job["settings"]
        if job["src_info"].get("image"):
            return self._run_image(job, s)
        # Quick boost: header-only fix, no re-encoding
        if s.quick_boost and not (s.hifi60 or s.tiktok_mode in ("broadcast60", "broadcast30")):
            return self._run_quick_boost(job, s)
        final = self._unique_output(job)
        tmp = final.with_name(final.stem + ".part.mp4")
        job["status"] = "running"
        job["started"] = time.time()
        self._emit(job)

        frames = None
        work = self.output_dir.parent / "ai_tmp" / job["id"]
        if (s.ai_upscale != "off" or s.silk != "off"):  # Max copies the picture as it is
            from . import ai_engine
            if not ai_engine.installed():  # first use: fetch the engines inside the job, no extra step for the user
                job["stage"] = "تنزيل محركات بريزم وسِلك (مرة واحدة)"
                self._emit(job)
                ai_engine._install()
                if not ai_engine.installed():
                    err = ai_engine.state.get("error") or "ما قدرت أنزّل المحركات"
                    job.update(status="error", error=f"محركات بريزم وسِلك: {err}. تأكد من الإنترنت وجرّب مرة ثانية",
                               finished=time.time())
                    self._emit(job)
                    return
            try:
                frames = ai_engine.prepare(job, s, work, self.procs, self._emit)
                job["notes"] = list(dict.fromkeys(job["notes"] + frames["notes"]))
            except InterruptedError:
                shutil.rmtree(work, ignore_errors=True)
                return
            except Exception as e:  # noqa: BLE001
                shutil.rmtree(work, ignore_errors=True)
                job.update(status="error", error=f"بريزم/سِلك: {e} (جرّب بدونهم أو حدّث تعريف كرت الشاشة)",
                           finished=time.time())
                self._emit(job)
                return
        try:
            self._encode(job, s, final, tmp, frames)
        finally:
            shutil.rmtree(work, ignore_errors=True)

    def _run_quick_boost(self, job: dict, s: Settings) -> None:
        """Header-only MP4 fix: copy file and adjust container without re-encoding."""
        from .mp4_enhance import enhance_mp4_container

        final = self._unique_output(job)
        job.update(status="running", started=time.time(), encoder="copy", gpu=False,
                   stage="التجهيز الفوري السريع")
        self._emit(job)
        try:
            shutil.copy2(job["src_path"], str(final))
            boost_mode = s.container_boost if s.container_boost in ("safe", "max", "obx", "auto") else "auto"
            result = enhance_mp4_container(final, target_fps=60.0, mode=boost_mode,
                                           src_info=job.get("src_info"))
            if result.get("ok"):
                job["notes"].extend(result.get("notes", []))
            else:
                job["notes"].append(result.get("error", "فشل تعديل الحاوية"))
            job.update(status="done", progress=100.0, eta=0, finished=time.time(), stage="",
                       output=final.name, output_path=str(final), output_size=final.stat().st_size)
            job["elapsed"] = round(job["finished"] - job["started"], 1)
            job["out_info"] = probe(final)
            self._emit(job)
            self.on_done(job)
        except Exception as e:  # noqa: BLE001
            final.unlink(missing_ok=True)
            job.update(status="error", error=f"التجهيز الفوري: {e}", finished=time.time())
            self._emit(job)

    def _run_image(self, job: dict, s: Settings) -> None:
        from . import image_engine

        final = self._unique_output(job, image_engine.out_ext(job["src_path"]))
        tmp = final.with_name(final.stem + ".part" + final.suffix)
        work = self.output_dir.parent / "ai_tmp" / job["id"]
        job.update(status="running", started=time.time(), encoder="image", gpu=s.ai_upscale != "off")
        self._emit(job)
        try:
            notes = image_engine.process(job, s, tmp, work, self.procs, self._emit)
            os.replace(tmp, final)
            job["notes"] = list(dict.fromkeys(job["notes"] + notes))
            job.update(status="done", progress=100.0, eta=0, finished=time.time(), stage="",
                       output=final.name, output_path=str(final), output_size=final.stat().st_size)
            job["elapsed"] = round(job["finished"] - job["started"], 1)
            job["out_info"] = probe(final)
        except InterruptedError:
            tmp.unlink(missing_ok=True)
            return
        except Exception as e:  # noqa: BLE001
            tmp.unlink(missing_ok=True)
            job.update(status="error", error=f"الصورة: {e}", finished=time.time())
        finally:
            shutil.rmtree(work, ignore_errors=True)
        self._emit(job)

    def _encode(self, job: dict, s: Settings, final, tmp, frames) -> None:
        attempts = [False, True] if s.encoder in ("auto", "gpu") else [False]
        for force_cpu in attempts:
            cmd, meta = build_command(job["src_path"], str(tmp), job["src_info"], s, force_cpu=force_cpu, frames=frames)
            job["encoder"], job["gpu"] = meta["encoder"], meta["gpu"]
            job["notes"] = list(dict.fromkeys(job["notes"] + meta["notes"]))
            job["progress"] = 0.0
            self._emit(job)

            rc, err = self._exec(job, cmd)
            if job["status"] == "canceled":
                tmp.unlink(missing_ok=True)
                return
            if rc == 0:
                os.replace(tmp, final)
                if s.container_boost and s.container_boost != "off" and not s.hifi60 \
                        and s.tiktok_mode not in ("broadcast60", "broadcast30"):
                    try:
                        from .mp4_enhance import enhance_mp4_container
                        _stage_names = {"safe": "حماية الجودة الآمنة", "max": "حماية الجودة القصوى",
                                        "obx": "OBX Stealth", "auto": "حماية الجودة الذكية"}
                        job["stage"] = _stage_names.get(s.container_boost, "حماية الجودة")
                        self._emit(job)
                        result = enhance_mp4_container(final, target_fps=60.0, mode=s.container_boost,
                                                       src_info=job.get("src_info"))
                        if result.get("ok"):
                            job["notes"].extend(result.get("notes", []))
                    except Exception as e:  # noqa: BLE001
                        job["notes"].append(f"تعزيز الحاوية تخطّى: {e}")
                if s.tiktok_bypass:
                    try:
                        from .mp4_enhance import patch_mp4_for_tiktok
                        job["stage"] = "ترقيع الحاوية — تجاوز ضغط تيك توك"
                        self._emit(job)
                        bypass = patch_mp4_for_tiktok(final, target_fps=float(s.fps))
                        if bypass.get("ok"):
                            job["notes"].extend(bypass.get("notes", []))
                        else:
                            job["notes"].append(f"تجاوز تيك توك تخطّى: {bypass.get('error', '?')}")
                    except Exception as e:  # noqa: BLE001
                        job["notes"].append(f"تجاوز تيك توك تخطّى: {e}")
                job.update(status="done", progress=100.0, eta=0, finished=time.time(),
                           output=final.name, output_path=str(final),
                           output_size=final.stat().st_size)
                job["elapsed"] = round(job["finished"] - job["started"], 1)
                job["out_info"] = probe(final)
                if s.tiktok_mode in ("broadcast60", "broadcast30"):
                    from . import broadcast
                    job["stage"] = "التحقق من الملف عبر ffprobe"
                    self._emit(job)
                    try:
                        job["verify"] = broadcast.verify(final, s.tiktok_mode)
                    except Exception as e:  # noqa: BLE001
                        job["verify"] = {"ok": False, "label": "", "checks": [
                            {"name": "ffprobe", "ok": False, "actual": str(e), "expected": "تحقق ناجح"}]}
                elif s.hifi60:
                    from .verify import verify_hifi60
                    job["stage"] = "التحقق من الملف عبر ffprobe"
                    self._emit(job)
                    job["verify"] = verify_hifi60(final)
                    job["stage"] = ""
                self._emit(job)
                self.on_done(job)
                return
            tmp.unlink(missing_ok=True)
            if meta["gpu"] and not force_cpu and len(attempts) > 1:
                job["notes"].append(f"فشل {meta['encoder']} – إعادة المحاولة تلقائياً عبر CPU")
                continue
            job.update(status="error", error=err or f"FFmpeg exited with code {rc}", finished=time.time())
            self._emit(job)
            return

    def _exec(self, job: dict, cmd: list[str]) -> tuple[int, str]:
        duration = float(job["src_info"].get("duration") or 0)
        if "setpts=2.0*PTS" in " ".join(cmd):
            duration *= 2  # slow-motion output is twice as long
        log_path = self.log_dir / f"{job['id']}.log"
        with open(log_path, "w", encoding="utf-8", errors="replace") as log:
            log.write(" ".join(f'"{c}"' if " " in c else c for c in cmd) + "\n\n")
            log.flush()
            proc = subprocess.Popen(
                cmd, stdout=subprocess.PIPE, stderr=log, stdin=subprocess.DEVNULL,
                text=True, encoding="utf-8", errors="replace", bufsize=1,
                creationflags=CREATE_NO_WINDOW,
            )
            self.procs[job["id"]] = proc
            last_emit = 0.0
            cur: dict[str, str] = {}
            assert proc.stdout is not None
            for line in proc.stdout:
                key, _, val = line.strip().partition("=")
                if not key:
                    continue
                cur[key] = val
                if key != "progress":
                    continue
                t = None
                us = cur.get("out_time_us") or cur.get("out_time_ms")
                if us and us.lstrip("-").isdigit():
                    t = int(us) / 1_000_000
                speed = None
                sp = cur.get("speed", "").rstrip("x").strip()
                try:
                    speed = float(sp)
                except ValueError:
                    pass
                try:
                    job["fps"] = round(float(cur.get("fps", "0")), 1)
                except ValueError:
                    pass
                job["speed"] = speed
                job["elapsed"] = round(time.time() - job["started"], 1)
                if t is not None and duration > 0:
                    job["progress"] = max(0.0, min(99.9, t / duration * 100))
                    if speed and speed > 0:
                        job["eta"] = round(max(0.0, (duration - t) / speed), 1)
                now = time.time()
                if now - last_emit > 0.25 or val == "end":
                    last_emit = now
                    self._emit(job)
            proc.wait()
            self.procs.pop(job["id"], None)
        err = ""
        if proc.returncode != 0:
            try:
                lines = log_path.read_text(encoding="utf-8", errors="replace").splitlines()[2:]
                err = "\n".join(lines[-12:]).strip()
            except OSError:
                pass
        return proc.returncode, err
