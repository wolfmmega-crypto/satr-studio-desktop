"""Gaming Quality Research Lab: one gameplay clip, every mode, measured on decoded frames.

    python -m app.fps_engine.research --input gameplay.mp4 --out lab-report [--seconds 3] [--start 2]
        [--presets sim60,1080p_hi,720p,1080x1920@60:3000] [--gpu-profile rtx3070] [--preview]

What it does, in order:
1. Cuts a segment of the source and keeps it at its real rate as the ground truth (truth).
2. Derives a real 30 fps capture of the same moments by keeping every other frame (framestep, no blending).
3. Builds the candidates the 30 / 60 / 120 comparison needs, from the same clip:
       native30      the 30 fps capture, re-encoded at 30 (Native)
       native60      the source at its own rate (Native)
       mi30_60       30 -> 60 with minterpolate; its generated frames are scored against the REAL 60 fps frames
       mi60_120      60 -> 120 with minterpolate; sampled back at 60, its original frames must match the source
       rife30_60 / rife60_120   the same with RIFE when rife-ncnn-vulkan is installed (skipped otherwise)
4. For every candidate: frame timestamps (count, rate, grid consistency, jitter), artifact detectors
   (duplicates, drops, flicker, ghosting, warping), gaming detail (HUD / text, weapon area, fine detail,
   fast camera), SSIM / PSNR / VMAF against the truth, bitrate and processing speed.
5. Runs each candidate through the configurable compression presets (lab.SIM_PROFILES or custom rungs).
   These are assumed settings for experiments. They are not TikTok's encoder and are not claimed to be.
6. Optionally renders synchronized before / after previews and an NVENC / RIFE GPU profile.
"""
from __future__ import annotations

import argparse
import json
import platform
import shutil
import subprocess
import time
from pathlib import Path

from ..ffmpeg_utils import run, toolchain
from . import pipeline
from .artifacts import analyze_motion, detail_report
from .lab import compare_candidates, resolve_profile
from .metrics import bitrate_kbps, compare, has_vmaf
from .timing import analyze_timing
from .validate import validate

DEFAULT_PRESETS = ("sim60", "sim30", "1080p_hi", "1080p_std", "720p", "540p_low", "1080p_h265")
DISCLAIMER = ("Compression presets are assumed settings for controlled experiments. They do not reproduce "
              "TikTok's proprietary encoder, whose settings are not public.")


def _ff(args: list[str]) -> None:
    r = run([toolchain.ffmpeg, "-hide_banner", "-nostdin", "-y", "-loglevel", "error", *args], timeout=7200)
    if r.returncode != 0:
        raise RuntimeError(r.stderr.strip()[-400:])


def prepare(src: str | Path, work: Path, start: float, seconds: float, width: int) -> dict:
    """truth (source rate) and cap30 (every other frame), same moments, near-lossless intermediates."""
    work.mkdir(parents=True, exist_ok=True)
    truth, cap30 = work / "truth.mp4", work / "cap30.mp4"
    from ..ffmpeg_utils import probe
    m, rng = pipeline.source_matrix(probe(src)["video"])
    enc = ["-c:v", "libx264", "-preset", "medium", "-crf", "8", "-pix_fmt", "yuv420p",
           "-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709", "-an"]
    _ff(["-ss", str(start), "-t", str(seconds), "-i", str(src),
         "-vf", f"setpts=PTS-STARTPTS,scale={width}:-2:flags={pipeline.SCALE_FLAGS}:in_color_matrix={m}:in_range={rng}"
                f":out_color_matrix=bt709:out_range=tv,format=yuv420p", "-fps_mode", "passthrough", *enc, str(truth)])
    t = analyze_timing(truth)
    if t["kind"] != "cfr":
        raise RuntimeError(f"the research clip must be CFR; this segment is {t['kind']}")
    fps = float(t["nominal_fps"])
    if fps < 50:
        raise RuntimeError(f"the research clip must be a real 50/60 fps capture; this one is {fps:g} fps")
    _ff(["-i", str(truth), "-vf", f"framestep=2,setpts=N/({fps / 2}*TB)", "-r", f"{fps / 2:g}", *enc, str(cap30)])
    return {"truth": truth, "cap30": cap30, "truth_fps": fps, "frames": t["frame_count"]}


def _encode(src: Path, out: Path, mode: str, target: int, engine_codec: str = "h264", encoder: str = "auto") -> dict:
    opts = pipeline.Options(mode=mode, target_fps=target, codec=engine_codec, encoder=encoder, size="source")
    p = pipeline.run(src, out, opts)
    return p


