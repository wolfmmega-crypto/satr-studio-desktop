"use strict";

/*
 * Shared card UI for the Windows app (Electron preload exposes window.satr) and the web / iOS PWA
 * (web/src/adapter.js installs window.satr before this file runs). Every card is independent:
 * its header is a single toggle and its sub-settings stay folded until the card is on.
 */
(() => {
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];

  /** Plain browser without an adapter: a read-only stand-in keeps the UI viewable. */
  const api = window.satr || {
    init: async () => ({
      version: "preview",
      settings: { playerName: "", preset: "balanced" },
      license: { active: false, reasonAr: "معاينة الواجهة فقط", hwid: "-" },
      presets: null,
      recipes: { warzone: "Warzone / COD", fortnite: "Fortnite", valorant: "Valorant", apex: "Apex", eafc: "EA FC", gta: "GTA", minecraft: "Minecraft", horror: "Horror", documentary: "Documentary", clean: "Clean" },
      gpu: { nvenc: false, platform: "browser" },
      models: { esrgan: false, esrganAnime: false, rife: false, folder: "" },
      caps: { target: "preview", rife: false, upscale: "none" },
    }),
    saveSettings: async (s) => s,
    activate: async () => ({ ok: false, message: "التفعيل غير متاح في وضع المعاينة" }),
    refreshLicense: async () => null,
    importVideo: async () => {
      throw new Error("الاستيراد غير متاح في وضع المعاينة");
    },
    renderPreview: async () => ({ url: "" }),
    saveCube: async () => null,
    exportVideo: async () => null,
    cancelExport: async () => {},
    saveReport: async () => null,
    reveal: async () => {},
    installUpdate: async () => {},
    onProgress: () => {},
    onStage: () => {},
    onLicense: () => {},
    onUpdate: () => {},
  };

  const FALLBACK_PRESETS = {
    quick: { shield: { on: true }, smooth: { on: true, motion: "protect", targetFps: 60 }, color: { on: false, recipe: "satr", strength: 1 }, upscale: { on: false, content: "games" } },
    balanced: { shield: { on: true }, smooth: { on: true, motion: "protect", targetFps: 60 }, color: { on: true, recipe: "satr", strength: 1 }, upscale: { on: false, content: "games" } },
    max: { shield: { on: true }, smooth: { on: true, motion: "rife", targetFps: 60 }, color: { on: true, recipe: "satr", strength: 1 }, upscale: { on: true, content: "games" } },
  };

  const STAGES = {
    ai: "محرك الذكاء الاصطناعي يعالج الفريمات",
    encode: "الترميز وبصمة الألوان",
    audio: "تجهيز مسارات الصوت",
    mux: "تجميع الملف",
    shield: "درع الجودة وحماية الحاوية",
  };
  const CONTENT = { games: "ألعاب", anime: "أنيميشن", real: "واقعي" };

  const S = { init: null, presets: FALLBACK_PRESETS, preset: "balanced", cards: null, file: null, report: null, busy: false };

  const clone = (o) => JSON.parse(JSON.stringify(o));
  const get = (p) => p.split(".").reduce((o, k) => o?.[k], S.cards);
  const set = (p, v) => {
    const keys = p.split(".");
    const last = keys.pop();
    keys.reduce((o, k) => o[k], S.cards)[last] = v;
  };
  const caps = () => S.init.caps || { target: "desktop", rife: true, upscale: "ai" };

  let toastTimer;
  function toast(msg, err = false) {
    const t = $("#toast");
    t.textContent = msg;
    t.classList.toggle("err", err);
    t.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove("show"), 4200);
  }

  function esc(s) {
    return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  /** Older saved card states (mode / motionBlur / shield sub-toggles) map onto the current schema. */
  function normalizeCards(c) {
    const base = clone(FALLBACK_PRESETS.balanced);
    const out = { ...base, ...c };
    out.shield = { on: !!c?.shield?.on };
    const sm = c?.smooth || base.smooth;
    out.smooth = { on: !!sm.on, targetFps: sm.targetFps === 120 ? 120 : 60, motion: sm.motion || (sm.mode === "rife" ? (sm.motionBlur ? "blur" : "rife") : "protect") };
    const co = c?.color || base.color;
    out.color = { on: !!co.on, recipe: co.recipe && co.mode !== "satr" ? co.recipe : "satr", strength: co.strength ?? 1 };
    const up = c?.upscale || base.upscale;
    out.upscale = { on: !!up.on, content: up.content in CONTENT ? up.content : "games" };
    if (!caps().rife && out.smooth.motion !== "protect") out.smooth.motion = "protect";
    if (caps().upscale === "none") out.upscale.on = false;
    return out;
  }

  /* ---------------------------------------------------------------- render */
  function renderLicense(l) {
    const chip = $("#licenseChip");
    chip.classList.toggle("on", !!l.active);
    $("#licenseText").textContent = l.active ? (l.customer ? `مفعّل · ${l.customer}` : "مفعّل") : "غير مفعّل";
    $("#licenseDetail").textContent = l.active
      ? `الكود ${l.key || ""}${l.expiresAt ? " · ينتهي " + new Date(l.expiresAt).toLocaleDateString("ar") : ""}`
      : l.reasonAr || "أدخل كود التفعيل";
    S.init.license = l;
    renderActions();
  }

  function matchesPreset() {
    const p = S.presets[S.preset];
    return !!p && JSON.stringify(normalizeCards(p)) === JSON.stringify(S.cards);
  }

  function setRangeFill(input) {
    input.style.setProperty("--fill", `${input.value}%`);
  }

  function renderCards() {
    const exact = matchesPreset();
    $$(".preset").forEach((b) => {
      const on = b.dataset.preset === S.preset && exact;
      b.classList.toggle("on", on);
      b.setAttribute("aria-checked", String(on));
    });
    $("#customBadge").hidden = exact;

    $$("[data-card]").forEach((c) => c.classList.toggle("on", !!S.cards[c.dataset.card].on));
    $$("[data-toggle]").forEach((t) => t.setAttribute("aria-checked", String(!!get(t.dataset.toggle))));
    $$("[data-seg]").forEach((seg) => {
      const v = String(get(seg.dataset.seg));
      $$("button", seg).forEach((b) => {
        b.classList.toggle("on", b.dataset.v === v);
        if (b.dataset.cap === "rife") {
          b.disabled = !caps().rife;
          b.title = caps().rife ? "" : "متاح في نسخة الويندوز";
        }
      });
    });
    $$("#recipeGrid button").forEach((b) => {
      const on = b.dataset.recipe === S.cards.color.recipe;
      b.classList.toggle("on", on);
      b.setAttribute("aria-checked", String(on));
    });
    const pct = Math.round((S.cards.color.strength ?? 1) * 100);
    $("#strength").value = String(pct);
    setRangeFill($("#strength"));
    $("#strengthOut").textContent = `${pct}%`;

    $("#smoothNote").textContent = smoothNote();
    $("#aiStatus").textContent = upscaleNote();
    renderActions();
  }

  function smoothNote() {
    const fps = S.file?.info?.fps;
    const { motion, targetFps } = S.cards.smooth;
    if (motion === "protect") {
      if (!fps) return `يحافظ على فريمات المصدر كما هي ويوازن جداول الوقت. اختر ${targetFps} فريم كهدف لمقاطعك.`;
      if (fps >= targetFps - 1) return `المصدر ${fps} فريم: ستُضاعف دقة الوقت (x${fps >= 100 ? 4 : 2}) مع موازنة الجداول، والمعدل يبقى كما هو.`;
      return caps().rife
        ? `المصدر ${fps} فريم، أقل من ${targetFps}. للوصول إلى ${targetFps} فريم اختر التوليد الذكي.`
        : `المصدر ${fps} فريم، أقل من ${targetFps}. توليد الفريمات متاح في نسخة الويندوز، وهنا تُحفظ فريمات المصدر كما هي.`;
    }
    if (!S.init.models.rife) return `نموذج RIFE غير موجود. ضعه باسم rife-v4.26.onnx في: ${S.init.models.folder}`;
    return motion === "blur" ? `يولّد ${targetFps * 2} فريم ثم يدمجها إلى ${targetFps} لضبابية حركة طبيعية.` : `يولّد فريمات حقيقية حتى ${targetFps} فريم.`;
  }

  function upscaleNote() {
    const c = caps();
    const content = S.cards.upscale.content;
    if (c.upscale === "shader") {
      return `على الويب والآيفون يتم رفع الدقة بشيدر حدة تكيفي على كرت الشاشة مضبوط لمحتوى ${CONTENT[content]}، مع حد أقصى 1080x1920. نموذج Real-ESRGAN يعمل في نسخة الويندوز.`;
    }
    if (c.upscale === "none") return "غير متاح في وضع المعاينة.";
    const m = S.init.models;
    if (!m.esrgan) return `نموذج Real-ESRGAN غير موجود. ضعه باسم realesrgan-x2plus-fp16.onnx في: ${m.folder}`;
    const model = content === "anime" && m.esrganAnime ? "realesr-animevideov3" : "Real-ESRGAN x2plus";
    const provider = S.init.gpu.platform === "win32" ? "DirectML ثم CPU" : "CPU";
    return `${model} لمحتوى ${CONTENT[content]} · ${provider} · مربعات 512px لحماية ذاكرة كرت الشاشة.`;
  }

  function renderSource() {
    const f = S.file;
    $("#sourceEmpty").hidden = !!f;
    $("#sourceInfo").hidden = !f;
    if (!f) return;
    const i = f.info;
    $("#srcName").textContent = f.name;
    $("#srcStats").innerHTML = [
      `${i.width}x${i.height}`,
      `${i.fps} fps`,
      `${i.videoCodec}${i.profile ? " " + i.profile : ""}`,
      i.bitrate ? `${(i.bitrate / 1e6).toFixed(1)} Mbps` : null,
      `${i.duration.toFixed(1)} s`,
      `${(i.size / 1048576).toFixed(1)} MB`,
      i.hasAudio ? `audio ${i.audio?.[0]?.codec || ""}`.trim() : "no audio",
      i.colorTransfer && /2084|b67|pq|hlg/i.test(i.colorTransfer) ? "HDR" : null,
    ]
      .filter(Boolean)
      .map((t) => `<span class="stat">${esc(t)}</span>`)
      .join("");
  }

  function renderActions() {
    const ready = !!S.file && !S.busy;
    $("#btnPreview").disabled = !ready;
    $("#btnExport").disabled = !ready;
    $("#btnImport").disabled = S.busy;
    $("#btnExport").title = S.init?.license?.active ? "" : "يحتاج تفعيل الترخيص";
  }

  function renderReport(r) {
    $("#report").hidden = false;
    $("#reportScore").textContent = `${r.score}/100`;
    $("#reportMeta").textContent = `اللاعب: ${r.playerName || "غير محدد"} · ${r.inputName} · ${r.seconds} ثانية`;
    $("#reportRows").innerHTML = r.checks
      .map((c) => `<tr><td>${esc(c.label)}</td><td>${esc(c.value)}</td><td class="${c.ok ? "ok" : "bad"}">${c.ok ? "مطابق" : "راجع"}</td></tr>`)
      .join("");
    $("#reportSteps").innerHTML = r.steps.map((s) => `<li>${esc(s)}</li>`).join("");
    const dl = $("#btnDownload");
    dl.hidden = !r.downloadUrl;
    if (r.downloadUrl) {
      dl.href = r.downloadUrl;
      dl.download = r.downloadName || "satr.mp4";
    }
    $("#btnReveal").hidden = !!r.downloadUrl;
    $("#reportNote").textContent = r.note || "";
    $("#report").scrollIntoView({ behavior: "smooth", block: "start" });
  }

  let lastProgress = 0;
  function setProgress(p, text) {
    $("#progress").hidden = p === null;
    if (p === null) return;
    lastProgress = p;
    $("#progressFill").style.width = `${Math.round(p * 100)}%`;
    if (text !== undefined) $("#progressText").dataset.stage = text;
    $("#progressText").textContent = `${$("#progressText").dataset.stage || ""} · ${Math.round(p * 100)}%`;
  }

  function saveSettings() {
    return api.saveSettings({ playerName: $("#playerName").value, preset: S.preset });
  }

  async function importFile() {
    try {
      const f = await api.importVideo();
      if (!f) return;
      S.file = f;
      $("#report").hidden = true;
      renderSource();
      renderCards();
    } catch (e) {
      toast(e.message, true);
    }
  }

  /* ---------------------------------------------------------------- events */
  function bind() {
    $$(".preset").forEach((b) =>
      b.addEventListener("click", () => {
        S.preset = b.dataset.preset;
        S.cards = normalizeCards(S.presets[S.preset]);
        saveSettings();
        renderCards();
      }),
    );

    $$("[data-toggle]").forEach((t) =>
      t.addEventListener("click", (e) => {
        e.preventDefault();
        const k = t.dataset.toggle;
        if (k === "upscale.on" && caps().upscale === "none") return toast("رفع الدقة غير متاح في وضع المعاينة", true);
        set(k, !get(k));
        if (k === "upscale.on" && S.cards.upscale.on && caps().upscale === "ai" && !S.init.models.esrgan) {
          toast(`نموذج Real-ESRGAN غير موجود. ضعه باسم realesrgan-x2plus-fp16.onnx في: ${S.init.models.folder}`, true);
        }
        renderCards();
      }),
    );

    $$("[data-seg]").forEach((seg) =>
      seg.addEventListener("click", (e) => {
        const b = e.target.closest("button[data-v]");
        if (!b || b.disabled) return;
        const cur = get(seg.dataset.seg);
        set(seg.dataset.seg, typeof cur === "number" ? Number(b.dataset.v) : b.dataset.v);
        renderCards();
      }),
    );

    const looks = [["satr", "بصمة سَطر السينمائية"], ...Object.entries(S.init.recipes)];
    $("#recipeGrid").innerHTML = looks
      .map(([id, label]) => `<button type="button" role="radio" data-recipe="${esc(id)}"${id === "satr" ? ' class="signature"' : ""}>${esc(label)}</button>`)
      .join("");
    $("#recipeGrid").addEventListener("click", (e) => {
      const b = e.target.closest("button[data-recipe]");
      if (!b) return;
      S.cards.color.recipe = b.dataset.recipe;
      renderCards();
    });

    $("#strength").addEventListener("input", (e) => {
      S.cards.color.strength = Number(e.target.value) / 100;
      setRangeFill(e.target);
      $("#strengthOut").textContent = `${e.target.value}%`;
      const exact = matchesPreset();
      $("#customBadge").hidden = exact;
      $$(".preset").forEach((p) => p.classList.toggle("on", p.dataset.preset === S.preset && exact));
    });

    $("#btnCube").addEventListener("click", async () => {
      try {
        const file = await api.saveCube(S.cards.color.recipe, S.cards.color.strength ?? 1);
        if (file) toast(`تم حفظ ملف LUT: ${file}`);
      } catch (e) {
        toast(e.message, true);
      }
    });

    let nameTimer;
    $("#playerName").addEventListener("input", () => {
      clearTimeout(nameTimer);
      nameTimer = setTimeout(saveSettings, 400);
    });

    $("#licenseChip").addEventListener("click", () => {
      $("#licenseError").textContent = "";
      $("#licenseDlg").showModal();
    });
    $("#btnActivate").addEventListener("click", async (e) => {
      e.preventDefault();
      $("#licenseError").textContent = "";
      $("#btnActivate").disabled = true;
      try {
        const r = await api.activate($("#licenseKey").value);
        if (r.ok) {
          renderLicense(r.status);
          $("#licenseDlg").close();
          toast("تم تفعيل سَطر ستوديو");
        } else {
          $("#licenseError").textContent = r.message;
        }
      } finally {
        $("#btnActivate").disabled = false;
      }
    });

    $("#btnImport").addEventListener("click", importFile);
    $("#sourceEmpty").addEventListener("click", importFile);

    $("#btnPreview").addEventListener("click", async () => {
      const video = $("#phoneVideo");
      video.removeAttribute("src");
      $("#phoneNote").textContent = S.cards.color.on ? "جاري تجهيز معاينة 6 ثوانٍ بالتلوين المختار..." : "";
      $("#phoneDlg").showModal();
      try {
        const { url } = await api.renderPreview(S.file.path, S.cards);
        video.src = url;
        video.play().catch(() => {});
        $("#phoneNote").textContent = S.cards.color.on ? "معاينة أول 6 ثوانٍ بالتلوين المختار." : "معاينة المقطع الأصلي.";
      } catch (e) {
        $("#phoneNote").textContent = e.message;
      }
    });
    $("#btnPhoneClose").addEventListener("click", () => {
      $("#phoneVideo").pause();
      $("#phoneDlg").close();
    });
    $("#safeToggle").addEventListener("click", (e) => {
      const btn = e.currentTarget;
      const on = btn.getAttribute("aria-checked") !== "true";
      btn.setAttribute("aria-checked", String(on));
      $(".switch", btn).classList.toggle("on", on);
      $(".phone").classList.toggle("no-safe", !on);
    });

    $("#btnExport").addEventListener("click", async () => {
      if (!S.init.license.active) {
        $("#licenseDlg").showModal();
        return;
      }
      S.busy = true;
      renderActions();
      setProgress(0, "بدء المعالجة");
      try {
        const r = await api.exportVideo(S.file.path, S.cards);
        if (r) {
          S.report = r;
          renderReport(r);
          toast(r.downloadUrl ? "اكتملت المعالجة. اضغط تنزيل الفيديو لحفظه" : "تم التصدير والحفظ");
        }
      } catch (e) {
        toast(String(e.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, ""), true);
      } finally {
        S.busy = false;
        setProgress(null);
        renderActions();
      }
    });
    $("#btnCancel").addEventListener("click", () => api.cancelExport());

    $("#btnSaveReport").addEventListener("click", async () => {
      const f = await api.saveReport(S.report);
      if (f) toast(`تم حفظ التقرير: ${f}`);
    });
    $("#btnReveal").addEventListener("click", () => api.reveal(S.report.outputPath));

    api.onProgress(({ progress }) => setProgress(progress));
    api.onStage(({ stage }) => setProgress(lastProgress, STAGES[stage] || stage));
    api.onLicense((l) => renderLicense(l));
    api.onUpdate((u) => {
      const chip = $("#updateChip");
      chip.hidden = false;
      chip.textContent =
        u.state === "ready" ? `تثبيت التحديث ${u.version}` : u.state === "downloading" ? `تنزيل التحديث ${u.percent}%` : u.state === "available" ? `تحديث ${u.version} متاح` : "تعذر التحديث";
      chip.onclick = u.state === "ready" ? () => api.installUpdate() : null;
    });
  }

  async function boot() {
    document.body.classList.add("booting");
    S.init = await api.init();
    if (S.init.presets) S.presets = S.init.presets;
    S.preset = S.init.settings.preset in S.presets ? S.init.settings.preset : "balanced";
    S.cards = normalizeCards(S.presets[S.preset]);
    $("#appVersion").textContent = `الإصدار ${S.init.version}${S.init.license?.hwid ? " · الجهاز " + S.init.license.hwid : ""}`;
    $("#playerName").value = S.init.settings.playerName || "";
    bind();
    renderLicense(S.init.license);
    renderSource();
    renderCards();
    requestAnimationFrame(() => requestAnimationFrame(() => document.body.classList.remove("booting")));
  }

  boot().catch((e) => toast(e.message, true));
})();
