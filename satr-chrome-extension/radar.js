/*
 * Satr Pre-flight Quality Radar.
 * Reads the MP4 / MOV structure from the first bytes of a file (768 KB by default), plus the moov box
 * when it sits at the end, and scores how well the file matches a high quality TikTok upload.
 * Pure logic, no DOM: loaded as a content script (globalThis.SatrRadar) and by the vitest suite (module.exports).
 */
(function (root) {
  "use strict";

  const HEAD_BYTES = 768 * 1024;
  const MAX_MOOV_BYTES = 16 * 1024 * 1024;
  const CONTAINERS = new Set(["moov", "trak", "mdia", "minf", "stbl", "edts", "udta", "dinf"]);

  function fourcc(u8, o) {
    return String.fromCharCode(u8[o], u8[o + 1], u8[o + 2], u8[o + 3]);
  }
  function u32(u8, o) {
    return ((u8[o] << 24) >>> 0) + (u8[o + 1] << 16) + (u8[o + 2] << 8) + u8[o + 3];
  }
  function u16(u8, o) {
    return (u8[o] << 8) | u8[o + 1];
  }
  function u64(u8, o) {
    return u32(u8, o) * 4294967296 + u32(u8, o + 4);
  }
  function i32(u8, o) {
    const v = u32(u8, o);
    return v > 0x7fffffff ? v - 0x100000000 : v;
  }

  /** Top-level boxes found in `u8`, which starts at file offset `base`. Boxes may extend past the buffer. */
  function scanTop(u8, base, fileSize) {
    const boxes = [];
    let o = 0;
    while (o + 8 <= u8.length) {
      let size = u32(u8, o);
      const type = fourcc(u8, o + 4);
      let header = 8;
      if (size === 1) {
        if (o + 16 > u8.length) break;
        size = u64(u8, o + 8);
        header = 16;
      } else if (size === 0) {
        size = fileSize - (base + o);
      }
      if (size < header || !/^[\x20-\x7e]{4}$/.test(type)) break;
      boxes.push({ type, offset: base + o, size, header });
      o += size;
    }
    return { boxes, next: base + o };
  }

  /** Where the moov box is, even when it lies beyond the head bytes (walks the top-level sizes). */
  function locateMoov(head, fileSize) {
    const { boxes, next } = scanTop(head, 0, fileSize);
    const order = boxes.map((b) => b.type);
    const moov = boxes.find((b) => b.type === "moov");
    if (moov) return { offset: moov.offset, size: moov.size, inHead: moov.offset + moov.size <= head.length, order, next };
    return { offset: next < fileSize ? next : -1, size: 0, inHead: false, order, next };
  }

  function children(u8, start, end) {
    const out = [];
    let o = start;
    while (o + 8 <= end) {
      let size = u32(u8, o);
      const type = fourcc(u8, o + 4);
      let header = 8;
      if (size === 1) {
        size = u64(u8, o + 8);
        header = 16;
      } else if (size === 0) size = end - o;
      if (size < header || o + size > end) break;
      out.push({ type, start: o, body: o + header, end: o + size });
      o += size;
    }
    return out;
  }

  function find(u8, box, path) {
    let cur = box;
    for (const t of path) {
      cur = children(u8, cur.body, cur.end).find((c) => c.type === t);
      if (!cur) return null;
    }
    return cur;
  }

  function fullTime(u8, box) {
    const v = u8[box.body];
    const p = box.body + 4;
    return v === 1 ? { timescale: u32(u8, p + 16), duration: u64(u8, p + 20) } : { timescale: u32(u8, p + 8), duration: u32(u8, p + 12) };
  }

  const PRIMARIES = { 1: "bt709", 9: "bt2020", 12: "p3", 6: "bt601", 5: "bt470bg" };
  const TRANSFER = { 1: "bt709", 16: "pq", 18: "hlg", 6: "bt601", 13: "srgb" };

  function parseVisualEntry(u8, entry) {
    const res = { codec: entry.type, width: u16(u8, entry.body + 24), height: u16(u8, entry.body + 26) };
    for (const c of children(u8, entry.body + 78, entry.end)) {
      if (c.type === "avcC") {
        res.profile = u8[c.body + 1];
        res.level = u8[c.body + 3];
      } else if (c.type === "hvcC") {
        res.profile = u8[c.body + 1] & 0x1f;
        res.level = u8[c.body + 12] / 3;
      } else if (c.type === "colr") {
        const kind = fourcc(u8, c.body);
        if (kind === "nclx" || kind === "nclc") {
          res.primaries = PRIMARIES[u16(u8, c.body + 4)] || `p${u16(u8, c.body + 4)}`;
          res.transfer = TRANSFER[u16(u8, c.body + 6)] || `t${u16(u8, c.body + 6)}`;
        }
      } else if (c.type === "dvcC" || c.type === "dvvC") {
        res.dolbyVision = true;
      }
    }
    return res;
  }

  function rotationOf(u8, tkhd) {
    const v = u8[tkhd.body];
    const m = tkhd.body + 4 + (v === 1 ? 32 : 20) + 16;
    const a = i32(u8, m) / 65536;
    const b = i32(u8, m + 4) / 65536;
    const deg = Math.round((Math.atan2(b, a) * 180) / Math.PI);
    return ((deg % 360) + 360) % 360;
  }

  /** Parses a complete moov box (bytes from its header to its end). */
  function parseMoov(u8) {
    const moov = { type: "moov", start: 0, body: 8, end: u8.length };
    const mvhd = find(u8, moov, ["mvhd"]);
    const movie = mvhd ? fullTime(u8, mvhd) : { timescale: 0, duration: 0 };
    const tracks = [];
    for (const trak of children(u8, moov.body, moov.end).filter((c) => c.type === "trak")) {
      const hdlr = find(u8, trak, ["mdia", "hdlr"]);
      const mdhd = find(u8, trak, ["mdia", "mdhd"]);
      const stsd = find(u8, trak, ["mdia", "minf", "stbl", "stsd"]);
      const stts = find(u8, trak, ["mdia", "minf", "stbl", "stts"]);
      const tkhd = find(u8, trak, ["tkhd"]);
      if (!hdlr || !mdhd || !stsd) continue;
      const handler = fourcc(u8, hdlr.body + 8);
      const time = fullTime(u8, mdhd);
      let samples = 0;
      if (stts) {
        const n = u32(u8, stts.body + 4);
        for (let i = 0; i < n; i++) samples += u32(u8, stts.body + 8 + i * 8);
      }
      const entry = children(u8, stsd.body + 8, stsd.end)[0];
      const t = { handler, timescale: time.timescale, duration: time.timescale ? time.duration / time.timescale : 0, samples, codec: entry ? entry.type : "" };
      if (handler === "vide" && entry) {
        Object.assign(t, parseVisualEntry(u8, entry));
        if (tkhd) {
          const v = u8[tkhd.body];
          const wOff = tkhd.body + 4 + (v === 1 ? 32 : 20) + 16 + 36;
          const tw = u32(u8, wOff) / 65536;
          const th = u32(u8, wOff + 4) / 65536;
          if (tw && th) {
            t.width = Math.round(tw);
            t.height = Math.round(th);
          }
          t.rotation = rotationOf(u8, tkhd);
        }
        t.fps = t.duration ? Math.round((samples / t.duration) * 100) / 100 : 0;
      }
      tracks.push(t);
    }
    return { timescale: movie.timescale, duration: movie.timescale ? movie.duration / movie.timescale : 0, tracks };
  }

  const AVC_PROFILES = { 66: "Baseline", 77: "Main", 88: "Extended", 100: "High", 110: "High 10", 122: "High 4:2:2", 244: "High 4:4:4" };

  /**
   * Scores parsed metadata. Returns { score 0..100, verdict, tone, metrics, items, tips }.
   * Weights: resolution 20, codec 15, frame rate 15, bitrate 15, faststart 15, colour 10, level 5, audio 5.
   */
  function score(meta) {
    const v = meta.tracks.find((t) => t.handler === "vide");
    const audio = meta.tracks.filter((t) => t.handler === "soun");
    const items = [];
    const tips = [];
    const add = (key, label, value, points, max, tip) => {
      items.push({ key, label, value, points, max, ok: points === max });
      if (tip && points < max) tips.push(tip);
    };

    if (!v) {
      return { score: 0, verdict: "لا يوجد مسار فيديو قابل للقراءة", tone: "bad", metrics: {}, items, tips: ["تأكد أن الملف MP4 أو MOV سليم"] };
    }

    const rotated = v.rotation === 90 || v.rotation === 270;
    const w = rotated ? v.height : v.width;
    const h = rotated ? v.width : v.height;
    const short = Math.min(w, h);
    add("resolution", "الدقة", `${w}x${h}`, short >= 1080 ? 20 : short >= 720 ? 12 : 4, 20, short < 1080 ? "ارفع الدقة إلى 1080x1920 قبل الرفع" : null);

    const isAvc = /^avc[13]$/.test(v.codec);
    const isHevc = /^(hvc1|hev1)$/.test(v.codec);
    const profile = isAvc ? AVC_PROFILES[v.profile] || `${v.profile}` : isHevc ? "Main" : "";
    const codecPts = isAvc ? (v.profile >= 100 ? 15 : 11) : isHevc ? 8 : 0;
    add("codec", "الترميز", `${isAvc ? "H.264" : isHevc ? "HEVC" : v.codec} ${profile}`.trim(), codecPts, 15, codecPts < 15 ? "استخدم H.264 High لأقصى توافق مع مسار الجودة" : null);

    const fps = v.fps || 0;
    add("fps", "معدل الفريمات", `${fps} fps`, fps >= 59 ? 15 : fps >= 29 ? 9 : 3, 15, fps < 59 ? "60 فريم يعطي حركة أنعم في الألعاب" : null);

    const duration = meta.duration || v.duration || 0;
    const mbps = duration ? (meta.fileSize * 8) / duration / 1e6 : 0;
    const brPts = mbps >= 6 && mbps <= 16 ? 15 : mbps > 16 && mbps <= 25 ? 9 : mbps > 25 ? 5 : mbps >= 3 ? 8 : 3;
    add("bitrate", "معدل البت", mbps ? `${mbps.toFixed(1)} Mbps` : "-", brPts, 15, mbps > 16 ? "معدل بت أعلى من 16 Mbps غالباً يُعاد ضغطه بقوة" : mbps < 6 ? "معدل البت منخفض، التفاصيل الدقيقة قد تضيع" : null);

    add("faststart", "ترتيب الحاوية", meta.faststart ? "moov في البداية" : "moov في النهاية", meta.faststart ? 15 : 0, 15, meta.faststart ? null : "انقل moov إلى بداية الملف (درع سَطر يفعل ذلك تلقائياً)");

    const hdr = v.transfer === "pq" || v.transfer === "hlg" || v.dolbyVision === true;
    const colorPts = hdr ? 2 : v.primaries === "bt709" ? 10 : 6;
    add("color", "مساحة اللون", hdr ? `HDR ${v.transfer || "Dolby Vision"}`.toUpperCase() : v.primaries || "غير محدد", colorPts, 10, hdr ? "حوّل HDR إلى SDR bt709 لتجنب الألوان الباهتة" : !v.primaries ? "أضف وسم اللون bt709 للحاوية" : null);

    const level = isAvc ? v.level / 10 : isHevc ? v.level / 10 : 0;
    add("level", "المستوى", level ? level.toFixed(1) : "-", !isAvc || v.level <= 42 ? 5 : 2, 5, isAvc && v.level > 42 ? "المستوى 4.2 أو أقل هو الأنسب للجوال" : null);

    const aac = audio.find((a) => a.codec === "mp4a");
    add("audio", "الصوت", audio.length ? `${audio.length} مسار${aac ? " AAC" : ""}` : "بدون صوت", aac ? 5 : audio.length ? 3 : 2, 5, null);

    const total = items.reduce((s, i) => s + i.points, 0);
    const verdict = total >= 85 ? "توقع قبول مرتفع لمسار الجودة العالية" : total >= 65 ? "توقع قبول متوسط: قد يُعاد ضغط المقطع" : "توقع قبول منخفض: الجودة ستتأثر بعد الرفع";
    return {
      score: total,
      verdict,
      tone: total >= 85 ? "good" : total >= 65 ? "mid" : "bad",
      metrics: { width: w, height: h, fps, codec: v.codec, profile, level, mbps, duration, faststart: meta.faststart, hdr, audioTracks: audio.length },
      items,
      tips: tips.slice(0, 3),
    };
  }

  /**
   * Analyses a file. `read(start, end)` returns a Promise<Uint8Array> of that byte range,
   * so the same code works on a File (content script) and on a Buffer (tests).
   */
  async function analyze(read, fileSize, { headBytes = HEAD_BYTES } = {}) {
    const head = await read(0, Math.min(headBytes, fileSize));
    const loc = locateMoov(head, fileSize);
    if (!loc.order.length || !["ftyp", "moov", "mdat", "free", "wide", "skip"].includes(loc.order[0])) {
      return { ok: false, error: "الملف ليس MP4 أو MOV", score: 0, verdict: "صيغة غير مدعومة", tone: "bad", items: [], tips: ["صدّر المقطع بصيغة MP4"] };
    }
    const ftyp = scanTop(head, 0, fileSize).boxes.find((b) => b.type === "ftyp");
    const brand = ftyp ? fourcc(head, ftyp.offset + 8) : "";
    let moovBytes;
    if (loc.inHead) moovBytes = head.subarray(loc.offset, loc.offset + loc.size);
    else if (loc.offset >= 0) {
      const sizeHead = await read(loc.offset, Math.min(loc.offset + 16, fileSize));
      const t = scanTop(sizeHead, loc.offset, fileSize).boxes[0];
      if (!t || t.type !== "moov" || t.size > MAX_MOOV_BYTES) return { ok: false, error: "تعذر العثور على moov", score: 0, verdict: "الملف غير مكتمل", tone: "bad", items: [], tips: [] };
      moovBytes = await read(t.offset, t.offset + t.size);
    } else {
      return { ok: false, error: "تعذر العثور على moov", score: 0, verdict: "الملف غير مكتمل", tone: "bad", items: [], tips: [] };
    }
    const order = loc.order;
    const mdatIdx = order.indexOf("mdat");
    const faststart = loc.inHead && (mdatIdx === -1 || order.indexOf("moov") < mdatIdx);
    const meta = { ...parseMoov(moovBytes), fileSize, faststart, brand };
    return { ok: true, brand, headBytes: head.length, moovInHead: loc.inHead, ...score(meta), meta };
  }

  /** Quality kept after TikTok's CDN copy, from the served Content-Length. */
  function retention({ sourceBytes, cdnBytes, duration }) {
    if (!sourceBytes || !cdnBytes) return null;
    const sizeRatio = cdnBytes / sourceBytes;
    const cdnMbps = duration ? (cdnBytes * 8) / duration / 1e6 : 0;
    const sourceMbps = duration ? (sourceBytes * 8) / duration / 1e6 : 0;
    const pct = Math.round(Math.min(1, sizeRatio) * 100);
    const label = pct >= 70 ? "حُفظت الجودة بشكل ممتاز" : pct >= 45 ? "ضغط متوسط من سيرفر تيك توك" : "ضغط قوي من سيرفر تيك توك";
    return { pct, sizeRatio, cdnMbps, sourceMbps, label, tone: pct >= 70 ? "good" : pct >= 45 ? "mid" : "bad" };
  }

  /** Every play URL inside a TikTok API JSON payload (play_url, playAddr, play_addr.url_list, ...). */
  function extractPlayUrls(json) {
    const found = new Set();
    const seen = new Set();
    const walk = (node, key) => {
      if (!node || typeof node !== "object" || seen.has(node)) {
        if (typeof node === "string" && key && /^(play_?url|play_?addr|playAddr|download_?addr|downloadAddr|url)$/i.test(key) && /^https:\/\/[^\s"]+/.test(node) && /tiktok|byte|ibyte|muscdn/i.test(node)) found.add(node);
        return;
      }
      seen.add(node);
      if (Array.isArray(node)) {
        for (const v of node) walk(v, key);
        return;
      }
      for (const [k, v] of Object.entries(node)) {
        if (/^(url_list|UrlList|urlList)$/.test(k) && Array.isArray(v) && /play|download/i.test(key || "")) {
          for (const u of v) if (typeof u === "string" && /^https:\/\//.test(u)) found.add(u);
          continue;
        }
        walk(v, k);
      }
    };
    walk(json, "");
    return [...found];
  }

  const api = { HEAD_BYTES, analyze, parseMoov, score, locateMoov, retention, extractPlayUrls };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.SatrRadar = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
