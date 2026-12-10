"""Builds the FFmpeg command line (filter graph + encoder flags) for one job."""
from __future__ import annotations

import math

from .ffmpeg_utils import toolchain
from .models import Settings

NVENC_PRESET = {"max": "p7", "balanced": "p5", "fast": "p3"}
X26X_PRESET = {"max": "slow", "balanced": "medium", "fast": "veryfast"}
SVT_PRESET = {"max": "4", "balanced": "6", "fast": "8"}        # SVT-AV1: 0 (slowest) .. 13
AOM_CPU_USED = {"max": "4", "balanced": "6", "fast": "8"}
GPU_ENCODERS = {"h264": "h264_nvenc", "hevc": "hevc_nvenc", "av1": "av1_nvenc"}
CPU_ENCODERS = {"h264": ["libx264"], "hevc": ["libx265"], "av1": ["libsvtav1", "libaom-av1"]}


def _even(n: float) -> int:
    n = int(round(n))
    return n if n % 2 == 0 else n + 1


def h264_level(w: int, h: int, fps: float) -> str:
    fs = math.ceil(w / 16) * math.ceil(h / 16)
    mbps = fs * fps
    if fs <= 8704 and mbps <= 522_240:
        return "4.2"
    if fs <= 36_864 and mbps <= 983_040:
        return "5.1"
    if fs <= 36_864 and mbps <= 2_073_600:
        return "5.2"
    return "6.0" if mbps <= 4_177_920 else "6.1"  # 4K at 120 fps


def pick_encoder(s: Settings, force_cpu: bool = False) -> tuple[str, bool, list[str]]:
    """Return (encoder_name, is_gpu, notes)."""
    notes: list[str] = []
    gpu_name = GPU_ENCODERS[s.codec]
    if s.encoder != "cpu" and not force_cpu:
        if toolchain.nvenc_ok(s.codec):
            return gpu_name, True, notes
        if s.encoder == "gpu" or s.codec == "av1":
            hint = " (AV1 NVENC يتطلب RTX 40 أو أحدث)" if s.codec == "av1" else ""
            notes.append(f"{gpu_name} غير متاح على هذا الجهاز{hint} – تم التحويل إلى CPU")
    for cpu_name in CPU_ENCODERS[s.codec]:
        if toolchain.has_encoder(cpu_name):
            return cpu_name, False, notes
    notes.append(f"لا يوجد مرمّز {s.codec.upper()} للمعالج في نسخة FFmpeg هذه – تم استخدام libx264 (H.264)")
    return "libx264", False, notes


# Colour looks. They run after scaling and before the manual eq / sharpen sliders.
COLOR_LOOKS = {
    "gaming": "eq=contrast=1.12:saturation=1.38:gamma=0.97,unsharp=3:3:0.35:3:3:0.0",
    "teal_orange": ("colorbalance=rs=-0.07:gs=-0.01:bs=0.10:rm=0.03:bm=-0.02:rh=0.09:gh=0.03:bh=-0.09,"
                    "eq=contrast=1.06:saturation=1.12"),
    "crisp": "curves=all='0/0 0.25/0.22 0.5/0.5 0.75/0.78 1/1',eq=saturation=1.04,unsharp=3:3:0.25:3:3:0.0",
    "moody": ("curves=all='0/0.035 0.3/0.22 0.6/0.54 1/0.93',colorbalance=bs=0.06:bm=0.02:rh=0.03,"
              "eq=contrast=1.08:saturation=0.86"),
    "vivid": "eq=contrast=1.08:saturation=1.22,vibrance=intensity=0.25,unsharp=3:3:0.2:3:3:0.0",
    "golden": ("colorbalance=rs=0.06:gs=0.02:bs=-0.07:rm=0.05:bm=-0.05:rh=0.04:bh=-0.06,"
               "eq=contrast=1.05:saturation=1.1:gamma=1.03"),
    "night": ("colorbalance=rs=-0.05:bs=0.08:rm=-0.03:bm=0.06:bh=0.03,"
              "curves=all='0/0.02 0.5/0.47 1/0.97',eq=contrast=1.1:saturation=0.95"),
    "bw": "hue=s=0,curves=all='0/0 0.25/0.2 0.75/0.82 1/1',eq=contrast=1.12",
    "pastel": "curves=all='0/0.06 0.5/0.53 1/0.97',eq=contrast=0.92:saturation=0.85:brightness=0.02",
}
COLOR_LOOK_NAMES = {"vivid": "Vivid Pop", "golden": "Golden Hour", "night": "Cool Night", "bw": "Black & White", "pastel": "Soft Pastel", "gaming": "Gaming Vibrant", "teal_orange": "Cinema Teal & Orange",
                    "crisp": "Crisp Clean", "moody": "Dark Moody"}
