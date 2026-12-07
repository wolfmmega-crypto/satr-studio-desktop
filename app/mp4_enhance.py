"""Optional MP4 container enhancement: adjusts mvhd/mdhd timescale and appends a 64KB free atom."""
from __future__ import annotations

import struct
from pathlib import Path

# ISO 14496-12 box header: 4 bytes size + 4 bytes type
_HEADER = 8
_FREE_SIZE = 65536  # 64 KB


def _read_u32(data: bytes, off: int) -> int:
    return struct.unpack(">I", data[off:off + 4])[0]


def _write_u32(data: bytearray, off: int, val: int) -> None:
    struct.pack_into(">I", data, off, val)


def _find_box(data: bytes, name: bytes, start: int = 0, end: int | None = None) -> int | None:
    end = end or len(data)
    pos = start
    while pos < end - _HEADER:
        size = _read_u32(data, pos)
        if size < _HEADER:
            break
        if data[pos + 4:pos + 8] == name:
            return pos
        pos += size
    return None


def _find_video_trak(data: bytes, moov_start: int, moov_end: int) -> int | None:
    pos = moov_start + _HEADER
    while pos < moov_end:
        size = _read_u32(data, pos)
        if size < _HEADER:
            break
        if data[pos + 4:pos + 8] == b"trak":
            trak_end = pos + size
            mdia = _find_box(data, b"mdia", pos + _HEADER, trak_end)
            if mdia:
                mdia_end = mdia + _read_u32(data, mdia)
                hdlr = _find_box(data, b"hdlr", mdia + _HEADER, mdia_end)
                if hdlr and data[hdlr + 16:hdlr + 20] == b"vide":
                    return pos
        pos += size
    return None


def enhance_mp4_container(path: str | Path, target_fps: float = 60.0, mode: str = "max") -> dict:
    """Adjust MP4 container for upload quality protection.

    mode="max": adjust mvhd + mdhd timescale and append 64KB free atom.
    mode="safe": adjust mvhd timescale only (no track-level changes) for
                 maximum compatibility with iPhone/CapCut exports.

    Returns a dict with what changed (for notes display).
    """
    path = Path(path)
    data = bytearray(path.read_bytes())
    notes: list[str] = []

    moov = _find_box(data, b"moov")
    if moov is None:
        return {"ok": False, "error": "moov atom not found", "notes": notes}

    moov_end = moov + _read_u32(data, moov)

    # --- mvhd timescale (movie header) — both modes ---
    mvhd = _find_box(data, b"mvhd", moov + _HEADER, moov_end)
    if mvhd:
        version = data[mvhd + _HEADER]
        ts_off = mvhd + _HEADER + (4 + 8 + 4 if version == 1 else 4 + 4 + 4)
        old_ts = _read_u32(data, ts_off)
        new_ts = int(round(old_ts * (30.0 / target_fps)))
        if new_ts > 0 and new_ts != old_ts:
            _write_u32(data, ts_off, new_ts)
            notes.append(f"mvhd timescale {old_ts} -> {new_ts}")

    if mode == "max":
        # --- mdhd timescale (video track media header) ---
        trak = _find_video_trak(data, moov, moov_end)
        if trak:
            trak_end = trak + _read_u32(data, trak)
            mdia = _find_box(data, b"mdia", trak + _HEADER, trak_end)
            if mdia:
                mdia_end = mdia + _read_u32(data, mdia)
                mdhd = _find_box(data, b"mdhd", mdia + _HEADER, mdia_end)
                if mdhd:
                    ver = data[mdhd + _HEADER]
                    mdhd_ts_off = mdhd + _HEADER + (4 + 8 + 4 if ver == 1 else 4 + 4 + 4)
                    old_mts = _read_u32(data, mdhd_ts_off)
                    new_mts = int(round(old_mts * (30.0 / target_fps)))
                    if new_mts > 0 and new_mts != old_mts:
                        _write_u32(data, mdhd_ts_off, new_mts)
                        notes.append(f"mdhd timescale {old_mts} -> {new_mts}")

        # --- append 64KB free atom for upload stability ---
        free_atom = struct.pack(">I", _FREE_SIZE) + b"free" + b"\x00" * (_FREE_SIZE - _HEADER)
        data.extend(free_atom)
        notes.append(f"free atom appended ({_FREE_SIZE // 1024} KB)")
    else:
        notes.append("safe mode: mvhd only, track index untouched")

    path.write_bytes(bytes(data))
    return {"ok": True, "notes": notes}
