/**
 * Theme preference: "system", "light" or "dark". The resolved theme is the
 * <html data-theme> attribute the tokens key off; a "themechange" event tells
 * canvas renderers to re-read their palette.
 */
const KEY = "avraxe.theme";
const media = window.matchMedia("(prefers-color-scheme: light)");

export function themePreference() {
  try {
    const saved = localStorage.getItem(KEY);
    return saved === "light" || saved === "dark" ? saved : "system";
  } catch {
    return "system";
  }
}

function resolve(preference) {
  return preference === "system" ? (media.matches ? "light" : "dark") : preference;
}

function apply() {
  const next = resolve(themePreference());
  if (document.documentElement.dataset.theme === next) return;
  document.documentElement.dataset.theme = next;
  window.dispatchEvent(new CustomEvent("themechange", { detail: next }));
}

export function setThemePreference(preference) {
  try {
    if (preference === "system") localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, preference);
  } catch { /* storage disabled: the choice lasts for this page */ }
  apply();
}

export function cycleTheme() {
  const order = ["system", "light", "dark"];
  const next = order[(order.indexOf(themePreference()) + 1) % order.length];
  setThemePreference(next);
  return next;
}

media.addEventListener("change", apply);
apply();
