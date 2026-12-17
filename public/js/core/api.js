/**
 * The HTTP client. One instance per signed-in session; the bearer token lives
 * in this closure, never in the DOM.
 */
export class ApiError extends Error {
  constructor(message, status, body) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.body = body;
  }
}

const isAbort = (error) => error?.name === "AbortError";
export { isAbort };

export function createApi(token, { onUnauthorized } = {}) {
  function request(path, { method = "GET", body, signal } = {}) {
    const headers = { Authorization: `Bearer ${token}` };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    return fetch(`/api/${path}`, { method, signal, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  }

  async function failure(response) {
    let body = null;
    try { body = await response.json(); } catch { /* not JSON */ }
    if (response.status === 401) onUnauthorized?.();
    return new ApiError(body?.error ?? `The request failed (HTTP ${response.status})`, response.status, body);
  }

  async function json(path, options) {
    const response = await request(path, options);
    if (!response.ok) throw await failure(response);
    const text = await response.text();
    return text ? JSON.parse(text) : null;
  }

  /** Newline-delimited JSON events, as the workstation terminal streams them. */
  async function* ndjson(path, { body, signal } = {}) {
    const response = await request(path, { method: "POST", body, signal });
    if (!response.ok) throw await failure(response);
    let pending = "";
    for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
      pending += chunk;
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) if (line.trim()) yield JSON.parse(line);
    }
    if (pending.trim()) yield JSON.parse(pending);
  }

  return {
    get: (path, options) => json(path, options),
    post: (path, body = {}, options) => json(path, { ...options, method: "POST", body }),
    patch: (path, body, options) => json(path, { ...options, method: "PATCH", body }),
    ndjson,
  };
}

/** Public, unauthenticated probes (health checks). */
export async function probe(path) {
  try {
    const response = await fetch(path, { cache: "no-store" });
    return { ok: response.ok, status: response.status };
  } catch {
    return { ok: false, status: 0 };
  }
}
