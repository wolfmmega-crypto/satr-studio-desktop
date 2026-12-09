"""Motion-artifact detection and gaming detail metrics, measured on decoded frames.

All detectors work on the luma of decoded frames (no metadata), so they see what a viewer sees.
They are heuristics with stated thresholds: each one reports the frames it flags and the score
it used, so a result can be checked by eye in the synchronized preview.

Reference-free (any clip):
    duplicates  consecutive frames that are the same picture (mean |difference| near zero)
    drops       a repeated frame followed by a jump of about twice the local motion, or an isolated
                ~2x motion step: the signature of a missing frame on a constant-motion shot
    flicker     brightness that reverses direction frame to frame in areas that are not moving
    ghosting    a generated frame that looks like the average of its neighbours (double image)
                instead of the moved picture
    warping     blocks of a frame that resemble neither neighbour while the neighbours resemble
                each other: structure that exists in no real frame (stretched or torn shapes)

Against a reference (same clip, same instants): PSNR / SSIM and edge retention inside HUD / text
areas (found automatically as static, high-contrast pixels), the weapon area, the whole frame's fine
detail (Laplacian energy) and the fastest-moving frames.
"""
from __future__ import annotations

import subprocess

import numpy as np

from ..ffmpeg_utils import CREATE_NO_WINDOW, probe, toolchain
from .timing import analyze_timing, resample_filter


# ------------------------------------------------------------------ decoding
def read_luma(path, width: int = 480, fps: float | None = None, max_frames: int = 1200) -> np.ndarray:
    """Decoded luma frames (n, h, w) uint8. fps: sample at this rate first (exact for integer ratios)."""
    if not toolchain.ffprobe:
        toolchain.detect()
    info = probe(path)
    if not info or not info.get("video"):
        raise RuntimeError(f"no video stream in {path}")
    v = info["video"]
    h = int(round(v["height"] * width / v["width"] / 2)) * 2
    vf = ["setpts=PTS-STARTPTS"]
    if fps:
        t = analyze_timing(path)
        vf.append(resample_filter(float(t.get("nominal_fps") or fps), fps, t.get("kind") == "cfr"))
    vf.append(f"scale={width}:{h}:flags=area,format=gray")
    cmd = [toolchain.ffmpeg, "-hide_banner", "-nostdin", "-v", "error", "-i", str(path), "-map", "0:v:0",
           "-vf", ",".join(vf), "-frames:v", str(max_frames), "-f", "rawvideo", "-pix_fmt", "gray", "-"]
    r = subprocess.run(cmd, capture_output=True, stdin=subprocess.DEVNULL, creationflags=CREATE_NO_WINDOW, timeout=3600)
    if r.returncode != 0:
        raise RuntimeError(r.stderr.decode("utf-8", "replace")[-300:])
    n = len(r.stdout) // (width * h)
    return np.frombuffer(r.stdout[: n * width * h], np.uint8).reshape(n, h, width)


