"""سَطر · Satr Studio for Windows: starts the local engine (FastAPI + FFmpeg) and opens it in its own app window."""
from __future__ import annotations

import os
import socket
import subprocess
import sys
import threading
import time
import urllib.request
from pathlib import Path

if sys.version_info < (3, 9):
    sys.exit("Python 3.9+ is required.")

FROZEN = getattr(sys, "frozen", False)
if FROZEN and sys.stdout is None:  # windowed exe: no console
    sys.stdout = sys.stderr = open(os.devnull, "w", encoding="utf-8")
try:
    sys.stdout.reconfigure(encoding="utf-8")  # type: ignore[attr-defined]
except Exception:
    pass
os.chdir(os.path.dirname(sys.executable if FROZEN else os.path.abspath(__file__)))

if "--selfcheck" in sys.argv:  # CI: the bootloader found python3XX.dll in _internal and the engine imports
    import app.main  # noqa: F401

    _ui = Path(app.main.STATIC_DIR)
    _html = (_ui / "index.html").read_text(encoding="utf-8")
    _need = ["app.js", "app.css", "studio.css", "identity.css", "studio.js", "logo.svg", "fonts"]
    if "sxProcess" not in _html or "sxExport" not in _html or not all((_ui / n).exists() for n in _need):
        sys.exit(3)  # the bundled UI is missing or is not the 3-column SATR STUDIO screen
    sys.exit(0)

HOST = "127.0.0.1"
PORT = int(os.environ.get("SATR_PORT", "8765"))
TITLE = "سَطر · Satr Studio"


def free_port(start: int) -> int:
    for port in range(start, start + 50):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            if s.connect_ex((HOST, port)) != 0:
                return port
    return start


def serve(port: int) -> None:
    import uvicorn

    from app.main import app

    # explicit loop/http so PyInstaller does not need uvicorn's dynamic imports
    uvicorn.run(app, host=HOST, port=port, log_level="warning", loop="asyncio", http="h11", ws="none",
                log_config=None)


def wait_ready(url: str, timeout: float = 30) -> bool:
    end = time.time() + timeout
    while time.time() < end:
        try:
            with urllib.request.urlopen(url + "/", timeout=2):  # the page itself: no FFmpeg work behind it
                return True
        except Exception:
            time.sleep(0.1)
    return False


SPLASH = """<!doctype html><html dir="rtl"><head><meta charset="utf-8"><style>
html,body{margin:0;height:100%;background:#121713;color:#EFE7D6;font-family:'Segoe UI',Tahoma,sans-serif;display:grid;place-items:center}
.b{text-align:center}.t{font-size:30px;font-weight:600;letter-spacing:.5px}.s{margin-top:8px;font-size:13px;color:#A6A192}
.bar{margin:22px auto 0;width:180px;height:3px;border-radius:9px;background:rgba(255,255,255,.08);overflow:hidden}
.bar i{display:block;height:100%;width:40%;border-radius:9px;background:#D4AF37;animation:m 1s ease-in-out infinite alternate}
@keyframes m{from{transform:translateX(-30%)}to{transform:translateX(180%)}}</style></head>
<body><div class="b"><div class="t">سَطر</div><div class="s">Satr Studio</div><div class="bar"><i></i></div></div></body></html>"""


def reset_webview_cache(storage: str) -> None:
    """WebView2 keeps cached pages, scripts and styles between versions. Clear only those caches (never
    localStorage or cookies) the first time a new version starts, so the UI always matches the engine."""
    try:
        from app.license import APP_VERSION
    except Exception:
        return
    root = Path(storage)
    mark = root / "ui-version.txt"
    try:
        if mark.read_text(encoding="utf-8").strip() == APP_VERSION:
            return
    except OSError:
        pass
    import shutil

    for prof in root.glob("EBWebView/*"):
        for name in ("Cache", "Code Cache", "GPUCache", "Service Worker"):
            shutil.rmtree(prof / name, ignore_errors=True)
    try:
        root.mkdir(parents=True, exist_ok=True)
        mark.write_text(APP_VERSION, encoding="utf-8")
    except OSError:
        pass


def open_installed_copy() -> bool:
    """An old portable SatrStudio.exe hands over to the installed app (the fast one), if there is one."""
    if not FROZEN or (Path(sys.executable).parent / "_internal").is_dir():
        return False
    from app.updater import INSTALLED_EXE

    if INSTALLED_EXE.is_file():
        subprocess.Popen([str(INSTALLED_EXE)], close_fds=True)
        return True
    return False


def main() -> None:
    if open_installed_copy():
        return
    port = free_port(PORT)
    url = f"http://{HOST}:{port}"
    threading.Thread(target=serve, args=(port,), daemon=True).start()

    if "--browser" not in sys.argv:
        try:
            import webview  # pywebview: Edge WebView2 on Windows

            # the window opens at once with a splash; the studio loads into it as soon as the engine answers
            win = webview.create_window(TITLE, html=SPLASH, width=1440, height=900, min_size=(1024, 680),
                                        background_color="#121713")

            def boot() -> None:
                wait_ready(url)
                win.load_url(url)

            storage = os.path.join(os.environ.get("APPDATA", "."), "SatrStudio", "webview")
            reset_webview_cache(storage)
            webview.start(boot, private_mode=False, storage_path=storage)
            from app import updater

            updater.apply_on_exit()  # a downloaded update installs silently after the window closes
            return
        except Exception as exc:  # no WebView2 runtime etc.: fall back to the default browser
            print(f"  App window unavailable ({exc}); opening the browser instead")

    wait_ready(url)
    import webbrowser

    webbrowser.open(url)
    print(f"  -> {url}   (Ctrl+C to stop)")
    try:
        while True:
            time.sleep(3600)
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