LUT_DIR = None  # set by main at start-up: where uploaded .cube files live
DENOISE_STEPS = {"off": 0, "light": 25, "medium": 50, "strong": 80}
DENOISE = {
    "light": "hqdn3d=1.5:1.5:4:4",
    "medium": "hqdn3d=3:3:6:6",
    "strong": "nlmeans=s=3.5:p=7:r=15",
}



def denoise_filter(s) -> str:
    """0-100 strength (the slider), or the older off/light/medium/strong steps."""
    lvl = s.denoise_level if s.denoise_level is not None else DENOISE_STEPS.get(s.denoise, 0)
    if lvl <= 0:
        return ""
    k = lvl / 100
    t = 1 + 11 * k
    return f"hqdn3d={0.5 + 6 * k:.2f}:{0.4 + 5 * k:.2f}:{t:.2f}:{t * 0.9:.2f}"


def deband_filter(s) -> str:
    """Remove banding artifacts (gradients staircase). Enabled by the deband setting."""
    if not getattr(s, "deband", False):
        return ""
    return "deband=1thr=0.02:2thr=0.02:3thr=0.02:4thr=0.02:range=16:blur=true"

def look_filters(s: Settings, notes: list[str]) -> list[str]:
    """LUT, colour look, manual colour and sharpening: shared by video export, preview and image mode."""
    post: list[str] = []
    lut = (LUT_DIR / f"{s.lut_id}.cube") if (s.lut_id and LUT_DIR) else None
    if lut and lut.is_file():
        esc = str(lut).replace("\\", "/").replace("'", "").replace(":", "\\:")
        post.append(f"lut3d=file='{esc}':interp=tetrahedral")
        notes.append("LUT filter")
    if s.color_preset in COLOR_LOOKS:
        post.append(COLOR_LOOKS[s.color_preset])
        notes.append(f"Color look: {COLOR_LOOK_NAMES[s.color_preset]}")
    if (abs(s.saturation - 1) > 1e-3 or abs(s.contrast - 1) > 1e-3 or abs(s.brightness) > 1e-3
            or abs(s.gamma - 1) > 1e-3):
        post.append(f"eq=contrast={s.contrast:.3f}:saturation={s.saturation:.3f}:brightness={s.brightness:.3f}"
                    f":gamma={s.gamma:.3f}")
    if abs(s.warmth) > 1e-3:
        w = s.warmth
        post.append(f"colorbalance=rs={w * 0.30:.3f}:bs={-w * 0.30:.3f}:rm={w * 0.25:.3f}:bm={-w * 0.25:.3f}"
                    f":rh={w * 0.15:.3f}:bh={-w * 0.15:.3f}")
    if abs(s.vibrance) > 1e-3:
        post.append(f"vibrance=intensity={s.vibrance:.3f}")
    if s.smart_sharpen:
        if toolchain.has_filter("cas"):
            post.append("cas=strength=0.45")
        else:
            post.append("unsharp=5:5:0.65:3:3:0.0")
        notes.append("حدة نظيفة (CAS 0.45)")
    elif s.sharpen > 0:
        post.append(f"unsharp=5:5:{s.sharpen:.2f}:5:5:0.0")
    return post


# Motion blur in three strengths: each output frame is a weighted mix of its neighbours (tmix
# normalises the weights), the smear a fast camera or game move has on film.
# Motion blur (off unless the user turns it on): each frame mixed with its two neighbours, centre weighted.
MOTION_BLUR = "tmix=frames=3:weights='1 2 1'"


