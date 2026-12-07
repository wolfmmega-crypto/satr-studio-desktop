/**
 * Browser-side MP4 container enhancement.
 * Mirrors app/mp4_enhance.py: adjusts mvhd/mdhd timescale, appends 64 KB free atom.
 * Works on Uint8Array — no server round-trip needed.
 */
/* exported enhanceMp4Container */
// eslint-disable-next-line no-unused-vars
var enhanceMp4Container = (function () {
  "use strict";

  var HEADER = 8;
  var FREE_SIZE = 65536; // 64 KB

  function readU32(buf, off) {
    return ((buf[off] << 24) | (buf[off + 1] << 16) | (buf[off + 2] << 8) | buf[off + 3]) >>> 0;
  }

  function writeU32(buf, off, val) {
    buf[off]     = (val >>> 24) & 0xff;
    buf[off + 1] = (val >>> 16) & 0xff;
    buf[off + 2] = (val >>> 8)  & 0xff;
    buf[off + 3] =  val         & 0xff;
  }

  function ascii(buf, off, len) {
    var s = "";
    for (var i = 0; i < len; i++) s += String.fromCharCode(buf[off + i]);
    return s;
  }

  function findBox(buf, name, start, end) {
    var pos = start;
    while (pos < end - HEADER) {
      var size = readU32(buf, pos);
      if (size < HEADER) break;
      if (ascii(buf, pos + 4, 4) === name) return pos;
      pos += size;
    }
    return -1;
  }

  function findVideoTrak(buf, moovStart, moovEnd) {
    var pos = moovStart + HEADER;
    while (pos < moovEnd) {
      var size = readU32(buf, pos);
      if (size < HEADER) break;
      if (ascii(buf, pos + 4, 4) === "trak") {
        var trakEnd = pos + size;
        var mdia = findBox(buf, "mdia", pos + HEADER, trakEnd);
        if (mdia >= 0) {
          var mdiaEnd = mdia + readU32(buf, mdia);
          var hdlr = findBox(buf, "hdlr", mdia + HEADER, mdiaEnd);
          if (hdlr >= 0 && ascii(buf, hdlr + 16, 4) === "vide") return pos;
        }
      }
      pos += size;
    }
    return -1;
  }

  /**
   * @param {Uint8Array} data  — raw MP4 bytes
   * @param {number}     [targetFps=60]
   * @param {string}     [mode="max"]  — "max" (mvhd+mdhd+free) or "safe" (mvhd only)
   * @returns {{ ok: boolean, data: Uint8Array, notes: string[], error?: string }}
   */
  function enhance(data, targetFps, mode) {
    if (targetFps === undefined) targetFps = 60;
    if (!mode) mode = "max";
    var buf = new Uint8Array(data);
    var notes = [];

    var moov = findBox(buf, "moov", 0, buf.length);
    if (moov < 0) return { ok: false, data: data, notes: notes, error: "moov atom not found" };

    var moovEnd = moov + readU32(buf, moov);

    // --- mvhd timescale (both modes) ---
    var mvhd = findBox(buf, "mvhd", moov + HEADER, moovEnd);
    if (mvhd >= 0) {
      var ver = buf[mvhd + HEADER];
      var tsOff = mvhd + HEADER + (ver === 1 ? 4 + 8 + 4 : 4 + 4 + 4);
      var oldTs = readU32(buf, tsOff);
      var newTs = Math.max(1, Math.round(oldTs * (30.0 / targetFps)));
      if (newTs !== oldTs) {
        writeU32(buf, tsOff, newTs);
        notes.push("mvhd timescale " + oldTs + " -> " + newTs);
      }
    }

    if (mode === "max") {
      // --- mdhd timescale (video track) ---
      var trak = findVideoTrak(buf, moov, moovEnd);
      if (trak >= 0) {
        var trakEnd = trak + readU32(buf, trak);
        var mdia = findBox(buf, "mdia", trak + HEADER, trakEnd);
        if (mdia >= 0) {
          var mdiaEnd = mdia + readU32(buf, mdia);
          var mdhd = findBox(buf, "mdhd", mdia + HEADER, mdiaEnd);
          if (mdhd >= 0) {
            var mVer = buf[mdhd + HEADER];
            var mTsOff = mdhd + HEADER + (mVer === 1 ? 4 + 8 + 4 : 4 + 4 + 4);
            var oldMts = readU32(buf, mTsOff);
            var newMts = Math.max(1, Math.round(oldMts * (30.0 / targetFps)));
            if (newMts !== oldMts) {
              writeU32(buf, mTsOff, newMts);
              notes.push("mdhd timescale " + oldMts + " -> " + newMts);
            }
          }
        }
      }
    } else {
      notes.push("safe mode: mvhd only");
    }

    if (mode !== "max") {
      return { ok: true, data: buf, notes: notes };
    }

    // --- append 64 KB free atom ---
    var free = new Uint8Array(FREE_SIZE);
    writeU32(free, 0, FREE_SIZE);
    free[4] = 0x66; // f
    free[5] = 0x72; // r
    free[6] = 0x65; // e
    free[7] = 0x65; // e

    var out = new Uint8Array(buf.length + FREE_SIZE);
    out.set(buf, 0);
    out.set(free, buf.length);
    notes.push("free atom appended (" + (FREE_SIZE / 1024) + " KB)");

    return { ok: true, data: out, notes: notes };
  }

  return enhance;
})();
