# SATR workflows and Gaming Quality Research Lab

Everything here is measured on decoded frames and packet timestamps, never on metadata alone. No mode
changes a frame rate by editing headers, and nothing here claims to bypass TikTok's re-encoding.

## Background: Decoy 60FPS and SHANAB Studio

The request asked for independent equivalents of the publicly documented features of "Decoy 60FPS"
and "SHANAB Studio". A web search (December 2026) found no public technical documentation, source
code or feature specification for either product. The only related listing found was an unrelated
App Store converter that advertises "60 FPS for TikTok" without technical detail. Nothing below is
based on, or claims to match, how those products work internally. The workflows are independent
FFmpeg implementations of the capability list in the request: Turbo, Turbo Safe, Studio, Native
Preservation, Gaming Motion, TikTok Preparation and Diagnostics.

## Workflows (`app/fps_engine/workflows.py`)

| Workflow | What it does | How it checks itself |
|---|---|---|
| Turbo | Stream copy into MP4 (`-c copy`, `hvc1` tag for H.265, `+faststart`). Refuses sources it can't copy and says why. | Decoded video and audio MD5 identical to the source, frame count, timing, duration, PTS / DTS order, decode errors, moov before mdat |
| Turbo Safe | Copies when compatible. Copies the video and re-encodes only incompatible audio to AAC. Falls back to Native Preservation otherwise, or when a read-back check of the copy fails. | Same as Turbo, or Native Preservation's checks |
| Studio | High-quality re-encode: H.264 / H.265 on x264 / x265 / NVENC, with CRF / CQ or an average bitrate | The FPS engine's validation (CFR, rate, frame count, PTS / DTS, A/V, colour tags) |
| Native Preservation | Same resolution, same frames and timestamps (`-fps_mode passthrough`). Copies colour tags only when the source has them. Keeps HDR / >8-bit as 10-bit H.265 with mastering-display and content-light metadata. | Resolution, every frame kept, jitter not increased, colour tags, bit depth, PTS / DTS, decode errors |
| Gaming Motion | minterpolate or RIFE to 60 / 120 fps, with optional motion blur (pairs of real or generated frames blended) and an artifact report | Validation plus the artifact detectors below |
| TikTok Preparation | H.264 High 8-bit 4:2:0, 1080x1920, CFR at the real rate (capped at 60 by dropping frames), AAC 48 kHz, faststart. Returns manual upload steps. | Validation plus container, profile, rate and audio checks |

Diagnostics (`diagnose.py`, `POST /api/satr/diagnose`) report:
- codec, profile, level and tag;
- resolution, rotation, pixel format, bit depth and field order;
- declared, measured and capture fps, and the timing class;
- bitrates, HDR, Dolby Vision, colour tags and HDR metadata;
- audio and timestamp health.

For every mode the report says whether it can run and, if not, why. For example: "audio codec
pcm_s16le isn't AAC / MP3: Turbo Safe re-encodes only the audio", or "source is already 60 fps:
nothing to generate".

## Artifact detectors (`app/fps_engine/artifacts.py`)

All detectors run on decoded luma. The thresholds were calibrated on 3 s of real 60 fps gameplay
against copies with known defects:

| Clip | Duplicates | Drops | Flicker frames | Ghosting flagged (median ratio) | Warping |
|---|---|---|---|---|---|
| real 60 fps gameplay | 4 (a real pause in the game) | 0 | 0 | 2 / 176 (0.66) | 0 |
| 30 fps shown at 60 (each frame twice) | 91 (cadence) | 0 | 5 | n/a | 0 |
| minterpolate blend 30 -> 60 | 4 | 0 | 0 | 87 / 87 (0.016) | 0 |
| minterpolate mci 30 -> 60 | 4 | 0 | 0 | 16 / 87 (0.44) | 0 |
| every 9th frame lost (20 drops) | 24 | 17 | 0 | 2 / 176 | 0 |
| brightness flicker on alternate frames | 0 | 0 | 178 | 0 | 13 |
| 8 frames with a sheared patch | | | | | 8 / 8 found |

- **Duplicates:** the mean absolute difference to the previous frame is below max(0.35, 4% of the median motion).
- **Drops:** an isolated repeat followed by a step above 1.3x the local motion, or an isolated step of 1.75x to 3.2x. A regular repeat cadence counts as duplicates, not drops. Timestamp gaps are reported separately.
- **Flicker:** brightness reverses direction frame to frame in more than 15% of still 16 px blocks, or across the whole frame.
- **Ghosting:** |F - (prev+next)/2| / min(|F-prev|, |F-next|) on moving pixels. A 50/50 blend scores about 0.02 and a real frame about 0.7. Frames below 0.3 are flagged. On interpolated output only the generated frames are scored, and the originals give the baseline.
- **Warping:** the share of 16 px blocks that are similar to neither neighbour (block-SSIM gap above 0.25) while the neighbours agree. Frames above 3% are flagged.

