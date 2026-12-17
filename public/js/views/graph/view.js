/**
 * The live knowledge graph.
 *
 * One request loads every authorized version with both clocks; scrubbing,
 * replay, the axis toggle, lenses and search are derived client-side by
 * Sentinel's model. The physics runs over every node (not only the visible
 * ones), so scrubbing never moves anything. Outbox events reload the graph in
 * place: positions carry over and arrivals pulse.
 */
import { h, listen, mount, setStyle } from "../../core/dom.js";
import { dateTime, humanize, number, truncate } from "../../core/format.js";
import { concernsAgent } from "../../core/live.js";
import { button, check, empty, reportError, segmented } from "../../ui/components.js";
import { icon } from "../../ui/icons.js";
import { correctDialog, observeDialog } from "../memory-actions.js";
import { REPLAY_MS, createDock } from "./dock.js";
import { createSimulation } from "./force.js";
import { createInspector } from "./inspector.js";
import {
  ASPECT, CLUSTER_LABEL, bodies, changeEvents, clusterOf, histogram, isHub, neighbourhood, prepare, rangeFor,
  recencyIntensity, shapeOf, snapshot, startOf, statusOf,
} from "./model.js";
import { createStage } from "./stage.js";

const NEW_WINDOW = 7 * 24 * 3_600_000;
const FALLBACK_REFRESH = 20_000;
const RELOAD_DEBOUNCE = 500;
const CLOCK_TICK = 30_000;
const LIVE_LABEL = { live: "Live", unavailable: "Auto-refresh", reconnecting: "Reconnecting", paused: "Paused", idle: "Connecting" };

const flatten = (text) => String(text ?? "").replace(/\s+/g, " ").trim();

