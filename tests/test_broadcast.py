"""End-to-end checks for the broadcast CBR presets: real FFmpeg exports, read back with ffprobe."""
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from app import broadcast  # noqa: E402
from app.builder import build_command, build_preview_command  # noqa: E402
from app.ffmpeg_utils import probe, toolchain  # noqa: E402
from app.models import Settings  # noqa: E402
from app.presets import PRESETS  # noqa: E402

pytestmark = pytest.mark.skipif(not shutil.which("ffmpeg"), reason="ffmpeg not installed")
PRESET = {p["id"]: p for p in PRESETS}


def _make(path: Path, extra: list[str], vsrc: str) -> Path:
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", vsrc,
                    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=3",
                    *extra, "-shortest", str(path)], check=True)
    return path


@pytest.fixture(scope="module")
def sources(tmp_path_factory):
    toolchain.detect()  # main.py does this at start-up
    d = tmp_path_factory.mktemp("src")
    return {
        # landscape SDR 30 fps with a dark gradient (banding bait)
        "sdr": _make(d / "sdr.mp4", ["-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac"],
                     "gradients=s=1920x1080:r=30:d=3:c0=0x050505:c1=0x202020,noise=alls=12:allf=t"),
        # iPhone-like 10-bit HEVC HLG, 29.97 fps portrait
        "hdr": _make(d / "hdr.mov", ["-c:v", "libx265", "-pix_fmt", "yuv420p10le", "-tag:v", "hvc1",
                                     "-color_primaries", "bt2020", "-color_trc", "arib-std-b67",
                                     "-colorspace", "bt2020nc", "-x265-params", "log-level=error", "-c:a", "aac"],
                     "testsrc2=s=720x1280:r=30000/1001:d=3"),
    }


@pytest.mark.parametrize("pid,mode,fps", [("broadcast_60", "broadcast60", 60), ("broadcast_30", "broadcast30", 30)])
@pytest.mark.parametrize("src", ["sdr", "hdr"])
def test_export_and_verify(tmp_path, sources, pid, mode, fps, src):
    s = Settings(**PRESET[pid]["settings"], preset=pid)
    assert s.tiktok_mode == mode
    info = probe(sources[src])
    out = tmp_path / "out.mp4"
    cmd, meta = build_command(str(sources[src]), str(out), info, s)
    vf = cmd[cmd.index("-vf") + 1]
    # the pipeline order is part of the spec
    order = [vf.rindex(x) for x in ("deband", "hqdn3d=1.5:1.5:6:6", "flags=lanczos", "setsar=1", "cas=0.6", "format=yuv420p")]
    assert order == sorted(order)
    assert cmd[cmd.index("-af") + 1] == "aresample=async=1:first_pts=0"
    mb = broadcast.BROADCAST[mode]["mbps"]
    for flag, val in (("-minrate", f"{mb}M"), ("-maxrate", f"{mb}M"), ("-bufsize", f"{mb * 2}M"),
                      ("-b:a", "320k"), ("-ar", "44100"), ("-level:v", "4.2"), ("-r", str(fps))):
        assert cmd[cmd.index(flag) + 1] == val, flag
    subprocess.run(cmd[:1] + [c for c in cmd[1:] if c not in ("-progress", "pipe:1")], check=True,
                   stdout=subprocess.DEVNULL)
    r = broadcast.verify(out, mode)
    failed = [c for c in r["checks"] if not c["ok"]]
    assert r["ok"], failed
    assert meta["out_fps"] == fps


def test_preview_uses_same_chain(sources):
    s = Settings(**PRESET["broadcast_60"]["settings"])
    cmd = build_preview_command(str(sources["sdr"]), probe(sources["sdr"]), s, 1.0, False)
    vf = cmd[cmd.index("-vf") + 1]
    assert "deband" in vf and "cas=0.6" in vf and "fps=" not in vf
    jpg = subprocess.run(cmd, capture_output=True, check=True).stdout
    assert jpg[:2] == b"\xff\xd8"


def test_other_presets_unchanged():
    s = Settings(**PRESET["ultra_crisp"]["settings"])
    assert not broadcast.is_broadcast(s)
    assert PRESETS[0]["id"] == "pro_tiktok_1080p60"  # app default: pro recipe, no bypass


def test_broadcast_wins_over_hifi60_and_skips_container_steps(tmp_path, sources):
    """hifi60, quick_boost and container_boost carry over between presets in the UI: a broadcast export must
    still encode with its own spec and must not be rewritten after the ffprobe check."""
    import asyncio
    from app.jobs import JobManager

    s = Settings(**PRESET["broadcast_30"]["settings"], hifi60=True, quick_boost=True, container_boost="max")
    cmd, meta = build_command(str(sources["sdr"]), str(tmp_path / "x.mp4"), probe(sources["sdr"]), s)
    assert cmd[cmd.index("-b:v") + 1] == "14M" and cmd[cmd.index("-r") + 1] == "30"
    jm = JobManager(tmp_path / "out")
    jm.output_dir.mkdir(parents=True)
    jm.log_dir.mkdir(parents=True)
    jm.loop = None
    info = probe(sources["sdr"])
    job = jm.submit({"id": "f1", "name": "sdr.mp4", "path": str(sources["sdr"]), "info": info}, s)
    jm._run(job)
    assert job["status"] == "done", job.get("error")
    assert job["encoder"] == "libx264"
    assert job["verify"]["ok"], [c for c in job["verify"]["checks"] if not c["ok"]]
    assert job["verify"]["label"] == "البث القياسي 1080p30 CBR"
    assert set(job["verify"]["checks"][0]) == {"name", "expected", "actual", "ok"}
