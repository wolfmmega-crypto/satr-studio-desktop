"""High-fidelity 60 fps export: encoder arguments and the ffprobe check on a real encode."""
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from app.builder import build_command  # noqa: E402
from app.ffmpeg_utils import probe, toolchain  # noqa: E402
from app.models import Settings  # noqa: E402
from app.verify import verify_hifi60  # noqa: E402

needs_ffmpeg = pytest.mark.skipif(not shutil.which("ffmpeg"), reason="ffmpeg not installed")


def _clip(tmp: Path, rate: str = "30000/1001") -> Path:
    src = tmp / "src.mp4"
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", f"testsrc2=size=1280x720:rate={rate}",
                    "-f", "lavfi", "-i", "sine=f=440:sample_rate=44100", "-t", "3",
                    "-c:v", "libx264", "-c:a", "aac", "-af", "adelay=180|180", str(src)], check=True)
    return src


@needs_ffmpeg
def test_command_has_the_requested_settings(tmp_path):
    toolchain.detect()
    src = _clip(tmp_path)
    cmd, meta = build_command(str(src), str(tmp_path / "o.mp4"), probe(src),
                              Settings(hifi60=True, encoder="cpu", out_res="2160"))
    joined = " ".join(cmd)
    for part in ("-profile:v high", "-level:v 4.2", "-b:v 14M", "-maxrate 14M", "-minrate 14M",
                 "-sc_threshold 0", "aresample=async=1:first_pts=0", "-r 60", "-fps_mode cfr",
                 "-colorspace bt709", "-color_range tv", "+faststart"):
        assert part in joined, part
    assert "scale=1080:1920" in joined  # this mode stays at 1080x1920
    assert "h264_metadata" not in joined  # the stream header is never rewritten


@needs_ffmpeg
def test_encode_passes_ffprobe_check(tmp_path):
    toolchain.detect()
    src = _clip(tmp_path)
    out = tmp_path / "o.mp4"
    cmd, _ = build_command(str(src), str(out), probe(src), Settings(hifi60=True, encoder="cpu"))
    subprocess.run([c for c in cmd if c not in ("-progress", "pipe:1")], check=True, capture_output=True)
    result = verify_hifi60(out)
    assert result["ok"], [c for c in result["checks"] if not c["ok"]]


@needs_ffmpeg
def test_check_rejects_a_30fps_file(tmp_path):
    toolchain.detect()
    src = _clip(tmp_path, "30")
    result = verify_hifi60(src)
    failed = {c["name"] for c in result["checks"] if not c["ok"]}
    assert not result["ok"]
    assert {"الفريمات المعلنة", "الفريمات الفعلية", "الدقة"} <= failed
