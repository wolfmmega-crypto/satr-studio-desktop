# PyInstaller spec: one-file windowed SatrStudio.exe with the UI and FFmpeg (bin/) bundled.
# Build: pyinstaller SatrStudio.spec --noconfirm   (GitHub Actions does this on every push to main)
from PyInstaller.utils.hooks import collect_submodules

datas = [("static", "static")]
import glob, os
for f in glob.glob("bin/*.exe") + glob.glob("bin/*.dll"):
    datas.append((f, "bin"))

hiddenimports = (["app.updater", "app.ai_engine", "app.autotune"] + collect_submodules("uvicorn") + collect_submodules("webview")
                 + ["multipart", "python_multipart", "h11"])

a = Analysis(["run.py"], pathex=["."], datas=datas, hiddenimports=hiddenimports,
             excludes=["tkinter", "matplotlib", "numpy", "PIL"], noarchive=False)
pyz = PYZ(a.pure)
exe = EXE(pyz, a.scripts, a.binaries, a.datas, [], name="SatrStudio", icon="icon.ico",
          console=False, upx=False, version="version.txt" if os.path.exists("version.txt") else None)
