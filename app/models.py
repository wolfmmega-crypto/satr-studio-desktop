from __future__ import annotations

from typing import Literal, Optional

from pydantic import BaseModel, Field


class FpsEngineOptions(BaseModel):
    """SATR FPS Engine export (app/fps_engine). When set on Settings it replaces the normal pipeline."""
    mode: Literal["native", "motion", "ai"] = "native"
    target_fps: Literal[0, 60, 120] = 60  # 0 = keep the source's real rate (native only)
    codec: Literal["h264", "hevc"] = "h264"
    encoder: Literal["auto", "gpu", "cpu"] = "auto"
    size: Literal["1080x1920", "2160x3840", "source"] = "1080x1920"
    fit: Literal["pad", "crop", "blur"] = "pad"  # blur: centre 1:1 square over a blurred 9:16 background
    quality: Literal["max", "balanced"] = "max"
    motion_blur: bool = False
    blur_strength: float = Field(1.0, ge=0.05, le=1.0)
    denoise: Literal["off", "light", "deep", "pro"] = "off"  # gaming denoise; never a temporal averager
    bitrate_mbps: Optional[float] = Field(None, gt=0.5, le=200)  # average bitrate instead of a quality target
    sharpen: float = Field(0.0, ge=0.0, le=1.0)       # CAS strength on the final frames
    contrast: float = Field(1.0, ge=0.5, le=1.5)
    saturation: float = Field(1.0, ge=0.5, le=1.5)
    supersample: bool = False                         # 1440x2560 canvas, lanczos down to 1080x1920
    rc: Literal["vbr", "cbr"] = "vbr"
    maxrate_mbps: Optional[float] = Field(None, gt=0.5, le=200)
    bufsize_mbps: Optional[float] = Field(None, gt=0.5, le=400)
    gop: Optional[int] = Field(None, ge=1, le=600)
    bframes: Optional[int] = Field(None, ge=0, le=4)


class SatrWorkflowOptions(BaseModel):
    """SATR workflows (app/fps_engine/workflows.py). When set on Settings it replaces the normal pipeline."""
    name: Literal["turbo", "turbo_safe", "studio", "preserve", "gaming_motion", "tiktok_prep"] = "turbo_safe"
    codec: Literal["h264", "hevc"] = "h264"           # studio, gaming_motion
    encoder: Literal["auto", "gpu", "cpu"] = "auto"
    crf: Optional[int] = Field(None, ge=0, le=51)       # studio: constant quality
    bitrate_mbps: Optional[float] = Field(None, gt=0, le=200)  # studio: average bitrate instead of crf
    target_fps: Literal[60, 120] = 60                  # gaming_motion
    engine: Literal["minterpolate", "rife"] = "minterpolate"
    motion_blur: bool = False


