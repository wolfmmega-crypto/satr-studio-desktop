"""SATR FPS Engine: timing analysis, the three modes, metadata validation and the job integration (real FFmpeg)."""
import shutil
import subprocess
import sys
from fractions import Fraction
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from app.ffmpeg_utils import probe, toolchain  # noqa: E402
from app.fps_engine import lab, metrics  # noqa: E402
from app.fps_engine.pipeline import Options, PlanError, encode_command, plan, run  # noqa: E402
from app.fps_engine.profiles import encoder_args, h264_level  # noqa: E402
from app.fps_engine.timing import analyze_timing, effective_motion_fps, frame_ticks, snap_rate  # noqa: E402
from app.fps_engine.validate import validate  # noqa: E402

pytestmark = pytest.mark.skipif(not shutil.which("ffmpeg"), reason="ffmpeg not installed")


def _ff(*args):
    subprocess.run(["ffmpeg", "-v", "error", "-y", *args], check=True)


@pytest.fixture(scope="module")
def clips(tmp_path_factory):
    toolchain.detect()
    d = tmp_path_factory.mktemp("fps")
    c30 = d / "c30.mp4"
    _ff("-f", "lavfi", "-i", "testsrc2=s=320x568:r=30:d=1.5", "-f", "lavfi", "-i", "sine=f=440:d=1.5",
        "-c:v", "libx264", "-crf", "16", "-c:a", "aac", str(c30))
    vfr = d / "vfr.mp4"  # 60 fps with 2 of every 5 frames dropped, real timestamps kept
    _ff("-f", "lavfi", "-i", "testsrc2=s=320x568:r=60:d=1.5", "-f", "lavfi", "-i", "sine=f=440:d=1.5",
        "-vf", "select='not(eq(mod(n\\,5)\\,1)+eq(mod(n\\,5)\\,3))'", "-fps_mode", "vfr",
        "-c:v", "libx264", "-crf", "16", "-c:a", "aac", str(vfr))
    dup60 = d / "dup60.mp4"  # 30 fps content with every frame doubled into a 60 fps stream
    _ff("-f", "lavfi", "-i", "testsrc2=s=320x568:r=30:d=1.5", "-vf", "fps=60", "-c:v", "libx264", "-crf", "16", str(dup60))
    return {"c30": c30, "vfr": vfr, "dup60": dup60, "dir": d}


def test_cfr_and_vfr_detection(clips):
    t = analyze_timing(clips["c30"])
    assert t["kind"] == "cfr" and t["frame_count"] == 45
    assert abs(t["measured_fps"] - 30) < 0.01 and t["intervals"]["consistency_pct"] == 100
    assert t["pts_dts"]["ok"]
    v = analyze_timing(clips["vfr"])
    assert v["kind"] == "vfr"
    # 40% of frames dropped: the capture clock is still 60 fps, the delivered rate 36
    assert abs(v["measured_fps"] - 36) < 0.5 and v["intervals"]["long_gaps"] > 0
    assert v["nominal_fps"] == pytest.approx(60, abs=0.1)


def test_repeated_frames_are_not_counted_as_motion(clips):
    eff = effective_motion_fps(clips["dup60"])
    assert analyze_timing(clips["dup60"])["measured_fps"] == pytest.approx(60, abs=0.1)
    assert eff["effective_fps"] == pytest.approx(30, abs=1.5)  # the stream says 60, the motion is 30


def test_rate_helpers():
    assert snap_rate(59.94) == Fraction(60000, 1001) and snap_rate(119.6) == Fraction(120000, 1001)
    assert snap_rate(60.3) == 60 and snap_rate(47.0) == Fraction(47)
    for r in (Fraction(60), Fraction(120), Fraction(30000, 1001), Fraction(25)):
        ts, per = frame_ticks(r)
        assert Fraction(ts, per) == r and ts >= 10000
    assert h264_level(1080, 1920, 60) == "4.2" and h264_level(1080, 1920, 120) == "5.1"


