"""سَطر · Satr Studio for Windows: starts the local engine (FastAPI + FFmpeg) and opens it in its own app window."""
from __future__ import annotations

import os
import socket
import sys
import threading
import time
import urllib.request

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
            with urllib.request.urlopen(url + "/api/system", timeout=2):
                return True
        except Exception:
            time.sleep(0.2)
    return False


def main() -> None:
    from app.ffmpeg_utils import toolchain

    info = toolchain.detect()
    print(f"\n  {TITLE}")
    if info["ok"]:
        nv = info["nvenc"]
        print(f"  FFmpeg {info['version']}  ·  NVENC h264={nv['h264']} hevc={nv['hevc']} av1={nv['av1']}  {info.get('gpu') or ''}")
    else:
        print(f"  FFmpeg not found ({info.get('error')})")

    port = free_port(PORT)
    url = f"http://{HOST}:{port}"
    threading.Thread(target=serve, args=(port,), daemon=True).start()
    wait_ready(url)

    if "--browser" not in sys.argv:
        try:
            import webview  # pywebview: Edge WebView2 on Windows

            webview.create_window(TITLE, url, width=1440, height=900, min_size=(1024, 680), background_color="#07080c")
            webview.start(private_mode=False, storage_path=os.path.join(os.environ.get("APPDATA", "."), "SatrStudio", "webview"))
            return  # window closed: exit (server thread is a daemon)
        except Exception as exc:  # no WebView2 runtime etc.: fall back to the default browser
            print(f"  App window unavailable ({exc}); opening the browser instead")

    import webbrowser

    webbrowser.open(url)
    print(f"  ➜ {url}   (Ctrl+C to stop)")
    try:
        while True:
            time.sleep(3600)
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
