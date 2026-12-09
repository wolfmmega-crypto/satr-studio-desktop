"""Diagnostic system: what a file really is, and whether each SATR mode can take it (and why not).

Everything is read from the file (ffprobe streams, first-frame side data, packet timestamps);
nothing is inferred from the file name or extension.
"""
from __future__ import annotations

import json
from pathlib import Path

from ..ffmpeg_utils import probe, run, toolchain
from .timing import analyze_timing, effective_motion_fps

# what an upload-ready MP4 can carry without re-encoding (H.264 / H.265 video, AAC / MP3 audio)
TURBO_VIDEO = {"h264", "hevc"}
TURBO_AUDIO = {"aac", "mp3"}
HDR_TRANSFERS = {"smpte2084": "HDR10 / PQ", "arib-std-b67": "HLG"}


def _stream_extras(path: str | Path) -> dict:
    """Fields probe() does not keep: field order, profile, first-frame HDR side data, Dolby Vision."""
    r = run([toolchain.ffprobe, "-v", "error", "-select_streams", "v:0", "-print_format", "json",
             "-show_entries", "stream=field_order,bits_per_raw_sample,pix_fmt,side_data_list,profile,codec_tag_string",
             "-show_entries", "frame=side_data_list", "-read_intervals", "%+#1", "-show_frames", str(path)], timeout=120)
    try:
        data = json.loads(r.stdout or "{}")
    except json.JSONDecodeError:
        data = {}
    st = (data.get("streams") or [{}])[0]
    frame = (data.get("frames") or [{}])[0]
    side = [d.get("side_data_type", "") for d in (st.get("side_data_list") or []) + (frame.get("side_data_list") or [])]
    mastering = next((d for d in frame.get("side_data_list") or [] if "Mastering display" in d.get("side_data_type", "")), None)
    cll = next((d for d in frame.get("side_data_list") or [] if "Content light level" in d.get("side_data_type", "")), None)
    return {
        "field_order": st.get("field_order") or "unknown",
        "pix_fmt": st.get("pix_fmt"),
        "codec_tag": st.get("codec_tag_string"),
        "dolby_vision": any("DOVI" in s or "Dolby Vision" in s for s in side),
        "mastering_display": mastering,
        "content_light": cll,
        "side_data": sorted(set(side)),
    }


def _bit_depth(pix_fmt: str | None, bits) -> int:
    try:
        if bits:
            return int(bits)
    except (TypeError, ValueError):
        pass
    p = pix_fmt or ""
    for d in (16, 12, 10):
        if str(d) in p:
            return d
    return 8


def diagnose(path: str | Path, deep: bool = False) -> dict:
    """Full report plus a compatibility verdict for every mode. deep: also count distinct frames (decodes the clip)."""
    info = probe(path)
    if not info or not info.get("video"):
        return {"ok": False, "error": "no readable video stream", "modes": {}}
    v, a = info["video"], info.get("audio")
    ex = _stream_extras(path)
    t = analyze_timing(path)
    depth = _bit_depth(ex["pix_fmt"], v.get("bit_depth"))
    hdr = HDR_TRANSFERS.get(v.get("color_transfer") or "")
    rep: dict = {
        "ok": True,
        "file": {"path": str(path), "size": info["size"], "container": info["container"],
                 "duration": round(info["duration"], 3), "bitrate_kbps": round((info.get("total_bitrate") or 0) / 1000, 1)},
        "video": {
            "codec": v["codec"], "profile": v.get("profile"), "level": v.get("level"), "tag": ex["codec_tag"],
            "width": v["width"], "height": v["height"], "rotation": v.get("rotation", 0),
            "pix_fmt": ex["pix_fmt"], "bit_depth": depth, "field_order": ex["field_order"],
            "declared_fps": t["declared"]["fps"], "measured_fps": t.get("measured_fps"),
            "capture_fps": t.get("nominal_fps"), "timing": t.get("kind"),
            "bitrate_kbps": round((v.get("bitrate") or 0) / 1000, 1),
            "hdr": hdr, "dolby_vision": ex["dolby_vision"],
            "color": {"primaries": v.get("color_primaries"), "transfer": v.get("color_transfer"),
                      "matrix": v.get("color_space"), "range": v.get("color_range")},
            "hdr_metadata": {"mastering_display": bool(ex["mastering_display"]), "content_light": bool(ex["content_light"])},
        },
        "audio": ({"codec": a["codec"], "sample_rate": a.get("sample_rate"), "channels": a.get("channels"),
                   "bitrate_kbps": round((a.get("bitrate") or 0) / 1000, 1)} if a else None),
        "timestamps": {"frames": t["frame_count"], "duration": t.get("duration"), "time_base": t["time_base"],
                       "intervals": t.get("intervals"), "pts_dts": t["pts_dts"],
                       "declared_vs_measured_pct": t.get("declared_vs_measured_pct")},
    }
    if deep:
        rep["video"]["distinct_fps"] = effective_motion_fps(path, t.get("duration"))["effective_fps"]
    rep["modes"] = compatibility(rep)
    rep["_hdr_side"] = {"mastering_display": ex["mastering_display"], "content_light": ex["content_light"]}
    return rep


