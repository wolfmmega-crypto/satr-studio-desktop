/*
 * Runs in the page's MAIN world on TikTok Studio upload pages.
 * Wraps window.fetch and XMLHttpRequest, reads JSON responses from TikTok's own API calls and forwards
 * every play URL it finds (play_url / playAddr / play_addr.url_list) to the Satr content script.
 * Responses are only read, never changed.
 */
(() => {
  "use strict";
  if (window.__satrInjected) return;
  window.__satrInjected = true;

  const SOURCE = "satr-main";
  const KEY = /^(play_?url|play_?addr|playAddr|download_?addr|downloadAddr)$/i;
  const API = /tiktok\.com\/(api|tiktok\/web|aweme|tiktokstudio\/api|creator)/i;

  function collect(json) {
    const out = new Set();
    const seen = new Set();
    const walk = (node, key) => {
      if (typeof node === "string") {
        if (KEY.test(key) && /^https:\/\//.test(node)) out.add(node);
        return;
      }
      if (!node || typeof node !== "object" || seen.has(node)) return;
      seen.add(node);
      if (Array.isArray(node)) {
        for (const v of node) walk(v, key);
        return;
      }
      for (const [k, v] of Object.entries(node)) {
        if (/^(url_list|urlList|UrlList)$/.test(k) && KEY.test(key) && Array.isArray(v)) {
          for (const u of v) if (typeof u === "string" && /^https:\/\//.test(u)) out.add(u);
        } else walk(v, k);
      }
    };
    walk(json, "");
    return [...out];
  }

  function pickIds(json) {
    const ids = new Set();
    const walk = (node, depth) => {
      if (!node || typeof node !== "object" || depth > 6) return;
      for (const [k, v] of Object.entries(node)) {
        if (/^(aweme_id|item_id|video_id|itemId)$/.test(k) && (typeof v === "string" || typeof v === "number")) ids.add(String(v));
        else if (typeof v === "object") walk(v, depth + 1);
      }
    };
    walk(json, 0);
    return [...ids].slice(0, 5);
  }

  function inspect(url, text) {
    if (!text || text.length > 5_000_000 || !/play/i.test(text)) return;
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      return;
    }
    const urls = collect(json);
    if (urls.length) window.postMessage({ source: SOURCE, type: "play-urls", api: String(url).slice(0, 300), urls, ids: pickIds(json), at: Date.now() }, location.origin);
  }

  const origFetch = window.fetch;
  window.fetch = async function (...args) {
    const res = await origFetch.apply(this, args);
    try {
      const url = typeof args[0] === "string" ? args[0] : args[0]?.url || "";
      const type = res.headers.get("content-type") || "";
      if (API.test(new URL(url, location.href).href) && /json|text/.test(type)) {
        res.clone().text().then((t) => inspect(url, t)).catch(() => {});
      }
    } catch {
      /* never break the page */
    }
    return res;
  };

  const origOpen = XMLHttpRequest.prototype.open;
  const origSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    this.__satrUrl = url;
    return origOpen.call(this, method, url, ...rest);
  };
  XMLHttpRequest.prototype.send = function (...args) {
    this.addEventListener("load", () => {
      try {
        const url = new URL(this.__satrUrl, location.href).href;
        if (!API.test(url)) return;
        if (this.responseType === "" || this.responseType === "text") inspect(url, this.responseText);
        else if (this.responseType === "json" && this.response) inspect(url, JSON.stringify(this.response));
      } catch {
        /* never break the page */
      }
    });
    return origSend.apply(this, args);
  };
})();
