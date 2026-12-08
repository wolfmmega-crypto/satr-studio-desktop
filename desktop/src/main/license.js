"use strict";

/**
 * License client, compatible with the Python desktop app: same HWID derivation, same Fernet-encrypted
 * %APPDATA%/SatrStudio/license.dat, same admin API (activate / verify). The server stays the authority.
 */
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const API_BASE = process.env.SATR_API_BASE || "https://satr-admin-teal.vercel.app";
const SALT = Buffer.from("satr-studio-desktop/v2");
const KEY_RE = /^SATR(-[A-Z0-9]{4}){3}$/;
const OFFLINE_GRACE_DAYS = 3;

const ERRORS_AR = {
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
  needs_online_check: "يحتاج البرنامج اتصال إنترنت للتحقق من الاشتراك",
  not_activated: "البرنامج غير مفعّل",
};
const LOCKING = new Set(["invalid_key", "suspended", "expired", "trial_used", "device_reset", "bad_device", "tier_mobile"]);

function dataDir() {
  if (process.env.SATR_DATA_DIR) return process.env.SATR_DATA_DIR;
  if (process.platform === "win32") return path.join(process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"), "SatrStudio");
  if (process.platform === "darwin") return path.join(os.homedir(), "Library", "Application Support", "SatrStudio");
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "SatrStudio");
}

function rawMachineId() {
  try {
    if (process.platform === "win32") {
      const out = execFileSync("reg", ["query", "HKLM\\SOFTWARE\\Microsoft\\Cryptography", "/v", "MachineGuid", "/reg:64"], { encoding: "utf8", windowsHide: true });
      const m = out.match(/MachineGuid\s+REG_SZ\s+([^\s]+)/);
      if (m) return m[1];
    }
    for (const p of ["/etc/machine-id", "/var/lib/dbus/machine-id"]) {
      if (fs.existsSync(p)) return fs.readFileSync(p, "utf8").trim();
    }
  } catch {
    /* fall through */
  }
  const mac = Object.values(os.networkInterfaces()).flat().find((i) => i && !i.internal && i.mac !== "00:00:00:00:00:00");
  return `${mac ? mac.mac.replace(/:/g, "") : "0"}-${os.hostname()}`;
}

const HWID = process.env.SATR_FAKE_HWID || "pc_" + crypto.createHash("sha256").update(Buffer.concat([SALT, Buffer.from(rawMachineId())])).digest("hex").slice(0, 40);
const DEVICE_NAME = (process.platform === "win32" ? `Windows PC · ${os.hostname()}` : `${os.type()} · ${os.hostname()}`).slice(0, 80);

/* ------------------------------------------------ Fernet (cryptography.io spec) */
function fernetKey() {
  const k = crypto.createHash("sha256").update(Buffer.concat([SALT, Buffer.from(HWID)])).digest();
  return { sign: k.subarray(0, 16), enc: k.subarray(16, 32) };
}

function b64urlDecode(s) {
  return Buffer.from(s.toString().trim().replace(/-/g, "+").replace(/_/g, "/"), "base64");
}

function fernetEncrypt(plain) {
  const { sign, enc } = fernetKey();
  const iv = crypto.randomBytes(16);
  const ts = Buffer.alloc(8);
  ts.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 1000)));
  const c = crypto.createCipheriv("aes-128-cbc", enc, iv);
  const body = Buffer.concat([Buffer.from([0x80]), ts, iv, c.update(plain), c.final()]);
  const mac = crypto.createHmac("sha256", sign).update(body).digest();
  return Buffer.concat([body, mac]).toString("base64").replace(/\+/g, "-").replace(/\//g, "_");
}

function fernetDecrypt(token) {
  const { sign, enc } = fernetKey();
  const raw = b64urlDecode(token);
  if (raw.length < 57 || raw[0] !== 0x80) throw new Error("bad token");
  const body = raw.subarray(0, raw.length - 32);
  const mac = raw.subarray(raw.length - 32);
  if (!crypto.timingSafeEqual(mac, crypto.createHmac("sha256", sign).update(body).digest())) throw new Error("bad token");
  const d = crypto.createDecipheriv("aes-128-cbc", enc, body.subarray(9, 25));
  return Buffer.concat([d.update(body.subarray(25)), d.final()]).toString("utf8");
}

/* ------------------------------------------------------------------ manager */
class LicenseManager {
  constructor({ version = "3.0.0", fetchImpl = globalThis.fetch } = {}) {
    this.version = version;
    this.fetch = fetchImpl;
    this.file = path.join(dataDir(), "license.dat");
    this.state = this.load();
    this.reason = "";
  }

  load() {
    try {
      return JSON.parse(fernetDecrypt(fs.readFileSync(this.file, "utf8")));
    } catch {
      return null;
    }
  }

  save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, fernetEncrypt(JSON.stringify(this.state)));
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
      hwid: HWID.slice(3, 15),
      version: this.version,
    };
  }

  async request(p, body) {
    let res;
    try {
      res = await this.fetch(API_BASE + p, {
        method: "POST",
        headers: { "Content-Type": "application/json", "User-Agent": `SatrStudioDesktop/${this.version}` },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15000),
      });
    } catch {
      const e = new Error("offline");
      e.code = 0;
      throw e;
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const detail = res.status === 429 ? "rate_limited" : typeof data.detail === "string" && data.detail ? data.detail : `http_${res.status}`;
      const e = new Error(detail);
      e.code = res.status;
      throw e;
    }
    return data;
  }

  store(key, res) {
    this.state = {
      key,
      customer: res.customer || "",
      plan: res.plan || null,
      expires_at: res.expires_at || null,
      max_devices: res.max_devices || null,
      last_online: Date.now() / 1000,
    };
    this.reason = "";
    this.save();
  }

  async activate(input) {
    const key = String(input || "").replace(/\s+/g, "").toUpperCase();
    if (!KEY_RE.test(key)) throw Object.assign(new Error("bad_format"), { messageAr: ERRORS_AR.bad_format });
    try {
      this.store(key, await this.request("/api/activate", { key, device_id: HWID, device_name: DEVICE_NAME }));
    } catch (e) {
      e.messageAr = ERRORS_AR[e.message] || `فشل التفعيل (${e.message})`;
      throw e;
    }
    return this.status();
  }

  async revalidate() {
    if (!this.state) return this.status();
    try {
      this.store(this.state.key, await this.request("/api/verify", { key: this.state.key, device_id: HWID, device_name: DEVICE_NAME }));
    } catch (e) {
      if (LOCKING.has(e.message) || e.code === 403 || e.code === 404) this.deactivate(e.message);
    }
    return this.status();
  }

  deactivate(reason = "") {
    this.state = null;
    this.reason = reason;
    try {
      fs.unlinkSync(this.file);
    } catch {
      /* already gone */
    }
  }
}

module.exports = { LicenseManager, HWID, ERRORS_AR, fernetEncrypt, fernetDecrypt, dataDir };
