/* سَطر · staggered entrance
   Cards, fields and blocks of a screen appear one after another (~50ms apart):
   opacity 0 -> 1 and translateY(10px) -> 0 on cubic-bezier(0.22, 1, 0.36, 1).
   Plays when the page opens, when a [data-st] screen is shown (gate, studio, login, dashboard)
   and when a dialog opens. Colours come from the theme, so all three themes behave the same.
   Off for prefers-reduced-motion. */
(() => {
  const STEP = 50, SUB_STEP = 45, SUB_LEAD = 70, MAX = 12, SUB_MAX = 8;
  const EASE = "cubic-bezier(0.22, 1, 0.36, 1)";
  const css = `
@keyframes st-in { from { opacity: 0; transform: translateY(10px); } to { opacity: 1; transform: none; } }
.st-item { animation: st-in .5s ${EASE} both; animation-delay: var(--st-d, 0ms); will-change: opacity, transform; }
.st-pre body { opacity: 0; }
@media (prefers-reduced-motion: reduce) { .st-item { animation: none; } .st-pre body { opacity: 1; } }`;
  const style = document.createElement("style");
  style.textContent = css;
  document.head.appendChild(style);
  document.documentElement.classList.add("st-pre"); // no flash before the first screen is staggered

  const reduce = matchMedia("(prefers-reduced-motion: reduce)");
  // what counts as one "piece" of a screen
  const BLOCK = ".lg, .lg-flat, header, [data-st-item]";
  const visible = (el) => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden";
  const inView = (el) => el.getBoundingClientRect().top < innerHeight + 40;

  function play(el, delay) {
    el.classList.remove("st-item");
    void el.offsetWidth; // restart
    el.style.setProperty("--st-d", Math.round(delay) + "ms");
    el.classList.add("st-item");
    el.addEventListener("animationend", function done(e) {
      if (e.target !== el) return;
      el.removeEventListener("animationend", done);
      el.classList.remove("st-item"); // hand transform back to hover / press styles
      el.style.removeProperty("--st-d");
    });
  }

  // the fields/rows inside a card follow the card in
  function children(card, start) {
    if (card.matches("header") || card.hasAttribute("data-st-solo")) return;
    const kids = [...card.children].filter((k) => visible(k) && !k.matches("script, template, dialog"));
    if (kids.length < 2) return;
    kids.slice(0, SUB_MAX).forEach((k, j) => play(k, start + SUB_LEAD + j * SUB_STEP));
  }

  function stagger(root) {
    if (reduce.matches || !root || !visible(root)) return;
    if (root.matches(BLOCK)) { play(root, 0); children(root, 0); return; } // a panel that appears mid-flow
    const picked = [];
    for (const el of root.querySelectorAll(BLOCK)) {
      if (!visible(el) || !inView(el)) continue;
      if (picked.some((p) => p.contains(el))) continue; // a block inside a block moves with its card
      picked.push(el);
    }
    picked.forEach((el, i) => {
      const d = Math.min(i, MAX) * STEP;
      play(el, d);
      children(el, d);
    });
  }

  // a dialog: its box is already springing in, so only its rows cascade
  function staggerDialog(dlg) {
    if (reduce.matches) return;
    const box = dlg.querySelector(".lg") || dlg.firstElementChild;
    if (box) children(box, 40);
  }

  const shown = new WeakMap();
  function watch(el, fn) {
    shown.set(el, visible(el));
    new MutationObserver(() => {
      const now = visible(el);
      if (now && !shown.get(el)) fn(el); // microtask: runs before the frame paints
      shown.set(el, now);
    }).observe(el, { attributes: true, attributeFilter: ["class", "hidden", "style", "open"] });
  }

  function init() {
    const roots = [...document.querySelectorAll("[data-st]")];
    roots.forEach((r) => watch(r, stagger));
    document.querySelectorAll(".dlg, dialog").forEach((d) => watch(d, staggerDialog));
    // first paint: whatever screen is already on
    const first = roots.filter(visible);
    (roots.length ? first : [document.body]).forEach(stagger);
    document.documentElement.classList.remove("st-pre");
  }

  window.satrStagger = stagger; // for screens built later (lists, results)
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