def timing_row(path: Path) -> dict:
    t = analyze_timing(path)
    iv = t["intervals"]
    return {"frames": t["frame_count"], "fps": t["measured_fps"], "kind": t["kind"],
            "consistency_pct": iv.get("consistency_pct"), "stdev_ms": iv.get("stdev_ms"),
            "long_gaps": iv.get("long_gaps"), "pts_dts_ok": t["pts_dts"]["ok"]}


def gpu_info() -> dict:
    smi = shutil.which("nvidia-smi")
    if not smi:
        return {"present": False, "name": None, "note": "nvidia-smi not found: no NVIDIA GPU on this machine"}
    r = subprocess.run([smi, "--query-gpu=name,driver_version,memory.total", "--format=csv,noheader"],
                       capture_output=True, text=True, timeout=30)
    line = (r.stdout or "").strip().splitlines()[:1]
    if r.returncode != 0 or not line:
        return {"present": False, "name": None, "note": "nvidia-smi failed: " + (r.stderr or "").strip()[:200]}
    name, driver, mem = (x.strip() for x in (line[0].split(",") + ["", ""])[:3])
    return {"present": True, "name": name, "driver": driver, "memory": mem}


def gpu_profile(truth: Path, cap30: Path, work: Path, expect: str = "rtx3070") -> dict:
    """NVENC H.264 / HEVC encode speed and RIFE speed on the GPU. Nothing is estimated: without the
    GPU (or the expected model) every entry says 'not measured' and why."""
    info = gpu_info()
    want = expect.lower().replace(" ", "")
    res: dict = {"expected": expect, "gpu": info, "runs": []}
    if not info["present"]:
        res["status"] = "not measured"
        return res
    res["matches_expected"] = want.replace("rtx", "") in info["name"].lower().replace(" ", "")
    toolchain.detect()
    for codec in ("h264", "hevc"):
        out = work / f"gpu_nvenc_{codec}.mp4"
        row: dict = {"run": f"NVENC {codec} native", "codec": codec}
        if not toolchain.nvenc_ok:
            row["status"] = "not measured: NVENC not usable by this FFmpeg build / driver"
        else:
            t0 = time.perf_counter()
            p = _encode(truth, out, "native", 0, codec, "nvenc")
            el = time.perf_counter() - t0
            row.update({"status": "measured", "encoder": p["encoder"], "elapsed_s": round(el, 2),
                        "speed_fps": round(analyze_timing(out)["frame_count"] / el, 1), **bitrate_kbps(out)})
        res["runs"].append(row)
    row = {"run": "RIFE 30 -> 60"}
    if not pipeline.rife_available():
        row["status"] = "not measured: rife-ncnn-vulkan not installed"
    else:
        out = work / "gpu_rife.mp4"
        t0 = time.perf_counter()
        _encode(cap30, out, "ai", 60)
        el = time.perf_counter() - t0
        row.update({"status": "measured", "elapsed_s": round(el, 2),
                    "speed_fps": round(analyze_timing(out)["frame_count"] / el, 1)})
    res["runs"].append(row)
    res["status"] = "measured" if any(r.get("status") == "measured" for r in res["runs"]) else "not measured"
    return res


