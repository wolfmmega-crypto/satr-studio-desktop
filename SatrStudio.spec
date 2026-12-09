# PyInstaller spec, two outputs from one analysis:
#  dist/SatrStudio/            folder build (instant start, nothing to unpack): packed by installer/SatrStudio.iss
#  dist/SatrStudio-Portable.exe one-file build, kept so old copies can update themselves into the installed app
# Build: pyinstaller SatrStudio.spec --noconfirm   (GitHub Actions does this on every push to main)
from PyInstaller.utils.hooks import collect_data_files, collect_submodules

datas = [("static", "static"), ("satr-chrome-extension", "satr-chrome-extension"),
         ("satr-uploader-extension", "satr-uploader-extension")]
import glob, os
for f in glob.glob("bin/*.exe") + glob.glob("bin/*.dll"):
    datas.append((f, "bin"))
datas += collect_data_files("playwright")  # Playwright's driver (node + package) for TikTok Studio posting

hiddenimports = (["app.updater", "app.ai_engine", "app.autotune", "app.verify", "app.tiktok",
                  "app.mp4_enhance", "app.broadcast"] + collect_submodules("app.fps_engine") + collect_submodules("playwright") + collect_submodules("uvicorn") + collect_submodules("webview") + collect_submodules("yt_dlp")
                 + ["multipart", "python_multipart", "h11"])

a = Analysis(["run.py"], pathex=["."], datas=datas, hiddenimports=hiddenimports,
             excludes=["tkinter", "matplotlib", "numpy", "PIL"], noarchive=False)
pyz = PYZ(a.pure)
ver = "version.txt" if os.path.exists("version.txt") else None

app_exe = EXE(pyz, a.scripts, [], exclude_binaries=True, name="SatrStudio", icon="icon.ico",
              console=False, upx=False, version=ver)
COLLECT(app_exe, a.binaries, a.datas, name="SatrStudio", upx=False)

portable = EXE(pyz, a.scripts, a.binaries, a.datas, [], name="SatrStudio-Portable", icon="icon.ico",
               console=False, upx=False, version=ver)