def test_encoder_profiles():
    nv = " ".join(encoder_args("h264", "h264_nvenc", Fraction(120), 1080, 1920))
    for part in ("-preset p7", "-tune hq", "-rc vbr", "-multipass fullres", "-spatial_aq 1", "-temporal_aq 1",
                 "-level:v 5.1", "-g 240"):
        assert part in nv, part
    hevc = encoder_args("hevc", "hevc_nvenc", Fraction(60), 1080, 1920)
    assert "hvc1" in hevc and "main" in hevc
    x265 = " ".join(encoder_args("hevc", "libx265", Fraction(60), 1080, 1920))
    assert "colorprim=bt709" in x265 and "keyint=120" in x265


def test_native_never_invents_frames(clips):
    p = plan(clips["c30"], Options("native", 60, size="source"))
    assert p["out_fps"] == 30 and not p["interpolated"]
    assert any("Motion or AI" in n for n in p["notes"])
    with pytest.raises(PlanError):
        Options("motion", 0).check()


def test_no_metadata_only_rate_tricks(clips):
    for mode in ("native", "motion"):
        p = plan(clips["c30"], Options(mode, 60))
        cmd = " ".join(encode_command(clips["c30"], "o.mp4", p))
        for bad in ("-itsscale", "h264_metadata", "hevc_metadata", "setts", "-bsf", "*PTS"):
            assert bad not in cmd, bad
        assert cmd.index(f"-r {p['out_rate']}") > cmd.index("-i ")  # rate is set on the output frames, never on the input
        assert "flags=lanczos+accurate_rnd+full_chroma_int+full_chroma_inp" in cmd
        assert "-fps_mode cfr" in cmd and "-colorspace bt709" in cmd


def test_ai_mode_requires_rife(clips, monkeypatch):
    from app.fps_engine import pipeline
    monkeypatch.setattr(pipeline, "rife_available", lambda: False)
    with pytest.raises(PlanError, match="RIFE"):
        plan(clips["c30"], Options("ai", 60))


def test_native_vfr_becomes_exact_cfr(clips):
    out = clips["dir"] / "nat.mp4"
    p = run(clips["vfr"], out, Options("native", 60, size="source", encoder="cpu"))
    assert p["out_rate"] == "60/1" and any("VFR" in n for n in p["notes"])
    v = validate(out, 60, 320, 568)
    assert v["ok"], [c for c in v["checks"] if not c["ok"]]
    assert v["timing"]["kind"] == "cfr" and v["timing"]["frame_count"] == 90


def test_motion_generates_real_frames(clips):
    out = clips["dir"] / "mot.mp4"
    p = run(clips["c30"], out, Options("motion", 60, size="source", encoder="cpu", codec="hevc"))
    assert p["interpolated"]
    v = validate(out, 60, 320, 568, interpolated=True, deep=True)
    assert v["ok"], [c for c in v["checks"] if not c["ok"]]
    assert v["timing"]["frame_count"] == 90
    distinct = next(c for c in v["checks"] if c["name"].startswith("Distinct"))
    assert distinct["ok"]  # the new frames differ from their neighbours: not duplicates
    assert probe(out)["video"]["codec"] == "hevc"


def test_metrics_and_lab(clips):
    m = metrics.compare(clips["c30"], clips["c30"], 30, 320, 568)
    assert m["ssim"] > 0.999
    r = lab.compare_candidates({"src": clips["c30"]}, clips["c30"], clips["dir"] / "lab", ("sim30",), vmaf=False)
    row = r["results"]["src"]["after"]["sim30"]
    assert row["timing"]["fps"] == pytest.approx(30, abs=0.1) and 0.5 < row["ssim"] <= 1
    assert "not public" in r["disclaimer"]


def test_job_manager_runs_fps_engine(clips, tmp_path):
    from app.jobs import JobManager
    from app.models import FpsEngineOptions, Settings
    jm = JobManager(tmp_path / "out")
    jm.output_dir.mkdir(parents=True)
    jm.log_dir.mkdir(parents=True)
    s = Settings(fps_engine=FpsEngineOptions(mode="native", target_fps=60, size="source", encoder="cpu"))
    job = jm.submit({"id": "f1", "name": "clip.mp4", "path": str(clips["vfr"]), "info": probe(clips["vfr"])}, s)
    jm._run(job)
    assert job["status"] == "done", job.get("error")
    assert job["verify"]["ok"] and job["output"].startswith("SatrStudio_60fps_")
    assert job["verify"]["timing"]["kind"] == "cfr"