def research(src: str | Path, out_dir: str | Path, seconds: float = 3.0, start: float = 2.0, width: int = 1080,
             presets: tuple[str, ...] = DEFAULT_PRESETS, gpu: str | None = None, preview: bool = True,
             log=print) -> dict:
    toolchain.detect()
    out_dir = Path(out_dir)
    work = out_dir / "clips"
    for p in presets:
        resolve_profile(p)  # fail early on a bad preset
    t_all = time.perf_counter()
    prep = prepare(src, work, start, seconds, width)
    truth, cap30, fps = prep["truth"], prep["cap30"], prep["truth_fps"]
    log(f"truth: {prep['frames']} frames at {fps:g} fps")

    specs = [  # name, source, mode, target, label, interpolated_every
        ("native30", cap30, "native", 0, "Native 30 (real 30 fps capture)", None),
        ("native60", truth, "native", 0, f"Native {fps:g} (source rate)", None),
        ("mi30_60", cap30, "motion", 60, "minterpolate 30 -> 60", 2),
        ("mi60_120", truth, "motion", 120, "minterpolate 60 -> 120", 2),
        ("rife30_60", cap30, "ai", 60, "RIFE 30 -> 60", 2),
        ("rife60_120", truth, "ai", 120, "RIFE 60 -> 120", 2),
    ]
    rows: dict = {}
    files: dict = {}
    for name, s, mode, target, label, every in specs:
        out = work / f"{name}.mp4"
        if mode == "ai" and not pipeline.rife_available():
            rows[name] = {"label": label, "skipped": "rife-ncnn-vulkan is not installed on this machine"}
            continue
        log(f"encoding {name}")
        t0 = time.perf_counter()
        p = pipeline.run(s, out, pipeline.Options(mode=mode, target_fps=target, size="source"))
        el = time.perf_counter() - t0
        v = validate(out, p["out_fps"], p["width"], p["height"], interpolated=p["interpolated"])
        tr = timing_row(out)
        row = {"label": label, "encoder": p["encoder"], "elapsed_s": round(el, 2),
               "speed_fps": round(tr["frames"] / el, 2), "timing": tr, **bitrate_kbps(out),
               "validation": {"ok": v["ok"], "failed": [c["name"] for c in v["checks"]
                                                        if not c["ok"] and not c.get("info")]}}
        log(f"  scoring {name}")
        # every candidate scored at the truth's rate: a 30 fps clip is judged on the instants it has no frame for
        row["vs_truth"] = compare(out, truth, fps, p["width"], p["height"])
        if target > fps:  # at the truth's rate only the originals are sampled: they must still be the source
            row["vs_truth"]["note"] = (f"{target} fps sampled at {fps:g}: originals only; the generated frames "
                                       "have no real frame to compare with (see artifacts)")
        row["artifacts"] = analyze_motion(out, interpolated_every=every)
        row["detail"] = detail_report(out, truth, fps)
        rows[name] = row
        files[name] = out
    baseline = work / "repeat30_60.mp4"  # the no-interpolation answer to 30 -> 60: each frame shown twice
    _ff(["-i", str(cap30), "-vf", "fps=60", "-c:v", "libx264", "-crf", "8", "-preset", "medium", str(baseline)])
    rows["repeat30_60"] = {"label": "30 -> 60 by repeating frames (baseline, never exported)",
                           "vs_truth": compare(baseline, truth, fps, *_size(truth)),
                           "artifacts": analyze_motion(baseline),
                           "detail": detail_report(baseline, truth, fps)}

    log("compression presets")
    lab = compare_candidates({k: files[k] for k in files}, truth, out_dir / "sim", presets)
    for row in lab["results"].values():
        for sim in row["after"].values():
            sim.pop("path", None)

    prev: dict = {}
    if preview and "mi30_60" in files:
        from .preview import side_by_side
        log("previews")
        pdir = out_dir / "preview"
        pdir.mkdir(parents=True, exist_ok=True)
        prev["native30_vs_mi30_60"] = side_by_side(files["native30"], files["mi30_60"],
                                                   pdir / "native30_vs_minterpolate60.mp4", fps=60, slow=2,
                                                   labels=("NATIVE 30", "MINTERPOLATE 60"))
        prev["mi30_60_vs_truth"] = side_by_side(files["mi30_60"], truth, pdir / "minterpolate60_vs_real60.mp4",
                                                fps=60, slow=2, labels=("MINTERPOLATE 60", "REAL 60"))

    report = {
        "source": Path(src).name, "segment": {"start_s": start, "seconds": seconds, "width": width,
                                              "truth_fps": fps, "truth_frames": prep["frames"]},
        "machine": {"platform": platform.platform(), "cpu_count": __import__("os").cpu_count(),
                    "ffmpeg": toolchain.ffmpeg, "vmaf": has_vmaf(), "rife": pipeline.rife_available(),
                    "gpu": gpu_info()},
        "candidates": rows, "lab": lab, "preview": prev, "disclaimer": DISCLAIMER,
        "elapsed_s": round(time.perf_counter() - t_all, 1),
    }
    if gpu:
        log("gpu profile")
        report["gpu_profile"] = gpu_profile(truth, cap30, work, gpu)
    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / "research.json").write_text(json.dumps(report, indent=1, default=str), encoding="utf-8")
    (out_dir / "research.md").write_text(to_markdown(report), encoding="utf-8")
    return report


