# SATR FPS Engine

Frame-accurate 60 / 120 fps exports for gaming clips (`app/fps_engine`).

**The rule:** every frame in an output is either a frame the source really has or a frame an
interpolator generated. The engine never relabels the frame rate in the metadata alone: it does not
rescale timescales, use `-itsscale`, use timing bitstream filters or set `-r` on the input. Every
export is read back, and the job fails its checks if the declared rate, the measured rate and the
frame count disagree. Nothing here claims to bypass a platform's re-encoding.

## Modes

| mode | what it does | output rate |
|---|---|---|
| `native`: Native FPS Preservation | Re-times a CFR source onto an exact grid at its own rate, adding or removing no frame. Makes a VFR source CFR at its capture rate with the `fps` filter, which places frames by their real timestamps. Reduces the rate only by dropping frames (`framestep` for integer ratios). | ≤ the source's real rate |
| `motion`: High FPS Motion Enhancement | Native correction, then motion-compensated interpolation (`minterpolate` mci / aobmc / bidir, scene-change detection on). CPU only. | 60 or 120 |
| `ai`: AI Frame Interpolation | Native correction and frames at the output size, then RIFE 4.26 (`rife-ncnn-vulkan`, the same engine the app's Silk feature downloads) draws the in-between frames on the GPU. | 60 or 120 |

If the source is already at or above the target rate, `motion` and `ai` generate nothing and say so in the job notes.

## Pipeline details

- **CFR / VFR detection** (`timing.analyze_timing`): reads every video packet's PTS / DTS / duration in time-base ticks, sorts by PTS, and finds the capture clock. This is the shortest interval that the other intervals are whole multiples of. A recorder that dropped 40% of its frames is still read as a 60 fps clock, not as 30. The result is classed as `cfr`, `near_cfr` (≤1% of intervals off the grid) or `vfr`. The report also includes interval σ / min / max, long and short gaps, duplicate PTS, DTS back-steps and PTS < DTS.
- **Repeated frames** (`timing.effective_motion_fps`): `mpdecimate` counts frames that differ from the previous one. A 60 fps file made by doubling 30 fps footage measures about 30 here. Static scenes also count as repeats, so it is shown as information only.
- **PTS / DTS and A/V sync:** `setpts=PTS-STARTPTS`, frames placed on the output grid by the filter graph, `-fps_mode cfr -r <rate>` on the output, and an MP4 track timescale with a whole number of ticks per frame (`timing.frame_ticks`). Audio uses `aresample=async=1:first_pts=0` and `-avoid_negative_ts make_zero`. For interpolated output, the last source frame is held for its own interval, so video and audio end together.
- **Scaling and chroma:** Lanczos with `accurate_rnd+full_chroma_int+full_chroma_inp`, an explicit input matrix, BT.709 limited-range output, 4:2:0 and square pixels. Untagged HD sources are read as BT.709. swscale's default would treat them as BT.601 and shift saturated colours. In the benchmark that one detail cost 16 dB PSNR before it was fixed. HDR (PQ / HLG) is tone-mapped to SDR with zscale when available. Interpolation runs at the smaller of the source and output sizes.
- **Gaming Denoise** (`pipeline.DENOISE`, option `denoise`): `off` (default) adds no filter. `light` is `hqdn3d=2.0:1.5:3.0:2.5`. `deep` is `nlmeans=s=1.5:p=5:r=9` followed by `unsharp=5:5:0.25:5:5:0`. It runs on the source's own frames, before any rate change, interpolation or scaling. Temporal averagers (`atadenoise`, `tmix`, `tmedian`, `lagfun`) are never part of a level, which `denoise_filters` asserts. Motion blur is a separate switch and is the only place `tmix` is used. Measured on 480×480 gameplay with light added grain (`noise=alls=6:allf=t`), SSIM against the clean clip: off 0.952, light 0.958, deep 0.973. On very heavy grain (`alls=12`, 720×720) `nlmeans s=1.5` is too weak and the unsharp brings some grain back: deep scored 0.718 against off 0.746. So `deep` is for normal to high capture grain, not for extreme noise.
- **Encoders** (`profiles.py`): H.264 / H.265 on libx264 / libx265 (preset slow, CRF 16 / 18, VBV-capped, `aq-mode=3`) or on NVENC for RTX cards (`p7`, `tune hq`, VBR with CQ, `multipass fullres`, spatial and temporal AQ, B-frames as references, 32-frame lookahead). The H.264 level is computed from the macroblock rate: 4.2 for 1080p60, 5.1 for 1080p120. The keyframe interval is 2 s. If NVENC fails, the job retries on the CPU.
- **Validation** (`validate.validate`): CFR on the file, measured rate = target, declared `r_frame_rate` / `avg_frame_rate` = measured, frame count = duration × rate, header `nb_frames` = real packets, PTS / DTS order, interval jitter, audio / video duration, BT.709 tags, pixel format and resolution. The result is shown in the job card like the other ffprobe checks.

## Using it

- **App:** in the الألوان tab, set محرك الفريمات to الأصلي / حركة / RIFE, then pick 60 / 120 fps and H.264 / H.265. A finished job gets a مختبر الرفع button.
- **API:**
  - `GET /api/fps/capabilities`
  - `POST /api/fps/analyze {"file_id", "deep"}`
  - `POST /api/jobs` with `settings.fps_engine = {"mode", "target_fps", "codec", "encoder", "size", "fit", "quality", "motion_blur", "blur_strength", "denoise"}`
  - `POST /api/fps/lab {"job_id", "profiles": ["sim60"]}`
- **Benchmark:** `python -m app.fps_engine.bench --out bench_out --codecs h264,hevc --encoders cpu,gpu --lab sim60,sim30` writes `report.json` and `report.md`. Add `--input clip.mp4` to benchmark your own clip; the clip itself is then the reference.

## SATR workflows, diagnostics and the research lab

Six workflows (Turbo, Turbo Safe, Studio, Native Preservation, Gaming Motion, TikTok Preparation), the
diagnostic report, the artifact detectors, the configurable compression presets, the synchronized
preview and the Gaming Quality Research Lab are described with their measured results in
[research-lab.md](research-lab.md).

## Upload simulation lab

TikTok does not publish its transcoding settings, so the lab **does not reproduce TikTok**. It re-encodes each candidate with an *assumed* platform-like rung, for example `sim60` (1080×1920 H.264, ≤60 fps, about 4 Mbit/s) or `sim30` (≤30 fps, about 2.5 Mbit/s). It then scores every candidate against the same reference on the same clock. More presets (`1080p_hi`, `1080p_std`, `1080p_h265`, `720p`, `540p_low`) and custom rungs written as `WIDTHxHEIGHT@FPS:KBPS[:h264|hevc]` are listed in [research-lab.md](research-lab.md).

## Benchmark results

See the section below, generated on the development container: CPU only, 4 cores, FFmpeg 6.1 without libvmaf, no RIFE and no NVENC.

FFmpeg 6.1.1-3ubuntu5 · VMAF not in this FFmpeg build · RIFE not installed · NVENC {'h264': False, 'hevc': False, 'av1': False}

Reference: `master_120.mp4`

### Inputs

| input | timing | frames | avg fps | on-grid intervals | σ interval (ms) |
|---|---|---|---|---|---|
| master_120 | cfr | 240 | 120 | 100.0% | 0.0 |
| cap30 | cfr | 60 | 30 | 100.0% | 0.0 |
| cap60 | cfr | 120 | 60 | 100.0% | 0.0 |
| vfr60 | vfr | 86 | 43 | 60.0% | 8.165 |

### Exports

| run | encoder | frames (expected) | avg fps | declared | timing σ / on-grid | distinct fps | video kbps | VMAF | SSIM | PSNR | frame-repeat baseline SSIM / PSNR | speed (fps · ×realtime) | checks |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| native · 60 → 60 · h264 · cpu | libx264 | 120 (120) | 60 | 60/1 | 0.0 ms / 100.0% | 60 (120 distinct) | 20491.9 | n/a | 0.98194 | 44.147 | 0.99036 / 46.985 | 16.03 · 0.267× | pass |
| native · 60 → 60 · hevc · cpu | libx265 | 120 (120) | 60 | 60/1 | 0.0 ms / 100.0% | 60 (120 distinct) | 17694.8 | n/a | 0.97604 | 43.319 | 0.99036 / 46.985 | 5.72 · 0.095× | pass |
| native · VFR 60 → CFR 60 · h264 · cpu | libx264 | 120 (120) | 60 | 60/1 | 0.0 ms / 100.0% | 43 (86 distinct) | 20431.4 | n/a | 0.85962 | 27.156 | 0.86509 / 27.174 | 13.69 · 0.228× | pass |
| native · VFR 60 → CFR 60 · hevc · cpu | libx265 | 120 (120) | 60 | 60/1 | 0.0 ms / 100.0% | 43 (86 distinct) | 17778.2 | n/a | 0.85637 | 27.145 | 0.86509 / 27.174 | 5.36 · 0.089× | pass |
| motion · 30 → 60 · h264 · cpu | libx264 | 120 (120) | 60 | 60/1 | 0.0 ms / 100.0% | 59.5 (119 distinct) | 45477.7 | n/a | 0.81933 | 28.514 | 0.77578 / 24.793 | 0.94 · 0.016× | pass |
| motion · 30 → 60 · hevc · cpu | libx265 | 120 (120) | 60 | 60/1 | 0.0 ms / 100.0% | 59.5 (119 distinct) | 31882.4 | n/a | 0.82111 | 28.571 | 0.77578 / 24.793 | 0.83 · 0.014× | pass |
| motion · 60 → 120 · h264 · cpu | libx264 | 240 (240) | 120 | 120/1 | 0.0 ms / 100.0% | 119.5 (239 distinct) | 26020.3 | n/a | 0.89314 | 32.715 | 0.7877 / 26.132 | 1.17 · 0.01× | pass |
| motion · 60 → 120 · hevc · cpu | libx265 | 240 (240) | 120 | 120/1 | 0.0 ms / 100.0% | 119.5 (239 distinct) | 19829.8 | n/a | 0.88787 | 32.668 | 0.7877 / 26.132 | 1.06 · 0.009× | pass |
| ai · 30 → 60 · h264 · cpu | skipped: AI mode needs the RIFE engine (installed with Prism/Silk from the app's AI tab) | | | | | | | | | | | | |
| ai · 30 → 60 · hevc · cpu | skipped: AI mode needs the RIFE engine (installed with Prism/Silk from the app's AI tab) | | | | | | | | | | | | |
| ai · 60 → 120 · h264 · cpu | skipped: AI mode needs the RIFE engine (installed with Prism/Silk from the app's AI tab) | | | | | | | | | | | | |
| ai · 60 → 120 · hevc · cpu | skipped: AI mode needs the RIFE engine (installed with Prism/Silk from the app's AI tab) | | | | | | | | | | | | |

### Upload simulation lab

> Simulated re-encode with assumed settings; TikTok's real pipeline is not public.

##### sim60: assumed 1080p H.264, ≤60 fps, ~4 Mbps

| candidate | before: kbps · SSIM · PSNR · VMAF | after: fps · frames · kbps | after: SSIM · PSNR · VMAF |
|---|---|---|---|
| native · 60 → 60 · h264 · cpu | 20491.9 · 0.98194 · 44.147 · n/a | 60 · 120 · 3261.7 | 0.82169 · 33.962 · n/a |
| native · 60 → 60 · hevc · cpu | 17694.8 · 0.97604 · 43.319 · n/a | 60 · 120 · 3260.0 | 0.82024 · 33.804 · n/a |
| native · VFR 60 → CFR 60 · h264 · cpu | 20431.4 · 0.85962 · 27.156 · n/a | 60 · 120 · 3251.1 | 0.77068 · 26.799 · n/a |
| native · VFR 60 → CFR 60 · hevc · cpu | 17778.2 · 0.85637 · 27.145 · n/a | 60 · 120 · 3265.6 | 0.76966 · 26.794 · n/a |
| motion · 30 → 60 · h264 · cpu | 45477.7 · 0.81933 · 28.514 · n/a | 60 · 120 · 3590.0 | 0.74023 · 27.981 · n/a |
| motion · 30 → 60 · hevc · cpu | 31882.4 · 0.82111 · 28.571 · n/a | 60 · 120 · 3596.3 | 0.74069 · 28.017 · n/a |
| motion · 60 → 120 · h264 · cpu | 26020.3 · 0.89314 · 32.715 · n/a | 60 · 120 · 3308.4 | 0.82022 · 33.979 · n/a |
| motion · 60 → 120 · hevc · cpu | 19829.8 · 0.88787 · 32.668 · n/a | 60 · 120 · 3328.5 | 0.82096 · 34.061 · n/a |
| cap30 (upload as-is) | 26238.7 · 0.99278 · 48.373 · n/a | 30 · 60 · 3436.8 | 0.73126 · 24.739 · n/a |
| cap60 (upload as-is) | 26861.8 · 0.99036 · 46.985 · n/a | 60 · 120 · 3313.1 | 0.82298 · 33.936 · n/a |

##### sim30: assumed 1080p H.264, ≤30 fps, ~2.5 Mbps

| candidate | before: kbps · SSIM · PSNR · VMAF | after: fps · frames · kbps | after: SSIM · PSNR · VMAF |
|---|---|---|---|
| native · 60 → 60 · h264 · cpu | 20491.9 · 0.98194 · 44.147 · n/a | 30 · 60 · 2044.6 | 0.79819 · 32.339 · n/a |
| native · 60 → 60 · hevc · cpu | 17694.8 · 0.97604 · 43.319 · n/a | 30 · 60 · 2048.6 | 0.80383 · 32.757 · n/a |
| native · VFR 60 → CFR 60 · h264 · cpu | 20431.4 · 0.85962 · 27.156 · n/a | 30 · 60 · 1977.5 | 0.75139 · 26.563 · n/a |
| native · VFR 60 → CFR 60 · hevc · cpu | 17778.2 · 0.85637 · 27.145 · n/a | 30 · 60 · 1992.8 | 0.75285 · 26.567 · n/a |
| motion · 30 → 60 · h264 · cpu | 45477.7 · 0.81933 · 28.514 · n/a | 30 · 60 · 1983.9 | 0.79713 · 32.551 · n/a |
| motion · 30 → 60 · hevc · cpu | 31882.4 · 0.82111 · 28.571 · n/a | 30 · 60 · 2038.8 | 0.8022 · 32.915 · n/a |
| motion · 60 → 120 · h264 · cpu | 26020.3 · 0.89314 · 32.715 · n/a | 30 · 60 · 2007.8 | 0.79734 · 32.32 · n/a |
| motion · 60 → 120 · hevc · cpu | 19829.8 · 0.88787 · 32.668 · n/a | 30 · 60 · 2053.1 | 0.80159 · 32.807 · n/a |
| cap30 (upload as-is) | 26238.7 · 0.99278 · 48.373 · n/a | 30 · 60 · 2005.3 | 0.8002 · 32.661 · n/a |
| cap60 (upload as-is) | 26861.8 · 0.99036 · 46.985 · n/a | 30 · 60 · 2034.7 | 0.79868 · 32.372 · n/a |

### Reading the numbers

- **Timing:** every export came out CFR with 100% of frame intervals on the grid, σ 0 ms, declared rate = measured rate, and exactly duration × rate frames. All validation checks passed.
- **Native 60 → 60:** 44.1 dB / SSIM 0.982 against the 120 fps ground truth. The input itself scores 47.0 dB, so the high-bitrate re-encode costs about 3 dB.
- **VFR → CFR:** no better than the recording, and it can't be. The dropped frames are repeated at their real instants (43 distinct frames per second inside a 60 fps timeline, which the "distinct fps" column reports). The file is now valid CFR, but the motion lost in recording is not restored. Use `motion` or `ai` mode to fill the gaps.
- **Motion interpolation** beats repeating frames: 30 → 60 gives 28.5 dB vs 24.8 dB (SSIM 0.819 vs 0.776), and 60 → 120 gives 32.7 dB vs 26.1 dB. The generated frames are scored against the real in-between frames of the master.
- **After the simulated re-encode** (sim60), the 30 fps upload falls to 24.7 dB while its interpolated 60 fps version keeps 28.0 dB: the interpolation benefit survives. For footage already at 60 fps, re-encoding first changes nothing measurable (34.0 vs 33.9 dB uploaded as-is). 120 fps exports gain nothing under a 60 fps cap, because the platform drops the extra frames. Under a 30 fps cap (sim30), every candidate converges to 32.3–32.9 dB.
- **Speed (4 CPU cores):** native H.264 at 14–16 fps and H.265 at 5–6 fps. `minterpolate` is mostly single-threaded and runs at about 1 fps at 1080×1920. It is the slow path; RIFE on an RTX card is the fast path for interpolation. NVENC numbers need a machine with an NVIDIA GPU: run the benchmark with `--encoders cpu,gpu`.
- **VMAF** needs an FFmpeg build with libvmaf. The container's FFmpeg 6.1 has none, so this run reports SSIM and PSNR. The code uses libvmaf automatically when the build has it. The BtbN GPL build the app ships is expected to include it (not verified here; check with `ffmpeg -filters | findstr libvmaf`).
