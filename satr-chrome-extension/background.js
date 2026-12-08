/*
 * Satr extension service worker.
 * - Reads the real Content-Length of a TikTok CDN play URL (HEAD, then a 1-byte Range GET), which a content
 *   script cannot do across origins.
 * - Activates / verifies the Satr license with the same server and key format as the Windows and web apps.
 */
const API_BASE = "https://satr-admin-teal.vercel.app";
const KEY_RE = /^SATR(-[A-Z0-9]{4}){3}$/;
const OFFLINE_GRACE_DAYS = 7;
const CDN_HOST = /(^|\.)(tiktokcdn(-us|-eu)?\.com|tiktokv\.(com|us|eu)|byteoversea\.com|ibyteimg\.com|tiktok\.com)$/;

const ERRORS_AR = {
  invalid_key: "الكود غير موجود. تأكد منه أو تواصل معنا",
  bad_format: "صيغة الكود غير صحيحة. الشكل الصحيح: SATR-XXXX-XXXX-XXXX",
  suspended: "هذا الاشتراك موقوف. تواصل معنا على إنستغرام @satr_kw",
  expired: "انتهت مدة الاشتراك. جدّده من المتجر أو إنستغرام @satr_kw",
  trial_used: "خلصت مقاطع الكود التجريبي. اشترك من المتجر أو إنستغرام @satr_kw",
  device_limit: "هذا الكود مفعّل على الحد الأقصى من الأجهزة. تواصل معنا لإعادة التعيين",
  device_reset: "أُلغي ربط هذا الجهاز بالكود. أدخل الكود من جديد",
  rate_limited: "محاولات كثيرة. انتظر دقائق ثم حاول مرة أخرى",
  offline: "تعذر الاتصال بسيرفر سَطر. تأكد من الإنترنت",
  needs_online_check: "تحتاج الإضافة اتصال إنترنت للتحقق من الاشتراك",
  not_activated: "الإضافة غير مفعّلة",
};
const LOCKING = new Set(["invalid_key", "suspended", "expired", "device_reset", "bad_device"]);

async function deviceId() {
  const { device } = await chrome.storage.local.get("device");
  if (device) return device;
  const b = crypto.getRandomValues(new Uint8Array(16));
  const id = "ext_" + [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
  await chrome.storage.local.set({ device: id });
  return id;
}

async function licenseStatus() {
  const { license } = await chrome.storage.local.get("license");
  let reason = "";
  if (!license) reason = "not_activated";
  else if (license.expires_at && new Date(license.expires_at) < new Date()) reason = "expired";
  else if (Date.now() / 1000 - (license.last_online || 0) > OFFLINE_GRACE_DAYS * 86400) reason = "needs_online_check";
  const key = license?.key || "";
  return { active: !reason, reason, reasonAr: ERRORS_AR[reason] || "", key: key ? `${key.slice(0, 9)}…${key.slice(-4)}` : "", customer: license?.customer || "", expiresAt: license?.expires_at || null };
}

async function request(path, body) {
  let res;
  try {
    res = await fetch(API_BASE + path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(15000) });
  } catch {
    throw Object.assign(new Error("offline"), { code: 0 });
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(res.status === 429 ? "rate_limited" : typeof data.detail === "string" && data.detail ? data.detail : `http_${res.status}`), { code: res.status });
  return data;
}

async function store(key, res) {
  await chrome.storage.local.set({ license: { key, customer: res.customer || "", plan: res.plan || null, expires_at: res.expires_at || null, last_online: Date.now() / 1000 } });
}

async function activate(input) {
  const key = String(input || "").replace(/\s+/g, "").toUpperCase();
  if (!KEY_RE.test(key)) return { ok: false, message: ERRORS_AR.bad_format };
  try {
    await store(key, await request("/api/activate", { key, device_id: await deviceId(), device_name: "Chrome extension" }));
    return { ok: true, status: await licenseStatus() };
  } catch (e) {
    return { ok: false, message: ERRORS_AR[e.message] || `فشل التفعيل (${e.message})` };
  }
}

async function revalidate() {
  const { license } = await chrome.storage.local.get("license");
  if (!license) return licenseStatus();
  try {
    await store(license.key, await request("/api/verify", { key: license.key, device_id: await deviceId(), device_name: "Chrome extension" }));
  } catch (e) {
    if (LOCKING.has(e.message) || e.code === 403 || e.code === 404) await chrome.storage.local.remove("license");
  }
  return licenseStatus();
}

/** Size in bytes of the file behind a CDN URL. */
async function contentLength(url) {
  const u = new URL(url);
  if (u.protocol !== "https:" || !CDN_HOST.test(u.hostname)) throw new Error("رابط غير تابع لسيرفرات تيك توك");
  const head = await fetch(url, { method: "HEAD", credentials: "omit", cache: "no-store" }).catch(() => null);
  const len = Number(head?.headers.get("content-length") || 0);
  if (head?.ok && len > 1) return { bytes: len, type: head.headers.get("content-type") || "", via: "HEAD" };
  const ranged = await fetch(url, { headers: { Range: "bytes=0-0" }, credentials: "omit", cache: "no-store" });
  const total = /\/(\d+)\s*$/.exec(ranged.headers.get("content-range") || "");
  await ranged.body?.cancel().catch(() => {});
  if (total) return { bytes: Number(total[1]), type: ranged.headers.get("content-type") || "", via: "Range" };
  const plain = Number(ranged.headers.get("content-length") || 0);
  if (ranged.ok && plain > 1) return { bytes: plain, type: ranged.headers.get("content-type") || "", via: "GET" };
  throw new Error(`لم يرسل السيرفر حجم الملف (HTTP ${ranged.status})`);
}

chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  (async () => {
    switch (msg?.type) {
      case "license:status":
        return licenseStatus();
      case "license:activate":
        return activate(msg.key);
      case "license:refresh":
        return revalidate();
      case "license:remove":
        await chrome.storage.local.remove("license");
        return licenseStatus();
      case "cdn:size":
        try {
          return { ok: true, ...(await contentLength(msg.url)) };
        } catch (e) {
          return { ok: false, error: e.message };
        }
      default:
        return null;
    }
  })().then(reply);
  return true;
});

chrome.runtime.onInstalled.addListener(async () => {
  const { settings } = await chrome.storage.local.get("settings");
  if (!settings) await chrome.storage.local.set({ settings: { hd: true, noFilters: true, card: true } });
});

chrome.runtime.onStartup.addListener(() => revalidate());
