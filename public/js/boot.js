// Applies the saved theme before first paint, so a light-theme user never sees a dark flash.
// Classic (blocking) script by design; js/core/theme.js owns the preference at runtime.
(function () {
  var saved = null;
  try { saved = localStorage.getItem("avraxe.theme"); } catch (_) { /* storage disabled */ }
  var light = saved === "light" || (saved !== "dark" && window.matchMedia("(prefers-color-scheme: light)").matches);
  document.documentElement.dataset.theme = light ? "light" : "dark";
})();
