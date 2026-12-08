// Popup: settings (stored in chrome.storage.sync, read live by the content script) and connection status.
"use strict";
const DEFAULTS = { enabled: true, quality: "auto" };
const UPLOAD_RE = /^https:\/\/www\.tiktok\.com\/(tiktokstudio\/|creator-center\/upload)/;
const $ = (s) => document.querySelector(s);

function setStatus(state, text, hint) {
  $("#status").dataset.state = state;
  $("#statusText").textContent = text;
  $("#hint").textContent = hint;
}

async function refreshStatus(enabled) {
  let tab = null;
  try { [tab] = await chrome.tabs.query({ active: true, currentWindow: true }); } catch { tab = null; }
  const onUpload = !!(tab && tab.url && UPLOAD_RE.test(tab.url));
  $("#open").hidden = onUpload;
  if (!onUpload) { setStatus("inactive", "Inactive", "افتح صفحة الرفع في TikTok Studio لتفعيل المساعد."); return; }
  let pong = null;
  try { pong = await chrome.tabs.sendMessage(tab.id, { type: "satr:ping" }); } catch { pong = null; }
  if (!pong) { setStatus("inactive", "Inactive", "حدّث صفحة الرفع مرة واحدة ليتصل بها المساعد."); return; }
  $("#caps").textContent = pong.webcodecs ? "WebCodecs: متاح" : "WebCodecs: غير متاح · يُرفع الأصلي";
  if (!enabled) { setStatus("off", "Paused", "المساعد متصل بالصفحة، والتحسين متوقف."); return; }
  setStatus("active", "Active", pong.webcodecs ? "متصل. اختر مقطعك في صفحة الرفع وسيُجهَّز على جهازك أولاً." : "متصل، لكن المتصفح لا يدعم WebCodecs، فسيُرفع المقطع الأصلي كما هو.");
}

async function init() {
  const s = await chrome.storage.sync.get(DEFAULTS);
  $("#enabled").checked = !!s.enabled;
  $("#quality").value = s.quality;
  $("#quality").disabled = !s.enabled;
  $("#enabled").addEventListener("change", async (e) => {
    await chrome.storage.sync.set({ enabled: e.target.checked });
    $("#quality").disabled = !e.target.checked;
    refreshStatus(e.target.checked);
  });
  $("#quality").addEventListener("change", (e) => chrome.storage.sync.set({ quality: e.target.value }));
  refreshStatus(!!s.enabled);
}
init();
