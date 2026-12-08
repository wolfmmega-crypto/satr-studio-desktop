/**
 * Web / iOS implementation of window.satr, the same API the Electron preload exposes,
 * so desktop/src/renderer/renderer.js runs unchanged in the browser.
 */
import { buildChecks, probe, processFile, webCodecsAvailable, AbortError } from "./engine.js";
import { WebLicense } from "./license.js";
import { ScreenKeeper, registerServiceWorker, setupInstallCard } from "./pwa.js";
import { RECIPES, buildCube } from "../../desktop/src/main/grading.js";
import { reportHtml, scoreChecks } from "../../desktop/src/main/report.js";

const VERSION = "3.0.0";
const SETTINGS = "satr.settings";

const PRESETS = {
  quick: { shield: { on: true }, smooth: { on: true, motion: "protect", targetFps: 60 }, color: { on: false, recipe: "satr", strength: 1 }, upscale: { on: false, content: "games" } },
  balanced: { shield: { on: true }, smooth: { on: true, motion: "protect", targetFps: 60 }, color: { on: true, recipe: "satr", strength: 1 }, upscale: { on: false, content: "games" } },
  max: { shield: { on: true }, smooth: { on: true, motion: "protect", targetFps: 60 }, color: { on: true, recipe: "satr", strength: 1 }, upscale: { on: true, content: "games" } },
};

const license = new WebLicense({ version: VERSION });
const keeper = new ScreenKeeper();
const listeners = { progress: [], stage: [], license: [], update: [] };
const emit = (k, v) => listeners[k].forEach((f) => f(v));
const files = new Map();
let job = null;
let lastOutputUrl = null;
let lastPreviewUrl = null;

function loadSettings() {
  try {
    return { playerName: "", preset: "balanced", ...JSON.parse(localStorage.getItem(SETTINGS) || "{}") };
  } catch {
    return { playerName: "", preset: "balanced" };
  }
}

