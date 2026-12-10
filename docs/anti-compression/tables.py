"""Markdown tables from report.json (anti-compression benchmark). Every number comes from the file."""
import json
import sys
from pathlib import Path

R = json.loads(Path(sys.argv[1] if len(sys.argv) > 1 else Path(__file__).parent / "report.json").read_text())
res = R["results"]
PROFS = list(R["profiles"])
CLEAN = [n for n in res if not n.startswith("grain")]
GRAIN = [n for n in res if n.startswith("grain")]


def f(x, nd=3):
    return "n/a" if x is None else (f"{x:.{nd}f}" if isinstance(x, float) else str(x))


def mbps(row):
    k = row.get("video_kbps")
    return f"{k / 1000:.1f}" if k else "n/a"


out = []
out.append("#### A. The upload itself (before any platform re-encode), scored against the clean master\n")
out.append("| Candidate | Upload video bitrate (Mbps) | File size (MB) | SSIM | PSNR (dB) |")
out.append("|---|---|---|---|---|")
for n in res:
    b = res[n]["before"]
    out.append(f"| `{n}` | {mbps(b)} | {b.get('size_bytes', 0) / 1e6:.1f} | {f(b.get('ssim'), 4)} | {f(b.get('psnr'), 2)} |")

for group, names in (("clean capture", CLEAN), ("grainy capture (reference: the clean master)", GRAIN)):
    out.append(f"\n#### B. After each simulated re-encode, {group}: SSIM / PSNR (dB)\n")
    out.append("| Candidate | " + " | ".join(f"{p} ({R['profiles'][p]['label']})" for p in PROFS) + " |")
    out.append("|---|" + "---|" * len(PROFS))
    ranked = sorted(names, key=lambda n: -(res[n]["after"]["sim60"].get("ssim") or 0))
    for n in ranked:
        cells = [f"{f(res[n]['after'][p].get('ssim'), 4)} / {f(res[n]['after'][p].get('psnr'), 2)}" for p in PROFS]
        out.append(f"| `{n}` | " + " | ".join(cells) + " |")

for p in PROFS:
    out.append(f"\n#### C. Gaming detail after `{p}` ({R['profiles'][p]['label']})\n")
    out.append("| Candidate | HUD text: edge retention % | HUD text PSNR | Weapon area PSNR | Weapon edge retention % "
               "| Fine detail (Laplacian energy %) | Fast-camera frames PSNR / SSIM | Whole frame PSNR |")
    out.append("|---|---|---|---|---|---|---|---|")
    for n in sorted(res, key=lambda n: -(res[n]["after"][p]["detail"]["hud_text"].get("edge_retention_pct") or 0)):
        d = res[n]["after"][p]["detail"]
        h, w, fd, fc = d["hud_text"], d["weapon"], d["fine_detail"], d["fast_camera"]
        out.append(f"| `{n}` | {f(h.get('edge_retention_pct'), 1)} | {f(h.get('psnr'), 2)} | {f(w.get('psnr'), 2)} "
                   f"| {f(w.get('edge_retention_pct'), 1)} | {f(fd.get('laplacian_energy_pct'), 1)} "
                   f"| {f(fc.get('psnr'), 2)} / {f(fc.get('ssim'), 4)} | {f(d['whole'].get('psnr'), 2)} |")

out.append("\n#### D. Delivered bitrate of each simulated re-encode (Mbps)\n")
out.append("| Candidate | " + " | ".join(PROFS) + " |")
out.append("|---|" + "---|" * len(PROFS))
for n in res:
    out.append(f"| `{n}` | " + " | ".join(mbps(res[n]["after"][p]) for p in PROFS) + " |")
print("\n".join(out))
