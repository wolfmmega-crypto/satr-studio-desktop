"use strict";

const { app, BrowserWindow, dialog, ipcMain, shell, protocol, net } = require("electron");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const ff = require("./ffmpeg.js");
const { RECIPES, buildCube } = require("./grading.js");
const { LicenseManager, dataDir } = require("./license.js");
const { PRESETS, usesRife, processVideo, reportHtml } = require("./processor.js");

const SETTINGS_FILE = () => path.join(dataDir(), "desktop-settings.json");
const MEDIA_SCHEME = "satr-media";

protocol.registerSchemesAsPrivileged([{ scheme: MEDIA_SCHEME, privileges: { stream: true, supportFetchAPI: true, bypassCSP: false } }]);

let win = null;
let license = null;
let currentJob = null;
const allowedMedia = new Set();

function loadSettings() {
  try {
    return JSON.parse(fs.readFileSync(SETTINGS_FILE(), "utf8"));
  } catch {
    return { playerName: "", preset: "balanced" };
  }
}

function saveSettings(s) {
  fs.mkdirSync(dataDir(), { recursive: true });
  fs.writeFileSync(SETTINGS_FILE(), JSON.stringify(s, null, 2));
}

function modelPaths() {
  const dirs = [path.join(process.resourcesPath || "", "models"), path.join(dataDir(), "models"), path.join(__dirname, "..", "..", "vendor", "models")];
  const pick = (names) => {
    for (const d of dirs) for (const n of names) if (fs.existsSync(path.join(d, n))) return path.join(d, n);
    return null;
  };
  return {
    esrgan: pick(["realesrgan-x2plus-fp16.onnx", "realesrgan-x2plus.onnx"]),
    esrganAnime: pick(["realesr-animevideov3-x2-fp16.onnx", "realesr-animevideov3-x2.onnx"]),
    rife: pick(["rife-v4.26.onnx", "rife.onnx"]),
    searched: dirs,
  };
}

/** Media files the user picked are served through a private scheme instead of file:// (keeps webSecurity on). */
function mediaUrl(file) {
  allowedMedia.add(path.resolve(file));
  return `${MEDIA_SCHEME}://local/${encodeURIComponent(path.resolve(file))}`;
}

function createWindow() {
  win = new BrowserWindow({
    width: 1360,
    height: 900,
    minWidth: 1100,
    minHeight: 720,
    backgroundColor: "#0A0A0A",
    title: "Satr Studio",
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.loadFile(path.join(__dirname, "..", "renderer", "index.html"));
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https:\/\//.test(url)) shell.openExternal(url);
    return { action: "deny" };
  });
}

function setupUpdater() {
  if (!app.isPackaged) return;
  const { autoUpdater } = require("electron-updater");
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  const send = (state, extra = {}) => win?.webContents.send("update:state", { state, ...extra });
  autoUpdater.on("update-available", (i) => send("available", { version: i.version }));
  autoUpdater.on("download-progress", (p) => send("downloading", { percent: Math.round(p.percent) }));
  autoUpdater.on("update-downloaded", (i) => send("ready", { version: i.version }));
  autoUpdater.on("error", (e) => send("error", { message: e.message }));
  ipcMain.handle("update:install", () => autoUpdater.quitAndInstall());
  autoUpdater.checkForUpdates().catch(() => {});
}

