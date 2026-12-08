"""User-editable settings in client_config.json (next to the exe / project root) and per-user data paths."""
from __future__ import annotations

import copy
import json
import os
import sys
from pathlib import Path

from .ffmpeg_utils import BASE_DIR

CONFIG_PATH = BASE_DIR / "client_config.json"

DEFAULTS: dict = {
    # Satr admin API on Vercel (license checks)
    "API_BASE_URL": "https://satr-admin-teal.vercel.app",
    # Fallbacks only: the purchase link and price come from the admin's PURCHASE_URL / PRICE_LABEL
    "PURCHASE_URL": "https://satr-studio-nine.vercel.app/#buy",
    "INSTAGRAM_URL": "https://instagram.com/satr_kw",
    "CONTACT_URL": "",
    "APP_NAME": "سَطر · Satr Studio",
    "PRICE_LABEL": "1.5 د.ك",
    "OFFLINE_GRACE_DAYS": 3,
    "VERIFY_INTERVAL_MIN": 15,
    "tiktok": {
        "login_url": "https://www.tiktok.com/login",
        "upload_url": "https://www.tiktok.com/tiktokstudio/upload",
        "post_headless": True,
        "cookie_url": "https://www.tiktok.com",
        # "auto" opens Google Chrome, or Microsoft Edge if Chrome is not installed. Or set "msedge", "chrome", or a full path in browser_executable.
        "browser_channel": "auto",
        "browser_executable": "",
        "upload_timeout_min": 20,
        "review_timeout_min": 30,
        "check_timeout_min": 5,
        # TikTok changes its markup from time to time; update these without rebuilding the app.
        "selectors": {
            "file_input": "input[type=\"file\"]",
            "caption_editor": "div[contenteditable=\"true\"]",
            "post_button": "button[data-e2e=\"post_video_button\"]",
            # any one of these appearing means TikTok finished receiving the file
            "uploaded_markers": ["[data-e2e=\"upload_progress_done\"]", "text=/^(Uploaded|تم التحميل)/i"],
            # any one of these appearing (or the URL below) means the post went through
            "success_markers": ["[data-e2e=\"post_success\"]", "text=/your video (has been|is being) (uploaded|posted)/i",
                                "text=/(تم نشر|تم تحميل) الفيديو/"],
            # while any of these is visible TikTok is still receiving / processing the file
            "busy_markers": ["[data-e2e=\"upload_progress\"]", "[role=\"progressbar\"]:not([aria-valuenow=\"100\"])", "text=/^(Uploading|Processing|جارٍ التحميل|جاري التحميل|جارٍ المعالجة|جاري المعالجة)/i"],
            # switched on if TikTok shows them: high-quality upload, and its copyright check before posting
            "hq_toggles": ["[role=\"switch\"]:near(:text-matches(\"high.?quality|جودة عالية|الجودة العالية\", \"i\"))", "input[type=\"checkbox\"]:near(:text-matches(\"high.?quality|جودة عالية|الجودة العالية\", \"i\"))"],
            "check_toggles": ["[role=\"switch\"]:near(:text-matches(\"copyright check|فحص حقوق\", \"i\"))"],
            "checking_markers": ["text=/(Checking|Check in progress|جارٍ الفحص|جاري الفحص|جارٍ التحقق|جاري التحقق)/i"],
            "check_problem_markers": ["text=/(?<!no )(issues? found|copyright issue)|تم العثور على مشكل|مشكلة في حقوق/i"],
            "success_url_part": "/tiktokstudio/content",
            "login_url_part": "/login",
        },
    },
}


def _merge(base: dict, extra: dict) -> dict:
    out = copy.deepcopy(base)
    for k, v in (extra or {}).items():
        if isinstance(v, dict) and isinstance(out.get(k), dict):
            out[k] = _merge(out[k], v)
        else:
            out[k] = v
    return out


def load_config() -> dict:
    data: dict = {}
    if CONFIG_PATH.exists():
        try:
            data = json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            print(f"  ! client_config.json is invalid, using defaults ({exc})")
    else:
        try:
            CONFIG_PATH.write_text(json.dumps(DEFAULTS, indent=2, ensure_ascii=False), encoding="utf-8")
        except OSError:
            pass
    return _merge(DEFAULTS, data)


CONFIG = load_config()


def user_data_dir() -> Path:
    """Per-user folder that survives moving or replacing the exe."""
    if sys.platform.startswith("win"):
        root = Path(os.environ.get("APPDATA") or Path.home() / "AppData" / "Roaming")
    elif sys.platform == "darwin":
        root = Path.home() / "Library" / "Application Support"
    else:
        root = Path(os.environ.get("XDG_CONFIG_HOME") or Path.home() / ".config")
    override = os.environ.get("SATR_DATA_DIR")
    d = Path(override) if override else root / "SatrStudio"
    d.mkdir(parents=True, exist_ok=True)
    return d
