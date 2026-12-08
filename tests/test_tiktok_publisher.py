"""TikTok Studio publisher against a local mock of the upload page (no network, headless Chromium).

Covers: first post with no saved session (the sign-in window opens by itself), reuse of session/state.json,
a saved session the site no longer accepts, a missing page element (diagnostic screenshot), and the
temporary folders being removed every time."""
import glob
import http.server
import os
import subprocess
import sys
import tempfile
import threading
from pathlib import Path
from urllib.parse import urlparse

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
pytest.importorskip("playwright.sync_api")

UPLOAD = """<!doctype html><html><body><h1>TikTok Studio (mock)</h1>
<input type=file accept="video/*" id=f><div contenteditable="true" id=cap></div><div id=prog></div>%s
<script>
const btn = document.querySelector('[data-e2e=post_video_button]');
f.onchange = async () => {
  prog.innerHTML = '<div role=progressbar aria-valuenow=10>Uploading</div>';
  const fd = new FormData(); fd.append('video', f.files[0]);
  await fetch('/mock-upload', {method: 'POST', body: fd});
  await new Promise(r => setTimeout(r, 1200));
  prog.innerHTML = '<span>Uploaded</span>';
  if (btn) btn.disabled = false;
};
if (btn) btn.onclick = async () => { await fetch('/mock-caption', {method: 'POST', body: cap.innerText});
  location.href = '/tiktokstudio/content'; };
</script></body></html>"""


class Site:
    def __init__(self):
        self.valid, self.next_cookie, self.button, self.got = set(), "s1", True, {}
        site = self

        class H(http.server.BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def send(self, code, body="", extra=()):
                self.send_response(code)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                for k, v in extra:
                    self.send_header(k, v)
                self.end_headers()
                self.wfile.write(body.encode())

            def do_GET(self):
                path = urlparse(self.path).path
                cookie = dict(p.strip().partition("=")[::2] for p in (self.headers.get("Cookie") or "").split(";") if p.strip())
                if path == "/login":  # stands in for the user signing in by hand
                    return self.send(200, "<script>setTimeout(() => fetch('/do-login').then(() => location.href = '/tiktokstudio/upload'), 1500)</script>")
                if path == "/do-login":
                    site.got["logins"] = site.got.get("logins", 0) + 1
                    site.valid.add(site.next_cookie)
                    return self.send(200, "ok", [("Set-Cookie", f"sessionid={site.next_cookie}; Path=/; Max-Age=86400")])
                if path == "/tiktokstudio/upload":
                    if cookie.get("sessionid") not in site.valid:
                        return self.send(302, extra=[("Location", "/login")])
                    btn = '<button data-e2e="post_video_button" disabled>Post</button>' if site.button else ""
                    return self.send(200, UPLOAD % btn)
                if path == "/tiktokstudio/content":
                    return self.send(200, '<div data-e2e="post_success">Your video has been posted</div>')
                self.send(404)

            def do_POST(self):
                body = self.rfile.read(int(self.headers.get("Content-Length") or 0))
                if self.path == "/mock-upload":
                    site.got["upload_bytes"] = len(body)
                if self.path == "/mock-caption":
                    site.got["caption"] = body.decode()
                self.send(200, "ok")

        self.srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()
        self.base = f"http://127.0.0.1:{self.srv.server_address[1]}"


@pytest.fixture()
def env(tmp_path, monkeypatch):
    monkeypatch.setenv("SATR_BROWSER_HEADLESS", "1")
    monkeypatch.setenv("SATR_BROWSER_BUNDLED", "1")
    from app import tiktok
    from app.config import CONFIG

    site = Site()
    monkeypatch.setitem(CONFIG, "tiktok", dict(CONFIG["tiktok"], login_url=site.base + "/login",
                                               upload_url=site.base + "/tiktokstudio/upload", cookie_url=site.base))
    monkeypatch.setattr(tiktok, "SESSION_DIR", tmp_path / "session")
    monkeypatch.setattr(tiktok, "STATE_JSON", tmp_path / "session" / "state.json")
    monkeypatch.setattr(tiktok, "SCREENSHOT_DIR", tmp_path / "screenshots")
    monkeypatch.setattr(tiktok, "LEGACY_PROFILE", tmp_path / "tiktok_session")
    video = tmp_path / "clip.mp4"
    subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=320x568:rate=30", "-t", "1",
                    "-c:v", "libx264", str(video)], check=True)
    yield site, tiktok, video, tmp_path
    site.srv.shutdown()


def _post(tiktok, video, name):
    from app.models import Settings

    before = set(glob.glob(os.path.join(tempfile.gettempdir(), "satr_*")))
    job = {"id": name, "output_path": str(video), "settings": Settings(caption="تجربة #satr", post_mode="publish")}
    err = None
    try:
        tiktok.poster._post(job)
    except tiktok.TikTokError as e:
        err = str(e)
    leftover = set(glob.glob(os.path.join(tempfile.gettempdir(), "satr_*"))) - before
    return job, err, leftover


def test_sign_in_then_reuse_then_expiry(env):
    site, tiktok, video, _ = env
    size = video.stat().st_size

    job, err, left = _post(tiktok, video, "first")
    assert err is None and job["post_status"] == "posted" and not left
    assert site.got["logins"] == 1 and site.got["upload_bytes"] > size and site.got["caption"] == "تجربة #satr"
    assert tiktok.STATE_JSON.exists() and tiktok.poster.status()["linked"]

    site.got.clear()
    job, err, left = _post(tiktok, video, "reuse")
    assert err is None and job["post_status"] == "posted" and not left
    assert site.got.get("logins", 0) == 0  # state.json was enough

    site.got.clear()
    site.valid.clear()  # the site no longer accepts the saved session
    site.next_cookie = "s2"
    job, err, left = _post(tiktok, video, "expired")
    assert err is None and job["post_status"] == "posted" and not left
    assert site.got["logins"] == 1


def test_missing_element_leaves_a_screenshot(env, monkeypatch):
    site, tiktok, video, tmp = env
    site.valid.add("s1")
    site.button = False
    orig = tiktok.TikTokPoster._find_in_frames
    monkeypatch.setattr(tiktok.poster, "_find_in_frames", lambda page, sel, t: orig(tiktok.poster, page, sel, min(t, 4)))
    job, err, left = _post(tiktok, video, "nobutton")
    assert err and "لم يتم العثور على زر النشر" in err
    shots = list((tmp / "screenshots").glob("*_nobutton_post_button.png"))
    assert shots and shots[0].stat().st_size > 1000
    assert not left
