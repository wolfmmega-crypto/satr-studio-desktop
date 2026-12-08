/**
 * Web / iOS license client. Same server and key format as the Windows app.
 * Requests go to /api/license/* on this origin; vercel.json rewrites them to the Satr license server,
 * so the browser never needs a cross-origin request.
 */
const STORE = "satr.license";
const DEVICE = "satr.device";
const KEY_RE = /^SATR(-[A-Z0-9]{4}){3}$/;
const OFFLINE_GRACE_DAYS = 7;

export const ERRORS_AR = {
  invalid_key: "الكود غير موجود. تأكد منه أو تواصل معنا",
  bad_format: "صيغة الكود غير صحيحة. الشكل الصحيح: SATR-XXXX-XXXX-XXXX",
  bad_device: "تعذر التعرف على هذا الجهاز",
  suspended: "هذا الاشتراك موقوف. تواصل معنا على إنستغرام @satr_kw",
  expired: "انتهت مدة الاشتراك. جدّده من المتجر أو إنستغرام @satr_kw",
  trial_used: "خلصت مقاطع الكود التجريبي. اشترك من المتجر أو إنستغرام @satr_kw",
  device_limit: "هذا الكود مفعّل على الحد الأقصى من الأجهزة. تواصل معنا لإعادة التعيين",
  device_reset: "أُلغي ربط هذا الجهاز بالكود. أدخل الكود من جديد",
  rate_limited: "محاولات كثيرة. انتظر دقائق ثم حاول مرة أخرى",
  offline: "تعذر الاتصال بسيرفر سَطر. تأكد من الإنترنت",
  needs_online_check: "يحتاج التطبيق اتصال إنترنت للتحقق من الاشتراك",
  not_activated: "التطبيق غير مفعّل على هذا الجهاز",
};
const LOCKING = new Set(["invalid_key", "suspended", "expired", "device_reset", "bad_device"]);

function deviceId() {
  let id = localStorage.getItem(DEVICE);
  if (!id) {
    const b = crypto.getRandomValues(new Uint8Array(16));
    id = "web_" + [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
    localStorage.setItem(DEVICE, id);
  }
  return id;
}

function deviceName() {
  const ua = navigator.userAgent;
  const kind = /iPhone/.test(ua) ? "iPhone" : /iPad/.test(ua) ? "iPad" : /Android/.test(ua) ? "Android" : /Mac/.test(ua) ? "Mac" : /Windows/.test(ua) ? "Windows" : "Web";
  const browser = /CriOS|Chrome/.test(ua) ? "Chrome" : /Safari/.test(ua) ? "Safari" : "Browser";
  return `${kind} · ${browser} (web)`;
}

export class WebLicense {
  constructor({ version = "3.0.0", base = "/api/license" } = {}) {
    this.version = version;
    this.base = base;
    this.reason = "";
    try {
      this.state = JSON.parse(localStorage.getItem(STORE) || "null");
    } catch {
      this.state = null;
    }
  }

  activeReason() {
    const st = this.state;
    if (!st) return this.reason || "not_activated";
    if (st.expires_at && new Date(st.expires_at) < new Date()) return "expired";
    if (Date.now() / 1000 - (st.last_online || 0) > OFFLINE_GRACE_DAYS * 86400) return "needs_online_check";
    return "";
  }

  status() {
    const reason = this.activeReason();
    const st = this.state || {};
    const key = st.key || "";
    return {
      active: reason === "",
      reason,
      reasonAr: ERRORS_AR[reason] || "",
      key: key ? `${key.slice(0, 9)}…${key.slice(-4)}` : "",
      plan: st.plan || null,
      customer: st.customer || "",
      expiresAt: st.expires_at || null,
      hwid: deviceId().slice(4, 16),
      version: this.version,
    };
  }

  async request(path, body) {
    let res;
    try {
      res = await fetch(this.base + path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout ? AbortSignal.timeout(15000) : undefined,
      });
    } catch {
      throw Object.assign(new Error("offline"), { code: 0 });
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const detail = res.status === 429 ? "rate_limited" : typeof data.detail === "string" && data.detail ? data.detail : `http_${res.status}`;
      throw Object.assign(new Error(detail), { code: res.status });
    }
    return data;
  }

  store(key, res) {
    this.state = { key, customer: res.customer || "", plan: res.plan || null, expires_at: res.expires_at || null, last_online: Date.now() / 1000 };
    this.reason = "";
    localStorage.setItem(STORE, JSON.stringify(this.state));
  }

  async activate(input) {
    const key = String(input || "").replace(/\s+/g, "").toUpperCase();
    if (!KEY_RE.test(key)) throw Object.assign(new Error("bad_format"), { messageAr: ERRORS_AR.bad_format });
    try {
      this.store(key, await this.request("/activate", { key, device_id: deviceId(), device_name: deviceName() }));
    } catch (e) {
      e.messageAr = ERRORS_AR[e.message] || `فشل التفعيل (${e.message})`;
      throw e;
    }
    return this.status();
  }

  async revalidate() {
    if (!this.state) return this.status();
    try {
      this.store(this.state.key, await this.request("/verify", { key: this.state.key, device_id: deviceId(), device_name: deviceName() }));
    } catch (e) {
      if (LOCKING.has(e.message) || e.code === 403 || e.code === 404) this.deactivate(e.message);
    }
    return this.status();
  }

  deactivate(reason = "") {
    this.state = null;
    this.reason = reason;
    localStorage.removeItem(STORE);
  }
}
