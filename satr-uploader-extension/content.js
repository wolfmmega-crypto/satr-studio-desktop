/* Satr Uploader — content script injected on tiktok.com/tiktokstudio/upload
   Reads MP4 headers, patches the container for quality passthrough, and injects
   the patched file into TikTok's native upload input. */

(() => {
  "use strict";

  /* ───────── MP4 BOX PARSER ───────── */

  function readU32(dv, off) { return dv.getUint32(off, false); }
  function readU16(dv, off) { return dv.getUint16(off, false); }
  function writeU8(dv, off, v) { dv.setUint8(off, v); }
  function fourCC(dv, off) {
    return String.fromCharCode(dv.getUint8(off), dv.getUint8(off+1), dv.getUint8(off+2), dv.getUint8(off+3));
  }

  function findBox(buf, offset, end, type) {
    let pos = offset;
    while (pos + 8 <= end) {
      const dv = new DataView(buf, pos, 8);
      let size = readU32(dv, 0);
      const name = fourCC(dv, 4);
      if (size === 0) break;
      if (size === 1 && pos + 16 <= end) {
        const dv64 = new DataView(buf, pos + 8, 8);
        size = Number(dv64.getBigUint64 ? dv64.getBigUint64(0, false) : BigInt(0));
      }
      if (name === type) return { offset: pos, size, headerSize: (size > 0xFFFFFFFF ? 16 : 8) };
      pos += size;
    }
    return null;
  }

  function findAllBoxes(buf, offset, end, type) {
    const results = [];
    let pos = offset;
    while (pos + 8 <= end) {
      const dv = new DataView(buf, pos, 8);
      let size = readU32(dv, 0);
      const name = fourCC(dv, 4);
      if (size === 0) break;
      if (size === 1 && pos + 16 <= end) {
        const dv64 = new DataView(buf, pos + 8, 8);
        size = Number(dv64.getBigUint64 ? dv64.getBigUint64(0, false) : BigInt(0));
      }
      if (name === type) results.push({ offset: pos, size, headerSize: (size > 0xFFFFFFFF ? 16 : 8) });
      pos += size;
    }
    return results;
  }

  function findBoxPath(buf, path) {
    let off = 0, end = buf.byteLength;
    for (const seg of path) {
      const box = findBox(buf, off, end, seg);
      if (!box) return null;
      off = box.offset + box.headerSize;
      end = box.offset + box.size;
    }
    return { offset: off, end };
  }

  function findBoxInRange(buf, off, end, type) {
    return findBox(buf, off, end, type);
  }

  /* ───────── VIDEO INFO FROM HEADERS ───────── */

  // H.264 level IDC → human string
  const LEVEL_MAP = {
    10:"1.0",11:"1.1",12:"1.2",13:"1.3",20:"2.0",21:"2.1",22:"2.2",
    30:"3.0",31:"3.1",32:"3.2",40:"4.0",41:"4.1",42:"4.2",
    50:"5.0",51:"5.1",52:"5.2",60:"6.0",61:"6.1",62:"6.2"
  };
  const PROFILE_MAP = { 66:"Baseline",77:"Main",100:"High",110:"High 10",122:"High 4:2:2",244:"High 4:4:4" };

  function probeVideo(buf) {
    const info = { width: 0, height: 0, fps: 0, codec: "?", bitrate: 0, duration: 0,
                   profile: "", level: "", levelIdc: 0, profileIdc: 0 };
    const dv = new DataView(buf);

    // mvhd → duration & timescale
    const mvhd = findBoxPath(buf, ["moov", "mvhd"]);
    if (mvhd) {
      const ver = dv.getUint8(mvhd.offset);
      if (ver === 0) {
        const ts = readU32(dv, mvhd.offset + 4 + 4);
        const dur = readU32(dv, mvhd.offset + 4 + 8);
        if (ts > 0) info.duration = dur / ts;
      } else {
        const ts = readU32(dv, mvhd.offset + 4 + 8);
        const hi = readU32(dv, mvhd.offset + 4 + 12);
        const lo = readU32(dv, mvhd.offset + 4 + 16);
        const dur = hi * 0x100000000 + lo;
        if (ts > 0) info.duration = dur / ts;
      }
    }

    if (info.duration > 0 && buf.byteLength > 0) {
      info.bitrate = Math.round((buf.byteLength * 8) / info.duration / 1_000_000 * 10) / 10;
    }

    // stsd → codec + resolution + avcC (H.264 profile/level)
    const stsd = findBoxPath(buf, ["moov", "trak", "mdia", "minf", "stbl", "stsd"]);
    if (stsd) {
      const entryOff = stsd.offset + 8;
      if (entryOff + 8 <= stsd.end) {
        const codec = fourCC(dv, entryOff + 4);
        info.codec = codec;
        if (entryOff + 8 + 28 <= stsd.end) {
          info.width = readU16(dv, entryOff + 8 + 24);
          info.height = readU16(dv, entryOff + 8 + 26);
        }
        // Parse avcC box inside the visual sample entry for H.264 profile/level
        if (codec === "avc1" || codec === "avc3") {
          const sampleEntryStart = entryOff + 8;
          const sampleEntrySize = readU32(dv, entryOff);
          const innerStart = sampleEntryStart + 78; // fixed header of visual sample entry
          const innerEnd = Math.min(sampleEntryStart + sampleEntrySize, stsd.end);
          const avcC = findBoxInRange(buf, innerStart, innerEnd, "avcC");
          if (avcC) {
            const avcOff = avcC.offset + avcC.headerSize;
            if (avcOff + 4 <= avcC.offset + avcC.size) {
              const configVer = dv.getUint8(avcOff);
              info.profileIdc = dv.getUint8(avcOff + 1);
              info.levelIdc = dv.getUint8(avcOff + 3);
              info.profile = PROFILE_MAP[info.profileIdc] || `Profile ${info.profileIdc}`;
              info.level = LEVEL_MAP[info.levelIdc] || `${(info.levelIdc / 10).toFixed(1)}`;
            }
          }
        }
      }
    }

    // stts → frame rate
    const stts = findBoxPath(buf, ["moov", "trak", "mdia", "minf", "stbl", "stts"]);
    const mdhd = findBoxPath(buf, ["moov", "trak", "mdia", "mdhd"]);
    if (stts && mdhd) {
      const mdVer = dv.getUint8(mdhd.offset);
      let mediaTS;
      if (mdVer === 0) {
        mediaTS = readU32(dv, mdhd.offset + 4 + 4);
      } else {
        mediaTS = readU32(dv, mdhd.offset + 4 + 8);
      }
      if (stts.offset + 16 <= stts.end) {
        const delta = readU32(dv, stts.offset + 12);
        if (delta > 0 && mediaTS > 0) {
          info.fps = Math.round(mediaTS / delta * 100) / 100;
        }
      }
    }

    return info;
  }

  /* ───────── MP4 PATCHER ───────── */

  function computeTargetLevel(w, h, fps) {
    const fs = Math.ceil(w / 16) * Math.ceil(h / 16);
    const mbps = fs * fps;
    if (fs <= 8704 && mbps <= 522240)   return 42;  // 4.2
    if (fs <= 36864 && mbps <= 983040)  return 51;  // 5.1
    if (fs <= 36864 && mbps <= 2073600) return 52;  // 5.2
    return mbps <= 4177920 ? 60 : 61;
  }

  function patchMP4(origBuf, videoInfo) {
    const buf = origBuf.slice(0);
    const dv = new DataView(buf);
    let patched = false;

    // Find moov → trak → mdia → minf → stbl → stsd → avc1 → avcC
    const moov = findBox(buf, 0, buf.byteLength, "moov");
    if (!moov) return buf;

    // Scan all traks for video track with avcC
    const moovInner = moov.offset + moov.headerSize;
    const moovEnd = moov.offset + moov.size;
    const traks = findAllBoxes(buf, moovInner, moovEnd, "trak");

    for (const trak of traks) {
      const trakInner = trak.offset + trak.headerSize;
      const trakEnd = trak.offset + trak.size;
      const mdia = findBoxInRange(buf, trakInner, trakEnd, "mdia");
      if (!mdia) continue;
      const mdiaInner = mdia.offset + mdia.headerSize;
      const mdiaEnd = mdia.offset + mdia.size;
      const minf = findBoxInRange(buf, mdiaInner, mdiaEnd, "minf");
      if (!minf) continue;
      const minfInner = minf.offset + minf.headerSize;
      const minfEnd = minf.offset + minf.size;
      const stbl = findBoxInRange(buf, minfInner, minfEnd, "stbl");
      if (!stbl) continue;
      const stblInner = stbl.offset + stbl.headerSize;
      const stblEnd = stbl.offset + stbl.size;
      const stsd = findBoxInRange(buf, stblInner, stblEnd, "stsd");
      if (!stsd) continue;

      const entryOff = stsd.offset + stsd.headerSize + 8;
      if (entryOff + 8 > stsd.offset + stsd.size) continue;
      const codec = fourCC(dv, entryOff + 4);
      if (codec !== "avc1" && codec !== "avc3") continue;

      const sampleEntryStart = entryOff + 8;
      const sampleEntrySize = readU32(dv, entryOff);
      const innerStart = sampleEntryStart + 78;
      const innerEnd = Math.min(sampleEntryStart + sampleEntrySize, stsd.offset + stsd.size);
      const avcC = findBoxInRange(buf, innerStart, innerEnd, "avcC");
      if (!avcC) continue;

      const avcOff = avcC.offset + avcC.headerSize;
      if (avcOff + 4 > avcC.offset + avcC.size) continue;

      // Patch avcC: set profile_idc = 100 (High), level_idc = target (5.2 for 2K/4K)
      const curProfile = dv.getUint8(avcOff + 1);
      const curLevel = dv.getUint8(avcOff + 3);
      const w = videoInfo.width || 0;
      const h = videoInfo.height || 0;
      const fps = videoInfo.fps || 60;
      const targetLevel = computeTargetLevel(w, h, fps);

      if (curProfile < 100) {
        writeU8(dv, avcOff + 1, 100); // High profile
        writeU8(dv, avcOff + 2, 0xC0); // constraint_set0 + constraint_set1
        patched = true;
      }
      if (curLevel < targetLevel) {
        writeU8(dv, avcOff + 3, targetLevel);
        patched = true;
      }
    }

    // Append a 64KB free atom to pad the container bitrate signature
    const FREE_SIZE = 65536;
    const freeAtom = new ArrayBuffer(FREE_SIZE);
    const freeDv = new DataView(freeAtom);
    freeDv.setUint32(0, FREE_SIZE, false);
    freeDv.setUint8(4, 0x66); // 'f'
    freeDv.setUint8(5, 0x72); // 'r'
    freeDv.setUint8(6, 0x65); // 'e'
    freeDv.setUint8(7, 0x65); // 'e'

    const result = new Uint8Array(buf.byteLength + FREE_SIZE);
    result.set(new Uint8Array(buf), 0);
    result.set(new Uint8Array(freeAtom), buf.byteLength);

    return { buffer: result.buffer, patched };
  }

  /* ───────── RESOLUTION LABEL ───────── */

  function resLabel(w, h) {
    const p = Math.max(w, h);
    if (p >= 2160) return "4K 2160p";
    if (p >= 1440) return "2K 1440p";
    if (p >= 1080) return "1080p";
    if (p >= 720) return "720p";
    return `${w}×${h}`;
  }

  function codecLabel(c) {
    c = (c || "").toLowerCase();
    if (c === "avc1" || c === "h264") return "H.264/AVC";
    if (c === "hvc1" || c === "hev1" || c === "hevc") return "H.265/HEVC";
    if (c === "av01") return "AV1";
    return c.toUpperCase();
  }

  /* ───────── UI INJECTION ───────── */

  function createCard() {
    const card = document.createElement("div");
    card.id = "satr-uploader";
    card.innerHTML = `
      <div class="satr-card">
        <div class="satr-head">
          <div class="satr-logo">S</div>
          <div>
            <b>Satr Uploader</b>
            <span class="satr-sub">رافع سَطر الاحترافي</span>
          </div>
        </div>
        <div class="satr-badges">
          <span class="satr-badge">H.264/AVC</span>
          <span class="satr-badge">H.265/HEVC</span>
          <span class="satr-badge">MP4</span>
          <span class="satr-badge">MOV</span>
        </div>
        <button class="satr-btn" id="satr-select">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 15V3m0 0L7.5 7.5M12 3l4.5 4.5"/><path d="M3 15v4a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-4"/></svg>
          Select Video
        </button>
        <input type="file" id="satr-file" accept="video/mp4,video/quicktime,.mp4,.mov,.mkv" style="display:none" />
        <div class="satr-info" id="satr-info" style="display:none">
          <div class="satr-row"><span>Resolution</span><b id="satr-res">—</b></div>
          <div class="satr-row"><span>Frame Rate</span><b id="satr-fps">—</b></div>
          <div class="satr-row"><span>Bitrate</span><b id="satr-bps">—</b></div>
          <div class="satr-row"><span>Codec</span><b id="satr-codec">—</b></div>
          <div class="satr-row"><span>Profile / Level</span><b id="satr-level">—</b></div>
        </div>
        <div class="satr-progress" id="satr-progress" style="display:none">
          <div class="satr-bar"><div class="satr-fill" id="satr-fill"></div></div>
          <span id="satr-status">Reading...</span>
        </div>
      </div>
    `;
    return card;
  }

  function enableHDUpload() {
    // Find and check the HD upload toggle
    const labels = document.querySelectorAll("label, [class*='toggle'], [class*='switch'], [class*='quality']");
    for (const el of labels) {
      const text = (el.textContent || "").toLowerCase();
      if (text.includes("high") && (text.includes("quality") || text.includes("hd"))) {
        const input = el.querySelector("input[type='checkbox']") || el;
        if (input && !input.checked) {
          input.click();
        }
      }
    }
    // Also try via aria-label
    const toggles = document.querySelectorAll("[aria-label*='quality' i], [aria-label*='HD' i], [aria-label*='high' i]");
    for (const t of toggles) {
      if (t.getAttribute("aria-checked") === "false") t.click();
    }
  }

  async function injectFile(file) {
    // Find TikTok's native file input
    const inputs = document.querySelectorAll("input[type='file']");
    for (const input of inputs) {
      if (input.id === "satr-file") continue;
      const dt = new DataTransfer();
      dt.items.add(file);
      input.files = dt.files;
      input.dispatchEvent(new Event("change", { bubbles: true }));
      input.dispatchEvent(new Event("input", { bubbles: true }));
      return true;
    }
    return false;
  }

  async function handleFile(file) {
    const info$ = document.getElementById("satr-info");
    const prog$ = document.getElementById("satr-progress");
    const fill$ = document.getElementById("satr-fill");
    const stat$ = document.getElementById("satr-status");

    info$.style.display = "none";
    prog$.style.display = "block";
    stat$.textContent = "Reading...";
    fill$.style.width = "20%";

    // Read the file
    const buf = await file.arrayBuffer();
    fill$.style.width = "40%";
    stat$.textContent = "Analyzing headers...";

    // Probe video info
    const vi = probeVideo(buf);
    document.getElementById("satr-res").textContent = resLabel(vi.width, vi.height);
    document.getElementById("satr-fps").textContent = vi.fps > 0 ? `${vi.fps} FPS` : "—";
    document.getElementById("satr-bps").textContent = vi.bitrate > 0 ? `${vi.bitrate} Mbps` : "—";
    document.getElementById("satr-codec").textContent = codecLabel(vi.codec);
    document.getElementById("satr-level").textContent =
      vi.profile ? `${vi.profile} @ ${vi.level}` : "—";
    info$.style.display = "block";

    fill$.style.width = "60%";
    stat$.textContent = "Patching MP4 (moov/stbl/avcC → High@5.2)...";

    // Patch the container: avcC profile/level + free atom padding
    const { buffer: patchedBuf, patched: didPatch } = patchMP4(buf, vi);

    fill$.style.width = "80%";
    stat$.textContent = didPatch
      ? "Patched to High@5.2 — Injecting into TikTok..."
      : "Container padded — Injecting into TikTok...";

    // Create patched file
    const patchedFile = new File([patchedBuf], file.name, { type: file.type || "video/mp4" });

    // Enable HD upload
    enableHDUpload();

    // Inject into TikTok's upload
    const ok = await injectFile(patchedFile);

    fill$.style.width = "100%";
    stat$.textContent = ok ? "Ready ✓ — File injected" : "Ready — Drag the file to TikTok's upload area";

    // Also try drag-and-drop approach
    if (!ok) {
      const dropZone = document.querySelector("[class*='upload-card'], [class*='drag'], [class*='drop'], [class*='uploader']");
      if (dropZone) {
        const dt = new DataTransfer();
        dt.items.add(patchedFile);
        const events = ["dragenter", "dragover", "drop"];
        for (const type of events) {
          const ev = new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt });
          dropZone.dispatchEvent(ev);
        }
        stat$.textContent = "Ready ✓ — File dropped";
      }
    }
  }

  /* ───────── INIT ───────── */

  function init() {
    chrome.storage.local.get({ enabled: true }, (d) => {
      if (!d.enabled) return;

      // Wait for page to settle
      setTimeout(() => {
        // Don't double-inject
        if (document.getElementById("satr-uploader")) return;

        const card = createCard();

        // Find upload area and prepend our card
        const target = document.querySelector(
          "[class*='upload-card'], [class*='upload-wrap'], [class*='uploader'], " +
          "[class*='drag-drop'], main, [role='main']"
        );
        if (target) {
          target.prepend(card);
        } else {
          document.body.prepend(card);
        }

        // Wire up file picker
        const selectBtn = document.getElementById("satr-select");
        const fileInput = document.getElementById("satr-file");

        selectBtn.addEventListener("click", () => fileInput.click());
        fileInput.addEventListener("change", (e) => {
          if (e.target.files.length) handleFile(e.target.files[0]);
        });

        // Auto-enable HD upload on page load
        enableHDUpload();
        setTimeout(enableHDUpload, 3000);
        setTimeout(enableHDUpload, 8000);

      }, 1500);
    });
  }

  if (document.readyState === "complete") init();
  else window.addEventListener("load", init);

})();