def build_filter(info: dict, s: Settings, plain: bool = False, still: bool = False) -> tuple[str, float, list[str]]:
    """Return (filter_complex, output_fps, notes).

    plain: only frame the source into the output canvas (the "before" side of a preview).
    still: single-frame preview, so frame-rate filters are skipped.
    """
    v = info["video"]
    W, H = _even(s.width), _even(s.height)
    src_w, src_h, src_fps = v["width"], v["height"], v["fps"] or 30.0
    notes: list[str] = []
    pre: list[str] = []

    # 1) HDR (HLG / PQ from iPhone etc.) -> SDR bt709, otherwise colours look washed out on TikTok
    if v.get("hdr") and s.hdr_tonemap and not plain:
        if toolchain.has_filter("zscale") and toolchain.has_filter("tonemap"):
            pre.append("zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,"
                       "tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv,format=yuv420p")
            notes.append("HDR → SDR (bt709 tone-mapping)")
        else:
            notes.append("المصدر HDR لكن فلتر zscale غير متوفر في FFmpeg – لن يتم Tone-mapping")

    # 2a) Deband at source resolution (before denoise, removes gradient staircase)
    db = deband_filter(s)
    if db and not plain:
        pre.append(db)
        notes.append("Deband (إزالة تدرجات السلم)")

    # 2b) Denoise at source resolution (cheaper, and before sharpening)
    dn = denoise_filter(s)
    if dn and not plain:
        pre.append(dn)

    # 3) Frame rate / interpolation
    out_fps = float(s.fps) if s.fps else src_fps
    if s.tiktok_mode == "size" and out_fps > 60:
        out_fps = 60.0
        notes.append("TikTok plays 60 fps max: capped at 60")
    fps_filter: str | None = None
    if s.fps:
        target = s.fps
        if src_fps < target - 0.5 and s.interpolation != "none":
            if s.interpolation == "mci":
                # real in-between frames from motion vectors; a wide search keeps fast game/car motion clean,
                # scene-cut detection stops smearing across cuts
                fps_filter = (f"minterpolate=fps={target}:mi_mode=mci:mc_mode=aobmc:"
                              f"me_mode=bidir:me=epzs:search_param=48:vsbmc=1:scd=fdiff:scd_threshold=6")
                notes.append(f"Frame Interpolation (MCI) {src_fps:g} → {target} fps")
            else:
                fps_filter = f"minterpolate=fps={target}:mi_mode=blend"
                notes.append(f"Frame Blending {src_fps:g} → {target} fps")
        else:
            fps_filter = f"fps={target}"
            if src_fps < target - 0.5:
                notes.append(f"Frame Duplication {src_fps:g} → {target} fps (no interpolation)")
    else:
        # keep source rate but force constant frame-rate (phones record VFR)
        fps_filter = f"fps={v.get('fps_raw') or round(src_fps, 3)}"

    # motion interpolation is expensive: run it on whichever resolution is smaller
    if still:
        fps_filter = None
    interp_after_scale = bool(fps_filter) and fps_filter.startswith("minterpolate") and src_w * src_h > W * H
    if fps_filter and not interp_after_scale:
        pre.append(fps_filter)

    # 4) Post-scale enhancement
    post: list[str] = []
    if interp_after_scale:
        post.append(fps_filter)
    if s.motion_blur != "off" and not plain and not still:
        post.append(MOTION_BLUR)
        notes.append("موشن بلور (3 فريمات 1-2-1)")
    if not plain:
        post.extend(look_filters(s, notes))
    if s.tiktok_mode == "slowmo60" and not still:
        post.append("setpts=2.0*PTS")  # every 60 fps frame kept, shown at 30 fps: 2x longer slow motion
        notes.append("60 سلو موشن: المدة ×2 وكل الفريمات محفوظة")
    post.append("setsar=1")
    post.append("format=yuv420p")

    pre_s = ",".join(pre) if pre else "null"
    post_s = ",".join(post)

    # 5) Geometry
    same_aspect = src_h and abs((src_w / src_h) - (W / H)) < 0.01
    mode = "crop" if same_aspect else s.fit_mode
    if not same_aspect:
        label = {"blur": "Blurred Background", "crop": "Crop to Fill", "pad": "Letterbox"}[mode]
        notes.append(f"{src_w}x{src_h} → {W}x{H} (9:16) · {label}")
    elif (src_w, src_h) != (W, H):
        notes.append(f"{'Upscale' if src_w < W else 'Downscale'} {src_w}x{src_h} → {W}x{H} (Lanczos)")

    lanczos = "bicubic" if plain else "lanczos"
    if mode == "blur":
        bw, bh = _even(W / 4), _even(H / 4)
        fc = (f"[0:v]{pre_s},split=2[bg][fg];"
              f"[bg]scale={bw}:{bh}:force_original_aspect_ratio=increase,crop={bw}:{bh},"
              f"gblur=sigma={s.blur_strength},eq=brightness=-0.06,scale={W}:{H}:flags=bicubic[bgb];"
              f"[fg]scale={W}:{H}:force_original_aspect_ratio=decrease:force_divisible_by=2:flags={lanczos}[fgs];"
              f"[bgb][fgs]overlay=(W-w)/2:(H-h)/2,{post_s}[vout]")
    elif mode == "pad":
        fc = (f"[0:v]{pre_s},scale={W}:{H}:force_original_aspect_ratio=decrease:force_divisible_by=2:"
              f"flags={lanczos},pad={W}:{H}:(ow-iw)/2:(oh-ih)/2:color=black,{post_s}[vout]")
    else:
        fc = (f"[0:v]{pre_s},scale={W}:{H}:force_original_aspect_ratio=increase:flags={lanczos},"
              f"crop={W}:{H},{post_s}[vout]")
    return fc, out_fps, notes


