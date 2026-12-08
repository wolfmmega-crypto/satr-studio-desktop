"""Posting finished videos to TikTok Studio through its web uploader (Playwright, Chromium-based browser).

The login session is kept as a Playwright storage state in <app data>/session/state.json: the user signs in
once, by hand, in a visible window, and later posts reuse that session in the background. When the session
has expired, the visible sign-in window opens again by itself and the post carries on once the user is in.
Passwords never pass through the app. A page element that cannot be found leaves a diagnostic screenshot in
<app data>/screenshots/. All page selectors come from client_config.json -> tiktok.selectors.
One task at a time.
"""
from __future__ import annotations

import json
import os
import queue
import re
import shutil
import sys
import tempfile
import threading
import time
from pathlib import Path
from typing import Callable

from .config import CONFIG, user_data_dir

DATA_DIR = user_data_dir()  # survives moving or updating the exe
SESSION_DIR = DATA_DIR / "session"
STATE_JSON = SESSION_DIR / "state.json"  # Playwright storage state: cookies + local storage
SCREENSHOT_DIR = DATA_DIR / "screenshots"
LEGACY_PROFILE = DATA_DIR / "tiktok_session"  # persistent browser profile used before state.json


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
        return {"linked": self._session_valid(), "linked_at": self._linked_at(),
                "busy": self.busy, "queued": self.q.qsize()}

    @staticmethod
    def _session_cookies() -> list[dict]:
        try:
            state = json.loads(STATE_JSON.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            return []
        return [c for c in state.get("cookies", []) if c.get("name") == "sessionid" and c.get("value")]

    def _session_valid(self) -> bool:
        """A saved sessionid cookie that has not expired (-1 = session cookie, kept as valid)."""
        now = time.time()
        return any(c.get("expires", -1) in (-1, None) or c["expires"] > now for c in self._session_cookies())

    @staticmethod
    def _linked_at() -> int | None:
        try:
            return int(STATE_JSON.stat().st_mtime)
        except OSError:
            return None

    def request_link(self) -> None:
        self.q.put(("link", None))

    def unlink(self) -> None:
        if self.busy:
            raise TikTokError("busy")
        STATE_JSON.unlink(missing_ok=True)
        shutil.rmtree(LEGACY_PROFILE, ignore_errors=True)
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
    def _launch(self, pw, headless: bool, tmp: str):
        """A fresh browser (Chrome, then Edge, or browser_executable) and a context with the saved session."""
        opts = dict(headless=headless, downloads_path=tmp, args=[] if headless else ["--start-maximized"])
        exe = self.cfg.get("browser_executable")
        browser = None
        if exe:
            browser = pw.chromium.launch(executable_path=exe, **opts)
        else:
            channel = self.cfg.get("browser_channel", "auto")
            channels = ["chrome", "msedge"] if channel == "auto" else [channel]
            if os.environ.get("SATR_BROWSER_BUNDLED") == "1":  # tests: Playwright's own Chromium
                channels = [None]
            last: Exception | None = None
            for ch in channels:
                try:
                    browser = pw.chromium.launch(**({"channel": ch} if ch else {}), **opts)
                    break
                except Exception as exc:
                    last = exc
            if browser is None:
                raise TikTokError(self._friendly(last or Exception("no browser")))
        ctx = browser.new_context(
            storage_state=str(STATE_JSON) if STATE_JSON.exists() else None,
            viewport={"width": 1440, "height": 900} if headless else None, accept_downloads=False)
        return browser, ctx

    def _logged_in(self, ctx) -> bool:
        url = self.cfg.get("cookie_url", "https://www.tiktok.com")
        return any(c["name"] == "sessionid" and c["value"] for c in ctx.cookies(url))

    @staticmethod
    def _save_state(ctx) -> None:
        """Write state.json atomically, readable by the current user only where the OS supports it."""
        SESSION_DIR.mkdir(parents=True, exist_ok=True)
        tmp = STATE_JSON.with_suffix(".json.tmp")
        ctx.storage_state(path=str(tmp))
        try:
            os.chmod(tmp, 0o600)
        except OSError:
            pass
        os.replace(tmp, STATE_JSON)

    def _migrate_legacy(self, pw) -> None:
        """Earlier versions kept a whole browser profile; keep the user's sign-in by exporting it once."""
        if STATE_JSON.exists() or not LEGACY_PROFILE.exists():
            return
        try:
            ctx = pw.chromium.launch_persistent_context(str(LEGACY_PROFILE), headless=True,
                                                        **({} if os.environ.get("SATR_BROWSER_BUNDLED") == "1"
                                                           else {"channel": "chrome"}))
            try:
                if self._logged_in(ctx):
                    self._save_state(ctx)
            finally:
                ctx.close()
        except Exception:
            pass  # the user signs in again in the visible window
        if STATE_JSON.exists():
            shutil.rmtree(LEGACY_PROFILE, ignore_errors=True)

    def _link(self, pw=None) -> None:
        """Visible window on TikTok's login page; returns once the user is signed in and the state is saved."""
        if pw is None:
            from playwright.sync_api import sync_playwright

            with sync_playwright() as pw2:
                return self._link(pw2)
        tmp = tempfile.mkdtemp(prefix="satr_login_")
        browser = None
        try:
            headless = os.environ.get("SATR_BROWSER_HEADLESS") == "1"  # tests only
            browser, ctx = self._launch(pw, headless, tmp)
            page = ctx.new_page()
            if not self._logged_in(ctx):
                page.goto(self.cfg["login_url"], wait_until="domcontentloaded")
            deadline = time.time() + 15 * 60
            while time.time() < deadline:
                if self._logged_in(ctx):
                    page.wait_for_timeout(1500)  # let TikTok finish writing its cookies
                    self._save_state(ctx)
                    return
                if page.is_closed():
                    raise TikTokError("تم إغلاق النافذة قبل تسجيل الدخول")
                page.wait_for_timeout(1500)
            raise TikTokError("انتهت مهلة تسجيل الدخول (15 دقيقة)")
        finally:
            if browser:
                try:
                    browser.close()
                except Exception:
                    pass
            shutil.rmtree(tmp, ignore_errors=True)

    def _screenshot(self, page, job: dict, what: str) -> str:
        """Diagnostic picture of the page when an element is missing. Returns the file path, or ""."""
        try:
            SCREENSHOT_DIR.mkdir(parents=True, exist_ok=True)
            path = SCREENSHOT_DIR / f"{time.strftime('%Y%m%d-%H%M%S')}_{job.get('id', 'job')}_{what}.png"
            page.screenshot(path=str(path), full_page=True)
            return str(path)
        except Exception:
            return ""

    def _missing(self, page, job: dict, what: str, message: str) -> TikTokError:
        shot = self._screenshot(page, job, what)
        return TikTokError(f"{message}. لقطة تشخيصية: {shot}" if shot else message)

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
        settings = job["settings"]
        caption = (settings.caption or "").strip()
        # publish mode runs in the background; review mode needs a window the user can act in
        headless = settings.post_mode == "publish" and bool(self.cfg.get("post_headless", True))
        if os.environ.get("SATR_BROWSER_HEADLESS") == "1":
            headless = True

        tmp = tempfile.mkdtemp(prefix="satr_post_")
        browser = None
        with sync_playwright() as pw:
            try:
                self._migrate_legacy(pw)
                if not self._session_valid():
                    self._set(job, "uploading", "سجّل دخولك إلى تيك توك في النافذة التي فُتحت")
                    self._link(pw)
                browser, ctx = self._launch(pw, headless, tmp)
                page = ctx.new_page()
                self._set(job, "uploading", "فتح صفحة الرفع")
                page.goto(self.cfg["upload_url"], wait_until="domcontentloaded", timeout=60_000)
                if self.cfg["selectors"]["login_url_part"] in page.url or not self._logged_in(ctx):
                    # the session has expired: sign in again in a visible window, then carry on
                    browser.close()
                    browser = None
                    STATE_JSON.unlink(missing_ok=True)
                    self._set(job, "uploading", "انتهت الجلسة. سجّل دخولك في النافذة التي فُتحت")
                    self._link(pw)
                    browser, ctx = self._launch(pw, headless, tmp)
                    page = ctx.new_page()
                    page.goto(self.cfg["upload_url"], wait_until="domcontentloaded", timeout=60_000)
                    if self.cfg["selectors"]["login_url_part"] in page.url:
                        raise self._missing(page, job, "login", "ما زالت صفحة تيك توك تطلب تسجيل الدخول")
                self._upload_and_post(page, ctx, job, video, caption, settings)
                try:
                    self._save_state(ctx)  # TikTok rotates its cookies: keep the newest ones
                except Exception:
                    pass
            finally:
                if browser:
                    try:
                        browser.close()
                    except Exception:
                        pass
                shutil.rmtree(tmp, ignore_errors=True)

    def _upload_and_post(self, page, ctx, job: dict, video: Path, caption: str, settings) -> None:
        sel = self.cfg["selectors"]
        frame, file_input = self._find_in_frames(page, sel["file_input"], 60)
        if not file_input:
            raise self._missing(page, job, "file_input",
                                "لم يتم العثور على حقل رفع الملف (قد تكون صفحة تيك توك تغيّرت؛ حدّث selectors في client_config.json)")
        file_input.set_input_files(str(video))
        self._set(job, "uploading", "رفع الفيديو إلى تيك توك")

        if caption:
            _, editor = self._find_in_frames(page, sel["caption_editor"], 90)
            if not editor:
                raise self._missing(page, job, "caption", "لم يتم العثور على خانة الوصف")
            editor.click()
            page.keyboard.press("Meta+A" if sys.platform == "darwin" else "Control+A")
            page.keyboard.press("Backspace")
            self._type_caption(page, caption)

        # wait until TikTok has the whole file: upload at 100%, nothing processing, Post enabled
        _, button = self._find_in_frames(page, sel["post_button"], 120)
        if not button:
            raise self._missing(page, job, "post_button", "لم يتم العثور على زر النشر")
        self._wait_uploaded(page, frame, button, float(self.cfg.get("upload_timeout_min", 20)) * 60)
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
            shot = self._screenshot(page, job, "no_confirmation")
            self._set(job, "posted_unconfirmed", "تم الضغط على نشر، لكن لم تظهر رسالة تأكيد. تحقق من حسابك"
                      + (f". لقطة تشخيصية: {shot}" if shot else ""))
            return
        if settings.post_mode == "publish" and problem and self.cfg.get("post_headless", True):
            shot = self._screenshot(page, job, "check_problem")
            self._set(job, "closed", f"ما نشرته تلقائياً: {problem}. راجع الفيديو في TikTok Studio"
                      + (f". لقطة تشخيصية: {shot}" if shot else ""))
            return

        # review mode: leave the window for the user and watch for the post or the window closing
        self._set(job, "awaiting_review", f"ما نشرته تلقائياً: {problem}. راجعه في نافذة المتصفح" if problem
                  else "الفيديو جاهز في تيك توك. راجعه واضغط «نشر» في نافذة المتصفح")
        end = time.time() + float(self.cfg.get("review_timeout_min", 30)) * 60
        while time.time() < end:
            if page.is_closed():
                self._set(job, "closed", "أُغلقت النافذة بدون تأكيد النشر")
                return
            if self._post_succeeded(page, frame):
                self._set(job, "posted", "تم النشر على تيك توك")
                return
            page.wait_for_timeout(1000)
        self._set(job, "closed", "انتهت مهلة المراجعة وأُغلقت النافذة")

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