class Settings(BaseModel):
    preset: str = "pro_tiktok_1080p60"
    # geometry
    width: int = Field(1080, ge=240, le=4096)
    height: int = Field(1920, ge=240, le=4096)
    fit_mode: Literal["blur", "crop", "pad"] = "blur"
    blur_strength: int = Field(20, ge=2, le=60)
    # motion
    fps: int = Field(60, ge=0, le=120)  # 0 = keep source frame rate
    interpolation: Literal["none", "blend", "mci"] = "blend"
    # encoder
    codec: Literal["h264", "hevc", "av1"] = "h264"
    encoder: Literal["auto", "gpu", "cpu"] = "auto"
    rate_control: Literal["vbr", "cbr", "cq"] = "vbr"
    bitrate_mbps: float = Field(20, ge=1, le=120)
    maxrate_mbps: float = Field(25, ge=1, le=150)
    cq: int = Field(18, ge=0, le=51)
    quality_preset: Literal["max", "balanced", "fast"] = "max"
    # enhancement
    sharpen: float = Field(0.6, ge=0, le=2)
    smart_sharpen: bool = False  # contrast-adaptive sharpening (cas): crisp edges, no halos on flat areas
    denoise: Literal["off", "light", "medium", "strong"] = "light"
    denoise_level: Optional[float] = Field(None, ge=0, le=100)  # slider; wins over the steps
    deband: bool = False
    ai_upscale: Literal["off", "fast", "quality"] = "off"  # Real-ESRGAN on the graphics card
    silk: Literal["off", "silk", "ultra"] = "off"
    # motion blur: neighbouring frames blended (tmix) after the frame rate is set
    motion_blur: Literal["off", "on", "light", "medium", "cinematic"] = "off"  # old saved levels all mean "on"  # RIFE 4.26 / 4.26-large in-between frames instead of MCI
    lut_id: Optional[str] = Field(None, pattern=r"^[a-f0-9]{12}$")
    color_preset: Literal["none", "gaming", "teal_orange", "crisp", "moody", "vivid", "golden", "night", "bw", "pastel"] = "none"
    saturation: float = Field(1.0, ge=0, le=3)
    contrast: float = Field(1.0, ge=0.5, le=2)
    brightness: float = Field(0.0, ge=-0.5, le=0.5)
    hdr_tonemap: bool = True
    warmth: float = Field(0.0, ge=-0.5, le=0.5)
    gamma: float = Field(1.0, ge=0.6, le=1.6)
    vibrance: float = Field(0.0, ge=-1.0, le=1.5)
    # TikTok upload: size = Satr Core (1080x1920 CFR 60, H.264 High@4.2, CRF 16 / 16 Mbps), max = Satr Max (picture copied),
    # slowmo60 (Core spec, every frame kept, 2x duration), normal (your own settings),
    # broadcast60 / broadcast30: CBR 20 / 14 Mbps with the Visual Enhancement Pipeline (app/broadcast.py)
    tiktok_mode: Literal["normal", "size", "direct", "max", "slowmo60", "broadcast60", "broadcast30"] = "size"
    out_res: Literal["1080", "2160"] = "1080"  # Safe-Pass size: 1080x1920 or a lanczos upscale to 2160x3840
    # High-fidelity 60 fps export: 1080x1920, constant 60 fps (the stream says 60 and holds 60), H.264 High@4.2,
    # BT.709, 14 Mbps CBR, no scene-cut keyframes, audio resampled from zero; checked with ffprobe afterwards.
    # A broadcast tiktok_mode wins over it (its own complete spec).
    hifi60: bool = False
    # audio / container
    audio_bitrate: int = Field(320, ge=64, le=512)
    audio_normalize: bool = False
    strip_metadata: bool = True
    # container enhancement: off / safe / max / obx (OBX Stealth) / auto (smart pick)
    container_boost: Literal["off", "safe", "max", "obx", "auto"] = "off"
    # quick header-only fix: adjust MP4 container without re-encoding
    quick_boost: bool = False
    # post-encode container bypass: patch btrt / timescales so TikTok skips re-encoding
    tiktok_bypass: bool = False
    # named FPS-engine recipe the export came from (e.g. "pro_tiktok_1080p60"); drives recipe-only final steps
    recipe: Optional[str] = Field(None, max_length=64)
    # final MP4 atom patch (app/fps_engine/container_patch.py): None = recipe default (on for pro_tiktok_1080p60 only)
    tiktok_bypass_patch: Optional[bool] = None
    # SATR FPS Engine: frame-accurate 60 / 120 fps export with read-back validation (None = normal pipeline)
    fps_engine: Optional[FpsEngineOptions] = None
    satr_workflow: Optional[SatrWorkflowOptions] = None
    # MAX QUALITY: real source-quality export (no frame invention): H.264 via NVENC at the source size (down to 1080p max)
    # and the source frame timing. "none" = clean output as is, "tiktok" = + container finishing (faststart, metadata, BT.709).
    max_quality: Optional[Literal["none", "tiktok"]] = None
    satr_lite: bool = False  # سَطر لايت: MP4 container finishing only (app/satr_lite.py), never re-encodes
    # publishing
    auto_post: bool = False
    post_mode: Literal["review", "publish"] = "review"
    caption: str = Field("", max_length=2200)


class PostRequest(BaseModel):
    caption: str = Field("", max_length=2200)
    post_mode: Literal["review", "publish"] = "review"


class PreviewRequest(BaseModel):
    file_id: str
    settings: Settings
    t: float = Field(-1, description="seconds into the clip; -1 = middle")
    original: bool = False


class JobRequest(BaseModel):
    file_ids: list[str]
    settings: Settings