# Satr Core (tiktok_mode "size"): one fixed TikTok delivery spec, whatever the source (VFR phone clips,
# 10-bit HEVC, 100+ Mbps game captures): 1080x1920, constant 60 fps, H.264 High@4.2, CRF 16 capped at 16 Mbps
# (buffer 32), closed 2-second GOP with no scene-cut keyframes, BT.709, AAC 192k 48 kHz, index first.
TIKTOK_SPEC = {"width": 1080, "height": 1920, "fps": 60, "codec": "h264", "audio_bitrate": 192}
CORE_X264 = ["-preset", "slow", "-crf", "16", "-maxrate", "16M", "-bufsize", "32M"]
CORE_NVENC = ["-preset", "p7", "-tune", "hq", "-rc", "vbr", "-cq", "17", "-b:v", "15M", "-maxrate", "16M", "-bufsize", "32M"]
AAC_192 = ["-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-ac", "2"]
MUX = ["-movflags", "+faststart", "-video_track_timescale", "60000"]


# Final optional step: MP4 atom patch (mvhd + video mdhd timescale, app/fps_engine/container_patch.py).
# On by default in the pro_tiktok_1080p60 recipe only; every other mode keeps it off, whatever the flag says.
TIKTOK_BYPASS_PATCH_DEFAULTS = {"pro_tiktok_1080p60": True}


def tiktok_bypass_patch_enabled(s: Settings) -> bool:
    default = TIKTOK_BYPASS_PATCH_DEFAULTS.get(s.recipe or "")
    if default is None:
        return False
    return default if s.tiktok_bypass_patch is None else bool(s.tiktok_bypass_patch)


def finalize_output(path, s: Settings, target_fps: float) -> dict | None:
    """Run the optional final steps on a finished export. Returns the atom-patch report, or None when off."""
    if not tiktok_bypass_patch_enabled(s) or not target_fps:
        return None
    from .fps_engine.container_patch import patch_file
    return patch_file(path, target_fps=float(target_fps))


def tiktok_settings(s: Settings) -> Settings:
    """The settings an export really uses: TikTok mode pins the delivery spec, the look stays the user's."""
    return s.model_copy(update=TIKTOK_SPEC) if s.tiktok_mode in ("size", "slowmo60") else s