function download(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = Object.assign(document.createElement("a"), { href: url, download: name });
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

function pickFile() {
  const input = document.getElementById("fileInput");
  return new Promise((resolve) => {
    input.value = "";
    const done = () => {
      input.removeEventListener("change", done);
      resolve(input.files?.[0] || null);
    };
    input.addEventListener("change", done);
    input.click();
  });
}

const api = {
  async init() {
    setupInstallCard();
    const status = license.status();
    if (license.state) license.revalidate().then((s) => emit("license", s));
    return {
      version: VERSION,
      settings: loadSettings(),
      license: status,
      presets: PRESETS,
      recipes: Object.fromEntries(Object.entries(RECIPES).map(([k, v]) => [k, v.label])),
      gpu: { nvenc: false, platform: "web" },
      models: { esrgan: false, esrganAnime: false, rife: false, folder: "" },
      caps: { target: "web", rife: false, upscale: "shader", webcodecs: webCodecsAvailable() },
    };
  },

  async saveSettings(s) {
    const next = { ...loadSettings(), playerName: String(s.playerName || "").slice(0, 40), preset: s.preset in PRESETS ? s.preset : "balanced" };
    localStorage.setItem(SETTINGS, JSON.stringify(next));
    return next;
  },

  async activate(key) {
    try {
      const status = await license.activate(key);
      emit("license", status);
      return { ok: true, status };
    } catch (e) {
      return { ok: false, message: e.messageAr || e.message };
    }
  },

  async refreshLicense() {
    return license.revalidate();
  },

  async importVideo() {
    if (!webCodecsAvailable()) throw new Error("هذا المتصفح لا يدعم WebCodecs. حدّث Safari إلى إصدار أحدث أو استخدم Chrome");
    const file = await pickFile();
    if (!file) return null;
    const info = await probe(file).catch((e) => {
      throw new Error(`تعذر قراءة الملف: ${e.message}`);
    });
    const id = `f${Date.now()}`;
    files.set(id, file);
    return { name: file.name, path: id, info };
  },

  async renderPreview(path, cards) {
    const file = files.get(path);
    if (!file) throw new Error("الملف غير موجود");
    if (lastPreviewUrl) URL.revokeObjectURL(lastPreviewUrl);
    if (!cards.color.on && !cards.upscale.on) {
      lastPreviewUrl = URL.createObjectURL(file);
      return { url: lastPreviewUrl };
    }
    const previewCards = { ...cards, shield: { on: false }, smooth: { ...cards.smooth, on: false } };
    const r = await processFile(file, previewCards, { maxSeconds: 6 });
    lastPreviewUrl = URL.createObjectURL(new Blob([r.data], { type: "video/mp4" }));
    return { url: lastPreviewUrl };
  },

  async saveCube(recipe, strength) {
    if (recipe !== "satr" && !RECIPES[recipe]) throw new Error("وصفة غير معروفة");
    const name = `Satr-${recipe}.cube`;
    download(new Blob([buildCube(recipe, { strength })], { type: "text/plain" }), name);
    return name;
  },

  async exportVideo(path, cards) {
    if (job) throw new Error("فيه تصدير شغّال حالياً");
    const status = license.status();
    if (!status.active) throw new Error(status.reasonAr || "التطبيق غير مفعّل");
    const file = files.get(path);
    if (!file) throw new Error("الملف غير موجود");
    const controller = new AbortController();
    job = controller;
    const started = performance.now();
    const locked = await keeper.start();
    let hidden = false;
    const onHide = () => {
      if (document.visibilityState === "hidden") hidden = true;
    };
    document.addEventListener("visibilitychange", onHide);
    try {
      const playerName = loadSettings().playerName;
      const r = await processFile(file, cards, {
        signal: controller.signal,
        playerName,
        onProgress: (p) => emit("progress", { progress: p }),
        onStage: (s) => emit("stage", { stage: s }),
      });
      if (lastOutputUrl) URL.revokeObjectURL(lastOutputUrl);
      lastOutputUrl = URL.createObjectURL(new Blob([r.data], { type: "video/mp4" }));
      const checks = buildChecks(r);
      const base = file.name.replace(/\.[^.]+$/, "");
      const seconds = Math.round((performance.now() - started) / 100) / 10;
      const notes = [];
      if (!locked) notes.push("هذا المتصفح لا يدعم إبقاء الشاشة مضاءة؛ أبقِ الصفحة مفتوحة أثناء المعالجة.");
      if (hidden) notes.push("خرجت من الصفحة أثناء المعالجة، وقد يبطئ Safari العمل في الخلفية.");
      notes.push("على الآيفون: بعد التنزيل تجد الملف في تطبيق الملفات داخل مجلد التنزيلات.");
      return {
        playerName,
        createdAt: new Date().toISOString(),
        inputName: file.name,
        outputPath: "",
        downloadUrl: lastOutputUrl,
        downloadName: `${base}-satr.mp4`,
        seconds,
        input: r.info,
        output: r.out,
        steps: r.steps,
        encoder: r.encoder,
        normalized: r.normalized,
        checks,
        score: scoreChecks(checks),
        note: notes.join(" "),
      };
    } catch (e) {
      if (e instanceof AbortError || e?.name === "AbortError") throw new Error("أُلغيت المعالجة");
      throw e;
    } finally {
      document.removeEventListener("visibilitychange", onHide);
      await keeper.stop();
      job = null;
    }
  },

  async cancelExport() {
    job?.abort();
  },

  async saveReport(report) {
    download(new Blob([reportHtml(report)], { type: "text/html" }), "satr-quality-report.html");
    return "satr-quality-report.html";
  },

  async reveal() {},
  async installUpdate() {},
  onProgress: (f) => listeners.progress.push(f),
  onStage: (f) => listeners.stage.push(f),
  onLicense: (f) => listeners.license.push(f),
  onUpdate: (f) => listeners.update.push(f),
};

window.satr = api;
registerServiceWorker();
