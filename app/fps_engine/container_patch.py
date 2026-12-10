"""MP4 atom patch for TikTok uploads: rewrite the movie (mvhd) and video media (mdhd) timescales in place.

    new_timescale = int(round(orig_timescale * (30.0 / target_fps)))

Durations stored in a rewritten timescale are rescaled with the same ratio, so every header still states the
same length in seconds:
  moov/mvhd                    timescale + duration
  moov/trak/tkhd               duration (movie timescale, every track)
  moov/trak/edts/elst          segment_duration (movie timescale, every track); media_time (video track only)
  moov/trak[vide]/mdia/mdhd    timescale + duration (the video track only; audio mdhd is left untouched)

No sample data, stts or stsz entry is touched and nothing is re-encoded. Box sizes never change, so the moov is
written back over itself at the same offset. Both header versions are handled: version 0 (32-bit times and
duration) and version 1 (64-bit). A value that no longer fits its field raises PatchError before anything is
written.
"""
from __future__ import annotations

import os
import struct
from pathlib import Path

__all__ = ["PatchError", "new_timescale", "patch_file", "patch_moov"]

_U32_MAX = 0xFFFFFFFF
_U64_MAX = 0xFFFFFFFFFFFFFFFF
_CONTAINERS = {b"trak", b"mdia", b"edts"}


class PatchError(ValueError):
    pass


def new_timescale(orig: int, target_fps: float) -> int:
    if target_fps <= 0:
        raise PatchError("target_fps must be positive")
    ts = int(round(orig * (30.0 / target_fps)))
    if ts < 1:
        raise PatchError(f"timescale {orig} at {target_fps:g} fps rounds to {ts}")
    return ts


def _rescale(value: int, old_ts: int, new_ts: int) -> int:
    if value in (_U32_MAX, _U64_MAX):  # "unknown / indefinite" sentinel stays as is
        return value
    return int(round(value * new_ts / old_ts))


def _boxes(buf: bytearray | bytes, start: int, end: int):
    """Yield (type, box_start, payload_start, box_end) for the boxes directly inside [start, end)."""
    pos = start
    while pos + 8 <= end:
        size, kind = struct.unpack_from(">I4s", buf, pos)
        hdr = 8
        if size == 1:
            if pos + 16 > end:
                break
            size = struct.unpack_from(">Q", buf, pos + 8)[0]
            hdr = 16
        elif size == 0:
            size = end - pos
        if size < hdr or pos + size > end:
            raise PatchError(f"bad {kind!r} box size at {pos}")
        yield kind, pos, pos + hdr, pos + size
        pos += size


def _child(buf, start: int, end: int, kind: bytes):
    for k, b0, p0, b1 in _boxes(buf, start, end):
        if k == kind:
            return b0, p0, b1
    return None


def _time_header(buf: bytearray, p0: int) -> tuple[int, int, int, str]:
    """mvhd / mdhd payload -> (version, timescale_offset, duration_offset, duration_fmt)."""
    version = buf[p0]
    if version == 1:  # version(1) flags(3) creation(8) modification(8) timescale(4) duration(8)
        return 1, p0 + 20, p0 + 24, ">Q"
    if version == 0:  # version(1) flags(3) creation(4) modification(4) timescale(4) duration(4)
        return 0, p0 + 12, p0 + 16, ">I"
    raise PatchError(f"unsupported header version {version}")


def _put(buf: bytearray, off: int, fmt: str, value: int, what: str) -> None:
    limit = _U64_MAX if fmt == ">Q" else _U32_MAX
    if not 0 <= value <= limit:
        raise PatchError(f"{what} {value} does not fit a {'64' if fmt == '>Q' else '32'}-bit field")
    struct.pack_into(fmt, buf, off, value)


def _patch_header(buf: bytearray, p0: int, target_fps: float, what: str) -> dict:
    version, ts_off, dur_off, dur_fmt = _time_header(buf, p0)
    old_ts = struct.unpack_from(">I", buf, ts_off)[0]
    if old_ts == 0:
        raise PatchError(f"{what} timescale is 0")
    old_dur = struct.unpack_from(dur_fmt, buf, dur_off)[0]
    ts = new_timescale(old_ts, target_fps)
    dur = _rescale(old_dur, old_ts, ts)
    _put(buf, ts_off, ">I", ts, f"{what} timescale")
    _put(buf, dur_off, dur_fmt, dur, f"{what} duration")
    return {"version": version, "timescale": [old_ts, ts], "duration": [old_dur, dur]}