def video_encoder_args(s: Settings, encoder: str, out_fps: float, dur: float = 0) -> list[str]:
    tt = s.tiktok_mode in ("size", "slowmo60")
    W, H = _even(s.width), _even(s.height)
    b, m = s.bitrate_mbps, max(s.maxrate_mbps, s.bitrate_mbps)
    gop = str(max(1, round(out_fps * 2)))  # 2-second GOP, friendly to TikTok's transcoder
    args: list[str] = ["-c:v", encoder]

    if tt and encoder in ("libx264", "h264_nvenc"):
        lvl = h264_level(W, H, out_fps)
        if encoder == "libx264":
            args += [*CORE_X264, "-profile:v", "high", "-level:v", lvl,
                     "-g", gop, "-keyint_min", str(max(1, round(out_fps))), "-sc_threshold", "0"]
        else:
            args += [*CORE_NVENC, "-profile:v", "high", "-level:v", lvl,
                     "-g", gop, "-strict_gop", "1", "-no-scenecut", "1", "-forced-idr", "1",
                     "-bf", "3", "-coder", "cabac", "-spatial-aq", "1", "-temporal-aq", "1", "-rc-lookahead", "32"]
        return args + ["-fps_mode", "cfr", "-r", f"{out_fps:g}", "-pix_fmt", "yuv420p",
                       "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv"]

    if encoder.endswith("_nvenc"):
        args += ["-preset", NVENC_PRESET[s.quality_preset], "-tune", "hq",
                 "-spatial-aq", "1", "-aq-strength", "8", "-rc-lookahead", "32"]
        if encoder == "h264_nvenc":
            args += ["-profile:v", "high", "-level", h264_level(W, H, out_fps), "-bf", "3",
                     "-temporal-aq", "1", "-coder", "cabac"]
        elif encoder == "av1_nvenc":
            args += ["-temporal-aq", "1"]
            if s.quality_preset == "max":
                args += ["-multipass", "fullres"]
        else:
            args += ["-profile:v", "main", "-tag:v", "hvc1"]
        if s.rate_control == "cbr":
            # maxrate above the bitrate (pro recipe: 45 / 50 / 50) is kept as headroom and used as the buffer
            args += ["-rc", "cbr", "-b:v", f"{b}M", "-maxrate", f"{m}M", "-bufsize", f"{m if m > b else b * 2}M"]
        elif s.rate_control == "cq":
            args += ["-rc", "vbr", "-cq", str(s.cq), "-b:v", "0", "-maxrate", f"{m}M", "-bufsize", f"{m * 2}M"]
        else:
            args += ["-rc", "vbr", "-b:v", f"{b}M", "-maxrate", f"{m}M", "-bufsize", f"{m * 2}M"]
    elif encoder == "libx264":
        args += ["-preset", X26X_PRESET[s.quality_preset], "-profile:v", "high",
                 "-level", h264_level(W, H, out_fps), "-tune", "film"]
        if s.rate_control == "cbr":
            args += ["-b:v", f"{b}M", "-minrate", f"{b}M", "-maxrate", f"{b}M", "-bufsize", f"{b * 2}M",
                     "-x264-params", "nal-hrd=cbr:force-cfr=1"]
        elif s.rate_control == "cq":
            args += ["-crf", str(s.cq), "-maxrate", f"{m}M", "-bufsize", f"{m * 2}M"]
        else:
            args += ["-b:v", f"{b}M", "-maxrate", f"{m}M", "-bufsize", f"{m * 2}M"]
    elif encoder == "libsvtav1":
        # SVT-AV1 has no true CBR outside low-delay mode, so CBR maps to capped VBR at the target rate
        args += ["-preset", SVT_PRESET[s.quality_preset]]
        if s.rate_control == "cq":
            args += ["-crf", str(s.cq), "-maxrate", f"{m}M", "-bufsize", f"{m * 2}M"]
        elif s.rate_control == "cbr":
            # maxrate == bitrate switches SVT-AV1 into real CBR, which requires low-delay mode and fails
            args += ["-b:v", f"{b}M"]
        else:
            args += ["-b:v", f"{b}M", "-maxrate", f"{m}M", "-bufsize", f"{m * 2}M"]
        args += ["-svtav1-params", "tune=0:enable-overlays=1"]
    elif encoder == "libaom-av1":
        args += ["-cpu-used", AOM_CPU_USED[s.quality_preset], "-row-mt", "1", "-tiles", "2x2"]
        if s.rate_control == "cq":
            args += ["-crf", str(s.cq), "-b:v", "0"]
        else:
            mm = b if s.rate_control == "cbr" else m
            args += ["-b:v", f"{b}M", "-maxrate", f"{mm}M", "-bufsize", f"{mm * 2}M"]
    else:  # libx265
        args += ["-preset", X26X_PRESET[s.quality_preset], "-profile:v", "main", "-tag:v", "hvc1"]
        if s.rate_control == "cq":
            args += ["-crf", str(s.cq), "-maxrate", f"{m}M", "-bufsize", f"{m * 2}M"]
        else:
            mm = b if s.rate_control == "cbr" else m
            args += ["-b:v", f"{b}M", "-maxrate", f"{mm}M", "-bufsize", f"{mm * 2}M"]
        args += ["-x265-params", "log-level=error"]

    # constant frame rate stamped on the file: TikTok plays 60 fps only from a clean CFR source
    args += ["-fps_mode", "cfr", "-r", f"{out_fps:g}", "-g", gop, "-pix_fmt", "yuv420p",
             "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv"]
    return args


def build_preview_command(src: str, info: dict, s: Settings, t: float, original: bool) -> list[str]:
    """One JPEG frame through the same filter graph the export uses (minus frame-rate changes)."""
    v = info.get("video") or {}
    from . import broadcast
    if broadcast.is_broadcast(s) and not original:
        vf = broadcast.enhancement_chain(v, [], still=True)
    else:
        vf = None
    vf = vf or (SAFEPASS_SCALE if original else safepass_filter(
        v, s.model_copy(update={"interpolation": "none", "motion_blur": "off"}), []))
    return [toolchain.ffmpeg, "-hide_banner", "-nostdin", "-loglevel", "error",
            "-ss", f"{max(0.0, t):.3f}", "-i", src, "-vf", vf, "-map", "0:v:0",
            "-frames:v", "1", "-f", "image2pipe", "-c:v", "mjpeg", "-q:v", "3", "pipe:1"]


