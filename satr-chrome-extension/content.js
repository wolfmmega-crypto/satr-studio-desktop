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

  // --- Warning banner ---
  const banner = document.createElement("div");
  banner.id = "satr-warning";
  banner.innerHTML = `
    <div style="
      position:fixed;top:0;left:0;right:0;z-index:99998;
      background:#0a0a0a;border-bottom:2px solid #c5a24d;
      padding:10px 20px;text-align:center;
      font-family:system-ui,sans-serif;font-size:14px;color:#c5a24d;
      direction:rtl;letter-spacing:.02em;
      box-shadow:0 2px 16px rgba(0,0,0,.5);
    ">
      <span style="font-weight:700;margin-left:6px">&#1578;&#1606;&#1576;&#1610;&#1607; &#1587;&#1614;&#1591;&#1585;:</span>
      &#1575;&#1585;&#1601;&#1593; &#1605;&#1606; &#1575;&#1604;&#1605;&#1578;&#1589;&#1601;&#1581; &#1608;&#1604;&#1575; &#1578;&#1590;&#1601; &#1589;&#1608;&#1578;&#1575;&#1611; &#1571;&#1608; &#1606;&#1589;&#1575;&#1611; &#1571;&#1608; &#1602;&#1589;&#1575;&#1611; &#1583;&#1575;&#1582;&#1604; &#1578;&#1610;&#1603; &#1578;&#1608;&#1603; &#1604;&#1604;&#1581;&#1601;&#1575;&#1592; &#1593;&#1604;&#1609; &#1575;&#1604;&#1580;&#1608;&#1583;&#1577; &#1575;&#1604;&#1603;&#1575;&#1605;&#1604;&#1577;
      <button onclick="this.closest('#satr-warning').style.display='none'" style="
        background:none;border:1px solid #c5a24d;color:#c5a24d;border-radius:6px;
        padding:2px 10px;margin-right:12px;cursor:pointer;font-size:12px;
      ">&#10005;</button>
    </div>`;
  document.body.appendChild(banner);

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
