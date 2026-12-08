/**
 * Satr web / iOS Safari engine.
 *
 *   demux (mediabunny) -> VideoDecoder -> WebGL2 FrameStage (Satr look / recipe LUT, sharpen, 2x)
 *   -> VideoEncoder H.264 High@4.2 (prefer-hardware)
 *   audio: AudioDecoder (via mediabunny) -> AudioEncoder AAC 192k + a silent AAC 64k track
 *   -> mediabunny MP4 mux -> @satr/mp4-patcher normalizeMp4
 *
 * Frames are processed one at a time with small queue limits, so memory stays flat on iPhone.
 */
import { ALL_FORMATS, BlobSource, BufferTarget, EncodedAudioPacketSource, EncodedPacket, EncodedPacketSink, EncodedVideoPacketSource, Input, Mp4OutputFormat, Output, AudioSampleSink } from "mediabunny";
import { normalizeMp4, inspectMp4 } from "@satr/mp4-patcher";
import { FrameStage, SHARPEN } from "./gl.js";
import { lutRGBA, RECIPES } from "../../desktop/src/main/grading.js";

export const LUT_SIZE = 33;
const MAX_LONG = 1920;
const MAX_SHORT = 1080;
const VIDEO_BITRATE = 12_000_000;
const MAIN_AUDIO_BITRATE = 192_000;
const SILENT_AUDIO_BITRATE = 64_000;
const DECODE_QUEUE = 4;
const ENCODE_QUEUE = 6;
const CONTENT_LABELS = { games: "ألعاب", anime: "أنيميشن", real: "واقعي" };

export class AbortError extends Error {
  constructor() {
    super("أُلغيت المعالجة");
    this.name = "AbortError";
  }
}

const even = (v) => Math.max(2, Math.round(v / 2) * 2);

/** Largest even size of the same aspect ratio inside the 1080x1920 (or 1920x1080) box. */
export function fitInside(w, h) {
  const portrait = h >= w;
  const maxW = portrait ? MAX_SHORT : MAX_LONG;
  const maxH = portrait ? MAX_LONG : MAX_SHORT;
  const k = Math.min(1, maxW / w, maxH / h);
  return { width: even(w * k), height: even(h * k) };
}

/** Output size for a source of display size w x h, with optional 2x upscale. */
export function outputSize(w, h, upscale) {
  const s = upscale ? 2 : 1;
  return fitInside(w * s, h * s);
}

/** H.264 candidates, best first. 0x2A = level 4.2 (1080x1920 up to 64 fps). */
const AVC_CANDIDATES = ["avc1.64002A", "avc1.640028", "avc1.4D402A", "avc1.4D4028", "avc1.42E02A", "avc1.42E028"];

export async function pickVideoEncoder({ width, height, fps }) {
  for (const codec of AVC_CANDIDATES) {
    for (const hardwareAcceleration of ["prefer-hardware", "no-preference"]) {
      const config = {
        codec,
        width,
        height,
        bitrate: VIDEO_BITRATE,
        bitrateMode: "variable",
        framerate: fps,
        hardwareAcceleration,
        latencyMode: "quality",
        avc: { format: "avc" },
      };
      try {
        const r = await VideoEncoder.isConfigSupported(config);
        if (r.supported) return r.config ? { ...config, ...r.config, avc: { format: "avc" } } : config;
      } catch {
        /* try the next candidate */
      }
    }
  }
  throw new Error("هذا الجهاز لا يدعم ترميز H.264 عبر WebCodecs");
}

async function aacSupported(sampleRate, numberOfChannels, bitrate) {
  if (typeof AudioEncoder === "undefined") return false;
  try {
    return (await AudioEncoder.isConfigSupported({ codec: "mp4a.40.2", sampleRate, numberOfChannels, bitrate })).supported === true;
  } catch {
    return false;
  }
}

export function webCodecsAvailable() {
  return typeof VideoDecoder !== "undefined" && typeof VideoEncoder !== "undefined" && typeof VideoFrame !== "undefined";
}

/** Reads what the UI and the report need from a File. */
export async function probe(file) {
  const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
  try {
    const vt = await input.getPrimaryVideoTrack();
    if (!vt) throw new Error("الملف لا يحتوي على مسار فيديو");
    const at = await input.getPrimaryAudioTrack();
    const duration = await input.computeDuration();
    const stats = await vt.computePacketStats(240);
    const color = await vt.getColorSpace().catch(() => ({}));
    const rotation = vt.rotation || 0;
    const sw = vt.squarePixelWidth || vt.codedWidth;
    const sh = vt.squarePixelHeight || vt.codedHeight;
    const rotated = rotation % 180 !== 0;
    return {
      width: rotated ? sh : sw,
      height: rotated ? sw : sh,
      sourceWidth: sw,
      sourceHeight: sh,
      rotation,
      fps: Math.round(stats.averagePacketRate * 100) / 100,
      duration,
      videoCodec: vt.codec === "avc" ? "h264" : vt.codec || "unknown",
      profile: "",
      bitrate: duration > 0 ? Math.round((file.size * 8) / duration) : 0,
      size: file.size,
      hasAudio: !!at,
      audio: at ? [{ codec: at.codec || "unknown", channels: at.numberOfChannels, sampleRate: at.sampleRate }] : [],
      colorTransfer: color.transfer || "",
      colorPrimaries: color.primaries || "",
      canDecode: await vt.canDecode(),
    };
  } finally {
    input.dispose();
  }
}

