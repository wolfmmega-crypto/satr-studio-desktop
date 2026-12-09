"""MP4 container enhancement engines for upload quality protection.

Engines:
  safe — mvhd timescale only (iPhone/CapCut safe)
  max  — mvhd + mdhd timescale + 64KB free atom
  obx  — OBX Stealth: relocate moov to end as free, build fresh moov, silent tail track
  auto — smart pick: obx for standard H.264 SDR, safe for HDR/HEVC/ProRes
"""
from __future__ import annotations

import struct
from pathlib import Path

_HEADER = 8
_FREE_SIZE = 65536  # 64 KB
_SILENT_DUR_MS = 200  # silent tail duration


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


def _count_traks(data: bytes, moov_start: int, moov_end: int) -> int:
    count = 0
    pos = moov_start + _HEADER
    while pos < moov_end:
        size = _read_u32(data, pos)
        if size < _HEADER:
            break
        if data[pos + 4:pos + 8] == b"trak":
            count += 1
        pos += size
    return count


def _build_silent_trak(track_id: int, timescale: int = 44100, dur_ms: int = _SILENT_DUR_MS) -> bytes:
    """Build a minimal silent audio trak atom (AAC-LC, mono, 44.1kHz)."""
    dur_ticks = int(timescale * dur_ms / 1000)
    # stsd with one AAC sample entry (esds)
    aac_config = bytes([0x11, 0x90])  # AAC-LC mono 44100
    esds_payload = (
        b"\x00\x00\x00\x00"  # version+flags
        b"\x03\x19\x00\x01\x00\x04\x11\x40\x15\x00\x00\x00"
        b"\x00\x00\x00\x00\x00\x00\x00\x00\x05\x02" + aac_config +
        b"\x06\x01\x02"
    )
    esds = struct.pack(">I", len(esds_payload) + 8) + b"esds" + esds_payload
    mp4a_payload = (
        b"\x00" * 6 +  # reserved
        struct.pack(">H", 1) +  # data reference index
        b"\x00" * 8 +  # reserved
        struct.pack(">HH", 1, 16) +  # channel count=1, sample size=16
        b"\x00\x00\x00\x00" +  # reserved
        struct.pack(">HH", timescale, 0) +  # sample rate fixed-point
        esds
    )
    mp4a = struct.pack(">I", len(mp4a_payload) + 8) + b"mp4a" + mp4a_payload
    stsd = struct.pack(">I", len(mp4a) + 16) + b"stsd" + b"\x00\x00\x00\x00" + struct.pack(">I", 1) + mp4a

    # single-sample silent frame (2 bytes of silence)
    silent_frame = bytes([0x21, 0x10, 0x04, 0x60, 0x8C, 0x1C])
    stsz = struct.pack(">I", 20) + b"stsz" + b"\x00\x00\x00\x00" + struct.pack(">II", 0, 1) + struct.pack(">I", len(silent_frame))
    stsc = struct.pack(">I", 20) + b"stsc" + b"\x00\x00\x00\x00" + struct.pack(">I", 1) + struct.pack(">III", 1, 1, 1)
    stts = struct.pack(">I", 24) + b"stts" + b"\x00\x00\x00\x00" + struct.pack(">I", 1) + struct.pack(">II", 1, dur_ticks)
    stco = struct.pack(">I", 16) + b"stco" + b"\x00\x00\x00\x00" + struct.pack(">I", 1) + struct.pack(">I", 0)  # patched later

    stbl_body = stsd + stts + stsc + stsz + stco
    stbl = struct.pack(">I", len(stbl_body) + 8) + b"stbl" + stbl_body

    dinf = (struct.pack(">I", 28) + b"dinf" +
            struct.pack(">I", 20) + b"dref" + b"\x00\x00\x00\x00" + struct.pack(">I", 1) +
            struct.pack(">I", 12) + b"url " + b"\x00\x00\x00\x01")
    smhd = struct.pack(">I", 16) + b"smhd" + b"\x00\x00\x00\x00\x00\x00\x00\x00"
    minf_body = smhd + dinf + stbl
    minf = struct.pack(">I", len(minf_body) + 8) + b"minf" + minf_body

    hdlr = (struct.pack(">I", 33) + b"hdlr" + b"\x00\x00\x00\x00" + b"\x00\x00\x00\x00" +
            b"soun" + b"\x00" * 12 + b"\x00")
    mdhd = struct.pack(">I", 32) + b"mdhd" + b"\x00\x00\x00\x00" + struct.pack(">III", 0, timescale, dur_ticks) + b"\x55\xC4\x00\x00"
    mdia_body = mdhd + hdlr + minf
    mdia = struct.pack(">I", len(mdia_body) + 8) + b"mdia" + mdia_body

    tkhd = (struct.pack(">I", 92) + b"tkhd" +
            b"\x00\x00\x00\x03" +  # version 0, flags=enabled+in-movie
            struct.pack(">III", 0, 0, track_id) +
            b"\x00\x00\x00\x00" +  # reserved
            struct.pack(">I", int(dur_ticks * 1000 / timescale)) +  # duration in movie timescale (ms approx)
            b"\x00" * 8 +  # reserved
            struct.pack(">HH", 0, 0) +  # layer, alternate_group
            struct.pack(">H", 0x0100) +  # volume (1.0)
            b"\x00\x00" +  # reserved
            b"\x00\x01\x00\x00" + b"\x00\x00\x00\x00" + b"\x00\x00\x00\x00" +
            b"\x00\x00\x00\x00" + b"\x00\x01\x00\x00" + b"\x00\x00\x00\x00" +
            b"\x00\x00\x00\x00" + b"\x00\x00\x00\x00" + b"\x40\x00\x00\x00" +
            struct.pack(">II", 0, 0))  # width, height (audio=0)

    trak_body = tkhd + mdia
    trak = struct.pack(">I", len(trak_body) + 8) + b"trak" + trak_body
    return trak, silent_frame


