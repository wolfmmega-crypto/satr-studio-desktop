"""Benchmark every FPS Engine mode on real encodes.

    python -m app.fps_engine.bench --out bench_out [--seconds 2] [--codecs h264,hevc] [--encoders cpu,gpu]

Without --input, it renders a ground-truth gaming-like master at 120 fps (fast camera pan over
a detailed fractal, a fast-moving object, a ticking HUD), then derives the inputs a player would
really have: a 30 fps capture, a 60 fps capture and a 60 fps VFR capture with uneven frame drops.
Because the true in-between frames exist in the master, interpolated frames are scored against
reality, not against the input. Each run reports actual frame count, average fps, timing
consistency, bitrate, VMAF (when FFmpeg has libvmaf), SSIM, PSNR and processing speed, and the
same numbers after a simulated platform re-encode (see lab.py).

With --input FILE the file itself is the reference, so only frames at its own instants are scored.
"""
from __future__ import annotations

import argparse
import json
import subprocess
import time
from pathlib import Path

from ..ffmpeg_utils import toolchain
from . import lab
from .metrics import bitrate_kbps, compare, has_vmaf
from .pipeline import Options, PlanError, rife_available, run
from .timing import analyze_timing
from .validate import validate


def _ff(*args: str) -> None:
    subprocess.run([toolchain.ffmpeg, "-hide_banner", "-nostdin", "-y", "-loglevel", "error", *args], check=True)


def make_sources(d: Path, seconds: float = 2.0) -> dict[str, Path]:
    d.mkdir(parents=True, exist_ok=True)
    bg = d / "bg.png"
    if not bg.exists():
        _ff("-f", "lavfi", "-i", "mandelbrot=s=4320x1920:maxiter=1500:start_scale=1.2:end_scale=1.2",
            "-vf", "noise=alls=18:allf=0", "-frames:v", "1", str(bg))
    master = d / "master_120.mp4"
    _ff("-loop", "1", "-framerate", "120", "-t", f"{seconds}", "-i", str(bg),
        "-f", "lavfi", "-i", f"testsrc2=s=400x220:r=120:d={seconds}",
        "-f", "lavfi", "-i", f"color=c=0xff3030:s=140x140:r=120:d={seconds}",
        "-f", "lavfi", "-i", f"sine=f=330:sample_rate=48000:d={seconds}",
        "-filter_complex",
        # camera pan at 1500 px/s (12.5 px per 120 fps frame, 50 px per 30 fps frame) + object at 2400 px/s
        "[0:v]crop=1080:1920:x='mod(t*1500\\,3240)':y=0[pan];"
        "[pan][1:v]overlay=40:60[h];"
        "[h][2:v]overlay=x='470+300*sin(t*9)':y='mod(t*2400\\,1780)',format=yuv420p[v]",
        "-map", "[v]", "-map", "3:a", "-r", "120", "-c:v", "libx264", "-preset", "veryfast", "-crf", "8",
        "-c:a", "aac", "-b:a", "192k", str(master))
    out = {"master_120": master}
    for name, keep, rate in (("cap30", 4, 30), ("cap60", 2, 60)):
        p = d / f"{name}.mp4"
        _ff("-i", str(master), "-vf", f"select='not(mod(n\\,{keep}))',setpts=N/{rate}/TB", "-r", str(rate),
            "-c:v", "libx264", "-preset", "veryfast", "-crf", "12", "-c:a", "copy", str(p))
        out[name] = p
    # VFR: from the 60 fps capture drop frames 2 and 5 of every 7 and keep the real timestamps
    p = d / "vfr60.mp4"
    _ff("-i", str(out["cap60"]), "-vf", "select='not(eq(mod(n\\,7)\\,2)+eq(mod(n\\,7)\\,5))'",
        "-fps_mode", "vfr", "-c:v", "libx264", "-preset", "veryfast", "-crf", "12", "-c:a", "copy", str(p))
    out["vfr60"] = p
    return out


RUNS = [  # (name, input, mode, target fps)
    ("native · 60 → 60", "cap60", "native", 60),
    ("native · VFR 60 → CFR 60", "vfr60", "native", 60),
    ("motion · 30 → 60", "cap30", "motion", 60),
    ("motion · 60 → 120", "cap60", "motion", 120),
    ("ai · 30 → 60", "cap30", "ai", 60),
    ("ai · 60 → 120", "cap60", "ai", 120),
]


