"""سَطر لايت · Satr Lite: instant MP4 container finishing, no re-encode (same rules as the web's satr-lite.js).

Only the moov box is read into memory; the media boxes are copied byte for byte. Changes:
  - faststart: moov is written before mdat (stco / co64 chunk offsets rebased);
  - privacy: udta / meta boxes removed, creation / modification times in mvhd, tkhd, mdhd set to 0;
  - colour: a BT.709 "colr nclx" box added to an HD video sample entry that has none (an existing one is kept);
  - free / skip padding dropped.
Timescales, durations, sample tables, frame rate and bitrate boxes are never touched: the picture, sound and
frame timing stay exactly as recorded.
"""
from __future__ import annotations

import struct
import time
from pathlib import Path

CONTAINERS = {b"moov", b"trak", b"mdia", b"minf", b"stbl", b"edts", b"dinf", b"mvex"}
VISUAL = {b"avc1", b"avc3", b"hvc1", b"hev1", b"mp4v", b"av01", b"vp09", b"dvh1", b"dvhe"}
DROP = {b"udta", b"meta", b"free", b"skip"}
TIMED = {b"mvhd", b"tkhd", b"mdhd"}


class LiteError(ValueError):
    pass


def _parse(b: bytes | bytearray, start: int, end: int) -> list[tuple[bytes, int, int, int]]:
    """(type, start, size, header) of the child boxes in b[start:end]."""
    out, o = [], start
    while o + 8 <= end:
        size, t = struct.unpack_from(">I4s", b, o)
        hdr = 8
        if size == 1:
            size, hdr = struct.unpack_from(">Q", b, o + 8)[0], 16
        elif size == 0:
            size = end - o
        if size < hdr or o + size > end:
            raise LiteError(f"bad box {t!r}")
        out.append((t, o, size, hdr))
        o += size
    return out


def _box(t: bytes, *parts: bytes) -> bytes:
    payload = b"".join(parts)
    return struct.pack(">I4s", 8 + len(payload), t) + payload


def _rebuild(b: bytes, box: tuple, rep: dict, depth: int) -> bytes | None:
    t, s, size, hdr = box
    body = b[s + hdr:s + size]
    if t in DROP and depth > 0:
        rep["removed"].append(t.decode("latin-1"))
        return None
    if t in CONTAINERS:
        kids = [_rebuild(b, k, rep, depth + 1) for k in _parse(b, s + hdr, s + size)]
        return _box(t, *[k for k in kids if k])
    if t in TIMED:
        c = bytearray(body)
        if c[0] == 1:
            struct.pack_into(">QQ", c, 4, 0, 0)
        else:
            struct.pack_into(">II", c, 4, 0, 0)
        rep["times"] += 1
        return _box(t, bytes(c))
    if t == b"stsd":
        entries = []
        for e in _parse(b, s + hdr + 8, s + size):
            et, es, esize, ehdr = e
            if et not in VISUAL:
                entries.append(b[es:es + esize])
                continue
            fixed = b[es + ehdr:es + ehdr + 78]
            kids = _parse(b, es + ehdr + 78, es + esize)
            parts = [fixed] + [b[k[1]:k[1] + k[2]] for k in kids]
            w, h = struct.unpack_from(">HH", fixed, 24)
            if not any(k[0] == b"colr" for k in kids) and max(w, h) >= 1280:
                parts.append(_box(b"colr", b"nclx", struct.pack(">HHHB", 1, 1, 1, 0)))
                rep["colr"] = True
            rep["video"] = {"codec": et.decode("latin-1"), "width": w, "height": h}
            entries.append(_box(et, *parts))
        return _box(b"stsd", body[:8], *entries)
    return b[s:s + size]


def _offset_tables(b: bytearray, start: int, end: int):
    for t, s, size, hdr in _parse(b, start, end):
        if t in CONTAINERS:
            yield from _offset_tables(b, s + hdr, s + size)
        elif t in (b"stco", b"co64"):
            yield t, s, hdr


