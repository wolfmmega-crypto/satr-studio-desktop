(() => {
  "use strict";

  // --- Satr Studio badge ---
  const badge = document.createElement("div");
  badge.id = "satr-badge";
  badge.innerHTML = `
    <div style="
      position:fixed;bottom:20px;left:20px;z-index:99999;
      display:flex;align-items:center;gap:8px;
      background:#0a0a0a;border:1px solid #c5a24d;
      border-radius:12px;padding:8px 16px;
      font-family:system-ui,sans-serif;font-size:13px;color:#c5a24d;
      box-shadow:0 4px 24px rgba(0,0,0,.5);
      transition:opacity .3s;cursor:default;
    ">
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#c5a24d" stroke-width="1.6">
        <circle cx="12" cy="12" r="10"/><path d="M8 12h8M12 8v8"/>
      </svg>
      <span style="font-weight:600;letter-spacing:.03em">Satr Studio</span>
      <span style="color:#888;font-size:11px">Upload Helper</span>
    </div>`;
  document.body.appendChild(badge);

  // --- Auto-enable Upload HD ---
  function enableHD() {
    const selectors = [
      '[class*="upload-hd"] input[type="checkbox"]',
      '[data-e2e="upload_hd_toggle"] input[type="checkbox"]',
      'label[class*="hd"] input[type="checkbox"]',
      'input[type="checkbox"][class*="toggle"]',
    ];
    for (const sel of selectors) {
      for (const el of document.querySelectorAll(sel)) {
        if (!el.checked) {
          el.click();
          return true;
        }
        if (el.checked) return true;
      }
    }
    // fallback: search for text "Upload HD" / "High quality uploads"
    const labels = document.querySelectorAll("label, span, div");
    for (const lbl of labels) {
      const t = (lbl.textContent || "").trim().toLowerCase();
      if (t.includes("upload hd") || t.includes("high quality upload") || t.includes("hd upload")) {
        const cb = lbl.querySelector('input[type="checkbox"]') ||
                   lbl.closest("label, [role=switch]")?.querySelector('input[type="checkbox"]');
        if (cb && !cb.checked) {
          cb.click();
          return true;
        }
        if (cb && cb.checked) return true;
      }
    }
    return false;
  }

  let attempts = 0;
  const maxAttempts = 30;
  const interval = setInterval(() => {
    attempts++;
    if (enableHD() || attempts >= maxAttempts) {
      clearInterval(interval);
    }
  }, 1000);
})();
