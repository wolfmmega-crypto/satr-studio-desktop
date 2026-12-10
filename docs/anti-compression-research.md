# SATR Anti-Compression Engine: research report

This report covers what happens to a gaming clip between export and a viewer's phone, which tools claim to change that, what can be verified, and what SATR should build.

- **Date:** December 2026.
- **Audience:** the SATR team.
- **Status:** research only. No SATR code was changed for this report.
- **Reproducibility:** every number comes from the scripts and raw results in
  [`docs/anti-compression/`](anti-compression/). Section 11 says how to rerun them.

> **Read this first.** All quality numbers below come from a *simulated* re-encode in FFmpeg with
> settings that SATR assumes. They are not TikTok's encoder, ladder or decisions, which are not public.
> Nothing here claims to reproduce TikTok's compression, to bypass it, or to guarantee any quality or reach on
> TikTok. Only real uploads, through the harness in section 8, can answer what TikTok itself does.

---

## Short version

1. **TikTok re-encodes every upload.** No public source shows a file, a container field or a tool that
   stops this. What an uploader controls is:
   - the quality of the picture that goes into TikTok's encoder;
   - whether the file is inside TikTok's documented limits (MP4 or MOV, H.264 or H.265, 23-60 fps, each side 360-4096 px).
2. **The six tools studied** are Zilem, Vague Transcode, RTX Fury, Maska, "FPS Method" and NoBlur.
   - Four of them describe themselves as container or metadata edits that leave the frames untouched.
   - The browser extensions act on the TikTok Studio upload page.
   - None publishes a controlled before/after measurement.
   - None names the exact fields it edits.
   - NoBlur could not be found anywhere.
   - Their quality claims are marketing until measured.
3. **Measured on one real gameplay clip** through four simulated platform re-encodes (13 export settings × 4 profiles = 52 runs):
   - *Above a normal high-quality export, the upload's own quality stops mattering.* CRF 18, CRF 12,
     16 Mbps CBR, HEVC 10-bit, 4:4:4 and 4K upscaling all land within **0.0007 SSIM / 0.11 dB** of each
     other after the simulated re-encode. The 4K upscale costs 3.2× the file size for no gain.
   - *What does matter:*
     - keep the real 60 fps: 30 fps loses about 6-7 dB PSNR on the whole frame and ~10 dB on fast-camera frames;
     - don't blur before upload: blur cuts fine detail to ~56% and HUD-text PSNR by ~4 dB;
     - on a grainy capture, denoise before upload. SATR's existing **Gaming Denoise "deep"** is the best
       grainy-capture setting under every profile, and it makes the upload 4× smaller.
4. **SATR's own container modes have a timing defect.** It is measured without any upload.
   - `obx` (what "auto" picks for H.264) and `max` change the video track's timescale without its sample durations.
     The video then declares **30 fps and twice its length**, while the audio keeps its length.
   - `safe` also doubles the declared movie duration and drops the audio edit list's trim.
   - The same logic is in the desktop JS port and in the web repo's remux package. There, the default
     path turns an iPhone 30 fps MOV into **15 fps at half speed**.
   - Section 7 lists the files, the functions and a proposed fix. Nothing was changed.

---

## 1. Sources and how they were used

Only public sources were used:
- vendor sites and store listings;
- TikTok's developer documentation;
- open-source issue trackers;
- codec comparisons;
- news coverage.

No proprietary code was read, no access control was bypassed, and no upload was made from this environment.

Several vendor pages could not be fetched from the research machine because of its network policy:
- `zilemmethod.com`, `transcode.vague-infinity.com` and the Chrome Web Store: DNS blocked;
- the Vague Transcode GitHub repository: 404 when fetched.

Statements about those come from search-engine summaries of the pages, are marked *(search summary)*, and
should be re-read in a browser before anyone relies on them.

Every source used, with its link, is listed in section 12.

---

## 2. What TikTok documents, and what is only observed

