"use strict";

/** Quality report rendering, shared by the desktop app and the web / iOS build (no Node APIs). */

function escapeHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

/** Self-contained, shareable HTML report in the Satr identity. */
function reportHtml(r) {
  const rows = r.checks
    .map((c) => `<tr><td>${escapeHtml(c.label)}</td><td dir="ltr">${escapeHtml(c.value)}</td><td class="${c.ok ? "ok" : "bad"}">${c.ok ? "مطابق" : "راجع"}</td></tr>`)
    .join("");
  const steps = r.steps.map((s) => `<li>${escapeHtml(s)}</li>`).join("");
  return `<!DOCTYPE html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>تقرير جودة سَطر</title>
<style>body{margin:0;background:#0A0A0A;color:#F5F5F5;font-family:Tahoma,Arial,sans-serif;padding:40px 16px}
.card{max-width:720px;margin:auto;background:#121212;border:1px solid #242424;border-radius:16px;padding:32px}
h1{color:#D4AF37;font-size:22px;margin:0 0 4px;font-weight:600}.sub{color:#8C8C8C;font-size:13px;margin-bottom:24px}
.score{font-size:48px;color:#D4AF37;font-weight:600}table{width:100%;border-collapse:collapse;margin:20px 0}
td{padding:10px;border-bottom:1px solid #242424;font-size:14px}.ok{color:#D4AF37}.bad{color:#E5766E}
li{color:#CFCFCF;font-size:14px;margin:6px 0}</style></head><body><div class="card">
<h1>تقرير جودة سَطر ستوديو</h1>
<div class="sub">اللاعب: ${escapeHtml(r.playerName || "غير محدد")} · الملف: ${escapeHtml(r.inputName)} · ${escapeHtml(new Date(r.createdAt).toLocaleString("ar"))}</div>
<div class="score">${r.score}/100</div>
<table>${rows}</table><h1 style="font-size:16px">المراحل المنفذة</h1><ul>${steps}</ul>
<div class="sub">مدة المعالجة: ${r.seconds} ثانية</div></div></body></html>`;
}

/** Score = share of passed checks. */
function scoreChecks(checks) {
  return Math.round((checks.filter((c) => c.ok).length / checks.length) * 100);
}

module.exports = { escapeHtml, reportHtml, scoreChecks };
