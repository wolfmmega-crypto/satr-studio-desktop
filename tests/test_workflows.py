"""SATR workflows, diagnostics, artifact detectors, presets and previews, on real gameplay footage."""
import shutil
from fractions import Fraction
import subprocess
import sys
from pathlib import Path

import numpy as np
import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from app.ffmpeg_utils import probe, toolchain  # noqa: E402
from app.fps_engine import lab, workflows  # noqa: E402
from app.fps_engine.artifacts import analyze_motion, detail_report, read_luma  # noqa: E402
from app.fps_engine.diagnose import diagnose  # noqa: E402
from app.fps_engine.preview import side_by_side  # noqa: E402
from app.fps_engine.timing import analyze_timing  # noqa: E402

GAME = ROOT / "static" / "assets" / "demo-gameplay.mp4"
pytestmark = [pytest.mark.skipif(not shutil.which("ffmpeg"), reason="ffmpeg not installed"),
              pytest.mark.skipif(not GAME.exists(), reason="gameplay sample missing")]


def _ff(*args):
    subprocess.run(["ffmpeg", "-v", "error", "-y", *args], check=True)


@pytest.fixture(scope="module")
def game(tmp_path_factory):
    """1.5 s of real first-person-shooter footage (HUD, weapon, fast camera) at 480x480 60 fps."""
    toolchain.detect()
    d = tmp_path_factory.mktemp("wf")
    g60 = d / "g60.mp4"  # H.264 + AAC, untagged colour like many capture tools
    _ff("-ss", "2", "-t", "1.5", "-i", str(GAME), "-f", "lavfi", "-t", "1.5", "-i", "sine=f=440:r=48000",
        "-map", "0:v", "-map", "1:a", "-vf", "scale=480:480:flags=lanczos", "-c:v", "libx264", "-crf", "14",
        "-preset", "veryfast", "-c:a", "aac", "-shortest", str(g60))
    g30 = d / "g30.mp4"  # the same moments captured at 30 fps
    _ff("-i", str(g60), "-vf", "framestep=2,setpts=N/(30*TB)", "-r", "30", "-c:v", "libx264", "-crf", "14",
        "-preset", "veryfast", "-c:a", "copy", str(g30))
    pcm = d / "pcm.mov"  # H.264 with PCM audio: Turbo refuses, Turbo Safe copies video and re-encodes audio
    _ff("-i", str(g60), "-c:v", "copy", "-c:a", "pcm_s16le", str(pcm))
    vp9 = d / "vp9.mkv"  # a video codec that can't go into an upload MP4 as-is
    _ff("-i", str(g30), "-t", "0.6", "-c:v", "libvpx-vp9", "-b:v", "1M", "-deadline", "realtime", "-cpu-used", "8",
        "-c:a", "libopus", str(vp9))
    vfr = d / "vfr.mp4"  # real 60 fps capture with frames missing, real timestamps kept
    _ff("-i", str(g60), "-vf", "select='not(eq(mod(n\\,7)\\,3))'", "-fps_mode", "vfr", "-c:v", "libx264",
        "-crf", "14", "-preset", "veryfast", "-an", str(vfr))
    hdr = d / "hdr.mp4"  # 10-bit HDR10 tags with mastering display / light level metadata
    _ff("-i", str(g30), "-t", "0.5", "-an", "-pix_fmt", "yuv420p10le", "-c:v", "libx265", "-preset", "ultrafast",
        "-x265-params", "log-level=error:colorprim=bt2020:transfer=smpte2084:colormatrix=bt2020nc:"
        "master-display=G(13250,34500)B(7500,3000)R(34000,16000)WP(15635,16450)L(10000000,1):max-cll=1000,400",
        "-tag:v", "hvc1", str(hdr))
    return {"g60": g60, "g30": g30, "pcm": pcm, "vp9": vp9, "vfr": vfr, "hdr": hdr, "dir": d}


def _failed(res):
    return [c["name"] for c in res["verify"]["checks"] if not c["ok"] and not c.get("info")]