function checkAbort(signal) {
  if (signal?.aborted) throw new AbortError();
}

/**
 * Encodes the main audio (AAC 192k) and the silent companion track (AAC 64k).
 * Falls back to copying the source packets when this browser cannot encode AAC.
 */
async function buildAudio(at, { start, end, signal }) {
  const sampleRate = at.sampleRate;
  const channels = at.numberOfChannels;
  const canEncode = channels <= 2 && (await aacSupported(sampleRate, channels, MAIN_AUDIO_BITRATE)) && (await aacSupported(sampleRate, 2, SILENT_AUDIO_BITRATE));

  if (!canEncode) {
    const sink = new EncodedPacketSink(at);
    const config = await at.getDecoderConfig();
    const packets = [];
    for await (const p of sink.packets()) {
      checkAbort(signal);
      if (p.timestamp + p.duration <= start) continue;
      if (p.timestamp >= end) break;
      packets.push({ packet: p.clone({ timestamp: Math.max(0, p.timestamp - start) }), meta: packets.length === 0 ? { decoderConfig: config } : undefined });
    }
    return { main: packets, silent: null, codec: at.codec === "aac" ? "aac" : at.codec, encoded: false };
  }

  const collect = (bitrate, numberOfChannels) => {
    const out = [];
    let error = null;
    const enc = new AudioEncoder({
      output: (chunk, meta) => out.push({ packet: EncodedPacket.fromEncodedChunk(chunk), meta: meta?.decoderConfig ? { decoderConfig: meta.decoderConfig } : undefined }),
      error: (e) => (error = e),
    });
    enc.configure({ codec: "mp4a.40.2", sampleRate, numberOfChannels, bitrate, bitrateMode: "constant" });
    return { enc, out, err: () => error };
  };

  const main = collect(MAIN_AUDIO_BITRATE, channels);
  const sink = new AudioSampleSink(at);
  for await (const sample of sink.samples(start, end)) {
    checkAbort(signal);
    const data = sample.toAudioData();
    const ts = Math.round((sample.timestamp - start) * 1e6);
    if (ts >= 0) {
      const shifted = ts === data.timestamp ? data : retime(data, ts);
      main.enc.encode(shifted);
      if (shifted !== data) shifted.close();
    }
    data.close();
    sample.close();
    if (main.err()) throw main.err();
  }
  await main.enc.flush();
  main.enc.close();

  const silent = collect(SILENT_AUDIO_BITRATE, 2);
  const block = 4096;
  const total = Math.round((end - start) * sampleRate);
  for (let at0 = 0; at0 < total; at0 += block) {
    const n = Math.min(block, total - at0);
    const ad = new AudioData({ format: "f32-planar", sampleRate, numberOfFrames: n, numberOfChannels: 2, timestamp: Math.round((at0 / sampleRate) * 1e6), data: new Float32Array(n * 2) });
    silent.enc.encode(ad);
    ad.close();
    if (silent.err()) throw silent.err();
  }
  await silent.enc.flush();
  silent.enc.close();
  return { main: main.out, silent: silent.out, codec: "aac", encoded: true };
}

/** Copy of an AudioData with a new timestamp (planar f32). */
function retime(data, timestamp) {
  const planes = [];
  const n = data.numberOfFrames;
  const buf = new Float32Array(n * data.numberOfChannels);
  for (let c = 0; c < data.numberOfChannels; c++) {
    const plane = new Float32Array(n);
    data.copyTo(plane, { planeIndex: c, format: "f32-planar" });
    buf.set(plane, c * n);
    planes.push(plane);
  }
  return new AudioData({ format: "f32-planar", sampleRate: data.sampleRate, numberOfFrames: n, numberOfChannels: data.numberOfChannels, timestamp, data: buf });
}

/**
 * Full export.
 * cards     the shared card state (shield / smooth / color / upscale)
 * options   { onProgress(p), onStage(name), signal, maxSeconds, playerName }
 * returns   { data: Uint8Array, info, out, steps, encoder, audio, normalized }
 */
