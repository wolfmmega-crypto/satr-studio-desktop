/**
 * Browser-side MP4 container enhancement.
 * Engines: safe (mvhd only), max (mvhd+mdhd+free), obx (OBX Stealth), auto (smart pick).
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

  function countTraks(buf, moovStart, moovEnd) {
    var n = 0, pos = moovStart + HEADER;
    while (pos < moovEnd) {
      var size = readU32(buf, pos);
      if (size < HEADER) break;
      if (ascii(buf, pos + 4, 4) === "trak") n++;
      pos += size;
    }
    return n;
  }

  function adjustMvhd(buf, moov, moovEnd, targetFps, notes) {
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
  }

  function adjustMdhd(buf, moov, moovEnd, targetFps, notes) {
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
  }

  function appendFree(buf, notes) {
    var free = new Uint8Array(FREE_SIZE);
    writeU32(free, 0, FREE_SIZE);
    free[4] = 0x66; free[5] = 0x72; free[6] = 0x65; free[7] = 0x65;
    var out = new Uint8Array(buf.length + FREE_SIZE);
    out.set(buf, 0);
    out.set(free, buf.length);
    notes.push("free atom appended (" + (FREE_SIZE / 1024) + " KB)");
    return out;
  }

  function buildSilentTrak(trackId) {
    var timescale = 44100, durTicks = 8820; // 200ms
    var aacConfig = new Uint8Array([0x11, 0x90]);
    var esdsPayload = new Uint8Array([
      0,0,0,0, 0x03,0x19,0x00,0x01,0x00,0x04,0x11,0x40,0x15,0x00,0x00,0x00,
      0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x00,0x05,0x02, 0x11,0x90, 0x06,0x01,0x02
    ]);
    var silentFrame = new Uint8Array([0x21, 0x10, 0x04, 0x60, 0x8C, 0x1C]);

    function packU32(v) { var b = new Uint8Array(4); writeU32(b, 0, v); return b; }
    function box(name, parts) {
      var total = 8;
      for (var i = 0; i < parts.length; i++) total += parts[i].length;
      var b = new Uint8Array(total);
      writeU32(b, 0, total);
      b[4] = name.charCodeAt(0); b[5] = name.charCodeAt(1);
      b[6] = name.charCodeAt(2); b[7] = name.charCodeAt(3);
      var off = 8;
      for (var j = 0; j < parts.length; j++) { b.set(parts[j], off); off += parts[j].length; }
      return b;
    }

    var esds = box("esds", [esdsPayload]);
    var mp4aBody = new Uint8Array(28);
    mp4aBody[7] = 1; // data ref index
    mp4aBody[16] = 0; mp4aBody[17] = 1; // channels=1
    mp4aBody[18] = 0; mp4aBody[19] = 16; // sample size=16
    writeU32(mp4aBody, 24, timescale); // sample rate (upper 16 bits fixed point)
    mp4aBody[24] = (timescale >>> 8) & 0xff; mp4aBody[25] = timescale & 0xff;
    mp4aBody[26] = 0; mp4aBody[27] = 0;
    var mp4a = box("mp4a", [mp4aBody, esds]);

    var stsdBody = new Uint8Array(8); stsdBody[7] = 1; // entry_count=1
    var stsd = box("stsd", [stsdBody, mp4a]);

    var sttsBody = new Uint8Array(16);
    writeU32(sttsBody, 4, 1); writeU32(sttsBody, 8, 1); writeU32(sttsBody, 12, durTicks);
    var stts = box("stts", [new Uint8Array(4), sttsBody]);

    var stscBody = new Uint8Array(16);
    writeU32(stscBody, 4, 1); writeU32(stscBody, 8, 1); writeU32(stscBody, 12, 1);
    stscBody[15] = 1;
    var stsc = box("stsc", [new Uint8Array(4), stscBody]);

    var stszBody = new Uint8Array(12);
    writeU32(stszBody, 8, 1); // sample count
    var stszEntry = packU32(silentFrame.length);
    var stsz = box("stsz", [new Uint8Array(4), stszBody, stszEntry]);

    var stcoBody = new Uint8Array(8);
    writeU32(stcoBody, 4, 1);
    var stcoOffset = packU32(0); // patched later
    var stco = box("stco", [new Uint8Array(4), stcoBody, stcoOffset]);

    var stbl = box("stbl", [stsd, stts, stsc, stsz, stco]);
    var drefEntry = box("url ", [new Uint8Array([0,0,0,1])]);
    var dref = box("dref", [new Uint8Array(4), packU32(1), drefEntry]);
    var dinf = box("dinf", [dref]);
    var smhd = box("smhd", [new Uint8Array(8)]);
    var minf = box("minf", [smhd, dinf, stbl]);

    var hdlrBody = new Uint8Array(21);
    hdlrBody[8] = 0x73; hdlrBody[9] = 0x6F; hdlrBody[10] = 0x75; hdlrBody[11] = 0x6E; // "soun"
    var hdlr = box("hdlr", [new Uint8Array(4), hdlrBody]);

    var mdhdBody = new Uint8Array(24);
    writeU32(mdhdBody, 8, timescale); writeU32(mdhdBody, 12, durTicks);
    mdhdBody[16] = 0x55; mdhdBody[17] = 0xC4;
    var mdhd = box("mdhd", [new Uint8Array(4), mdhdBody]);

    var mdia = box("mdia", [mdhd, hdlr, minf]);

    var tkhdBody = new Uint8Array(84);
    tkhdBody[3] = 3; // flags
    writeU32(tkhdBody, 8, trackId);
    writeU32(tkhdBody, 16, Math.round(durTicks * 1000 / timescale));
    tkhdBody[32] = 0x01; tkhdBody[33] = 0x00; // volume 1.0
    // identity matrix
    writeU32(tkhdBody, 36, 0x00010000);
    writeU32(tkhdBody, 48, 0x00010000);
    writeU32(tkhdBody, 60, 0x40000000);
    var tkhd = box("tkhd", [new Uint8Array(4), tkhdBody]);

    var trak = box("trak", [tkhd, mdia]);
    return { trak: trak, silentFrame: silentFrame };
  }

  function obxStealth(data, targetFps) {
    var buf = new Uint8Array(data);
    var notes = [];

    var moov = findBox(buf, "moov", 0, buf.length);
    if (moov < 0) return { ok: false, data: data, notes: notes, error: "moov atom not found" };
    var moovSize = readU32(buf, moov);
    var moovEnd = moov + moovSize;

    // copy moov for rebuilding
    var moovCopy = new Uint8Array(buf.slice(moov, moovEnd));
    adjustMvhd(moovCopy, 0, moovSize, targetFps, notes);
    adjustMdhd(moovCopy, 0, moovSize, targetFps, notes);

    // convert original moov to free in main buffer
    buf[moov + 4] = 0x66; buf[moov + 5] = 0x72; buf[moov + 6] = 0x65; buf[moov + 7] = 0x65;
    notes.push("original moov (" + moovSize + " bytes) converted to free atom");

    var numTraks = countTraks(moovCopy, 0, moovSize);
    var st = buildSilentTrak(numTraks + 1);
    notes.push("silent tail track added (200ms AAC)");

    // rebuild new moov from adjusted copy children + silent trak
    var children = [];
    var cPos = HEADER;
    while (cPos < moovSize) {
      var cSize = readU32(moovCopy, cPos);
      if (cSize < HEADER) break;
      children.push(moovCopy.slice(cPos, cPos + cSize));
      cPos += cSize;
    }
    children.push(st.trak);
    var bodyLen = 0;
    for (var ci = 0; ci < children.length; ci++) bodyLen += children[ci].length;
    var newMoov = new Uint8Array(bodyLen + HEADER);
    writeU32(newMoov, 0, bodyLen + HEADER);
    newMoov[4] = 0x6D; newMoov[5] = 0x6F; newMoov[6] = 0x6F; newMoov[7] = 0x76;
    var wOff = HEADER;
    for (var cj = 0; cj < children.length; cj++) {
      newMoov.set(children[cj], wOff); wOff += children[cj].length;
    }

    // build silent mdat
    var silentMdat = new Uint8Array(st.silentFrame.length + HEADER);
    writeU32(silentMdat, 0, st.silentFrame.length + HEADER);
    silentMdat[4] = 0x6D; silentMdat[5] = 0x64; silentMdat[6] = 0x61; silentMdat[7] = 0x74;
    silentMdat.set(st.silentFrame, HEADER);

    // patch stco in silent trak
    var mdatDataOff = buf.length + newMoov.length + HEADER;
    // find last trak in newMoov and its stco
    var lastTrak = -1, sp = HEADER;
    while (sp < newMoov.length) {
      var ss = readU32(newMoov, sp);
      if (ss < HEADER) break;
      if (ascii(newMoov, sp + 4, 4) === "trak") lastTrak = sp;
      sp += ss;
    }
    if (lastTrak >= 0) {
      var ltSize = readU32(newMoov, lastTrak);
      var stco = findBox(newMoov, "stco", lastTrak, lastTrak + ltSize);
      if (stco >= 0) writeU32(newMoov, stco + 16, mdatDataOff);
    }

    // free padding
    var free = new Uint8Array(FREE_SIZE);
    writeU32(free, 0, FREE_SIZE);
    free[4] = 0x66; free[5] = 0x72; free[6] = 0x65; free[7] = 0x65;

    var out = new Uint8Array(buf.length + newMoov.length + silentMdat.length + FREE_SIZE);
    out.set(buf, 0);
    out.set(newMoov, buf.length);
    out.set(silentMdat, buf.length + newMoov.length);
    out.set(free, buf.length + newMoov.length + silentMdat.length);
    notes.push("new moov + silent mdat + free (" + (FREE_SIZE / 1024) + " KB) appended");

    return { ok: true, data: out, notes: notes };
  }

  /**
   * @param {Uint8Array} data
   * @param {number}     [targetFps=60]
   * @param {string}     [mode="auto"] — "auto", "obx", "max", "safe"
   * @returns {{ ok: boolean, data: Uint8Array, notes: string[], error?: string }}
   */
  function enhance(data, targetFps, mode) {
    if (targetFps === undefined) targetFps = 60;
    if (!mode) mode = "auto";

    if (mode === "auto") mode = "obx";
    if (mode === "obx") return obxStealth(data, targetFps);

    var buf = new Uint8Array(data);
    var notes = [];

    var moov = findBox(buf, "moov", 0, buf.length);
    if (moov < 0) return { ok: false, data: data, notes: notes, error: "moov atom not found" };
    var moovEnd = moov + readU32(buf, moov);

    adjustMvhd(buf, moov, moovEnd, targetFps, notes);

    if (mode === "max") {
      adjustMdhd(buf, moov, moovEnd, targetFps, notes);
    } else {
      notes.push("safe mode: mvhd only");
    }

    if (mode !== "max") {
      return { ok: true, data: buf, notes: notes };
    }

    return { ok: true, data: appendFree(buf, notes), notes: notes };
  }

  return enhance;
})();
