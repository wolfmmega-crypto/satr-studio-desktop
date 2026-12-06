// Applies the saved theme before first paint (load in <head>), then wires every .theme-pick control.
(function () {
  var KEY = "satr.theme", THEMES = ["dark", "sand", "light"];
  var BG = { dark: "#0f0f0d", sand: "#EDE0C6", light: "#fafaf7" };
  function get() { try { var t = localStorage.getItem(KEY); return THEMES.indexOf(t) >= 0 ? t : "dark"; } catch (e) { return "dark"; } }
  function apply(t) {
    document.documentElement.setAttribute("data-theme", t);
    var m = document.querySelector('meta[name="theme-color"]');
    if (m) m.setAttribute("content", BG[t]);
    var btns = document.querySelectorAll("[data-theme-set]");
    for (var i = 0; i < btns.length; i++) btns[i].setAttribute("aria-pressed", String(btns[i].getAttribute("data-theme-set") === t));
  }
  apply(get());
  document.addEventListener("click", function (e) {
    var b = e.target.closest && e.target.closest("[data-theme-set]");
    if (!b) return;
    var t = b.getAttribute("data-theme-set");
    try { localStorage.setItem(KEY, t); } catch (err) { /* private mode */ }
    apply(t);
  });
  document.addEventListener("DOMContentLoaded", function () { apply(get()); });
  window.SatrTheme = { get: get, set: function (t) { try { localStorage.setItem(KEY, t); } catch (e) {} apply(t); } };
})();
