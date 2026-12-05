# Recon: Flow Motion (FlowTik) — Windows desktop

Scope: the core loop only: pick video -> enhance -> export a TikTok-ready file.
For: Satr Studio desktop (our own product). Features and flow only, nothing the app owns.

## Sources
| source | url | notes |
|---|---|---|
| main window screenshot (user) | replica/screens/S01-main.png | the whole app is one window |
| FlowTik Chrome extension page (user pasted text) | https://chromewebstore.google.com/detail/flowtik-120-fps/kbklilopalpkdoedbjcehcmigpmikcpe | 60 FPS method, 120 PRO, CapCut settings |
| flowtik.org | https://flowtik.org/ | unreachable from this session (DNS) |

## Screens
| ID | screen | how you get there | purpose | key components | states seen |
|---|---|---|---|---|---|
| S01 | Main window | app launch | everything | 3 columns: INPUT, AI ENHANCEMENT (preview/drop), ADJUSTMENTS | empty (no video) |
| S02 | Settings | gear icon bottom-left | app settings | unknown | not seen |
| S03 | Export | EXPORT TO TIKTOK button | encode + hand off | progress (guess) | not seen |

## Flows
F01 Make a TikTok-ready clip (happy path: 3 clicks + drop)
  S01 drop video (or "..." browse) -> optional LUT "..." -> adjust sliders -> EXPORT TO TIKTOK
  edge: no video, invalid LUT, very long clip, no NVIDIA GPU for "DLSS"

## Components
- Labelled file picker (text field + "..." button): Video File, LUT Filter
- Dropdown: Frame Rate (120 seen), Video Encoder (H.264 seen)
- Toggle + slider pair: CLEAN AI (off), DETAILS PRO (off)
- Numeric slider with value pill: Bitrate (18)
- Secondary button: RESET TO DEFAULT
- Primary button: EXPORT TO TIKTOK
- Big pill toggle with badge: "DLSS 5" (vendor trademark: we do not copy name or logo)
- Drop zone / preview, 9:16
- Footer: settings gear, Telegram link, brand mark

## Inferred data model (local app, no accounts seen)
Settings  video_path, lut_path, fps (60|120), encoder (h264|hevc), clean_ai (on, 0-100),
          details_pro (on, 0-100), bitrate_mbps (~18), dlss (bool)
  evidence: S01 controls. confidence: high for fields, low for value ranges.

## What each control most likely does (guesses, marked)
- CLEAN AI: denoise strength (guess: hqdn3d/nlmeans style). Satr: "مانع التشويش" (4 steps).
- DETAILS PRO: detail/sharpen strength. Satr: Sharpen slider.
- LUT Filter: apply a .cube colour LUT. Satr: missing.
- DLSS: AI upscale/interpolation on NVIDIA (guess). Satr: MCI interpolation + lanczos scale.
- Bitrate 18: target Mbps. Satr: bitrate + 15 Mbps TikTok mode.

## Cannot clone (skip)
- "DLSS" name and logo: NVIDIA trademark.
- "Flow Motion"/FlowTik name, crown mark, look.
- "120 PRO bypass expected compression": method unpublished; we do not guess at evading TikTok processing.

## Size
3 screens, 1 flow, 1 entity. Satr already has ~80%. Missing: LUT import, 0-100 sliders, reset button.
Size: S (a weekend).