def build_command(src: str, out: str, info: dict, s: Settings, force_cpu: bool = False,
                  frames: dict | None = None) -> tuple[list[str], dict]:
    """Every export goes through TikTok Safe-Pass 1080p. frames: AI-made frames (ai_engine.prepare) to encode
    instead of the source's own video; they are already at the target rate, so no in-between frames are added.
    The broadcast presets (CBR 1080p60 / 1080p30) take their own path through app/broadcast.py."""
    from . import broadcast
    if broadcast.is_broadcast(s) and not frames:
        return broadcast.build_command(src, out, info, s)
    if frames:
        v = dict(info["video"], width=frames["width"], height=frames["height"], fps=frames["fps"],
                 fps_raw=f"{frames['fps']:g}", hdr=False, rotation=0)
        info = dict(info, video=v)
        s = s.model_copy(update={"denoise_level": 0, "denoise": "off", "hdr_tonemap": False})
    return build_safepass_command(src, out, info, frames, s, force_cpu)


# TikTok Safe-Pass 1080p (tiktok_mode "size", the default and only TikTok engine).
# Auto rules, read from ffprobe: HDR (PQ/HLG or BT.2020) is tone-mapped to BT.709; a source under 50 fps gets
# in-between frames (blend = fps 60 + tmix 1:1, fast; mci = minterpolate, high); 50 fps and up keeps its own
# frames, pinned to 60 CFR. Then 1080x1920 keeping proportions on black, the user's look and sharpness.
SAFEPASS_SCALE = "scale=1080:1920:force_original_aspect_ratio=decrease,pad=1080:1920:(ow-iw)/2:(oh-ih)/2:black"
SAFEPASS_SCALE_4K = ("scale=2160:3840:force_original_aspect_ratio=decrease:flags=lanczos,"
                     "pad=2160:3840:(ow-iw)/2:(oh-ih)/2:black")
SAFEPASS_4K_SHARPEN = 0.15  # 4K adds this to the sharpness slider: 0.6 -> 0.75
SAFEPASS_TONEMAP = ("zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,"
                    "tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv,format=yuv420p")
SAFEPASS_BLEND = "fps=60,tmix=frames=2:weights='1 1'"
# Motion blur the way f0e/blur does it: interpolate to 2x the output rate, blend an odd number of
# neighbours with bell weights (blur amount 1 = one output frame interval), keep every 2nd frame.
SAFEPASS_BLUR = "tmix=frames=3:weights='1 2 1',framestep=2"
_ZS_MATRIX = {"bt709": "709", "smpte170m": "170m", "bt470bg": "470bg", "bt2020nc": "2020_ncl", "bt2020c": "2020_cl"}
_ZS_PRIM = {"bt709": "709", "smpte170m": "170m", "bt470bg": "470bg", "bt2020": "2020", "smpte432": "smpte432"}
_ZS_TRC = {"bt709": "709", "smpte170m": "601", "bt470bg": "601", "iec61966-2-1": "iec61966-2-1",
           "smpte2084": "smpte2084", "arib-std-b67": "arib-std-b67", "bt2020-10": "2020_10"}


def _zs_input(v: dict, hdr: bool) -> str:
    """zscale input hints from the probe tags, so a clip with missing or odd tags still converts right."""
    sd = 0 < (v.get("height") or 0) < 720 and 0 < (v.get("width") or 0) < 720
    base = "2020" if hdr else ("170m" if sd else "709")
    m = _ZS_MATRIX.get(v.get("color_space") or "", "2020_ncl" if hdr else base)
    p = _ZS_PRIM.get(v.get("color_primaries") or "", base)
    t = _ZS_TRC.get(v.get("color_transfer") or "", "smpte2084" if hdr else ("601" if sd else "709"))
    full = v.get("color_range") == "pc" or str(v.get("pix_fmt") or "").startswith("yuvj")
    return f"tin={t}:min={m}:pin={p}:rin={'full' if full else 'limited'}"


