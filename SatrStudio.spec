# PyInstaller spec, two outputs from one analysis:
#  dist/SatrStudio/            folder build (instant start, nothing to unpack): packed by installer/SatrStudio.iss
#  dist/SatrStudio-Portable.exe one-file build, kept so old copies can update themselves into the installed app
# Build: pyinstaller SatrStudio.spec --noconfirm   (GitHub Actions does this on every push to main)
import sys
from PyInstaller.utils.hooks import collect_data_files, collect_submodules

CONTENTS = "_internal"  # onedir runtime folder beside SatrStudio.exe: the bootloader loads python3XX.dll from here
PYDLL = f"python{sys.version_info.major}{sys.version_info.minor}.dll"  # python312.dll on the 3.12 CI runner

datas = [("static", "static"), ("satr-chrome-extension", "satr-chrome-extension"),
         ("satr-uploader-extension", "satr-uploader-extension")]
import glob, os
for f in glob.glob("bin/*.exe") + glob.glob("bin/*.dll"):
    datas.append((f, "bin"))
datas += collect_data_files("playwright")  # Playwright's driver (node + package) for TikTok Studio posting

hiddenimports = (["app.updater", "app.ai_engine", "app.autotune", "app.verify", "app.tiktok",
                  "app.mp4_enhance", "app.broadcast", "app.satr_lite"] + collect_submodules("app.fps_engine") + collect_submodules("playwright") + collect_submodules("uvicorn") + collect_submodules("webview") + collect_submodules("yt_dlp")
                 + ["multipart", "python_multipart", "h11"])

a = Analysis(["run.py"], pathex=["."], datas=datas, hiddenimports=hiddenimports,
             excludes=["tkinter", "matplotlib", "numpy", "PIL"], noarchive=False)
# The Python DLL and the VC runtime must ship in _internal, or the exe stops at
# "Failed to load Python DLL ...\_internal\python312.dll". PyInstaller normally collects them; add any it missed.
if os.name == "nt":
    have = {os.path.basename(t[0]).lower() for t in a.binaries}
    for name in (PYDLL, "python3.dll", "vcruntime140.dll", "vcruntime140_1.dll"):
        src = os.path.join(sys.base_prefix, name)
        if name.lower() not in have and os.path.isfile(src):
            a.binaries.append((name, src, "BINARY"))
    if PYDLL.lower() not in {os.path.basename(t[0]).lower() for t in a.binaries}:
        raise SystemExit(f"{PYDLL} not found in {sys.base_prefix}: cannot build a working exe")

pyz = PYZ(a.pure)
ver = "version.txt" if os.path.exists("version.txt") else None

app_exe = EXE(pyz, a.scripts, [], exclude_binaries=True, name="SatrStudio", icon="icon.ico",
              console=False, upx=False, version=ver, contents_directory=CONTENTS)
COLLECT(app_exe, a.binaries, a.datas, name="SatrStudio", upx=False)

# fail the build here, not on the user's machine, if the folder app is missing its runtime
if os.name == "nt":
    _rt = os.path.join(DISTPATH, "SatrStudio", CONTENTS)
    _missing = [n for n in (PYDLL, "base_library.zip") if not os.path.exists(os.path.join(_rt, n))]
    if _missing:
        raise SystemExit(f"folder build is missing {_missing} in {_rt}")

portable = EXE(pyz, a.scripts, a.binaries, a.datas, [], name="SatrStudio-Portable", icon="icon.ico",
               console=False, upx=False, version=ver)