export default function graphView(ctx) {
  const { api, agent, live } = ctx;
  const state = {
    prepared: null, events: [], lineages: new Set(),
    axis: "valid", history: false, markNew: false, windowId: "all",
    t: Date.now(), following: true, playing: false,
    lens: null, query: "", selectedId: null,
    /** A memory this console just wrote; selected once the reload brings it in. */
    pendingSelect: null,
    inspector: window.matchMedia("(min-width: 1101px)").matches,
    liveState: live.state, arrival: null, loading: true, error: null,
  };
  const sim = createSimulation({ aspect: ASPECT });
  let phys = null;
  let snap = null;
  let raf = 0;
  let replay = null;
  let chromeDirty = true;
  let reloadTimer = null;
  let loadingNow = null;
  let reloadAgain = false;

  /* DOM ------------------------------------------------------------------- */

  const canvas = h("canvas", {
    tabindex: 0, role: "application", "aria-roledescription": "knowledge graph",
    "aria-label": `${agent.name}'s knowledge graph. Arrow keys move between nodes, Enter opens details, plus and minus zoom, 0 fits the graph.`,
  });
  const announcer = h("p", { class: "sr-only", "aria-live": "polite" });
  const hud = h("div", { class: "kg-float kg-hud", role: "status" });
  const legend = h("div", { class: "kg-float kg-legend", "aria-label": "Legend" });
  const tooltip = h("div", { class: "kg-tooltip", hidden: true, "aria-hidden": "true" });
  const overlay = h("div", { class: "kg-overlay" });
  const zoom = h("div", { class: "kg-float kg-zoom", role: "group", "aria-label": "Zoom" },
    button({ label: "Zoom in", icon: "zoomIn", iconOnly: true, variant: "ghost", onClick: () => stage.zoomBy(1.35) }),
    button({ label: "Zoom out", icon: "zoomOut", iconOnly: true, variant: "ghost", onClick: () => stage.zoomBy(1 / 1.35) }),
    button({ label: "Fit graph", icon: "fit", iconOnly: true, variant: "ghost", onClick: () => stage.fit() }));
  const stageEl = h("div", { class: "kg-stage" }, canvas, hud, legend, zoom, tooltip, overlay, announcer);

  const axis = segmented({
    label: "Time axis", value: state.axis,
    options: [
      { value: "valid", label: "Valid time", title: "When facts were true" },
      { value: "recorded", label: "Recorded time", title: "When the agent learned them" },
    ],
    onChange: (value) => {
      state.axis = value;
      if (state.prepared) state.events = changeEvents(state.prepared.graph, value);
      derive();
    },
  });
  const lenses = h("div", { class: "chips", role: "group", "aria-label": "Focus" });
  const search = h("input", {
    class: "input", type: "search", placeholder: "Find in graph", "aria-label": "Find in graph", autocomplete: "off",
    onInput: () => { state.query = search.value.trim().toLowerCase(); derive(); },
    onKeydown: (event) => {
      if (event.key === "Enter") {
        const first = [...(matches() ?? [])][0];
        if (first) { select(first); stage.centerOn(first); }
      } else if (event.key === "Escape") {
        search.value = "";
        state.query = "";
        derive();
        canvas.focus();
      }
    },
  });
  const historyBox = check("Show superseded", {
    checked: state.history, onChange: (event) => { state.history = event.target.checked; derive(); },
  });
  const newBox = check("Mark new", {
    checked: state.markNew, title: "Ring facts that appeared in the 7 days before this point",
    onChange: (event) => { state.markNew = event.target.checked; derive(); },
  });
  const panelToggle = button({
    label: "Toggle inspector", icon: "panel", iconOnly: true, variant: "ghost", pressed: state.inspector,
    onClick: () => setInspector(!state.inspector),
  });
  const toolbar = h("header", { class: "kg-toolbar" },
    axis, h("span", { class: "divider" }), lenses, h("span", { class: "spacer" }),
    h("label", { class: "kg-search" }, icon("search", 14), search),
    historyBox, newBox, h("span", { class: "divider" }),
    ctx.canWrite && button({ label: "Observe", icon: "plus", size: "sm", onClick: () => observeDialog(ctx, { onDone: selectWritten }) }),
    button({ label: "Reload graph", icon: "refresh", iconOnly: true, variant: "ghost", onClick: () => load() }),
    panelToggle);

  const dock = createDock({
    onScrub: (fraction) => {
      stopReplay();
      const range = currentRange();
      state.following = fraction >= 0.999;
      state.t = state.following ? Date.now() : range.from + fraction * (range.to - range.from);
      derive();
    },
    onTogglePlay: () => (replay ? stopReplay() : startReplay()),
    onNow: () => { stopReplay(); followNow(); },
    onWindow: (id) => {
      state.windowId = id;
      const range = currentRange();
      if (state.t < range.from) { state.t = range.from; state.following = false; }
      derive();
    },
    onMarker: (marker) => jumpTo(marker.at, marker.id),
  });

  const inspector = createInspector({
    onClose: () => setInspector(false),
    onEvent: (event) => jumpTo(event.at, event.nodeId),
    onSelect: (id, options) => select(id, options),
    onJump: (t) => jumpTo(t, state.selectedId),
    onCenter: (id) => stage.centerOn(id, 1.6),
    onRelease: (id) => release(id),
    onCorrect: (node) => correctDialog(ctx, { id: node.id, content: node.memory.clipped ? "" : node.title }, { onDone: selectWritten }),
  });

  const root = h("section", { class: "kg", dataset: { inspector: state.inspector ? "open" : "closed" } },
    toolbar, stageEl, dock.el, inspector.el);

  /* Stage ----------------------------------------------------------------- */

  const stage = createStage(canvas, {
    onInvalidate: requestFrame,
    onSelect: (id) => select(id),
    onActivate: (id) => { setInspector(true); inspector.show("details"); select(id); },
    onHover: showTooltip,
    onDrag: () => { sim.reheat(0.22); requestFrame(); },
    onPinned: (id) => { announce(`${titleOf(id)} pinned. Release it from the inspector.`); derive(); },
  });

  function requestFrame() {
    if (!raf) raf = requestAnimationFrame(frame);
  }

  function frame(now) {
    raf = 0;
    if (replay) stepReplay(now);
    if (sim.hot) sim.tick();
    stage.draw(now);
    if (chromeDirty) { chromeDirty = false; renderChrome(); }
    if (sim.hot || stage.animating() || replay) requestFrame();
  }

  /* Data ------------------------------------------------------------------ */

  async function load({ initial = false } = {}) {
    if (loadingNow) { reloadAgain = true; return loadingNow; }
    loadingNow = (async () => {
      try {
        const graph = await api.get(`agents/${agent.id}/graph/timeline`, { signal: ctx.signal });
        if (ctx.signal.aborted) return;
        const previous = phys ? new Map(phys.nodes.map((b) => [b.id, b])) : null;
        const before = state.prepared ? new Set(state.prepared.byId.keys()) : null;
        state.prepared = prepare(graph);
        state.events = changeEvents(graph, state.axis);
        state.lineages = new Set(graph.nodes.map((n) => n.lineageId).filter(Boolean));
        state.error = null;
        state.loading = false;
        phys = bodies(state.prepared, previous);
        sim.setGraph(phys.nodes, phys.links);
        if (previous) sim.reheat(0.2);
        else sim.run(140, 160);
        if (state.following) state.t = Date.now();
        if (state.selectedId && !state.prepared.byId.has(state.selectedId)) state.selectedId = null;
        if (state.lens && state.lens !== "conflicts" && !state.prepared.byId.has(state.lens)) state.lens = null;
        renderLenses();
        renderLegend();
        derive();
        if (state.pendingSelect && state.prepared.byId.has(state.pendingSelect)) {
          const id = state.pendingSelect;
          state.pendingSelect = null;
          select(id, { reveal: true });
          stage.centerOn(id);
        }
        if (!previous) {
          stage.fit({ animate: false });
          const focus = ctx.params.get("focus");
          if (focus && state.prepared.byId.has(focus)) { select(focus, { reveal: true }); stage.centerOn(focus, 1.6); }
        } else if (before) {
          const fresh = graph.nodes.filter((n) => !before.has(n.id)).map((n) => n.id);
          if (fresh.length) {
            stage.markArrivals(fresh);
            state.arrival = { count: fresh.length, until: Date.now() + 6000 };
            setTimeout(() => { chromeDirty = true; requestFrame(); }, 6100);
            announce(`${fresh.length} new ${fresh.length === 1 ? "item" : "items"} in the graph`);
          }
        }
      } catch (error) {
        if (ctx.signal.aborted) return;
        state.loading = false;
        if (!state.prepared) state.error = error;
        else reportError(error);
        chromeDirty = true;
        requestFrame();
      } finally {
        loadingNow = null;
        if (reloadAgain && !ctx.signal.aborted) { reloadAgain = false; load(); }
      }
    })();
    return loadingNow;
  }

  /** After a write from the console, reload and select what was written. */
  function selectWritten(record) {
    state.pendingSelect = record?.id ?? null;
    reloadSoon();
  }

  function reloadSoon() {
    clearTimeout(reloadTimer);
    reloadTimer = setTimeout(() => load(), RELOAD_DEBOUNCE);
  }

  /** Recompute what holds at t and hand the stage its scene. */
  function derive() {
    const p = state.prepared;
    chromeDirty = true;
    if (!p) { requestFrame(); return; }
    snap = snapshot(p.graph, state.t, { axis: state.axis, history: state.history });
    const bodyOf = (id) => phys.nodes[phys.index.get(id)];
    const items = snap.visible.map((node) => {
      const body = bodyOf(node.id);
      const start = startOf(node, state.axis);
      return {
        id: node.id, node, body,
        cluster: clusterOf(node.type),
        shape: shapeOf(node),
        state: snap.state.get(node.id),
        contradicted: snap.contradicted.has(node.id),
        isNew: state.markNew && start <= state.t && state.t - start <= NEW_WINDOW,
        recency: node.memory ? recencyIntensity(node.recordedAt, state.t) : 0,
        label: flatten(node.title),
        priority: node.id === p.agentId ? 3 : isHub(node) ? 2 : node.memory ? 0 : 1,
        pinned: node.id !== p.agentId && body.fx !== undefined && body.fx !== null,
      };
    });
    const links = snap.links.map((link) => ({
      from: link.from, to: link.to, a: bodyOf(link.from), b: bodyOf(link.to), live: link.live,
      kind: link.type === "contradicts" ? "contradiction" : link.type === "supersedes" ? "version" : "edge",
    }));
    stage.setScene({ items, links, selectedId: state.selectedId, emphasis: lensSet(), matches: matches() });
  }

  function lensSet() {
    if (!state.lens || !snap) return null;
    if (state.lens === "conflicts") return snap.contradicted.size ? snap.contradicted : null;
    return neighbourhood(snap.links, state.lens);
  }

  function matches() {
    if (!state.query || !snap) return null;
    return new Set(snap.visible.filter((n) => n.title.toLowerCase().includes(state.query)).map((n) => n.id));
  }

  const currentRange = () => rangeFor(state.prepared?.graph ?? { from: new Date().toISOString(), nodes: [] }, state.windowId, state.axis);

  /* Time ------------------------------------------------------------------ */

  function followNow() {
    state.following = true;
    state.t = Date.now();
    derive();
  }

  function jumpTo(t, id) {
    stopReplay();
    state.following = false;
    state.t = t;
    const range = currentRange();
    if (t < range.from) state.windowId = "all";
    if (id) state.selectedId = id;
    derive();
    if (id) { inspectSelection(); stage.centerOn(id); }
  }

  function startReplay() {
    const range = currentRange();
    if (state.following || state.t >= range.to - 1000) state.t = range.from;
    replay = { start: performance.now(), from: state.t, range };
    state.playing = true;
    state.following = false;
    chromeDirty = true;
    requestFrame();
  }

  function stopReplay() {
    if (!replay) return;
    replay = null;
    state.playing = false;
    chromeDirty = true;
    requestFrame();
  }

  function stepReplay(now) {
    const { range, from, start } = replay;
    const duration = REPLAY_MS * Math.max(0.05, (range.to - from) / Math.max(1, range.to - range.from));
    const p = Math.min(1, (now - start) / duration);
    state.t = from + (range.to - from) * p;
    if (p >= 1) {
      replay = null;
      state.playing = false;
      followNow();
      return;
    }
    derive();
  }

  /* Selection ------------------------------------------------------------- */

  function titleOf(id) {
    return truncate(flatten(state.prepared?.byId.get(id)?.title), 80);
  }

  function select(id, { reveal = false } = {}) {
    const p = state.prepared;
    if (id && reveal && p && snap) {
      const node = p.byId.get(id);
      const s = snap.state.get(id);
      if (s === "past" && !state.history) {
        state.history = true;
        historyBox.querySelector("input").checked = true;
      } else if (s === "future") {
        state.following = false;
        state.t = startOf(node, state.axis);
      }
    }
    state.selectedId = id ?? null;
    derive();
    if (!id) { announce("Selection cleared"); return; }
    inspectSelection();
    const node = p?.byId.get(id);
    if (node && snap) announce(`${titleOf(id)}. ${node.type}, ${statusOf(node, snap.state.get(id)).label.toLowerCase()}.`);
  }

  function inspectSelection() {
    if (window.matchMedia("(min-width: 1101px)").matches && !state.inspector) setInspector(true);
    inspector.show("details");
  }

  function release(id) {
    const body = phys?.nodes[phys.index.get(id)];
    if (!body) return;
    body.fx = undefined;
    body.fy = undefined;
    sim.reheat(0.2);
    derive();
    announce(`${titleOf(id)} released`);
  }

  function setInspector(open) {
    state.inspector = open;
    root.dataset.inspector = open ? "open" : "closed";
    panelToggle.setAttribute("aria-pressed", String(open));
    chromeDirty = true;
    requestFrame();
  }

  function announce(text) {
    announcer.textContent = text;
  }

  function showTooltip(item, point) {
    if (!item || !point) { tooltip.hidden = true; return; }
    const status = statusOf(item.node, item.state);
    mount(tooltip,
      h("strong", { text: truncate(item.label, 160) }),
      h("span", { text: `${item.node.type} · ${status.label} · ${state.axis === "valid" ? "valid since" : "recorded"} ${dateTime(startOf(item.node, state.axis))}` }));
    tooltip.hidden = false;
    const { width, height } = stage.size;
    const x = Math.min(point.x + 14, width - tooltip.offsetWidth - 8);
    const y = point.y + 16 + tooltip.offsetHeight > height ? point.y - tooltip.offsetHeight - 12 : point.y + 16;
    setStyle(tooltip, { left: `${Math.max(8, x)}px`, top: `${Math.max(8, y)}px` });
  }

  /* Chrome ---------------------------------------------------------------- */

  function renderLenses() {
    const p = state.prepared;
    const hasConflicts = p.graph.edges.some((e) => e.type === "contradicts");
    const chip = (id, label, color) => h("button", {
      class: "chip", type: "button", "aria-pressed": String(state.lens === id), title: label,
      onClick: () => {
        state.lens = state.lens === id || id === null ? null : id;
        renderLenses();
        derive();
        const set = lensSet();
        if (set?.size) stage.fit({ ids: set, maxK: 1.6 });
        else stage.fit();
      },
    }, color && h("i", { class: "swatch", ref: (el) => setStyle(el, { background: color }) }), label);
    mount(lenses,
      chip(null, "Everything"),
      p.hubs.map((hub) => chip(hub.id, hub.title, `var(--entity-${clusterOf(hub.type)})`)),
      hasConflicts && chip("conflicts", "Conflicts", "var(--danger)"));
  }

  function renderLegend() {
    const p = state.prepared;
    const swatch = (cluster) => h("i", {
      class: cluster === "project" || cluster === "workspace" ? "hollow" : null,
      ref: (el) => setStyle(el, { background: `var(--entity-${cluster})`, color: `var(--entity-${cluster})` }),
    });
    mount(legend,
      p.clusters.map((cluster) => h("span", null, swatch(cluster), CLUSTER_LABEL[cluster])),
      h("span", null, h("i", { class: "line" }), "History"),
      h("span", null, h("i", { class: "line danger" }), "Contradiction"));
  }

  function renderChrome() {
    const p = state.prepared;
    if (state.error) {
      mount(overlay, h("div", { class: "card" }, h("div", { class: "card-body" },
        empty({ icon: "alert", title: "The graph could not load", text: state.error.message,
          action: button({ label: "Try again", icon: "refresh", onClick: () => { state.error = null; state.loading = true; chromeDirty = true; requestFrame(); return load({ initial: true }); } }) }))));
      overlay.hidden = false;
    } else if (state.loading) {
      mount(overlay, h("div", { class: "kg-float" }, icon("graph", 14), "Loading knowledge…"));
      overlay.hidden = false;
    } else if (p && p.memories === 0) {
      mount(overlay, h("div", { class: "card" }, h("div", { class: "card-body" },
        empty({ icon: "graph", title: "No knowledge yet",
          text: `Facts ${agent.name} observes appear here as they are recorded.`,
          action: ctx.canWrite && button({ label: "Record an observation", icon: "plus", variant: "primary", onClick: () => observeDialog(ctx, { onDone: selectWritten }) }) }))));
      overlay.hidden = false;
    } else {
      overlay.hidden = true;
    }
    if (!p || !snap) { mount(hud, liveBadge()); return; }

    const count = (value, label, tone) => h("span", { class: ["count", tone] }, h("strong", { text: number(value) }), label);
    mount(hud,
      liveBadge(),
      h("span", { class: "sep" }),
      count(snap.counts.live, "present"),
      count(snap.counts.past, state.history ? "history" : "superseded"),
      count(snap.counts.links, "links"),
      count(snap.counts.contradictions, "conflicts", snap.counts.contradictions ? "danger" : null),
      state.arrival && state.arrival.until > Date.now() && h("span", { class: "badge accent", text: `+${state.arrival.count} new` }),
      p.graph.truncated && h("span", { class: "badge warn", title: "Only the latest 1,000 versions are loaded", text: "Latest 1,000" }));

    const range = currentRange();
    dock.update({
      range, t: state.t, playing: state.playing, following: state.following, windowId: state.windowId,
      density: (buckets) => histogram(state.events, range.from, range.to, buckets),
      markerList: [
        ...p.markers.map((n) => ({ at: startOf(n, state.axis), id: n.id, title: `Instruction: ${truncate(flatten(n.title), 60)}`, tone: "" })),
        ...state.events.filter((e) => e.kind === "contradiction").map((e) => ({ at: e.at, id: e.nodeId, title: e.title, tone: "danger" })),
      ],
    });
    if (state.inspector) {
      inspector.update({
        prepared: p, snap, t: state.t, axis: state.axis, events: state.events, selectedId: state.selectedId,
        following: state.following, canCorrect: ctx.canWrite,
        pinned: (id) => { const b = phys.nodes[phys.index.get(id)]; return id !== p.agentId && b?.fx !== undefined && b?.fx !== null; },
      });
    }
  }

  function liveBadge() {
    const label = LIVE_LABEL[state.liveState] ?? humanize(state.liveState);
    return h("span", { class: "live", dataset: { state: state.liveState === "unavailable" ? "polling" : state.liveState } },
      h("span", { class: "dot" }), label);
  }

  /* Live ------------------------------------------------------------------ */

  let fallback = null;
  ctx.onDispose(live.subscribe((batch) => {
    const relevant = batch.some((event) =>
      (event.topic.startsWith("memory.") || event.topic.startsWith("cognition.")) &&
      (concernsAgent(event, agent.id) || state.lineages.has(event.payload?.logicalId)));
    if (relevant) reloadSoon();
  }));
  ctx.onDispose(live.onState((value) => {
    state.liveState = value;
    clearInterval(fallback);
    fallback = value === "unavailable" ? setInterval(() => { if (!document.hidden) load(); }, FALLBACK_REFRESH) : null;
    chromeDirty = true;
    requestFrame();
  }));
  const clock = setInterval(() => {
    if (state.following && !replay) followNow();
    else { chromeDirty = true; requestFrame(); }
  }, CLOCK_TICK);

  ctx.onDispose(listen(window, "keydown", (event) => {
    const typing = event.target.closest?.("input, textarea, select, [contenteditable='true']");
    if (event.key === "/" && !typing && !event.metaKey && !event.ctrlKey) { event.preventDefault(); search.focus(); }
  }));
  ctx.onDispose(() => {
    cancelAnimationFrame(raf);
    clearTimeout(reloadTimer);
    clearInterval(fallback);
    clearInterval(clock);
    stage.destroy();
  });

  load({ initial: true });
  requestFrame();
  return root;
}
