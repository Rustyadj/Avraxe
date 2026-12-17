/**
 * Hash routing: "#/graph?focus=…". Hash routes keep the console a set of
 * static files the API server can serve without a fallback route.
 */
export function parseHash(hash = location.hash) {
  const raw = hash.replace(/^#\/?/, "");
  const [path, query = ""] = raw.split("?");
  return { id: decodeURIComponent(path || ""), params: new URLSearchParams(query) };
}

export function href(id, params) {
  const query = params ? new URLSearchParams(Object.entries(params).filter(([, v]) => v !== undefined && v !== null && v !== "")).toString() : "";
  return `#/${encodeURIComponent(id)}${query ? `?${query}` : ""}`;
}

export function navigate(id, params, { replace = false } = {}) {
  const target = href(id, params);
  if (location.hash === target) return false;
  if (replace) history.replaceState(null, "", target);
  else location.hash = target;
  if (replace) window.dispatchEvent(new HashChangeEvent("hashchange"));
  return true;
}

export function onRoute(callback) {
  const handler = () => callback(parseHash());
  window.addEventListener("hashchange", handler);
  return () => window.removeEventListener("hashchange", handler);
}