def _handler(buf, mdia: tuple[int, int, int]) -> bytes | None:
    h = _child(buf, mdia[1], mdia[2], b"hdlr")
    # hdlr payload: version/flags(4) pre_defined(4) handler_type(4)
    return bytes(buf[h[1] + 8:h[1] + 12]) if h and h[1] + 12 <= h[2] else None


def _patch_tkhd(buf: bytearray, trak, old_ts: int, new_ts: int) -> None:
    t = _child(buf, trak[1], trak[2], b"tkhd")
    if not t:
        return
    p0 = t[1]
    # v1: version/flags(4) creation(8) modification(8) track_id(4) reserved(4) duration(8)
    # v0: version/flags(4) creation(4) modification(4) track_id(4) reserved(4) duration(4)
    off, fmt = (p0 + 28, ">Q") if buf[p0] == 1 else (p0 + 20, ">I")
    _put(buf, off, fmt, _rescale(struct.unpack_from(fmt, buf, off)[0], old_ts, new_ts), "tkhd duration")


def _patch_elst(buf: bytearray, trak, movie: tuple[int, int], media: tuple[int, int] | None) -> None:
    e = _child(buf, trak[1], trak[2], b"edts")
    l = e and _child(buf, e[1], e[2], b"elst")
    if not l:
        return
    p0 = l[1]
    v1 = buf[p0] == 1
    n = struct.unpack_from(">I", buf, p0 + 4)[0]
    fmt, step = (">Q", 8) if v1 else (">I", 4)
    signed = ">q" if v1 else ">i"
    pos = p0 + 8
    for _ in range(n):
        if pos + 2 * step + 4 > l[2]:
            raise PatchError("elst shorter than its entry count")
        seg = struct.unpack_from(fmt, buf, pos)[0]
        _put(buf, pos, fmt, _rescale(seg, *movie), "elst segment_duration")
        if media:
            mt = struct.unpack_from(signed, buf, pos + step)[0]
            if mt >= 0:  # -1 = empty edit
                struct.pack_into(signed, buf, pos + step, int(round(mt * media[1] / media[0])))
        pos += 2 * step + 4


def patch_moov(moov: bytearray, target_fps: float = 60.0) -> dict:
    """Patch a complete moov box (header included) in place. Returns what changed."""
    kind = bytes(moov[4:8])
    if kind != b"moov":
        raise PatchError("not a moov box")
    top = next(_boxes(moov, 0, len(moov)))
    m0, m1 = top[2], top[3]

    mvhd = _child(moov, m0, m1, b"mvhd")
    if not mvhd:
        raise PatchError("moov has no mvhd")
    report = {"target_fps": target_fps, "mvhd": _patch_header(moov, mvhd[1], target_fps, "mvhd")}
    movie = tuple(report["mvhd"]["timescale"])

    video = 0
    for k, b0, p0, b1 in list(_boxes(moov, m0, m1)):
        if k != b"trak":
            continue
        trak = (b0, p0, b1)
        _patch_tkhd(moov, trak, *movie)
        mdia = _child(moov, p0, b1, b"mdia")
        media = None
        if mdia and _handler(moov, mdia) == b"vide":
            mdhd = _child(moov, mdia[1], mdia[2], b"mdhd")
            if mdhd:
                r = _patch_header(moov, mdhd[1], target_fps, "mdhd")
                report.setdefault("mdhd", []).append(r)
                media = tuple(r["timescale"])
                video += 1
        _patch_elst(moov, trak, movie, media)
    if not video:
        raise PatchError("no video track found")
    return report


def _find_moov(f, file_size: int) -> tuple[int, int]:
    pos = 0
    while pos + 8 <= file_size:
        f.seek(pos)
        hdr = f.read(16)
        size, kind = struct.unpack_from(">I4s", hdr, 0)
        if size == 1:
            size = struct.unpack_from(">Q", hdr, 8)[0]
        elif size == 0:
            size = file_size - pos
        if size < 8:
            break
        if kind == b"moov":
            return pos, size
        pos += size
    raise PatchError("no moov box")


def patch_file(path: str | Path, target_fps: float = 60.0) -> dict:
    """Patch an .mp4 / .mov in place (moov rewritten over itself, same size). Returns the change report."""
    path = Path(path)
    file_size = os.path.getsize(path)
    with open(path, "r+b") as f:
        off, size = _find_moov(f, file_size)
        if size > 256 * 1024 * 1024:
            raise PatchError("moov too large")
        f.seek(off)
        moov = bytearray(f.read(size))
        if len(moov) != size:
            raise PatchError("truncated moov")
        report = patch_moov(moov, target_fps)  # raises before any byte is written
        f.seek(off)
        f.write(moov)
        f.flush()
        os.fsync(f.fileno())
    report["moov_offset"] = off
    return report
