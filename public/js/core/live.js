/**
 * Live events from the transactional outbox.
 *
 * Starts at the tail (`?latest=`) and follows with `?after=<cursor>`. The
 * server bounds both reads by the oldest in-flight transaction, so a cursor
 * never skips a commit that lands late. Polls while the page is visible,
 * backs off on errors, and reports "unavailable" for principals that cannot
 * read the tenant-wide stream (agent-bound tokens), so views fall back to
 * periodic refresh.
 */
const INTERVAL = 2000;
const MAX_BACKOFF = 30_000;
const BATCH = 100;

export function createLive(api) {
  const listeners = new Set();
  const stateListeners = new Set();
  let state = "idle";
  let cursor = null;
  let timer = null;
  let failures = 0;
  let running = false;
  let inflight = null;

  const setState = (next) => {
    if (state === next) return;
    state = next;
    for (const listener of stateListeners) listener(state);
  };

  const schedule = (delay) => {
    clearTimeout(timer);
    timer = setTimeout(poll, delay);
  };

  async function poll() {
    if (!running) return;
    if (document.hidden) {
      setState("paused");
      return;
    }
    inflight = new AbortController();
    try {
      const batch = cursor === null
        ? await api.get("events?latest=1", { signal: inflight.signal })
        : await api.get(`events?after=${encodeURIComponent(cursor)}&limit=${BATCH}`, { signal: inflight.signal });
      const primed = cursor !== null;
      if (batch.length) cursor = batch[batch.length - 1].cursor;
      else if (cursor === null) cursor = "0:0";
      failures = 0;
      setState("live");
      if (primed && batch.length) for (const listener of [...listeners]) listener(batch);
      schedule(batch.length === BATCH ? 0 : INTERVAL);
    } catch (error) {
      if (!running || error?.name === "AbortError") return;
      if (error?.status === 403) {
        setState("unavailable");
        running = false;
        return;
      }
      failures += 1;
      setState("reconnecting");
      schedule(Math.min(MAX_BACKOFF, INTERVAL * 2 ** failures));
    } finally {
      inflight = null;
    }
  }

  const onVisibility = () => {
    if (!running) return;
    if (document.hidden) {
      clearTimeout(timer);
      inflight?.abort();
      setState("paused");
    } else {
      schedule(0);
    }
  };

  return {
    start() {
      if (running) return;
      running = true;
      document.addEventListener("visibilitychange", onVisibility);
      schedule(0);
    },
    stop() {
      running = false;
      clearTimeout(timer);
      inflight?.abort();
      document.removeEventListener("visibilitychange", onVisibility);
      setState("idle");
    },
    /** Receives each batch of new events, oldest first. */
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    onState(listener) {
      stateListeners.add(listener);
      listener(state);
      return () => stateListeners.delete(listener);
    },
    get state() { return state; },
  };
}

/** True when an event concerns this agent's knowledge (its own, or shared knowledge it shows). */
export function concernsAgent(event, agentId) {
  const payload = event.payload ?? {};
  return payload.agentId === agentId || payload.scope === "organization";
}
