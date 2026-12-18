// Runs before the first paint (blocking <script> in index.html; CSP allows
// 'self' scripts) so a light appearance does not flash dark. Mirrors
// src/appearance/appearance.ts, which sets the same attribute later from the
// config and keeps this localStorage value current.
(function () {
  try {
    var v = localStorage.getItem("ymux.appearance");
    var light =
      v === "light" ||
      (v === "system" && window.matchMedia && window.matchMedia("(prefers-color-scheme: light)").matches);
    document.documentElement.setAttribute("data-theme", light ? "light" : "dark");
  } catch (e) {
    /* stay on the default (dark) */
  }
})();