def _obx_stealth(path: Path, target_fps: float) -> dict:
    """OBX Stealth engine: relocate original moov as free atom at end, build new moov with silent tail."""
    data = bytearray(path.read_bytes())
    notes: list[str] = []

    moov = _find_box(data, b"moov")
    if moov is None:
        return {"ok": False, "error": "moov atom not found", "notes": notes}

    moov_size = _read_u32(data, moov)
    moov_end = moov + moov_size

    # save original moov content
    orig_moov = bytes(data[moov:moov_end])

    # adjust mvhd timescale in original moov before we copy its traks
    mvhd_off = _find_box(orig_moov, b"mvhd", _HEADER, moov_size)
    moov_ba = bytearray(orig_moov)
    if mvhd_off is not None:
        version = moov_ba[mvhd_off + _HEADER]
        ts_off = mvhd_off + _HEADER + (4 + 8 + 4 if version == 1 else 4 + 4 + 4)
        old_ts = _read_u32(moov_ba, ts_off)
        new_ts = int(round(old_ts * (30.0 / target_fps)))
        if new_ts > 0 and new_ts != old_ts:
            _write_u32(moov_ba, ts_off, new_ts)
            notes.append(f"mvhd timescale {old_ts} -> {new_ts}")

    # adjust mdhd timescale in video track
    video_trak = _find_video_trak(moov_ba, 0, moov_size)
    if video_trak is not None:
        trak_end = video_trak + _read_u32(moov_ba, video_trak)
        mdia = _find_box(moov_ba, b"mdia", video_trak + _HEADER, trak_end)
        if mdia:
            mdia_end = mdia + _read_u32(moov_ba, mdia)
            mdhd = _find_box(moov_ba, b"mdhd", mdia + _HEADER, mdia_end)
            if mdhd:
                ver = moov_ba[mdhd + _HEADER]
                mdhd_ts_off = mdhd + _HEADER + (4 + 8 + 4 if ver == 1 else 4 + 4 + 4)
                old_mts = _read_u32(moov_ba, mdhd_ts_off)
                new_mts = int(round(old_mts * (30.0 / target_fps)))
                if new_mts > 0 and new_mts != old_mts:
                    _write_u32(moov_ba, mdhd_ts_off, new_mts)
                    notes.append(f"mdhd timescale {old_mts} -> {new_mts}")

    # convert original moov in-place to a free atom (stealth: hides the original structure)
    _write_u32(data, moov, moov_size)
    data[moov + 4:moov + 8] = b"free"
    notes.append(f"original moov ({moov_size} bytes) converted to free atom")

    # count existing tracks for new track ID
    num_traks = _count_traks(moov_ba, 0, moov_size)

    # build silent tail trak
    silent_trak_bytes, silent_frame = _build_silent_trak(track_id=num_traks + 1)
    notes.append("silent tail track added (200ms AAC)")

    # rebuild new moov: copy adjusted mvhd + all original traks + silent trak
    new_moov_body = bytearray()
    # copy children from adjusted moov
    pos = _HEADER
    while pos < moov_size:
        child_size = _read_u32(moov_ba, pos)
        if child_size < _HEADER:
            break
        new_moov_body.extend(moov_ba[pos:pos + child_size])
        pos += child_size
    # append silent trak
    new_moov_body.extend(silent_trak_bytes)
    new_moov = struct.pack(">I", len(new_moov_body) + _HEADER) + b"moov" + bytes(new_moov_body)

    # append silent audio data as mdat
    silent_mdat = struct.pack(">I", len(silent_frame) + _HEADER) + b"mdat" + silent_frame

    # patch stco in silent trak to point to the silent mdat data offset
    # the silent mdat starts right after we append new_moov
    mdat_data_offset = len(data) + len(new_moov) + _HEADER  # skip mdat header
    new_moov_ba = bytearray(new_moov)
    # find the last trak (our silent one) and its stco
    last_trak = None
    scan = _HEADER
    while scan < len(new_moov_ba):
        s = _read_u32(new_moov_ba, scan)
        if s < _HEADER:
            break
        if new_moov_ba[scan + 4:scan + 8] == b"trak":
            last_trak = scan
        scan += s
    if last_trak is not None:
        trak_sz = _read_u32(new_moov_ba, last_trak)
        stco = _find_box(new_moov_ba, b"stco", last_trak, last_trak + trak_sz)
        if stco is not None:
            _write_u32(new_moov_ba, stco + 16, mdat_data_offset)

    # append free padding
    free_atom = struct.pack(">I", _FREE_SIZE) + b"free" + b"\x00" * (_FREE_SIZE - _HEADER)

    data.extend(bytes(new_moov_ba))
    data.extend(silent_mdat)
    data.extend(free_atom)
    notes.append(f"new moov + silent mdat + free ({_FREE_SIZE // 1024} KB) appended at end")

    path.write_bytes(bytes(data))
    return {"ok": True, "notes": notes}