def test_untagged_hd_keeps_its_colours(tmp_path):
    """Untagged HD is BT.709 by convention: the export must not apply a BT.601 -> BT.709 conversion."""
    toolchain.detect()
    src = tmp_path / "hd.mp4"
    _ff("-f", "lavfi", "-i", "testsrc2=s=1280x720:r=30:d=1", "-c:v", "libx264", "-crf", "10", str(src))
    assert probe(src)["video"]["color_space"] in (None, "unknown")
    out = tmp_path / "o.mp4"
    p = run(src, out, Options("native", 0, size="source", encoder="cpu"))
    assert "in_color_matrix=bt709" in p["vf"]
    m = metrics.compare(out, src, 30, 1280, 720, vmaf=False)
    assert m["psnr"] > 40, m


def test_120_to_30_keeps_the_frames_at_the_right_instants(tmp_path):
    """Reduction 120 -> 30 must keep frames 0, 4, 8... (FFmpeg's fps filter alone keeps 1, 5, 9...)."""
    toolchain.detect()
    src = tmp_path / "m120.mp4"
    _ff("-f", "lavfi", "-i", "testsrc2=s=640x360:r=120:d=1", "-c:v", "libx264", "-crf", "8", str(src))
    exact = tmp_path / "every4.mp4"
    _ff("-i", str(src), "-vf", "select='not(mod(n\\,4))',setpts=N/30/TB", "-r", "30", "-c:v", "libx264", "-crf", "8", str(exact))
    out = tmp_path / "o.mp4"
    p = run(src, out, Options("motion", 60, size="source", encoder="cpu"))  # source above target: frames only removed
    assert not p["interpolated"] and "framestep=2" in p["vf"]
    assert validate(out, 60)["ok"]
    m = metrics.compare(exact, src, 30, 640, 360, vmaf=False)  # metrics sample the 120 fps reference the same way
    assert m["psnr"] > 40, m


def test_pro_recipe_is_real_60fps_in_order(clips, tmp_path, monkeypatch):
    """وصفة المحترفين: real CFR 60, tmix 0.30, deband + hqdn3d before scaling, 1440x2560 -> lanczos 1080x1920,
    eq 1.04 / 1.0 then CAS 0.45 last, NVENC/x264 CBR 45M max 50M buf 50M g 60 bf 2, BT.709, no bypass."""
    from app.fps_engine import pipeline
    from app.models import FpsEngineOptions
    from app.presets import PRESETS
    monkeypatch.setattr(pipeline, "rife_available", lambda: False)
    o = pipeline.recipe_options("pro_tiktok_1080p60")
    FpsEngineOptions(**{k: v for k, v in pipeline.asdict(o).items() if k != "audio_kbps"})
    p = plan(clips["c30"], o)
    vf = p["vf"]
    order = ["deband=", "hqdn3d=1.5:1.2:2.5:2.0", "minterpolate", "tmix=frames=2:weights=1 0.3", "scale=1440:2560",
             "scale=1080:1920:flags=lanczos", "eq=contrast=1.04", "cas=strength=0.45"]
    idx = [vf.find(k) for k in order]
    assert all(i >= 0 for i in idx) and idx == sorted(idx), (order, idx)
    cmd = " ".join(encode_command(clips["c30"], "o.mp4", p))
    assert "-b:v 45M -maxrate 50M -bufsize 50M" in cmd and "-g 60" in cmd and "-bf 2" in cmd
    assert "-colorspace bt709" in cmd and "-color_range tv" in cmd
    for bad in ("-itsscale", "h264_metadata", "setts", "-bsf", "btrt"):
        assert bad not in cmd, bad
    assert PRESETS[0]["id"] == "pro_tiktok_1080p60" and not PRESETS[0]["settings"]["tiktok_bypass"]