def benchmark_workflows(src: str | Path, out_dir: str | Path, start: float = 2.0, seconds: float = 3.0,
                        log=print) -> dict:
    """Every SATR workflow on the same real gameplay segment: what it did, what came out, how fast.

    The segment keeps the source's own encoding (stream copy cut at a keyframe is not guaranteed, so
    the cut is re-encoded near-losslessly once) and gets a 48 kHz AAC tone track, because the sample
    has no audio and the audio paths need exercising.
    """
    from ..ffmpeg_utils import probe
    from . import workflows as wf
    from .diagnose import diagnose
    toolchain.detect()
    out_dir = Path(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    seg = out_dir / "segment.mp4"
    _ff(["-ss", str(start), "-t", str(seconds), "-i", str(src), "-f", "lavfi", "-t", str(seconds),
         "-i", "sine=f=440:r=48000", "-map", "0:v", "-map", "1:a", "-c:v", "libx264", "-crf", "12",
         "-preset", "medium", "-c:a", "aac", "-b:a", "192k", "-shortest", str(seg)])
    d = diagnose(seg)
    d.pop("_hdr_side", None)
    runs = [("turbo", {}), ("turbo_safe", {}), ("studio", {"codec": "h264", "crf": 18}),
            ("studio", {"codec": "hevc", "bitrate_mbps": 8}), ("preserve", {}),
            ("gaming_motion", {"target_fps": 120}), ("gaming_motion", {"target_fps": 120, "engine": "rife"}),
            ("tiktok_prep", {})]
    rows = []
    for name, kw in runs:
        tag = name + "".join(f"_{k}-{v}" for k, v in kw.items())
        out = out_dir / f"{tag}.mp4"
        log(f"workflow {tag}")
        t0 = time.perf_counter()
        try:
            r = wf.run_workflow(name, seg, out, **kw)
        except wf.WorkflowError as e:
            rows.append({"workflow": name, "options": kw, "refused": str(e)})
            continue
        el = time.perf_counter() - t0
        oi = probe(out)
        tr = timing_row(out)
        row = {"workflow": name, "options": kw, "elapsed_s": round(el, 2), "speed_fps": round(tr["frames"] / el, 1),
               "reencoded": r.get("reencoded"), "fallback": r.get("fallback"), "timing": tr,
               "codec": oi["video"]["codec"], "size": f"{oi['video']['width']}x{oi['video']['height']}",
               "audio": (oi.get("audio") or {}).get("codec"), **bitrate_kbps(out),
               "verify_ok": r["verify"]["ok"],
               "failed": [c["name"] for c in r["verify"]["checks"] if not c["ok"] and not c.get("info")]}
        w, h = oi["video"]["width"], oi["video"]["height"]
        if (w, h) == (d["video"]["width"], d["video"]["height"]):
            row["vs_source"] = compare(out, seg, min(tr["fps"], d["video"]["capture_fps"]), w, h, vmaf=True)
        if r.get("artifacts"):
            a = r["artifacts"]
            row["artifacts"] = {"duplicates": a["duplicates"]["count"], "drops": a["dropped"]["suspected"],
                                "flicker": a["flicker"]["frames"], "ghosting": [a["ghosting"]["flagged"], a["ghosting"]["scored"],
                                                                                a["ghosting"]["median"]],
                                "warping": [a["warping"]["flagged"], a["warping"]["scored"]]}
        rows.append(row)
    rep = {"source": Path(src).name, "segment": {"start_s": start, "seconds": seconds}, "diagnose": d, "runs": rows}
    (out_dir / "workflows.json").write_text(json.dumps(rep, indent=1, default=str), encoding="utf-8")
    (out_dir / "workflows.md").write_text(workflows_markdown(rep), encoding="utf-8")
    return rep


def workflows_markdown(rep: dict) -> str:
    v = rep["diagnose"]["video"]
    L = [f"# SATR workflows on {rep['source']} ({rep['segment']['seconds']} s from {rep['segment']['start_s']} s)", "",
         f"Source segment: {v['codec']} {v['width']}x{v['height']}, {v['capture_fps']:g} fps {v['timing']}, "
         f"{v['bitrate_kbps']:g} kbps, audio {(rep['diagnose']['audio'] or {}).get('codec')}.", "",
         "| Workflow | Options | Result | Codec | Size | Frames | Rate | On grid | Video kbps | PSNR / SSIM vs source "
         "| Speed fps | Checks |", "|---|---|---|---|---|---|---|---|---|---|---|---|"]
    for r in rep["runs"]:
        opts = ", ".join(f"{k}={v}" for k, v in r["options"].items()) or "default"
        if "refused" in r:
            L.append(f"| {r['workflow']} | {opts} | refused: {r['refused']} ||||||||||")
            continue
        t = r["timing"]
        res = "copied (no re-encode)" if r["reencoded"] is False else ("fallback " + r["fallback"] if r.get("fallback")
                                                                        else "re-encoded")
        vs = r.get("vs_source") or {}
        L.append(f"| {r['workflow']} | {opts} | {res} | {r['codec']} | {r['size']} | {t['frames']} | {_f(t['fps'], 3)} "
                 f"| {_f(t['consistency_pct'], 1)}% | {_f(r.get('video_kbps'), 0)} "
                 f"| {_f(vs.get('psnr'))} / {_f(vs.get('ssim'), 4)} | {_f(r['speed_fps'], 1)} "
                 f"| {'pass' if r['verify_ok'] else 'FAIL ' + ', '.join(r['failed'])} |")
    art = [r for r in rep["runs"] if r.get("artifacts")]
    if art:
        L += ["", "| Workflow | Duplicates | Drops | Flicker | Ghosting flagged / scored (median) | Warping |",
              "|---|---|---|---|---|---|"]
        for r in art:
            a = r["artifacts"]
            L.append(f"| {r['workflow']} {r['options']} | {a['duplicates']} | {a['drops']} | {a['flicker']} "
                     f"| {a['ghosting'][0]} / {a['ghosting'][1]} ({_f(a['ghosting'][2], 3)}) | {a['warping'][0]} / {a['warping'][1]} |")
    return "\n".join(L) + "\n"


def _size(path: Path) -> tuple[int, int]:
    from ..ffmpeg_utils import probe
    v = probe(path)["video"]
    return v["width"], v["height"]


def _f(x, nd=2) -> str:
    if x is None:
        return "n/a"
    if isinstance(x, float):
        return f"{x:.{nd}f}"
    return str(x)


def to_markdown(r: dict) -> str:
    seg, m = r["segment"], r["machine"]
    L = [f"# Gaming Quality Research Lab: {r['source']}", "",
         f"Segment {seg['start_s']} s + {seg['seconds']} s at {seg['width']} px wide, ground truth "
         f"{seg['truth_frames']} frames at {seg['truth_fps']:g} fps. Machine: {m['platform']}, {m['cpu_count']} CPUs, "
         f"GPU: {m['gpu'].get('name') or 'none'}, VMAF: {'yes' if m['vmaf'] else 'not in this FFmpeg build'}, "
         f"RIFE: {'yes' if m['rife'] else 'not installed'}.", "",
         "## Timestamps and speed", "",
         "| Candidate | Frames | Rate | Kind | On grid | Jitter σ ms | PTS/DTS | Bitrate kbps | Speed fps | Valid |",
         "|---|---|---|---|---|---|---|---|---|---|"]
    C = r["candidates"]
    for k, c in C.items():
        if "skipped" in c:
            L.append(f"| {c['label']} | skipped: {c['skipped']} |||||||||")
            continue
        if "timing" not in c:
            continue
        t = c["timing"]
        L.append(f"| {c['label']} | {t['frames']} | {_f(t['fps'], 3)} | {t['kind']} | {_f(t['consistency_pct'], 1)}% "
                 f"| {_f(t['stdev_ms'], 3)} | {'ok' if t['pts_dts_ok'] else 'BAD'} | {_f(c.get('video_kbps'), 0)} "
                 f"| {_f(c['speed_fps'], 1)} | {'pass' if c['validation']['ok'] else 'FAIL ' + ', '.join(c['validation']['failed'])} |")
    L += ["", f"## Picture against the real {seg['truth_fps']:g} fps frames", "",
          "Every candidate is sampled at the truth's rate, so a 30 fps clip is also judged on the instants it has "
          "no frame for, and an interpolated frame is compared with the real frame captured at that instant.", "",
          "| Candidate | PSNR dB | SSIM | VMAF | Note |", "|---|---|---|---|---|"]
    for k, c in C.items():
        if "vs_truth" not in c:
            continue
        v = c["vs_truth"]
        L.append(f"| {c['label']} | {_f(v['psnr'])} | {_f(v['ssim'], 4)} | {_f(v['vmaf'])} | {v.get('note', '')} |")
    L += ["", "## Motion artifacts (decoded frames, no metadata)", "",
          "| Candidate | Duplicates | Suspected drops | Flicker frames | Ghosting (flagged / scored, median ratio) "
          "| Warping (flagged / scored) |", "|---|---|---|---|---|---|"]
    for k, c in C.items():
        a = c.get("artifacts")
        if not a or "duplicates" not in a:
            continue
        g, w = a["ghosting"], a["warping"]
        L.append(f"| {c['label']} | {a['duplicates']['count']} ({a['duplicates']['share_pct']}%) "
                 f"| {a['dropped']['suspected']} | {a['flicker']['frames']} "
                 f"| {g['flagged']} / {g['scored']}, {_f(g['median'], 3)} | {w['flagged']} / {w['scored']} |")
    L += ["", "Ghosting ratio: how far a frame is from the 50/50 average of its neighbours, relative to how far "
          "it is from either neighbour, on moving pixels. A blended (double-image) frame scores near 0, a real "
          "frame about 0.7. Flagged below 0.3.", "",
          "## Gaming detail against the truth", "",
          "| Candidate | HUD/text PSNR | HUD SSIM | HUD edges kept | Weapon PSNR | Weapon edges kept "
          "| Fine detail kept | Fast-camera PSNR | Slow-frame PSNR |", "|---|---|---|---|---|---|---|---|---|"]
    for k, c in C.items():
        d = c.get("detail")
        if not d:
            continue
        h, wp = d["hud_text"], d["weapon"]
        L.append(f"| {c['label']} | {_f(h['psnr'])} | {_f(h['ssim'], 4)} | {_f(h['edge_retention_pct'], 1)}% "
                 f"| {_f(wp['psnr'])} | {_f(wp['edge_retention_pct'], 1)}% "
                 f"| {_f(d['fine_detail']['laplacian_energy_pct'], 1)}% | {_f(d['fast_camera'].get('psnr'))} "
                 f"| {_f(d['slow_frames'].get('psnr'))} |")
    lab = r["lab"]
    L += ["", "## Compression presets (simulation)", "", f"> {r['disclaimer']}", "",
          "Each candidate is re-encoded with each preset and scored against the truth at the preset's size and "
          "at min(truth rate, preset cap), the same clock for every candidate.", ""]
    profs = list(lab["profiles"])
    L.append("| Candidate | " + " | ".join(f"{p} PSNR / SSIM" for p in profs) + " |")
    L.append("|---|" + "---|" * len(profs))
    for k, row in lab["results"].items():
        cells = [f"{_f(row['after'][p]['psnr'])} / {_f(row['after'][p]['ssim'], 4)}" for p in profs]
        L.append(f"| {C[k]['label']} | " + " | ".join(cells) + " |")
    L += ["", "| Preset | Settings |", "|---|---|"]
    for p, spec in lab["profiles"].items():
        L.append(f"| {p} | {spec['label']} ({spec['width']}x{spec['height']}, {spec['codec']}, "
                 f"{spec['kbps']} kbps, max {spec['max_kbps']}) |")
    if r.get("preview"):
        L += ["", "## Synchronized previews", ""]
        for k, p in r["preview"].items():
            L.append(f"- `{Path(p['path']).name}`: {p['labels'][0]} | {p['labels'][1]}, {p['frames']} frames, "
                     f"compared at {p['compare_fps']:g} fps, played at {p['playback_fps']:g} fps ({p['slow_motion']:g}x slow)")
    gp = r.get("gpu_profile")
    if gp:
        L += ["", f"## GPU profile ({gp['expected']})", "", f"Status: **{gp['status']}**. "
              f"GPU found: {gp['gpu'].get('name') or 'none'} ({gp['gpu'].get('note', '')}).", ""]
        for row in gp["runs"]:
            L.append(f"- {row['run']}: {row['status']}"
                     + (f", {row['speed_fps']} fps, {row['elapsed_s']} s" if row.get("status") == "measured" else ""))
    L += ["", f"Total lab time: {r['elapsed_s']} s.", ""]
    return "\n".join(L)


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--input", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--seconds", type=float, default=3.0)
    ap.add_argument("--start", type=float, default=2.0)
    ap.add_argument("--width", type=int, default=1080)
    ap.add_argument("--presets", default=",".join(DEFAULT_PRESETS))
    ap.add_argument("--gpu-profile", default=None, help="e.g. rtx3070: measure NVENC and RIFE on this GPU")
    ap.add_argument("--no-preview", action="store_true")
    ap.add_argument("--workflows", action="store_true", help="benchmark the SATR workflows instead")
    a = ap.parse_args()
    if a.workflows:
        rep = benchmark_workflows(a.input, a.out, a.start, a.seconds)
        print(workflows_markdown(rep))
        return
    r = research(a.input, a.out, a.seconds, a.start, a.width, tuple(x for x in a.presets.split(",") if x),
                 a.gpu_profile, not a.no_preview)
    print(to_markdown(r))


if __name__ == "__main__":
    main()