Gaming detail (`detail_report`) compares a clip with a reference at the same instants:
- HUD / text: static, high-contrast pixels, found automatically. Reported as PSNR, SSIM and edge retention.
- Weapon area: lower right by default, adjustable per game.
- Fine detail: Laplacian energy.
- Fast camera: the quarter of frames with the most reference motion, compared with the slower frames.

## Compression presets (`lab.py`)

The presets are assumed settings for controlled experiments. **They do not reproduce TikTok's
proprietary encoder, whose settings are not public.**

Built-in presets: `sim60`, `sim30`, `1080p_hi`, `1080p_std`, `1080p_h265`, `720p` and `540p_low`.
Custom rungs are written as `WIDTHxHEIGHT@FPS:KBPS[:h264|hevc]`, for example `1080x1920@60:3000:hevc`.

Each output is scored at the preset's own size, against the reference fitted the same way.

## Synchronized preview (`preview.py`, `POST /api/satr/preview`)

The preview renders `before | after` into one MP4. Both halves are sampled at the same rate by
timestamp, so each output frame shows the same instant on both sides. An optional slow-motion factor
stretches the timestamps; it does not invent frames. In the app, a finished job has a
"معاينة متزامنة" button.

## Running it

```
python -m app.fps_engine.research --input gameplay.mp4 --out lab --seconds 3 --start 2 \
    --presets sim60,sim30,1080p_hi,720p,1080x1920@60:3000 --gpu-profile rtx3070
python -m app.fps_engine.research --workflows --input gameplay.mp4 --out wf
```

`--gpu-profile rtx3070` reads the GPU name with `nvidia-smi`, then measures NVENC H.264 / H.265 and
RIFE speed. Without the GPU, every entry says "not measured"; no number is estimated.

## Measured results

The source is `static/assets/demo-gameplay.mp4`: real first-person-shooter footage with HUD text, a
weapon and fast camera moves, 1080x1080, 60 fps, untagged colour. It was measured in a 4-CPU Linux
container.

**That container has no NVIDIA GPU, no RIFE binary and no libvmaf** in its FFmpeg build. NVENC, RIFE
and VMAF are therefore reported as not measured. The RTX 3070 profile has to be run on the RTX 3070
machine.

### Every workflow on 3 s of gameplay

The sample has no audio, so the segment was given a 48 kHz AAC tone track.

Source segment: h264 1080x1080, 60 fps cfr, 26719.4 kbps, audio aac.

| Workflow | Options | Result | Codec | Size | Frames | Rate | On grid | Video kbps | PSNR / SSIM vs source | Speed fps | Checks |
|---|---|---|---|---|---|---|---|---|---|---|---|
| turbo | default | copied (no re-encode) | h264 | 1080x1080 | 180 | 60.000 | 100.0% | 26719 | inf / 1.0000 | 37.6 | pass |
| turbo_safe | default | copied (no re-encode) | h264 | 1080x1080 | 180 | 60.000 | 100.0% | 26719 | inf / 1.0000 | 41.0 | pass |
| studio | codec=h264, crf=18 | re-encoded | h264 | 1080x1080 | 180 | 60.000 | 100.0% | 15994 | 44.02 / 0.9880 | 11.9 | pass |
| studio | codec=hevc, bitrate_mbps=8 | re-encoded | hevc | 1080x1080 | 180 | 60.000 | 100.0% | 8061 | 40.03 / 0.9737 | 2.4 | pass |
| preserve | default | re-encoded | h264 | 1080x1080 | 180 | 60.000 | 100.0% | 19330 | 45.49 / 0.9906 | 7.3 | pass |
| gaming_motion | target_fps=120 | re-encoded | h264 | 1080x1080 | 360 | 120.000 | 100.0% | 22885 | 44.72 / 0.9889 | 2.0 | pass |
| gaming_motion | target_fps=120, engine=rife | refused: Gaming Motion can't run: AI mode needs the RIFE engine (installed with Prism/Silk from the app's AI tab) ||||||||||
| tiktok_prep | default | re-encoded | h264 | 1080x1920 | 180 | 60.000 | 100.0% | 21761 | n/a / n/a | 7.3 | pass |

| Workflow | Duplicates | Drops | Flicker | Ghosting flagged / scored (median) | Warping |
|---|---|---|---|---|---|
| gaming_motion {'target_fps': 120} | 9 | 0 | 0 | 36 / 170 (0.395) | 0 / 179 |

