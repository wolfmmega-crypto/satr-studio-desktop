"""In-app update: check the latest GitHub release of SatrStudio.exe, download it and swap the running exe."""
from __future__ import annotations

import hashlib
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request
from pathlib import Path

from .license import APP_VERSION

REPO = "wolfmmega-crypto/satr-studio-desktop"
ASSET = "SatrStudio.exe"
UA = {"User-Agent": f"SatrStudioDesktop/{APP_VERSION}", "Accept": "application/vnd.github+json"}

state = {"status": "idle", "progress": 0, "error": ""}


def _ver(v: str) -> tuple:
    return tuple(int(x) for x in v.lstrip("vV").split(".") if x.isdigit())


def check() -> dict:
    req = urllib.request.Request(f"https://api.github.com/repos/{REPO}/releases/latest", headers=UA)
    with urllib.request.urlopen(req, timeout=10) as r:
        rel = json.load(r)
    latest = rel.get("tag_name", "").lstrip("v")
    asset = next((a for a in rel.get("assets", []) if a.get("name") == ASSET), {})
    url = asset.get("browser_download_url", "")
    if not url.startswith(f"https://github.com/{REPO}/releases/download/"):
        url = ""
    digest = (asset.get("digest") or "").removeprefix("sha256:")
    return {"current": APP_VERSION, "latest": latest, "available": bool(url) and _ver(latest) > _ver(APP_VERSION),
            "url": url, "sha256": digest, "notes": (rel.get("body") or "")[:600], "can_install": bool(getattr(sys, "frozen", False))}


def _download_and_swap(url: str, sha256: str = "") -> None:
    try:
        exe = Path(sys.executable)
        new = exe.with_name(exe.stem + ".new.exe")
        state.update(status="downloading", progress=0, error="")
        h = hashlib.sha256()
        with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=60) as r, open(new, "wb") as f:
            total = int(r.headers.get("Content-Length") or 0)
            done = 0
            while chunk := r.read(1 << 16):
                f.write(chunk)
                h.update(chunk)
                done += len(chunk)
                if total:
                    state["progress"] = int(done * 100 / total)
        with open(new, "rb") as f:
            is_exe = f.read(2) == b"MZ"
        if not is_exe or new.stat().st_size < 5_000_000 or (sha256 and h.hexdigest() != sha256.lower()):
            new.unlink(missing_ok=True)
            raise RuntimeError("الملف اللي نزل ما يطابق النسخة الرسمية، ما ركّبته")
        state.update(status="restarting", progress=100)
        # a tiny script waits for this process to exit, swaps the exe and starts the new one
        bat = Path(tempfile.gettempdir()) / "satr_update.bat"
        bat.write_text(
            "@echo off\r\n"
            f":w\r\ntasklist /FI \"PID eq {os.getpid()}\" | find \"{os.getpid()}\" >nul && (timeout /t 1 /nobreak >nul & goto w)\r\n"
            f"move /y \"{new}\" \"{exe}\" >nul\r\n"
            f"start \"\" \"{exe}\"\r\n"
            "del \"%~f0\"\r\n", encoding="utf-8")
        subprocess.Popen(["cmd", "/c", str(bat)], creationflags=0x08000000 | 0x00000008)  # no window, detached
        time.sleep(0.8)
        os._exit(0)
    except Exception as e:  # noqa: BLE001
        state.update(status="error", error=str(e)[:300])


def install(url: str, sha256: str = "") -> dict:
    if not getattr(sys, "frozen", False):
        raise RuntimeError("التحديث التلقائي يشتغل في نسخة البرنامج (exe) بس")
    if state["status"] in ("downloading", "restarting"):
        return state
    threading.Thread(target=_download_and_swap, args=(url, sha256), daemon=True).start()
    return state
