"use strict";

const $ = (s) => document.querySelector(s);
const UPLOAD = /^https:\/\/www\.tiktok\.com\/(tiktokstudio|creator-center)\/upload/;
const DEFAULTS = { hd: true, noFilters: true, card: true };

async function getSettings() {
  const { settings } = await chrome.storage.local.get("settings");
  return { ...DEFAULTS, ...settings };
}

async function renderSettings() {
  const s = await getSettings();
  for (const btn of document.querySelectorAll("[data-setting]")) btn.setAttribute("aria-checked", String(!!s[btn.dataset.setting]));
}

function renderLicense(l) {
  $("#licenseActive").hidden = !l?.active;
  $("#licenseForm").hidden = !!l?.active;
  $("#licenseText").textContent = l?.active ? `مفعّل${l.customer ? " · " + l.customer : ""} · ${l.key}` : "";
  $("#licenseReason").textContent = l?.active ? (l.expiresAt ? `ينتهي ${new Date(l.expiresAt).toLocaleDateString("ar")}` : "") : l?.reasonAr || "";
}

async function renderEngine() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true }).catch(() => []);
  const set = (on, title, sub) => {
    $("#engineDot").classList.toggle("on", on);
    $("#engineTitle").textContent = title;
    $("#engineSub").textContent = sub;
  };
  if (!tab?.url || !UPLOAD.test(tab.url)) {
    set(false, "المحرك جاهز", "افتح صفحة رفع تيك توك ليعمل رادار الجودة");
    return;
  }
  const status = await chrome.tabs.sendMessage(tab.id, { type: "status" }).catch(() => null);
  if (!status?.alive) {
    set(false, "أعد تحميل صفحة الرفع", "المحرك لم يبدأ بعد في هذه الصفحة");
    return;
  }
  const hd = status.hd === "on" ? "Upload HD مفعّل" : status.hd === "missing" ? "لم يُعثر على خيار Upload HD" : "Upload HD قيد التفعيل";
  set(true, "المحرك يعمل على صفحة الرفع", hd);
  if (status.radar) {
    $("#lastRadar").hidden = false;
    $("#lastRadar").innerHTML = "";
    const name = document.createElement("span");
    name.textContent = status.radar.verdict;
    const score = document.createElement("b");
    score.textContent = `${status.radar.score}/100`;
    $("#lastRadar").append(name, score);
  }
}

document.addEventListener("DOMContentLoaded", async () => {
  $("#version").textContent = `v${chrome.runtime.getManifest().version}`;
  await renderSettings();
  renderLicense(await chrome.runtime.sendMessage({ type: "license:status" }));
  renderEngine();

  for (const btn of document.querySelectorAll("[data-setting]")) {
    btn.addEventListener("click", async () => {
      const s = await getSettings();
      s[btn.dataset.setting] = !s[btn.dataset.setting];
      await chrome.storage.local.set({ settings: s });
      renderSettings();
    });
  }

  $("#licenseForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    $("#licenseError").textContent = "";
    $("#btnActivate").disabled = true;
    try {
      const r = await chrome.runtime.sendMessage({ type: "license:activate", key: $("#licenseKey").value });
      if (r?.ok) renderLicense(r.status);
      else $("#licenseError").textContent = r?.message || "فشل التفعيل";
    } finally {
      $("#btnActivate").disabled = false;
    }
  });
});