export async function processFile(file, cards, { onProgress = () => {}, onStage = () => {}, signal, maxSeconds, playerName = "" } = {}) {
  if (!webCodecsAvailable()) throw new Error("هذا المتصفح لا يدعم WebCodecs. حدّث Safari إلى إصدار أحدث أو استخدم Chrome");
  const info = await probe(file);
  if (!info.canDecode) throw new Error(`هذا المتصفح لا يستطيع فك ترميز ${info.videoCodec}`);

  const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
  const steps = [];
  try {
    const vt = await input.getPrimaryVideoTrack();
    const at = await input.getPrimaryAudioTrack();
    const start = await vt.getFirstTimestamp();
    const end = start + (maxSeconds ? Math.min(maxSeconds, info.duration) : info.duration);
    const fps = info.fps || 30;

    const upscale = !!cards.upscale?.on;
    const out = outputSize(info.width, info.height, upscale);
    const content = cards.upscale?.content || "games";
    const sharpen = upscale ? SHARPEN[content] ?? SHARPEN.games : 0;
    const stage = new FrameStage({ width: out.width, height: out.height, rotation: info.rotation, sharpen });

    if (cards.color?.on) {
      const id = cards.color.recipe || "satr";
      stage.setLook(lutRGBA(id, { size: LUT_SIZE, strength: 1 }), LUT_SIZE, cards.color.strength ?? 1);
      const label = id === "satr" ? "بصمة سَطر السينمائية" : `وصفة ${RECIPES[id]?.label || id}`;
      steps.push(`${label} بشدة ${Math.round((cards.color.strength ?? 1) * 100)}% عبر شيدر WebGL2`);
    }
    if (upscale) steps.push(`رفع الدقة إلى ${out.width}x${out.height} بشيدر حدة تكيفي لمحتوى ${CONTENT_LABELS[content] || content}`);
    else if (out.width !== info.width || out.height !== info.height) steps.push(`ضبط الأبعاد إلى ${out.width}x${out.height}`);

    /* audio first: it is small, and having it ready lets the muxer interleave by timestamp */
    let audio = null;
    if (at) {
      onStage("audio");
      audio = await buildAudio(at, { start, end, signal });
      steps.push(audio.encoded ? "صوت AAC 192k مع مسار صوت صامت AAC 64k" : "نسخ مسار الصوت الأصلي (هذا المتصفح لا يدعم ترميز AAC)");
    }

    onStage("encode");
    const encConfig = await pickVideoEncoder({ width: out.width, height: out.height, fps });
    const videoPackets = [];
    let encodeError = null;
    const encoder = new VideoEncoder({
      output: (chunk, meta) => videoPackets.push({ packet: EncodedPacket.fromEncodedChunk(chunk), meta: meta?.decoderConfig ? { decoderConfig: meta.decoderConfig } : undefined }),
      error: (e) => (encodeError = e),
    });
    encoder.configure(encConfig);

    const decoded = [];
    let decodeError = null;
    const decoder = new VideoDecoder({ output: (f) => decoded.push(f), error: (e) => (decodeError = e) });
    decoder.configure(await vt.getDecoderConfig());

    const gop = Math.max(1, Math.round(fps * 2));
    const expected = Math.max(1, Math.round((end - start) * fps));
    const startUs = Math.round(start * 1e6);
    const endUs = Math.round(end * 1e6);
    let framesOut = 0;

    const waitEncoder = async () => {
      while (encoder.encodeQueueSize > ENCODE_QUEUE) await new Promise((r) => encoder.addEventListener("dequeue", r, { once: true }));
    };
    const drain = async () => {
      while (decoded.length) {
        const f = decoded.shift();
        try {
          if (f.timestamp < startUs || f.timestamp >= endUs) continue;
          checkAbort(signal);
          const ts = f.timestamp - startUs;
          const nf = await stage.process(f, ts, f.duration ?? Math.round(1e6 / fps));
          encoder.encode(nf, { keyFrame: framesOut % gop === 0 });
          nf.close();
          framesOut++;
          onProgress(Math.min(0.92, 0.05 + (framesOut / expected) * 0.87));
          await waitEncoder();
        } finally {
          f.close();
        }
      }
      if (decodeError) throw decodeError;
      if (encodeError) throw encodeError;
    };

    const sink = new EncodedPacketSink(vt);
    const firstKey = await sink.getFirstKeyPacket();
    for await (const packet of sink.packets(firstKey ?? undefined)) {
      checkAbort(signal);
      if (packet.timestamp >= end && packet.type === "key") break;
      decoder.decode(packet.toEncodedVideoChunk());
      while (decoder.decodeQueueSize > DECODE_QUEUE) await new Promise((r) => decoder.addEventListener("dequeue", r, { once: true }));
      await drain();
    }
    await decoder.flush();
    await drain();
    decoder.close();
    await encoder.flush();
    encoder.close();
    stage.destroy();
    if (!videoPackets.length) throw new Error("لم يُنتج المرمّز أي فريمات");
    const hw = encConfig.hardwareAcceleration === "prefer-hardware" ? "تسريع العتاد" : "المعالج";
    steps.push(`ترميز H.264 ${encConfig.codec} بمعدل 12M متغير (${hw})`);

    onStage("mux");
    const target = new BufferTarget();
    const output = new Output({ format: new Mp4OutputFormat({ fastStart: "in-memory" }), target });
    const vSource = new EncodedVideoPacketSource("avc");
    output.addVideoTrack(vSource, { frameRate: fps });
    const tracks = [{ source: vSource, list: videoPackets }];
    if (audio) {
      const main = new EncodedAudioPacketSource(audio.codec);
      output.addAudioTrack(main, { languageCode: "und" });
      tracks.push({ source: main, list: audio.main });
      if (audio.silent?.length) {
        const silent = new EncodedAudioPacketSource("aac");
        output.addAudioTrack(silent, { languageCode: "und", disposition: { default: false } });
        tracks.push({ source: silent, list: audio.silent });
      }
    }
    await output.start();
    const idx = tracks.map(() => 0);
    for (;;) {
      let best = -1;
      for (let t = 0; t < tracks.length; t++) {
        const p = tracks[t].list[idx[t]];
        if (p && (best < 0 || p.packet.timestamp < tracks[best].list[idx[best]].packet.timestamp)) best = t;
      }
      if (best < 0) break;
      const { packet, meta } = tracks[best].list[idx[best]++];
      await tracks[best].source.add(packet, meta);
    }
    await output.finalize();
    onProgress(0.95);

    onStage("shield");
    const protect = cards.smooth?.on && cards.smooth.motion === "protect";
    let data = new Uint8Array(target.buffer);
    let normalized = null;
    if (cards.shield?.on || protect) {
      const res = await normalizeMp4(data, {
        faststart: true,
        color: cards.shield?.on ? "bt709" : null,
        timescaleMultiplier: protect ? "auto" : 1,
        metadata: cards.shield?.on ? { encoder: "Satr Studio", comment: playerName ? `Satr Studio · ${playerName}` : undefined } : undefined,
      });
      data = res.data;
      normalized = { actions: res.actions, issuesBefore: res.before.issues, issuesAfter: res.after.issues };
      steps.push("درع الجودة: موازنة المدد، moov في البداية، ftyp isom، بيانات اللون bt709");
    }
    onProgress(1);

    return {
      data,
      info,
      out: { ...out, fps, codec: encConfig.codec, inspect: inspectMp4(data) },
      steps,
      encoder: { codec: encConfig.codec, hardware: encConfig.hardwareAcceleration },
      audio: audio ? { tracks: audio.silent?.length ? 2 : 1, encoded: audio.encoded } : { tracks: 0, encoded: false },
      normalized,
      frames: framesOut,
    };
  } finally {
    input.dispose();
  }
}

