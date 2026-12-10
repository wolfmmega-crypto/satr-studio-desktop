"""The three processing modes and the FFmpeg commands behind them.

native  Native FPS Preservation. Keeps the frames the source really has. A CFR source is
        re-timed onto an exact grid at its own rate (no frame added or removed); a VFR source
        is made CFR at its dominant rate with FFmpeg's fps filter, which places every frame by
        its real timestamp and repeats or drops only where the recording itself was uneven.
        Never goes above the source's real rate.
motion  High FPS Motion Enhancement. Native correction first, then motion-compensated
        interpolation (FFmpeg minterpolate, bidirectional block matching with overlapped
        blocks) generates the in-between frames for 60 or 120 fps. CPU only, no extra install.
ai      AI Frame Interpolation. Native correction, then RIFE 4.26 (rife-ncnn-vulkan, the same
        engine the app's Silk feature downloads) draws the in-between frames on the GPU.

In every mode the output frame count equals duration x output rate, and the stream's
declared rate is the rate the frames are spaced at; `validate` checks both on the file.
"""
from __future__ import annotations

import shutil
import subprocess
import time
from dataclasses import asdict, dataclass
from fractions import Fraction
from pathlib import Path

from ..ffmpeg_utils import CREATE_NO_WINDOW, probe, toolchain
from .profiles import COLOR_ARGS, encoder_args, pick_encoder
from .timing import analyze_timing, frame_ticks, resample_filter, snap_rate

MODES = {
    "native": "Native FPS Preservation",
    "motion": "High FPS Motion Enhancement",
    "ai": "AI Frame Interpolation (RIFE)",
}
SCALE_FLAGS = "lanczos+accurate_rnd+full_chroma_int+full_chroma_inp"


class PlanError(ValueError):
    pass


# Gaming Denoise: spatial / short-window filters only. Temporal averagers (atadenoise, tmix, tmedian,
# lagfun) smear fast motion into ghost trails, so they are never part of a denoise level.
DENOISE = {
    "off": [],
    "light": ["hqdn3d=2.0:1.5:3.0:2.5"],
    "deep": ["nlmeans=s=1.5:p=5:r=9", "unsharp=5:5:0.25:5:5:0"],
    # pro recipe: light deband for gradients, then a gentle hqdn3d, both on the source frames before any scaling
    "pro": ["deband=1thr=0.015:2thr=0.015:3thr=0.015:4thr=0.015:range=12:blur=1", "hqdn3d=1.5:1.2:2.5:2.0"],
}
GHOSTING_FILTERS = ("atadenoise", "tmix", "tmedian", "lagfun")


def denoise_filters(level: str) -> list[str]:
    if level not in DENOISE:
        raise PlanError(f"denoise must be one of {', '.join(DENOISE)}")
    chain = DENOISE[level]
    assert not any(f.split("=")[0] in GHOSTING_FILTERS for f in chain), "ghosting filter in a denoise level"
    return list(chain)