### Research lab: 30 / 60 / 120 fps, Native / minterpolate / RIFE

Segment 2.0 s + 3.0 s at 1080 px wide, ground truth 180 frames at 60 fps. Machine: Linux x86_64 container, 4 CPUs, GPU: none, VMAF: not in this FFmpeg build, RIFE: not installed.

### Timestamps and speed

| Candidate | Frames | Rate | Kind | On grid | Jitter σ ms | PTS/DTS | Bitrate kbps | Speed fps | Valid |
|---|---|---|---|---|---|---|---|---|---|
| Native 30 (real 30 fps capture) | 90 | 30.000 | cfr | 100.0% | 0.000 | ok | 16513 | 11.3 | pass |
| Native 60 (source rate) | 180 | 60.000 | cfr | 100.0% | 0.000 | ok | 19649 | 14.6 | pass |
| minterpolate 30 -> 60 | 180 | 60.000 | cfr | 100.0% | 0.000 | ok | 19645 | 1.9 | pass |
| minterpolate 60 -> 120 | 360 | 120.000 | cfr | 100.0% | 0.000 | ok | 23232 | 1.9 | pass |
| RIFE 30 -> 60 | skipped: rife-ncnn-vulkan is not installed on this machine |||||||||
| RIFE 60 -> 120 | skipped: rife-ncnn-vulkan is not installed on this machine |||||||||

### Picture against the real 60 fps frames

Every candidate is sampled at the truth's rate, so a 30 fps clip is also judged on the instants it has no frame for, and an interpolated frame is compared with the real frame captured at that instant.

| Candidate | PSNR dB | SSIM | VMAF | Note |
|---|---|---|---|---|
| Native 30 (real 30 fps capture) | 27.85 | 0.9253 | n/a |  |
| Native 60 (source rate) | 44.93 | 0.9890 | n/a |  |
| minterpolate 30 -> 60 | 33.32 | 0.9601 | n/a |  |
| minterpolate 60 -> 120 | 44.53 | 0.9880 | n/a | 120 fps sampled at 60: originals only; the generated frames have no real frame to compare with (see artifacts) |
| 30 -> 60 by repeating frames (baseline, never exported) | 27.88 | 0.9284 | n/a |  |

### Motion artifacts (decoded frames, no metadata)

| Candidate | Duplicates | Suspected drops | Flicker frames | Ghosting (flagged / scored, median ratio) | Warping (flagged / scored) |
|---|---|---|---|---|---|
| Native 30 (real 30 fps capture) | 1 (1.12%) | 0 | 2 | 0 / 88, 0.803 | 0 / 88 |
| Native 60 (source rate) | 2 (1.12%) | 0 | 0 | 3 / 176, 0.672 | 0 / 178 |
| minterpolate 30 -> 60 | 3 (1.68%) | 0 | 0 | 9 / 88, 0.492 | 0 / 89 |
| minterpolate 60 -> 120 | 9 (2.51%) | 0 | 0 | 36 / 170, 0.396 | 0 / 179 |
| 30 -> 60 by repeating frames (baseline, never exported) | 91 (50.84%) | 0 | 5 | 0 / 0, n/a | 0 / 178 |

Ghosting ratio: how far a frame is from the 50/50 average of its neighbours, relative to how far it is from either neighbour, on moving pixels. A blended (double-image) frame scores near 0, a real frame about 0.7. Flagged below 0.3.

### Gaming detail against the truth

| Candidate | HUD/text PSNR | HUD SSIM | HUD edges kept | Weapon PSNR | Weapon edges kept | Fine detail kept | Fast-camera PSNR | Slow-frame PSNR |
|---|---|---|---|---|---|---|---|---|
| Native 30 (real 30 fps capture) | 35.09 | 0.9974 | 99.9% | 29.45 | 100.9% | 102.1% | 23.00 | 26.36 |
| Native 60 (source rate) | 45.10 | 0.9992 | 99.9% | 46.62 | 99.1% | 99.3% | 45.44 | 45.15 |
| minterpolate 30 -> 60 | 35.70 | 0.9983 | 100.0% | 37.45 | 97.4% | 94.1% | 28.31 | 32.34 |
| minterpolate 60 -> 120 | 44.20 | 0.9990 | 99.9% | 46.32 | 99.0% | 99.2% | 44.88 | 44.84 |
| 30 -> 60 by repeating frames (baseline, never exported) | 35.32 | 0.9979 | 99.9% | 29.48 | 101.7% | 102.7% | 23.00 | 26.38 |