def test_diagnose_reports_and_explains(game):
    d = diagnose(game["g60"])
    assert d["video"]["codec"] == "h264" and d["video"]["capture_fps"] == pytest.approx(60, abs=0.1)
    assert d["audio"]["codec"] == "aac" and d["timestamps"]["pts_dts"]["ok"]
    assert d["modes"]["turbo"]["ok"] and not d["modes"]["gaming_motion"]["ok"]  # 60 fps: nothing to generate
    assert "already 60" in d["modes"]["gaming_motion"]["reasons"][0]
    v = diagnose(game["vp9"])
    assert not v["modes"]["turbo"]["ok"]
    assert any("vp9" in r for r in v["modes"]["turbo"]["reasons"])
    assert v["modes"]["turbo_safe"]["action"].startswith("re-encode")
    h = diagnose(game["hdr"])
    assert h["video"]["hdr"] and h["video"]["bit_depth"] == 10 and h["video"]["hdr_metadata"]["mastering_display"]
    assert diagnose(game["vfr"])["video"]["timing"] == "vfr"


def test_turbo_copies_streams_bit_exact(game):
    out = game["dir"] / "turbo.mp4"
    r = workflows.run_workflow("turbo", game["g60"], out)
    assert r["verify"]["ok"], _failed(r)
    assert not r["reencoded"]
    assert workflows.decoded_hash(out) == workflows.decoded_hash(game["g60"])
    assert workflows.atom_order(out).index("moov") < workflows.atom_order(out).index("mdat")


def test_turbo_refuses_with_reasons(game):
    with pytest.raises(workflows.WorkflowError) as e:
        workflows.run_workflow("turbo", game["pcm"], game["dir"] / "x.mp4")
    assert "pcm" in str(e.value)
    assert not (game["dir"] / "x.mp4").exists()


def test_turbo_safe_reencodes_only_audio_then_falls_back(game):
    out = game["dir"] / "safe_pcm.mp4"
    r = workflows.run_workflow("turbo_safe", game["pcm"], out)
    assert r["verify"]["ok"], _failed(r)
    assert workflows.decoded_hash(out) == workflows.decoded_hash(game["pcm"])  # video untouched
    assert probe(out)["audio"]["codec"] == "aac"
    out2 = game["dir"] / "safe_vp9.mp4"
    r2 = workflows.run_workflow("turbo_safe", game["vp9"], out2)
    assert r2.get("fallback") == "preserve" and r2["verify"]["ok"], _failed(r2)
    assert probe(out2)["video"]["codec"] in ("h264", "hevc")


def test_studio_rate_control(game):
    a = workflows.run_workflow("studio", game["g60"], game["dir"] / "st_crf.mp4", crf=30)
    b = workflows.run_workflow("studio", game["g60"], game["dir"] / "st_br.mp4", bitrate_mbps=2)
    assert a["verify"]["ok"] and b["verify"]["ok"]
    assert a["plan"]["out_rate"] == b["plan"]["out_rate"]  # Studio never changes the frame rate by itself
    kb = lab.bitrate_kbps(game["dir"] / "st_br.mp4")["video_kbps"]
    assert 1200 < kb < 2800


def test_preserve_keeps_vfr_timestamps_and_hdr(game):
    out = game["dir"] / "pres_vfr.mp4"
    r = workflows.run_workflow("preserve", game["vfr"], out)
    assert r["verify"]["ok"], _failed(r)
    s, o = analyze_timing(game["vfr"]), analyze_timing(out)
    assert o["frame_count"] == s["frame_count"] and o["kind"] == "vfr"
    out_h = game["dir"] / "pres_hdr.mp4"
    rh = workflows.run_workflow("preserve", game["hdr"], out_h, encoder="cpu")
    assert rh["verify"]["ok"], _failed(rh)
    d = diagnose(out_h)
    assert d["video"]["bit_depth"] == 10 and d["video"]["color"]["transfer"] == "smpte2084"
    assert d["video"]["hdr_metadata"]["mastering_display"]


def test_gaming_motion_and_artifact_report(game):
    out = game["dir"] / "gm.mp4"
    r = workflows.run_workflow("gaming_motion", game["g30"], out, target_fps=60)
    assert r["verify"]["ok"], _failed(r)
    t = analyze_timing(out)
    assert t["kind"] == "cfr" and t["frame_count"] == 90
    a = r["artifacts"]
    assert a["duplicates"]["share_pct"] < 10  # frames are generated, not repeated
    assert a["ghosting"]["scored"] > 30


def test_rife_needs_the_engine(game):
    if workflows.pipeline.rife_available():
        pytest.skip("RIFE installed here")
    with pytest.raises(workflows.WorkflowError) as e:
        workflows.run_workflow("gaming_motion", game["g30"], game["dir"] / "ai.mp4", engine="rife")
    assert "RIFE" in str(e.value) or "rife" in str(e.value)


