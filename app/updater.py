"""Silent auto-update from GitHub Releases.

The app is installed per user (Inno Setup, %LOCALAPPDATA%\\Programs\\Satr Studio), so an update is just the new
SatrStudio-Setup.exe run with /VERYSILENT: no admin prompt, no wizard. A background thread checks the latest release,
downloads the installer, checks its SHA-256 against the release, and keeps it ready. It is installed when the window
closes (apply_on_exit), or at once when the user presses the update button (install). Old portable SatrStudio.exe
copies use the same path: they install the app once, and from then on hand over to it (run.py).
"""
from __future__ import annotations

import hashlib
import json
import os
import subprocess
import sys
import threading
import time
import urllib.request
from pathlib import Path

from .license import APP_VERSION

REPO = "wolfmmega-crypto/satr-studio-desktop"
SETUP_ASSET = "SatrStudio-Setup.exe"
UA = {"User-Agent": f"SatrStudioDesktop/{APP_VERSION}", "Accept": "application/vnd.github+json"}
FROZEN = bool(getattr(sys, "frozen", False))
INSTALL_DIR = Path(os.environ.get("LOCALAPPDATA") or Path.home() / "AppData" / "Local") / "Programs" / "Satr Studio"
INSTALLED_EXE = INSTALL_DIR / "SatrStudio.exe"
CHECK_EVERY = 6 * 3600
# an old one-file exe (no _internal folder beside it): it installs the fast app once, then hands over to it
PORTABLE = FROZEN and not (Path(sys.executable).parent / "_internal").is_dir()

state = {"status": "idle", "progress": 0, "error": "", "version": "", "file": ""}
_lock = threading.Lock()


def _ver(v: str) -> tuple:
    return tuple(int(x) for x in v.lstrip("vV").split(".") if x.isdigit())


def _dl_dir() -> Path:
    from .config import user_data_dir

    d = user_data_dir() / "updates"
    d.mkdir(parents=True, exist_ok=True)
    return d


def check() -> dict:
    req = urllib.request.Request(f"https://api.github.com/repos/{REPO}/releases/latest", headers=UA)
    with urllib.request.urlopen(req, timeout=10) as r:
        rel = json.load(r)
    latest = rel.get("tag_name", "").lstrip("v")
    asset = next((a for a in rel.get("assets", []) if a.get("name") == SETUP_ASSET), {})
    url = asset.get("browser_download_url", "")
    if not url.startswith(f"https://github.com/{REPO}/releases/download/"):
        url = ""
    digest = (asset.get("digest") or "").removeprefix("sha256:")
    return {"current": APP_VERSION, "latest": latest, "available": bool(url) and _ver(latest) > _ver(APP_VERSION),
            "url": url, "sha256": digest, "notes": (rel.get("body") or "")[:600], "can_install": FROZEN,
            "ready": state["status"] == "ready" and state["version"] == latest}


def _download(info: dict) -> None:
    """Fetch the installer next to the user's data, verified, and mark it ready."""
    target = _dl_dir() / f"SatrStudio-Setup-{info['latest']}.exe"
    part = target.with_suffix(".part")
    state.update(status="downloading", progress=0, error="", version=info["latest"])
    h = hashlib.sha256()
    with urllib.request.urlopen(urllib.request.Request(info["url"], headers=UA), timeout=60) as r, open(part, "wb") as f:
        total = int(r.headers.get("Content-Length") or 0)
        done = 0
        while chunk := r.read(1 << 16):
            f.write(chunk)
            h.update(chunk)
            done += len(chunk)
            if total:
                state["progress"] = int(done * 100 / total)
    with open(part, "rb") as f:
        is_exe = f.read(2) == b"MZ"
    if not is_exe or part.stat().st_size < 5_000_000 or not info["sha256"] or h.hexdigest() != info["sha256"].lower():
        part.unlink(missing_ok=True)
        raise RuntimeError("الملف اللي نزل ما يطابق النسخة الرسمية، ما ركّبته")
    os.replace(part, target)
    for old in _dl_dir().glob("SatrStudio-Setup-*.exe"):  # keep only the newest installer
        if old != target:
            old.unlink(missing_ok=True)
    state.update(status="ready", progress=100, file=str(target))


def fetch_if_new() -> dict:
    with _lock:
        info = check()
        migrate = PORTABLE and bool(info["url"]) and not INSTALLED_EXE.is_file()
        if (info["available"] or migrate) and FROZEN and not info["ready"]:
            try:
                _download(info)
            except Exception as e:  # noqa: BLE001
                state.update(status="error", error=str(e)[:300])
        info["ready"] = state["status"] == "ready" and state["version"] == info["latest"]
        return info


def _background() -> None:
    time.sleep(20)  # let the app settle first
    while True:
        try:
            fetch_if_new()
        except Exception:  # offline: try again later
            pass
        time.sleep(CHECK_EVERY)


def start_background() -> None:
    if FROZEN:
        threading.Thread(target=_background, daemon=True, name="satr-updater").start()


def _run_setup(relaunch: bool) -> bool:
    f = Path(state.get("file") or "")
    if state["status"] != "ready" or not f.is_file():
        return False
    args = [str(f), "/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART", "/CLOSEAPPLICATIONS", "/SP-"]
    if relaunch:
        args.append("/relaunch=1")
    subprocess.Popen(args, close_fds=True, creationflags=0x00000008 if os.name == "nt" else 0)  # detached
    state["status"] = "installing"
    return True


def apply_on_exit() -> None:
    """Called when the window closes: install a downloaded update quietly, the next launch is the new version."""
    _run_setup(relaunch=False)


def install(url: str = "", sha256: str = "") -> dict:
    """Update button: download now if needed, then install silently and reopen the app."""
    if not FROZEN:
        raise RuntimeError("التحديث التلقائي يشتغل في نسخة البرنامج (exe) بس")
    if state["status"] == "installing" or state.get("install_requested"):
        return state
    state["install_requested"] = True

    def go() -> None:
        try:
            # the background thread may already be downloading this version: wait for it (max 15 min)
            end = time.time() + 900
            while state["status"] == "downloading" and time.time() < end:
                time.sleep(0.5)
            if state["status"] == "downloading":
                raise RuntimeError("التنزيل علّق، جرّب مرة ثانية")
            fetch_if_new()
            if _run_setup(relaunch=True):
                time.sleep(0.8)
                os._exit(0)
            elif state["status"] != "error":
                state.update(status="error", error="ما لقيت ملف التحديث، جرّب مرة ثانية")
        except Exception as e:  # noqa: BLE001
            state.update(status="error", error=str(e)[:300])
        finally:
            state["install_requested"] = False

    threading.Thread(target=go, daemon=True).start()
    return state