def compatibility(rep: dict, target_fps: int = 60) -> dict:
    """Per-mode verdict: ok, what the mode will do, and the reasons it can't run as asked."""
    v, a = rep["video"], rep["audio"]
    fps = float(v.get("capture_fps") or v.get("declared_fps") or 0)
    out: dict = {}

    # Turbo: stream copy into MP4
    why: list[str] = []
    if v["codec"] not in TURBO_VIDEO:
        why.append(f"video codec {v['codec']} can't be copied into an upload MP4 (needs H.264 or H.265): re-encode with Studio")
    if a and a["codec"] not in TURBO_AUDIO:
        why.append(f"audio codec {a['codec']} isn't AAC / MP3: Turbo Safe re-encodes only the audio")
    if v["field_order"] not in ("progressive", "unknown"):
        why.append(f"interlaced video ({v['field_order']}): needs deinterlacing, so re-encoding")
    if not rep["timestamps"]["pts_dts"]["ok"]:
        why.append("broken timestamps (duplicate / missing PTS or DTS going backwards): re-encode to rebuild them")
    notes = []
    if v.get("timing") == "vfr":
        notes.append("source is VFR: Turbo keeps its timestamps exactly as recorded")
    if v.get("dolby_vision"):
        notes.append("Dolby Vision metadata is copied as-is; players without DV show the base layer")
    out["turbo"] = {"ok": not why, "action": "copy video and audio into MP4" if not why else None, "reasons": why, "notes": notes}

    # Turbo Safe: always possible, picks the least destructive action
    video_ok = v["codec"] in TURBO_VIDEO and v["field_order"] in ("progressive", "unknown") and rep["timestamps"]["pts_dts"]["ok"]
    audio_ok = not a or a["codec"] in TURBO_AUDIO
    action = ("copy video and audio" if video_ok and audio_ok else
              "copy video, re-encode audio to AAC" if video_ok else
              "re-encode (Studio, same resolution and frame rate)")
    out["turbo_safe"] = {"ok": True, "action": action, "reasons": why, "notes": notes}

    out["studio"] = {"ok": True, "action": "re-encode H.264 / H.265 (x264 / x265 / NVENC)", "reasons": [], "notes": []}

    pn = []
    if v.get("hdr"):
        pn.append(f"{v['hdr']} kept as 10-bit H.265 (Main10) with its colour tags"
                  + (" and mastering / light-level metadata" if rep["video"]["hdr_metadata"]["mastering_display"] else ""))
    if v.get("dolby_vision"):
        pn.append("Dolby Vision RPU can't survive a re-encode: the HDR10 / HLG base is kept (use Turbo to keep DV)")
    if v.get("bit_depth", 8) > 8 and not v.get("hdr"):
        pn.append(f"{v['bit_depth']}-bit SDR kept as 10-bit H.265")
    out["preserve"] = {"ok": True, "action": f"re-encode at {v['width']}x{v['height']}, {fps:g} fps, same timestamps",
                       "reasons": [], "notes": pn}

    gm_why = []
    if fps >= target_fps:
        gm_why.append(f"source is already {fps:g} fps: nothing to generate for {target_fps} fps")
    from .pipeline import rife_available
    out["gaming_motion"] = {"ok": not gm_why, "action": f"generate frames {fps:g} → {target_fps} fps",
                            "reasons": gm_why,
                            "notes": [] if rife_available() else ["RIFE engine not installed: minterpolate only"]}

    tn = []
    if fps > 60.5:
        tn.append(f"{fps:g} fps reduced to 60 by keeping every n-th real frame (no frames invented)")
    if v.get("hdr"):
        tn.append("HDR tone-mapped to SDR BT.709 for predictable colours after upload")
    if v.get("timing") == "vfr":
        tn.append("VFR made constant from the real timestamps")
    out["tiktok_prep"] = {"ok": True, "action": "H.264 High, 1080x1920, CFR ≤60 fps, AAC 48 kHz, faststart",
                          "reasons": [], "notes": tn}
    return out