| Topic | Documented by TikTok | Observed by third parties (unverified) |
|---|---|---|
| Containers in | MP4 (recommended), WebM, MOV ([media transfer guide][tt-media]) | |
| Codecs in | H.264 recommended; H.265, VP8, VP9 accepted ([media transfer guide][tt-media]) | |
| Frame rate in | 23-60 fps ([media transfer guide][tt-media]) | Tools advertise 120 fps uploads. No TikTok source documents above 60. |
| Picture size in | each side 360-4096 px ([media transfer guide][tt-media]) | |
| Posting through the API | Unaudited API clients can only post privately (`SELF_ONLY`), with a cap on users per 24 h; an audit lifts this ([Direct Post reference][tt-direct]) | |
| Codecs out | not documented | H.264 and ByteDance HEVC labelled `bytevc1`, plus a `bytevc2` label, appear in yt-dlp format lists ([yt-dlp #9567][ytdlp1], [yt-dlp #16950][ytdlp2]) |
| Bitrate out, ladder | not documented | Several renditions per video appear in those format lists. Reported bitrates conflict, and no figure is reliable enough to quote. |
| HD upload | not documented in the developer docs | In-app HD upload setting; 1080p uploads rolled out to select countries from 2021 ([GSMArena][gsm]) |
| Encoder | not documented | ByteDance develops its own HEVC encoders, BVC1 and BVC2 ([MSU HEVC 2020][msu], [Streaming Media][sm]); ByteDance research on video quality ([arXiv 2401.04405][arxiv]) |
| Getting your own file back | Data portability lists the data types exported ([data types][tt-dp]); third-party reports say the export does not include the video files | Creator download without watermark ([Social Media Today][smt]); download guide ([TechCrunch][tc]) |

What follows from the documented part alone: **a 1080×1920, 60 fps, H.264 MP4 is squarely inside what
TikTok documents.** Uploading 4K or 120 fps only hands TikTok's own pipeline the job of scaling or
resampling, and the benchmark below finds no simulated benefit from 4K.

---

## 3. The six tools: what is verifiable and what is marketing

| Tool | Form | Technical facts (verifiable) | Marketing / unverified claims |
|---|---|---|---|
| **Zilem Method** ([site][zilem]) | Website. *(search summary)* | Its own guides say TikTok re-encodes every upload and recommend 1080p 60 fps. It describes rewriting the container around the original streams (stream copy). | Upload "up to 4K 120 fps" with quality kept; no measurement published |
| **Vague Transcode** ([site][vague], [GitHub][vague-gh] returned 404) | Browser tool. *(search summary)* | Reads fps, codec and HDR metadata and fixes the container losslessly in the browser. Its README is reported to say no tool can stop platform re-encoding. | Self-reported bitrate and 4K results |
| **RTX Fury** ([home][rtx], [how-to][rtx-how]) | Website with paid tiers. **Read directly.** | Says it "optimizes the MP4 container and modifies key metadata"; frames and resolution untouched. Recommends MP4/MOV, H.264/H.265, ≥1080p, constant 60 fps, 10-40 Mbps. Workflow: export, patch, upload through TikTok Studio, "Do NOT edit the optimized file". "Not affiliated with TikTok". Free tier: 100 MB, 1080p60, 3 files per day. | "Bypass TikTok compression". It names no field it edits and publishes no measurement. |
| **Maska Method** ([Chrome][maska-c], [Firefox][maska-f]) | Browser extension. *(search summary)* | Asks for access to tiktok.com and TikTok Studio, so it acts on the logged-in upload page. Blocks 2K/4K uploads, citing ban risk. | Bypasses compression for 1080p uploads |
| **FPS Method** (e.g. [60fps upload manager][fps-ext]) | Browser extensions. *(search summary)* | Patch MP4 metadata on the Studio upload page. | 60/120 fps "without re-encoding". 120 fps contradicts TikTok's documented 23-60 fps limit. |
| **NoBlur** | not found | No website, store listing or repository found under this name. | none to assess |

**Pattern.** Each tool's workflow is: export a good master, change container fields or the upload request,
upload through TikTok Studio, and don't re-edit inside TikTok.
- The first and last steps are sound practice and match what the benchmark finds helps.
- The middle step is the "method", and none of the six publishes evidence that it changes what viewers receive.

**Risks SATR should not copy:**
- Extensions that rewrite TikTok Studio requests run inside the user's logged-in session, which is an account-safety risk.
- Claims of "bypass" also conflict with SATR's own rule: no bypass claims.

---

## 4. What a container patch can and cannot change

A container edit changes the boxes around the compressed samples (`moov`, `mvhd`, `mdhd`, `stts`, `elst`, `btrt`, `free`). It does not change one pixel. Therefore:

- **Same pixels, same simulated result.** Measured on `crf18.mp4` after the `sim60` re-encode
  ([`meta.json`](anti-compression/meta.json)):

  | File | Pixels identical? | Declared timing | SSIM / PSNR after `sim60` |
  |---|---|---|---|
  | unpatched | n/a | 60 fps, 4.00 s, 240 frames | 0.97027 / 37.615 |
  | `btrt` patch (`patch_mp4_for_tiktok`) | yes | 60 fps, 4.00 s | 0.9703 / 37.617 |
  | `safe` | yes | 60 fps, 4.00 s *(but see 7.2)* | 0.97034 / 37.629 |
  | `max` | yes | **30 fps, 7.98 s** | **0.79071 / 17.821** |

  The `max` collapse is not a quality loss in the pixels. The simulated encoder plays the file at the declared
  30 fps over 8 s, so frames no longer line up with the 60 fps reference. A real platform would show
  the same slow-motion, desynced video.
- **A patch could only matter if TikTok's pipeline makes a decision from a container field**, for example
  choosing a rendition from the declared bitrate or frame rate. Whether it does is not public. The only way to
  find out is to upload the same frames with and without the patch and compare the downloads (section 8).
- **A patch that edits timing fields without the matching sample tables breaks the file**, and that is
  measurable locally (section 7).

---

## 5. Benchmark: 13 export settings × 4 simulated re-encodes

### 5.1 Setup (identical for every candidate)

**Clip.** `static/assets/demo-gameplay.mp4` (first-person shooter footage with a HUD), from 2 s, 4 s long.
- It was letterboxed to 1080×1920 with Lanczos scaling and black padding, at 60 fps.
- It was stored lossless (x264 `-qp 0`) as the reference `ref.mkv`.

**Grainy variant.** The same reference plus `noise=alls=6:allf=t` (capture-style temporal grain), lossless.
The grainy candidates are scored against the **clean** reference, so denoising is credited only when it
moves the result back toward the clean picture.

**Candidates.** x264 `-preset slow -g 120`, `yuv420p`, no audio, unless the table says otherwise:

| Candidate | What changes |
|---|---|
| `crf18` | CRF 18 (SATR-like high-quality export) |
| `crf12` | CRF 12 |
| `cbr16` | 16 Mbps CBR (`nal-hrd=cbr`) |
| `cbr6` | 6 Mbps CBR |
| `hevc10_crf16` | libx265 medium, 10-bit 4:2:0, CRF 16 |
| `x264_444_crf12` | 4:4:4 chroma, CRF 12 |
| `up4k_crf16` | Lanczos upscale to 2160×3840, CRF 16 |
| `sharpen_cas_crf12` | `cas=0.5` sharpening, CRF 12 |
| `fps30_crf12` | `fps=30` (frames dropped), CRF 12 |
| `grain_crf12` | grainy source, no denoise |
| `grain_dn_light_crf12` | grainy source + SATR Gaming Denoise *light* (`hqdn3d=2.0:1.5:3.0:2.5`) |
| `grain_dn_deep_crf12` | grainy source + Gaming Denoise *deep* (`nlmeans=s=1.5:p=5:r=9,unsharp=5:5:0.25:5:5:0`) |
| `smooth_pre_blur_crf12` | `gblur` σ 0.6 ("smooth before upload" folklore) |

**Simulated re-encodes.** These are `app/fps_engine/lab.py` `SIM_PROFILES`, which are assumptions and not TikTok settings:

| Profile | Size | Codec | Target / max bitrate | fps cap |
|---|---|---|---|---|
| `sim60` | 1080×1920 | H.264 | 4.0 / 5.0 Mbps | 60 |
| `1080p_std` | 1080×1920 | H.264 | 3.5 / 4.4 Mbps | 60 |
| `1080p_h265` | 1080×1920 | HEVC | 2.5 / 3.2 Mbps | 60 |
| `720p` | 720×1280 | H.264 | 2.0 / 2.5 Mbps | 60 |

**Metrics.**
- `lab.compare_candidates` (SSIM, PSNR at 60 fps against the reference).
- `artifacts.detail_report` (width 720):
  - HUD-text edge retention and PSNR in the HUD region;
  - weapon-area PSNR and edge retention;
  - fine-detail Laplacian energy relative to the reference;
  - PSNR/SSIM on the fast-camera frames only;
  - whole-frame PSNR.
- **VMAF was not measured:** this FFmpeg build has no libvmaf.

All 52 simulated outputs were checked to be complete:
- 240 video packets each;
- 120 for `fps30_crf12`, which is 30 fps by design.

### 5.2 The upload itself, before any re-encode

| Candidate | Upload bitrate (Mbps) | Size for 4 s (MB) | SSIM | PSNR (dB) |
|---|---|---|---|---|
| `crf18` | 14.7 | 7.4 | 0.9919 | 45.80 |
| `crf12` | 28.4 | 14.2 | 0.9956 | 49.64 |
| `cbr16` | 15.7 | 7.8 | 0.9920 | 45.69 |
| `cbr6` | 5.9 | 2.9 | 0.9803 | 40.12 |
| `hevc10_crf16` | 16.8 | 8.4 | 0.9925 | 47.17 |
| `x264_444_crf12` | 27.9 | 13.9 | 0.9954 | 49.38 |
| `up4k_crf16` | 47.6 | 23.8 | 0.9963 | 49.85 |
| `sharpen_cas_crf12` | 33.9 | 17.0 | 0.9943 | 46.80 |
| `fps30_crf12` | 22.5 | 11.3 | 0.9668 | 31.28 |
| `grain_crf12` | 282.0 | 141.0 | 0.8832 | 38.40 |
| `grain_dn_light_crf12` | 266.3 | 133.1 | 0.9017 | 39.16 |
| `grain_dn_deep_crf12` | 68.0 | 34.0 | 0.9846 | 43.28 |
| `smooth_pre_blur_crf12` | 25.3 | 12.6 | 0.9930 | 43.76 |

Notes:
- Grain costs bits: CRF 12 on the grainy source is 282 Mbps. A 60 s clip at that rate would be
  over 2 GB, far past any upload tool's limit.
- Deep denoise brings it down 4× and moves the picture closer to the clean reference.

### 5.3 After the simulated re-encode: SSIM / PSNR (dB)

**Clean capture** (ranked by `sim60` SSIM):

| Candidate | `sim60` | `1080p_std` | `1080p_h265` | `720p` |
|---|---|---|---|---|
| `crf12` | 0.9706 / 37.68 | 0.9671 / 36.99 | 0.9636 / 36.99 | 0.9604 / 35.75 |
| `hevc10_crf16` | 0.9706 / 37.72 | 0.9672 / 37.03 | 0.9639 / 37.01 | 0.9604 / 35.77 |
| `x264_444_crf12` | 0.9706 / 37.67 | 0.9671 / 36.99 | 0.9635 / 36.99 | 0.9603 / 35.74 |
| `crf18` | 0.9703 / 37.62 | 0.9668 / 36.95 | 0.9634 / 36.94 | 0.9603 / 35.73 |
| `cbr16` | 0.9703 / 37.61 | 0.9669 / 36.94 | 0.9635 / 36.93 | 0.9602 / 35.71 |
| `sharpen_cas_crf12` | 0.9701 / 37.48 | 0.9668 / 36.84 | 0.9622 / 36.76 | 0.9601 / 35.67 |
| `up4k_crf16` | 0.9701 / 37.62 | 0.9666 / 36.94 | 0.9632 / 36.97 | 0.9606 / 35.77 |
| `smooth_pre_blur_crf12` | 0.9686 / 36.95 | 0.9650 / 36.33 | 0.9626 / 36.40 | 0.9593 / 35.29 |
| `cbr6` | 0.9671 / 37.03 | 0.9641 / 36.47 | 0.9611 / 36.46 | 0.9584 / 35.50 |
| `fps30_crf12` | 0.9553 / 30.93 | 0.9534 / 30.86 | 0.9502 / 30.91 | 0.9466 / 30.70 |

**Grainy capture** (scored against the clean reference):

| Candidate | `sim60` | `1080p_std` | `1080p_h265` | `720p` |
|---|---|---|---|---|
| `grain_dn_deep_crf12` | **0.9684 / 37.35** | **0.9651 / 36.74** | **0.9605 / 36.63** | **0.9591 / 35.66** |
| `grain_dn_light_crf12` | 0.9651 / 37.28 | 0.9617 / 36.66 | 0.9558 / 36.50 | 0.9569 / 35.59 |
| `grain_crf12` | 0.9644 / 37.20 | 0.9605 / 36.55 | 0.9553 / 36.49 | 0.9561 / 35.52 |

Delivered bitrate of every simulated output, for every candidate:

| Profile | Delivered bitrate |
|---|---|
| `sim60` | 3.5 Mbps |
| `1080p_std` | 3.0-3.1 Mbps |
| `1080p_h265` | 2.1-2.2 Mbps |
| `720p` | 1.7 Mbps |

The platform side spends the same bits whatever it receives. A better upload can only help through what those bits are spent on.

### 5.4 Gaming detail after `sim60`

| Candidate | HUD edge % | HUD PSNR | Weapon PSNR | Weapon edge % | Fine detail (Laplacian %) | Fast-camera PSNR / SSIM | Whole PSNR |
|---|---|---|---|---|---|---|---|
| `grain_dn_deep_crf12` | 100.6 | 31.77 | 38.82 | 96.5 | 107.1 | 35.73 / 0.9590 | 36.27 |
| `fps30_crf12` | 99.0 | 28.80 | 32.28 | 94.6 | 93.6 | 25.82 / 0.9133 | 28.45 |
| `grain_crf12` | 98.9 | 31.47 | 38.61 | 95.7 | 87.1 | 35.66 / 0.9518 | 36.17 |
| `grain_dn_light_crf12` | 98.8 | 31.87 | 38.65 | 95.7 | 87.2 | 35.68 / 0.9522 | 36.23 |
| `sharpen_cas_crf12` | 98.6 | 31.91 | 39.03 | 95.3 | 100.0 | 35.74 / 0.9593 | 36.32 |
| `x264_444_crf12` | 98.1 | 31.80 | 39.27 | 91.8 | 85.5 | 35.93 / 0.9601 | 36.51 |
| `up4k_crf16` | 98.1 | 30.82 | 39.27 | 91.8 | 85.5 | 35.93 / 0.9594 | 36.48 |
| `crf18` | 97.9 | 31.91 | 39.21 | 91.4 | 85.6 | 35.87 / 0.9598 | 36.43 |
| `crf12` | 97.9 | 31.78 | 39.24 | 91.6 | 85.6 | 35.92 / 0.9600 | 36.49 |
| `cbr16` | 97.8 | 31.88 | 39.19 | 91.3 | 85.4 | 35.88 / 0.9597 | 36.42 |
| `hevc10_crf16` | 97.8 | 31.68 | 39.29 | 91.0 | 83.9 | 35.98 / 0.9598 | 36.54 |
| `cbr6` | 97.7 | 31.26 | 38.48 | 90.4 | 84.8 | 35.23 / 0.9543 | 35.76 |
| `smooth_pre_blur_crf12` | 96.1 | 28.01 | 38.40 | 85.4 | 56.3 | 35.31 / 0.9557 | 35.67 |

The same table for `1080p_std`, `1080p_h265` and `720p` is in
[`anti-compression/tables.md`](anti-compression/tables.md). The ranking pattern is the same. Two points stand out there:
- Under the HEVC profile, `sharpen_cas_crf12` has the best HUD PSNR (33.29 vs 32.95 for `crf18`).
- At 720p, `fps30_crf12` tops the HUD edge column, but its PSNR is ~5.6 dB lower on the whole frame.

**How to read the edge and Laplacian columns.** They measure how much edge energy survives, relative to the
reference. Above 100% means *more* edge energy than the reference, which can come from:
- sharpening;
- residual noise;
- ringing.

So it is not "better than the original". For this reason:
- `grain_dn_deep` at 107% and `sharpen_cas` at 100% are read together with their PSNR, not alone;
- for `fps30`, the edge numbers are computed on duplicated frames and are not comparable.

### 5.5 What the numbers show

| # | Finding | Evidence | Strength |
|---|---|---|---|
| 1 | Above a CRF 18 / ~15 Mbps H.264 upload, more upload quality changes nothing measurable after the re-encode. | `crf18`, `crf12`, `cbr16`, `hevc10`, `444` and `up4k` within 0.0005 SSIM and 0.11 dB PSNR under `sim60`, and within 0.0007 SSIM / 0.11 dB under the other three profiles | Strong in this simulation |
| 2 | 4K upscaling before upload does not help and costs 3.2× the file. | `up4k_crf16` = 0.9701 vs `crf18` 0.9703; HUD PSNR 30.82 vs 31.91 (worse); 23.8 MB vs 7.4 MB | Strong in this simulation |
| 3 | A too-low upload bitrate does cost quality. | `cbr6`: −0.0032 SSIM, −0.6 dB vs `crf18`; fast-camera −0.64 dB | Moderate |
| 4 | Real 60 fps matters most. | `fps30`: −6.7 dB whole frame, −10 dB on fast-camera frames, weapon −6.9 dB | Strong; the comparison is against a 60 fps reference, so it measures lost motion samples, as intended |
| 5 | Pre-blur ("smooth it so TikTok compresses it less") loses. | −0.0017 SSIM, HUD PSNR −3.9 dB, fine detail 56% | Strong |
| 6 | Sharpening is mixed. | Slightly lower whole-frame SSIM/PSNR; better HUD and weapon edges; best HUD PSNR under HEVC. Without VMAF-NEG it is impossible to tell real detail from overshoot. | Inconclusive |
| 7 | On grainy capture, Gaming Denoise *deep* wins under every profile. | +0.0040 SSIM / +0.15 dB under `sim60` vs no denoise; HUD edge 100.6%; fast-camera SSIM 0.9590 vs 0.9518; upload 4× smaller | Strong for this grain type; *light* is only marginally better than nothing |
| 8 | HEVC 10-bit input gives no measurable gain over H.264 for SDR. | 0.9706 vs 0.9706 (`crf12`) | Strong for SDR; HDR was not tested |

---

## 6. Best setting per gameplay type

| Gameplay type | Best tested setting | Why it wins | Limits of the test |
|---|---|---|---|
| **Clean FPS capture (HUD, weapon, mixed motion)** | **1080×1920, real 60 fps, H.264 `yuv420p`, CRF 18, preset slow** (`crf18`) | Ties the top within 0.0003 SSIM and 0.1 dB, with half the file of CRF 12 and 1/3 of 4K. Nothing above it measured better after the re-encode. | One clip of 4 s; simulated re-encode; no VMAF |
| **Grainy / noisy capture** (capture card, phone filming a screen, dark scenes) | **Gaming Denoise *deep*** then CRF 12-18, 1080p60 | Best SSIM/PSNR against the clean reference under all four profiles; HUD edges kept; fast-camera SSIM +0.007; upload 4× smaller | One synthetic grain type (`noise=alls=6`); real sensor noise and compression blocks from capture not tested |
| **Fast camera turns** (frames flagged fast-camera in the same clip) | Real 60 fps, any setting ≥ CRF 18 | Fast-camera PSNR is 35.9 dB at 60 fps vs 25.8 dB at 30 fps; between good settings the spread is ≤ 0.1 dB | Fast-camera frames are a subset of the same clip, not a separate game |
| **HUD / text-heavy** | `crf18`, or `crf18` + light sharpening as an option to test | `cas=0.5` gives the best HUD PSNR under HEVC and equal under `sim60`, but costs whole-frame PSNR | Inconclusive without VMAF-NEG and real uploads; do not ship as a default |
| **Low-bitrate rendition (720p, ~1.7 Mbps)** | `crf18` | All good settings are equal (35.71-35.77 dB); denoise still helps grainy input | Simulated rung only |
| **Racing, MOBA / top-down, open-world, sports, Minecraft, dark horror, HDR iPhone, VFR phone capture** | **not tested** | No measurement exists | Need clips (see section 10, phase 1) |

What SATR already does matches this table: 1080p60 H.264 export, optional Gaming Denoise, no 4K.
Nothing here justifies a new "anti-compression" mode that edits pixels beyond what already exists.

---

## 7. SATR's container modes (`obx`, `max`, `safe`): the timing defect

### 7.1 What was tested

All tests run on files made here. Test files: `crf18.mp4` (video only) and `av.mp4` (the same video plus a 4 s
AAC sine track).

| Script | Tests | Through |
|---|---|---|
| [`meta.py`](anti-compression/meta.py), [`meta2.py`](anti-compression/meta2.py) | every Python mode | `ffprobe` and packet timestamps |
| [`boxes.py`](anti-compression/boxes.py) | box-level dump: `mvhd`/`mdhd` timescale and duration, `stts`, `elst`, top-level layout | n/a |
| [`jsport.js`](anti-compression/jsport.js) | the desktop JS port `static/mp4enhance.js` | Node `vm` |
| [`webremux.mjs`](anti-compression/webremux.mjs), [`webmov.mjs`](anti-compression/webmov.mjs) | the web repo's `remuxMp4` (vendored build `vendor/satr-mp4-remux/0.2.0/remux.js`) | an MP4, and the iPhone HLG fixture `tests/fixtures/iphone_hlg.mov` |

### 7.2 Results

| File | Video declared | Audio | Other |
|---|---|---|---|
| original `av.mp4` | 60 fps, 4.0 s, 240 frames (`mdhd` ts 15360, `stts` 240×256) | 4.0 s (`elst` trims 1024 priming samples) | `moov` before `mdat` |
| Python `obx` (auto for H.264 SDR) | **30 fps, 8.0 s** | 4.021 s | extra silent track declaring **~45 h** (`mdhd` mis-packed); original `moov` turned into `free`, new `moov` at the **end** (faststart lost); 64 KB `free` |
| Python `max` | **30 fps, 8.0 s** | 4.021 s | 64 KB `free` |
| Python `safe` | 60 fps, 4.0 s | 4.021 s | `mvhd` duration now reads 8 s; edit lists are reinterpreted, so the AAC priming trim is lost |
| `patch_mp4_for_tiktok` (`btrt` + padding) | 60 fps, 4.0 s | 4.0 s | timing intact |
| JS port `auto` / `obx` / `max` | **30 fps, 8.0 s** | 4.021 s | `auto`/`obx` add an 8 s track whose `stts` has 0 entries |
| JS port `safe` | 60 fps, 4.0 s | 4.021 s | same as Python `safe` |
| Web `remuxMp4` default (`obx: true`) | **30 fps, 8.0 s** | 4.021 s | extra 0.2 s audio track |
| Web `remuxMp4` with `obx: false` | 60 fps, 4.0 s | 4.0 s | correct |
| Web `remuxMp4` default on iPhone MOV (30 fps, 2 s) | **15 fps, 4.0 s** | 2.023 s | extra 0.2 s track |

**Cause.** In MP4, a sample's duration in seconds is `stts delta ÷ mdhd timescale`. The code multiplies the
timescale by `30 / target_fps` (= 0.5 for 60 fps) and leaves the deltas unchanged, so every frame lasts twice as
long. This "makes" a 60 fps file read as 30 fps. Applied to a file that is already 30 fps, it reads as 15 fps.
- The movie timescale (`mvhd`) gets the same scaling. `mvhd` duration and every `elst` segment duration are
  expressed in it, so they all double.
- The audio's `mdhd` is untouched, so it keeps its real length and drifts out of sync with the video.

This is exactly what `patch_mp4_for_tiktok`'s own docstring (`app/mp4_enhance.py:276`) warns against. The
change also conflicts with the project rule: *"Never simply change the FPS metadata … without generating or
preserving the actual frames and timestamps."*

### 7.3 Affected files and functions

**Desktop repo (`satr-studio-desktop`)**

| File | Function / line | Role |
|---|---|---|
| `app/mp4_enhance.py` | `_obx_stealth(path, target_fps)` (line 137); timescale edits at 159 and 176 | `mvhd` and video `mdhd` timescale × 30/fps; old `moov` → `free`; new `moov` + silent `trak` + `mdat` + 64 KB `free` appended at the end |
| `app/mp4_enhance.py` | `_build_silent_trak` (line 71); `mdhd` packed at line 114 | `struct.pack(">III", 0, timescale, dur_ticks)` after version/flags: one 32-bit field is missing, so timescale and duration shift by one field |
| `app/mp4_enhance.py` | `enhance_mp4_container` (line 373); edits at 405 (`mvhd`, `safe` and `max`) and 422 (`mdhd`, `max`) | the `safe` and `max` modes |
| `app/mp4_enhance.py` | `auto_pick_mode` (line 357) | `auto` → `obx` for H.264 SDR, `safe` for HEVC/HDR/10-bit |
| `app/jobs.py` | `_run_quick_boost` (lines 327-336); post-encode container boost (394-402) | calls `enhance_mp4_container` with `container_boost` (Quick Boost defaults to `auto`) |
| `app/models.py` | line 85 | `container_boost` default `"off"` (server default is safe) |
| `static/mp4enhance.js` | `enhanceMp4Container`; timescale edits at lines 78 and 98; silent track 120-194 | JS port, same defect; silent track `stts` empty |
| `static/app.js` | line 1212 (web-mode call, falls back to `safe`); line 1995 (`WEB_PRESETS[0]`: `container_boost: "auto"`) | web mode applies `auto` by default |
| `static/index.html` | lines 452-466 | UI segments off/auto and auto/OBX/Max/Safe |

`patch_mp4_for_tiktok` (line 271), called from `app/jobs.py:410-413` when `tiktok_bypass` is on, keeps timing
intact. It is not part of the defect, although its name should not promise a bypass.

**Web repo (`satr-studio`)**

| File | Function / line | Role |
|---|---|---|
| `packages/satr-mp4-remux/src/remux.ts` | `remuxMp4` options: `obx = true` default (line 339); timescale × 30/fps at lines 201 and 384 | same defect, on by default |
| `vendor/satr-mp4-remux/0.2.0/` | built copy of the above | what the app actually loads |
| `app.js` | line 1255 (instant mode) and line 1404 (`finalizeContainer`): `remuxMp4(bytes)` with defaults | skipped only when the file is already faststart with `isom`/`mp42` brands, so iPhone `qt` MOVs are always remuxed |

### 7.4 Proposed fix (not applied)

1. **Stop editing timing fields.** In `_obx_stealth`, `enhance_mp4_container`, `static/mp4enhance.js` and
   `remux.ts`, remove the `mvhd`/`mdhd` timescale scaling.
   - The neutral choice is to never touch timing in a container pass.
   - If a timescale change is ever needed, it must rescale every field expressed in it, consistently:
     - `mvhd` and `tkhd` durations;
     - `mdhd` duration;
     - every `stts` delta (and `ctts` offsets);
     - `elst` segment durations and media times;
     - `sidx`/`mehd` if present.
   - It should then be verified by decoding.
2. **Fix or drop the silent track.**
   - In Python, `mdhd` v0 is `creation, modification, timescale, duration`; pack four `u32`, not three.
   - In JS, give the track a valid `stts` entry.
   - Better, drop the silent track. Nothing documents that TikTok reads it, and it adds a stream that players and
     editors must handle.
3. **Keep `moov` before `mdat`** (faststart). Do not move it to the end or leave the old `moov` as `free`.
4. **Defaults:**
   - set `auto` to map to the `btrt`-only patch, or to `off`;
   - set `WEB_PRESETS[0].container_boost` to `"off"`;
   - in the web repo, call `remuxMp4(bytes, { obx: false })`, or change the package default to `false`
     in a new package version (the vendored 0.2.0 build must not be edited in place).
5. **Regression tests.** For each mode, on a 60 fps file and a 30 fps MOV with AAC, assert after the pass:
   - decoded frame count and `avg_frame_rate` unchanged;
   - video duration and audio duration each within one frame of the input;
   - `moov` before `mdat`;
   - track count unchanged;
   - pixels identical (frame hashes).

   The scripts in `docs/anti-compression/` already compute all of these.
6. **Wording.** Rename "tiktok_bypass" and "حماية الجودة" labels to plain descriptions of what the pass does, such as
   "container check".

Expected effect: none on the picture, which never changes. The fix removes slow-motion, A/V drift and
broken durations from every file that went through `auto`, `obx`, `max` or `safe`.

---

## 8. Upload-and-compare harness (design, within TikTok's terms)

The simulation answers "which upload survives a generic re-encode best". Only real uploads can answer "what
does TikTok do with this file". The harness uses official routes only.

```
 SATR master ──► candidate exports (same frames, 6-8 s test clips, one variable per candidate)
                    │  each with a small visible frame counter + candidate ID burned in a corner
                    ▼
 upload, by the account owner, on their own test account:
   a) TikTok Content Posting API through SATR's own registered developer app
      (unaudited: posts are private, SELF_ONLY; that is enough, private posts are still processed), or
   b) by hand in TikTok Studio / the app, one post per candidate
                    │
                    ▼
 retrieval of the processed video, by the same owner:
   the app's own save / download feature, then drag-and-drop into SATR
   (watermark and UI regions masked before scoring)
                    │
                    ▼
 alignment:  candidate ID + frame counter → frame-accurate match;
             scale/crop registration (phase correlation) when the rendition is smaller;
             duration, fps, codec and size of the download recorded from ffprobe
                    │
                    ▼
 scoring vs the master: VMAF + VMAF-NEG, SSIM, PSNR, HUD edge retention, weapon PSNR,
                        fast-camera frames, banding (already in app/fps_engine/artifacts.py)
                    │
                    ▼
 results store (SQLite on Windows, Postgres for the cloud) ──► recommender
```

**Rules it keeps:**
- **Own accounts only, official routes only.**
  - Content Posting API with the user's OAuth consent, or manual upload.
  - No scraping of other people's videos.
  - No automation of the TikTok web app or Studio.
  - No reuse of session cookies.
  - No browser extension that rewrites upload requests.
  - No undocumented endpoints.
- **Retrieval is manual by design.** TikTok's documented APIs give SATR no way to fetch the processed file.
  The owner saves it with TikTok's own feature and drops it into SATR. The harness never tries to work around that.
- **No engagement effects.** Posts are private test posts and are deleted after scoring. The harness never measures
  or claims reach, views or ranking.
- **Before any upload:**
  - check TikTok's current Developer Terms and Community Guidelines;
  - get the account owner's consent;
  - keep upload counts within the API's documented limits.
- **Statistics.**
  - The same frames go through every candidate.
  - Each candidate is uploaded ≥ 3 times on different days.
  - A candidate "wins" only if its bootstrap 95% interval clears the baseline's.
- **Scope of a result.** The measurement covers one downloaded rendition. Other viewers may receive another, and the
  report says so.

**Recommender.**
- Per clip, SATR computes the features it already has in `app/fps_engine`:
  - motion (mean frame difference);
  - detail (Laplacian energy);
  - grain (high-frequency energy in flat areas);
  - HUD share;
  - source fps;
  - HDR.
- It recommends the profile with the best median post-upload VMAF for the nearest content class.
- It shows the interval, and says "not enough data" below 5 uploads per class.
- Until real uploads exist, it falls back to the simulation ranking in section 6 and labels it as simulated.

---

## 9. Architecture: one SATR Core, three hosts

```
 ┌────────────────────────── SATR Core (Python 3.12 package) ──────────────────────────┐
 │ probe / timing · fps_engine (pipeline, workflows, denoise) · encode profiles           │
 │ lab (simulate + compare) · harness (align + score) · recommender · container check     │
 │ FFmpeg 7.x CLI (NVENC/NVDEC, libvmaf, zimg) · PyAV for packet timing · NumPy metrics   │
 └──────────▲───────────────────────────────▲──────────────────────────────▲──────────────┘
            │                               │                              │
  Windows app (today)               Web app / PWA (today)          RunPod Serverless worker (new)
  FastAPI + local UI                on-device: probe, preview,     same Core in a CUDA image;
  local NVENC if an RTX GPU,        container check, light jobs     handler(job) → {input URL,
  else CPU x264                     heavy jobs → cloud              profile} → {output URL, report}
            │                               │                              │
            └──────────── job router: run local if the device can, else send to the worker ───┘
                                            │
                              object storage (presigned PUT/GET URLs, short TTL)
                              results DB (SQLite local / Postgres cloud)
```

- **One Core.**
  - The Windows app already runs `app/fps_engine`.
  - The RunPod worker packages the same code with an FFmpeg build that has `--enable-nvenc --enable-cuda-llvm --enable-libvmaf --enable-libzimg`.
  - The handler receives a presigned input URL and a profile, and returns a presigned output URL and the measured report.
  - No video is kept after the job.
- **GPU path on the worker and on RTX PCs:**
  - NVDEC decode → `scale_cuda` → NVENC (preset p7, VBR with CQ, lookahead, spatial and temporal AQ).
  - Denoise *deep* via `nlmeans_opencl` or CPU `nlmeans` where no OpenCL device exists.
  - These are standard FFmpeg features and need checking against the exact build shipped.
- **Web.**
  - The PWA keeps container checks and previews on the device and sends encodes to the worker.
  - The vendored remux package must be fixed before the web app relies on it (section 7.4).
- **No editor.** Every host runs fixed, measured profiles on a whole clip. No timeline, no cutting UI.

---

## 10. Roadmap

| Phase | Deliverable | Done when |
|---|---|---|
| **0. Fix timing** (first, small) | Section 7.4 in `mp4_enhance.py`, `mp4enhance.js`, a new `satr-mp4-remux` version, defaults to `off`/`btrt`; regression tests | Tests from 7.4.5 pass for every mode on MP4 and iPhone MOV; full suite green |
| **1. Better evidence** | FFmpeg with libvmaf on the dev machine; 12 clips × 6-8 s (FPS, racing, MOBA, open-world, sports, dark, HDR iPhone, 30 fps and VFR phone); rerun `bench.py` per clip with VMAF/NEG and encode timings | Per-genre table in section 6 filled from data; bootstrap intervals |
| **2. Harness (manual)** | Candidate export with ID + counter; drag-and-drop scoring of downloads in the Windows app | 3 candidates × 3 uploads scored for 3 genres by a test account |
| **3. Harness (API)** | Content Posting API integration with the user's OAuth consent, private posts; after the TikTok app audit, if pursued | Upload of a candidate set without manual steps (retrieval stays manual) |
| **4. RunPod worker** | Dockerfile with the CUDA FFmpeg build + Core; serverless handler; presigned URLs; per-job report | Same output and metrics as the Windows CPU path on the test set; GPU speed measured |
| **5. Web + router** | PWA sends heavy jobs to the worker; local container check | Same file out of Web and Windows for the same profile |
| **6. Recommender** | Content-class features → profile, with interval and "simulated / measured" label | Recommends only with ≥ 5 real uploads per class; otherwise says simulated |

Each phase ships with its tests run in full before commit. No phase adds bypass claims or metadata-only frame-rate changes.

---

## 11. Test status: what is done and what is not

**Done and reproducible here:**
- 13 candidates × 4 profiles = 52 simulated re-encodes, all complete.
- SSIM/PSNR, HUD, weapon, fine-detail and fast-camera metrics for all 52.
- Container tests on Python, JS and web remux, including the iPhone MOV.

**Not done, or missing:**

| Item | Status |
|---|---|
| Real TikTok uploads | **Not done.** No upload was made; no account or API app was used. |
| VMAF / VMAF-NEG | **Not measured.** This FFmpeg build has no libvmaf. |
| Encode speed per setting | **Missing.** The container restarted mid-run. The resumed run reused the finished encodes, so `encode_s` in `report.json` is 0.0 and is not a measurement. The first run's timings were not saved. |
| GPU / NVENC | **Not tested.** No GPU in this environment. |
| Other genres, HDR, VFR, longer clips | **Not tested.** One FPS clip of 4 s only. |
| Real capture noise | **Not tested.** Grain is synthetic. |
| Vendor tools themselves | **Not run.** No tool was downloaded or used, so their output files were not measured. |
| Harness, worker, recommender | **Designed, not implemented.** |

**Rerun:**
- `python3 docs/anti-compression/bench.py`, then `python3 docs/anti-compression/tables.py report.json`.
- The scripts write to a `work/` folder next to themselves and use absolute paths from the research machine.
  Adjust `SRC` and `sys.path` before running.
- The large media files (reference, 13 candidates, 52 simulations) were not committed. They stayed in a temporary
  scratch folder and are regenerated by `bench.py`.

---

## 12. Sources

TikTok:
- [Content Posting API: media transfer guide][tt-media]
- [Content Posting API: Direct Post reference][tt-direct]
- [Data portability: data types][tt-dp]

Tools:
- [RTX Fury][rtx], [RTX Fury how-to][rtx-how] (read directly)
- [Zilem Method][zilem] (search summary)
- [Vague Transcode][vague] (search summary); [GitHub repository][vague-gh] (404 when fetched)
- [Maska Method, Chrome Web Store][maska-c] (search summary); [Maska, Firefox Add-ons][maska-f]
- [60fps upload manager, Chrome Web Store][fps-ext] (search summary)

Observations and background:
- [yt-dlp issue #9567][ytdlp1], [yt-dlp issue #16950][ytdlp2]
- [GSMArena: TikTok 1080p uploads in select countries][gsm]
- [MSU HEVC codec comparison 2020][msu]
- [Streaming Media on ByteDance's encoder][sm]
- [arXiv 2401.04405][arxiv]
- [Social Media Today: downloads without watermark][smt]
- [TechCrunch: how to download your TikTok videos and data][tc]

[tt-media]: https://developers.tiktok.com/doc/content-posting-api-media-transfer-guide
[tt-direct]: https://developers.tiktok.com/doc/content-posting-api-reference-direct-post
[tt-dp]: https://developers.tiktok.com/doc/data-portability-data-types
[rtx]: https://www.rtxfury.xyz/
[rtx-how]: https://www.rtxfury.xyz/howto
[zilem]: https://www.zilemmethod.com/tiktok-4k-120fps-upload
[vague]: https://transcode.vague-infinity.com/
[vague-gh]: https://github.com/Willsonraiii/vague-transcode
[maska-c]: https://chromewebstore.google.com/detail/maska-method/kobgllimpgkkbmcfdemjikafafmfpgjo
[maska-f]: https://addons.mozilla.org/en-US/firefox/addon/maska-tiktok-upload-method/
[fps-ext]: https://chromewebstore.google.com/detail/60fps-upload-manager/kjdicgdafaigpiaplpaehenffmlcijbj
[ytdlp1]: https://github.com/yt-dlp/yt-dlp/issues/9567
[ytdlp2]: https://github.com/yt-dlp/yt-dlp/issues/16950
[gsm]: https://gsmarena.com/tiktok_enables_1080p_resolution_uploads_in_select_countries-news-52325.php
[msu]: https://www.compression.ru/video/codec_comparison/hevc_2020/4k_report.html
[sm]: https://www.streamingmedia.com/Articles/ReadArticle.aspx?ArticleID=147394
[arxiv]: https://arxiv.org/pdf/2401.04405
[smt]: https://www.socialmediatoday.com/news/tiktok-updates-option-download-clips-without-watermark/720401/
[tc]: https://techcrunch.com/2025/01/17/tiktok-ban-how-to-download-your-videos-and-data