@dataclass
class Options:
    mode: str = "native"            # native | motion | ai
    target_fps: int = 60            # 60 | 120 (native: 0 = keep the source rate)
    codec: str = "h264"             # h264 | hevc
    encoder: str = "auto"           # auto | gpu | cpu
    size: str = "1080x1920"         # WxH or "source"
    fit: str = "pad"                # pad | crop | blur (centre 1:1 square over a blurred full-frame background)
    quality: str = "max"            # max | balanced
    audio_kbps: int = 320
    crf: int | None = None          # Studio: quality target (CRF for x264/x265, CQ for NVENC) instead of the profile's
    bitrate_mbps: float | None = None  # Studio: average video bitrate instead of a quality target
    motion_blur: bool = False       # blend pairs of real or generated frames at twice the output rate
    blur_strength: float = 1.0      # weight of the second frame of each pair (1.0 = equal blend)
    denoise: str = "off"            # off | light (hqdn3d) | deep (nlmeans + light unsharp)
    sharpen: float = 0.0            # contrast-adaptive sharpening (cas) strength, 0 = off (unsharp if cas is missing)
    contrast: float = 1.0           # eq contrast on the output frames (1.0 = unchanged)
    saturation: float = 1.0         # eq saturation on the output frames (1.0 = unchanged)
    supersample: bool = False       # build the layout on a 4/3 larger canvas (1440x2560 for 1080x1920), then lanczos down
    rc: str = "vbr"                 # vbr | cbr (with bitrate_mbps)
    maxrate_mbps: float | None = None
    bufsize_mbps: float | None = None
    gop: int | None = None          # keyframe interval in frames (default: 2 s)
    bframes: int | None = None

    def check(self) -> None:
        if self.mode not in MODES:
            raise PlanError(f"unknown mode {self.mode!r}")
        if self.target_fps not in (0, 30, 60, 120):
            raise PlanError("target_fps must be 30, 60 or 120 (or 0 in native mode)")
        if self.mode != "native" and self.target_fps not in (60, 120):
            raise PlanError("motion and ai modes need target_fps 60 or 120")
        if self.crf is not None and not 0 <= self.crf <= 51:
            raise PlanError("crf must be 0-51")
        if self.bitrate_mbps is not None and not 0.5 <= self.bitrate_mbps <= 200:
            raise PlanError("bitrate_mbps must be 0.5-200")
        if self.codec not in ("h264", "hevc") or self.encoder not in ("auto", "gpu", "cpu"):
            raise PlanError("codec must be h264/hevc and encoder auto/gpu/cpu")
        if self.fit not in ("pad", "crop", "blur") or self.quality not in ("max", "balanced"):
            raise PlanError("fit must be pad/crop/blur and quality max/balanced")
        if not 0.05 <= self.blur_strength <= 1.0:
            raise PlanError("blur_strength must be 0.05-1.0")
        if self.rc not in ("vbr", "cbr"):
            raise PlanError("rc must be vbr or cbr")
        if not 0.0 <= self.sharpen <= 1.0:
            raise PlanError("sharpen must be 0-1")
        if not 0.5 <= self.contrast <= 1.5 or not 0.5 <= self.saturation <= 1.5:
            raise PlanError("contrast and saturation must be 0.5-1.5")
        denoise_filters(self.denoise)


def look_filters(opts: Options) -> list[str]:
    """Light finishing on the final frames: eq contrast/saturation, then CAS sharpening.
    Spatial only: no frame is added, removed or retimed."""
    out: list[str] = []
    if abs(opts.contrast - 1.0) > 1e-6 or abs(opts.saturation - 1.0) > 1e-6:
        out.append(f"eq=contrast={opts.contrast:g}:saturation={opts.saturation:g}")
    if opts.sharpen > 0:
        if toolchain.has_filter("cas") or not toolchain.info.get("filters"):
            out.append(f"cas=strength={opts.sharpen:g}")
        else:
            out.append(f"unsharp=5:5:{opts.sharpen * 1.6:.2f}:5:5:0")
    return out


# وصفة المحترفين 1080p60, in this order: real CFR 60 (RIFE / minterpolate) -> tmix blur 30% -> deband + hqdn3d before
# scaling -> 1440x2560 supersample -> lanczos to 1080x1920 -> eq (contrast 1.04, saturation 1.0) -> cas 0.45 ->
# BT.709 tv, NVENC CBR 45M. Real frames only: no timescale rewrite, no container bypass.
RECIPES: dict[str, dict] = {
    "pro_tiktok_1080p60": {
        "target_fps": 60, "size": "1080x1920", "fit": "blur", "codec": "h264", "encoder": "gpu",
        "quality": "max", "motion_blur": True, "blur_strength": 0.30, "denoise": "pro", "supersample": True,
        "sharpen": 0.45, "contrast": 1.04, "saturation": 1.0,
        "rc": "cbr", "bitrate_mbps": 45.0, "maxrate_mbps": 50.0, "bufsize_mbps": 50.0, "gop": 60, "bframes": 2,
    },
}


def recipe_options(name: str, **override) -> Options:
    """Options for a named recipe. Motion mode generates the in-between frames (AI mode when RIFE is installed)."""
    if name not in RECIPES:
        raise PlanError(f"unknown recipe {name!r}")
    mode = "ai" if rife_available() else "motion"
    return Options(**{"mode": mode, **RECIPES[name], **override})


