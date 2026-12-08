/*
 * Satr floating card on TikTok Studio upload pages (isolated world).
 *   a) Pre-flight Quality Radar: reads the first 768 KB of the chosen file (plus moov if it sits at the end)
 *      and shows a score out of 100 with the expected quality acceptance.
 *   b) Post-upload CDN verification: inject.js (MAIN world) forwards play URLs from TikTok's API responses;
 *      the background worker reads the real Content-Length and the card shows how much quality was kept.
 *   c) Preview filter blocking (content.css) and automatic Upload HD.
 */
(() => {
  "use strict";
  if (window.__satrCard) return;
  window.__satrCard = true;

  const Radar = globalThis.SatrRadar;
  const UPLOAD_PATH = /\/(tiktokstudio|creator-center)\/upload/;
  const state = {
    settings: { hd: true, noFilters: true, card: true },
    license: null,
    file: null,
    radar: null,
    radarBusy: false,
    armedAt: 0,
    verify: { state: "idle" },
    hd: "pending",
    collapsed: false,
    pos: null,
    triedUrls: new Set(),
  };

  /* ------------------------------------------------------------ settings */
  async function loadSettings() {
    const { settings, cardPos, cardCollapsed } = await chrome.storage.local.get(["settings", "cardPos", "cardCollapsed"]);
    if (settings) state.settings = { ...state.settings, ...settings };
    state.pos = cardPos || null;
    state.collapsed = !!cardCollapsed;
    applyFilterBlock();
  }
  chrome.storage.onChanged.addListener((changes) => {
    if (changes.settings) {
      state.settings = { ...state.settings, ...changes.settings.newValue };
      applyFilterBlock();
      render();
    }
    if (changes.license) refreshLicense();
  });
  function applyFilterBlock() {
    document.documentElement.classList.toggle("satr-nofilter", !!state.settings.noFilters);
  }
  async function refreshLicense() {
    state.license = await chrome.runtime.sendMessage({ type: "license:status" }).catch(() => null);
    render();
  }

  /* ------------------------------------------------------------ Upload HD */
  function enableHD() {
    const selectors = ['[data-e2e="upload_hd_toggle"] input[type="checkbox"]', '[class*="upload-hd" i] input[type="checkbox"]', '[class*="hd-switch" i] input[type="checkbox"]'];
    for (const sel of selectors) {
      for (const el of document.querySelectorAll(sel)) {
        if (!el.checked) el.click();
        return true;
      }
    }
    for (const lbl of document.querySelectorAll("label, [role=switch], span, div")) {
      if (lbl.children.length > 6) continue;
      const t = (lbl.textContent || "").trim().toLowerCase();
      if (t.length > 60 || !/(upload hd|high quality upload|hd upload|رفع بدقة عالية|تحميل عالي الدقة)/.test(t)) continue;
      const sw = lbl.closest("label, [role=switch]") || lbl;
      const cb = sw.querySelector('input[type="checkbox"]') || lbl.parentElement?.querySelector('input[type="checkbox"]');
      if (cb) {
        if (!cb.checked) cb.click();
        return true;
      }
      const role = sw.matches("[role=switch]") ? sw : sw.querySelector("[role=switch]");
      if (role) {
        if (role.getAttribute("aria-checked") !== "true") role.click();
        return true;
      }
    }
    return false;
  }
  let hdTries = 0;
  function tickHD() {
    if (!state.settings.hd || !UPLOAD_PATH.test(location.pathname) || state.hd === "on") return;
    if (enableHD()) {
      state.hd = "on";
      render();
    } else if (++hdTries > 40 && state.hd !== "missing") {
      state.hd = "missing";
      render();
    }
  }

  /* ------------------------------------------------------------ radar */
  async function runRadar(file) {
    if (!file || !/^video\/|\.(mp4|mov|m4v)$/i.test(file.type || file.name)) return;
    state.file = { name: file.name, size: file.size };
    state.radar = null;
    state.radarBusy = true;
    state.verify = { state: "waiting" };
    state.triedUrls.clear();
    render();
    try {
      const read = async (s, e) => new Uint8Array(await file.slice(s, e).arrayBuffer());
      state.radar = await Radar.analyze(read, file.size);
    } catch (e) {
      state.radar = { ok: false, score: 0, verdict: `تعذر فحص الملف: ${e.message}`, tone: "bad", items: [], tips: [] };
    }
    state.radarBusy = false;
    render();
  }
  document.addEventListener(
    "change",
    (e) => {
      const t = e.target;
      if (t instanceof HTMLInputElement && t.type === "file" && t.files?.[0]) runRadar(t.files[0]);
    },
    true,
  );
  document.addEventListener("drop", (e) => {
    const f = e.dataTransfer?.files?.[0];
    if (f) runRadar(f);
  }, true);

  /* ------------------------------------------------------------ post + CDN verification */
  document.addEventListener(
    "click",
    (e) => {
      const btn = e.target.closest?.('button, [role="button"]');
      if (!btn) return;
      const text = (btn.textContent || "").trim().toLowerCase();
      const e2e = btn.getAttribute("data-e2e") || "";
      if (/post_video|publish/.test(e2e) || /^(post|publish|نشر|انشر)$/.test(text)) {
        state.armedAt = Date.now();
        if (state.verify.state !== "done") state.verify = { state: "posting" };
        render();
      }
    },
    true,
  );

  window.addEventListener("message", (e) => {
    if (e.source !== window || e.data?.source !== "satr-main" || e.data.type !== "play-urls") return;
    if (!state.file || !state.armedAt || e.data.at < state.armedAt - 1000) return;
    verify(e.data.urls);
  });

  async function verify(urls) {
    if (state.verify.state === "checking" || state.verify.state === "done") return;
    const fresh = urls.filter((u) => !state.triedUrls.has(u));
    if (!fresh.length) return;
    state.verify = { state: "checking" };
    render();
    let lastError = "";
    for (const url of fresh) {
      state.triedUrls.add(url);
      const r = await chrome.runtime.sendMessage({ type: "cdn:size", url }).catch((err) => ({ ok: false, error: err.message }));
      if (r?.ok && r.bytes > 1024) {
        const ret = Radar.retention({ sourceBytes: state.file.size, cdnBytes: r.bytes, duration: state.radar?.metrics?.duration || 0 });
        state.verify = { state: "done", cdnBytes: r.bytes, ret, host: new URL(url).hostname };
        render();
        return;
      }
      lastError = r?.error || "";
    }
    state.verify = { state: "error", error: lastError || "تعذر قراءة حجم الملف من سيرفر تيك توك" };
    render();
  }

  /* ------------------------------------------------------------ status for the popup */
  chrome.runtime.onMessage.addListener((msg, _s, reply) => {
    if (msg?.type !== "status") return;
    reply({
      alive: true,
      upload: UPLOAD_PATH.test(location.pathname),
      hd: state.hd,
      radar: state.radar ? { score: state.radar.score, verdict: state.radar.verdict, file: state.file?.name } : null,
      verify: state.verify.state === "done" ? { pct: state.verify.ret?.pct } : { state: state.verify.state },
    });
  });

  /* ------------------------------------------------------------ card UI (shadow DOM) */
  const CSS = `
  :host { all: initial; }
  .card { position: fixed; right: 20px; bottom: 20px; z-index: 2147483000; width: 320px; direction: rtl;
    font-family: "Satr Readex", -apple-system, "Segoe UI", Tahoma, sans-serif; font-size: 13px; line-height: 1.6;
    color: #F5F5F5; background: #121212; border: 1px solid #242424; border-radius: 16px; overflow: hidden;
    box-shadow: 0 12px 40px rgba(0,0,0,.45); }
  .head { display: flex; align-items: center; gap: 10px; padding: 12px 14px; border-bottom: 1px solid #242424; cursor: grab; user-select: none; touch-action: none; }
  .card.collapsed .head { border-bottom: 0; }
  .head img { width: 22px; height: 22px; }
  .title { font-weight: 600; font-size: 13.5px; }
  .lic { margin-inline-start: auto; font-size: 11px; color: #8C8C8C; display: flex; align-items: center; gap: 6px; }
  .dot { width: 6px; height: 6px; border-radius: 50%; background: #5C5C5C; }
  .lic.on .dot { background: #D4AF37; }
  button { font: inherit; color: inherit; background: none; border: 0; cursor: pointer; padding: 0; }
  .min { width: 24px; height: 24px; border-radius: 50%; color: #8C8C8C; display: grid; place-items: center; }
  .min:hover { background: #1b1b1b; color: #F5F5F5; }
  .body { padding: 14px; display: flex; flex-direction: column; gap: 14px; }
  .card.collapsed .body { display: none; }
  .section { display: flex; flex-direction: column; gap: 10px; }
  .label { font-size: 11px; color: #8C8C8C; }
  .score { display: flex; align-items: center; gap: 14px; }
  .ring { width: 64px; height: 64px; flex-shrink: 0; position: relative; }
  .ring svg { transform: rotate(-90deg); }
  .ring span { position: absolute; inset: 0; display: grid; place-items: center; font-size: 18px; font-weight: 600; direction: ltr; }
  .verdict { font-size: 12.5px; }
  .file { font-size: 11px; color: #8C8C8C; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 210px; direction: ltr; text-align: right; }
  .items { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; }
  .item { border: 1px solid #242424; border-radius: 10px; padding: 6px 8px; display: flex; flex-direction: column; }
  .item b { font-weight: 400; font-size: 10.5px; color: #8C8C8C; }
  .item i { font-style: normal; font-size: 12px; direction: ltr; text-align: right; }
  .item.ok i { color: #D4AF37; }
  .tips { margin: 0; padding-inline-start: 16px; color: #BDBDBD; font-size: 11.5px; }
  .empty { color: #8C8C8C; font-size: 12px; }
  .bar { height: 3px; border-radius: 3px; background: #242424; overflow: hidden; }
  .bar div { height: 100%; background: #D4AF37; }
  .row { display: flex; justify-content: space-between; font-size: 12px; }
  .row span:last-child { direction: ltr; color: #BDBDBD; }
  .good { color: #D4AF37; } .mid { color: #E0C46C; } .bad { color: #E5766E; }
  .chips { display: flex; gap: 6px; flex-wrap: wrap; }
  .chip { font-size: 11px; border: 1px solid #242424; border-radius: 999px; padding: 2px 10px; color: #8C8C8C; }
  .chip.on { color: #D4AF37; border-color: #4a4127; }
  `;

  let host, root;
  function mount() {
    if (host || !UPLOAD_PATH.test(location.pathname) || !state.settings.card) return;
    host = document.createElement("satr-card");
    root = host.attachShadow({ mode: "open" });
    (document.body || document.documentElement).appendChild(host);
    render();
  }
  function unmount() {
    host?.remove();
    host = null;
    root = null;
  }

  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const mb = (b) => `${(b / 1048576).toFixed(1)} MB`;

  function ring(score, tone) {
    const r = 28;
    const c = 2 * Math.PI * r;
    const color = tone === "bad" ? "#E5766E" : tone === "mid" ? "#E0C46C" : "#D4AF37";
    return `<div class="ring"><svg width="64" height="64"><circle cx="32" cy="32" r="${r}" stroke="#242424" stroke-width="4" fill="none"/>
      <circle cx="32" cy="32" r="${r}" stroke="${color}" stroke-width="4" fill="none" stroke-linecap="round" stroke-dasharray="${(c * score) / 100} ${c}"/></svg><span>${score}</span></div>`;
  }

  function radarHtml() {
    if (state.radarBusy) return `<div class="empty">جاري فحص أول 768KB من الملف...</div>`;
    if (!state.radar) return `<div class="empty">اختر الفيديو في صفحة الرفع وسيظهر تقييم الجودة فوراً.</div>`;
    const r = state.radar;
    return `
      <div class="score">${ring(r.score, r.tone)}<div><div class="verdict ${r.tone}">${esc(r.verdict)}</div><div class="file">${esc(state.file?.name)}</div></div></div>
      ${r.items.length ? `<div class="items">${r.items.map((i) => `<div class="item ${i.ok ? "ok" : ""}"><b>${esc(i.label)}</b><i>${esc(i.value)}</i></div>`).join("")}</div>` : ""}
      ${r.tips.length ? `<ul class="tips">${r.tips.map((t) => `<li>${esc(t)}</li>`).join("")}</ul>` : ""}`;
  }

  function verifyHtml() {
    const v = state.verify;
    if (!state.file) return `<div class="empty">بعد النشر يُقرأ حجم الفيديو الفعلي من سيرفر تيك توك.</div>`;
    if (v.state === "waiting" || v.state === "idle") return `<div class="empty">بانتظار النشر...</div>`;
    if (v.state === "posting") return `<div class="empty">تم الضغط على نشر، بانتظار رابط التشغيل من تيك توك...</div>`;
    if (v.state === "checking") return `<div class="empty">جاري قراءة الحجم الفعلي من سيرفر تيك توك...</div>`;
    if (v.state === "error") return `<div class="empty bad">${esc(v.error)}</div>`;
    const r = v.ret;
    return `
      <div class="row"><span class="${r.tone}">${esc(r.label)}</span><span class="${r.tone}">${r.pct}%</span></div>
      <div class="bar"><div style="width:${r.pct}%"></div></div>
      <div class="row"><span>حجم ملفك</span><span>${mb(state.file.size)}${r.sourceMbps ? ` · ${r.sourceMbps.toFixed(1)} Mbps` : ""}</span></div>
      <div class="row"><span>على سيرفر تيك توك</span><span>${mb(v.cdnBytes)}${r.cdnMbps ? ` · ${r.cdnMbps.toFixed(1)} Mbps` : ""}</span></div>`;
  }

  function render() {
    if (!root) return;
    const lic = state.license;
    const hdLabel = !state.settings.hd ? "Upload HD يدوي" : state.hd === "on" ? "Upload HD مفعّل" : state.hd === "missing" ? "Upload HD غير موجود" : "Upload HD...";
    const posStyle = state.pos ? `left:${state.pos.x}px;top:${state.pos.y}px;right:auto;bottom:auto` : "";
    root.innerHTML = `<style>${CSS}</style>
      <div class="card ${state.collapsed ? "collapsed" : ""}" style="${posStyle}" role="complementary" aria-label="سَطر ستوديو">
        <div class="head">
          <img src="${chrome.runtime.getURL("logo.svg")}" alt="">
          <span class="title">سَطر ستوديو</span>
          <span class="lic ${lic?.active ? "on" : ""}"><span class="dot"></span>${lic?.active ? "مفعّل" : "غير مفعّل"}</span>
          <button class="min" data-act="min" aria-label="${state.collapsed ? "توسيع" : "تصغير"}">${state.collapsed ? "+" : "−"}</button>
        </div>
        <div class="body">
          <div class="section"><span class="label">رادار الجودة قبل الرفع</span>${radarHtml()}</div>
          <div class="section"><span class="label">فاحص ما بعد النشر</span>${verifyHtml()}</div>
          <div class="chips"><span class="chip ${state.hd === "on" ? "on" : ""}">${hdLabel}</span><span class="chip ${state.settings.noFilters ? "on" : ""}">${state.settings.noFilters ? "فلاتر المعاينة محظورة" : "فلاتر المعاينة مسموحة"}</span></div>
        </div>
      </div>`;
    root.querySelector('[data-act="min"]').addEventListener("click", () => {
      state.collapsed = !state.collapsed;
      chrome.storage.local.set({ cardCollapsed: state.collapsed });
      render();
    });
    enableDrag(root.querySelector(".card"), root.querySelector(".head"));
  }

  /** Drag the card by its header so it never sits on top of TikTok's own buttons; the spot is remembered. */
  function enableDrag(card, handle) {
    handle.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 || e.target.closest("button")) return;
      const r = card.getBoundingClientRect();
      const dx = e.clientX - r.left;
      const dy = e.clientY - r.top;
      handle.setPointerCapture(e.pointerId);
      handle.style.cursor = "grabbing";
      const move = (ev) => {
        const x = Math.min(Math.max(0, ev.clientX - dx), window.innerWidth - r.width);
        const y = Math.min(Math.max(0, ev.clientY - dy), window.innerHeight - 48);
        Object.assign(card.style, { left: `${x}px`, top: `${y}px`, right: "auto", bottom: "auto" });
        state.pos = { x: Math.round(x), y: Math.round(y) };
      };
      const up = () => {
        handle.removeEventListener("pointermove", move);
        handle.style.cursor = "";
        if (state.pos) chrome.storage.local.set({ cardPos: state.pos });
      };
      handle.addEventListener("pointermove", move);
      handle.addEventListener("pointerup", up, { once: true });
      handle.addEventListener("pointercancel", up, { once: true });
    });
  }

  /* ------------------------------------------------------------ lifecycle (TikTok Studio is a SPA) */
  let lastPath = "";
  function tick() {
    if (location.pathname !== lastPath) {
      lastPath = location.pathname;
      hdTries = 0;
      if (state.hd !== "on") state.hd = "pending";
    }
    if (UPLOAD_PATH.test(location.pathname) && state.settings.card) mount();
    else unmount();
    tickHD();
  }

  async function start() {
    await loadSettings();
    await refreshLicense();
    tick();
    setInterval(tick, 1000);
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start, { once: true });
  else start();
})();
