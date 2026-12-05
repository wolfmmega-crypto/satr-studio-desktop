/* Satr welcome intro: a dot appears, turns into a loading ring, the logo lands, the greeting rises letter
   by letter, then the screen opens and every card falls into place (stagger.js).
   <script src="intro.js" data-logo="/logo.svg" data-greet="..." data-sub="..." data-auto="session|always|off"></script>
   window.satrIntro({ greet, sub, logo }) -> Promise, for screens that open later (the admin after login). */
(() => {
  const me = document.currentScript;
  const cfg = { logo: me?.dataset.logo || "/logo.svg", greet: me?.dataset.greet || "أهلاً فيك", sub: me?.dataset.sub || "", auto: me?.dataset.auto || "session" };
  const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const E = "cubic-bezier(0.22,1,0.36,1)";

  const css = `
.si{position:fixed;inset:0;z-index:2147483000;display:grid;place-items:center;background:var(--si-bg);color:var(--si-ink);
  transition:opacity .55s ${E}, transform .55s ${E}, filter .55s ${E};font-family:Readex,system-ui,sans-serif}
html:not([data-theme]) .si, html[data-theme=dark] .si{--si-bg:radial-gradient(1200px 700px at 50% 45%,#121826 0%,#07080c 70%);--si-ink:#eef3fb;--si-acc:#7fd6ff;--si-soft:rgba(127,214,255,.18)}
html[data-theme=sand] .si{--si-bg:radial-gradient(1200px 700px at 50% 45%,#f6f0e2 0%,#e9dfc6 75%);--si-ink:#2c3418;--si-acc:#3f4a22;--si-soft:rgba(63,74,34,.16)}
html[data-theme=light] .si{--si-bg:radial-gradient(1200px 700px at 50% 45%,#ffffff 0%,#eef2f7 75%);--si-ink:#0b1220;--si-acc:#2563eb;--si-soft:rgba(37,99,235,.14)}
.si-stage{position:relative;width:132px;height:132px;display:grid;place-items:center}
.si-dot{position:absolute;width:14px;height:14px;border-radius:50%;background:var(--si-acc);box-shadow:0 0 0 0 var(--si-soft);
  transform:scale(0);animation:si-dot .5s ${E} forwards, si-ping 1s ease-out .35s 2}
.si-ring{position:absolute;inset:0;transform:rotate(-90deg);opacity:0;animation:si-fade .3s ease .55s forwards}
.si-ring circle{fill:none;stroke-width:3;stroke-linecap:round}
.si-ring .t{stroke:var(--si-soft)}
.si-ring .p{stroke:var(--si-acc);stroke-dasharray:377;stroke-dashoffset:377;animation:si-load .9s ${E} .6s forwards}
.si-logo{position:absolute;width:64px;height:64px;border-radius:18px;opacity:0;transform:scale(.6);animation:si-logo .55s ${E} 1.35s forwards}
.si-text{margin-top:26px;text-align:center;min-height:64px}
.si-greet{font-size:clamp(22px,4.2vw,34px);font-weight:600;letter-spacing:.005em;white-space:pre-wrap}
.si-greet span{display:inline-block;opacity:0;transform:translateY(12px);animation:si-up .5s ${E} forwards}
.si-sub{margin-top:8px;font-size:14px;opacity:0;animation:si-sub .5s ${E} forwards}
.si.out{opacity:0;transform:scale(1.04);filter:blur(6px);pointer-events:none}
.si.out .si-stage{transition:transform .55s ${E};transform:scale(.7)}
@keyframes si-dot{to{transform:scale(1)}}
@keyframes si-ping{0%{box-shadow:0 0 0 0 var(--si-soft)}100%{box-shadow:0 0 0 22px transparent}}
@keyframes si-fade{to{opacity:1}}
@keyframes si-load{to{stroke-dashoffset:0}}
@keyframes si-logo{to{opacity:1;transform:scale(1)}}
@keyframes si-up{to{opacity:1;transform:none}}
@keyframes si-sub{to{opacity:.72}}
.si-done .si-dot{animation:si-dot .5s ${E} forwards;transform:scale(1);opacity:0;transition:opacity .25s}`;

  function ensureCss() {
    if (document.getElementById("si-css")) return;
    const s = document.createElement("style");
    s.id = "si-css";
    s.textContent = css;
    document.head.appendChild(s);
  }

  // Arabic letters must stay joined, so the greeting rises word by word; Latin rises letter by letter.
  function pieces(text) {
    return /[؀-ۿ]/.test(text) ? text.split(/(\s+)/) : [...text];
  }

  function play(opts = {}) {
    const o = { ...cfg, ...opts };
    if (reduce) { window.satrStagger?.(document.body); return Promise.resolve(); }
    ensureCss();
    const el = document.createElement("div");
    el.className = "si";
    el.setAttribute("role", "status");
    el.setAttribute("aria-label", o.greet);
    el.innerHTML = `<div style="display:grid;justify-items:center">
      <div class="si-stage">
        <span class="si-dot"></span>
        <svg class="si-ring" viewBox="0 0 132 132" aria-hidden="true"><circle class="t" cx="66" cy="66" r="60"/><circle class="p" cx="66" cy="66" r="60"/></svg>
        <img class="si-logo" src="${o.logo}" alt="">
      </div>
      <div class="si-text"><div class="si-greet"></div>${o.sub ? `<div class="si-sub"></div>` : ""}</div></div>`;
    const g = el.querySelector(".si-greet");
    const parts = pieces(o.greet);
    const start = 1.55, step = parts.length > 8 ? 0.045 : 0.09;
    parts.forEach((p, i) => {
      if (/^\s+$/.test(p)) { g.appendChild(document.createTextNode(p)); return; }
      const s = document.createElement("span");
      s.textContent = p;
      s.style.animationDelay = `${(start + i * step).toFixed(3)}s`;
      g.appendChild(s);
    });
    const sub = el.querySelector(".si-sub");
    const textEnd = start + parts.length * step;
    if (sub) { sub.textContent = o.sub; sub.style.animationDelay = `${(textEnd + 0.1).toFixed(2)}s`; }
    (document.body || document.documentElement).appendChild(el);
    document.documentElement.classList.remove("st-pre");
    const hold = (textEnd + (sub ? 0.75 : 0.5)) * 1000;
    return new Promise((done) => {
      const finish = () => {
        if (el.classList.contains("out")) return;
        el.classList.add("out");
        window.satrStagger?.(document.body); // the page falls into place as the intro lifts
        setTimeout(() => { el.remove(); done(); }, 560);
      };
      setTimeout(finish, hold);
      el.addEventListener("click", finish); // a click skips it
    });
  }

  window.satrIntro = play;
  if (cfg.auto === "off") return;
  const key = "satr.intro.seen";
  if (cfg.auto === "session") { try { if (sessionStorage.getItem(key)) return; sessionStorage.setItem(key, "1"); } catch { /* private mode */ } }
  const go = () => play();
  if (document.body) go(); else document.addEventListener("DOMContentLoaded", go);
})();