def benchmark(out_dir: Path, seconds: float = 2.0, codecs=("h264",), encoders=("cpu",),
              input_file: Path | None = None, lab_profiles=("sim60",)) -> dict:
    toolchain.detect()
    out_dir.mkdir(parents=True, exist_ok=True)
    if input_file:
        src = {"input": Path(input_file)}
        reference = Path(input_file)
        t = analyze_timing(input_file)
        runs = [("native · keep", "input", "native", 0), ("motion · → 60", "input", "motion", 60),
                ("motion · → 120", "input", "motion", 120), ("ai · → 60", "input", "ai", 60)]
        src_fps = float(t["nominal_fps"])
    else:
        src = make_sources(out_dir / "sources", seconds)
        reference = src["master_120"]
        runs = RUNS
        src_fps = None
    report: dict = {"vmaf_available": has_vmaf(), "rife_available": rife_available(),
                    "nvenc": toolchain.info.get("nvenc"), "ffmpeg": toolchain.info.get("version"),
                    "reference": str(reference), "inputs": {}, "runs": []}
    for k, p in src.items():
        t = analyze_timing(p)
        report["inputs"][k] = {"kind": t["kind"], "frames": t["frame_count"], "fps": t["measured_fps"],
                               "consistency_pct": t["intervals"].get("consistency_pct"),
                               "stdev_ms": t["intervals"].get("stdev_ms")}

    lab_candidates: dict[str, Path] = {}
    for name, inp, mode, fps in runs:
        for codec in codecs:
            for enc in encoders:
                label = f"{name} · {codec} · {enc}"
                out = out_dir / (label.replace(" ", "").replace("·", "_").replace("→", "to") + ".mp4")
                row: dict = {"run": label, "input": inp, "mode": mode, "target_fps": fps, "codec": codec}
                try:
                    p = run(src[inp], out, Options(mode=mode, target_fps=fps, codec=codec, encoder=enc))
                except PlanError as e:
                    row.update(skipped=str(e))
                    report["runs"].append(row)
                    continue
                v = validate(out, p["out_fps"], p["width"], p["height"], interpolated=p["interpolated"], deep=True)
                tm = v["timing"]
                eval_fps = p["out_fps"] if not input_file else min(p["out_fps"], src_fps)
                q = compare(out, reference, eval_fps, p["width"], p["height"], ref_filter=lab.fit_filter())
                # frame-repeat baseline: the input as it is, scored at the same instants
                base = compare(src[inp], reference, eval_fps, p["width"], p["height"], ref_filter=lab.fit_filter())
                row.update(
                    encoder=p["encoder"], out_rate=p["out_rate"], interpolated=p["interpolated"], notes=p["notes"],
                    frames=tm["frame_count"], expected_frames=round(tm["duration"] * p["out_fps"]),
                    avg_fps=tm["measured_fps"], declared=tm["declared"]["r_frame_rate"],
                    timing={"kind": tm["kind"], "consistency_pct": tm["intervals"]["consistency_pct"],
                            "stdev_ms": tm["intervals"]["stdev_ms"], "min_ms": tm["intervals"]["min_ms"],
                            "max_ms": tm["intervals"]["max_ms"]},
                    distinct_fps=next((c["actual"] for c in v["checks"] if c["name"].startswith("Distinct")), None),
                    validation_ok=v["ok"], failed_checks=[c["name"] for c in v["checks"] if not c["ok"] and not c.get("info")],
                    **bitrate_kbps(out), eval_fps=eval_fps, quality=q, baseline_input=base,
                    elapsed_s=p["elapsed"], speed_fps=round(tm["frame_count"] / p["elapsed"], 2),
                    realtime_x=round(tm["duration"] / p["elapsed"], 3),
                )
                report["runs"].append(row)
                lab_candidates[label] = out
    for k in ("cap30", "cap60", "input"):
        if k in src:
            lab_candidates[f"{k} (upload as-is)"] = src[k]
    t0 = time.perf_counter()
    report["lab"] = lab.compare_candidates(lab_candidates, reference, out_dir / "lab", lab_profiles)
    report["lab_elapsed_s"] = round(time.perf_counter() - t0, 1)
    (out_dir / "report.json").write_text(json.dumps(report, indent=2, ensure_ascii=False), encoding="utf-8")
    (out_dir / "report.md").write_text(to_markdown(report), encoding="utf-8")
    return report


