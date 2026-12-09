/* Satr Uploader — popup logic */
const sw = document.getElementById("toggleSw");
const launchBtn = document.getElementById("launchBtn");

chrome.storage.local.get({ enabled: true }, (d) => {
  sw.classList.toggle("on", d.enabled);
});

sw.addEventListener("click", () => {
  const on = !sw.classList.contains("on");
  sw.classList.toggle("on", on);
  chrome.storage.local.set({ enabled: on });
});

launchBtn.addEventListener("click", () => {
  chrome.tabs.create({ url: "https://www.tiktok.com/tiktokstudio/upload" });
});
