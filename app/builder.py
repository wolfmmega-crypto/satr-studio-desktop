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
            post.append("cas=strength=0.75")
        else:
            post.append("unsharp=5:5:0.9:3:3:0.0")
        notes.append("حدة متوازنة (CAS)")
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

    # 2) Denoise at source resolution (cheaper, and before sharpening)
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
        if encoder == "libx264":
            args += [*CORE_X264, "-profile:v", "high", "-level:v", "4.2",
                     "-g", gop, "-keyint_min", str(max(1, round(out_fps))), "-sc_threshold", "0"]
        else:
            args += [*CORE_NVENC, "-profile:v", "high", "-level:v", "4.2",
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
            args += ["-rc", "cbr", "-b:v", f"{b}M", "-maxrate", f"{b}M", "-bufsize", f"{b * 2}M"]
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
    fc, _, _ = build_filter(info, tiktok_settings(s), plain=original, still=True)
    return [toolchain.ffmpeg, "-hide_banner", "-nostdin", "-loglevel", "error",
            "-ss", f"{max(0.0, t):.3f}", "-i", src, "-filter_complex", fc, "-map", "[vout]",
            "-frames:v", "1", "-f", "image2pipe", "-c:v", "mjpeg", "-q:v", "3", "pipe:1"]


def build_command(src: str, out: str, info: dict, s: Settings, force_cpu: bool = False,
                  frames: dict | None = None) -> tuple[list[str], dict]:
    """frames: AI-made frames (ai_engine.prepare) to encode instead of the source's own video."""
    if frames:
        v = dict(info["video"], width=frames["width"], height=frames["height"], fps=frames["fps"],
                 fps_raw=f"{frames['fps']:g}", hdr=False, rotation=0)
        info = dict(info, video=v)
        s = s.model_copy(update={"interpolation": "none", "denoise_level": 0, "denoise": "off",
                                 "hdr_tonemap": False})
    pre_notes: list[str] = []
    if s.tiktok_mode == "max":
        return build_max_command(src, out, info)
    if s.tiktok_mode in ("size", "direct"):  # "direct" (the removed pass-through) is read as Safe-Pass
        return build_safepass_command(src, out, info, frames)
    s = tiktok_settings(s)
    encoder, is_gpu, enc_notes = pick_encoder(s, force_cpu)
    fc, out_fps, notes = build_filter(info, s)

    slow = s.tiktok_mode == "slowmo60"
    dur = float(info.get("duration") or 0) * (2 if slow else 1)
    cmd = [toolchain.ffmpeg, "-hide_banner", "-nostdin", "-y", "-loglevel", "error",
           "-progress", "pipe:1", "-nostats",
           *(["-framerate", f"{frames['fps']:g}", "-i", frames["pattern"], "-i", src] if frames else ["-i", src]),
           "-filter_complex", fc, "-map", "[vout]"]
    if info.get("audio") and not slow:
        cmd += ["-map", f"{1 if frames else 0}:a:0", "-c:a", "aac", "-b:a", f"{s.audio_bitrate}k", "-ar", "48000", "-ac", "2"]
        if s.audio_normalize and toolchain.has_filter("loudnorm"):
            cmd += ["-af", "loudnorm=I=-14:TP=-1.0:LRA=11"]
            notes.append("Loudness Normalization (-14 LUFS)")
    else:
        cmd += ["-an"]
    cmd += video_encoder_args(s, encoder, out_fps / 2 if slow else out_fps, dur)
    if s.strip_metadata:
        cmd += ["-map_metadata", "-1", "-map_chapters", "-1"]
    # index first, and a 60000 timescale: exact for 60, 30, 25, 24 and the 1001 rates
    cmd += ["-max_muxing_queue_size", "2048", *MUX, out]

    meta = {"encoder": encoder, "gpu": is_gpu, "out_fps": out_fps, "notes": pre_notes + enc_notes + notes}
    return cmd, meta


def build_max_command(src: str, out: str, info: dict) -> tuple[list[str], dict]:
    """Satr Max: the picture is copied untouched (4K, HDR, every frame as recorded); only the sound is made
    AAC 192k 48 kHz and the MP4 rewritten with its index first and a 60000 timescale."""
    v = info["video"]
    cmd = [toolchain.ffmpeg, "-hide_banner", "-nostdin", "-y", "-loglevel", "error", "-progress", "pipe:1", "-nostats",
           "-i", src, "-map", "0:v:0", "-c:v", "copy"]
    if str(v.get("codec", "")).lower() in ("hevc", "h265"):
        cmd += ["-tag:v", "hvc1"]
    cmd += ["-map", "0:a:0", *AAC_192] if info.get("audio") else ["-an"]
    cmd += ["-map_metadata", "-1", "-map_chapters", "-1", *MUX, out]
    notes = ["سَطر ماكس: الصورة منسوخة بدون إعادة ترميز",
             f"{v.get('width')}x{v.get('height')} · {float(v.get('fps') or 0):g}fps" + (" · HDR محفوظ" if v.get("hdr") else "")]
    return cmd, {"encoder": "copy", "gpu": False, "out_fps": float(v.get("fps") or 0), "notes": notes}


# Ultra Pass-Through (tiktok_mode "direct"): the H.264/HEVC stream is copied bit for bit into a fresh
# MP4 (mp42 brand, index first, 60000 timescale, timestamps regenerated from zero). Only clean sources
# qualify: constant ~60 fps, SDR, at most DIRECT_MAX_BPS. Everything else goes through Satr Core.
DIRECT_CODECS = ("h264", "hevc")
DIRECT_FPS = (59.5, 60.5)
DIRECT_MAX_BPS = 20_000_000
DIRECT_VFR_TOLERANCE = 0.5  # fps between the average rate and the stream's base rate
_BT709_OK = ("", "unknown", "bt709")  # tags we may stamp as BT.709 without changing what the colours mean


def direct_eligible(info: dict) -> tuple[bool, str]:
    v = (info or {}).get("video") or {}
    codec = str(v.get("codec") or "").lower()
    fps, tbr = float(v.get("fps") or 0), float(v.get("tbr") or 0)
    if codec not in DIRECT_CODECS:
        return False, f"الترميز {codec or 'غير معروف'} وليس H.264 أو HEVC"
    if v.get("hdr"):
        return False, "ألوان HDR تحتاج تحويل إلى BT.709"
    if not DIRECT_FPS[0] <= fps <= DIRECT_FPS[1]:
        return False, f"{fps:g} فريم وليس 60"
    if tbr and abs(tbr - fps) > DIRECT_VFR_TOLERANCE:
        return False, "معدل الفريمات متغير (VFR)"
    if (v.get("bitrate") or 0) > DIRECT_MAX_BPS:
        return False, f"البت ريت {v['bitrate'] / 1e6:.1f}M فوق 20M"
    return True, ""


def direct_rate(v: dict) -> tuple[int, int]:
    """The source's real frame rate as a fraction: 60/1, or 60000/1001 for a 59.94 clip."""
    raw = str(v.get("fps_raw") or "")
    if "/" in raw:
        n, d = (int(x) for x in raw.split("/", 1))
        if n > 0 and d > 0:
            return n, d
    fps = float(v.get("fps") or 60)
    return (60000, 1001) if abs(fps - 59.94) < 0.03 else (round(fps), 1)


def direct_vui_bsf(v: dict) -> list[str]:
    """Ultra Pass-Through: write the stream's real timing and colour into its own VUI, no re-encode.
    Only called for a source direct_eligible() passed (H.264/HEVC, constant ~60 fps, SDR), so every flag
    states what the stream already is: fixed frame rate, 60 (or 59.94) fps, and, where the source is
    untagged or already BT.709 limited range, BT.709 limited range. Anything else keeps its own tags."""
    n, d = direct_rate(v)
    hevc = str(v.get("codec")).lower() == "hevc"
    # H.264: a frame is two field ticks, so time_scale/num_units_in_tick = 2 x fps; HEVC counts frames
    opts = [f"tick_rate={n}/{d}", "num_ticks_poc_diff_one=1"] if hevc else [f"tick_rate={2 * n}/{d}", "fixed_frame_rate_flag=1"]
    tags = [str(v.get(k) or "").lower() for k in ("color_primaries", "color_transfer", "color_space")]
    if not v.get("hdr") and all(t in _BT709_OK for t in tags):
        opts += ["colour_primaries=1", "transfer_characteristics=1", "matrix_coefficients=1"]
    if str(v.get("color_range") or "").lower() in ("", "unknown", "tv") and not str(v.get("pix_fmt") or "").startswith("yuvj"):
        opts.append("video_full_range_flag=0")
    return ["-bsf:v", ("hevc_metadata=" if hevc else "h264_metadata=") + ":".join(opts)]


def _bsf_works(src: str, bsf: list[str]) -> bool:
    """Some FFmpeg builds cannot rewrite every SPS (e.g. setting fixed_frame_rate_flag on a stream that had it
    off trips their low_delay_hrd_flag check), so the filter is tried on the first frames before the job."""
    import subprocess
    try:
        r = subprocess.run([toolchain.ffmpeg, "-hide_banner", "-nostdin", "-v", "error", "-i", src, "-map", "0:v:0",
                            "-c:v", "copy", *bsf, "-frames:v", "5", "-f", "null", "-"],
                           capture_output=True, timeout=30, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        return r.returncode == 0
    except Exception:
        return False


def direct_bsf_checked(src: str, v: dict) -> tuple[list[str], str]:
    full = direct_vui_bsf(v)
    if _bsf_works(src, full):
        return full, ""
    lite = ["-bsf:v", ":".join(o for o in full[1].split(":") if not o.startswith("fixed_frame_rate_flag"))]
    if _bsf_works(src, lite):
        return lite, "علم الفريمات الثابتة ما انكتب (قيد في FFmpeg)، باقي الترويسة مكتوبة"
    return [], "FFmpeg ما يقدر يعدّل ترويسة هذا البث، فانحفظت كما هي"


def build_direct_command(src: str, out: str, info: dict) -> tuple[list[str], dict]:
    v = info["video"]
    bsf, bsf_note = direct_bsf_checked(src, v)
    cmd = [toolchain.ffmpeg, "-hide_banner", "-nostdin", "-y", "-loglevel", "error", "-progress", "pipe:1", "-nostats",
           "-fflags", "+genpts", "-i", src, "-map", "0:v:0", "-c:v", "copy", *bsf]
    if str(v.get("codec", "")).lower() == "hevc":
        cmd += ["-tag:v", "hvc1"]
    cmd += ["-map", "0:a:0", *AAC_192] if info.get("audio") else ["-an"]
    cmd += ["-map_metadata", "-1", "-map_chapters", "-1", "-avoid_negative_ts", "make_zero",
            "-brand", "mp42", *MUX, out]
    notes = ["التمرير الفائق: الصورة منسوخة كما هي بدون إعادة ترميز",
             f"{v.get('width')}x{v.get('height')} · {float(v.get('fps') or 0):g}fps · حاوية mp42 · VUI ثابت"]
    if bsf_note:
        notes.append(bsf_note)
    return cmd, {"encoder": "copy", "gpu": False, "out_fps": float(v.get("fps") or 0), "notes": notes}


# TikTok Safe-Pass 1080p (tiktok_mode "size", the default): every clip encoded once to one fixed spec.
# The picture keeps its proportions inside 1080x1920 on black, gets a light unsharp, and leaves at 60 fps CFR.
SAFEPASS_VF = ("scale=1080:1920:force_original_aspect_ratio=decrease,pad=1080:1920:(ow-iw)/2:(oh-ih)/2:black,"
               "unsharp=5:5:0.6:5:5:0.0")
SAFEPASS_TONEMAP = ("zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,"
                    "tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv,format=yuv420p,")
SAFEPASS_X264 = ["-c:v", "libx264", "-preset", "medium", "-crf", "18", "-maxrate", "13M", "-bufsize", "26M",
                 "-profile:v", "high", "-level:v", "4.2", "-pix_fmt", "yuv420p",
                 "-g", "120", "-keyint_min", "60", "-sc_threshold", "0",
                 "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709"]


def build_safepass_command(src: str, out: str, info: dict, frames: dict | None = None) -> tuple[list[str], dict]:
    v = info.get("video") or {}
    hdr = bool(v.get("hdr")) and not frames and toolchain.has_filter("zscale") and toolchain.has_filter("tonemap")
    cmd = [toolchain.ffmpeg, "-hide_banner", "-nostdin", "-y", "-loglevel", "error", "-progress", "pipe:1", "-nostats",
           *(["-framerate", f"{frames['fps']:g}", "-i", frames["pattern"], "-i", src] if frames else ["-i", src]),
           "-map", "0:v:0", "-vf", (SAFEPASS_TONEMAP if hdr else "") + SAFEPASS_VF, "-r", "60", "-fps_mode", "cfr",
           *SAFEPASS_X264]
    cmd += ["-map", f"{1 if frames else 0}:a:0", *AAC_192] if info.get("audio") else ["-an"]
    cmd += ["-map_metadata", "-1", "-max_muxing_queue_size", "2048", *MUX, out]
    notes = ["معالجة سَطر القياسية: 1080x1920 · 60fps ثابت · x264 medium CRF 18 بحد 13 Mbps"]
    if hdr:
        notes.append("ألوان HDR تحوّلت إلى BT.709")
    return cmd, {"encoder": "libx264", "gpu": False, "out_fps": 60.0, "notes": notes}