### Compression presets (simulation)

> Compression presets are assumed settings for controlled experiments. They do not reproduce TikTok's proprietary encoder, whose settings are not public.

Each candidate is re-encoded with each preset and scored against the truth at the preset's size and at min(truth rate, preset cap), the same clock for every candidate.

| Candidate | sim60 PSNR / SSIM | sim30 PSNR / SSIM | 1080p_hi PSNR / SSIM | 1080p_std PSNR / SSIM | 720p PSNR / SSIM | 540p_low PSNR / SSIM | 1080p_h265 PSNR / SSIM |
|---|---|---|---|---|---|---|---|
| Native 30 (real 30 fps capture) | 30.02 / 0.9454 | 35.67 / 0.9596 | 30.18 / 0.9507 | 29.95 / 0.9430 | 29.77 / 0.9348 | 33.50 / 0.9452 | 30.02 / 0.9395 |
| Native 60 (source rate) | 36.72 / 0.9649 | 35.78 / 0.9604 | 38.78 / 0.9749 | 36.04 / 0.9609 | 34.79 / 0.9534 | 33.53 / 0.9457 | 36.04 / 0.9566 |
| minterpolate 30 -> 60 | 33.96 / 0.9571 | 35.72 / 0.9599 | 34.70 / 0.9650 | 33.66 / 0.9538 | 33.03 / 0.9463 | 33.52 / 0.9457 | 33.72 / 0.9501 |
| minterpolate 60 -> 120 | 36.74 / 0.9650 | 35.60 / 0.9590 | 38.80 / 0.9750 | 36.07 / 0.9611 | 34.84 / 0.9538 | 33.50 / 0.9454 | 36.04 / 0.9566 |

| Preset | Settings |
|---|---|
| sim60 | assumed 1080p H.264, ≤60 fps, ~4 Mbps (1080x1920, h264, 4000 kbps, max 5000) |
| sim30 | assumed 1080p H.264, ≤30 fps, ~2.5 Mbps (1080x1920, h264, 2500 kbps, max 3200) |
| 1080p_hi | 1080p H.264, ≤60 fps, 6 Mbps (1080x1920, h264, 6000 kbps, max 7500) |
| 1080p_std | 1080p H.264, ≤60 fps, 3.5 Mbps (1080x1920, h264, 3500 kbps, max 4400) |
| 720p | 720p H.264, ≤60 fps, 2 Mbps (720x1280, h264, 2000 kbps, max 2500) |
| 540p_low | 540p H.264, ≤30 fps, 1 Mbps (540x960, h264, 1000 kbps, max 1300) |
| 1080p_h265 | 1080p H.265, ≤60 fps, 2.5 Mbps (1080x1920, hevc, 2500 kbps, max 3200) |

### Synchronized previews

- `native30_vs_minterpolate60.mp4`: NATIVE 30 | MINTERPOLATE 60, 180 frames, compared at 60 fps, played at 30 fps (2x slow)
- `minterpolate60_vs_real60.mp4`: MINTERPOLATE 60 | REAL 60, 180 frames, compared at 60 fps, played at 30 fps (2x slow)

### GPU profile (rtx3070)

Status: **not measured**. GPU found: none (nvidia-smi not found: no NVIDIA GPU on this machine).


Total lab time: 660.2 s.

### What the numbers say

- **30 -> 60 fps.** A real 30 fps capture, scored against the real 60 fps frames, reaches 27.9 dB.
  Repeating each frame (the no-interpolation answer to "make it 60") scores the same 27.9 dB, because
  it adds no motion information. minterpolate 30 -> 60 reaches 33.3 dB against the real in-between
  frames: generated frames are closer to the truth than repeats, but still far from a real 60 fps
  capture (44.9 dB).
- **60 -> 120 fps.** Every original frame is kept: 44.5 dB sampled back at 60, against 44.9 dB for
  native 60. The generated frames show more partial blending: ghosting median 0.40, with 36 of 170
  frames below 0.3.
- **Gaming detail.** HUD and text survive every candidate (SSIM ≥ 0.997, edges ≥ 99.9%).
  Interpolation loses most on fast-camera frames: 28.3 dB, against 45.4 dB for real 60.
- **Compression presets.** Under the 60 fps presets, the real 60 fps upload stays ahead of the
  interpolated one, by 2.8 dB at `sim60` and 4.1 dB at `1080p_hi`. Once a preset caps the rate at 60,
  a 120 fps upload brings no measurable gain over 60. Under the 30 fps presets (`sim30`, `540p_low`),
  every candidate ends within 0.2 dB, because the cap removes the frames that differ.