# ------------------------------------------------------------------- helpers
def _box(x: np.ndarray, k: int) -> np.ndarray:
    """Mean over non-overlapping k x k blocks."""
    h, w = (x.shape[-2] // k) * k, (x.shape[-1] // k) * k
    x = x[..., :h, :w]
    return x.reshape(*x.shape[:-2], h // k, k, w // k, k).mean(axis=(-3, -1))


def block_ssim(a: np.ndarray, b: np.ndarray, k: int = 16) -> np.ndarray:
    """SSIM per k x k block (block statistics, no Gaussian window)."""
    a = a.astype(np.float32)
    b = b.astype(np.float32)
    c1, c2 = (0.01 * 255) ** 2, (0.03 * 255) ** 2
    ma, mb = _box(a, k), _box(b, k)
    va = _box(a * a, k) - ma * ma
    vb = _box(b * b, k) - mb * mb
    cov = _box(a * b, k) - ma * mb
    return ((2 * ma * mb + c1) * (2 * cov + c2)) / ((ma * ma + mb * mb + c1) * (va + vb + c2))


def _grad(x: np.ndarray) -> np.ndarray:
    x = x.astype(np.float32)
    gx = np.zeros_like(x)
    gy = np.zeros_like(x)
    gx[..., :, 1:-1] = x[..., :, 2:] - x[..., :, :-2]
    gy[..., 1:-1, :] = x[..., 2:, :] - x[..., :-2, :]
    return np.hypot(gx, gy)


def _laplacian(x: np.ndarray) -> np.ndarray:
    x = x.astype(np.float32)
    out = np.zeros_like(x)
    out[..., 1:-1, 1:-1] = (4 * x[..., 1:-1, 1:-1] - x[..., :-2, 1:-1] - x[..., 2:, 1:-1]
                            - x[..., 1:-1, :-2] - x[..., 1:-1, 2:])
    return out


def _psnr(a, b, mask=None) -> float:
    d = (a.astype(np.float32) - b.astype(np.float32)) ** 2
    mse = float(d[..., mask].mean() if mask is not None else d.mean())
    return round(99.0 if mse == 0 else 10 * np.log10(255 ** 2 / mse), 3)


def _frames(idx) -> list[int]:
    return [int(i) for i in idx][:60]


# ----------------------------------------------------------------- detectors
# Thresholds calibrated on real 60 fps gameplay against clips with known defects (docs/research-lab.md):
# a 50/50 blend scores ~0.02, motion-compensated frames ~0.4, real frames ~0.7.
GHOST_RATIO = 0.3
WARP_SHARE = 0.03
def analyze_motion(path, interpolated_every: int | None = None, width: int = 480, frames: np.ndarray | None = None) -> dict:
    """Reference-free artifact report. interpolated_every: n when every n-th frame is an original (30 -> 60: 2);
    ghosting / warping then score only generated frames, and originals give the comparison baseline."""
    F = frames if frames is not None else read_luma(path, width)
    n = len(F)
    if n < 4:
        return {"frames": n, "error": "too few frames"}
    fr = lambda i: F[i].astype(np.float32)  # noqa: E731  one frame at a time keeps memory flat
    d = np.array([float(np.abs(fr(i + 1) - fr(i)).mean()) for i in range(n - 1)])  # d[i] = |F[i+1] - F[i]|
    moving = d[d > 0.5]
    med = float(np.median(moving)) if len(moving) else 0.0
    dup_thr = max(0.35, 0.04 * med)
    dup = d < dup_thr                                              # frame i+1 repeats frame i

    # dropped frames: repeat-then-jump, or an isolated ~2x step (both relative to the local motion)
    # a regular repeat cadence (30 fps shown at 60 fps) is reported as duplicates, not as drops
    cadence = float(dup.mean()) > 0.3
    drops = []
    for i in range(1, len(d)):
        lo, hi = max(0, i - 5), min(len(d), i + 6)
        local = d[lo:hi][~dup[lo:hi]]
        if len(local) < 3:
            continue
        lm = float(np.median(local))
        if lm < 1.0 or dup[i]:
            continue
        r = d[i] / lm
        neighbours_normal = all((j == i) or dup[j] or d[j] / lm < 1.35 for j in range(max(0, i - 1), min(len(d), i + 2)))
        isolated_repeat = dup[i - 1] and not cadence and (i < 2 or not dup[i - 2])
        if (isolated_repeat and r > 1.3) or (1.75 < r < 3.2 and neighbours_normal):
            drops.append(i + 1)
    t = analyze_timing(path)

    g = np.array([float(F[i].mean()) for i in range(n)])
    gosc = np.abs(g[1:-1] - (g[:-2] + g[2:]) / 2)
    grev = (g[1:-1] - g[:-2]) * (g[2:] - g[1:-1]) < 0
    global_flicker = {int(i) + 1 for i in np.nonzero((gosc > 2.0) & grev)[0]}

    flicker: list[int] = []
    ghost_ratio = np.full(n, np.nan, np.float32)
    warp_share = np.full(n, np.nan, np.float32)
    for i in range(1, n - 1):
        a, b, c = fr(i - 1), fr(i), fr(i + 1)
        # flicker: block brightness reversing direction by more than the block's own motion
        A, Bm, C = _box(a, 16), _box(b, 16), _box(c, 16)
        osc = np.abs(Bm - (A + C) / 2)
        rev = (Bm - A) * (C - Bm) < 0
        still = _box(np.abs(c - a), 16)  # the neighbours agree there: the block is not moving
        if ((osc > 4.0) & rev & (still < osc)).mean() > 0.15 or i in global_flicker:
            flicker.append(i)
        # ghosting: does the frame look like the average of its neighbours on moving pixels?
        m = np.abs(c - a) > 20
        if m.mean() > 0.005:
            e_blend = float(np.abs(b - (a + c) / 2)[m].mean())
            e_hold = min(float(np.abs(b - a)[m].mean()), float(np.abs(b - c)[m].mean()))
            if e_hold > 1.0:  # a repeated frame is a duplicate, not a blend
                ghost_ratio[i] = e_blend / e_hold
        # warping: blocks similar to neither neighbour while the neighbours agree
        s_prev, s_next, s_out = block_ssim(b, a), block_ssim(b, c), block_ssim(a, c)
        warp_share[i] = ((np.maximum(s_prev, s_next) < s_out - 0.25) & (s_out > 0.6)).mean()

    def split(series: np.ndarray, cond):
        idx = np.arange(n)
        if interpolated_every:
            gen = (idx % interpolated_every) != 0
        else:
            gen = np.ones(n, bool)
        valid = ~np.isnan(series)
        sel_gen, sel_orig = valid & gen, valid & ~gen
        flagged = [int(i) for i in idx[sel_gen & cond(np.nan_to_num(series, nan=0))]]
        return {
            "scored": int(sel_gen.sum()),
            "flagged": len(flagged), "share_pct": round(100 * len(flagged) / max(1, int(sel_gen.sum())), 2),
            "median": round(float(np.nanmedian(series[sel_gen])), 4) if sel_gen.any() else None,
            "original_frames_median": round(float(np.nanmedian(series[sel_orig])), 4) if sel_orig.any() else None,
            "frames": flagged[:60],
        }

    ghosting = split(ghost_ratio, lambda s: (s < GHOST_RATIO) & (s > 0))
    warping = split(warp_share, lambda s: s > WARP_SHARE)
    return {
        "frames": n, "analysis_width": F.shape[2],
        "motion": {"median_step": round(med, 3), "p90_step": round(float(np.percentile(d, 90)), 3)},
        "duplicates": {"count": int(dup.sum()), "share_pct": round(100 * float(dup.mean()), 2),
                       "threshold": round(dup_thr, 3), "frames": _frames(np.nonzero(dup)[0] + 1)},
        "dropped": {"suspected": len(drops), "frames": drops[:60], "repeat_cadence": cadence,
                    "timestamp_gaps": t["intervals"].get("long_gaps", 0)},
        "flicker": {"frames": len(flicker), "frame_list": flicker[:60], "global_reversals": len(global_flicker),
                    "rule": "brightness reverses frame to frame in >15% of still 16px blocks, or the whole frame does"},
        "ghosting": {**ghosting, "rule": f"|F - (prev+next)/2| / min(|F-prev|, |F-next|) < {GHOST_RATIO} on moving pixels"},
        "warping": {**warping, "rule": f"share of 16px blocks similar to neither neighbour (SSIM gap > 0.25) > {WARP_SHARE:.0%}"},
    }


# -------------------------------------------------------- gaming detail metrics
def hud_mask(ref: np.ndarray, std_max: float = 6.0, edge_min: float = 25.0) -> np.ndarray:
    """Pixels that barely change over the clip yet carry strong edges: HUD, scores, kill feed, crosshair."""
    sample = ref[:: max(1, len(ref) // 90)]
    static = sample.astype(np.float32).std(axis=0) < std_max
    edges = np.mean([_grad(f) for f in sample], axis=0) > edge_min
    m = static & edges
    grown = m.copy()  # grow by 2 px so the text's surroundings count too
    for dy in (-2, -1, 1, 2):
        grown |= np.roll(m, dy, 0)
    for dx in (-2, -1, 1, 2):
        grown |= np.roll(m, dx, 1)
    return grown


def detail_report(dist_path, ref_path, fps: float, width: int = 720,
                  weapon_box: tuple[float, float, float, float] = (0.45, 0.5, 1.0, 1.0)) -> dict:
    """Compare `dist` with `ref` on the same instants. weapon_box: (x0, y0, x1, y1) as fractions of the frame
    (default: lower right, where first-person shooters draw the weapon; a heuristic, adjust per game)."""
    D = read_luma(dist_path, width, fps)
    R = read_luma(ref_path, width, fps)
    n = min(len(D), len(R))
    D, R = D[:n], R[:n]
    h, w = R.shape[1:]
    hud = hud_mask(R)
    wb = np.zeros((h, w), bool)
    wb[int(weapon_box[1] * h):int(weapon_box[3] * h), int(weapon_box[0] * w):int(weapon_box[2] * w)] = True
    wb &= ~hud
    # per-frame accumulation (no full-clip float copies)
    gd_hud = gr_hud = gd_wb = gr_wb = gd_all = gr_all = 0.0
    lap_d = lap_r = 0.0
    sq = {"hud": 0.0, "wb": 0.0, "all": 0.0}
    per_frame_mse = np.zeros(n)
    ref_motion = np.zeros(n)
    for i in range(n):
        di, ri = D[i].astype(np.float32), R[i].astype(np.float32)
        gdi, gri = _grad(di), _grad(ri)
        gd_hud += float(gdi[hud].sum()) if hud.any() else 0.0
        gr_hud += float(gri[hud].sum()) if hud.any() else 0.0
        gd_wb += float(gdi[wb].sum())
        gr_wb += float(gri[wb].sum())
        gd_all += float(gdi.mean())
        gr_all += float(gri.mean())
        lap_d += float(_laplacian(di).var())
        lap_r += float(_laplacian(ri).var())
        e = (di - ri) ** 2
        per_frame_mse[i] = float(e.mean())
        sq["hud"] += float(e[hud].sum()) if hud.any() else 0.0
        sq["wb"] += float(e[wb].sum())
        if i:
            ref_motion[i] = float(np.abs(ri - R[i - 1].astype(np.float32)).mean())
    lap_ratio = lap_d / max(1e-6, lap_r)
    fast = ref_motion >= np.percentile(ref_motion, 75)

    def db(mse: float) -> float:
        return round(99.0 if mse <= 0 else 10 * float(np.log10(255 ** 2 / mse)), 3)

    def region(mask, key: str, gd: float, gr: float) -> dict:
        if mask.sum() < 50:
            return {"pixels_pct": 0.0, "psnr": None, "ssim": None, "edge_retention_pct": None}
        mk = _box(mask.astype(np.float32), 8) > 0.5
        ss = [float(block_ssim(D[i], R[i], 8)[mk].mean()) for i in range(0, n, max(1, n // 60))] if mk.any() else []
        return {"pixels_pct": round(100 * float(mask.mean()), 2), "psnr": db(sq[key] / (mask.sum() * n)),
                "ssim": round(float(np.mean(ss)), 4) if ss else None,
                "edge_retention_pct": round(100 * gd / max(1e-6, gr), 1)}

    def frames_metrics(sel) -> dict:
        if not sel.any():
            return {"frames": 0}
        idx = np.nonzero(sel)[0]
        ss = [float(block_ssim(D[i], R[i], 8).mean()) for i in idx[::max(1, len(idx) // 60)]]
        return {"frames": int(sel.sum()), "psnr": db(float(per_frame_mse[sel].mean())), "ssim": round(float(np.mean(ss)), 4)}

    return {
        "frames_compared": n, "analysis_width": w, "eval_fps": fps,
        "hud_text": {**region(hud, "hud", gd_hud, gr_hud), "note": "static high-contrast pixels found in the reference"},
        "weapon": {**region(wb, "wb", gd_wb, gr_wb), "box": weapon_box, "note": "fixed screen area (heuristic)"},
        "fine_detail": {"laplacian_energy_pct": round(100 * lap_ratio, 1),
                        "note": "100% = same high-frequency energy; lower = blur, higher = noise / ringing"},
        "fast_camera": {**frames_metrics(fast), "threshold_step": round(float(np.percentile(ref_motion, 75)), 2)},
        "slow_frames": frames_metrics(~fast),
        "whole": {"psnr": db(float(per_frame_mse.mean())), "edge_retention_pct": round(100 * gd_all / max(1e-6, gr_all), 1)},
    }
