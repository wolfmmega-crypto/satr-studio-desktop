// Studio layout (desktop): tier capsule, game recipes, card glow, telemetry and the gold progress bar.
// It reads state through window.SatrStudio and changes settings only through its setSetting.
(function () {
  "use strict";
  var $ = function (s) { return document.querySelector(s); };
  var $$ = function (s) { return Array.prototype.slice.call(document.querySelectorAll(s)); };
  function api() { return window.SatrStudio; }
  function set(changes) {
    var A = api(); if (!A) return;
    Object.keys(changes).forEach(function (k) { A.setSetting(k, changes[k]); });
  }

  // ------------------------------------------------------------ the three levels
  var TIERS = {
    fast:     { quality_preset: "fast", ai_upscale: "off", silk: "off", denoise_level: 0, container_boost: "auto" },
    balanced: { quality_preset: "balanced", ai_upscale: "off", silk: "off", denoise_level: 25, smart_sharpen: true, container_boost: "auto" },
    max:      { quality_preset: "max", ai_upscale: "fast", silk: "silk", denoise_level: 35, smart_sharpen: true, container_boost: "auto" }
  };
  function tierOf(s) {
    if (s.quality_preset === "max") return "max";
    if (s.quality_preset === "fast") return "fast";
    return "balanced";
  }

  // ------------------------------------------------------------ ten game recipes
  var RECIPES = [
    { id: "cod",       name: "Call of Duty",  sub: "حدة عالية",     s: { color_preset: "gaming", vibrance: 0.35, sharpen: 0.8, warmth: 0.02, gamma: 1, fps: 60 } },
    { id: "fortnite",  name: "Fortnite",      sub: "ألوان مشبعة",   s: { color_preset: "vivid", vibrance: 0.6, sharpen: 0.5, warmth: 0.04, gamma: 1.02, fps: 60 } },
    { id: "valorant",  name: "Valorant",      sub: "نقاء وتباين",   s: { color_preset: "crisp", vibrance: 0.3, sharpen: 0.7, warmth: -0.02, gamma: 1, fps: 60 } },
    { id: "pubg",      name: "PUBG Mobile",   sub: "تفاصيل البعيد", s: { color_preset: "crisp", vibrance: 0.25, sharpen: 0.9, warmth: 0, gamma: 1.04, fps: 60 } },
    { id: "fc",        name: "EA Sports FC",  sub: "عشب حي",        s: { color_preset: "vivid", vibrance: 0.4, sharpen: 0.5, warmth: 0.02, gamma: 1, fps: 60 } },
    { id: "minecraft", name: "Minecraft",     sub: "بكسل نظيف",     s: { color_preset: "none", vibrance: 0.3, sharpen: 0.3, warmth: 0, gamma: 1, fps: 60 } },
    { id: "gta",       name: "GTA V",         sub: "سينمائي دافئ",  s: { color_preset: "teal_orange", vibrance: 0.2, sharpen: 0.5, warmth: 0.06, gamma: 0.98, fps: 60 } },
    { id: "apex",      name: "Apex Legends",  sub: "حركة سريعة",    s: { color_preset: "gaming", vibrance: 0.35, sharpen: 0.7, warmth: 0, gamma: 1, fps: 60 } },
    { id: "freefire",  name: "Free Fire",     sub: "إضاءة أقوى",    s: { color_preset: "vivid", vibrance: 0.45, sharpen: 0.6, warmth: 0.03, gamma: 1.06, fps: 60 } },
    { id: "rocket",    name: "Rocket League", sub: "نيون ليلي",     s: { color_preset: "night", vibrance: 0.5, sharpen: 0.5, warmth: -0.04, gamma: 1, fps: 60 } }
  ];
  function recipeMatch(s, r) {
    return Object.keys(r.s).every(function (k) { return Number(s[k]) === Number(r.s[k]) || String(s[k]) === String(r.s[k]); });
  }
  function renderRecipes() {
    var box = $("#gameRecipes"); if (!box) return;
    box.innerHTML = RECIPES.map(function (r) {
      return '<button type="button" data-recipe="' + r.id + '"><b dir="ltr">' + r.name + "</b><small>" + r.sub + "</small></button>";
    }).join("");
    box.addEventListener("click", function (e) {
      var b = e.target.closest("[data-recipe]"); if (!b) return;
      var r = RECIPES.filter(function (x) { return x.id === b.dataset.recipe; })[0];
      if (r) set(r.s);
    });
  }

  // ------------------------------------------------------------ render
  function fps(v) { return v ? String(Math.round(v * 100) / 100) : "-"; }
  function text(sel, t) { var el = $(sel); if (el) el.textContent = t; }

  function render() {
    var A = api(); if (!A || !A.S) return;
    var S = A.S, s = S.settings || {};

    var t = tierOf(s);
    $$("#stTier [data-tier]").forEach(function (b) { b.setAttribute("aria-checked", String(b.dataset.tier === t)); });
    $$("#gameRecipes [data-recipe]").forEach(function (b) {
      var r = RECIPES.filter(function (x) { return x.id === b.dataset.recipe; })[0];
      b.classList.toggle("on", !!r && recipeMatch(s, r));
    });

    // a card glows while its engine is on
    var on = {
      cardShield: (s.container_boost || "off") !== "off" || !!s.quick_boost,
      cardMotion: (s.silk || "off") !== "off" || Number(s.fps || 0) >= 60,
      cardColor: (s.color_preset || "none") !== "none" || Number(s.vibrance || 0) !== 0,
      cardAI: (s.ai_upscale || "off") !== "off" || Number(s.denoise_level || 0) > 0 || !!s.smart_sharpen
    };
    Object.keys(on).forEach(function (id) { var el = document.getElementById(id); if (el) el.classList.toggle("is-on", on[id]); });

    var L = (S.app && S.app.license) || {};
    text("#stPlayer", L.customer || (A.web ? "وضع الويب" : "لاعب سَطر"));
    var lic = $("#stLicense");
    if (lic) {
      var plan = { lifetime: "ترخيص دائم", monthly: "ترخيص شهري", trial: "ترخيص تجريبي", custom: "ترخيص مخصص" }[L.plan] || (L.active ? "مفعّل" : "غير مفعّل");
      lic.textContent = A.web ? "نسخة الويب" : plan;
      lic.classList.toggle("is-off", !L.active);
    }

    // telemetry: the source and what the export will be
    var files = S.files || [];
    var f = files.filter(function (x) { return x.id === S.previewId && x.info; })[0]
         || files.filter(function (x) { return x.info && x.info.video; })[0];
    var v = f && f.info && f.info.video;
    var four = s.out_res === "2160";
    var W = four ? 2160 : 1080, H = four ? 3840 : 1920;
    var outFps = Number(s.fps || 0) || 60;
    var rate = four ? 18 : 13;
    text("#tmRes", (v ? v.width + "x" + v.height + " > " : "") + W + "x" + H);
    text("#tmFps", (v ? fps(v.fps) + " > " : "") + outFps);
    text("#tmRate", (v && v.bitrate ? (v.bitrate / 1e6).toFixed(1) + " > " : "") + rate + " Mbps");
    var keep = A.outScore({});
    if (v) keep = Math.max(keep, A.srcScore(v));
    text("#tmKeep", keep + "%");
    var kb = $("#tmKeepBar"); if (kb) kb.style.width = keep + "%";

    var stage = $("#stStage");
    if (stage) stage.classList.toggle("is-live", !!S.previewId);

    // gold progress while jobs run
    var jobs = S.jobs ? Array.from(S.jobs.values()) : [];
    var active = jobs.filter(function (j) { return j.status === "running" || j.status === "queued"; });
    var bar = $("#stProgress");
    if (bar) {
      var pct = active.length ? Math.round(active.reduce(function (a, j) { return a + (j.progress || 0); }, 0) / active.length) : 0;
      bar.classList.toggle("is-busy", active.length > 0);
      var fill = $("#stProgressFill"); if (fill) fill.style.width = pct + "%";
      text("#stProgressText", active.length ? "جاري المعالجة " + pct + "%" + (active.length > 1 ? " · " + active.length + " مقاطع" : "") : "جاهز للتصدير");
    }
  }

  // ------------------------------------------------------------ system status banner (set from the admin panel)
  function loadBanner() {
    var A = api(); if (!A || A.web) return;
    fetch("/api/status-banner", { cache: "no-store" })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (d) {
        var el = $("#stBanner"); if (!el || !d) return;
        el.textContent = d.text || "";
        el.classList.toggle("hidden", !d.text);
      })
      .catch(function () { /* offline: keep the last state */ });
  }

  function bind() {
    renderRecipes();
    var tier = $("#stTier");
    if (tier) tier.addEventListener("click", function (e) {
      var b = e.target.closest("[data-tier]"); if (b) set(TIERS[b.dataset.tier]);
    });
    var raf = 0;
    window.addEventListener("satr:state", function () {
      if (raf) return;
      raf = requestAnimationFrame(function () { raf = 0; render(); });
    });
    setTimeout(render, 300);
    setTimeout(loadBanner, 1500);
    setInterval(loadBanner, 10 * 60 * 1000);
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", bind); else bind();
})();