def test_motion_blur_is_made_from_frames(game):
    from app.fps_engine.pipeline import Options, plan
    p = plan(game["g30"], Options(mode="motion", target_fps=60, motion_blur=True))
    assert p["motion_blur"] == "generated" and Fraction(p["gen_rate"]) == 120  # blur = average of 2 generated frames
    out = game["dir"] / "blur.mp4"
    r = workflows.run_workflow("gaming_motion", game["g30"], out, target_fps=60, motion_blur=True)
    assert r["verify"]["ok"], _failed(r)
    t = analyze_timing(out)
    assert t["frame_count"] == 90 and t["kind"] == "cfr"


def test_tiktok_prep_validates_output(game):
    out = game["dir"] / "tt.mp4"
    r = workflows.run_workflow("tiktok_prep", game["g60"], out)
    assert r["verify"]["ok"], _failed(r)
    names = [c["name"] for c in r["verify"]["checks"]]
    assert "Container MP4 with fast start" in names and "Audio AAC 48 kHz" in names
    v = probe(out)["video"]
    assert (v["width"], v["height"]) == (1080, 1920) and v["fps"] == pytest.approx(60, abs=0.01)
    assert r["upload_steps"] and not any("bypass" in s.lower() for s in r["upload_steps"])


# ------------------------------------------------------------ artifact detectors
@pytest.fixture(scope="module")
def defects(game):
    d = game["dir"]
    out = {}
    out["dup"] = d / "dup.mp4"
    _ff("-i", str(game["g30"]), "-vf", "fps=60", "-c:v", "libx264", "-crf", "12", "-an", str(out["dup"]))
    out["blend"] = d / "blend.mp4"
    _ff("-i", str(game["g30"]), "-vf", "minterpolate=fps=60:mi_mode=blend", "-c:v", "libx264", "-crf", "12",
        "-an", str(out["blend"]))
    out["drop"] = d / "drop.mp4"  # every 9th frame lost and filled by repeating the previous one
    _ff("-i", str(game["g60"]), "-vf", "select='not(eq(mod(n\\,9)\\,4))',fps=60", "-c:v", "libx264", "-crf", "12",
        "-an", str(out["drop"]))
    out["flicker"] = d / "flicker.mp4"
    _ff("-i", str(game["g60"]), "-vf", "eq=brightness='0.05*mod(n\\,2)':eval=frame", "-c:v", "libx264",
        "-crf", "12", "-an", str(out["flicker"]))
    return out


def test_clean_gameplay_is_not_flagged(game):
    a = analyze_motion(game["g60"])
    assert a["duplicates"]["share_pct"] < 10 and a["dropped"]["suspected"] <= 1
    assert a["flicker"]["frames"] <= 2 and a["ghosting"]["share_pct"] < 10 and a["warping"]["flagged"] <= 2


def test_detectors_find_known_defects(defects):
    dup = analyze_motion(defects["dup"])
    assert dup["duplicates"]["share_pct"] > 40 and dup["dropped"]["repeat_cadence"]
    assert dup["dropped"]["suspected"] == 0  # a 2:2 cadence is repeats, not drops
    blend = analyze_motion(defects["blend"], interpolated_every=2)
    assert blend["ghosting"]["share_pct"] > 80 and blend["ghosting"]["median"] < 0.1
    assert blend["ghosting"]["original_frames_median"] > 0.4
    drop = analyze_motion(defects["drop"])
    assert drop["dropped"]["suspected"] >= 5
    assert analyze_motion(defects["flicker"])["flicker"]["frames"] > 50