def _q(m: dict | None, k: str) -> str:
    v = (m or {}).get(k)
    return "n/a" if v is None else f"{v:g}"


def to_markdown(r: dict) -> str:
    lines = ["# SATR FPS Engine benchmark", "",
             f"FFmpeg {r['ffmpeg']} · VMAF {'yes' if r['vmaf_available'] else 'not in this FFmpeg build'} · "
             f"RIFE {'installed' if r['rife_available'] else 'not installed'} · NVENC {r['nvenc']}", "",
             f"Reference: `{Path(r['reference']).name}`", "", "## Inputs", "",
             "| input | timing | frames | avg fps | on-grid intervals | σ interval (ms) |", "|---|---|---|---|---|---|"]
    for k, v in r["inputs"].items():
        lines.append(f"| {k} | {v['kind']} | {v['frames']} | {v['fps']:g} | {v['consistency_pct']}% | {v['stdev_ms']} |")
    lines += ["", "## Exports", "",
              "| run | encoder | frames (expected) | avg fps | declared | timing σ / on-grid | distinct fps | "
              "video kbps | VMAF | SSIM | PSNR | frame-repeat baseline SSIM / PSNR | speed (fps · ×realtime) | checks |",
              "|---|---|---|---|---|---|---|---|---|---|---|---|---|---|"]
    for x in r["runs"]:
        if x.get("skipped"):
            lines.append(f"| {x['run']} | skipped: {x['skipped']} |" + " |" * 12)
            continue
        q, b = x["quality"], x["baseline_input"]
        lines.append(
            f"| {x['run']} | {x['encoder']} | {x['frames']} ({x['expected_frames']}) | {x['avg_fps']:g} | {x['declared']} | "
            f"{x['timing']['stdev_ms']} ms / {x['timing']['consistency_pct']}% | {x['distinct_fps']} | {x['video_kbps']} | "
            f"{_q(q, 'vmaf')} | {_q(q, 'ssim')} | {_q(q, 'psnr')} | {_q(b, 'ssim')} / {_q(b, 'psnr')} | "
            f"{x['speed_fps']} · {x['realtime_x']}× | {'pass' if x['validation_ok'] else 'FAIL: ' + ', '.join(x['failed_checks'])} |")
    lab_r = r.get("lab") or {}
    lines += ["", "## Upload simulation lab", "", f"> {lab_r.get('disclaimer', '')}", ""]
    for pid, prof in (lab_r.get("profiles") or {}).items():
        lines += [f"### {pid}: {prof['label']}", "",
                  "| candidate | before: kbps · SSIM · PSNR · VMAF | after: fps · frames · kbps | after: SSIM · PSNR · VMAF |",
                  "|---|---|---|---|"]
        for name, row in lab_r["results"].items():
            b, a = row["before"], row["after"][pid]
            lines.append(f"| {name} | {b['video_kbps']} · {_q(b, 'ssim')} · {_q(b, 'psnr')} · {_q(b, 'vmaf')} | "
                         f"{a['timing']['fps']:g} · {a['timing']['frames']} · {a['video_kbps']} | "
                         f"{_q(a, 'ssim')} · {_q(a, 'psnr')} · {_q(a, 'vmaf')} |")
        lines.append("")
    return "\n".join(lines) + "\n"


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--out", type=Path, default=Path("fps_bench"))
    ap.add_argument("--input", type=Path)
    ap.add_argument("--seconds", type=float, default=2.0)
    ap.add_argument("--codecs", default="h264")
    ap.add_argument("--encoders", default="cpu")
    ap.add_argument("--lab", default="sim60", help="comma list of lab profiles: " + ",".join(lab.SIM_PROFILES))
    a = ap.parse_args()
    r = benchmark(a.out, a.seconds, tuple(a.codecs.split(",")), tuple(a.encoders.split(",")), a.input,
                  tuple(a.lab.split(",")))
    print(to_markdown(r))


if __name__ == "__main__":
    main()
