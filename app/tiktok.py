"""Posting finished videos to TikTok through its web uploader.

Runs a real, visible browser window with a persistent profile in tiktok_session/, so the user
logs in once with "Link TikTok account". All page selectors come from client_config.json -> tiktok.selectors.
One task at a time: a browser profile can only be open in one window.
"""
from __future__ import annotations

import json
import queue
import re
import sys
import threading
import time
from pathlib import Path
from typing import Callable

from .config import CONFIG, user_data_dir

SESSION_DIR = user_data_dir() / "tiktok_session"  # survives moving or updating the exe
STATE_FILE = SESSION_DIR / "linked.json"


class TikTokError(Exception):
    pass


class TikTokPoster:
    def __init__(self) -> None:
        self.q: "queue.Queue[tuple[str, dict | None]]" = queue.Queue()
        self.busy: str | None = None  # "link" | job id
        self.on_job_update: Callable[[dict], None] = lambda job: None
        self.on_status: Callable[[dict], None] = lambda st: None
        threading.Thread(target=self._worker, daemon=True).start()

    # ------------------------------------------------------------------ public
    @property
    def cfg(self) -> dict:
        return CONFIG["tiktok"]

    def status(self) -> dict:
        linked = {}
        if STATE_FILE.exists():
            try:
                linked = json.loads(STATE_FILE.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError):
                pass
        return {"linked": bool(linked.get("linked")), "linked_at": linked.get("linked_at"),
                "busy": self.busy, "queued": self.q.qsize()}

    def request_link(self) -> None:
        self.q.put(("link", None))

    def unlink(self) -> None:
        import shutil

        if self.busy:
            raise TikTokError("busy")
        shutil.rmtree(SESSION_DIR, ignore_errors=True)
        self.on_status(self.status())

    def post_now(self, job: dict, caption: str, post_mode: str) -> None:
        """A finished video posted on request, with the caption and mode chosen at that moment."""
        job["settings"] = job["settings"].model_copy(update={"caption": caption, "post_mode": post_mode})
        job["auto_post"] = True  # the job card shows the posting status from here on
        self.enqueue_post(job)

    def enqueue_post(self, job: dict) -> None:
        self._set(job, "queued", "بانتظار دوره في النشر")
        self.q.put(("post", job))

    # ------------------------------------------------------------------ worker
    def _worker(self) -> None:
        while True:
            kind, job = self.q.get()
            self.busy = "link" if kind == "link" else job["id"]
            self.on_status(self.status())
            try:
                if kind == "link":
                    self._link()
                else:
                    self._post(job)
            except Exception as exc:  # keep the worker alive
                if job is not None:
                    self._set(job, "failed", self._friendly(exc))
                else:
                    self.on_status({**self.status(), "error": self._friendly(exc)})
            finally:
                self.busy = None
                self.on_status(self.status())

    @staticmethod
    def _friendly(exc: Exception) -> str:
        msg = str(exc).splitlines()[0] if str(exc) else exc.__class__.__name__
        if "Executable doesn't exist" in msg or "channel" in msg.lower() and "not found" in msg.lower():
            return "لم يتم العثور على Edge أو Chrome. ثبّت أحدهما أو حدّد browser_executable في client_config.json"
        if "Target page, context or browser has been closed" in msg or "has been closed" in msg:
            return "تم إغلاق نافذة المتصفح قبل الانتهاء"
        return msg[:300]

    def _set(self, job: dict, status: str, note: str = "") -> None:
        job["post_status"] = status
        job["post_note"] = note
        self.on_job_update(job)

    # ----------------------------------------------------------------- browser
    def _open(self, pw):
        SESSION_DIR.mkdir(parents=True, exist_ok=True)
        import os

        headless = os.environ.get("SATR_BROWSER_HEADLESS") == "1"  # tests only; TikTok needs a real window
        opts = dict(user_data_dir=str(SESSION_DIR), headless=headless, viewport=None,
                    args=["--start-maximized"], accept_downloads=False)
        exe = self.cfg.get("browser_executable")
        if exe:
            return pw.chromium.launch_persistent_context(executable_path=exe, **opts)
        channel = self.cfg.get("browser_channel", "auto")
        channels = ["chrome", "msedge"] if channel == "auto" else [channel]  # Google Chrome first, Edge if it isn't installed
        last: Exception | None = None
        for ch in channels:
            try:
                return pw.chromium.launch_persistent_context(channel=ch, **opts)
            except Exception as exc:
                last = exc
        raise TikTokError(self._friendly(last or Exception("no browser")))

    def _logged_in(self, ctx) -> bool:
        url = self.cfg.get("cookie_url", "https://www.tiktok.com")
        return any(c["name"] == "sessionid" and c["value"] for c in ctx.cookies(url))

    def _link(self) -> None:
        from playwright.sync_api import sync_playwright

        with sync_playwright() as pw:
            ctx = self._open(pw)
            try:
                page = ctx.pages[0] if ctx.pages else ctx.new_page()
                if not self._logged_in(ctx):
                    page.goto(self.cfg["login_url"], wait_until="domcontentloaded")
                deadline = time.time() + 15 * 60
                while time.time() < deadline:
                    if self._logged_in(ctx):
                        STATE_FILE.write_text(json.dumps({"linked": True, "linked_at": int(time.time())}),
                                              encoding="utf-8")
                        page.wait_for_timeout(1500)  # let TikTok finish writing its cookies
                        return
                    if not ctx.pages:
                        raise TikTokError("تم إغلاق النافذة قبل تسجيل الدخول")
                    time.sleep(1.5)
                raise TikTokError("انتهت مهلة تسجيل الدخول (15 دقيقة)")
            finally:
                try:
                    ctx.close()
                except Exception:
                    pass

    def _find_in_frames(self, page, selector: str, timeout_s: float):
        """TikTok has served the uploader both in the page and inside an iframe; look in every frame."""
        deadline = time.time() + timeout_s
        while time.time() < deadline:
            for frame in page.frames:
                try:
                    loc = frame.locator(selector)
                    if loc.count():
                        return frame, loc.first
                except Exception:
                    continue
            page.wait_for_timeout(500)
        return None, None

    @staticmethod
    def _any_visible(frame, selectors: list[str]) -> bool:
        for sel in selectors:
            try:
                if frame.locator(sel).first.is_visible():
                    return True
            except Exception:
                continue
        return False

    def _post_succeeded(self, page, frame) -> bool:
        sel = self.cfg["selectors"]
        if sel.get("success_url_part") and sel["success_url_part"] in page.url:
            return True
        return self._any_visible(frame, sel.get("success_markers", [])) or self._any_visible(
            page.main_frame, sel.get("success_markers", []))

    def _post(self, job: dict) -> None:
        from playwright.sync_api import sync_playwright

        video = Path(job["output_path"])
        if not video.exists():
            raise TikTokError("ملف الفيديو غير موجود")
        if not self.status()["linked"]:
            raise TikTokError("اربط حساب تيك توك أولاً من الإعدادات")
        sel = self.cfg["selectors"]
        settings = job["settings"]
        caption = (settings.caption or "").strip()

        with sync_playwright() as pw:
            ctx = self._open(pw)
            try:
                page = ctx.pages[0] if ctx.pages else ctx.new_page()
                self._set(job, "uploading", "فتح صفحة الرفع")
                page.goto(self.cfg["upload_url"], wait_until="domcontentloaded", timeout=60_000)
                if sel["login_url_part"] in page.url or not self._logged_in(ctx):
                    if STATE_FILE.exists():
                        STATE_FILE.unlink()
                    raise TikTokError("انتهت جلسة تيك توك. اضغط «ربط حساب تيك توك» من جديد")

                frame, file_input = self._find_in_frames(page, sel["file_input"], 60)
                if not file_input:
                    raise TikTokError("لم يتم العثور على حقل رفع الملف (قد تكون صفحة تيك توك تغيّرت؛ حدّث selectors في client_config.json)")
                file_input.set_input_files(str(video))
                self._set(job, "uploading", "رفع الفيديو إلى تيك توك")

                if caption:
                    _, editor = self._find_in_frames(page, sel["caption_editor"], 90)
                    if not editor:
                        raise TikTokError("لم يتم العثور على خانة الوصف")
                    editor.click()
                    page.keyboard.press("Meta+A" if sys.platform == "darwin" else "Control+A")
                    page.keyboard.press("Backspace")
                    self._type_caption(page, caption)

                # wait until TikTok has the whole file: upload at 100%, nothing processing, Post enabled
                _, button = self._find_in_frames(page, sel["post_button"], 120)
                if not button:
                    raise TikTokError("لم يتم العثور على زر النشر")
                self._wait_uploaded(page, frame, button,
                                    float(self.cfg.get("upload_timeout_min", 20)) * 60)
                if self._switch_on(page, sel.get("hq_toggles", [])):
                    self._set(job, "uploading", "تم تفعيل الرفع بجودة عالية")
                checked = self._switch_on(page, sel.get("check_toggles", []))
                problem = self._wait_checks(page, float(self.cfg.get("check_timeout_min", 5)) * 60, job, checked)
                # the checks can briefly disable Post again: confirm it is ready right before clicking
                self._wait_uploaded(page, frame, button, 120)

                if settings.post_mode == "publish" and not problem:
                    self._set(job, "publishing", "نشر الفيديو")
                    button.click()
                    end = time.time() + 180
                    while time.time() < end:
                        if self._post_succeeded(page, frame):
                            self._set(job, "posted", "تم النشر على تيك توك")
                            return
                        page.wait_for_timeout(1000)
                    self._set(job, "posted_unconfirmed", "تم الضغط على نشر، لكن لم تظهر رسالة تأكيد. تحقق من حسابك")
                    return

                # review mode: leave the window for the user and watch for the post or the window closing
                self._set(job, "awaiting_review", f"ما نشرته تلقائياً: {problem}. راجعه في نافذة المتصفح" if problem
                          and settings.post_mode == "publish" else "الفيديو جاهز في تيك توك. راجعه واضغط «نشر» في نافذة المتصفح")
                end = time.time() + float(self.cfg.get("review_timeout_min", 30)) * 60
                while time.time() < end:
                    if page.is_closed() or not ctx.pages:
                        self._set(job, "closed", "أُغلقت النافذة بدون تأكيد النشر")
                        return
                    if self._post_succeeded(page, frame):
                        self._set(job, "posted", "تم النشر على تيك توك")
                        return
                    page.wait_for_timeout(1000)
                self._set(job, "closed", "انتهت مهلة المراجعة وأُغلقت النافذة")
            finally:
                try:
                    ctx.close()
                except Exception:
                    pass

    # ------------------------------------------------------------------ waiting helpers
    def _busy(self, page) -> bool:
        return any(self._any_visible(f, self.cfg["selectors"].get("busy_markers", [])) for f in page.frames)

    @staticmethod
    def _enabled(button) -> bool:
        try:
            return (button.is_enabled() and button.get_attribute("aria-disabled") != "true"
                    and button.get_attribute("data-disabled") != "true")
        except Exception:
            return False

    def _wait_uploaded(self, page, frame, button, timeout_s: float) -> None:
        """Post must be enabled with no progress bar or "processing" label left, held for 3 seconds in a row.
        An "Uploaded" label alone is not enough: TikTok keeps processing the file after it."""
        deadline, stable = time.time() + timeout_s, 0
        while time.time() < deadline:
            if self._enabled(button) and not self._busy(page):
                stable += 1
                if stable >= 3:
                    return
            else:
                stable = 0
            page.wait_for_timeout(1000)
        raise TikTokError("انتهت مهلة رفع الفيديو إلى تيك توك")

    def _switch_on(self, page, selectors: list[str]) -> bool:
        """Turn on a switch / checkbox TikTok shows (high quality, copyright check). Returns True if one is on."""
        for f in page.frames:
            for sel in selectors:
                try:
                    loc = f.locator(sel).first
                    if not loc.count() or not loc.is_visible():
                        continue
                    on = loc.get_attribute("aria-checked") == "true" or (
                        loc.get_attribute("type") == "checkbox" and loc.is_checked())
                    if not on:
                        loc.click()
                        page.wait_for_timeout(600)
                    return True
                except Exception:
                    continue
        return False

    def _wait_checks(self, page, timeout_s: float, job: dict, started: bool) -> str:
        """Wait for TikTok's content / copyright checks. Returns a problem description, or "" when clear."""
        sel = self.cfg["selectors"]
        checking = lambda: any(self._any_visible(f, sel.get("checking_markers", [])) for f in page.frames)
        if started:
            page.wait_for_timeout(2000)  # give the check time to show its "checking" label
        deadline, said = time.time() + timeout_s, False
        while time.time() < deadline and checking():
            if not said:
                self._set(job, "uploading", "بانتظار فحص تيك توك للمحتوى وحقوق النشر")
                said = True
            page.wait_for_timeout(1000)
        if checking():
            return "فحص تيك توك ما خلص في الوقت المحدد"
        if any(self._any_visible(f, sel.get("check_problem_markers", [])) for f in page.frames):
            return "فحص تيك توك لقى مشكلة في المحتوى أو حقوق النشر"
        return ""

    @staticmethod
    def _type_caption(page, caption: str) -> None:
        """Type word by word. A space after each #tag/@mention closes TikTok's suggestion popup."""
        parts = re.split(r"(\s+)", caption)
        for part in parts:
            if not part:
                continue
            if "\n" in part:
                for _ in range(part.count("\n")):
                    page.keyboard.press("Shift+Enter")
                continue
            page.keyboard.type(part, delay=12)
            if part.startswith(("#", "@")):
                page.wait_for_timeout(700)  # let the suggestion list settle; the following space dismisses it


poster = TikTokPoster()