def test_warping_detector_on_distorted_frames(game):
    F = read_luma(game["g60"], 320).copy()
    h, w = F.shape[1:]
    hit = list(range(10, len(F) - 2, 20))
    for k in hit:  # shear a central patch sideways in a wave: shapes that exist in no real frame
        y0, x0 = h // 4, w // 4
        patch = F[k, y0:y0 + h // 2, x0:x0 + w // 2]
        shift = (10 * np.sin(np.arange(patch.shape[0]) / 5)).astype(int)[:, None]
        idx = (np.arange(patch.shape[1])[None, :] + shift) % patch.shape[1]
        F[k, y0:y0 + h // 2, x0:x0 + w // 2] = np.take_along_axis(patch, idx, 1)
    a = analyze_motion(game["g60"], frames=F)
    assert set(hit) <= set(a["warping"]["frames"]) and a["warping"]["flagged"] <= len(hit) + 2


def test_detail_report_regions(game):
    r = detail_report(game["g60"], game["g60"], 60, width=480)
    assert r["hud_text"]["pixels_pct"] > 0.1  # the HUD is found automatically
    assert r["whole"]["psnr"] >= 60 and r["fine_detail"]["laplacian_energy_pct"] == pytest.approx(100, abs=0.5)
    soft = game["dir"] / "soft.mp4"
    _ff("-i", str(game["g60"]), "-vf", "gblur=sigma=2", "-c:v", "libx264", "-crf", "12", "-an", str(soft))
    s = detail_report(soft, game["g60"], 60, width=480)
    assert s["fine_detail"]["laplacian_energy_pct"] < 60 and s["hud_text"]["edge_retention_pct"] < 90


# ------------------------------------------------------------------- presets / preview
def test_presets_and_custom_rungs(game):
    assert lab.resolve_profile("720p")["width"] == 720
    c = lab.resolve_profile("1080x1920@60:3000:hevc")
    assert (c["fps_cap"], c["kbps"], c["codec"]) == (60, 3000, "hevc")
    with pytest.raises(ValueError):
        lab.resolve_profile("1080x1920@600:3000")
    out = game["dir"] / "sim.mp4"
    s = lab.simulate(game["g60"], out, "540p_low")
    v = probe(out)["video"]
    assert (v["width"], v["height"]) == (540, 960) and v["fps"] == pytest.approx(30, abs=0.01)
    assert s["codec"] == "h264"
    lab.simulate(game["g60"], game["dir"] / "sim265.mp4", "1080p_h265")
    assert probe(game["dir"] / "sim265.mp4")["video"]["codec"] == "hevc"


def test_synchronized_preview(game):
    out = game["dir"] / "prev.mp4"
    p = side_by_side(game["g30"], game["g60"], out, fps=60, height=240, slow=2)
    v = probe(out)["video"]
    assert v["width"] == 480 and v["height"] == 240
    assert p["frames"] == 90 and p["playback_fps"] == pytest.approx(30, abs=0.01)
    # left half at 60 fps comparison clock repeats each 30 fps frame; right half is the real 60
    F = read_luma(out, 480)
    left, right = F[:, :, :240].astype(float), F[:, :, 240:].astype(float)
    assert np.abs(left[2] - left[3]).mean() < np.abs(right[2] - right[3]).mean()


def test_job_manager_runs_workflows(game, tmp_path):
    from app.jobs import JobManager
    from app.models import SatrWorkflowOptions, Settings
    jm = JobManager(tmp_path / "out")
    jm.output_dir.mkdir(parents=True)
    jm.log_dir.mkdir(parents=True)
    f = {"id": "f1", "name": "clip.mp4", "path": str(game["g60"]), "info": probe(game["g60"])}
    job = jm.submit(f, Settings(satr_workflow=SatrWorkflowOptions(name="turbo")))
    jm._run(job)
    assert job["status"] == "done", job.get("error")
    assert job["verify"]["ok"] and job["output"].startswith("SatrStudio_turbo_")
    assert job["workflow"]["reencoded"] is False
    bad = {"id": "f2", "name": "pcm.mov", "path": str(game["pcm"]), "info": probe(game["pcm"])}
    job2 = jm.submit(bad, Settings(satr_workflow=SatrWorkflowOptions(name="turbo")))
    jm._run(job2)
    assert job2["status"] == "error" and "pcm" in job2["error"]


def test_api_diagnose_and_preview(game, tmp_path, monkeypatch):
    from fastapi.testclient import TestClient
    from app import main
    main.app.dependency_overrides[main.require_license] = lambda: None
    try:
        c = TestClient(main.app, base_url="http://127.0.0.1")
        main.FILES["wf1"] = {"path": str(game["g60"]), "name": "g60.mp4"}
        r = c.post("/api/satr/diagnose", json={"file_id": "wf1"})
        assert r.status_code == 200, r.text
        assert r.json()["video"]["codec"] == "h264" and "_hdr_side" not in r.json()
        assert c.post("/api/satr/diagnose", json={"file_id": "nope"}).status_code == 404
        job = {"id": "jwf", "status": "done", "output_path": str(game["g30"]), "src_path": str(game["g60"]),
               "src_info": probe(game["g60"])}
        monkeypatch.setattr(main.manager, "get", lambda jid: job if jid == "jwf" else None)
        r = c.post("/api/satr/preview", json={"job_id": "jwf", "slow": 2})
        assert r.status_code == 200, r.text
        assert r.json()["frames"] == 90
        v = c.get(r.json()["url"])
        assert v.status_code == 200 and v.headers["content-type"] == "video/mp4"
    finally:
        main.app.dependency_overrides.clear()
        main.FILES.pop("wf1", None)
        (main.OUTPUT_DIR / "_preview" / "jwf.mp4").unlink(missing_ok=True)


def test_square_over_blur_layout_and_blur_strength(game, tmp_path):
    """Gaming layout: the centre square at full width over a blurred 9:16 background, real frames only."""
    from app.fps_engine.pipeline import Options, run
    from app.fps_engine.validate import validate
    out = tmp_path / "sq.mp4"
    p = run(game["g60"], out, Options(mode="native", target_fps=0, size="1080x1920", fit="blur", encoder="cpu",
                                      quality="balanced"))
    assert validate(out, p["out_fps"], 1080, 1920)["ok"]
    assert analyze_timing(out)["frame_count"] == analyze_timing(game["g60"])["frame_count"]
    F = read_luma(out, 270)[5].astype(float)  # 270 x 480: square rows 105..375
    sharp = np.abs(np.diff(F[150:330], axis=1)).mean()
    soft = np.abs(np.diff(F[10:90], axis=1)).mean()
    assert sharp > 2 * soft  # the background is blurred, the square is not
    q = Options(mode="motion", target_fps=60, motion_blur=True, blur_strength=0.6)
    from app.fps_engine.pipeline import plan
    assert "weights=1 0.6" in plan(game["g30"], q)["vf"]


def test_gaming_denoise_levels_plan(game):
    """off adds nothing; light is hqdn3d, deep is nlmeans + a light unsharp; both run on the source's own
    frames before any rate change, interpolation or scaling; no level is a temporal averager."""
    from app.fps_engine.pipeline import DENOISE, GHOSTING_FILTERS, Options, PlanError, plan
    off = plan(game["g30"], Options(mode="motion", target_fps=120))
    assert not any(k in off["vf"] for k in ("hqdn3d", "nlmeans", "unsharp")) and off["denoise"] == "off"
    light = plan(game["g30"], Options(mode="motion", target_fps=120, denoise="light"))
    assert "hqdn3d=2.0:1.5:3.0:2.5" in light["vf"]
    assert light["vf"].index("hqdn3d") < light["vf"].index("minterpolate") < light["vf"].index("scale=")
    deep = plan(game["g60"], Options(mode="native", target_fps=60, denoise="deep"))
    assert "nlmeans=s=1.5:p=5:r=9,unsharp=5:5:0.25:5:5:0" in deep["vf"]
    assert deep["steps"][0] == "gaming denoise: deep"
    for level in ("light", "deep"):
        vf = plan(game["g30"], Options(mode="motion", target_fps=60, denoise=level))["vf"]
        assert not any(g in vf for g in GHOSTING_FILTERS)
    assert not any(f.split("=")[0] in GHOSTING_FILTERS for chain in DENOISE.values() for f in chain)
    with pytest.raises(PlanError):
        plan(game["g60"], Options(denoise="atadenoise"))


def test_gaming_denoise_cleans_grain_measured(game, tmp_path):
    """Grainy capture: each level brings the export closer to the clean footage (measured SSIM),
    keeps every real frame, and adds no ghosting."""
    from app.fps_engine.metrics import compare
    from app.fps_engine.pipeline import Options, run
    noisy = tmp_path / "noisy.mp4"
    _ff("-i", str(game["g60"]), "-vf", "noise=alls=6:allf=t", "-c:v", "libx264", "-crf", "8", "-preset", "veryfast",
        "-an", str(noisy))
    ssim = {}
    for level in ("off", "light", "deep"):
        out = tmp_path / f"dn_{level}.mp4"
        run(noisy, out, Options(mode="native", target_fps=0, size="source", encoder="cpu", denoise=level))
        assert analyze_timing(out)["frame_count"] == analyze_timing(noisy)["frame_count"]
        ssim[level] = compare(out, game["g60"], 60, 480, 480, vmaf=False)["ssim"]
        if level != "off":
            assert analyze_motion(out)["ghosting"]["flagged"] <= analyze_motion(tmp_path / "dn_off.mp4")["ghosting"]["flagged"]
    print("denoise ssim vs clean", ssim)
    assert ssim["light"] > ssim["off"] + 0.003 and ssim["deep"] > ssim["light"] + 0.01, ssim
