import struct, sys
def boxes(d, s, e, path=""):
    out = []
    while s + 8 <= e:
        sz, t = struct.unpack(">I4s", d[s:s+8]); t = t.decode("latin1")
        if sz < 8: break
        out.append((path + "/" + t, s, sz))
        if t in ("moov", "trak", "mdia", "minf", "stbl", "edts"):
            out += boxes(d, s + 8, s + sz, path + "/" + t)
        s += sz
    return out
for f in sys.argv[1:]:
    d = open(f, "rb").read(); info = []
    for p, s, sz in boxes(d, 0, len(d)):
        if p.endswith("mvhd") or p.endswith("mdhd"):
            v = d[s+8]; o = s + 12 + (16 if v else 8)
            ts, dur = (struct.unpack(">IQ", d[o:o+12]) if v else struct.unpack(">II", d[o:o+8]))
            info.append(f"{p.split('/')[-3] if 'trak' in p else ''}{p[-4:]} ts={ts} dur={dur} ({dur/ts:.3f}s)")
        if p.endswith("elst"):
            n = struct.unpack(">I", d[s+12:s+16])[0]; v = d[s+8]
            segs = [struct.unpack(">IiI", d[s+16+12*i:s+28+12*i])[:2] for i in range(n)] if not v else "v1"
            info.append(f"elst {segs}")
        if p.endswith("/stts"):
            n = struct.unpack(">I", d[s+12:s+16])[0]; first = struct.unpack(">II", d[s+16:s+24])
            info.append(f"stts entries={n} first(count,delta)={first}")
    top = [p for p, s, sz in boxes(d, 0, len(d)) if p.count("/") == 1]
    print(f.split("/")[-1], "| top:", " ".join(t[1:] for t in top)); [print("   ", i) for i in info]
