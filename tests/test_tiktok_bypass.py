import shutil
import subprocess
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from app.mp4_enhance import patch_mp4_for_tiktok  # noqa: E402

pytestmark = pytest.mark.skipif(not shutil.which("ffmpeg"), reason="ffmpeg not installed")


def _clip(path: Path, faststart: bool) -> None:
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=320x568:r=60:d=2",
                    "-f", "lavfi", "-i", "sine=d=2", "-c:v", "libx264", "-pix_fmt", "yuv420p",
                    "-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709", "-c:a", "aac",
                    "-shortest", "-movflags", "+faststart" if faststart else "-faststart", str(path)], check=True)


def _probe(path: Path) -> str:
    return subprocess.run(["ffprobe", "-v", "error", "-show_entries",
                           "format=duration:stream=avg_frame_rate,duration,color_primaries", "-of", "compact", str(path)],
                          capture_output=True, text=True, check=True).stdout


def _md5(path: Path) -> str:
    return subprocess.run(["ffmpeg", "-v", "error", "-i", str(path), "-f", "md5", "-"],
                          capture_output=True, text=True, check=True).stdout


@pytest.mark.parametrize("faststart", [True, False])
@pytest.mark.parametrize("hide_btrt", [False, True])  # True forces the insert path
def test_patch_keeps_timing_and_frames(tmp_path, faststart, hide_btrt):
    src, out = tmp_path / "src.mp4", tmp_path / "out.mp4"
    _clip(src, faststart)
    data = bytearray(src.read_bytes())
    if hide_btrt and (i := data.find(b"btrt")) > 0:
        data[i:i + 4] = b"skip"
    out.write_bytes(data)

    res = patch_mp4_for_tiktok(out, target_fps=60.0)

    assert res["ok"], res
    assert _probe(out) == _probe(src)  # same fps, duration and colour tags
    assert _md5(out) == _md5(src)  # every decoded frame and audio sample identical
    blob = out.read_bytes()
    assert b"btrt" in blob
    assert (blob.find(b"moov") < blob.find(b"mdat")) == faststart
