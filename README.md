# سَطر · Satr Studio for Windows (`SatrStudio.exe`)

Windows version of Satr Studio: a standalone app window (pywebview + Edge WebView2) over a local FastAPI engine
that drives FFmpeg. Same dark Liquid Glass design, Arabic RTL.

## Download
Latest build: https://github.com/wolfmmega-crypto/satr-studio-desktop/releases/latest/download/SatrStudio.exe

## Features
- **NVIDIA acceleration:** `h264_nvenc` / `hevc_nvenc` / `av1_nvenc` (RTX 40+). Falls back to the CPU automatically (libx264 / libx265 / SVT-AV1) if NVENC is missing or fails.
- **License:** the same `SATR-XXXX-XXXX-XXXX` codes as the website, checked by the admin API (`/api/activate`, `/api/verify`, `/api/plan`), bound to this PC's hardware ID (HWID, from the Windows MachineGuid). Suspending, deleting or resetting the devices of a code in the admin panel locks the app at its next check (at start, every 15 min and before each job). It works offline for 3 days after the last check.
- **Presets:** TikTok Ultra Crisp (1080p 60fps) · 4K 60fps Showcase · 120fps Smooth Motion · Fast HQ · AV1 Efficient · 2K HEVC Master.
- **SATR FPS Engine** (`app/fps_engine`, see [docs/fps-engine.md](docs/fps-engine.md)): frame-accurate 60 / 120 fps exports for gaming clips in three modes: Native FPS Preservation, High FPS Motion Enhancement (motion-compensated interpolation) and AI Frame Interpolation (RIFE). It detects and corrects CFR / VFR from the real packet timestamps, encodes H.264 / H.265 on x264 / x265 or NVENC, and reads every output back to check the declared rate against the measured rate, frame count, PTS / DTS order and colour tags. It never changes the frame rate in the metadata alone. Also includes an upload simulation lab and a benchmark: `python -m app.fps_engine.bench`.
- **SATR workflows and Gaming Quality Research Lab** (see [docs/research-lab.md](docs/research-lab.md)): Turbo (verified stream copy), Turbo Safe (copy what fits, re-encode the rest, fall back when a check fails), Studio, Native Preservation (same frames, timestamps, HDR / colour metadata), Gaming Motion (minterpolate / RIFE, motion blur, ghosting and warping detection) and TikTok Preparation (upload-ready file plus manual upload steps). Also includes a file diagnosis that explains why a mode can't run, a synchronized before / after preview, and `python -m app.fps_engine.research`, which compares 30 / 60 / 120 fps, Native, minterpolate and RIFE on the same gameplay clip under configurable compression presets. The presets are assumptions for experiments and do not reproduce TikTok's encoder.
- **Looks:** Gaming Vibrant · Cinema Teal & Orange · Crisp Clean · Dark Moody. Also denoise (hqdn3d / nlmeans), sharpen, saturation, contrast, brightness and HDR → SDR. Live before/after preview.
- **Auto Post to TikTok:** Playwright drives the installed Edge or Chrome. You log in once; the session is kept in `%APPDATA%\SatrStudio\tiktok_session`. The app can stop for review or post directly. If TikTok changes its page, edit `tiktok.selectors` in `client_config.json` next to the exe.
  Note: TikTok's terms do not allow unofficial automation. The official route is the Content Posting API.

## Where things go
- Processed videos: `%USERPROFILE%\Videos\Satr Studio\outputs`
- License and settings: `%APPDATA%\SatrStudio` and `client_config.json`, created next to the exe on first run (`API_BASE_URL` points to the admin site).

## Build
Every push to `main` runs `.github/workflows/build-exe.yml` on GitHub Actions:
1. Downloads FFmpeg 7.1 (GPL, shared, NVENC) from BtbN/FFmpeg-Builds into `bin/`.
2. Runs a smoke test.
3. Builds `dist/SatrStudio.exe` with PyInstaller (`SatrStudio.spec`, one file, FFmpeg included).
4. Publishes a GitHub Release `v2.0.<run>` with `SatrStudio.exe` attached.

The public download link only works if this repository is **public**; release files in private repositories need a GitHub login.

Run from source: `start.bat`, or `python run.py` (`--browser` opens the default browser instead of the app window).

FFmpeg is GPL-licensed (https://ffmpeg.org, builds from https://github.com/BtbN/FFmpeg-Builds).