# --------------------------------------------------------------------- helpers
def rife_paths() -> tuple[Path, Path]:
    from ..ai_engine import RIFE, SILK_MODELS
    return RIFE, SILK_MODELS["silk"]


def rife_available() -> bool:
    exe, model = rife_paths()
    return exe.is_file() and (model / "flownet.bin").is_file()


def _rate_str(r: Fraction) -> str:
    return f"{r.numerator}/{r.denominator}"


def _out_size(opts: Options, info: dict) -> tuple[int, int]:
    v = info["video"]
    if opts.size == "source":
        return int(v["width"]) // 2 * 2, int(v["height"]) // 2 * 2
    try:
        w, h = (int(x) for x in opts.size.lower().split("x"))
    except ValueError:
        raise PlanError(f"bad size {opts.size!r}") from None
    if not (240 <= w <= 4096 and 240 <= h <= 4096):
        raise PlanError("size out of range")
    return w // 2 * 2, h // 2 * 2


# swscale names for the matrices ffprobe reports
_MATRIX = {"bt709": "bt709", "smpte170m": "smpte170m", "bt470bg": "bt470", "smpte240m": "smpte240m",
           "bt2020nc": "bt2020", "bt2020c": "bt2020", "fcc": "fcc"}


def source_matrix(v: dict) -> tuple[str, str]:
    """(swscale input matrix, input range) for a probed video stream.

    Untagged video is common (screen recorders, many game capture tools). swscale would read it
    as BT.601 and convert it to BT.709, which visibly shifts saturated colours and luma. Follow the
    usual convention instead: untagged HD (720p and up) is BT.709, smaller is BT.601.
    """
    m = _MATRIX.get(v.get("color_space") or "")
    if not m:
        m = "bt709" if max(v.get("width") or 0, v.get("height") or 0) >= 1280 or \
            min(v.get("width") or 0, v.get("height") or 0) >= 720 else "smpte170m"
    rng = "full" if v.get("color_range") == "pc" else "tv"
    return m, rng