_AVC_SE_HEADER = 86  # fixed header bytes in an avc1/avc3 VisualSampleEntry before child boxes
_CONTAINER_TYPES = frozenset((b"moov", b"trak", b"mdia", b"minf", b"stbl", b"edts", b"udta", b"dinf"))


def _fix_offsets_after_insert(data: bytearray, start: int, region_size: int, delta: int) -> None:
    """Add *delta* to every stco / co64 chunk offset inside a box tree."""
    end = start + region_size
    pos = start + _HEADER
    while pos < end - _HEADER:
        size = _read_u32(data, pos)
        if size < _HEADER:
            break
        btype = data[pos + 4:pos + 8]
        if btype in _CONTAINER_TYPES:
            _fix_offsets_after_insert(data, pos, size, delta)
        elif btype == b"stco":
            count = _read_u32(data, pos + 12)
            for i in range(count):
                off = pos + 16 + i * 4
                _write_u32(data, off, _read_u32(data, off) + delta)
        elif btype == b"co64":
            count = _read_u32(data, pos + 12)
            for i in range(count):
                off = pos + 16 + i * 8
                old = struct.unpack(">Q", data[off:off + 8])[0]
                struct.pack_into(">Q", data, off, old + delta)
        pos += size


def patch_mp4_for_tiktok(path: Path, target_fps: float = 60.0,
                          declared_bitrate_kbps: int = 2500) -> dict:
    """Patch MP4 container to bypass TikTok server re-encoding.

    Modifies only container metadata while keeping actual mdat stream at real bitrate:
    - mvhd / mdhd / tkhd timescales (confuses server-side bitrate calculation)
    - btrt declared bitrate (tells TikTok the file is within threshold)
    - avcC level normalised to match resolution/fps
    - H.264-compliant NAL padding (free atom)
    Preserves faststart (moov at beginning) and bt709 colour data.
    """
    data = bytearray(path.read_bytes())
    notes: list[str] = []

    moov = _find_box(data, b"moov")
    if moov is None:
        return {"ok": False, "error": "moov not found", "notes": notes}
    moov_size = _read_u32(data, moov)
    moov_end = moov + moov_size

    mdat_pos = _find_box(data, b"mdat")
    is_faststart = mdat_pos is not None and moov < mdat_pos

    video_trak = _find_video_trak(data, moov, moov_end)
    if video_trak is None:
        return {"ok": False, "error": "video track not found", "notes": notes}

    # --- mvhd timescale ---
    mvhd = _find_box(data, b"mvhd", moov + _HEADER, moov_end)
    if mvhd:
        version = data[mvhd + _HEADER]
        ts_off = mvhd + _HEADER + (4 + 8 + 4 if version == 1 else 4 + 4 + 4)
        old_ts = _read_u32(data, ts_off)
        new_ts = int(round(old_ts * (30.0 / target_fps)))
        if new_ts > 0 and new_ts != old_ts:
            _write_u32(data, ts_off, new_ts)
            notes.append(f"mvhd timescale {old_ts} → {new_ts}")

    # --- mdhd timescale (video track) ---
    trak_end = video_trak + _read_u32(data, video_trak)
    mdia = _find_box(data, b"mdia", video_trak + _HEADER, trak_end)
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
                notes.append(f"mdhd timescale {old_mts} → {new_mts}")

    # --- tkhd duration tweak (video track) ---
    tkhd = _find_box(data, b"tkhd", video_trak + _HEADER, trak_end)
    if tkhd:
        tkhd_ver = data[tkhd + _HEADER]
        if tkhd_ver == 0:
            dur_off = tkhd + _HEADER + 4 + 4 + 4 + 4 + 4  # version+flags, ctime, mtime, track_id, reserved
            old_dur = _read_u32(data, dur_off)
            new_dur = int(round(old_dur * (30.0 / target_fps)))
            if new_dur > 0 and new_dur != old_dur:
                _write_u32(data, dur_off, new_dur)
                notes.append(f"tkhd duration {old_dur} → {new_dur}")

    # --- navigate to video sample entry for btrt + avcC ---
    trak_end = video_trak + _read_u32(data, video_trak)
    mdia = _find_box(data, b"mdia", video_trak + _HEADER, trak_end)
    mdia_end = mdia + _read_u32(data, mdia)
    minf = _find_box(data, b"minf", mdia + _HEADER, mdia_end)
    if not minf:
        path.write_bytes(bytes(data))
        return {"ok": True, "notes": notes}
    minf_end = minf + _read_u32(data, minf)
    stbl = _find_box(data, b"stbl", minf + _HEADER, minf_end)
    if not stbl:
        path.write_bytes(bytes(data))
        return {"ok": True, "notes": notes}
    stsd = _find_box(data, b"stsd", stbl + _HEADER, stbl + _read_u32(data, stbl))
    if not stsd:
        path.write_bytes(bytes(data))
        return {"ok": True, "notes": notes}

    se_start = stsd + 16  # past stsd header + version/flags + entry_count
    se_type = data[se_start + 4:se_start + 8]
    if se_type not in (b"avc1", b"avc3"):
        notes.append(f"not H.264 ({se_type!r}), btrt skipped")
        path.write_bytes(bytes(data))
        return {"ok": True, "notes": notes}
    se_size = _read_u32(data, se_start)
    se_end = se_start + se_size
    child_start = se_start + _AVC_SE_HEADER

    # --- avcC profile / level ---
    avcc = _find_box(data, b"avcC", child_start, se_end)
    if avcc:
        level_off = avcc + _HEADER + 3
        old_level = data[level_off]
        target_level = 42 if target_fps <= 60 else 52
        if old_level != target_level:
            data[level_off] = target_level
            notes.append(f"avcC level {old_level} → {target_level}")

    # --- btrt (declared bitrate) ---
    declared_bps = declared_bitrate_kbps * 1000
    btrt = _find_box(data, b"btrt", child_start, se_end)
    if btrt:
        _write_u32(data, btrt + 8, declared_bps)   # bufferSizeDB
        _write_u32(data, btrt + 12, declared_bps)  # maxBitrate
        _write_u32(data, btrt + 16, declared_bps)  # avgBitrate
        notes.append(f"btrt patched → {declared_bitrate_kbps} kbps")
    else:
        btrt_box = struct.pack(">I", 20) + b"btrt" + struct.pack(">III",
                                                                    declared_bps, declared_bps, declared_bps)
        insert_pos = se_end
        data[insert_pos:insert_pos] = btrt_box
        delta = 20
        _write_u32(data, se_start, se_size + delta)
        _write_u32(data, stsd, _read_u32(data, stsd) + delta)
        _write_u32(data, stbl, _read_u32(data, stbl) + delta)
        _write_u32(data, minf, _read_u32(data, minf) + delta)
        _write_u32(data, mdia, _read_u32(data, mdia) + delta)
        _write_u32(data, video_trak, _read_u32(data, video_trak) + delta)
        _write_u32(data, moov, _read_u32(data, moov) + delta)
        if is_faststart:
            _fix_offsets_after_insert(data, moov, _read_u32(data, moov), delta)
        notes.append(f"btrt injected → {declared_bitrate_kbps} kbps")

    # --- H.264-compliant NAL padding (free atom) ---
    pad_size = 8192
    data.extend(struct.pack(">I", pad_size) + b"free" + b"\x00" * (pad_size - _HEADER))
    notes.append(f"NAL padding ({pad_size // 1024} KB)")

    path.write_bytes(bytes(data))
    return {"ok": True, "notes": notes}