/** Level from an avc1.PPCCLL codec string, as an integer like 42. */
export function avcLevel(codec) {
  const m = /^avc1\.[0-9A-F]{4}([0-9A-F]{2})$/i.exec(codec || "");
  return m ? parseInt(m[1], 16) : 0;
}

/** Same eight checks as the desktop report. */
export function buildChecks({ info, out, data, audio }) {
  const insp = out.inspect;
  const duration = insp.durationSec || info.duration;
  const bitrate = duration ? (data.byteLength * 8) / duration : 0;
  const level = avcLevel(out.codec);
  const v = insp.tracks.find((t) => t.handler === "vide");
  return [
    { label: "الدقة", value: `${out.width}x${out.height}`, ok: Math.max(out.width, out.height) >= 1920 || Math.min(out.width, out.height) >= 1080 },
    { label: "معدل الفريمات", value: `${v?.fps ?? out.fps} fps`, ok: (v?.fps ?? out.fps) >= 59 },
    { label: "الترميز", value: `h264 ${out.codec}`, ok: /^avc1\./.test(out.codec) },
    { label: "المستوى", value: level ? (level / 10).toFixed(1) : "-", ok: !level || level <= 42 },
    { label: "معدل البت", value: bitrate ? `${(bitrate / 1e6).toFixed(1)} Mbps` : "-", ok: bitrate <= 16e6 },
    { label: "مساحة اللون", value: v?.color || "غير محدد", ok: /bt709/.test(v?.color || "") },
    { label: "مسارات الصوت", value: String(audio.tracks), ok: audio.tracks >= 1 || !info.hasAudio },
    { label: "المدة", value: `${duration.toFixed(2)} ث`, ok: Math.abs(duration - info.duration) < 0.3 },
  ];
}