def _top_level(f, file_size: int) -> list[tuple[bytes, int, int, int]]:
    out, o = [], 0
    while o + 8 <= file_size:
        f.seek(o)
        h = f.read(16)
        size, t = struct.unpack_from(">I4s", h, 0)
        hdr = 8
        if not all(32 <= c < 127 for c in t):
            raise LiteError("not an MP4 / MOV file")
        if size == 1:
            size, hdr = struct.unpack_from(">Q", h, 8)[0], 16
        elif size == 0:
            size = file_size - o
        if size < hdr or o + size > file_size:
            raise LiteError(f"truncated file (box {t!r})")
        out.append((t, o, size, hdr))
        o += size
        if len(out) > 10000:
            raise LiteError("too many boxes")
    return out


def process(src: str | Path, dst: str | Path, progress=None) -> dict:
    """Write the finished container to dst. Returns a small report."""
    def step(pct: float, label: str) -> None:
        if progress:
            progress(pct, label)

    t0 = time.perf_counter()
    src, dst = Path(src), Path(dst)
    size = src.stat().st_size
    with open(src, "rb") as f:
        step(5, "قراءة الحاوية")
        top = _top_level(f, size)
        moov = next((x for x in top if x[0] == b"moov"), None)
        if not moov:
            raise LiteError("الملف بدون moov: مو MP4/MOV كامل")
        if any(x[0] == b"moof" for x in top):
            raise LiteError("ملف MP4 مجزّأ (fragmented): استخدم معالجة أخرى")
        if moov[2] > 256 * 1024 * 1024:
            raise LiteError("ترويسة moov كبيرة جداً")
        rep = {"removed": [], "times": 0, "colr": False, "video": None, "before": size}
        first_mdat = next((i for i, x in enumerate(top) if x[0] == b"mdat"), -1)
        rep["faststart"] = 0 <= first_mdat < top.index(moov)
        step(25, "قراءة الترويسات")
        f.seek(moov[1])
        mb = f.read(moov[2])
        step(50, "تعديل الذرّات")
        new_moov = bytearray(_rebuild(mb, (b"moov", 0, moov[2], moov[3]), rep, 0))

        ftyp = next((x for x in top if x[0] == b"ftyp"), None)
        rest = [x for x in top if x is not ftyp and x is not moov and x[0] not in DROP]
        rep["removed"] += [x[0].decode("latin-1") for x in top if x[0] in DROP]
        pos = (ftyp[2] if ftyp else 0) + len(new_moov)
        moved = []
        for x in rest:
            moved.append((x[1], x[2], pos))
            pos += x[2]

        def rebase(off: int) -> int:
            for start, sz, to in moved:
                if start <= off < start + sz:
                    return off - start + to
            raise LiteError("مؤشر بيانات خارج الملف")

        step(75, "ضبط مؤشرات البيانات")
        for t, s, hdr in list(_offset_tables(new_moov, 8, len(new_moov))):
            n = struct.unpack_from(">I", new_moov, s + hdr + 4)[0]
            o = s + hdr + 8
            for _ in range(n):
                if t == b"stco":
                    v = rebase(struct.unpack_from(">I", new_moov, o)[0])
                    if v > 0xFFFFFFFF:
                        raise LiteError("الملف أكبر من 4GB لهذا الوضع")
                    struct.pack_into(">I", new_moov, o, v)
                    o += 4
                else:
                    struct.pack_into(">Q", new_moov, o, rebase(struct.unpack_from(">Q", new_moov, o)[0]))
                    o += 8

        step(85, "كتابة الملف")
        part = dst.with_name(dst.name + ".part")
        with open(part, "wb") as out:
            if ftyp:
                f.seek(ftyp[1])
                out.write(f.read(ftyp[2]))
            out.write(new_moov)
            for x in rest:  # media copied in 8 MB blocks, byte for byte
                f.seek(x[1])
                left = x[2]
                while left:
                    chunk = f.read(min(left, 8 << 20))
                    if not chunk:
                        raise LiteError("انقطعت قراءة الملف")
                    out.write(chunk)
                    left -= len(chunk)
                    step(85 + 14 * (1 - left / max(1, x[2])), "كتابة الملف")
        part.replace(dst)
    rep["after"] = dst.stat().st_size
    rep["ms"] = round((time.perf_counter() - t0) * 1000)
    step(100, "تم")
    return rep