function registerIpc() {
  ipcMain.handle("app:init", async () => {
    const models = modelPaths();
    return {
      version: app.getVersion(),
      settings: loadSettings(),
      license: license.status(),
      presets: PRESETS,
      recipes: Object.fromEntries(Object.entries(RECIPES).map(([k, v]) => [k, v.label])),
      gpu: { nvenc: ff.hasNvenc(), platform: process.platform },
      caps: { target: "desktop", rife: true, upscale: "ai" },
      models: { esrgan: !!models.esrgan, esrganAnime: !!models.esrganAnime, rife: !!models.rife, folder: path.join(dataDir(), "models") },
    };
  });

  ipcMain.handle("settings:save", (_e, s) => {
    const next = { ...loadSettings(), playerName: String(s.playerName || "").slice(0, 40), preset: s.preset in PRESETS ? s.preset : "balanced" };
    saveSettings(next);
    return next;
  });

  ipcMain.handle("license:activate", async (_e, key) => {
    try {
      return { ok: true, status: await license.activate(key) };
    } catch (e) {
      return { ok: false, message: e.messageAr || e.message };
    }
  });
  ipcMain.handle("license:refresh", () => license.revalidate());

  ipcMain.handle("file:import", async () => {
    const r = await dialog.showOpenDialog(win, {
      title: "استيراد فيديو",
      properties: ["openFile"],
      filters: [{ name: "فيديو", extensions: ["mp4", "mov", "m4v", "mkv", "webm", "avi"] }],
    });
    if (r.canceled || !r.filePaths[0]) return null;
    const file = r.filePaths[0];
    return { path: file, name: path.basename(file), url: mediaUrl(file), info: ff.probe(file) };
  });

  ipcMain.handle("preview:render", async (_e, { input, cards }) => {
    if (!cards.color.on) return { url: mediaUrl(input) };
    const out = path.join(os.tmpdir(), `satr-preview-${process.pid}.mp4`);
    const previewCards = { ...cards, shield: { on: false }, upscale: { on: false }, smooth: { ...cards.smooth, on: false } };
    await processVideo(
      { input, output: out, cards: previewCards, playerName: "", workDir: path.join(os.tmpdir(), "satr-work"), encoder: "x264", previewSeconds: 6 },
      {},
    ).catch((e) => {
      throw new Error(`تعذر تجهيز المعاينة: ${e.message}`);
    });
    return { url: mediaUrl(out) + `?t=${Date.now()}` };
  });

  ipcMain.handle("cube:save", async (_e, { recipe, strength }) => {
    if (recipe !== "satr" && !RECIPES[recipe]) throw new Error("وصفة غير معروفة");
    const r = await dialog.showSaveDialog(win, { title: "حفظ ملف LUT", defaultPath: `Satr-${recipe}.cube`, filters: [{ name: "LUT", extensions: ["cube"] }] });
    if (r.canceled || !r.filePath) return null;
    fs.writeFileSync(r.filePath, buildCube(recipe, { strength }));
    return r.filePath;
  });

  ipcMain.handle("export:run", async (_e, { input, cards }) => {
    if (currentJob) throw new Error("فيه تصدير شغّال حالياً");
    const status = license.status();
    if (!status.active) throw new Error(status.reasonAr || "البرنامج غير مفعّل");
    const base = path.basename(input).replace(/\.[^.]+$/, "");
    const r = await dialog.showSaveDialog(win, { title: "تصدير وحفظ", defaultPath: `${base}-satr.mp4`, filters: [{ name: "MP4", extensions: ["mp4"] }] });
    if (r.canceled || !r.filePath) return null;
    const models = modelPaths();
    if (cards.upscale.on && !models.esrgan) throw new Error(`نموذج Real-ESRGAN غير موجود. ضعه في: ${path.join(dataDir(), "models")}`);
    if (usesRife(cards) && !models.rife) throw new Error(`نموذج RIFE غير موجود. ضعه في: ${path.join(dataDir(), "models")}`);

    const { Upscaler } = require("./ai/esrgan.js");
    const { Interpolator } = require("./ai/rife.js");
    const controller = new AbortController();
    currentJob = controller;
    const send = (ch, payload) => win?.webContents.send(ch, payload);
    try {
      const report = await processVideo(
        {
          input,
          output: r.filePath,
          cards,
          playerName: loadSettings().playerName,
          workDir: path.join(os.tmpdir(), "satr-work"),
          models,
          ai: { createUpscaler: (m) => Upscaler.create(m), createInterpolator: (m) => Interpolator.create(m) },
        },
        {
          signal: controller.signal,
          onProgress: (p) => send("export:progress", { progress: p }),
          onStage: (s) => send("export:stage", { stage: s }),
        },
      );
      report.outputUrl = mediaUrl(r.filePath);
      return report;
    } finally {
      currentJob = null;
    }
  });

  ipcMain.handle("export:cancel", () => currentJob?.abort());

  ipcMain.handle("report:save", async (_e, report) => {
    const r = await dialog.showSaveDialog(win, { title: "حفظ تقرير الجودة", defaultPath: "satr-quality-report.html", filters: [{ name: "HTML", extensions: ["html"] }] });
    if (r.canceled || !r.filePath) return null;
    fs.writeFileSync(r.filePath, reportHtml(report));
    return r.filePath;
  });

  ipcMain.handle("shell:reveal", (_e, file) => shell.showItemInFolder(file));
}

app.whenReady().then(() => {
  protocol.handle(MEDIA_SCHEME, (req) => {
    const file = decodeURIComponent(new URL(req.url).pathname.slice(1));
    if (!allowedMedia.has(path.resolve(file))) return new Response("forbidden", { status: 403 });
    return net.fetch(pathToFileURL(file).toString(), { headers: req.headers });
  });
  license = new LicenseManager({ version: app.getVersion() });
  registerIpc();
  createWindow();
  setupUpdater();
  license.revalidate().then((s) => win?.webContents.send("license:state", s)).catch(() => {});
});

app.on("window-all-closed", () => app.quit());