def color_fix(v: dict) -> str | None:
    """SDR that is not plain BT.709 8-bit limited (10-bit, full range, BT.601 phone clips): convert to
    BT.709 limited with error-diffusion dither instead of only retagging, so colours and banding hold."""
    full = v.get("color_range") == "pc" or str(v.get("pix_fmt") or "").startswith("yuvj")
    deep = (v.get("bit_depth") or 8) > 8 or any(x in str(v.get("pix_fmt") or "") for x in ("10", "12"))
    odd = (v.get("color_primaries") or "bt709") not in ("bt709", "unknown") or \
          (v.get("color_space") or "bt709") not in ("bt709", "unknown")
    if not (full or deep or odd):
        return None
    return f"zscale={_zs_input(v, False)}:m=709:p=709:t=709:r=limited:d=error_diffusion,format=yuv420p"
SAFEPASS_MCI = "minterpolate=fps=60:mi_mode=mci:mc_mode=aobmc:me_mode=bidir:vsbmc=1"
SAFEPASS_COLOR = ["-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709"]
SAFEPASS_X264 = ["-c:v", "libx264", "-preset", "medium", "-crf", "18", "-maxrate", "13M", "-bufsize", "26M",
                 "-profile:v", "high", "-level:v", "__LVL__", "-pix_fmt", "yuv420p",
                 "-g", "120", "-keyint_min", "60", "-sc_threshold", "0", *SAFEPASS_COLOR]
SAFEPASS_NVENC = ["-c:v", "h264_nvenc", "-preset", "p6", "-rc", "vbr", "-cq", "19", "-b:v", "12M", "-maxrate", "13M",
                  "-bufsize", "26M", "-profile:v", "high", "-level:v", "__LVL__", "-pix_fmt", "yuv420p", "-g", "120",
                  *SAFEPASS_COLOR]
# High-fidelity 60 fps (Settings.hifi60): 1080x1920, constant 60 fps, H.264 High@4.2, 14 Mbps CBR,
# fixed 2-second closed GOP with no scene-cut keyframes, BT.709 limited range
HIFI60_X264 = ["-c:v", "libx264", "-preset", "slow", "-profile:v", "high", "-level:v", "__LVL__",
               "-b:v", "14M", "-minrate", "14M", "-maxrate", "14M", "-bufsize", "28M",
               "-x264-params", "nal-hrd=cbr:force-cfr=1", "-pix_fmt", "yuv420p",
               "-g", "120", "-keyint_min", "120", "-sc_threshold", "0", *SAFEPASS_COLOR, "-color_range", "tv"]
HIFI60_NVENC = ["-c:v", "h264_nvenc", "-preset", "p6", "-tune", "hq", "-profile:v", "high", "-level:v", "__LVL__",
                "-rc", "cbr", "-b:v", "14M", "-maxrate", "14M", "-bufsize", "28M", "-pix_fmt", "yuv420p",
                "-g", "120", "-strict_gop", "1", "-no-scenecut", "1", "-forced-idr", "1", "-bf", "3",
                "-spatial-aq", "1", "-temporal-aq", "1", "-rc-lookahead", "32", *SAFEPASS_COLOR, "-color_range", "tv"]
HIFI60_AUDIO = ["-af", "aresample=async=1:first_pts=0", *AAC_192]
HDR_TRANSFERS = ("smpte2084", "arib-std-b67")


def is_hdr(v: dict) -> bool:
    return bool(v.get("hdr")) or str(v.get("color_transfer") or "") in HDR_TRANSFERS \
        or str(v.get("color_primaries") or "") == "bt2020"


def safepass_filter(v: dict, s: Settings | None, notes: list[str], frames: bool = False) -> str:
    chain: list[str] = []
    zs = toolchain.has_filter("zscale")
    if is_hdr(v) and not frames and zs and toolchain.has_filter("tonemap"):
        chain.append(SAFEPASS_TONEMAP.replace("zscale=t=linear", f"zscale={_zs_input(v, True)}:t=linear", 1))
        notes.append("تم ضبط ألوان HDR تلقائياً لمنع البهتان")
    elif not frames and zs and (fix := color_fix(v)):
        chain.append(fix)
        notes.append("ألوان المقطع تحوّلت بدقة إلى BT.709 (مع dither يمنع التدرج)")
    src_fps = float(v.get("fps") or 0)
    interp = s.interpolation if s else "blend"
    blur = bool(s) and s.motion_blur != "off"
    if not frames and 0 < src_fps < 50 and interp != "none":
        mci = interp == "mci" and toolchain.has_filter("minterpolate")
        if blur:  # f0e/blur style: 120 fps in-betweens blended down to 60
            up = SAFEPASS_MCI.replace("fps=60", "fps=120") if mci else "minterpolate=fps=120:mi_mode=blend"
            chain.append(f"{up},{SAFEPASS_BLUR}")
            notes.append(f"تنعيم {src_fps:g} إلى 60 فريم بأسلوب blur: فريمات 120 مدموجة بموشن بلور طبيعي")
        else:
            chain.append(SAFEPASS_MCI if mci else SAFEPASS_BLEND)
            notes.append(f"تنعيم {src_fps:g} إلى 60 فريم ({'توليد فريمات' if mci else 'دمج الحركة'})")
    uhd = bool(s) and s.out_res == "2160"
    chain.append(SAFEPASS_SCALE_4K if uhd else SAFEPASS_SCALE)
    if s:
        if uhd and not s.smart_sharpen and s.sharpen > 0:
            s = s.model_copy(update={"sharpen": min(2.0, s.sharpen + SAFEPASS_4K_SHARPEN)})
        chain += look_filters(s, notes)
    else:
        chain.append("unsharp=5:5:0.6:5:5:0.0")
    return ",".join(chain)


