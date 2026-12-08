"""License activation: SATR-XXXX-XXXX-XXXX keys checked by the Satr admin API on Vercel, bound to this PC's HWID.

The server is the authority. The answer is cached (encrypted with a key derived from the HWID) so the app keeps
working offline for OFFLINE_GRACE_DAYS; it re-checks at start, every VERIFY_INTERVAL_MIN and before each job,
so a code suspended from the admin panel stops working at the next check.
"""
from __future__ import annotations

import base64
import hashlib
import json
import os
import platform
import re
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
import uuid
from datetime import datetime, timezone
from pathlib import Path

from cryptography.fernet import Fernet, InvalidToken

from . import license_token
from .config import CONFIG, user_data_dir

try:
    from ._version import APP_VERSION  # written by the release build
except Exception:  # source checkout
    APP_VERSION = "2.0.0"
LICENSE_FILE = user_data_dir() / "license.dat"
_SALT = b"satr-studio-desktop/v2"
KEY_RE = re.compile(r"^SATR(-[A-Z0-9]{4}){3}$")


# ------------------------------------------------------------------ hardware id
def _raw_machine_id() -> str:
    try:
        if sys.platform.startswith("win"):
            import winreg

            with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, r"SOFTWARE\Microsoft\Cryptography",
                                0, winreg.KEY_READ | winreg.KEY_WOW64_64KEY) as k:
                return winreg.QueryValueEx(k, "MachineGuid")[0]
        if sys.platform == "darwin":
            out = subprocess.run(["ioreg", "-rd1", "-c", "IOPlatformExpertDevice"],
                                 capture_output=True, text=True, timeout=10).stdout
            for line in out.splitlines():
                if "IOPlatformUUID" in line:
                    return line.split('"')[-2]
        for p in ("/etc/machine-id", "/var/lib/dbus/machine-id"):
            if Path(p).exists():
                return Path(p).read_text().strip()
    except Exception:
        pass
    return f"{uuid.getnode():x}-{platform.node()}"


def hardware_id() -> str:
    return "pc_" + hashlib.sha256(_SALT + _raw_machine_id().encode()).hexdigest()[:40]


HWID = os.environ.get("SATR_FAKE_HWID") or hardware_id()
DEVICE_NAME = f"Windows PC · {platform.node()}"[:80] if os.name == "nt" else f"{platform.system()} · {platform.node()}"[:80]


def _parse_iso(s: str | None) -> datetime | None:
    try:
        return datetime.strptime(s, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc) if s else None
    except ValueError:
        return None


# --------------------------------------------------------------- local storage
def _fernet() -> Fernet:
    return Fernet(base64.urlsafe_b64encode(hashlib.sha256(_SALT + HWID.encode()).digest()))


def _save(state: dict) -> None:
    LICENSE_FILE.write_bytes(_fernet().encrypt(json.dumps(state).encode()))


def _load() -> dict | None:
    try:
        return json.loads(_fernet().decrypt(LICENSE_FILE.read_bytes()))
    except (OSError, InvalidToken, json.JSONDecodeError):
        return None


# ------------------------------------------------------------------- manager
ERRORS_AR = {
    "invalid_key": "الكود غير موجود. تأكد منه أو تواصل معنا",
    "bad_format": "صيغة الكود غير صحيحة. الشكل الصحيح: SATR-XXXX-XXXX-XXXX",
    "bad_device": "تعذر التعرف على هذا الجهاز",
    "suspended": "هذا الاشتراك موقوف. تواصل معنا على إنستغرام @satr_kw",
    "expired": "انتهت مدة الاشتراك. جدّده من المتجر أو إنستغرام @satr_kw",
    "trial_used": "خلصت مقاطع الكود التجريبي. اشترك من المتجر أو إنستغرام @satr_kw وكمّل بدون حدود",
    "device_limit": "هذا الكود مفعّل على الحد الأقصى من الأجهزة. تواصل معنا لإعادة التعيين",
    "device_reset": "أُلغي ربط هذا الجهاز بالكود. أدخل الكود من جديد",
    "rate_limited": "محاولات كثيرة. انتظر دقائق ثم حاول مرة أخرى",
    "offline": "تعذر الاتصال بسيرفر سَطر. تأكد من الإنترنت",
    "needs_online_check": "يحتاج البرنامج اتصال إنترنت للتحقق من الاشتراك",
    "bad_token": "رد السيرفر غير موقّع أو تم التلاعب به. تأكد من اتصالك ثم أعد المحاولة",
    "tier_mobile": "هذا كود باقة الجوال، يشتغل في استوديو الجوال فقط. تطبيق الويندوز ضمن باقة الكمبيوتر أو الباقة الشاملة",
}
LOCKING = {"invalid_key", "suspended", "expired", "trial_used", "device_reset", "bad_device", "tier_mobile"}


class LicenseError(Exception):
    def __init__(self, detail: str, code: int) -> None:
        super().__init__(detail)
        self.detail, self.code = detail, code

    @property
    def message_ar(self) -> str:
        return ERRORS_AR.get(self.detail, f"فشل التحقق ({self.detail})")


