// Satr Studio web app service worker: the page shell works offline; videos never pass through here.
const CACHE = "satr-shell-v2";
const SHELL = ["/", "/static/app.css", "/static/studio.css", "/static/app.js", "/static/studio.js", "/static/theme.js",
  "/static/stagger.js", "/static/intro.js", "/static/mp4enhance.js", "/static/logo.svg", "/icon-192.png", "/manifest.webmanifest"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener("fetch", (e) => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== "GET" || url.origin !== location.origin) return;
  if (url.pathname.startsWith("/api/") || /\.(mp4|mov|m4v|webm)$/i.test(url.pathname) || req.headers.has("range")) return;
  // network first, so a new deploy is used at once; the cache only answers offline
  e.respondWith(fetch(req).then((r) => {
    if (r.ok && r.type === "basic") { const copy = r.clone(); caches.open(CACHE).then((c) => c.put(req.mode === "navigate" ? "/" : req, copy)); }
    return r;
  }).catch(() => caches.match(req.mode === "navigate" ? "/" : req)));
});
