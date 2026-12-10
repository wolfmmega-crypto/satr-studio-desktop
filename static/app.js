(() => {
  "use strict";

  // iOS Safari opens a <video> without these as a full-screen player or a download; every video gets them.
  const IS_IOS = /iP(hone|ad|od)/.test(navigator.platform || navigator.userAgent) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  const IS_MOBILE = IS_IOS || /Android|Mobi/i.test(navigator.userAgent);
  // WebCodecs (iOS 26+ and current desktop browsers). Without it the browser path is the fast shield only.
  const HAS_WEBCODECS = typeof VideoDecoder !== "undefined" && typeof VideoEncoder !== "undefined";
  function inlineVideo(v) {
    v.muted = true;
    v.defaultMuted = true;
    v.playsInline = true;
    v.setAttribute("playsinline", "");
    v.setAttribute("webkit-playsinline", "");
    v.setAttribute("muted", "");
    if (!v.getAttribute("preload")) v.setAttribute("preload", "metadata");
    return v;
  }
  // Blob URLs are attached through <source> followed by load(), the path iOS Safari handles reliably.
  function setVideoSource(v, url, type = "video/mp4") {
    v.removeAttribute("src");
    v.querySelectorAll("source").forEach((s) => s.remove());
    const s = document.createElement("source");
    s.type = type; s.src = url;
    v.append(s);
    v.load();
    return s;
  }
  const PV_MSG = {
    decode: "تعذر فك ترميز الفيديو. جرّب تصديره بصيغة MP4/H.264",
    unsupported: "المتصفح لا يدعم معاينة هذا النوع من الملفات. استخدم تطبيق الملفات لرفع فيديو MP4",
    license: "فشل التحقق من الترخيص. تأكد من اتصالك ثم أعد المحاولة",
    network: "انقطع تحميل الفيديو. تأكد من اتصالك ثم أعد المحاولة",
    aborted: "توقف تحميل الفيديو قبل اكتماله. أعد المحاولة",
  };
  // MediaError.code: 1 aborted, 2 network, 3 decode, 4 source not supported
  const mediaErrorMessage = (err) => ({ 1: PV_MSG.aborted, 2: PV_MSG.network, 3: PV_MSG.decode }[err?.code] || PV_MSG.unsupported);
  function onVideoError(v, report) {
    v.addEventListener("error", (e) => report(e.target.tagName === "SOURCE" ? PV_MSG.unsupported : mediaErrorMessage(v.error)), true);
    // a codec the browser can't decode (HEVC/10-bit on some browsers) can open with sound but no picture
    v.addEventListener("loadedmetadata", () => { if (!v.videoWidth) report(PV_MSG.decode); });
  }
  new MutationObserver((muts) => {
    for (const m of muts) for (const n of m.addedNodes) {
      if (n.nodeType !== 1) continue;
      if (n.tagName === "VIDEO") inlineVideo(n);
      else n.querySelectorAll?.("video").forEach(inlineVideo);
    }
  }).observe(document.documentElement, { childList: true, subtree: true });
  document.querySelectorAll("video").forEach(inlineVideo);

  const S = {
    app: null,          // name, price, purchase_url, license
    system: null,
    presets: [],
    settings: {},
    files: [],          // {id, name, info, blobUrl, uploading, progress, error}
    selected: new Set(),
    jobs: new Map(),
    tiktok: { linked: false },
    previewId: null,
  };

  const LOOKS = [
    { id: "none", name: "بدون", en: "Original", sw: "linear-gradient(135deg,#3b4252,#6b7280)" },
    { id: "gaming", name: "ألعاب مشبع", en: "Gaming Vibrant", sw: "linear-gradient(135deg,#ff2bd6,#7c3aed 45%,#00e5ff)" },
    { id: "teal_orange", name: "سينمائي دافئ", en: "Teal & Orange", sw: "linear-gradient(135deg,#0f766e,#14b8a6 40%,#fb923c 75%,#f97316)" },
    { id: "crisp", name: "نقاء طبيعي", en: "Crisp Clean", sw: "linear-gradient(135deg,#e0f2fe,#93c5fd 50%,#f8fafc)" },
    { id: "moody", name: "داكن فخم", en: "Dark Moody", sw: "linear-gradient(135deg,#0b1020,#1e1b4b 55%,#4c1d95)" },
    { id: "vivid", name: "ألوان حيّة", en: "Vivid Pop", sw: "linear-gradient(135deg,#f43f5e,#f59e0b 50%,#22c55e)" },
    { id: "golden", name: "ساعة ذهبية", en: "Golden Hour", sw: "linear-gradient(135deg,#7c2d12,#f59e0b 55%,#fde68a)" },
    { id: "night", name: "ليلي بارد", en: "Cool Night", sw: "linear-gradient(135deg,#020617,#1d4ed8 55%,#67e8f9)" },
    { id: "bw", name: "أبيض وأسود", en: "Black & White", sw: "linear-gradient(135deg,#0a0a0a,#737373 50%,#fafafa)" },
    { id: "pastel", name: "ناعم باستيل", en: "Soft Pastel", sw: "linear-gradient(135deg,#fbcfe8,#c7d2fe 50%,#bbf7d0)" },
  ];
  const BROADCAST_MODES = ["broadcast60", "broadcast30"];
  const KEEP_ON_PRESET = ["hifi60", "color_preset", "motion_blur", "auto_post", "post_mode", "caption", "fit_mode", "ai_upscale", "silk", "container_boost", "quick_boost", "fps_engine", "satr_workflow"];
  const ENGINE_LABELS = { off: "", auto: "تلقائي ذكي", obx: "OBX Stealth", max: "Max", safe: "Safe" };
  let WEB_MODE = false;

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const icon = (id, cls = "ico") => `<svg class="${cls}"><use href="#i-${id}"/></svg>`;

  const fmtBytes = (b) => {
    if (!b && b !== 0) return "—";
    const u = ["B", "KB", "MB", "GB"];
    let i = 0, n = b;
    while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
    return `${n.toFixed(n >= 100 || i === 0 ? 0 : 1)} ${u[i]}`;
  };
  const fmtDur = (s) => {
    if (s == null || !isFinite(s)) return "—";
    s = Math.max(0, Math.round(s));
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
    return (h ? `${h}:${String(m).padStart(2, "0")}` : `${m}`) + `:${String(sec).padStart(2, "0")}`;
  };
  const fmtMbps = (bps) => (bps ? `${(bps / 1e6).toFixed(bps >= 1e7 ? 1 : 2)} Mbps` : "—");
  const fmtFps = (f) => (f ? `${+(+f).toFixed(2)} fps` : "—");
  const codecName = (c) => ({ h264: "H.264", hevc: "HEVC", vp9: "VP9", av1: "AV1", prores: "ProRes", mpeg4: "MPEG-4" }[c] || (c || "—").toUpperCase());
  const resLabel = (w) => ({ 720: "720p", 1080: "1080p", 1440: "2K", 2160: "4K" }[w] || `${w}p`);


  // ---- "فحص الملف": is this file ready for TikTok?  p = {width,height,fps,tbr,codec,bitrate,pix,size,duration}
  function tiktokReport(p) {
    const out = [];
    const add = (ok, k, v, tip) => out.push({ ok, k, v, tip });
    const short = Math.min(p.width, p.height);
    add(short >= 1080 ? "ok" : short >= 720 ? "warn" : "bad", "الدقة", `${p.width}×${p.height}`,
      short >= 1080 ? "" : "تيك توك يعطي أفضل جودة من 1080p وفوق");
    add(p.height > p.width ? "ok" : "warn", "الاتجاه", p.height > p.width ? "طولي 9:16" : "عرضي", p.height > p.width ? "" : "حوّله 9:16 عشان يعبي الشاشة");
    const f = p.fps || 0;
    add(f >= 59 && f <= 61 ? "ok" : f >= 29 && f <= 31 ? "warn" : f > 61 ? "warn" : "bad", "الفريمات", `${+f.toFixed(2)} fps`,
      f > 61 ? "تيك توك يعرض 60 بس: الزيادة يضغطها بطريقته" : f >= 59 && f <= 61 ? "" : "60 ثابت أنعم شي");
    const cfr = !p.tbr || Math.abs(p.tbr - f) < 0.6;
    add(cfr ? "ok" : "warn", "ثبات الفريمات", cfr ? "ثابتة (CFR)" : "متغيرة (VFR)", cfr ? "" : "الفريمات المتغيرة تتقطع: عالجه في سَطر");
    const c = (p.codec || "").toLowerCase();
    add(c === "h264" ? "ok" : c === "hevc" ? "warn" : "bad", "الترميز", c.toUpperCase() || "?", c === "h264" ? "" : "H.264 أضمن شي لتيك توك");
    const mb = (p.bitrate || 0) / 1e6;
    add(!mb ? "warn" : mb >= 8 && mb <= 40 ? "ok" : "warn", "البت ريت", mb ? `${mb.toFixed(1)} Mbps` : "غير معروف",
      !mb || (mb >= 8 && mb <= 40) ? "" : mb < 8 ? "قليل: التفاصيل بتضيع" : "كبير وايد: الرفع يطول بدون فايدة");
    if (p.pix) add(/^yuv420p$|^nv12$/.test(p.pix) ? "ok" : "warn", "الألوان", p.pix, /^yuv420p$|^nv12$/.test(p.pix) ? "" : "10-bit/HDR: تيك توك يحوّله ويغير الألوان");
    return out;
  }
  function renderReport(box, items, sizeText) {
    const bad = items.filter((i) => i.ok !== "ok").length;
    const mark = { ok: '<i class="mk mk-ok"></i>', warn: '<i class="mk mk-warn"></i>', bad: '<i class="mk mk-bad"></i>' };
    box.innerHTML = `<p class="chk-verdict ${bad ? "warn" : "ok"}">${bad ? `فيه ${bad} ملاحظة قبل الرفع` : "جاهز للرفع على تيك توك"}${sizeText ? ` · <span dir="ltr">${sizeText}</span>` : ""}</p>` +
      `<ul class="chk-list">${items.map((i) => `<li><span>${mark[i.ok]}</span><b>${i.k}</b><span dir="ltr">${i.v}</span>${i.tip ? `<em>${i.tip}</em>` : ""}</li>`).join("")}</ul>`;
  }
  
  function toast(msg, type = "info") {
    const tone = { info: "", ok: "border-emerald-300/30", err: "border-rose-300/40" }[type];
    const el = document.createElement("div");
    el.className = `lg lg-sm modal-in ${tone} max-w-sm px-4 py-3 text-sm text-slate-100`;
    el.textContent = msg;
    $("#toasts").appendChild(el);
    setTimeout(() => { el.style.transition = "opacity .4s"; el.style.opacity = "0"; }, 3600);
    setTimeout(() => el.remove(), 4100);
  }

  async function api(path, opts = {}) {
    const res = await fetch(path, { headers: { "Content-Type": "application/json" }, ...opts });
    if (res.status === 402) { lockApp(); throw new Error("الاشتراك غير مفعّل"); }
    let data = null;
    const ct = res.headers.get("content-type") || "";
    if (ct.includes("json")) { try { data = await res.json(); } catch { /* empty */ } }
    if (!res.ok) throw new Error((data && (data.detail?.[0]?.msg || data.detail)) || `HTTP ${res.status}`);
    return data ?? res;
  }

  // ===================================================== glass interactions
  function bindSpecular() {
    let last = null;
    document.addEventListener("pointermove", (e) => {
      const el = e.target.closest?.(".lg, .btn-cta");
      if (last && last !== el) last.style.setProperty("--spec", "0");
      if (!el) { last = null; return; }
      const r = el.getBoundingClientRect();
      el.style.setProperty("--mx", `${e.clientX - r.left}px`);
      el.style.setProperty("--my", `${e.clientY - r.top}px`);
      el.style.setProperty("--spec", "1");
      last = el;
    }, { passive: true });
    document.addEventListener("pointerleave", () => last && last.style.setProperty("--spec", "0"));
  }

  function fillRange(el) {
    const p = ((el.value - el.min) / (el.max - el.min)) * 100;
    el.style.setProperty("--p", `${p}%`);
  }

  // before/after slider: before on the left, after on the right
  function bindCompare(el, i = 0) {
    if (!el || el.dataset.bound) return;
    el.dataset.bound = "1";
    el.style.setProperty("--pos", "50%");
    let drag = false, userUntil = 0, visible = true;
    const put = (p) => { el.style.setProperty("--pos", `${p}%`); el._pos = p / 100; };
    const set = (x) => {
      const r = el.getBoundingClientRect();
      put(Math.max(0, Math.min(100, ((x - r.left) / r.width) * 100)));
      userUntil = performance.now() + 3500; // the sweep comes back after a short pause
    };
    el._pos = 0.5;
    el.addEventListener("pointerdown", (e) => { drag = true; el.setPointerCapture(e.pointerId); set(e.clientX); });
    el.addEventListener("pointermove", (e) => { if (e.buttons || e.pointerType === "mouse") set(e.clientX); });
    el.addEventListener("pointerup", () => { drag = false; });
    el.addEventListener("pointercancel", () => { drag = false; });
    new IntersectionObserver(([en]) => { visible = en.isIntersecting; }).observe(el);
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const period = el.hasAttribute("data-auto") ? 6200 : 7400, phase = (typeof i === "number" ? i : 0) * 1700;
    const tick = (t) => {
      if (!el.isConnected) return;
      requestAnimationFrame(tick);
      if (!visible || drag || t < userUntil || !el.offsetParent) return;
      put(50 + 30 * Math.sin(((t + phase) / period) * Math.PI * 2));
    };
    requestAnimationFrame(tick);
  }

  // Gameplay demo: a real clip dropped at DEMO_SRC drives both halves. The right half is the clip itself;
  // the left half redraws the same frames at quarter size, 30 fps and washed out, like a compressed upload.
  // Until the file exists, the still photos stay in place (no broken video).
  function gameDemo(el) {
    const src = el.dataset.demo, base = el.querySelector("img:not(.top)"), topImg = el.querySelector("img.top");
    const v = inlineVideo(document.createElement("video"));
    Object.assign(v, { loop: true, preload: "metadata", src });
    v.setAttribute("aria-label", "بعد المعالجة");
    v.addEventListener("loadedmetadata", () => {
      // a real original next to the file (demo-gameplay-before.mp4) wins over the simulated one
      const raw = inlineVideo(document.createElement("video"));
      Object.assign(raw, { loop: true, preload: "metadata", src: src.replace(/\.mp4$/, "-before.mp4"), className: "top" });
      raw.setAttribute("aria-label", "قبل المعالجة");
      raw.addEventListener("loadedmetadata", () => {
        base.replaceWith(v); topImg.replaceWith(raw); v.currentTime = 0; raw.currentTime = 0;
        const sync = () => { if (Math.abs(raw.currentTime - v.currentTime) > 0.06) raw.currentTime = v.currentTime; };
        v.addEventListener("play", () => { sync(); raw.play().catch(() => {}); });
        v.addEventListener("seeked", sync);
        setInterval(() => { if (!v.paused) sync(); }, 500);
        new IntersectionObserver(([en]) => { if (en.isIntersecting) { v.play().catch(() => {}); raw.play().catch(() => {}); } else { v.pause(); raw.pause(); } }, { threshold: 0.15 }).observe(el);
        v.play().catch(() => {});
      }, { once: true });
      raw.addEventListener("error", () => simulate(), { once: true });
      raw.load();
    }, { once: true });
    const simulate = () => {
      const cv = document.createElement("canvas"), small = document.createElement("canvas");
      cv.className = "top"; cv.setAttribute("aria-label", "قبل المعالجة");
      base.replaceWith(v); topImg.replaceWith(cv);
      const sx = small.getContext("2d"), cx = cv.getContext("2d");
      let n = 0, visible = true;
      new IntersectionObserver(([en]) => { visible = en.isIntersecting; visible ? v.play().catch(() => {}) : v.pause(); }, { threshold: 0.15 }).observe(el);
      const draw = () => {
        requestAnimationFrame(draw);
        if (!visible || v.readyState < 2 || n++ % 2) return; // every other frame: 30 fps
        const w = el.clientWidth, h = el.clientHeight, dpr = Math.min(2, devicePixelRatio || 1);
        if (cv.width !== Math.round(w * dpr)) { cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr); }
        // crop like object-fit: cover
        const vr = v.videoWidth / v.videoHeight, er = w / h;
        let cw = v.videoWidth, ch = v.videoHeight;
        if (vr > er) cw = ch * er; else ch = cw / er;
        const ox = (v.videoWidth - cw) / 2, oy = (v.videoHeight - ch) / 2;
        small.width = Math.max(2, Math.round(w / 4)); small.height = Math.max(2, Math.round(h / 4));
        sx.filter = "saturate(.7) contrast(.9) brightness(1.03)";
        sx.drawImage(v, ox, oy, cw, ch, 0, 0, small.width, small.height);
        cx.imageSmoothingEnabled = true;
        cx.drawImage(small, 0, 0, cv.width, cv.height);
      };
      requestAnimationFrame(draw);
      v.play().catch(() => {});
    };
    v.load();
  }


  // card 1: the same moving light drawn at 30 fps on the left and 60 fps on the right
  function fpsDemo(el) {
    const cv = $("canvas.fx", el);
    const ctx = cv.getContext("2d");
    const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
    function frame(now) {
      const w = (cv.width = cv.clientWidth * devicePixelRatio), h = (cv.height = cv.clientHeight * devicePixelRatio);
      ctx.clearRect(0, 0, w, h);
      const split = (el._pos ?? 0.5) * w;
      const period = 2600;
      const draw = (t, x0, x1) => {
        const ph = (t % period) / period;
        const x = (0.08 + 0.84 * (0.5 - 0.5 * Math.cos(ph * 2 * Math.PI))) * w;
        const y = h * 0.86;
        ctx.save();
        ctx.beginPath(); ctx.rect(x0, 0, x1 - x0, h); ctx.clip();
        const g = ctx.createRadialGradient(x, y, 0, x, y, 26 * devicePixelRatio);
        g.addColorStop(0, "rgba(255,255,255,1)"); g.addColorStop(0.25, "rgba(236,224,191,.95)"); g.addColorStop(1, "rgba(236,224,191,0)");
        ctx.fillStyle = g; ctx.beginPath(); ctx.arc(x, y, 26 * devicePixelRatio, 0, 7); ctx.fill();
        ctx.restore();
      };
      draw(Math.floor(now / (1000 / 30)) * (1000 / 30), 0, split);  // before: 30 fps steps
      draw(now, split, w);                                        // after: every display frame
      if (!reduce) requestAnimationFrame(frame);
    }
    requestAnimationFrame(frame);
  }

  // ===================================================== dialogs
  function openDlg(name) {
    const d = $(`#dlg-${name}`) || $(`#${name}`);
    d.classList.replace("hidden", "grid");
    if (name === "activate") { $("#actErr").textContent = ""; setTimeout(() => $("#actKey").focus(), 50); }
    if (name === "settings") renderSettings();
  }
  function closeDlg(d) {
    $$("video", d).forEach((v) => v.pause());
    d.classList.replace("grid", "hidden");
    if (d.id === "modal") $("#modalBody").innerHTML = "";
  }

  // ===================================================== license / gate
  function lockApp() {
    $("#gate").classList.remove("hidden");
    $("#app").classList.add("hidden");
  }
  function unlockApp() {
    $("#gate").classList.add("hidden");
    $("#app").classList.remove("hidden");
  }

  async function loadApp() {
    S.app = await api("/api/app");
    $$(".app-name").forEach((e) => (e.textContent = S.app.name));
    $$(".price").forEach((e) => (e.textContent = S.app.price));
    $$(".buy-link").forEach((e) => (e.href = S.app.purchase_url));
    $$(".ig-link").forEach((e) => (e.href = S.app.instagram_url));
    document.title = S.app.name;
    $("#actHwid").textContent = `ID ${S.app.license.hwid}`;
    renderLicense();
  }

  function renderLicense() {
    const L = S.app.license;
    if (!L.active) { lockApp(); return; }
    unlockApp();
    const chip = $("#licChip");
    chip.classList.remove("hidden");
    chip.innerHTML = `<span class="dot bg-emerald-300"></span>مفعّل${L.expires_at ? ` حتى <span dir="ltr">${L.expires_at.slice(0, 10)}</span>` : ""}`;
    studioPing("license");
  }

  function bindActivation() {
    const inp = $("#actKey");
    inp.addEventListener("input", () => {
      const raw = inp.value.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 16);
      inp.value = raw.match(/.{1,4}/g)?.join("-") || "";
    });
    $("#actForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const btn = $("#actBtn");
      btn.disabled = true;
      btn.textContent = "جاري التحقق…";
      $("#actErr").textContent = "";
      try {
        S.app.license = await api("/api/license/activate", { method: "POST", body: JSON.stringify({ key: inp.value }) });
        closeDlg($("#dlg-activate"));
        renderLicense();
        toast("تم التفعيل. أهلاً بك!", "ok");
        await afterUnlock();
      } catch (err) {
        $("#actErr").textContent = err.message;
      } finally {
        btn.disabled = false;
        btn.textContent = "تفعيل";
      }
    });
    $("#btnDeactivate").onclick = async () => {
      if (!confirm("إلغاء التفعيل من هذا الجهاز؟ ستحتاج الكود مرة أخرى.")) return;
      S.app.license = await api("/api/license/deactivate", { method: "POST" });
      closeDlg($("#dlg-settings"));
      renderLicense();
    };
  }

  function renderSettings() {
    const L = S.app.license;
    $("#sCustomer").textContent = L.customer || "—";
    $("#sKey").textContent = L.key || "—";
    $("#sPlan").textContent = { lifetime: "مدى الحياة", monthly: "شهري", custom: "مخصص" }[L.plan] || L.plan || "—";
    $("#sExp").textContent = L.expires_at ? L.expires_at.replace("T", " ").replace("Z", " UTC") : "بدون انتهاء";
    $("#sHwid").textContent = L.hwid;
    $("#sVer").textContent = L.app_version;
    renderTikTok();
  }

  function renderTikTok() {
    const t = S.tiktok;
    let txt;
    if (t.busy === "link") txt = "نافذة تسجيل الدخول مفتوحة… سجّل دخولك فيها";
    else if (t.linked) txt = `مربوط${t.linked_at ? ` منذ ${new Date(t.linked_at * 1000).toLocaleDateString("ar")}` : ""}`;
    else txt = "غير مربوط";
    if (t.error) txt += ` · ${t.error}`;
    $("#ttStatus").textContent = txt;
    $("#ttLink").textContent = t.linked ? "إعادة الربط" : "ربط حساب تيك توك";
    $("#ttLink").disabled = !!t.busy;
    $("#ttUnlink").classList.toggle("hidden", !t.linked);
    $("#ttNotLinked").classList.toggle("hidden", t.linked);
  }

  // ===================================================== system
  async function loadSystem(refresh = false) {
    $("#sysBadges").innerHTML = `<span class="chip"><span class="dot animate-pulse bg-slate-400"></span>فحص…</span>`;
    try {
      S.system = await api(`/api/system${refresh ? "?refresh=1" : ""}`);
    } catch {
      $("#sysBadges").innerHTML = `<span class="chip chip-bad">السيرفر لا يستجيب</span>`;
      return;
    }
    const s = S.system, b = [];
    if (s.ok) {
      b.push(`<span class="chip" dir="ltr"><span class="dot bg-emerald-300"></span>FFmpeg ${esc((s.version || "").split("-")[0])}</span>`);
      const nv = s.nvenc || {};
      const list = [nv.h264 && "H.264", nv.hevc && "HEVC", nv.av1 && "AV1"].filter(Boolean);
      b.push(list.length ? `<span class="chip chip-ice" dir="ltr"><span class="dot bg-ice"></span>NVENC ${list.join(" / ")}</span>`
        : `<span class="chip chip-warn">الترميز على المعالج</span>`);
      if (s.gpu) b.push(`<span class="chip hidden xl:inline-flex" dir="ltr">${esc(s.gpu.split(",")[0])}</span>`);
      $("#ffmpegMissing").classList.add("hidden");
    } else {
      b.push(`<span class="chip chip-bad"><span class="dot bg-rose-300"></span>FFmpeg غير مثبت</span>`);
      $("#ffmpegMissing").classList.remove("hidden");
      $("#ffmpegErr").textContent = s.error || "";
    }
    $("#sysBadges").innerHTML = b.join("");
    renderHw();
    $("#outDir").textContent = s.output_dir || "";
    renderAll();
  }

  function encoderFor(s = S.settings) {
    const sys = S.system || {};
    if (s.encoder !== "cpu" && sys.nvenc && sys.nvenc[s.codec]) return { name: `${s.codec}_nvenc`, gpu: true };
    const enc = sys.encoders || [];
    const cpu = ({ h264: ["libx264"], hevc: ["libx265"], av1: ["libsvtav1", "libaom-av1"] }[s.codec] || []).find((e) => enc.includes(e));
    return { name: cpu || "libx264", gpu: false };
  }

  // ===================================================== presets & form
  async function loadPresets() {
    S.presets = await api("/api/presets");
    S.settings = { ...S.presets[0].settings, preset: S.presets[0].id, color_preset: "none", auto_post: false, post_mode: "review", caption: "", lut_id: null };
    S.settings.denoise_level = { off: 0, light: 25, medium: 50, strong: 80 }[S.settings.denoise] ?? 25;
    S.settings.ai_upscale = S.settings.ai_upscale ?? "off";
    syncForm();
  }

  function applyPreset(id) {
    const p = S.presets.find((x) => x.id === id);
    if (!p) return;
    const keep = Object.fromEntries(KEEP_ON_PRESET.map((k) => [k, S.settings[k]]));
    S.settings = { ...p.settings, ...keep, preset: p.id, lut_id: S.settings.lut_id ?? null };
    S.settings.denoise_level = { off: 0, light: 25, medium: 50, strong: 80 }[S.settings.denoise] ?? 25;
    syncForm();
    settingsChanged();
  }

  function renderPresets() {
    const cur = S.settings.preset;
    $("#presetList").innerHTML = S.presets.map((p) => `
      <button class="pick ${cur === p.id ? "on" : ""}" data-preset="${p.id}">
        <div class="flex items-baseline gap-2"><span class="text-[13px] font-medium text-white" dir="ltr">${esc(p.name)}</span>
          <span class="ms-auto text-[11px] text-slate-400">${esc(p.badge)}</span></div>
        <div class="mt-0.5 font-mono text-[10.5px] text-slate-400" dir="ltr">${esc(p.tagline)}</div>
      </button>`).join("");
    $("#lookList").innerHTML = LOOKS.map((l) => `
      <button class="pick ${S.settings.color_preset === l.id ? "on" : ""} ${l.id === "none" ? "col-span-2 flex items-center gap-3 !py-2.5" : ""}" data-look="${l.id}">
        <div class="swatch ${l.id === "none" ? "!mb-0 !h-6 !w-10 shrink-0" : ""}" style="background:${l.sw}"></div>
        <div><div class="text-[13px] text-white">${l.name}</div><div class="text-[10.5px] text-slate-400" dir="ltr">${l.en}</div></div>
      </button>`).join("");
    const name = cur === "custom" ? "Custom" : (S.presets.find((p) => p.id === cur) || {}).name;
    $("#curPresetName").textContent = name || "";
    const enc = encoderFor();
    $("#curEncoder").innerHTML = `<span class="${enc.gpu ? "text-ice" : "text-slate-400"}">${enc.name}</span>`;
    $("#encSummary").textContent = `${S.settings.codec?.toUpperCase()} · ${S.settings.rate_control === "cq" ? "CQ " + S.settings.cq : S.settings.bitrate_mbps + "M"}`;
  }

  function syncForm() {
    const s = S.settings;
    setTimeout(() => studioPing("settings"), 0);
    if (s.motion_blur && s.motion_blur !== "off" && s.motion_blur !== "on") s.motion_blur = "on"; // old saved levels
    if (!BROADCAST_MODES.includes(s.tiktok_mode)) s.tiktok_mode = "size"; // Safe-Pass, unless a broadcast CBR preset is on
    $$("[data-s]").forEach((el) => {
      const k = el.dataset.s;
      if (el.type === "checkbox") el.checked = !!s[k];
      else el.value = s[k] ?? "";
      if (el.type === "range") fillRange(el);
    });
    $$("[data-seg]").forEach((seg) => {
      const k = seg.dataset.seg;
      const v = k === "res" ? `${s.width}x${s.height}` : String(s[k]);
      $$("button", seg).forEach((b) => b.classList.toggle("on", b.dataset.v === v));
    });
    syncFpsEngine();
    syncSatrWf();
    const el = $("#engineLabel");
    if (el) el.textContent = ENGINE_LABELS[s.container_boost] || "";
    $$("[data-o]").forEach((o) => {
      const v = s[o.dataset.o];
      o.textContent = (typeof v === "number" && !Number.isInteger(v) ? v.toFixed(2) : v) + (o.dataset.unit || "");
    });
    $$("[data-show]").forEach((el) => {
      const [k, vals] = el.dataset.show.split("=");
      el.classList.toggle("hidden", !vals.split("|").includes(String(s[k])));
    });
    renderFx();
    $("#postBox").classList.toggle("hidden", !s.auto_post);
    $("#capCount").textContent = `${(s.caption || "").length} / 2200`;

    const w = [];
    const peak = s.rate_control === "cbr" ? s.bitrate_mbps : s.maxrate_mbps;
    if (peak > 30) w.push("فوق 30 Mbps تيك توك يضغط الفيديو أكثر. الأفضل بين 20 و 25.");
    if (s.codec === "hevc") w.push("HEVC قد يُعاد ترميزه عند الرفع من الجوال. H.264 أضمن.");
    if (s.codec === "av1") {
      w.push("تيك توك يعيد ترميز AV1 دائماً. استخدمه للأرشفة أو للمنصات الأخرى.");
      if (!S.system?.nvenc?.av1 && s.encoder !== "cpu") w.push(`<span dir="ltr">av1_nvenc</span> يحتاج RTX 40 أو أحدث، فالترميز سيكون على المعالج.`);
    }
    if (s.fps === 120) w.push("تيك توك يعرض حتى 60 فريم. 120 مفيد للمنصات الأخرى أو للمونتاج البطيء.");
    if (s.width >= 2160) w.push("4K مع Interpolation يحتاج وقتاً طويلاً على المعالج.");
    $("#encWarn").innerHTML = w.map((x) => `<p>${x}</p>`).join("");
    $("#encWarn").classList.toggle("hidden", !w.length);
  }

  function setSetting(k, v) {
    if (k === "res") {
      const [w, h] = v.split("x").map(Number);
      S.settings.width = w;
      S.settings.height = h;
    } else {
      S.settings[k] = v;
    }
    if (k === "bitrate_mbps" && S.settings.maxrate_mbps < v) S.settings.maxrate_mbps = v;
    if (k === "maxrate_mbps" && S.settings.bitrate_mbps > v) S.settings.bitrate_mbps = v;
    const presetIndependent = ["hifi60", "color_preset", "motion_blur", "auto_post", "post_mode", "caption"];
    if (!presetIndependent.includes(k)) S.settings.preset = "custom";
    syncForm();
    settingsChanged(k);
  }

  // one-tap enhance: each button switches a real pipeline on or off (the same settings the detailed controls use)
  const FX = {
    upscale: { on: (s) => (s.ai_upscale || "off") !== "off", set: (v) => ({ ai_upscale: v ? "fast" : "off" }) },
    sharpen: { on: (s) => !!s.smart_sharpen, set: (v) => ({ smart_sharpen: v }) },
    denoise: { on: (s) => (s.denoise_level ?? 0) >= 35, set: (v) => ({ denoise_level: v ? 50 : 0 }) },
    smooth: { on: (s) => (s.silk || "off") !== "off", set: (v) => ({ silk: v ? "silk" : "off" }) },
    grade: { on: (s) => s.color_preset === "teal_orange", set: (v) => ({ color_preset: v ? "teal_orange" : "none" }) },
  };
  function renderFx() {
    const s = S.settings;
    $$("#quickFx [data-fx]").forEach((b) => {
      const id = b.dataset.fx;
      b.classList.toggle("on", id === "all" ? Object.values(FX).every((f) => f.on(s)) : FX[id].on(s));
    });
  }
  function bindFx() {
    $("#quickFx").addEventListener("click", (e) => {
      const b = e.target.closest("[data-fx]");
      if (!b) return;
      const id = b.dataset.fx, s = S.settings;
      const list = id === "all" ? Object.keys(FX) : [id];
      const turnOn = id === "all" ? !Object.values(FX).every((f) => f.on(s)) : !FX[id].on(s);
      for (const k of list) Object.assign(S.settings, FX[k].set(turnOn));
      if (turnOn && (id === "smooth" || id === "all") && S.settings.fps < 60) S.settings.fps = 60;
      S.settings.preset = "custom";
      syncForm();
      settingsChanged(id);
      if (turnOn && (id === "upscale" || id === "smooth" || id === "all")) toast("بريزم وسِلك يعملان على كرت الشاشة. إن لم تكن المحركات منزّلة، تنزل مع أول معالجة", "info");
    });
  }

  function bindForm() {
    bindFx();
    bindFpsEngine();
    bindSatrWf();
    $$("[data-s]").forEach((el) => {
      el.addEventListener("input", () => {
        let v;
        if (el.type === "checkbox") v = el.checked;
        else if (el.type === "range") v = parseFloat(el.value);
        else v = el.value;
        setSetting(el.dataset.s, v);
      });
    });
    $$("[data-seg]").forEach((seg) => {
      seg.addEventListener("click", (e) => {
        const b = e.target.closest("button");
        if (!b) return;
        const raw = b.dataset.v;
        setSetting(seg.dataset.seg, !["res", "out_res"].includes(seg.dataset.seg) && /^-?\d+(\.\d+)?$/.test(raw) ? Number(raw) : raw);
      });
    });
    $("#presetList").addEventListener("click", (e) => {
      const b = e.target.closest("[data-preset]");
      if (b) applyPreset(b.dataset.preset);
    });
    $("#btnAuto").addEventListener("click", async () => {
      const id = S.previewId || [...S.selected][0] || S.files.find((x) => x.info)?.id;
      if (!id) { toast("أضف مقطع أول", "info"); return; }
      const b = $("#btnAuto");
      b.disabled = true; b.textContent = "يحلل المقطع…";
      try {
        const r = await fetch("/api/analyze", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ file_id: id }) });
        const d = await r.json();
        if (r.status === 402) { lockApp(); return; }
        if (!r.ok) throw new Error(d.detail || "");
        S.settings = { ...S.settings, ...d.settings, preset: "custom" };
        syncForm();
        settingsChanged();
        const ul = $("#autoNotes");
        ul.innerHTML = d.notes.map((n) => `<li>${n}</li>`).join("");
        ul.classList.remove("hidden");
        toast("ضبطنا الإعدادات على مقطعك", "info");
      } catch (x) { toast(`ما قدرت أحلل المقطع ${x.message || ""}`, "bad"); }
      finally { b.disabled = false; b.innerHTML = '<svg class="ico"><use href="#i-sliders"/></svg>اضبطها على مقطعي'; }
    });
    // AI engine (Real-ESRGAN + RIFE): download once, then the controls show
    const aiRefresh = async () => {
      try {
        const st = await (await fetch("/api/ai")).json();
        $("#aiInstall").classList.toggle("hidden", st.installed);
        $("#aiControls").classList.remove("hidden"); // always there: picking one installs the engines on first use
        const busyAi = ["downloading", "installing"].includes(st.status);
        $("#btnAiInstall").disabled = busyAi;
        $("#aiInstallState").textContent = busyAi ? `جاري التنزيل… ${st.progress}%` : st.status === "error" ? `فشل: ${st.error}` : "";
        if (busyAi) setTimeout(aiRefresh, 1000);
        else if (st.installed && st.status === "done") toast("محركات بريزم وسِلك جاهزة", "info");
      } catch { /* offline */ }
    };
    $("#btnAiInstall").addEventListener("click", async () => {
      const r = await fetch("/api/ai/install", { method: "POST" });
      if (r.status === 402) { lockApp(); return; }
      setTimeout(aiRefresh, 500);
    });
    aiRefresh();
    $("#chkPick").addEventListener("click", () => $("#chkInput").click());
    $("#chkInput").addEventListener("change", async (e) => {
      const f = e.target.files[0]; e.target.value = "";
      if (!f) return;
      $("#chkName").textContent = f.name;
      $("#chkBox").innerHTML = `<p class="hint">جاري الفحص…</p>`;
      const fd = new FormData();
      fd.append("file", f, f.name);
      try {
        const r = await fetch("/api/inspect", { method: "POST", body: fd });
        const p = await r.json();
        if (!r.ok) throw new Error(p.detail || "");
        renderReport($("#chkBox"), tiktokReport(p), `${(f.size / 1048576).toFixed(1)} MB`);
      } catch (x) { $("#chkBox").innerHTML = `<p class="hint">ما قدرت أقرأ الملف ${x.message ? "· " + x.message : ""}</p>`; }
    });
    $("#lutPick").addEventListener("click", () => $("#lutInput").click());
    $("#lutInput").addEventListener("change", async (e) => {
      const f = e.target.files[0]; e.target.value = "";
      if (!f) return;
      const fd = new FormData();
      fd.append("file", f, f.name);
      try {
        const r = await fetch("/api/lut", { method: "POST", body: fd });
        const d = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(d.detail || "فشل رفع الـLUT");
        $("#lutName").textContent = d.name;
        $("#lutClear").classList.remove("hidden");
        setSetting("lut_id", d.id);
      } catch (x) { toast(x.message, "bad"); }
    });
    const clearLut = () => {
      $("#lutName").textContent = "بدون";
      $("#lutClear").classList.add("hidden");
      S.settings.lut_id = null;
    };
    $("#lutClear").addEventListener("click", () => { clearLut(); settingsChanged("lut_id"); });
    $("#btnReset")?.addEventListener("click", () => {
      clearLut();
      S.settings.color_preset = "none";
      applyPreset(S.presets[0].id);
      toast("رجعت الإعدادات الافتراضية", "ok");
    });
    $("#lookList").addEventListener("click", (e) => {
      const b = e.target.closest("[data-look]");
      if (b) setSetting("color_preset", b.dataset.look);
    });
  }

  // ===================================================== Safe-Pass: auto rules + one-click presets
  const isHdr = (v) => !!v && (v.hdr || ["smpte2084", "arib-std-b67"].includes(v.color_transfer) || v.color_primaries === "bt2020");
  function autoDetect(info) {
    const v = info && info.video;
    if (!v) return;
    const s = S.settings;
    if (v.fps && v.fps < 50) { if (s.interpolation === "none") s.interpolation = "blend"; }
    else s.interpolation = "none";
    s.hdr_tonemap = true;
    if (isHdr(v) || (v.bit_depth || 0) > 8) toast("تم ضبط ألوان HDR تلقائياً لمنع البهتان");
    syncForm();
    settingsChanged();
  }
  const SMART = {
    satr_ultra: { sharpen: 0.0, smart_sharpen: true, color_preset: "none", interpolation: "none", motion_blur: "off", hdr_tonemap: true, contrast: 1.06, saturation: 1.12, vibrance: 0.0, denoise: "off" },
    gaming: { sharpen: 0.8, smart_sharpen: false, color_preset: "vivid", interpolation: "blend", motion_blur: "off", hdr_tonemap: true },
    real: { sharpen: 0.4, smart_sharpen: false, color_preset: "none", interpolation: "blend", motion_blur: "on", hdr_tonemap: true },
    smooth: { sharpen: 0.6, smart_sharpen: false, interpolation: "mci", motion_blur: "on", hdr_tonemap: true },
  };
  $$("[data-smart]").forEach((b) => b.addEventListener("click", () => {
    Object.assign(S.settings, SMART[b.dataset.smart]);
    $$("[data-smart]").forEach((x) => x.classList.toggle("on", x === b));
    syncForm();
    settingsChanged();
    toast(`تم تطبيق قالب: ${b.querySelector("b").textContent}`);
  }));
  // 3-tab sidebar switching
  $$(".st-tabs [role=tab]").forEach((tab) => tab.addEventListener("click", () => {
    $$(".st-tabs [role=tab]").forEach((t) => { t.classList.remove("on"); t.setAttribute("aria-selected", "false"); });
    tab.classList.add("on"); tab.setAttribute("aria-selected", "true");
    $$(".st-tab-panel").forEach((p) => p.classList.add("st-tab-hidden"));
    const panel = document.getElementById(tab.getAttribute("aria-controls"));
    if (panel) panel.classList.remove("st-tab-hidden");
  }));
  // estimated quality score /100 (same formula as the web)
  function qScore(o) {
    const m = Math.min(o.w || 0, o.h || 0), fps = o.fps || 0;
    let s = m >= 1080 ? 30 : m >= 720 ? 22 : 14;
    s += fps >= 59 ? 30 : fps >= 50 ? 26 : fps >= 30 ? 16 : 10;
    s += 25 * Math.min(1, (o.rate || 0) / 8e6);
    if (o.w && o.h && Math.abs(o.w / o.h - 9 / 16) < 0.02) s += 5;
    if (o.sdr8) s += 5;
    if (o.cfr) s += 5;
    return Math.min(98, Math.round(s));
  }
  const srcScore = (v) => qScore({ w: v.width, h: v.height, fps: v.fps, rate: v.bitrate, sdr8: !isHdr(v) && (v.bit_depth || 8) <= 8 && /h264|avc/i.test(v.codec || ""), cfr: !v.tbr || Math.abs((v.tbr || 0) - (v.fps || 0)) < 0.5 });
  const outRes = () => (S.settings.out_res === "2160" ? [2160, 3840] : [1080, 1920]);
  const outScore = (ov) => qScore({ w: ov.width || outRes()[0], h: ov.height || outRes()[1], fps: 60, rate: Math.max(ov.bitrate || 0, (S.settings.out_res === "2160" ? 18e6 : 13e6) * 0.8), sdr8: true, cfr: true });
  function renderSpecs() {
    const el = $("#pvSpecs");
    const f = S.files.find((x) => x.id === S.previewId);
    const v = f && f.info && f.info.video;
    if (!el || !v) { if (el) el.innerHTML = ""; return; }
    const mb = (b) => (b ? `${(b / 1e6).toFixed(1)}M` : "—");
    el.innerHTML = `<table><thead><tr><th></th><th>الأصل</th><th>الناتج</th></tr></thead><tbody>
      <tr><th>الدقة</th><td>${v.width}×${v.height}</td><td class="out">${outRes().join("×")}</td></tr>
      <tr><th>الفريمات</th><td>${fmtFps(v.fps)}</td><td class="out">60fps CFR</td></tr>
      <tr><th>البت ريت</th><td>${mb(v.bitrate)}</td><td class="out">${S.settings.out_res === "2160" ? "18M" : "13M"} · BT.709</td></tr>
      <tr><th>تقييم الجودة</th><td>${srcScore(v)}/100</td><td class="out">${outScore({})}/100</td></tr></tbody></table>
      ${isHdr(v) || (v.bit_depth || 0) > 8 ? '<span class="sp-badge">تم ضبط ألوان HDR تلقائياً لمنع البهتان</span>' : ""}
      ${v.fps && v.fps < 50 && S.settings.interpolation !== "none" ? `<span class="sp-badge">تنعيم تلقائي ${Math.round(v.fps)} إلى 60 فريم</span>` : ""}`;
  }

  function studioPing(kind) {
    try { window.dispatchEvent(new CustomEvent("satr:state", { detail: { kind } })); } catch { /* old webview */ }
  }
  // SATR FPS Engine (app/fps_engine): real frames only, checked on the finished file
  const FPS_HINTS = {
    off: "",
    native: "يحافظ على فريمات المصدر الحقيقية وتوقيتها، ويحوّل التسجيل المتذبذب (VFR) إلى ثابت. لا يرفع الفريمات فوق ما سُجّل",
    motion: "يولّد فريمات وسطية حقيقية بتعويض الحركة على المعالج حتى 60 أو 120",
    ai: "يولّد الفريمات الوسطية بـ RIFE على كرت الشاشة (يحتاج محركات سِلك)",
  };
  function syncFpsEngine() {
    const fe = S.settings.fps_engine, mode = fe ? fe.mode : "off";
    const mark = (id, v) => $$("button", $(id)).forEach((b) => b.classList.toggle("on", b.dataset.v === String(v)));
    mark("#fpsMode", mode);
    mark("#fpsTarget", fe ? fe.target_fps || 60 : 60);
    mark("#fpsCodec", fe ? fe.codec : "h264");
    $("#fpsTarget").classList.toggle("hidden", !fe);
    $("#fpsCodec").classList.toggle("hidden", !fe);
    $("#fpsHint").textContent = FPS_HINTS[mode];
  }
  function bindFpsEngine() {
    const base = () => S.settings.fps_engine || { mode: "native", target_fps: 60, codec: "h264", encoder: "auto", size: "1080x1920", fit: "pad", quality: "max" };
    const on = (id, fn) => $(id).addEventListener("click", (e) => {
      const b = e.target.closest("button");
      if (!b) return;
      fn(b.dataset.v);
      syncFpsEngine();
      settingsChanged("fps_engine");
    });
    on("#fpsMode", (v) => { S.settings.fps_engine = v === "off" ? null : { ...base(), mode: v }; if (v !== "off") { S.settings.satr_workflow = null; syncSatrWf(); } });
    on("#fpsTarget", (v) => { S.settings.fps_engine = { ...base(), target_fps: Number(v) }; });
    on("#fpsCodec", (v) => { S.settings.fps_engine = { ...base(), codec: v }; });
  }

  // SATR workflows (app/fps_engine/workflows.py): every mode reads its own output back
  const WF_HINTS = {
    off: "",
    turbo: "نسخ الفيديو والصوت كما هما إلى MP4 بدون أي إعادة ترميز، ثم التأكد أن الصورة مطابقة للأصل بايت ببايت",
    turbo_safe: "ينسخ ما يصلح للنسخ ويعيد ترميز الباقي فقط، وإذا فشل الفحص يرجع لإعادة ترميز آمنة",
    studio: "إعادة ترميز عالية الجودة H.264 / H.265 بنفس الفريمات الحقيقية",
    preserve: "نفس الدقة ونفس الفريمات والتوقيت، ويحافظ على HDR وبيانات الألوان",
    gaming_motion: "فريمات وسطية مولّدة (minterpolate أو RIFE) مع تقرير التشويش والأشباح",
    tiktok_prep: "ملف جاهز للرفع اليدوي: H.264 High، 1080×1920، حتى 60 fps حقيقية، AAC 48kHz",
  };
  function syncSatrWf() {
    const w = S.settings.satr_workflow, name = w ? w.name : "off";
    ["#satrWf", "#satrWf2"].forEach((id) => $$("button", $(id)).forEach((b) => b.classList.toggle("on", b.dataset.v === name)));
    $("#satrWfHint").textContent = WF_HINTS[name] || "";
  }
  function bindSatrWf() {
    const pick = (e) => {
      const b = e.target.closest("button");
      if (!b) return;
      const v = b.dataset.v;
      S.settings.satr_workflow = v === "off" ? null : { ...(S.settings.satr_workflow || {}), name: v };
      if (v !== "off") S.settings.fps_engine = null;  // one engine per export
      syncSatrWf();
      syncFpsEngine();
      settingsChanged("satr_workflow");
    };
    $("#satrWf").addEventListener("click", pick);
    $("#satrWf2").addEventListener("click", pick);
    $("#btnDiagnose").addEventListener("click", runDiagnose);
  }
  async function runDiagnose() {
    const id = S.previewId || [...S.selected][0] || S.files.find((x) => x.info && !x.info.image)?.id;
    if (!id) { toast("اختر فيديو أولاً", "err"); return; }
    const f = S.files.find((x) => x.id === id);
    $("#modalTitle").textContent = `تشخيص: ${f ? f.name : ""}`;
    $("#modalBody").innerHTML = `<p class="text-xs text-slate-400">يقرأ الملف ويحلل توقيت كل فريم...</p>`;
    openDlg("modal");
    try {
      const r = await api("/api/satr/diagnose", { method: "POST", body: JSON.stringify({ file_id: id }) });
      $("#modalBody").innerHTML = diagnoseHtml(r);
    } catch (err) { $("#modalBody").innerHTML = `<p class="text-rose-200">${esc(err.message)}</p>`; }
  }
  function diagnoseHtml(r) {
    const v = r.video, a = r.audio, t = r.timestamps, n = (x) => (x == null || x === "" ? "—" : x);
    const row = (k, val) => `<tr><th class="text-start text-slate-400">${k}</th><td dir="ltr">${esc(String(n(val)))}</td></tr>`;
    const modes = Object.entries(r.modes).map(([k, m]) => `<tr><td dir="ltr">${esc(k)}</td><td>${m.ok ? "يعمل" : "لا يعمل"}</td>
      <td dir="auto">${esc(m.action || "")}${[...m.reasons, ...m.notes].map((x) => `<div class="text-slate-400">${esc(x)}</div>`).join("")}</td></tr>`).join("");
    return `<table class="w-full text-xs"><tbody>
      ${row("الترميز", `${v.codec} ${n(v.profile)} · ${v.pix_fmt} · ${v.bit_depth}-bit`)}
      ${row("الدقة", `${v.width}×${v.height}${v.rotation ? ` (rot ${v.rotation})` : ""}`)}
      ${row("الفريمات", `معلن ${n(v.declared_fps)} · مقاس ${n(v.measured_fps)} · ساعة التسجيل ${n(v.capture_fps)} · ${n(v.timing)}`)}
      ${row("معدل البت", `${n(v.bitrate_kbps)} kbps`)}
      ${row("HDR", v.hdr ? `${v.hdr}${v.dolby_vision ? " + Dolby Vision" : ""}` : "SDR")}
      ${row("الألوان", `${n(v.color.primaries)} / ${n(v.color.transfer)} / ${n(v.color.matrix)} / ${n(v.color.range)}`)}
      ${row("الصوت", a ? `${a.codec} ${n(a.sample_rate)} Hz · ${n(a.channels)} ch · ${n(a.bitrate_kbps)} kbps` : "بدون صوت")}
      ${row("التوقيت", `${t.frames} فريم · ثبات ${n(t.intervals?.consistency_pct)}% · σ ${n(t.intervals?.stdev_ms)} ms · PTS/DTS ${t.pts_dts.ok ? "سليم" : "فيه خلل"}`)}
      </tbody></table>
      <table class="mt-3 w-full text-xs"><thead><tr class="text-slate-400"><th class="text-start">الوضع</th><th class="text-start">الحالة</th><th class="text-start">ماذا سيفعل / لماذا</th></tr></thead><tbody>${modes}</tbody></table>`;
  }
  async function openSyncPreview(id) {
    $("#modalTitle").textContent = "معاينة متزامنة: الأصل | الناتج";
    $("#modalBody").innerHTML = `<p class="text-xs text-slate-400">يجهز مقطعاً واحداً فيه الأصل والناتج جنباً إلى جنب على نفس الساعة (بطيء ×2)...</p>`;
    openDlg("modal");
    try {
      const r = await api("/api/satr/preview", { method: "POST", body: JSON.stringify({ job_id: id, slow: 2 }) });
      $("#modalBody").innerHTML = `<video src="${r.url}?t=${Date.now()}" class="max-h-[72vh] w-full rounded-2xl bg-black" controls autoplay muted loop playsinline webkit-playsinline></video>
        <p class="mt-2 text-xs text-slate-400" dir="auto">${r.frames} فريم، كل فريم يقابل نفس اللحظة في الجهتين (${r.compare_fps} fps، يعرض ببطء ×${r.slow_motion})</p>`;
    } catch (err) { $("#modalBody").innerHTML = `<p class="text-rose-200">${esc(err.message)}</p>`; }
  }

  async function runFpsLab(id) {
    S.fpsLab = S.fpsLab || {};
    S.fpsLab[id] = { busy: true };
    renderJobs();
    try {
      S.fpsLab[id] = await api("/api/fps/lab", { method: "POST", body: JSON.stringify({ job_id: id, profiles: ["sim60"] }) });
    } catch (err) {
      S.fpsLab[id] = null;
      toast(err.message, "err");
    }
    renderJobs();
  }
  function fpsLabHtml(id) {
    const r = (S.fpsLab || {})[id];
    if (!r) return "";
    if (r.busy) return `<p class="mt-3 text-xs text-slate-400">المختبر يعيد ترميز الملف كما تفعل المنصة ويقيس الجودة...</p>`;
    const n = (v) => (v == null ? "—" : v);
    const rows = Object.entries(r.results).map(([k, x]) => {
      const a = x.after.sim60;
      return `<tr><td>${k === "satr" ? "ناتج سَطر" : "الأصل كما هو"}</td><td dir="ltr">${n(a.timing.fps)} fps · ${n(a.video_kbps)} kbps</td><td dir="ltr">${n(a.ssim)}</td><td dir="ltr">${n(a.psnr)}</td><td dir="ltr">${n(a.vmaf)}</td></tr>`;
    }).join("");
    return `<details class="mt-3 rounded-2xl border border-white/10 px-3 py-2 text-xs" open><summary class="cursor-pointer text-slate-200">مختبر محاكاة الرفع</summary>
      <table class="mt-2 w-full text-[11px]"><thead><tr class="text-slate-400"><th class="text-start">الملف</th><th class="text-start">بعد إعادة الترميز</th><th class="text-start">SSIM</th><th class="text-start">PSNR</th><th class="text-start">VMAF</th></tr></thead><tbody>${rows}</tbody></table>
      <p class="mt-2 text-slate-400">محاكاة بإعدادات مفترضة (${esc(r.profiles.sim60.label)})، وليست خوارزمية تيك توك الحقيقية غير المنشورة. المرجع هو ملفك الأصلي.</p></details>`;
  }

  // ===================================================== SATR STUDIO main screen (3 tabs, 3 columns)
  // Every export from this screen goes through app/fps_engine: Pro (default) = the pro_tiktok_1080p60 recipe
  // (real CFR 60 -> tmix 30% -> deband + hqdn3d -> 1440x2560 supersample -> lanczos 1080x1920 -> eq 1.04 -> CAS 0.45,
  // NVENC CBR 45M, BT.709), Studio = the FPS engine with the chosen settings and no look,
  // Fast = the verified stream-copy workflow (turbo_safe). res: "enh" = 2K supersampling, "std" = direct 1080p.
  const SX_KEY = "satr.sx3";
  const SX_DEFAULT = { res: "enh", fit: "blur", fps: 60, blurAmt: 30, denoise: "light", mode: "pro", atomPatch: true, maxAdd: "none", cur: null, view: "src" };
  const SX_RECIPE = { res: "enh", fps: 60, blurAmt: 30, denoise: "light", atomPatch: true };
  const sxEngine = (m) => m === "pro" || m === "studio";
  S.sx = (() => { try { const x = { ...SX_DEFAULT, ...JSON.parse(localStorage.getItem(SX_KEY) || "{}"), cur: null, view: "src" }; if (!["pro", "studio", "fast", "lite", "max"].includes(x.mode)) x.mode = "pro"; if (!["none", "tiktok"].includes(x.maxAdd)) x.maxAdd = "none"; if (!["enh", "std"].includes(x.res)) x.res = "enh"; x.blurAmt = Math.min(60, x.blurAmt); return x; } catch { return { ...SX_DEFAULT }; } })();
  S.caps = null;
  const sxSave = () => { try { const { cur, view, ...keep } = S.sx; localStorage.setItem(SX_KEY, JSON.stringify(keep)); } catch { /* private mode */ } };
  const sxVideoFiles = () => S.files.filter((f) => !f.info?.image);
  const sxFile = () => {
    const list = sxVideoFiles();
    return list.find((f) => f.id === S.sx.cur) || list[0] || null;
  };
  const sxJobFor = (f) => f && [...S.jobs.values()].filter((j) => j.file_id === f.id).sort((a, b) => (b.created || 0) - (a.created || 0))[0];
  const hms = (t) => { t = Math.max(0, Math.floor(t || 0)); return [t / 3600, (t % 3600) / 60, t % 60].map((x) => String(Math.floor(x)).padStart(2, "0")).join(":"); };

  function sxSettings() {
    // the main screen runs only the frame engine or a workflow: none of the old container/header patches ride along
    const x = S.sx, s = { ...S.settings, preset: "satr_studio", fps_engine: null, satr_workflow: null, auto_post: false,
      tiktok_bypass: false, container_boost: "off", quick_boost: false, recipe: null, tiktok_bypass_patch: false };
    if (sxEngine(x.mode)) {
      const engine = x.fps === 0 ? "native" : S.caps?.rife ? "ai" : "motion";
      const pro = x.mode === "pro";
      s.fps_engine = { mode: engine, target_fps: x.fps, codec: "h264", encoder: "auto", size: "1080x1920", fit: x.fit,
        quality: "max", motion_blur: x.blurAmt > 0, blur_strength: Math.max(0.05, Math.min(0.6, (x.blurAmt || 30) / 100)),
        // pro: "light" is the recipe's deband + hqdn3d=1.5:1.2:2.5:2.0, before any scaling
        denoise: x.denoise === "light" && pro ? "pro" : ["off", "light", "deep"].includes(x.denoise) ? x.denoise : "off",
        supersample: x.res === "enh" };
      if (pro) {
        // وصفة المحترفين: NVENC CBR 45M (max 50M, buffer 50M, GOP 60, 2 B-frames), libx264 fallback, BT.709 tv,
        // eq contrast 1.04 / saturation 1.0, then CAS 0.45 after the final 1080x1920 scale. No bypass, no timescale tricks.
        Object.assign(s.fps_engine, { encoder: "gpu", rc: "cbr", bitrate_mbps: 45, maxrate_mbps: 50, bufsize_mbps: 50,
          gop: 60, bframes: 2, sharpen: 0.45, contrast: 1.04, saturation: 1.0 });
        // optional last step (app/fps_engine/container_patch.py): mvhd + video mdhd timescale rewrite, no re-encode
        s.recipe = "pro_tiktok_1080p60";
        s.tiktok_bypass_patch = x.atomPatch !== false;
      }
    } else if (x.mode === "max") {
      s.max_quality = x.maxAdd === "tiktok" ? "tiktok" : "none"; // source quality + source timing; add-ons are explicit
    } else if (x.mode === "lite") {
      s.satr_lite = true; // container only: no frame engine, no workflow, no other patch
    } else {
      s.satr_workflow = { name: "turbo_safe", encoder: "auto" };
    }
    return s;
  }

  function renderHw() {
    const el = $("#hwBadge");
    if (!el) return;
    const s = S.system || {};
    const nv = s.nvenc || {};
    const gpu = (s.gpu || "").split(",")[0].replace(/^NVIDIA\s+/i, "").replace(/^GeForce\s+/i, "").trim();
    let cls = "ok", text;
    if (!s.ok) { cls = "bad"; text = s.error ? "FFmpeg غير متوفر" : "فحص الجهاز…"; }
    else if (nv.h264 || nv.hevc) text = `${gpu || "NVIDIA"} NVENC • جاهز`;
    else if (gpu) { cls = "warn"; text = `${gpu} • ترميز على المعالج`; }
    else { cls = "warn"; text = "CPU Fallback • جاهز"; }
    el.className = `sx-hw-badge ${cls}`;
    el.innerHTML = `<i class="sx-dot"></i><span dir="auto">${esc(text)}</span>`;
    el.title = s.ok ? `FFmpeg ${s.version || ""}${s.gpu ? ` · ${s.gpu}` : ""}` : (s.error || "");
  }

  function sxTab(name) {
    $$("[data-sxtab]").forEach((b) => { const on = b.dataset.sxtab === name; b.classList.toggle("on", on); b.setAttribute("aria-selected", String(on)); });
    $$("[data-sxpage]").forEach((p) => p.classList.toggle("hidden", p.dataset.sxpage !== name));
    if (name !== "process") { const v = $("#sxVid"); if (v && !v.paused) v.pause(); }
  }

  function renderSx() {
    if (!$("#sxProcess")) return;
    const x = S.sx, f = sxFile();
    if (f) x.cur = f.id;
    const mark = (id, v) => $$("button", $(id)).forEach((b) => b.classList.toggle("on", b.dataset.v === String(v)));
    mark("#sxRes", x.res); mark("#sxLayout", x.fit); mark("#sxFps", x.fps); mark("#sxDenoise", x.denoise); mark("#sxMode", x.mode);
    $("#sxLite").classList.toggle("on", x.mode === "lite");
    $("#sxLite").setAttribute("aria-pressed", String(x.mode === "lite"));
    $("#sxMax").classList.toggle("on", x.mode === "max");
    $("#sxMax").setAttribute("aria-pressed", String(x.mode === "max"));
    $("#sxMaxAdd").hidden = x.mode !== "max";
    mark("#sxMaxAdd", x.maxAdd);
    $("#sxBlurAmt").value = x.blurAmt;
    $("#sxAtomPatch").checked = x.mode === "pro" && x.atomPatch !== false;
    $("#sxAtomPatch").disabled = x.mode !== "pro";
    $("#sxAtomCard").classList.toggle("is-off", x.mode !== "pro");
    $("#sxBlurOut").textContent = x.blurAmt > 0 ? `${x.blurAmt}%` : "إيقاف";
    const copy = !sxEngine(x.mode); // fast / lite / max keep the source size and frame rate, so the look controls go quiet
    ["#sxResCard", "#sxLayoutCard", "#sxFpsCard", "#sxDenoiseCard", "#sxBlurCard"].forEach((id) => $(id).classList.toggle("is-off", copy));
    $("#sxMode").title = {
      pro: "وصفة المحترفين: 60 FPS CFR حقيقية، موشن بلور، تنظيف قبل التحجيم، 1440×2560 ثم 1080×1920، CAS 0.45، NVENC CBR 45 Mbps، BT.709، وتعديل ذرّات MP4 اختياري في النهاية.",
      studio: "استوديو: ترميز كامل بالدقة والتخطيط والفريمات المختارة بدون تعديل ألوان أو حدة.",
      fast: "سريع: ينسخ ما يصلح للنسخ ويعيد ترميز الباقي فقط. الدقة والفريمات مثل المصدر.",
      max: "MAX QUALITY: ترميز حقيقي بدقة المصدر (حتى 1080p) وتوقيت إطاراته الأصلي، NVENC عند توفره، بدون فريمات مضافة. الإضافات اختيارية: بدون إضافات أو تجهيز TikTok.",
      lite: "سَطر لايت: تعديل ذرّات وتوقيت MP4 فقط (faststart، تنظيف بيانات الجهاز، وسم BT.709، مقياس وقت دقيق مع إعادة حساب التوقيتات). بدون أي ترميز، والفريمات وتزامن الصوت كما هي.",
    }[x.mode];
    const v = f?.info?.video;
    const srcFps = v?.fps ? Math.round(v.fps * 100) / 100 : null;
    // how the frame rate is reached: one short row in the info card, the long form as a tooltip
    let fpsHow = "فريمات المصدر";
    if (x.fps && srcFps && srcFps < x.fps) fpsHow = S.caps?.rife ? "توليد RIFE" : "توليد minterpolate";
    else if (x.fps && srcFps && srcFps > x.fps) fpsHow = "حذف فريمات زائدة";
    $("#sxFps").title = x.fps === 0 ? "فريمات المصدر الحقيقية وتوقيتها كما هي"
      : srcFps && srcFps < x.fps ? `الفريمات الوسطية تُولّد من ${srcFps} إلى ${x.fps}` : "بدون توليد: الفريمات الحقيقية فقط";

    // file cards
    const cards = sxVideoFiles().map((g) => {
      const gv = g.info?.video;
      const meta = g.uploading ? `يرفع ${Math.round(g.progress || 0)}%` : gv ? `${fmtBytes(g.info.size)} | ${srcFpsText(gv.fps)}` : "يحلل…";
      return `<div class="sx-file ${g.id === x.cur ? "on" : ""}" role="button" tabindex="0" data-sxfile="${g.id}">
        <video class="sx-thumb" src="${g.blobUrl}#t=0.5" muted playsinline preload="auto"></video>
        <div class="min-w-0"><div class="sx-fname" dir="auto" title="${esc(g.name)}">${esc(g.name)}</div><div class="sx-fmeta" dir="auto">${meta}</div></div>
        <button type="button" class="sx-x" data-sxremove="${g.id}" title="إزالة" aria-label="إزالة">${icon("x")}</button></div>`;
    }).join("");
    if ($("#sxFiles").dataset.html !== cards) { $("#sxFiles").innerHTML = cards; $("#sxFiles").dataset.html = cards; }

    // info card: the source as measured, and what this export will produce
    const [ow, oh] = [1080, 1920];
    const enc = encoderFor({ codec: "h264", encoder: "auto" });
    const j = sxJobFor(f);
    const outV = j?.out_info?.video;
    const rows = !f ? [["الحالة", "لا يوجد مقطع"]] : !v ? [["الحالة", f.uploading ? "يرفع المقطع…" : "يحلل المقطع…"]] : [
      ["المصدر", `${v.width}×${v.height} | ${srcFpsText(v.fps)} | ${esc(codecName(v.codec))}`],
      ["المدة", fmtDur(f.info.duration)],
      ["الدقة", copy ? "مثل المصدر" : `\u2066${ow}×${oh}\u2069${x.res === "enh" ? " · 2K Supersampling" : ""}`],
      ["الفريمات المستهدفة", copy ? `${srcFps} fps (مثل المصدر)` : x.fps ? `${x.fps} fps` : `${srcFps} fps (الأصلي)`],
      ...(copy ? [] : [["طريقة الفريمات", fpsHow], ["مضاد التشويش", { off: "إيقاف", light: x.mode === "pro" ? "خفيف · deband + hqdn3d" : "خفيف · hqdn3d", deep: "عميق · nlmeans" }[x.denoise] || "إيقاف"]]),
      ["الترميز", x.mode === "lite" ? "بدون ترميز · تعديل الحاوية فقط" : copy ? "نسخ، أو ترميز عند الحاجة" : `${enc.gpu ? "NVENC" : "CPU"} H.264${x.mode === "pro" ? " · CBR 45 Mbps · BT.709" : ""}`],
    ];
    if (outV) rows.push(["الناتج المقاس", `${outV.width}×${outV.height} | ${srcFpsText(outV.fps)}${j.verify ? (j.verify.ok ? " | الفحص مطابق" : " | الفحص غير مطابق") : ""}`]);
    if (j?.elapsed) rows.push(["مدة المعالجة", `${j.elapsed} ث`]);
    $("#sxInfo").innerHTML = rows.map(([k, val]) => `<dt>${k}</dt><dd dir="auto">${val}</dd>`).join("");

    // export button, progress, save
    const busy = j && ["queued", "running"].includes(j.status);
    const label = "تصدير الفيديو الآن";
    $("#sxExportLabel").textContent = busy ? "جاري المعالجة…" : label;
    $("#sxExport").disabled = !f || !v || f.uploading || busy || !S.system?.ok;
    const prog = $("#sxProgress");
    prog.classList.toggle("hidden", !j || j.status === "canceled");
    if (!j || j.status === "canceled") $("#sxProgressText").textContent = "";
    if (j) {
      const pct = j.status === "done" ? 100 : Math.max(0, Math.min(100, j.progress || 0));
      $("#sxProgressFill").style.width = `${pct}%`;
      $("#sxProgressText").textContent = j.status === "done" ? "اكتمل" : j.status === "error" ? `فشل: ${(j.error || "").slice(0, 80)}`
        : `${j.stage || (j.status === "queued" ? "في الانتظار" : "المعالجة")} ${pct ? Math.round(pct) + "%" : ""}`;
    }
    const outBtn = $('#sxView button[data-v="out"]');
    outBtn.disabled = !(j && j.status === "done");
    if (outBtn.disabled && x.view === "out") x.view = "src";
    mark("#sxView", x.view);
    sxPlayer(f, j);
  }
  const srcFpsText = (fps) => (fps ? `${Math.round(fps * 100) / 100} FPS` : "—");

  // the player: the source with the chosen layout drawn by CSS, or the finished file as it was encoded
  function sxPlayer(f, j) {
    const x = S.sx, vid = $("#sxVid"), bg = $("#sxBg"), phone = $("#sxPhone");
    $("#sxEmpty").classList.toggle("hidden", !!f);
    const out = x.view === "out" && j && j.status === "done";
    const src = !f ? "" : out ? `/api/download/${j.id}?inline=1` : f.blobUrl;
    if (vid.dataset.src !== src) {
      const t = vid.currentTime || 0, playing = !vid.paused;
      vid.dataset.src = src;
      vid.src = src || "";
      bg.src = out || !src ? "" : src;
      if (src) vid.addEventListener("loadedmetadata", () => { try { vid.currentTime = Math.min(t, vid.duration || 0); } catch {} if (playing) vid.play().catch(() => {}); }, { once: true });
    }
    phone.dataset.layout = out ? "result" : (sxEngine(x.mode) ? x.fit : "result");
    const v = f?.info?.video;
    $("#sxBadgeBefore").textContent = `قبل: ${v?.fps ? `\u2066${Math.round(v.fps)} FPS\u2069` : "—"}`;
    const outFps = j?.out_info?.video?.fps;
    const ltr = (t) => t.replace(/(\d+|—) FPS/, "\u2066$1 FPS\u2069");
    const after = out && outFps ? `${Math.round(outFps)} FPS (مقاس)` : !sxEngine(x.mode) ? `${v?.fps ? Math.round(v.fps) : "—"} FPS (نسخ)`
      : x.fps === 0 ? `${v?.fps ? Math.round(v.fps) : "—"} FPS الأصلي` : (v?.fps || 0) >= x.fps ? `${x.fps} FPS` : `${x.fps} FPS + سلاسة سطر`;
    $("#sxBadgeAfter").textContent = `بعد: ${ltr(after)}`;
  }

  async function sxExport() {
    const f = sxFile();
    if (!f?.info) return;
    $("#sxExport").disabled = true;
    try {
      const res = await api("/api/jobs", { method: "POST", body: JSON.stringify({ file_ids: [f.id], settings: sxSettings() }) });
      for (const j of res.jobs || []) if (!S.jobs.has(j.id)) S.jobs.set(j.id, j);
      toast("بدأت المعالجة", "ok");
    } catch (e) { toast(e.message, "err"); }
    renderSx();
  }

  function bindSx() {
    if (!$("#sxProcess")) return;
    $$("[data-sxtab]").forEach((b) => b.addEventListener("click", () => sxTab(b.dataset.sxtab)));
    const seg = (id, key, conv = (v) => v) => $(id).addEventListener("click", (e) => {
      const b = e.target.closest("button");
      if (!b || b.disabled) return;
      S.sx[key] = conv(b.dataset.v);
      sxSave();
      renderSx();
    });
    seg("#sxRes", "res"); seg("#sxLayout", "fit"); seg("#sxFps", "fps", Number); seg("#sxDenoise", "denoise"); seg("#sxView", "view");
    $("#sxMode").addEventListener("click", (e) => {
      const b = e.target.closest("button");
      if (!b || b.disabled) return;
      if (b.dataset.v === "pro" && S.sx.mode !== "pro") Object.assign(S.sx, SX_RECIPE);
      S.sx.mode = b.dataset.v;
      sxSave();
      renderSx();
    });
    // سَطر لايت: its own button, outside the encode modes; a second press returns to the pro recipe
    $("#sxLite").addEventListener("click", () => {
      if (S.sx.mode === "lite") Object.assign(S.sx, SX_RECIPE, { mode: "pro" });
      else S.sx.mode = "lite";
      sxSave();
      renderSx();
    });
    $("#sxMax").addEventListener("click", () => {
      if (S.sx.mode === "max") Object.assign(S.sx, SX_RECIPE, { mode: "pro" });
      else S.sx.mode = "max";
      sxSave();
      renderSx();
    });
    $("#sxMaxAdd").addEventListener("click", (e) => {
      const b = e.target.closest("button");
      if (!b) return;
      S.sx.maxAdd = b.dataset.v;
      sxSave();
      renderSx();
    });
    $("#sxAtomPatch").addEventListener("change", (e) => { S.sx.atomPatch = e.target.checked; sxSave(); });
    $("#sxBlurAmt").addEventListener("input", (e) => { S.sx.blurAmt = Number(e.target.value); $("#sxBlurOut").textContent = S.sx.blurAmt > 0 ? `${S.sx.blurAmt}%` : "إيقاف"; sxSave(); });
    $("#sxFiles").addEventListener("click", async (e) => {
      const rm = e.target.closest("[data-sxremove]");
      if (rm) { e.stopPropagation(); await removeFile(rm.dataset.sxremove); renderSx(); return; }
      const c = e.target.closest("[data-sxfile]");
      if (c) { S.sx.cur = c.dataset.sxfile; S.sx.view = "src"; renderSx(); }
    });
    $("#sxFiles").addEventListener("keydown", (e) => { if (e.key === "Enter" && e.target.dataset.sxfile) e.target.click(); });
    $("#sxExport").addEventListener("click", sxExport);
    $("#sxOpenDir").addEventListener("click", () => api("/api/open-output", { method: "POST" }).catch((e) => toast(e.message, "err")));
    $("#btnDiagnoseTop").addEventListener("click", () => { const f = sxFile(); if (f) S.previewId = f.id; runDiagnose(); });
    const vid = $("#sxVid"), bg = $("#sxBg");
    const playIco = (on) => { $("#sxPlayIco").innerHTML = on ? '<path d="M7 5h4v14H7zM13 5h4v14h-4z" fill="currentColor"/>' : '<path d="M8 5v14l11-7z" fill="currentColor"/>'; };
    $("#sxPlay").addEventListener("click", () => { if (!vid.src) return; vid.paused ? vid.play().catch(() => {}) : vid.pause(); });
    vid.addEventListener("play", () => { playIco(true); if (bg.src) { bg.currentTime = vid.currentTime; bg.play().catch(() => {}); } });
    vid.addEventListener("pause", () => { playIco(false); bg.pause(); });
    vid.addEventListener("seeked", () => { if (bg.src) bg.currentTime = vid.currentTime; });
    vid.addEventListener("timeupdate", () => {
      $("#sxCur").textContent = hms(vid.currentTime);
      $("#sxDur").textContent = hms(vid.duration);
      if (vid.duration) $("#sxSeek").value = Math.round((vid.currentTime / vid.duration) * 1000);
      if (bg.src && Math.abs(bg.currentTime - vid.currentTime) > 0.25) bg.currentTime = vid.currentTime;
    });
    vid.addEventListener("loadedmetadata", () => { $("#sxDur").textContent = hms(vid.duration); });
    $("#sxSeek").addEventListener("input", (e) => { if (vid.duration) vid.currentTime = (e.target.value / 1000) * vid.duration; });
    api("/api/fps/capabilities").then((c) => { S.caps = c; renderSx(); }).catch(() => {});
  }

  function settingsChanged(key) {
    studioPing("settings");
    renderAll();
    renderSpecs();
    if (key !== "caption" && key !== "auto_post" && key !== "post_mode") schedulePreview();
  }

  // ===================================================== expected output
  // image mode: a photo keeps its shape; Prism makes it 2x / 4x bigger (max 8192 px)
  function imageTarget(v) {
    const f = { fast: 2, quality: 4 }[S.settings.ai_upscale] || 1;
    const k = Math.min(f, 8192 / Math.max(v.width, v.height));
    return f === 1 ? [v.width, v.height] : [Math.floor((v.width * k) / 2) * 2, Math.floor((v.height * k) / 2) * 2];
  }
  function imageCard(f, sel) {
    const i = f.info, v = i.video, [tw, th] = imageTarget(v), s = S.settings;
    const ext = /\.jpe?g$/i.test(f.name) ? "JPG" : "PNG";
    const fx = [(s.ai_upscale || "off") !== "off" && (s.ai_upscale === "quality" ? "بريزم ألترا ×4" : "بريزم ×2"), s.smart_sharpen && "حدة متوازنة",
      (s.denoise_level ?? 0) > 0 && `تنظيف ${s.denoise_level}`, s.color_preset && s.color_preset !== "none" && `${LOOKS.find((l) => l.id === s.color_preset)?.name || s.color_preset}`, s.lut_id && "LUT"].filter(Boolean);
    const row = (label, src, dst, up) => `<dt>${label}</dt><dd>${src}</dd><span class="text-slate-600">←</span><dd class="${up ? "up" : ""}">${dst}</dd>`;
    return `
      <div class="group flex gap-4 px-5 py-4 transition-opacity ${sel ? "" : "opacity-50"}">
        <input type="checkbox" class="mt-1 h-4 w-4 shrink-0 accent-[#decca0]" data-sel="${f.id}" ${sel ? "checked" : ""} aria-label="تحديد"/>
        <button class="relative hidden h-24 w-24 shrink-0 overflow-hidden rounded-2xl sm:block border border-white/10 bg-black" data-preview="${f.id}" title="معاينة قبل وبعد">
          <img src="${f.blobUrl}" alt="" class="h-full w-full object-cover" />
          <span class="absolute inset-0 grid place-items-center bg-black/40 text-white opacity-0 transition-opacity group-hover:opacity-100">${icon("eye", "h-5 w-5")}</span>
        </button>
        <div class="min-w-0 flex-1">
          <div class="flex items-start gap-2">
            <div class="min-w-0">
              <div class="truncate text-sm font-medium text-white" dir="auto" title="${esc(f.name)}">${esc(f.name)}</div>
              <div class="mt-0.5 font-mono text-[11px] text-slate-400" dir="ltr">${icon("image", "inline h-3.5 w-3.5 align-[-2px]")} ${fmtBytes(i.size)} · ${v.width}×${v.height}</div>
            </div>
            <button class="btn btn-sm ms-auto shrink-0" data-preview="${f.id}">${icon("eye")}معاينة</button>
            <button class="btn-icon shrink-0" data-remove="${f.id}" title="إزالة">${icon("x")}</button>
          </div>
          <dl class="spec mt-3">
            <span></span><span class="text-right text-[11px] text-slate-500">الأصلي</span><span></span><span class="text-right text-[11px] text-slate-500">الناتج</span>
            ${row("الدقة", `${v.width}×${v.height}`, `${tw}×${th}`, tw > v.width)}
            ${row("الصيغة", esc(codecName(v.codec)), ext, false)}
          </dl>
          <div class="mt-3 flex flex-wrap gap-1.5">${fx.length ? fx.map((t) => `<span class="chip">${esc(t)}</span>`).join("") : `<span class="chip chip-warn">لم تختر أي تحسين بعد</span>`}</div>
        </div>
      </div>`;
  }

  function expected(info) {
    const s = S.settings, v = info.video;
    const W = s.width, H = s.height;
    const fps = s.fps || v.fps;
    let vb, label;
    if (s.rate_control === "cq") { vb = s.maxrate_mbps * 0.65; label = `CQ ${s.cq}, max ${s.maxrate_mbps} Mbps`; }
    else if (s.rate_control === "cbr") { vb = s.bitrate_mbps; label = `${s.bitrate_mbps} Mbps CBR`; }
    else { vb = s.bitrate_mbps; label = `${s.bitrate_mbps}–${s.maxrate_mbps} Mbps`; }
    const ab = info.audio ? s.audio_bitrate / 1000 : 0;
    const size = ((vb + ab) * 1e6 * (info.duration || 0)) / 8;
    const codec = { h264: "H.264 High", hevc: "HEVC Main", av1: "AV1 Main" }[s.codec];
    const notes = [];
    const srcAR = v.width / v.height;
    if (Math.abs(srcAR - W / H) > 0.01) {
      const ar = srcAR > 1.3 ? "16:9" : srcAR > 0.9 ? "1:1" : srcAR.toFixed(2);
      notes.push({ t: `${ar} → 9:16, ${{ blur: "blurred background", crop: "crop", pad: "letterbox" }[s.fit_mode]}` });
    } else if (v.width < W) notes.push({ t: `upscale ×${(W / v.width).toFixed(2)}` });
    if (s.fps && v.fps < s.fps - 0.5) {
      notes.push(s.interpolation === "none" ? { t: `${Math.round(v.fps)} → ${s.fps} fps, duplicated`, c: "chip-warn" }
        : { t: `${Math.round(v.fps)} → ${s.fps} fps, ${s.interpolation.toUpperCase()}` });
    }
    if (s.color_preset !== "none") notes.push({ t: LOOKS.find((l) => l.id === s.color_preset).en, c: "chip-ice" });
    if (s.denoise !== "off") notes.push({ t: `denoise ${s.denoise}` });
    if (v.hdr) notes.push(s.hdr_tonemap ? { t: "HDR → SDR" } : { t: "HDR kept", c: "chip-warn" });
    return { W, H, fps, label, size, codec, enc: encoderFor(), notes, ab: s.audio_bitrate };
  }

  // ===================================================== files
  function renderFiles() {
    renderSx();
    $("#fileCount").textContent = S.files.length;
    const list = $("#fileList");
    if (!S.files.length) { list.innerHTML = `<div class="empty">لا توجد ملفات</div>`; return; }
    list.innerHTML = S.files.map((f) => {
      if (f.uploading || f.error) {
        return `<div class="flex items-center gap-4 px-5 py-3.5"><div class="min-w-0 flex-1">
            <div class="truncate text-sm text-slate-200" dir="auto">${esc(f.name)}</div>
            ${f.error ? `<div class="mt-1 text-xs text-rose-300">${esc(f.error)}</div>`
              : `<div class="bar mt-2"><div style="width:${f.progress || 0}%"></div></div>
                 <div class="mt-1 text-[11px] text-slate-400">${f.progress >= 100 ? "قراءة معلومات الملف…" : `رفع ${Math.round(f.progress || 0)}%`}</div>`}
          </div>${f.error ? `<button class="btn-icon" data-remove="${f.id}" title="إزالة">${icon("x")}</button>` : ""}</div>`;
      }
      const sel = S.selected.has(f.id);
      if (f.info.image) return imageCard(f, sel);
      const i = f.info, v = i.video, a = i.audio, x = expected(i);
      const row = (label, src, dst, up) => `<dt>${label}</dt><dd>${src}</dd><span class="text-slate-600">←</span><dd class="${up ? "up" : ""}">${dst}</dd>`;
      return `
      <div class="group flex gap-4 px-5 py-4 transition-opacity ${sel ? "" : "opacity-50"}">
        <input type="checkbox" class="mt-1 h-4 w-4 shrink-0 accent-[#decca0]" data-sel="${f.id}" ${sel ? "checked" : ""} aria-label="تحديد"/>
        <button class="relative hidden h-36 w-20 shrink-0 overflow-hidden rounded-2xl sm:block border border-white/10 bg-black" data-preview="${f.id}" title="معاينة حية">
          <video src="${f.blobUrl}#t=0.5" muted playsinline webkit-playsinline preload="metadata" class="h-full w-full object-contain"></video>
          <span class="absolute inset-0 grid place-items-center bg-black/40 text-white opacity-0 transition-opacity group-hover:opacity-100">${icon("eye", "h-5 w-5")}</span>
        </button>
        <div class="min-w-0 flex-1">
          <div class="flex items-start gap-2">
            <div class="min-w-0">
              <div class="truncate text-sm font-medium text-white" dir="auto" title="${esc(f.name)}">${esc(f.name)}</div>
              <div class="mt-0.5 font-mono text-[11px] text-slate-400" dir="ltr">${fmtBytes(i.size)} · ${fmtDur(i.duration)} · ${esc(v.pix_fmt || "")}${v.hdr ? " · HDR" : ""}</div>
            </div>
            <button class="btn btn-sm ms-auto shrink-0" data-preview="${f.id}">${icon("eye")}معاينة حية</button>
            <button class="btn-icon shrink-0" data-remove="${f.id}" title="إزالة">${icon("x")}</button>
          </div>
          <dl class="spec mt-3">
            <span></span><span class="text-right text-[11px] text-slate-500">الأصلي</span><span></span><span class="text-right text-[11px] text-slate-500">الناتج</span>
            ${row("الدقة", `${v.width}×${v.height}`, `${x.W}×${x.H}`, x.W * x.H > v.width * v.height)}
            ${row("FPS", fmtFps(v.fps), fmtFps(x.fps), x.fps > v.fps + 0.5)}
            ${row("Bitrate", fmtMbps(v.bitrate), x.label, true)}
            ${row("Codec", `${codecName(v.codec)} ${esc(v.profile || "")}`, `${x.codec} · ${x.enc.name}`, false)}
            ${row("الصوت", a ? `${codecName(a.codec)} ${a.bitrate ? Math.round(a.bitrate / 1000) + "k" : ""}` : "—", a ? `AAC ${x.ab}k` : "—", false)}
            ${row("الحجم", fmtBytes(i.size), "≈ " + fmtBytes(x.size), false)}
          </dl>
          ${x.notes.length ? `<div class="mt-3 flex flex-wrap gap-1.5">${x.notes.map((n) => `<span class="chip ${n.c || ""}" dir="ltr">${esc(n.t)}</span>`).join("")}</div>` : ""}
        </div>
      </div>`;
    }).join("");
  }

  // Browser path: the fast shield. The MP4 is patched in place by mp4enhance.js (no re-encode), so it runs on every
  // iPhone, with or without WebCodecs, and never shows an engine error. HAS_WEBCODECS is recorded on <html> for a
  // future in-browser re-encoder; until one exists there is nothing to fall back from.
  document.documentElement.dataset.webcodecs = HAS_WEBCODECS ? "1" : "0";
  async function addFilesWeb(fileList) {
    const files = [...fileList].filter((f) => /\.(mp4|m4v|mov)$/i.test(f.name) || /^video\//.test(f.type));
    if (!files.length) { toast("اختر مقطع فيديو من الصور أو الملفات", "err"); return; }
    for (const file of files) {
      toast("جاري تجهيز " + file.name);
      try {
        const data = new Uint8Array(await file.arrayBuffer());
        let result = enhanceMp4Container(data, S.settings.fps || 60, S.settings.container_boost || "auto");
        if (!result.ok) result = enhanceMp4Container(data, S.settings.fps || 60, "safe"); // the gentlest patch
        if (!result.ok) { toast("هذا المقطع يحتاج تطبيق الويندوز لمعالجته", "err"); continue; }
        showWebResult(file, new Blob([result.data], { type: "video/mp4" }));
      } catch (err) {
        toast("تعذر قراءة المقطع، جرّب مرة ثانية", "err");
      }
    }
  }
  let webResultUrl = null;
  function showWebResult(file, blob) {
    if (webResultUrl) URL.revokeObjectURL(webResultUrl);
    webResultUrl = URL.createObjectURL(blob); // preview only
    const name = "satr_" + file.name.replace(/\.(mov|m4v)$/i, ".mp4");
    const out = new File([blob], name, { type: "video/mp4" });
    const canShare = !!(navigator.canShare && navigator.canShare({ files: [out] }));
    $("#modalTitle").textContent = "مقطعك جاهز";
    $("#modalBody").innerHTML = `
      <video class="mx-auto max-h-[60vh] w-full rounded-2xl bg-black" controls muted playsinline webkit-playsinline preload="metadata"></video>
      <p class="hint mt-3">${canShare ? "اضغط حفظ واختر «حفظ الفيديو» ليصل إلى الصور." : "اضغط حفظ لتنزيل المقطع."}</p>
      <button type="button" id="webSave" class="btn-cta mt-3 w-full">حفظ المقطع</button>`;
    const rv = $("#modalBody video");
    onVideoError(rv, (msg) => toast(msg, "err"));
    setVideoSource(rv, webResultUrl);
    openDlg("modal");
    $("#webSave").addEventListener("click", async (e) => {
      e.preventDefault();
      if (canShare) {
        try { await navigator.share({ files: [out], title: name }); return; } catch (x) { if (x && x.name === "AbortError") return; }
      }
      const a = document.createElement("a");
      a.href = webResultUrl; a.download = name; document.body.appendChild(a); a.click(); a.remove();
    });
  }


  function addFiles(fileList) {
    if (!WEB_MODE && !S.system?.ok) { toast("ثبّت FFmpeg أولاً", "err"); return; }
    if (WEB_MODE) { addFilesWeb(fileList); return; }
    const files = [...fileList].filter((f) => f.type.startsWith("video/") || f.type.startsWith("image/") || /\.(mkv|mts|m2ts|ts|flv|wmv|avi|3gp|m4v|mov|png|jpe?g|webp|bmp|tiff?)$/i.test(f.name));
    if (!files.length) { toast("ما فيه ملفات فيديو", "err"); return; }
    const entries = files.map((file) => ({ id: "tmp-" + Math.random().toString(36).slice(2), name: file.name, file,
      blobUrl: URL.createObjectURL(file), uploading: true, progress: 0 }));
    S.files.push(...entries);
    renderFiles();
    (async () => { for (const e of entries) await uploadOne(e); })();
  }

  function uploadOne(entry) {
    return new Promise((resolve) => {
      const fd = new FormData();
      fd.append("file", entry.file, entry.name);
      const xhr = new XMLHttpRequest();
      xhr.open("POST", "/api/upload");
      let last = 0;
      xhr.upload.onprogress = (e) => {
        if (!e.lengthComputable) return;
        entry.progress = (e.loaded / e.total) * 100;
        if (Date.now() - last > 150 || entry.progress >= 100) { last = Date.now(); renderFiles(); }
      };
      xhr.onload = () => {
        let data = null;
        try { data = JSON.parse(xhr.responseText); } catch { /* not json */ }
        if (xhr.status === 402) lockApp();
        if (xhr.status >= 200 && xhr.status < 300 && data) {
          Object.assign(entry, { id: data.id, info: data.info, uploading: false });
          delete entry.file;
          S.selected.add(data.id);
          autoDetect(data.info);
          if (!S.previewId) openPreview(data.id);
        } else {
          entry.uploading = false;
          entry.error = (data && data.detail) || `فشل الرفع (HTTP ${xhr.status})`;
        }
        renderAll();
        resolve();
      };
      xhr.onerror = () => { entry.uploading = false; entry.error = "انقطع الاتصال بالسيرفر"; renderAll(); resolve(); };
      xhr.send(fd);
    });
  }

  async function removeFile(id) {
    const f = S.files.find((x) => x.id === id);
    if (!f) return;
    if (!f.error && !String(id).startsWith("tmp-")) {
      try { await api(`/api/files/${id}`, { method: "DELETE" }); } catch { /* already gone */ }
    }
    URL.revokeObjectURL(f.blobUrl);
    S.files = S.files.filter((x) => x !== f);
    S.selected.delete(id);
    if (S.previewId === id) closePreview();
    renderAll();
  }

  // ===================================================== live preview
  let pvTimer = null, pvAbort = null, pvUrls = [];
  function openPreview(id) {
    const f = S.files.find((x) => x.id === id && x.info);
    if (!f) return;
    S.previewId = id;
    $("#previewPanel").classList.remove("hidden");
    studioPing("preview");
    $("#pvName").textContent = f.name;
    renderSpecs();
    $("#pvTime").value = 50;
    fillRange($("#pvTime"));
    bindCompare($("#pvCmp"));
    refreshPreview(true);
    $("#previewPanel").scrollIntoView({ behavior: "smooth", block: "nearest" });
  }
  function closePreview() {
    S.previewId = null;
    $("#previewPanel").classList.add("hidden");
    studioPing("preview");
  }
  function schedulePreview() {
    if (!S.previewId) return;
    clearTimeout(pvTimer);
    pvTimer = setTimeout(() => refreshPreview(false), 350);
  }
  async function refreshPreview(withOriginal) {
    const f = S.files.find((x) => x.id === S.previewId);
    if (!f) return;
    pvAbort?.abort();
    pvAbort = new AbortController();
    const t = (f.info.duration || 0) * ($("#pvTime").value / 100);
    $("#pvTimeOut").textContent = fmtDur(t);
    const st = $("#pvState");
    st.className = "chip chip-ice";
    st.innerHTML = `<span class="dot animate-pulse bg-ice"></span>يعالج الإطار…`;
    const body = (original) => JSON.stringify({ file_id: f.id, settings: S.settings, t, original });
    const get = async (original) => {
      const r = await fetch("/api/preview", { method: "POST", headers: { "Content-Type": "application/json" }, body: body(original), signal: pvAbort.signal });
      if (r.status === 402 || r.status === 401 || r.status === 403) { if (r.status === 402) lockApp(); throw new Error("license"); }
      if (!r.ok) throw new Error((await r.json().catch(() => ({}))).detail || "preview failed");
      return URL.createObjectURL(await r.blob());
    };
    try {
      const [after, before] = await Promise.all([get(false), withOriginal ? get(true) : Promise.resolve(null)]);
      pvUrls.forEach((u) => URL.revokeObjectURL(u));
      pvUrls = [after];
      $("#pvAfter").src = after;
      if (before) { $("#pvBefore").dataset.url && URL.revokeObjectURL($("#pvBefore").dataset.url); $("#pvBefore").src = before; $("#pvBefore").dataset.url = before; }
      st.className = "chip chip-ok";
      st.innerHTML = `<span class="dot bg-emerald-300"></span>محدّثة`;
      $("#pvNotes").innerHTML = expected(f.info).notes.map((n) => `<span class="chip ${n.c || ""}" dir="ltr">${esc(n.t)}</span>`).join("");
    } catch (e) {
      if (e.name === "AbortError") return;
      const why = String(e.message || "");
      const msg = why === "license" ? PV_MSG.license
        : e instanceof TypeError ? PV_MSG.network
        : /unsupported|not supported|unknown format|no video/i.test(why) ? PV_MSG.unsupported
        : PV_MSG.decode;
      st.className = "chip chip-bad";
      st.textContent = msg;
      st.title = why;
    }
  }

  // ===================================================== jobs
  const STATUS = {
    queued: ["chip", "بالانتظار"], running: ["chip chip-ice", "يعالج"], done: ["chip chip-ok", "انتهى"],
    error: ["chip chip-bad", "فشل"], canceled: ["chip chip-warn", "ملغي"],
  };
  const POST = {
    queued: ["chip", "بانتظار النشر"], uploading: ["chip chip-ice", "يرفع لتيك توك"], publishing: ["chip chip-ice", "ينشر"],
    awaiting_review: ["chip chip-warn", "بانتظار مراجعتك"], posted: ["chip chip-ok", "نُشر"],
    posted_unconfirmed: ["chip chip-warn", "نُشر؟ تحقق"], closed: ["chip", "أُغلقت النافذة"], failed: ["chip chip-bad", "فشل النشر"],
  };

  function jobHtml(j) {
    const pct = j.status === "done" ? 100 : j.progress || 0;
    const [sc, st] = STATUS[j.status] || ["chip", j.status];
    const enc = j.encoder ? `<span class="chip" dir="ltr">${j.gpu ? "GPU" : "CPU"} ${esc(j.encoder)}</span>` : "";
    let post = "";
    if (j.auto_post) {
      const [pc, pt] = POST[j.post_status] || ["chip", "نشر تلقائي"];
      post = `<div class="mt-2.5 flex flex-wrap items-center gap-2 text-xs">${icon("tiktok", "h-3.5 w-3.5 text-slate-300")}<span class="${pc}">${pt}</span>
        ${j.post_note ? `<span class="text-slate-400" dir="auto">${esc(j.post_note)}</span>` : ""}</div>`;
    }
    const stats = j.status === "running" ? `
      <div class="mt-2 flex flex-wrap gap-x-5 gap-y-1 font-mono text-[11px] text-slate-400" dir="ltr">
        ${j.stage ? `<span dir="rtl" class="text-white">${esc(j.stage)}</span>` : ""}
        <span>speed <b class="font-medium text-white">${j.speed ? j.speed.toFixed(2) + "x" : "…"}</b></span>
        <span>fps <b class="font-medium text-white">${j.fps ?? "…"}</b></span>
        <span>eta <b class="font-medium text-white">${j.eta != null ? fmtDur(j.eta) : "…"}</b></span>
        <span>elapsed <b class="font-medium text-white">${fmtDur(j.elapsed)}</b></span></div>` : "";
    let done = "";
    if (j.status === "done") {
      const ov = (j.out_info || {}).video || {};
      done = `<div class="mt-2 flex flex-wrap gap-x-4 gap-y-1 font-mono text-[11px] text-slate-300" dir="ltr">
          <span>${ov.width || "?"}×${ov.height || "?"}</span><span>${fmtFps(ov.fps)}</span><span>${fmtMbps(ov.bitrate)}</span><span>${codecName(ov.codec)}</span>
          <span>${fmtBytes(j.src_size)} → <span class="text-ice">${fmtBytes(j.output_size)}</span></span><span>${fmtDur(j.elapsed)}</span></div>
        <div class="mt-1 truncate font-mono text-[11px] text-slate-500" dir="ltr">${esc(j.output)}</div>`;
      const sv = (j.src_info || {}).video || {};
      if (sv.width) {
        const a = srcScore(sv), b = Math.max(a, outScore(ov));
        done += `<div class="sp-result mt-3"><div class="sp-score"><span>${a}</span><i>إلى</i><b>${b}/100</b></div>
          <table><thead><tr><th></th><th>الأصل</th><th>الناتج</th></tr></thead><tbody>
          <tr><th>الدقة</th><td>${sv.width}×${sv.height}</td><td class="out">${ov.width || "?"}×${ov.height || "?"}</td></tr>
          <tr><th>الفريمات</th><td>${fmtFps(sv.fps)}</td><td class="out">${ov.fps ? fmtFps(ov.fps) : "60fps"} CFR</td></tr>
          <tr><th>الألوان</th><td>${esc(sv.color_primaries || (isHdr(sv) ? "HDR" : "—"))}</td><td class="out">BT.709</td></tr></tbody></table></div>`;
      }
    }
    if (j.status === "done" && j.verify) {
      const vf = j.verify, bad = vf.checks.filter((c) => !c.ok && !c.info);
      done += `<details class="mt-3 rounded-2xl border ${vf.ok ? "border-emerald-300/25 bg-emerald-300/[.05]" : "border-rose-300/30 bg-rose-300/[.06]"} px-3 py-2 text-xs" ${vf.ok ? "" : "open"}>
        <summary class="cursor-pointer ${vf.ok ? "text-emerald-200" : "text-rose-200"}">فحص <bdi dir="ltr">ffprobe</bdi>: ${vf.ok ? `الملف مطابق لمواصفات ${esc(vf.label || "60fps")}` : `${bad.length} من ${vf.checks.length} بنود غير مطابقة`}</summary>
        <table class="mt-2 w-full text-[11px]"><thead><tr class="text-slate-400"><th class="text-start">البند</th><th class="text-start">المطلوب</th><th class="text-start">الفعلي</th><th></th></tr></thead><tbody>
        ${vf.checks.map((c) => `<tr><td>${esc(c.name)}</td><td dir="auto">${esc(c.expected)}</td><td dir="auto" class="${c.ok ? "text-slate-200" : "text-rose-200"}">${esc(c.actual)}</td><td>${c.info ? "للعلم" : c.ok ? "مطابق" : "غير مطابق"}</td></tr>`).join("")}
        </tbody></table></details>`;
    }
    if (j.status === "done") done += fpsLabHtml(j.id);
    const err = j.status === "error" ? `<pre class="mt-2 max-h-32 overflow-auto whitespace-pre-wrap rounded-2xl bg-black/30 p-3 font-mono text-[11px] text-rose-200 scroll-thin" dir="ltr">${esc(j.error)}</pre>` : "";
    const notes = (j.notes || []).length ? `<ul class="mt-2 space-y-0.5 text-[11px] text-slate-400">${j.notes.map((n) => `<li dir="auto">${esc(n)}</li>`).join("")}</ul>` : "";
    const actions = [];
    if (j.status === "done") {
      actions.push(`<button class="btn btn-sm" data-dl="${j.id}">${icon("download")}تحميل</button>`);
      actions.push(`<button class="btn btn-sm btn-gold" data-chrome="${j.id}">${icon("tiktok")}نشر على TikTok</button>`);
      actions.push(`<button class="btn btn-sm" data-ext-guide="1" title="إضافة المتصفح للرفع التلقائي">${icon("gear")}إضافة المتصفح</button>`);
      actions.push(`<button class="btn btn-sm" data-openout="1">${icon("download")}فتح مجلد الناتج</button>`);
      actions.push(`<button class="btn btn-sm" data-compare="${j.id}">${icon("split")}قبل وبعد</button>`);
      if (!j.src_info?.image) actions.push(`<button class="btn btn-sm" data-syncpv="${j.id}" title="الأصل والناتج جنباً إلى جنب على نفس الساعة">${icon("split")}معاينة متزامنة</button>`);
      actions.push(`<button class="btn btn-sm" data-fpslab="${j.id}" title="إعادة ترميز تجريبية بإعدادات منصة مفترضة وقياس SSIM / PSNR / VMAF">${icon("split")}مختبر الرفع</button>`);
      const posting = ["queued", "uploading", "publishing", "awaiting_review"].includes(j.post_status);
      if (!posting) actions.push(`<button class="btn btn-sm" data-post="${j.id}">${icon("tiktok")}نشر تلقائي في تيك توك</button>`);
    }
    if (j.status === "queued" || j.status === "running") actions.push(`<button class="btn btn-sm btn-danger" data-cancel="${j.id}">إلغاء</button>`);
    if (["done", "error", "canceled"].includes(j.status)) {
      actions.push(`<a class="btn-icon ms-auto" href="/api/jobs/${j.id}/log" target="_blank" title="سجل FFmpeg">${icon("log")}</a>`);
      actions.push(`<button class="btn-icon" data-deljob="${j.id}" title="إزالة من القائمة">${icon("x")}</button>`);
    }
    return `<div class="px-5 py-4" data-job="${j.id}">
        <div class="flex flex-wrap items-center gap-2">
          <div class="min-w-0 flex-1 truncate text-sm text-white" dir="auto">${esc(j.filename)}</div>
          <span class="chip" dir="ltr">${esc(j.preset)}</span>${enc}<span class="${sc}">${st}</span></div>
        <div class="mt-3 flex items-center gap-3">
          <div class="bar ${j.status === "done" ? "ok" : ""}"><div style="width:${pct}%"></div></div>
          <span class="w-10 text-left font-mono text-[11px] text-slate-300" dir="ltr">${Math.floor(pct)}%</span></div>
        ${stats}${done}${post}${err}${notes}
        ${actions.length ? `<div class="mt-3 flex flex-wrap items-center gap-2">${actions.join("")}</div>` : ""}
      </div>`;
  }

  function renderJobs() {
    studioPing("jobs");
    const jobs = [...S.jobs.values()].sort((a, b) => b.created - a.created);
    $("#jobCount").textContent = jobs.length;
    $("#jobList").innerHTML = jobs.length ? jobs.map(jobHtml).join("") : `<div class="empty">لا توجد مهام</div>`;
    renderSx();
  }

  function updateJob(j) {
    const prev = S.jobs.get(j.id);
    S.jobs.set(j.id, j);
    studioPing("jobs");
    const el = $(`[data-job="${j.id}"]`);
    if (el && prev) { el.outerHTML = jobHtml(j); renderSx(); }
    else renderJobs();
    if (prev && prev.status !== j.status) {
      if (j.status === "done") toast(`انتهى: ${j.filename}`, "ok");
      if (j.status === "error") toast(`فشل: ${j.filename}`, "err");
    }
    if (prev && prev.post_status !== j.post_status) {
      if (j.post_status === "posted") toast(`نُشر على تيك توك: ${j.filename}`, "ok");
      if (j.post_status === "awaiting_review") toast("الفيديو جاهز في تيك توك. راجعه واضغط نشر في نافذة المتصفح");
      if (j.post_status === "failed") toast(`فشل النشر: ${j.post_note}`, "err");
    }
  }

  function connectSSE() {
    const es = new EventSource("/api/events");
    const state = $("#sseState");
    es.onopen = () => { state.className = "chip"; state.innerHTML = `<span class="dot bg-emerald-300"></span>متصل`; };
    es.onerror = () => { state.className = "chip chip-warn"; state.innerHTML = `<span class="dot animate-pulse bg-amber-300"></span>إعادة الاتصال`; };
    es.onmessage = (e) => {
      const msg = JSON.parse(e.data);
      if (msg.type === "snapshot") { S.jobs = new Map(msg.jobs.map((j) => [j.id, j])); renderJobs(); }
      else if (msg.type === "job") updateJob(msg.job);
      else if (msg.type === "removed") { S.jobs.delete(msg.id); renderJobs(); }
      else if (msg.type === "license") {
        S.app.license = msg.license;
        if (!msg.license.active) {
          $$(".dlg.grid").forEach(closeDlg);
          renderLicense();
          const why = { suspended: "تم إيقاف هذا الكود", revoked: "تم إيقاف هذا الكود", expired: "انتهت صلاحية الاشتراك",
            device_reset: "أُلغي تفعيل هذا الجهاز من الإدارة", invalid_key: "هذا الكود لم يعد صالحاً" }[msg.license.reason];
          toast(why ? `${why}. تواصل مع الدعم` : "تم إلغاء التفعيل", "err");
        }
      }
      else if (msg.type === "tiktok") {
        const wasLinking = S.tiktok.busy === "link";
        S.tiktok = msg.status;
        renderTikTok();
        if (wasLinking && !S.tiktok.busy) toast(S.tiktok.linked ? "تم ربط حساب تيك توك" : (S.tiktok.error || "لم يكتمل الربط"), S.tiktok.linked ? "ok" : "err");
      }
    };
  }

  async function startProcessing() {
    const ids = S.files.filter((f) => S.selected.has(f.id) && f.info).map((f) => f.id);
    if (!ids.length) return;
    $("#btnStart").disabled = true;
    try {
      const res = await api("/api/jobs", { method: "POST", body: JSON.stringify({ file_ids: ids, settings: S.settings }) });
      toast(res.jobs.length > 1 ? `أُضيف ${res.jobs.length} فيديو للمعالجة` : "أُضيف الفيديو للمعالجة", "ok");
    } catch (e) {
      toast(e.message, "err");
    } finally {
      renderAction();
    }
  }

  function renderAction() {
    const n = S.files.filter((f) => S.selected.has(f.id) && f.info).length;
    $("#btnStart").disabled = !n || !S.system?.ok;
    $("#btnStartLabel").textContent = (n > 1 ? `ابدأ المعالجة (${n})` : "ابدأ المعالجة") + (S.settings.auto_post ? " والنشر" : "");
  }

  async function downloadEnhanced(jobId) {
    const j = S.jobs.get(jobId);
    const fname = (j && j.filename) ? j.filename.replace(/\.[^.]+$/, "") + ".mp4" : jobId + ".mp4";
    const boost = S.settings && S.settings.container_boost;
    try {
      const resp = await fetch("/api/download/" + jobId);
      if (!resp.ok) { toast("فشل تحميل الملف", "err"); return; }
      var buf = new Uint8Array(await resp.arrayBuffer());
      if (boost && boost !== "off" && typeof enhanceMp4Container === "function") {
        var r = enhanceMp4Container(buf, 60, boost);
        if (r.ok) {
          buf = r.data;
          if (r.notes.length) toast(r.notes.join(" / "));
        }
      }
      var blob = new Blob([buf], { type: "video/mp4" });
      var a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = fname;
      document.body.appendChild(a);
      a.click();
      setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
    } catch (err) { toast(err.message || "خطأ في التحميل", "err"); }
  }

  function showExtGuide() {
    const title = "إضافة المتصفح للرفع التلقائي";
    const body = `<div class="space-y-3 text-sm text-slate-200">
      <p>إضافة <b>Satr Studio Upload Helper</b> تفعّل خيار "Upload HD" تلقائياً عند فتح صفحة الرفع في تيك توك.</p>
      <ol class="list-decimal space-y-2 ps-5">
        <li><a class="underline text-gold" href="/api/ext-download" download="satr-chrome-extension.zip">حمّل ملف الإضافة (ZIP)</a> وفُكّ الضغط في أي مجلد</li>
        <li>افتح <code class="code">chrome://extensions</code> في متصفح Chrome (أو Edge) وفعّل <b>وضع المطوّر (Developer mode)</b></li>
        <li>اضغط <b>"تحميل إضافة غير مضغوطة" (Load unpacked)</b> واختر المجلد المفكوك</li>
      </ol>
      <p class="text-xs text-slate-400">بعد التثبيت، كل مرة تفتح صفحة رفع تيك توك تشوف شارة سَطر ستوديو ويتفعّل Upload HD تلقائياً.</p>
    </div>`;
    $("#modalTitle").textContent = title;
    $("#modalBody").innerHTML = body;
    $("#modal").classList.remove("hidden");
    try { api("/api/open-ext-folder", { method: "POST" }).catch(() => {}); } catch {}
  }

  function openCompare(jobId) {
    const j = S.jobs.get(jobId);
    const f = S.files.find((x) => x.id === j.file_id);
    $("#modalTitle").textContent = j.filename;
    if (f && f.info?.image) {  // photos: a before/after slider on the full-size result
      const v = f.info.video;
      $("#modalBody").innerHTML = `
        <div class="cmp mx-auto max-h-[72vh] rounded-[22px]" data-cmp style="aspect-ratio:${v.width}/${v.height};max-width:min(100%,calc(72vh*${v.width / v.height}))">
          <img src="/api/download/${jobId}?inline=1" alt="بعد" draggable="false" />
          <img class="top" src="${f.blobUrl}" alt="قبل" draggable="false" />
          <span class="tag left-3">قبل</span><span class="tag right-3">بعد</span>
          <div class="handle"><div class="knob"><svg class="h-4 w-4"><use href="#i-arrows"/></svg></div></div>
        </div>
        <div class="mt-3 flex justify-center gap-2"><a class="btn btn-sm" href="/api/download/${jobId}">${icon("download")}حفظ الصورة</a></div>`;
      openDlg("modal");
      bindCompare($("#modalBody [data-cmp]"));
      return;
    }
    $("#modalBody").innerHTML = `
      <div class="grid gap-3 ${f ? "sm:grid-cols-2" : ""}">
        ${f ? `<div><div class="mb-1 text-xs text-slate-400">الأصلي</div><video id="cmpA" src="${f.blobUrl}" class="max-h-[70vh] w-full rounded-2xl bg-black" controls muted playsinline webkit-playsinline preload="metadata"></video></div>` : ""}
        <div><div class="mb-1 text-xs text-slate-400">الناتج</div><video id="cmpB" src="/api/download/${jobId}?inline=1" class="max-h-[70vh] w-full rounded-2xl bg-black" controls muted playsinline webkit-playsinline preload="metadata"></video></div>
      </div>
      ${f ? `<div class="mt-3 flex justify-center"><button id="cmpSync" class="btn btn-sm">${icon("play")}تشغيل الاثنين معاً</button></div>` : ""}`;
    openDlg("modal");
    const sync = $("#cmpSync");
    if (sync) sync.onclick = () => { const a = $("#cmpA"), b = $("#cmpB"); a.currentTime = b.currentTime = 0; a.play(); b.play(); };
  }

  // ===================================================== boot
  function renderAll() {
    if (!S.settings.codec) return;
    renderPresets();
    renderFiles();
    renderAction();
    renderSx();
  }

  function bindUI() {
    document.addEventListener("click", (e) => {
      const o = e.target.closest("[data-open]");
      if (o) { e.preventDefault(); openDlg(o.dataset.open); return; }
      const c = e.target.closest("[data-close]");
      if (c) { closeDlg(c.closest(".dlg")); return; }
      if (e.target.classList.contains("dlg")) closeDlg(e.target);
    });
    document.addEventListener("keydown", (e) => { if (e.key === "Escape") $$(".dlg.grid").forEach(closeDlg); });

    // Safari opens a file dropped outside the drop zone as a download; the window swallows those drops.
    ["dragover", "drop"].forEach((ev) => window.addEventListener(ev, (e) => { e.preventDefault(); }, { capture: true }));
    const dz = $("#dropzone");
    ["dragenter", "dragover"].forEach((ev) => document.addEventListener(ev, (e) => { e.preventDefault(); if (!$("#app").classList.contains("hidden")) dz.classList.add("drag"); }));
    ["dragleave", "drop"].forEach((ev) => document.addEventListener(ev, (e) => {
      e.preventDefault();
      if (ev === "dragleave" && e.relatedTarget) return;
      dz.classList.remove("drag");
    }));
    // dropped folders are walked too, so a whole folder of photos or clips is one drag
    const walk = (entry) => new Promise((res) => {
      if (!entry) return res([]);
      if (entry.isFile) return entry.file((f) => res([f]), () => res([]));
      const rd = entry.createReader(), out = [];
      const more = () => rd.readEntries(async (ents) => {
        if (!ents.length) return res((await Promise.all(out.map(walk))).flat());
        out.push(...ents); more();
      }, () => res([]));
      more();
    });
    document.addEventListener("drop", async (e) => {
      if ($("#app").classList.contains("hidden")) return;
      const items = [...(e.dataTransfer?.items || [])].map((it) => it.webkitGetAsEntry?.()).filter(Boolean);
      if (items.some((x) => x.isDirectory)) addFiles((await Promise.all(items.map(walk))).flat());
      else if (e.dataTransfer?.files?.length) addFiles(e.dataTransfer.files);
    });
    if (IS_MOBILE) {
      $("#folderInput")?.remove(); // folder picking is a desktop feature; iOS treats it as a download prompt
      $("#btnFolder")?.closest("div")?.classList.add("hidden");
    } else {
      $("#folderInput").setAttribute("webkitdirectory", "");
      $("#btnFolder").addEventListener("click", () => $("#folderInput").click());
      $("#folderInput").addEventListener("change", (e) => { addFiles(e.target.files); e.target.value = ""; });
    }
    $("#fileInput").addEventListener("change", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const picked = [...(e.target.files || [])];
      e.target.value = ""; // the same clip can be picked again
      if (picked.length) addFiles(picked);
    });

    $("#fileList").addEventListener("click", (e) => {
      const rm = e.target.closest("[data-remove]");
      if (rm) return removeFile(rm.dataset.remove);
      const pv = e.target.closest("[data-preview]");
      if (pv) openPreview(pv.dataset.preview);
    });
    $("#fileList").addEventListener("change", (e) => {
      const cb = e.target.closest("[data-sel]");
      if (!cb) return;
      cb.checked ? S.selected.add(cb.dataset.sel) : S.selected.delete(cb.dataset.sel);
      renderAll();
    });
    $("#btnSelectAll").onclick = () => {
      const ready = S.files.filter((f) => f.info);
      const all = ready.every((f) => S.selected.has(f.id));
      ready.forEach((f) => (all ? S.selected.delete(f.id) : S.selected.add(f.id)));
      renderAll();
    };
    $("#btnClearFiles").onclick = async () => { for (const f of [...S.files]) if (!f.uploading) await removeFile(f.id); };

    $("#pvClose").onclick = closePreview;
    $("#pvTime").addEventListener("input", (e) => { fillRange(e.target); clearTimeout(pvTimer); pvTimer = setTimeout(() => refreshPreview(true), 250); });

    $("#jobList").addEventListener("click", async (e) => {
      const c = e.target.closest("[data-cancel]"), d = e.target.closest("[data-deljob]"), cmp = e.target.closest("[data-compare]");
      const pb = e.target.closest("[data-post]");
      if (pb) { openPost(pb.dataset.post); return; }
      const sp = e.target.closest("[data-syncpv]");
      if (sp) { openSyncPreview(sp.dataset.syncpv); return; }
      const lb = e.target.closest("[data-fpslab]");
      if (lb) { if (!(S.fpsLab || {})[lb.dataset.fpslab]?.busy) runFpsLab(lb.dataset.fpslab); return; }
      const dl = e.target.closest("[data-dl]");
      if (dl) { downloadEnhanced(dl.dataset.dl); return; }
      const cr = e.target.closest("[data-chrome]");
      if (cr) { try { await api(`/api/jobs/${cr.dataset.chrome}/chrome-upload`, { method: "POST" }); toast("فُتحت صفحة الرفع في متصفحك الافتراضي ومجلد الملف، اسحب الملف للصفحة"); } catch (err) { toast(err.message, "err"); } return; }
      if (e.target.closest("[data-ext-guide]")) { showExtGuide(); return; }
      if (e.target.closest("[data-openout]")) { try { await api("/api/open-output", { method: "POST" }); } catch (err) { toast(err.message, "err"); } return; }
      try {
        if (c) await api(`/api/jobs/${c.dataset.cancel}/cancel`, { method: "POST" });
        if (d) await api(`/api/jobs/${d.dataset.deljob}`, { method: "DELETE" });
      } catch (err) { toast(err.message, "err"); }
      if (cmp) openCompare(cmp.dataset.compare);
    });
    // posting a finished video on request: caption, then review or publish right away
    let postJob = null;
    function openPost(id) {
      const j = S.jobs.get(id);
      if (!j) return;
      postJob = id;
      $("#postFile").textContent = j.filename;
      if (!$("#postCaption").value) $("#postCaption").value = S.settings?.caption || "";
      $("#postCapCount").textContent = `${$("#postCaption").value.length} / 2200`;
      const linked = !!S.tiktok?.linked;
      $("#postNotLinked").classList.toggle("hidden", linked);
      $("#postBtn").disabled = false; // without a saved session the sign-in window opens by itself
      openDlg("post");
    }
    $("#postCaption").addEventListener("input", (e) => { $("#postCapCount").textContent = `${e.target.value.length} / 2200`; });
    $("#postMode").addEventListener("click", (e) => {
      const b = e.target.closest("button[data-v]");
      if (b) $$("#postMode button").forEach((x) => x.classList.toggle("on", x === b));
    });
    $("#postForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      if (!postJob) return;
      const mode = $("#postMode button.on")?.dataset.v || "review";
      $("#postBtn").disabled = true;
      try {
        await api(`/api/jobs/${postJob}/post`, { method: "POST", body: JSON.stringify({ caption: $("#postCaption").value, post_mode: mode }) });
        closeDlg($("#dlg-post"));
        toast(mode === "publish" ? "يفتح كروم ويرفع الفيديو وينشره" : "يفتح كروم ويرفع الفيديو، وأنت تضغط نشر");
      } catch (err) { toast(err.message, "err"); } finally { $("#postBtn").disabled = false; }
    });

    $("#btnClearDone").onclick = async () => {
      for (const j of [...S.jobs.values()]) if (["done", "error", "canceled"].includes(j.status)) {
        try { await api(`/api/jobs/${j.id}`, { method: "DELETE" }); } catch { /* ignore */ }
      }
    };
    $("#btnOpenOut").onclick = async () => { try { await api("/api/open-output", { method: "POST" }); } catch (e) { toast(e.message, "err"); } };
    $("#btnStart").onclick = startProcessing;
    $("#btnRefreshSys").onclick = () => loadSystem(true);

    $("#ttLink").onclick = async () => {
      try { await api("/api/tiktok/link", { method: "POST" }); S.tiktok.busy = "link"; renderTikTok(); toast("سجّل دخولك في نافذة المتصفح التي فُتحت"); }
      catch (e) { toast(e.message, "err"); }
    };
    $("#ttUnlink").onclick = async () => {
      try { S.tiktok = await api("/api/tiktok/unlink", { method: "POST" }); renderTikTok(); } catch (e) { toast(e.message, "err"); }
    };
  }

  let unlockedOnce = false;
  async function afterUnlock() {
    if (unlockedOnce) return;
    unlockedOnce = true;
    await loadSystem();
    try { await loadPresets(); } catch { toast("تعذر تحميل الإعدادات الجاهزة", "err"); }
    try { S.tiktok = await api("/api/tiktok"); } catch { /* ignore */ }
    renderTikTok();
    renderAll();
    renderJobs();
    connectSSE();
  }


  // ===================================================== in-app update
  function bindUpdate() {
    const btn = $("#btnUpdate"), dot = btn.querySelector(".upd-dot");
    let busy = false;
    const quiet = async () => {
      try { const u = await api("/api/update"); dot.classList.toggle("hidden", !u.available);
        btn.title = u.available ? `تحديث جديد: ${u.latest} (عندك ${u.current})` : `البرنامج محدّث (${u.current})`; } catch { /* offline */ }
    };
    btn.addEventListener("click", async () => {
      if (busy) return;
      busy = true; btn.classList.add("spin");
      try {
        const u = await api("/api/update");
        if (!u.available) { toast(`البرنامج محدّث. نسختك ${u.current}`, "ok"); return; }
        if (!u.can_install) { toast(`فيه نسخة جديدة ${u.latest}. نزّلها من صفحة التحميل`, "info"); return; }
        if (!confirm(`فيه نسخة جديدة ${u.latest} (عندك ${u.current}).\nأحدّث الحين؟ البرنامج بيسكّر ويفتح من جديد خلال ثواني.\n(أو خلّه، يتحدث لحاله لما تسكّر البرنامج)`)) return;
        await api("/api/update", { method: "POST" });
        toast("جاري تنزيل التحديث…", "info");
        for (;;) {
          await new Promise((r) => setTimeout(r, 700));
          let st; try { st = await api("/api/update/state"); } catch { break; } // the app closed itself to restart
          if (st.status === "error") { toast("فشل التحديث: " + st.error, "err"); break; }
          btn.title = `تنزيل ${st.progress}%`;
          if (st.status === "installing") { toast("خلص التنزيل. البرنامج يتحدث ويفتح من جديد…", "ok"); break; }
          if (st.status === "ready" && !st.install_requested) await api("/api/update", { method: "POST" });
        }
      } catch (e) { toast(e.message || "ما قدرت أتحقق من التحديثات", "err"); }
      finally { busy = false; btn.classList.remove("spin"); }
    });
    (async () => {
      await quiet();
      try {
        // silent updates: the app downloads new versions by itself and installs them when you close it
        for (let i = 0; i < 40; i++) {
          await new Promise((r) => setTimeout(r, 30000));
          const st = await api("/api/update/state");
          if (st.status === "ready") { dot.classList.remove("hidden"); btn.title = `تحديث ${st.version} جاهز: يتركب لما تسكّر البرنامج (أو اضغط للتحديث الحين)`;
            toast(`النسخة ${st.version} جاهزة، وتُثبَّت تلقائياً عند إغلاق البرنامج`, "info"); return; }
        }
      } catch { /* offline: the button still works later */ }
    })();
  }

  // ===================================================== audio tools
  function bindAudioTools() {
    const pickBtn = $("#audioPick"), nameEl = $("#audioName"), fileInput = $("#audioInput");
    const processBtn = $("#btnAudioProcess"), resultBox = $("#audioResult"), dlLink = $("#audioDownload");
    const reverbCb = $("#audioReverb");
    let audioFile = null, audioSpeed = "1.0";

    if (!pickBtn) return;
    pickBtn.addEventListener("click", () => fileInput.click());
    fileInput.addEventListener("change", () => {
      if (fileInput.files.length) {
        audioFile = fileInput.files[0];
        nameEl.textContent = audioFile.name;
        processBtn.disabled = false;
      }
    });
    const speedSeg = document.querySelector('[data-seg="audio_speed"]');
    if (speedSeg) {
      speedSeg.addEventListener("click", (e) => {
        const btn = e.target.closest("[data-v]");
        if (!btn) return;
        audioSpeed = btn.dataset.v;
        speedSeg.querySelectorAll("[data-v]").forEach((b) => b.classList.toggle("active", b === btn));
      });
      const def = speedSeg.querySelector('[data-v="1.0"]');
      if (def) def.classList.add("active");
    }

    processBtn.addEventListener("click", async () => {
      if (!audioFile) return;
      processBtn.disabled = true;
      processBtn.textContent = "جاري المعالجة...";
      resultBox.classList.add("hidden");
      try {
        var useReverb = reverbCb && reverbCb.checked;
        var blob;
        if (WEB_MODE) {
          blob = await processAudioClientSide(audioFile, audioSpeed, useReverb);
        } else {
          const fd = new FormData();
          fd.append("file", audioFile);
          fd.append("speed", audioSpeed);
          fd.append("reverb", useReverb ? "true" : "false");
          const resp = await fetch("/api/audio-process?speed=" + audioSpeed + "&reverb=" + useReverb, {
            method: "POST", body: fd
          });
          if (!resp.ok) throw new Error((await resp.json().catch(() => ({}))).detail || "فشلت المعالجة");
          blob = await resp.blob();
        }
        const url = URL.createObjectURL(blob);
        dlLink.href = url;
        dlLink.download = "satr_audio_" + audioSpeed + "x" + (useReverb ? "_reverb" : "") + ".wav";
        resultBox.classList.remove("hidden");
        toast("تم معالجة الصوت بنجاح");
      } catch (err) { toast(err.message || "خطأ في المعالجة", "err"); }
      finally { processBtn.disabled = false; processBtn.textContent = "معالجة وتصدير"; }
    });
  }

  // ===================================================== beat detector (Web Audio API)
  function bindBeatDetector() {
    const pickBtn = $("#beatPick"), nameEl = $("#beatName"), fileInput = $("#beatInput");
    const detectBtn = $("#btnBeatDetect"), resultBox = $("#beatResult"), timesEl = $("#beatTimes"), copyBtn = $("#btnBeatCopy");
    let beatFile = null;

    if (!pickBtn) return;
    pickBtn.addEventListener("click", () => fileInput.click());
    fileInput.addEventListener("change", () => {
      if (fileInput.files.length) {
        beatFile = fileInput.files[0];
        nameEl.textContent = beatFile.name;
        detectBtn.disabled = false;
      }
    });

    detectBtn.addEventListener("click", async () => {
      if (!beatFile) return;
      detectBtn.disabled = true;
      detectBtn.textContent = "جاري التحليل...";
      resultBox.classList.add("hidden");
      try {
        const ctx = new (window.AudioContext || window.webkitAudioContext)();
        const buf = await beatFile.arrayBuffer();
        const audio = await ctx.decodeAudioData(buf);
        const data = audio.getChannelData(0);
        const sr = audio.sampleRate;
        const winSize = Math.round(sr * 0.02);
        var energies = [];
        for (var i = 0; i < data.length; i += winSize) {
          var sum = 0;
          for (var j = i; j < Math.min(i + winSize, data.length); j++) sum += data[j] * data[j];
          energies.push(sum / winSize);
        }
        var avgWin = 43;
        var beats = [];
        var minGap = Math.round(0.3 * sr / winSize);
        var lastBeat = -minGap;
        for (var k = avgWin; k < energies.length; k++) {
          var localAvg = 0;
          for (var m = k - avgWin; m < k; m++) localAvg += energies[m];
          localAvg /= avgWin;
          if (energies[k] > localAvg * 1.5 && (k - lastBeat) >= minGap) {
            beats.push(+((k * winSize / sr).toFixed(3)));
            lastBeat = k;
          }
        }
        ctx.close();
        timesEl.value = beats.join("\n");
        resultBox.classList.remove("hidden");
        toast("تم استخراج " + beats.length + " ضربة إيقاع");
      } catch (err) { toast(err.message || "فشل تحليل الصوت", "err"); }
      finally { detectBtn.disabled = false; detectBtn.textContent = "تحليل الإيقاع"; }
    });

    if (copyBtn) {
      copyBtn.addEventListener("click", () => {
        timesEl.select();
        navigator.clipboard.writeText(timesEl.value).then(() => toast("تم نسخ الأوقات")).catch(() => { document.execCommand("copy"); toast("تم النسخ"); });
      });
    }
  }

  // ===================================================== upgraded quality checker
  function bindQualityChecker() {
    const btn = $("#ttCheckBtn"), out = $("#ttCheckOut");
    if (!btn || !out) return;
    btn.onclick = async () => {
      const url = $("#ttCheckUrl").value.trim();
      if (!url) return;
      out.innerHTML = '<p class="text-slate-400">جاري الفحص...</p>';
      btn.disabled = true;
      if (WEB_MODE) {
        out.innerHTML = '<p class="text-amber-300">فحص الجودة متاح فقط في تطبيق سطح المكتب. استخدم أدوات تحسين الحاوية وتسريع الصوت مباشرة من المتصفح.</p>';
        btn.disabled = false;
        return;
      }
      try {
        const r = await api("/api/tiktok-check", { method: "POST", body: JSON.stringify({ url }) });
        var report = r.report || "";
        var html = '<div class="space-y-2">';
        html += '<p class="font-medium text-white">' + esc(report.split("\n")[0] || "نتائج الفحص") + '</p>';
        var lines = report.split("\n").slice(1);
        if (lines.length) {
          html += '<table class="w-full text-xs"><tbody>';
          for (var i = 0; i < lines.length; i++) {
            var l = lines[i].trim();
            if (!l) continue;
            var parts = l.split(/:\s*/);
            if (parts.length >= 2) {
              html += '<tr class="border-b border-white/5"><td class="py-1 text-slate-400">' + esc(parts[0]) + '</td><td class="py-1 text-white font-mono" dir="ltr">' + esc(parts.slice(1).join(": ")) + '</td></tr>';
            } else {
              html += '<tr><td colspan="2" class="py-1 text-slate-300">' + esc(l) + '</td></tr>';
            }
          }
          html += '</tbody></table>';
        }
        var score = 0;
        if (/1080|1920|2160|3840/i.test(report)) score += 30;
        if (/60\s*(fps|فريم)/i.test(report)) score += 25;
        if (/h\.?264|hevc|avc/i.test(report)) score += 20;
        if (/[5-9]\d?\s*mbps|[1-9]\d\s*mbps/i.test(report)) score += 25;
        else if (/[2-4]\s*mbps/i.test(report)) score += 10;
        var label = score >= 80 ? "ممتاز" : score >= 50 ? "جيد" : score >= 25 ? "متوسط" : "ضعيف";
        var color = score >= 80 ? "text-emerald-400" : score >= 50 ? "text-amber-300" : "text-rose-400";
        html += '<div class="mt-2 flex items-center gap-3"><span class="text-xs text-slate-400">تقييم الجاهزية:</span>';
        html += '<div class="flex-1 h-2 rounded-full bg-white/10 overflow-hidden"><div class="h-full rounded-full ' + (score >= 80 ? "bg-emerald-400" : score >= 50 ? "bg-amber-300" : "bg-rose-400") + '" style="width:' + score + '%"></div></div>';
        html += '<span class="text-sm font-medium ' + color + '">' + label + ' (' + score + '/100)</span></div>';
        html += '</div>';
        out.innerHTML = html;
      } catch (err) { out.innerHTML = '<p class="text-rose-300">' + esc(err.message) + '</p>'; }
      finally { btn.disabled = false; }
    };
  }

  // ===================================================== web mode (static hosting, no Python server)
  const WEB_PRESETS = [
    { id: "ultra_crisp", name: "Ultra Crisp 60fps", badge: "TikTok", tagline: "H.264 High@4.2 · CRF 16 · 1080x1920 60fps",
      settings: { preset: "ultra_crisp", width: 1080, height: 1920, fps: 60, codec: "h264", encoder: "auto",
        rate_control: "vbr", bitrate_mbps: 20, maxrate_mbps: 25, cq: 18, quality_preset: "max",
        sharpen: 0.6, smart_sharpen: false, denoise: "light", ai_upscale: "off", silk: "off",
        motion_blur: "off", color_preset: "none", saturation: 1, contrast: 1, brightness: 0,
        hdr_tonemap: true, warmth: 0, gamma: 1, vibrance: 0, tiktok_mode: "size", out_res: "1080",
        audio_bitrate: 320, audio_normalize: false, strip_metadata: true,
        container_boost: "auto", quick_boost: false, fit_mode: "blur", blur_strength: 20,
        interpolation: "blend", lut_id: null, auto_post: false, post_mode: "review", caption: "" } },
  ];

  function webBootSettings() {
    return { ...WEB_PRESETS[0].settings };
  }

  function webModeInit() {
    WEB_MODE = true;
    S.app = { name: "Satr Studio", price: "", purchase_url: "#", instagram_url: "#",
              license: { active: true, hwid: "web", key: "web", expires_at: null } };
    S.system = { ok: true, version: "web", nvenc: {}, gpu: "" };
    S.presets = WEB_PRESETS;
    S.settings = webBootSettings();
    S.settings.denoise_level = 25;
    $$(".app-name").forEach((e) => (e.textContent = S.app.name));
    document.title = S.app.name;
    // hide desktop-only sections
    var hide = ["#sysBadges", "#ffmpegMissing", "#tiktokSection", "#btnUpdate", "#actHwid"];
    hide.forEach(function(sel) { var el = $(sel); if (el) el.classList.add("hidden"); });
    if ("serviceWorker" in navigator && location.protocol === "https:") navigator.serviceWorker.register("/sw.js").catch(() => {});
    unlockApp();
    syncForm();
    renderAll();
    renderJobs();
    toast("اختر مقطعك من الصور أو الملفات، وسنتولى الباقي");
  }

  function processAudioClientSide(file, speed, reverb) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = async () => {
        try {
          const ctx = new (window.AudioContext || window.webkitAudioContext)();
          const decoded = await ctx.decodeAudioData(reader.result);
          const rate = parseFloat(speed) || 1.0;
          const offCtx = new OfflineAudioContext(decoded.numberOfChannels,
            Math.ceil(decoded.length / rate), decoded.sampleRate);
          const src = offCtx.createBufferSource();
          src.buffer = decoded;
          src.playbackRate.value = rate;
          if (reverb) {
            const conv = offCtx.createConvolver();
            const irLen = offCtx.sampleRate * 1.5;
            const irBuf = offCtx.createBuffer(2, irLen, offCtx.sampleRate);
            for (var ch = 0; ch < 2; ch++) {
              var d = irBuf.getChannelData(ch);
              for (var i = 0; i < irLen; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / irLen, 2.5);
            }
            conv.buffer = irBuf;
            const dry = offCtx.createGain(); dry.gain.value = 0.7;
            const wet = offCtx.createGain(); wet.gain.value = 0.3;
            src.connect(dry); src.connect(conv); conv.connect(wet);
            dry.connect(offCtx.destination); wet.connect(offCtx.destination);
          } else {
            src.connect(offCtx.destination);
          }
          src.start();
          const rendered = await offCtx.startRendering();
          const wavBlob = audioBufferToWav(rendered);
          ctx.close();
          resolve(wavBlob);
        } catch (e) { reject(e); }
      };
      reader.onerror = () => reject(new Error("فشل قراءة الملف"));
      reader.readAsArrayBuffer(file);
    });
  }

  function audioBufferToWav(buffer) {
    const numCh = buffer.numberOfChannels, sr = buffer.sampleRate, len = buffer.length;
    const bytesPerSample = 2, blockAlign = numCh * bytesPerSample;
    const dataSize = len * blockAlign;
    const buf = new ArrayBuffer(44 + dataSize);
    const view = new DataView(buf);
    function writeStr(off, str) { for (var i = 0; i < str.length; i++) view.setUint8(off + i, str.charCodeAt(i)); }
    writeStr(0, "RIFF"); view.setUint32(4, 36 + dataSize, true); writeStr(8, "WAVE");
    writeStr(12, "fmt "); view.setUint32(16, 16, true); view.setUint16(20, 1, true);
    view.setUint16(22, numCh, true); view.setUint32(24, sr, true);
    view.setUint32(28, sr * blockAlign, true); view.setUint16(32, blockAlign, true);
    view.setUint16(34, 16, true); writeStr(36, "data"); view.setUint32(40, dataSize, true);
    var off = 44;
    var channels = [];
    for (var c = 0; c < numCh; c++) channels.push(buffer.getChannelData(c));
    for (var i = 0; i < len; i++) {
      for (var c = 0; c < numCh; c++) {
        var s = Math.max(-1, Math.min(1, channels[c][i]));
        view.setInt16(off, s < 0 ? s * 0x8000 : s * 0x7FFF, true);
        off += 2;
      }
    }
    return new Blob([buf], { type: "audio/wav" });
  }

  // read-only bridge for the studio layout (studio.js): state, the one setter, and the quality scores
  window.SatrStudio = { S, setSetting, srcScore: (v) => srcScore(v), outScore: (o) => outScore(o || {}), get web() { return WEB_MODE; } };

  async function boot() {
    bindSpecular();
    bindUI();
    bindForm();
    bindActivation();
    bindAudioTools();
    bindBeatDetector();
    bindQualityChecker();
    bindSx();
    $$("[data-cmp]").forEach((el, i) => bindCompare(el, i));
    $$("[data-demo]").forEach(gameDemo);
    $$("[data-fps-demo]").forEach(fpsDemo);
    try {
      await loadApp();
      if (S.app.license.active) { bindUpdate(); await afterUnlock(); }
    } catch {
      webModeInit();
    }
  }

  boot();
})();
