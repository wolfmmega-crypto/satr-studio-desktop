/**
 * iOS Safari / PWA plumbing: screen wake lock during processing, the install card,
 * and the service worker that keeps the app shell available offline.
 */

/** Holds a screen wake lock while `active`, and takes it again whenever the page becomes visible. */
export class ScreenKeeper {
  constructor() {
    this.lock = null;
    this.active = false;
    this.onVisible = () => {
      if (document.visibilityState === "visible" && this.active && !this.lock) this.acquire();
    };
    document.addEventListener("visibilitychange", this.onVisible);
  }

  get supported() {
    return "wakeLock" in navigator;
  }

  async acquire() {
    if (!this.supported) return false;
    try {
      this.lock = await navigator.wakeLock.request("screen");
      this.lock.addEventListener("release", () => {
        this.lock = null;
      });
      return true;
    } catch {
      this.lock = null;
      return false;
    }
  }

  async start() {
    this.active = true;
    return this.acquire();
  }

  async stop() {
    this.active = false;
    const l = this.lock;
    this.lock = null;
    if (l) await l.release().catch(() => {});
  }
}

export function isStandalone() {
  return window.matchMedia?.("(display-mode: standalone)").matches || navigator.standalone === true;
}

/** iPhone / iPad Safari (not Chrome or another app's web view on iOS). */
export function isIosSafari(ua = navigator.userAgent, maxTouchPoints = navigator.maxTouchPoints) {
  const ios = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && maxTouchPoints > 1);
  return ios && /Safari/.test(ua) && !/CriOS|FxiOS|EdgiOS|OPiOS|GSA\//.test(ua);
}

const INSTALL_DISMISSED = "satr.installDismissed";

export function setupInstallCard() {
  const card = document.getElementById("installCard");
  if (!card) return;
  if (!isIosSafari() || isStandalone() || localStorage.getItem(INSTALL_DISMISSED)) return;
  card.hidden = false;
  document.getElementById("installClose")?.addEventListener("click", () => {
    card.hidden = true;
    localStorage.setItem(INSTALL_DISMISSED, "1");
  });
}

export function registerServiceWorker() {
  if (!("serviceWorker" in navigator) || location.protocol === "file:") return;
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js", { scope: "/" }).catch(() => {});
  });
}