class LicenseManager:
    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.state: dict | None = _load()  # {key, customer, plan, expires_at, max_devices, last_online}
        self.reason = ""
        self.info: dict = {}
        self.on_change = lambda status: None  # set by main: pushes the new state to the open window

    @property
    def server(self) -> str:
        return str(CONFIG["API_BASE_URL"]).rstrip("/")

    def _req(self, path: str, data: dict | None = None) -> dict:
        req = urllib.request.Request(
            self.server + path, data=json.dumps(data).encode() if data is not None else None,
            headers={"Content-Type": "application/json", "User-Agent": f"SatrStudioDesktop/{APP_VERSION}"})
        try:
            with urllib.request.urlopen(req, timeout=15) as r:
                return json.loads(r.read())
        except urllib.error.HTTPError as e:
            try:
                detail = json.loads(e.read()).get("detail", "")
            except Exception:
                detail = ""
            if e.code == 429:
                detail = "rate_limited"
            raise LicenseError(detail if isinstance(detail, str) and detail else f"http_{e.code}", e.code) from None
        except (urllib.error.URLError, TimeoutError, OSError):
            raise LicenseError("offline", 0) from None

    def _body(self, key: str) -> dict:
        return {"key": key, "device_id": HWID, "device_name": DEVICE_NAME}

    def fetch_info(self) -> dict:
        """Price and purchase link from the admin (falls back to client_config.json)."""
        try:
            self.info = self._req("/api/info")
        except LicenseError:
            pass
        return self.info

    # state ---------------------------------------------------------------
    def _is_active(self) -> tuple[bool, str]:
        st = self.state
        if not st:
            return False, self.reason or "not_activated"
        exp = _parse_iso(st.get("expires_at"))
        if exp and exp < datetime.now(timezone.utc):
            return False, "expired"
        grace = float(CONFIG.get("OFFLINE_GRACE_DAYS", 3)) * 86400
        if time.time() - st.get("last_online", 0) > grace:
            return False, "needs_online_check"
        return True, ""

    def is_active(self) -> bool:
        with self.lock:
            return self._is_active()[0]

    def status(self) -> dict:
        with self.lock:
            active, reason = self._is_active()
            st = self.state or {}
            key = st.get("key", "")
            return {
                "active": active,
                "reason": reason,
                "reason_ar": ERRORS_AR.get(reason, ""),
                "key": f"{key[:9]}…{key[-4:]}" if key else "",
                "plan": st.get("plan"),
                "customer": st.get("customer", ""),
                "expires_at": st.get("expires_at"),
                "hwid": HWID[3:15],
                "app_version": APP_VERSION,
            }

    def _store(self, key: str, res: dict) -> None:
        """Only a server answer carrying a valid signed token is trusted; its signed claims win over the JSON."""
        try:
            claims = license_token.verify(str(res.get("token") or ""), key, HWID)
        except ValueError:
            raise LicenseError("bad_token", 0) from None
        with self.lock:
            self.state = {"key": key, "customer": res.get("customer", ""), "plan": claims.get("plan"),
                          "tier": claims.get("tier"), "expires_at": claims.get("lic_exp"),
                          "max_devices": claims.get("max_devices"), "token": res["token"],
                          "last_online": time.time()}
            self.reason = ""
            _save(self.state)

    # actions ---------------------------------------------------------------
    def activate(self, key: str) -> dict:
        key = re.sub(r"\s+", "", key).upper()
        if not KEY_RE.match(key):
            raise LicenseError("bad_format", 400)
        res = self._req("/api/activate", self._body(key))
        self._store(key, res)
        self.on_change(self.status())
        return self.status()

    def revalidate(self) -> None:
        """Ask the server again; drop the license if it was suspended, expired, deleted or the device was reset."""
        st = self.state
        if not st:
            return
        try:
            res = self._req("/api/verify", self._body(st["key"]))
            self._store(st["key"], res)
        except LicenseError as e:
            if e.detail in LOCKING or e.code in (403, 404):
                self.deactivate(reason=e.detail)

    def check_before_job(self, info: dict | None = None) -> None:
        """Online check before processing (counted as a job in the admin stats); offline is fine inside the grace period."""
        st = self.state
        if st and info:
            try:
                v = info.get("video") or {}
                src = {"width": max(16, min(8192, int(v.get("width") or 1080))),
                       "height": max(16, min(8192, int(v.get("height") or 1920))),
                       "fps": max(1.0, min(480.0, float(v.get("fps") or 30))),
                       "duration": max(0.0, min(36000.0, float(info.get("duration") or 0))),
                       "audio": bool(info.get("audio", True)), "hdr": False}
                self._req("/api/plan", {**self._body(st["key"]), "mode": "export", "input_name": "input.mp4",
                                        "info": src, "settings": {}})
                with self.lock:
                    st["last_online"] = time.time()
                    _save(st)
            except LicenseError as e:
                if e.detail in LOCKING or e.code in (403, 404):
                    self.deactivate(reason=e.detail)
                elif e.detail != "offline":
                    self.revalidate()
        else:
            self.revalidate()
        active, reason = self._is_active()
        if not active:
            raise LicenseError(reason or "not_activated", 402)

    def deactivate(self, reason: str = "") -> None:
        with self.lock:
            self.state, self.reason = None, reason
            LICENSE_FILE.unlink(missing_ok=True)
        self.on_change(self.status())

    def start_background_checks(self) -> None:
        def loop() -> None:
            self.fetch_info()
            while True:
                self.revalidate()
                time.sleep(max(1.0, float(CONFIG.get("VERIFY_INTERVAL_MIN", 15))) * 60)

        threading.Thread(target=loop, daemon=True).start()


licenses = LicenseManager()
