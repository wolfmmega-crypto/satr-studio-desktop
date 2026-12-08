// Satr Studio Upload Helper: content script for TikTok's upload page.
// When "Standard High-Fidelity Upload Optimization" is on, a video picked in the upload page's file input
// (or dropped on it) is re-encoded on this computer before the page reads it:
//   H.264 High Profile, Level 4.2 (avc1.64002A) · BT.709 SDR · constant frame rate with a 2-second GOP
//   · AAC audio copied as-is · MP4 with the moov atom first (Fast Start).
// The page then receives the processed file in place of the original, so the upload request carries it.
// Every value written to the file describes the encoded stream as it is. If the browser has no WebCodecs,
// cannot encode H.264, or anything fails, the original file is passed on unchanged.
import { ALL_FORMATS, BlobSource, BufferTarget, CanvasSink, EncodedAudioPacketSource, EncodedPacketSink, Input, Mp4OutputFormat, Output, VideoSample, VideoSampleSource } from "mediabunny";

(() => {
  "use strict";
  if (window.__satrUploadHelper) return;
  window.__satrUploadHelper = true;

  const DEFAULTS = { enabled: true, quality: "auto" };
  let settings = { ...DEFAULTS };
  const HAS_WEBCODECS = typeof VideoEncoder === "function" && typeof VideoDecoder === "function";
  const MAX_BYTES = 1.5e9; // larger files go through untouched: the result has to fit in memory
  const AVC_CODEC = "avc1.64002A"; // High Profile (0x64), no constraints (0x00), Level 4.2 (0x2A)
  const KEYFRAME_S = 2;
  const ours = new WeakSet(); // events this script dispatched itself

  try {
    chrome.storage.sync.get(DEFAULTS, (s) => { settings = { ...DEFAULTS, ...s }; });
    chrome.storage.onChanged.addListener((ch, area) => {
      if (area !== "sync") return;
      for (const k of Object.keys(ch)) settings[k] = ch[k].newValue;
    });
    chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
      if (msg && msg.type === "satr:ping") {
        reply({ ok: true, url: location.pathname, webcodecs: HAS_WEBCODECS, frame: window !== window.top });
      }
    });
  } catch { /* extension context reloaded: defaults stay */ }

  // --------------------------------------------------------------------- the file swap
  const isVideo = (f) => /^video\//.test(f.type) || /\.(mp4|mov|m4v|webm|mkv)$/i.test(f.name);

  window.addEventListener("change", (e) => {
    const input = e.target;
    if (ours.has(e) || !settings.enabled || !(input instanceof HTMLInputElement) || input.type !== "file") return;
    const files = [...(input.files || [])];
    if (!files.some(isVideo)) return;
    e.stopImmediatePropagation(); // the page sees the file only after it is ready
    handle(files).then((out) => {
      const dt = new DataTransfer();
      out.forEach((f) => dt.items.add(f));
      input.files = dt.files;
      for (const type of ["input", "change"]) {
        const ev = new Event(type, { bubbles: true });
        ours.add(ev);
        input.dispatchEvent(ev);
      }
    });
  }, true);

  window.addEventListener("drop", (e) => {
    if (ours.has(e) || !settings.enabled || !e.dataTransfer) return;
    const files = [...e.dataTransfer.files];
    if (!files.some(isVideo)) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    const target = e.target, x = e.clientX, y = e.clientY;
    handle(files).then((out) => {
      const dt = new DataTransfer();
      out.forEach((f) => dt.items.add(f));
      const ev = new DragEvent("drop", { bubbles: true, cancelable: true, composed: true, dataTransfer: dt, clientX: x, clientY: y });
      ours.add(ev);
      (target && target.isConnected ? target : document.body).dispatchEvent(ev);
    });
  }, true);

  async function handle(files) {
    const out = [];
    for (const f of files) out.push(isVideo(f) ? await optimize(f) : f);
    return out;
  }

  // --------------------------------------------------------------------- processing
  async function optimize(file) {
    const ui = panel();
    ui.show(file.name);
    if (!HAS_WEBCODECS) {
      ui.done(file, "هذا المتصفح لا يدعم WebCodecs، فسيُرفع المقطع الأصلي كما هو.");
      return file;
    }
    if (file.size > MAX_BYTES) {
      ui.done(file, "المقطع أكبر من 1.5GB، فسيُرفع الأصلي كما هو.");
      return file;
    }
    try {
      const result = await transcode(file, settings.quality, (p) => ui.progress(p));
      if (!result) { ui.done(file, "تعذرت معالجة هذا المقطع في المتصفح، فسيُرفع الأصلي كما هو."); return file; }
      ui.done(result.file, `جاهز: ${result.width}×${result.height} · ${result.fps}fps · H.264 High · BT.709 · Fast Start`);
      return result.file;
    } catch (err) {
      console.warn("[Satr] optimization skipped:", err);
      ui.done(file, "تعذرت المعالجة، فسيُرفع المقطع الأصلي كما هو.");
      return file;
    }
  }

  const even = (n) => Math.max(2, Math.round(n / 2) * 2);

  // output size: the short side is 1080 or 720 (never larger than the source), within Level 4.2
  function targetSize(w, h, quality) {
    const short = Math.min(w, h), long = Math.max(w, h);
    const cap = quality === "720p" ? 720 : 1080; // "auto" and "1080p" both stop at 1080 (Level 4.2)
    const s = Math.min(1, cap / short, 1920 / long);
    return { width: even(w * s), height: even(h * s) };
  }

  function bitrateFor(width, height, fps) {
    const px = width * height;
    const base = px >= 1920 * 1080 * 0.9 ? 12e6 : px >= 1280 * 720 * 0.9 ? 7e6 : 4e6;
    return Math.round(base * (fps > 40 ? 1 : 0.7));
  }

  // BT.709 SDR, limited (studio) range: the frames are converted here, so the stream's color
  // description matches the pixel values the encoder receives.
  const BT709 = { primaries: "bt709", transfer: "bt709", matrix: "bt709", fullRange: false };
  function rgbaToI420(rgba, w, h, out) {
    const ySize = w * h, cw = w >> 1, uOff = ySize, vOff = ySize + (ySize >> 2);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        out[y * w + x] = (16 + 0.1826 * rgba[i] + 0.6142 * rgba[i + 1] + 0.0620 * rgba[i + 2] + 0.5) | 0;
      }
    }
    for (let y = 0; y < h; y += 2) {
      for (let x = 0; x < w; x += 2) {
        const a = (y * w + x) * 4, b = a + 4, c = a + w * 4, d = c + 4;
        const r = (rgba[a] + rgba[b] + rgba[c] + rgba[d]) / 4;
        const g = (rgba[a + 1] + rgba[b + 1] + rgba[c + 1] + rgba[d + 1]) / 4;
        const bl = (rgba[a + 2] + rgba[b + 2] + rgba[c + 2] + rgba[d + 2]) / 4;
        const k = (y >> 1) * cw + (x >> 1);
        out[uOff + k] = (128 - 0.1006 * r - 0.3386 * g + 0.4392 * bl + 0.5) | 0;
        out[vOff + k] = (128 + 0.4392 * r - 0.3989 * g - 0.0403 * bl + 0.5) | 0;
      }
    }
  }

  async function transcode(file, quality, onProgress) {
    const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
    const video = await input.getPrimaryVideoTrack();
    if (!video || !(await video.canDecode())) return null;
    const audio = await input.getPrimaryAudioTrack();
    if (audio && audio.codec !== "aac") return null; // copy only AAC; anything else goes through untouched

    const start = await video.getFirstTimestamp();
    const duration = Math.max(0, (await video.computeDuration()) - start);
    const stats = await video.computePacketStats(240);
    const fps = Math.min(60, Math.max(24, Math.round(stats.averagePacketRate || 30)));
    const { width, height } = targetSize(video.displayWidth, video.displayHeight, quality);
    const bitrate = bitrateFor(width, height, fps);

    const support = await VideoEncoder.isConfigSupported({ codec: AVC_CODEC, width, height, bitrate, framerate: fps, avc: { format: "avc" } });
    if (!support || !support.supported) return null;

    const output = new Output({ format: new Mp4OutputFormat({ fastStart: "in-memory" }), target: new BufferTarget() });
    const canvas = scratchCanvas(width, height);
    const g = canvas.getContext("2d", { colorSpace: "srgb", alpha: false, willReadFrequently: true });
    const yuv = new Uint8Array(width * height * 3 / 2);
    const vSource = new VideoSampleSource({
      codec: "avc", fullCodecString: AVC_CODEC, bitrate, keyFrameInterval: KEYFRAME_S, latencyMode: "quality",
    });
    output.addVideoTrack(vSource, { frameRate: fps });
    let aSource = null, aSink = null;
    if (audio) {
      aSource = new EncodedAudioPacketSource("aac");
      output.addAudioTrack(aSource);
      aSink = new EncodedPacketSink(audio);
    }
    await output.start();

    // video: one frame every 1/fps seconds from zero (constant frame rate), drawn into a BT.709 canvas
    const sink = new CanvasSink(video, { width, height, fit: "contain", poolSize: 2 });
    const step = 1 / fps;
    const count = Math.max(1, Math.floor(duration * fps));
    const times = (function* () { for (let i = 0; i < count; i++) yield start + i * step; })();
    let i = 0;
    for await (const wrapped of sink.canvasesAtTimestamps(times)) {
      if (wrapped) g.drawImage(wrapped.canvas, 0, 0, width, height); // a gap repeats the last frame
      rgbaToI420(g.getImageData(0, 0, width, height).data, width, height, yuv);
      const sample = new VideoSample(yuv, { format: "I420", codedWidth: width, codedHeight: height, timestamp: i * step, duration: step, colorSpace: BT709 });
      await vSource.add(sample);
      sample.close();
      i++;
      if (i % 15 === 0) onProgress(0.95 * i / count);
    }
    vSource.close();

    // audio: AAC packets copied unchanged, timestamps kept relative to the start
    if (aSource && aSink) {
      const config = await audio.getDecoderConfig();
      let first = true;
      for await (const packet of aSink.packets()) {
        const ts = packet.timestamp - start; // same zero point as the video
        if (ts < 0) continue;
        if (ts > duration + 0.5) break;
        await aSource.add(packet.clone({ timestamp: ts }), first ? { decoderConfig: config } : undefined);
        first = false;
      }
      aSource.close();
    }

    await output.finalize();
    onProgress(1);
    const name = file.name.replace(/\.[^.]+$/, "") + ".mp4";
    return { file: new File([output.target.buffer], name, { type: "video/mp4", lastModified: Date.now() }), width, height, fps };
  }

  function scratchCanvas(w, h) {
    const c = document.createElement("canvas");
    c.width = w; c.height = h;
    const g = c.getContext("2d", { colorSpace: "srgb", alpha: false });
    g.fillStyle = "#000"; g.fillRect(0, 0, w, h);
    return c;
  }

  // --------------------------------------------------------------------- on-page panel (shadow DOM)
  let panelApi = null;
  function panel() {
    if (panelApi) return panelApi;
    const host = document.createElement("div");
    host.style.cssText = "position:fixed;inset:auto auto 20px 20px;z-index:2147483646;";
    const root = host.attachShadow({ mode: "open" });
    root.innerHTML = `
      <style>
        .box{font:13px/1.6 system-ui,"Segoe UI",Tahoma,sans-serif;direction:rtl;width:300px;background:#0A0A0A;color:#F5F5F5;
          border:1px solid #2a2a2a;border-radius:16px;padding:14px;box-shadow:0 18px 48px rgba(0,0,0,.55)}
        .top{display:flex;align-items:center;gap:8px;margin-bottom:8px}
        .dot{width:8px;height:8px;border-radius:50%;background:#D4AF37;box-shadow:0 0 0 4px rgba(212,175,55,.18)}
        .name{font-weight:600;color:#D4AF37}
        .x{margin-inline-start:auto;background:none;border:0;color:#999;font-size:16px;cursor:pointer}
        .file{color:#aaa;font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
        .bar{height:6px;border-radius:9px;background:#1c1c1c;overflow:hidden;margin:10px 0 6px}
        .bar i{display:block;height:100%;width:0;background:linear-gradient(90deg,#b8932b,#D4AF37);transition:width .2s}
        .msg{color:#ddd}
        video{display:none;width:100%;max-height:220px;margin-top:10px;border-radius:12px;background:#000}
        bdi{unicode-bidi:isolate}
      </style>
      <div class="box" role="status" aria-live="polite">
        <div class="top"><span class="dot"></span><span class="name">Satr Studio</span><button class="x" aria-label="إغلاق">×</button></div>
        <div class="file"></div>
        <div class="bar"><i></i></div>
        <div class="msg"></div>
        <video controls muted playsinline webkit-playsinline preload="metadata"></video>
      </div>`;
    const $ = (s) => root.querySelector(s);
    $(".x").addEventListener("click", () => { host.remove(); panelApi = null; });
    (document.body || document.documentElement).appendChild(host);
    let url = null;
    panelApi = {
      show(name) {
        $(".file").textContent = name;
        $(".bar i").style.width = "0";
        $(".msg").textContent = "تجهيز المقطع على جهازك…";
        const v = $("video"); v.style.display = "none";
      },
      progress(p) { $(".bar i").style.width = Math.round(p * 100) + "%"; $(".msg").textContent = `معالجة محلية ${Math.round(p * 100)}%`; },
      done(file, text) {
        $(".bar i").style.width = "100%";
        $(".msg").textContent = text;
        // Standard HTML5 video preview of the file that will be uploaded
        const v = $("video");
        if (url) URL.revokeObjectURL(url);
        url = URL.createObjectURL(file);
        v.querySelectorAll("source").forEach((s) => s.remove());
        const s = document.createElement("source");
        s.type = file.type === "video/quicktime" ? "video/mp4" : (file.type || "video/mp4");
        s.src = url;
        v.append(s);
        v.addEventListener("loadedmetadata", () => { if (v.videoWidth) v.style.display = "block"; }, { once: true });
        v.load();
      },
    };
    return panelApi;
  }

  // --------------------------------------------------------------------- TikTok's own "Upload HD" option
  // Turns on the page's existing HD upload toggle when it is off (a normal user setting on the page).
  function enableHD() {
    for (const el of document.querySelectorAll('[data-e2e="upload_hd_toggle"] input[type="checkbox"], [class*="upload-hd"] input[type="checkbox"]')) {
      if (!el.checked) el.click();
      return true;
    }
    return false;
  }
  let tries = 0;
  const t = setInterval(() => { if (!settings.enabled || enableHD() || ++tries > 30) clearInterval(t); }, 1000);
})();