def _scale_filter(w: int, h: int, fit: str, in_matrix: str = "bt709", in_range: str = "tv") -> str:
    """Lanczos with full-precision chroma, explicit input and BT.709 output matrix, 4:2:0 output."""
    common = (f"flags={SCALE_FLAGS}:in_color_matrix={in_matrix}:in_range={in_range}:"
              "out_color_matrix=bt709:out_range=tv")
    if fit == "blur":
        # gaming layout: the centre square of the frame, full width, over a blurred copy that fills the frame.
        # The background is blurred at 1/8 size (cheap at 4K), then scaled back up
        bw, bh = max(2, w // 8 // 2 * 2), max(2, h // 8 // 2 * 2)
        return (f"split=2[sbg][sfg];"
                f"[sbg]scale={bw}:{bh}:force_original_aspect_ratio=increase:{common},crop={bw}:{bh},"
                f"boxblur=luma_radius=6:luma_power=2,eq=brightness=-0.05,scale={w}:{h}:flags=bicubic[bgo];"
                f"[sfg]crop='min(iw,ih)':'min(iw,ih)',scale={w}:{w}:{common}[fgo];"
                f"[bgo][fgo]overlay=x=0:y=({h}-{w})/2,format=yuv420p,setsar=1")
    if fit == "crop":
        chain = f"scale={w}:{h}:force_original_aspect_ratio=increase:{common},crop={w}:{h}"
    else:
        chain = (f"scale={w}:{h}:force_original_aspect_ratio=decrease:force_divisible_by=2:{common},"
                 f"pad={w}:{h}:(ow-iw)/2:(oh-ih)/2:color=black")
    return f"{chain},format=yuv420p,setsar=1"


def _tonemap(info: dict, notes: list[str]) -> str | None:
    v = info["video"]
    if not v.get("hdr"):
        return None
    if toolchain.has_filter("zscale"):
        notes.append("HDR source tone-mapped to SDR BT.709 (Hable)")
        return ("zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=hable:desat=0,"
                "zscale=t=bt709:m=bt709:r=tv,format=yuv420p")
    notes.append("HDR source but this FFmpeg has no zscale: colours are converted without tone-mapping")
    return None


def _minterpolate(rate: Fraction) -> str:
    return (f"minterpolate=fps={_rate_str(rate)}:mi_mode=mci:mc_mode=aobmc:me_mode=bidir:me=epzs:"
            "vsbmc=1:scd=fdiff:scd_threshold=8")


# ------------------------------------------------------------------------ plan
def plan(src: str | Path, opts: Options, info: dict | None = None, timing: dict | None = None) -> dict:
    """Decide rates, filters and encoder for one export. Raises PlanError for impossible requests."""
    opts.check()
    info = info or probe(src)
    if not info or not info.get("video"):
        raise PlanError("no video stream")
    timing = timing or analyze_timing(src)
    notes: list[str] = []
    src_rate = snap_rate(timing.get("nominal_fps") or info["video"].get("fps") or 30)
    kind = timing.get("kind")
    if kind == "vfr":
        notes.append(f"VFR source ({timing['intervals']['consistency_pct']}% of frame intervals on the grid): "
                     f"made constant at {float(src_rate):g} fps from the real timestamps")
    elif kind == "near_cfr":
        notes.append(f"near-CFR source: {timing['intervals']['long_gaps']} gap(s) filled by repeating the previous "
                     "frame at its real timestamp")

    target = Fraction(opts.target_fps) if opts.target_fps else src_rate
    mode = opts.mode
    if mode == "native":
        if target > src_rate:
            notes.append(f"Native mode keeps the source's real {float(src_rate):g} fps; "
                         f"use Motion or AI mode to generate {opts.target_fps} fps")
            out_rate = src_rate
        else:
            out_rate = target
            if target < src_rate:
                notes.append(f"{float(src_rate):g} → {float(target):g} fps by dropping frames (no new frames)")
    else:
        if target <= src_rate:
            notes.append(f"source is already {float(src_rate):g} fps: no frames generated, "
                         f"{'kept' if target == src_rate else 'reduced'} to {float(target):g} fps")
        out_rate = target
    # motion blur: average pairs of frames at twice the output rate (a 360-degree shutter look).
    # Uses real frames when the source has them, generated frames in motion / ai mode, else nothing.
    blur = "off"
    gen_rate = out_rate
    if opts.motion_blur:
        ratio = src_rate / (2 * out_rate)
        if src_rate >= 2 * out_rate and abs(float(ratio) - round(float(ratio))) < 0.01:
            blur = "real"
            notes.append(f"motion blur from real frames: pairs of {float(2 * out_rate):g} fps frames blended")
        elif mode in ("motion", "ai"):
            blur, gen_rate = "generated", 2 * out_rate
            notes.append(f"motion blur: frames generated at {float(gen_rate):g} fps, then pairs blended")
        else:
            notes.append("motion blur skipped: it needs frames above the output rate (use Motion or AI mode)")
    interpolate = mode in ("motion", "ai") and gen_rate > src_rate
    if mode == "ai" and interpolate and not rife_available():
        raise PlanError("AI mode needs the RIFE engine (installed with Prism/Silk from the app's AI tab)")

    w, h = _out_size(opts, info)
    enc, gpu = pick_encoder(opts.codec, opts.encoder)
    if opts.encoder == "gpu" and not gpu:
        notes.append("NVENC not usable on this machine: encoding on the CPU")

    duration = float(timing.get("duration") or info.get("duration") or 0)
    v = info["video"]
    tm = _tonemap(info, notes)
    # denoise the source's own frames, before any rate change, interpolation or scaling:
    # cleaner blocks for motion matching, and no generated or blended frame is filtered twice
    dn = denoise_filters(opts.denoise)
    if dn:
        notes.append(f"gaming denoise ({opts.denoise}): {', '.join(f.split('=')[0] for f in dn)}")
    pre = ["setpts=PTS-STARTPTS"] + ([tm] if tm else []) + dn
    # after the HDR tone-map the picture is already BT.709 limited range
    in_m, in_r = ("bt709", "tv") if tm else source_matrix(v)
    if opts.supersample:
        sw, sh = w * 4 // 3 // 2 * 2, h * 4 // 3 // 2 * 2
        scale = _scale_filter(sw, sh, opts.fit, in_m, in_r)
        down = [f"scale={w}:{h}:flags=lanczos", "setsar=1"]
        notes.append(f"supersample: layout built at {sw}x{sh}, then lanczos to {w}x{h}")
    else:
        sw, sh = w, h
        scale = _scale_filter(w, h, opts.fit, in_m, in_r)
        down = []
    if in_m != "bt709" or in_r != "tv":
        notes.append(f"colour matrix {in_m}/{in_r} converted to BT.709 limited range")
    shrink = v["width"] * v["height"] >= sw * sh and not opts.supersample
    steps: list[str] = []
    blend = [f"tmix=frames=2:weights=1 {opts.blur_strength:g}", "framestep=2", f"fps=fps={_rate_str(out_rate)}"]
    if mode == "ai" and interpolate:
        # frames at the source's real rate, already at the output size (RIFE cost scales with pixels)
        extract_vf = ",".join(pre + [f"fps=fps={_rate_str(src_rate)}", scale])
        vf = ",".join((blend if blur == "generated" else []) + down
                      + [f"scale=flags={SCALE_FLAGS}:out_color_matrix=bt709:out_range=tv,format=yuv420p,setsar=1"])
        steps = [f"frames at {float(src_rate):g} fps", f"RIFE 4.26 → {float(gen_rate):g} fps"] \
            + (["blend frame pairs"] if blur == "generated" else []) + ["encode"]
    else:
        extract_vf = None
        rate_chain = [f"fps=fps={_rate_str(src_rate)}"]
        if interpolate:
            # minterpolate stops at the last source frame. Holding that frame for two more source intervals
            # and cutting at duration x rate makes video and audio end together, with no timestamp gaps
            rate_chain += ["tpad=stop_mode=clone:stop=2", _minterpolate(gen_rate),
                           f"trim=end_frame={round(duration * float(gen_rate))}"]
            steps = [f"CFR at {float(src_rate):g} fps", f"motion-compensated interpolation → {float(gen_rate):g} fps"]
            if blur == "generated":
                rate_chain += blend
                steps.append("blend frame pairs")
        elif blur == "real":
            rate_chain = [resample_filter(float(src_rate), 2 * out_rate, kind == "cfr")] + blend
            steps = [f"{float(src_rate):g} → {float(2 * out_rate):g} fps", "blend real frame pairs"]
        elif out_rate != src_rate:
            rate_chain = [resample_filter(float(src_rate), out_rate, kind == "cfr")]
            steps = [f"{float(src_rate):g} → {float(out_rate):g} fps (frame drop)"]
        else:
            steps = [f"CFR at the source's {float(src_rate):g} fps"]
        # interpolate at the smaller of the two sizes: fewer pixels to match blocks on
        vf = ",".join(pre + ([scale] + rate_chain if shrink else rate_chain + [scale]) + down)
        steps.append("encode")

    look = look_filters(opts)
    if look:
        vf = ",".join([vf] + look)
        notes.append("finish: " + ", ".join(f.replace("=", " ", 1) for f in look))
        steps.insert(len(steps) - 1, "contrast / saturation / sharpen")
    if dn:
        steps.insert(0, f"gaming denoise: {opts.denoise}")
    return {
        "mode": mode, "mode_label": MODES[mode], "options": asdict(opts),
        "src_kind": kind, "src_rate": _rate_str(src_rate), "src_fps": round(float(src_rate), 3),
        "out_rate": _rate_str(out_rate), "out_fps": round(float(out_rate), 3),
        "interpolated": interpolate, "gen_rate": _rate_str(gen_rate), "motion_blur": blur, "denoise": opts.denoise,
        "width": w, "height": h,
        "encoder": enc, "gpu": gpu, "codec": opts.codec,
        "vf": vf, "extract_vf": extract_vf, "steps": steps, "notes": notes,
        "duration": duration, "expected_frames": round(duration * float(out_rate)),
        "has_audio": bool(info.get("audio")),
    }


# --------------------------------------------------------------------- commands
def encode_command(src: str | Path, out: str | Path, p: dict, frames_pattern: str | None = None) -> list[str]:
    rate = Fraction(p["out_rate"])
    timescale, _ = frame_ticks(rate)
    cmd = [toolchain.ffmpeg, "-hide_banner", "-nostdin", "-y", "-loglevel", "error",
           "-progress", "pipe:1", "-nostats"]
    if frames_pattern:
        # image sequence: each picture is one frame at exactly 1/rate
        cmd += ["-framerate", p.get("gen_rate") or p["out_rate"], "-i", frames_pattern, "-i", str(src),
                "-map", "0:v:0", "-map", "1:a:0?"]
    else:
        cmd += ["-i", str(src), "-map", "0:v:0", "-map", "0:a:0?"]
    cmd += ["-vf", p["vf"], "-fps_mode", "cfr", "-r", p["out_rate"], "-pix_fmt", "yuv420p"]
    o = p["options"]
    cmd += encoder_args(p["codec"], p["encoder"], rate, p["width"], p["height"], o["quality"],
                        crf=o.get("crf"), bitrate_mbps=o.get("bitrate_mbps"), rc_mode=o.get("rc") or "vbr",
                        maxrate_mbps=o.get("maxrate_mbps"), bufsize_mbps=o.get("bufsize_mbps"),
                        gop=o.get("gop"), bframes=o.get("bframes"))
    cmd += COLOR_ARGS
    if p["has_audio"]:
        cmd += ["-c:a", "aac", "-b:a", f"{p['options']['audio_kbps']}k", "-ar", "48000",
                "-af", "aresample=async=1:first_pts=0"]
        if frames_pattern:
            cmd += ["-shortest"]
    cmd += ["-map_metadata", "-1", "-map_chapters", "-1", "-video_track_timescale", str(timescale),
            "-avoid_negative_ts", "make_zero", "-movflags", "+faststart", str(out)]
    return cmd


def extract_command(src: str | Path, p: dict, frames_dir: Path) -> list[str]:
    return [toolchain.ffmpeg, "-hide_banner", "-nostdin", "-y", "-loglevel", "error", "-i", str(src),
            "-map", "0:v:0",
            "-vf", p["extract_vf"] + f",scale=in_color_matrix=bt709:in_range=tv:flags={SCALE_FLAGS},format=rgb24", "-fps_mode", "cfr",
            "-an", str(frames_dir / "%08d.png")]


def rife_command(in_dir: Path, out_dir: Path, target_frames: int) -> list[str]:
    exe, model = rife_paths()
    return [str(exe), "-i", str(in_dir), "-o", str(out_dir), "-m", str(model), "-n", str(target_frames), "-f", "png"]


def rife_target_frames(p: dict, src_frames: int) -> int:
    return max(src_frames, round(src_frames * Fraction(p.get("gen_rate") or p["out_rate"]) / Fraction(p["src_rate"])))


# -------------------------------------------------------------------------- run
def _sh(cmd: list[str]) -> None:
    r = subprocess.run(cmd, capture_output=True, text=True, errors="replace", stdin=subprocess.DEVNULL,
                       creationflags=CREATE_NO_WINDOW)
    if r.returncode != 0:
        raise RuntimeError(f"{Path(cmd[0]).name} failed: {(r.stderr or r.stdout).strip()[-600:]}")


def run(src: str | Path, out: str | Path, opts: Options, work: Path | None = None) -> dict:
    """Plan and execute one export synchronously (CLI / benchmark). Returns the plan plus timings."""
    p = plan(src, opts)
    t0 = time.perf_counter()
    if p["extract_vf"]:
        work = Path(work or Path(out).with_suffix(".frames"))
        raw, mid = work / "raw", work / "rife"
        shutil.rmtree(work, ignore_errors=True)
        raw.mkdir(parents=True)
        mid.mkdir(parents=True)
        try:
            _sh(extract_command(src, p, raw))
            n = sum(1 for _ in raw.iterdir())
            _sh(rife_command(raw, mid, rife_target_frames(p, n)))
            _sh(encode_command(src, out, p, str(mid / "%08d.png")))
        finally:
            shutil.rmtree(work, ignore_errors=True)
    else:
        _sh(encode_command(src, out, p))
    p["elapsed"] = round(time.perf_counter() - t0, 3)
    return p
