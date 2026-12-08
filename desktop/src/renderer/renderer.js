"use strict";

(() => {
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];

  /** Outside Electron (plain browser) a read-only stand-in keeps the UI viewable. */
  const api = window.satr || {
    init: async () => ({
      version: "preview",
      settings: { playerName: "", preset: "balanced" },
      license: { active: false, reasonAr: "معاينة المتصفح: التصدير متاح في تطبيق الويندوز", hwid: "-" },
      presets: null,
      recipes: { warzone: "Warzone / COD", fortnite: "Fortnite", valorant: "Valorant", apex: "Apex", eafc: "EA FC", gta: "GTA", minecraft: "Minecraft", horror: "Horror", documentary: "Documentary", clean: "Clean" },
      gpu: { nvenc: false, platform: "browser" },
      models: { esrgan: false, rife: false, folder: "%APPDATA%\\SatrStudio\\models" },
    }),
    saveSettings: async (s) => s,
    activate: async () => ({ ok: false, message: "التفعيل متاح في تطبيق الويندوز" }),
    refreshLicense: async () => null,
    importVideo: async () => {
      throw new Error("الاستيراد متاح في تطبيق الويندوز");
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
    quick: { shield: { on: true, faststart: true, color: true }, smooth: { on: true, mode: "protect", targetFps: 60, motionBlur: false }, color: { on: false, mode: "satr", recipe: "clean", strength: 1 }, upscale: { on: false } },
    balanced: { shield: { on: true, faststart: true, color: true }, smooth: { on: true, mode: "protect", targetFps: 60, motionBlur: false }, color: { on: true, mode: "satr", recipe: "clean", strength: 1 }, upscale: { on: false } },
    max: { shield: { on: true, faststart: true, color: true }, smooth: { on: true, mode: "rife", targetFps: 60, motionBlur: false }, color: { on: true, mode: "satr", recipe: "clean", strength: 1 }, upscale: { on: true } },
  };

  const STAGES = { ai: "محرك الذكاء الاصطناعي يعالج الفريمات", encode: "الترميز وبصمة الألوان", shield: "درع سَطر لمعيارية الحاوية" };

  const S = {
    init: null,
    presets: FALLBACK_PRESETS,
    preset: "balanced",
    cards: null,
    file: null,
    report: null,
    busy: false,
  };

  const clone = (o) => JSON.parse(JSON.stringify(o));
  const get = (p) => p.split(".").reduce((o, k) => o?.[k], S.cards);
  const set = (p, v) => {
    const keys = p.split(".");
    const last = keys.pop();
    keys.reduce((o, k) => o[k], S.cards)[last] = v;
  };

  let toastTimer;
  function toast(msg, err = false) {
    const t = $("#toast");
    t.textContent = msg;
    t.classList.toggle("err", err);
    t.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove("show"), 3800);
  }

  function esc(s) {
    return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  /* ---------------------------------------------------------------- render */
  function renderLicense(l) {
    const chip = $("#licenseChip");
    chip.classList.toggle("on", !!l.active);
    chip.textContent = l.active ? `مفعّل${l.customer ? " · " + l.customer : ""}` : "غير مفعّل";
    $("#licenseDetail").textContent = l.active
      ? `الكود ${l.key || ""}${l.expiresAt ? " · ينتهي " + new Date(l.expiresAt).toLocaleDateString("ar") : ""}`
      : l.reasonAr || "أدخل كود التفعيل";
    S.init.license = l;
    renderActions();
  }

  function matchesPreset() {
    const p = S.presets[S.preset];
    return p && JSON.stringify(p) === JSON.stringify(S.cards);
  }

  function renderCards() {
    $$(".preset").forEach((b) => b.classList.toggle("on", b.dataset.preset === S.preset && matchesPreset()));
    $("#customBadge").hidden = matchesPreset();

    $$("[data-card]").forEach((c) => c.classList.toggle("on", !!S.cards[c.dataset.card].on));
    $$("[data-toggle]").forEach((t) => {
      const on = !!get(t.dataset.toggle);
      t.classList.toggle("on", on);
      t.setAttribute("aria-checked", String(on));
    });
    $$("[data-seg]").forEach((seg) => {
      const v = String(get(seg.dataset.seg));
      $$("button", seg).forEach((b) => b.classList.toggle("on", b.dataset.v === v));
    });
    $$("[data-when]").forEach((el) => {
      const [k, v] = el.dataset.when.split("=");
      el.hidden = String(get(k)) !== v;
    });
    $$("#recipeGrid button").forEach((b) => b.classList.toggle("on", b.dataset.recipe === S.cards.color.recipe));
    const pct = Math.round((S.cards.color.strength ?? 1) * 100);
    $("#strength").value = String(pct);
    $("#strengthOut").textContent = `${pct}%`;

    const fps = S.file?.info?.fps;
    const smooth = S.cards.smooth;
    let note;
    if (smooth.mode === "protect") {
      note = fps
        ? fps >= 45
          ? `المصدر ${fps} فريم: ستُضاعف دقة timescale (x${fps >= 100 ? 4 : 2}) مع موازنة stts، والمدة ومعدل الفريمات يبقيان كما هما.`
          : `المصدر ${fps} فريم: لا تحتاج دقة الوقت مضاعفة. لرفع الفريمات اختر التوليد بالذكاء الاصطناعي.`
        : "يحافظ على فريمات المصدر كما هي ويوازن جداول الوقت.";
    } else {
      note = S.init.models.rife ? `يولّد فريمات حقيقية حتى ${smooth.targetFps} فريم.` : `نموذج RIFE غير موجود. ضعه باسم rife-v4.26.onnx في: ${S.init.models.folder}`;
    }
    $("#smoothNote").textContent = note;

    const m = S.init.models;
    $("#aiStatus").innerHTML = [
      `<span class="stat ${m.esrgan ? "gold" : ""}">Real-ESRGAN x2plus: ${m.esrgan ? "جاهز" : "غير موجود"}</span>`,
      `<span class="stat ${m.rife ? "gold" : ""}">RIFE v4.26: ${m.rife ? "جاهز" : "غير موجود"}</span>`,
      `<span class="stat">${S.init.gpu.platform === "win32" ? "DirectML ثم CPU" : "CPU"}</span>`,
      `<span class="stat">Tile 512px</span>`,
    ].join("");
    renderActions();
  }

  function renderSource() {
    const f = S.file;
    $("#sourceEmpty").hidden = !!f;
    $("#sourceInfo").hidden = !f;
    if (!f) return;
    const i = f.info;
    $("#srcName").textContent = f.name;
    const mb = (i.size / 1048576).toFixed(1);
    $("#srcStats").innerHTML = [
      `${i.width}x${i.height}`,
      `${i.fps} fps`,
      `${i.videoCodec}${i.profile ? " " + i.profile : ""}`,
      i.bitrate ? `${(i.bitrate / 1e6).toFixed(1)} Mbps` : null,
      `${i.duration.toFixed(1)} s`,
      `${mb} MB`,
      i.hasAudio ? `audio ${i.audio[0].codec}` : "no audio",
      i.colorTransfer && /2084|b67/.test(i.colorTransfer) ? "HDR" : null,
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
    $("#report").scrollIntoView({ behavior: "smooth", block: "start" });
  }

  function setProgress(p, text) {
    $("#progress").hidden = p === null;
    if (p === null) return;
    $("#progressFill").style.width = `${Math.round(p * 100)}%`;
    if (text !== undefined) $("#progressText").dataset.stage = text;
    $("#progressText").textContent = `${$("#progressText").dataset.stage || ""} · ${Math.round(p * 100)}%`;
  }

  /* ---------------------------------------------------------------- events */
  function bind() {
    $$(".preset").forEach((b) =>
      b.addEventListener("click", () => {
        S.preset = b.dataset.preset;
        S.cards = clone(S.presets[S.preset]);
        api.saveSettings({ playerName: $("#playerName").value, preset: S.preset });
        renderCards();
      }),
    );

    $$("[data-toggle]").forEach((t) =>
      t.addEventListener("click", (e) => {
        e.preventDefault();
        const k = t.dataset.toggle;
        set(k, !get(k));
        if (k === "upscale.on" && S.cards.upscale.on && !S.init.models.esrgan) {
          toast(`نموذج Real-ESRGAN غير موجود. ضعه باسم realesrgan-x2plus-fp16.onnx في: ${S.init.models.folder}`, true);
        }
        renderCards();
      }),
    );

    $$("[data-seg]").forEach((seg) =>
      seg.addEventListener("click", (e) => {
        const b = e.target.closest("button[data-v]");
        if (!b) return;
        const cur = get(seg.dataset.seg);
        set(seg.dataset.seg, typeof cur === "number" ? Number(b.dataset.v) : b.dataset.v);
        if (seg.dataset.seg === "smooth.mode" && b.dataset.v === "protect") S.cards.smooth.motionBlur = false;
        renderCards();
      }),
    );

    $("#recipeGrid").innerHTML = Object.entries(S.init.recipes)
      .map(([id, label]) => `<button data-recipe="${esc(id)}">${esc(label)}</button>`)
      .join("");
    $("#recipeGrid").addEventListener("click", (e) => {
      const b = e.target.closest("button[data-recipe]");
      if (!b) return;
      S.cards.color.recipe = b.dataset.recipe;
      renderCards();
    });

    $("#strength").addEventListener("input", (e) => {
      S.cards.color.strength = Number(e.target.value) / 100;
      $("#strengthOut").textContent = `${e.target.value}%`;
      $("#customBadge").hidden = matchesPreset();
      $$(".preset").forEach((p) => p.classList.toggle("on", p.dataset.preset === S.preset && matchesPreset()));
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
      nameTimer = setTimeout(() => api.saveSettings({ playerName: $("#playerName").value, preset: S.preset }), 400);
    });

    $("[data-open='licenseDlg']").addEventListener("click", () => {
      $("#licenseError").textContent = "";
      $("#licenseDlg").showModal();
    });
    $("#btnActivate").addEventListener("click", async (e) => {
      e.preventDefault();
      $("#licenseError").textContent = "";
      const r = await api.activate($("#licenseKey").value);
      if (r.ok) {
        renderLicense(r.status);
        $("#licenseDlg").close();
        toast("تم تفعيل سَطر ستوديو");
      } else {
        $("#licenseError").textContent = r.message;
      }
    });

    $("#btnImport").addEventListener("click", async () => {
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
    });

    $("#btnPreview").addEventListener("click", async () => {
      const video = $("#phoneVideo");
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
      const on = !e.currentTarget.classList.contains("on");
      e.currentTarget.classList.toggle("on", on);
      e.currentTarget.setAttribute("aria-checked", String(on));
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
          toast("تم التصدير والحفظ");
        }
      } catch (e) {
        toast(e.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, ""), true);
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
    api.onStage(({ stage }) => setProgress(Number(($("#progressFill").style.width || "0").replace("%", "")) / 100, STAGES[stage] || stage));
    api.onLicense((l) => renderLicense(l));
    api.onUpdate((u) => {
      const chip = $("#updateChip");
      chip.hidden = false;
      chip.classList.toggle("on", u.state === "ready");
      chip.textContent =
        u.state === "ready" ? `تثبيت التحديث ${u.version}` : u.state === "downloading" ? `تنزيل التحديث ${u.percent}%` : u.state === "available" ? `تحديث ${u.version} متاح` : "تعذر التحديث";
      chip.onclick = u.state === "ready" ? () => api.installUpdate() : null;
    });
  }

  async function boot() {
    S.init = await api.init();
    if (S.init.presets) S.presets = S.init.presets;
    S.preset = S.init.settings.preset in S.presets ? S.init.settings.preset : "balanced";
    S.cards = clone(S.presets[S.preset]);
    $("#appVersion").textContent = `v${S.init.version}`;
    $("#playerName").value = S.init.settings.playerName || "";
    bind();
    renderLicense(S.init.license);
    renderSource();
    renderCards();
  }

  boot().catch((e) => toast(e.message, true));
})();