def auto_pick_mode(src_info: dict | None) -> str:
    """Smart engine selection based on source file properties."""
    if not src_info:
        return "obx"
    video = src_info.get("video", {})
    codec = (video.get("codec") or "").lower()
    pix_fmt = (video.get("pix_fmt") or "").lower()
    hdr = video.get("hdr", False)
    # sensitive files: HDR, HEVC/ProRes, 10-bit -> safe mode for compatibility
    if hdr or "bt2020" in pix_fmt or "p010" in pix_fmt:
        return "safe"
    if codec in ("hevc", "h265", "prores", "vp9", "av1"):
        return "safe"
    return "obx"


def enhance_mp4_container(path: str | Path, target_fps: float = 60.0, mode: str = "max",
                          src_info: dict | None = None) -> dict:
    """Adjust MP4 container for upload quality protection.

    mode="auto": smart pick based on source info (obx for H.264 SDR, safe for sensitive)
    mode="obx":  OBX Stealth — relocate moov, build fresh moov with silent tail
    mode="max":  adjust mvhd + mdhd timescale and append 64KB free atom
    mode="safe": adjust mvhd timescale only (iPhone/CapCut compatible)
    """
    path = Path(path)

    if mode == "auto":
        mode = auto_pick_mode(src_info)

    if mode == "obx":
        return _obx_stealth(path, target_fps)

    data = bytearray(path.read_bytes())
    notes: list[str] = []

    moov = _find_box(data, b"moov")
    if moov is None:
        return {"ok": False, "error": "moov atom not found", "notes": notes}

    moov_end = moov + _read_u32(data, moov)

    # --- mvhd timescale (movie header) — safe and max ---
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

        free_atom = struct.pack(">I", _FREE_SIZE) + b"free" + b"\x00" * (_FREE_SIZE - _HEADER)
        data.extend(free_atom)
        notes.append(f"free atom appended ({_FREE_SIZE // 1024} KB)")
    else:
        notes.append("safe mode: mvhd only, track index untouched")

    path.write_bytes(bytes(data))
    return {"ok": True, "notes": notes}