def _safepass_cbr(enc: list[str], mbps: float) -> list[str]:
    """Swap Safe-Pass's VBR/CRF rate options for a constant bitrate of *mbps*."""
    drop = {"-rc", "-cq", "-crf", "-b:v", "-maxrate", "-bufsize"}
    out: list[str] = []
    it = iter(enc)
    for a in it:
        if a in drop:
            next(it, None)
            continue
        out.append(a)
    b, buf = f"{mbps:g}M", f"{mbps * 2:g}M"
    rate = ["-b:v", b, "-minrate", b, "-maxrate", b, "-bufsize", buf]
    if "h264_nvenc" in out:
        return out + ["-rc", "cbr", *rate]
    return out + [*rate, "-x264-params", "nal-hrd=cbr"]


def build_safepass_command(src: str, out: str, info: dict, frames: dict | None = None,
                           s: Settings | None = None, force_cpu: bool = False) -> tuple[list[str], dict]:
    v = info.get("video") or {}
    notes: list[str] = []
    vf = safepass_filter(v, s, notes, bool(frames))
    gpu = bool(s) and s.encoder != "cpu" and not force_cpu and toolchain.nvenc_ok("h264")
    hifi = bool(s) and s.hifi60
    if hifi and s.out_res != "1080":
        s = s.model_copy(update={"out_res": "1080"})  # this mode is defined at 1080x1920 / Level 4.2
        vf = safepass_filter(v, s, [], bool(frames))
    uhd = bool(s) and s.out_res == "2160"
    out_w, out_h = (2160, 3840) if uhd else (1080, 1920)
    lvl = h264_level(out_w, out_h, 60.0)
    enc = list(SAFEPASS_NVENC if gpu else SAFEPASS_X264)
    if hifi:
        enc = list(HIFI60_NVENC if gpu else HIFI60_X264)
    elif uhd:
        swap = {"13M": "18M", "26M": "36M", "12M": "16M"}
        enc = [swap.get(a, a) for a in enc]
    if s and s.tiktok_bypass and not hifi and s.rate_control == "cbr":
        enc = _safepass_cbr(enc, s.bitrate_mbps)
    enc = [lvl if a == "__LVL__" else a for a in enc]
    cmd = [toolchain.ffmpeg, "-hide_banner", "-nostdin", "-y", "-loglevel", "error", "-progress", "pipe:1", "-nostats",
           *(["-framerate", f"{frames['fps']:g}", "-i", frames["pattern"], "-i", src] if frames else ["-i", src]),
           "-map", "0:v:0", "-vf", vf, "-r", "60", "-fps_mode", "cfr", *enc]
    cmd += ["-map", f"{1 if frames else 0}:a:0", *(HIFI60_AUDIO if hifi else AAC_192)] if info.get("audio") else ["-an"]
    cmd += ["-map_metadata", "-1", "-max_muxing_queue_size", "2048", *MUX, out]
    cap = "18" if uhd else "13"
    head = (f"NVENC p6 CQ 19 · بحد {cap} Mbps" if gpu else f"x264 medium CRF 18 بحد {cap} Mbps")
    if hifi:
        head = ("NVENC p6" if gpu else "x264 slow") + f" · CBR 14 Mbps · High@{lvl} · GOP ثابت ثانيتين"
    size = "2160x3840 (تكبير lanczos)" if uhd else "1080x1920"
    return cmd, {"encoder": "h264_nvenc" if gpu else "libx264", "gpu": gpu, "out_fps": 60.0,
                 "notes": [f"معالجة سَطر {'4K' if uhd else 'القياسية'}: {size} · 60fps ثابت · {head}", *notes]}
