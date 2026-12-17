/**
 * The graph canvas: drawing and direct manipulation.
 *
 * Visual encoding follows Sentinel: colour is the semantic cluster, size is
 * connectedness, decisions are diamonds, tasks squares, containers hollow;
 * a fact no longer holding at t is dashed at 0.55 opacity; contradictions are
 * red dashed links, supersession grey dashed; anything outside the focus dims
 * to 0.22. Positions come from the physics bodies; the stage never moves a
 * node except where the user drags it (which pins it).
 */
import { initials, truncate } from "../../core/format.js";
import { ASPECT, RING_GUIDES, clusterColor } from "./model.js";

const DIM = 0.22;
const PAST = 0.55;
const MIN_K = 0.12;
const MAX_K = 6;
const ARRIVAL_MS = 1800;
const LABEL_FONT = "11px ui-sans-serif, system-ui, -apple-system, 'Segoe UI', sans-serif";
const HUB_FONT = "500 11.5px ui-sans-serif, system-ui, -apple-system, 'Segoe UI', sans-serif";
const AGENT_FONT = "600 12px ui-sans-serif, system-ui, -apple-system, 'Segoe UI', sans-serif";

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const ease = (p) => 1 - Math.pow(1 - p, 3);

export function createStage(canvas, handlers) {
  const ctx = canvas.getContext("2d");
  let width = 0;
  let height = 0;
  let dpr = 1;
  /** A fit asked for before the canvas had a size; applied on the first measurement. */
  let pendingFit = null;
  const camera = { x: 0, y: 0, k: 1 };
  let flight = null;
  let palette = readPalette();
  let scene = emptyScene();
  let hoveredId = null;
  let focusCache = null;
  const arrivals = new Map();
  const textWidth = new Map();

  /* Palette -------------------------------------------------------------- */

  function readPalette() {
    const css = getComputedStyle(document.documentElement);
    const v = (name) => css.getPropertyValue(name).trim();
    return {
      text: v("--text"), muted: v("--text-muted"), faint: v("--text-faint"), strong: v("--border-strong"),
      canvas: v("--canvas"), grid: v("--canvas-grid"), accent: v("--accent"), danger: v("--danger"),
      inverse: v("--text-inverse"), clusters: new Map(),
    };
  }
  const colorOf = (cluster) => {
    let c = palette.clusters.get(cluster);
    if (!c) { c = clusterColor(cluster); palette.clusters.set(cluster, c); }
    return c;
  };

  /* Geometry ------------------------------------------------------------- */

  const sx = (x) => (x - camera.x) * camera.k + width / 2;
  const sy = (y) => (y - camera.y) * camera.k + height / 2;
  const wx = (px) => (px - width / 2) / camera.k + camera.x;
  const wy = (py) => (py - height / 2) / camera.k + camera.y;
  // Nodes grow sub-linearly with zoom so a zoomed-out graph stays legible.
  const radiusOf = (item) => Math.max(1.8, item.body.radius * Math.pow(camera.k, 0.6));
  const onScreen = (x, y, margin) => x > -margin && y > -margin && x < width + margin && y < height + margin;

  function resize() {
    const rect = canvas.getBoundingClientRect();
    width = Math.max(1, rect.width);
    height = Math.max(1, rect.height);
    dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    if (pendingFit && rect.width > 0 && rect.height > 0) {
      const options = pendingFit;
      pendingFit = null;
      fit({ ...options, animate: false });
    }
    handlers.onInvalidate();
  }
  const observer = new ResizeObserver(resize);
  observer.observe(canvas);

  /* Scene ---------------------------------------------------------------- */

  function emptyScene() {
    return { items: [], links: [], byId: new Map(), adjacency: new Map(), selectedId: null, emphasis: null, matches: null };
  }

  /**
   * items: [{ id, node, body, cluster, shape, state, contradicted, isNew, recency, label, priority, pinned }]
   * links: [{ from, to, a, b, kind, live }]
   */
  function setScene(next) {
    const byId = new Map(next.items.map((item) => [item.id, item]));
    const adjacency = new Map();
    for (const link of next.links) {
      (adjacency.get(link.from) ?? adjacency.set(link.from, new Set()).get(link.from)).add(link.to);
      (adjacency.get(link.to) ?? adjacency.set(link.to, new Set()).get(link.to)).add(link.from);
    }
    // Draw order: history under live, small under large.
    const items = [...next.items].sort((a, b) => (a.state === "live") - (b.state === "live") || a.body.radius - b.body.radius);
    scene = { ...next, items, byId, adjacency };
    if (hoveredId && !byId.has(hoveredId)) setHovered(null);
    focusCache = null;
    handlers.onInvalidate();
  }

  function neighbourhoodOf(id) {
    const set = new Set(scene.adjacency.get(id) ?? []);
    set.add(id);
    return set;
  }

  /** What is in focus, by priority: hover, then selection, then search, then lens. */
  function focus() {
    if (focusCache) return focusCache;
    if (hoveredId && scene.byId.has(hoveredId)) focusCache = { set: neighbourhoodOf(hoveredId), kind: "pointer" };
    else if (scene.selectedId && scene.byId.has(scene.selectedId)) focusCache = { set: neighbourhoodOf(scene.selectedId), kind: "pointer" };
    else if (scene.matches) focusCache = { set: scene.matches, kind: "filter" };
    else if (scene.emphasis) focusCache = { set: scene.emphasis, kind: "filter" };
    else focusCache = { set: null, kind: null };
    return focusCache;
  }

  function setHovered(id) {
    if (hoveredId === id) return;
    hoveredId = id;
    focusCache = null;
    handlers.onInvalidate();
  }

  /* Drawing -------------------------------------------------------------- */

  function draw(now) {
    stepFlight(now);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.globalAlpha = 1;
    ctx.fillStyle = palette.canvas;
    ctx.fillRect(0, 0, width, height);
    drawGuides();
    const f = focus();
    drawLinks(f);
    drawNodes(f, now);
    drawLabels(f);
  }

  function drawGuides() {
    ctx.save();
    ctx.strokeStyle = palette.grid;
    ctx.lineWidth = 1;
    ctx.setLineDash([2, 6]);
    for (const r of RING_GUIDES) {
      ctx.beginPath();
      ctx.ellipse(sx(0), sy(0), r * ASPECT * camera.k, r * camera.k, 0, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.restore();
  }

  const LINK_STYLE = {
    live: { color: "strong", width: 1, dash: null, alpha: 1 },
    history: { color: "faint", width: 1, dash: [3, 4], alpha: 0.55 },
    version: { color: "faint", width: 1, dash: [2, 3], alpha: 0.8 },
    contradiction: { color: "danger", width: 1.3, dash: [4, 3], alpha: 0.95 },
  };

  function drawLinks(f) {
    const groups = new Map();
    for (const link of scene.links) {
      const x1 = sx(link.a.x), y1 = sy(link.a.y), x2 = sx(link.b.x), y2 = sy(link.b.y);
      if ((x1 < 0 && x2 < 0) || (y1 < 0 && y2 < 0) || (x1 > width && x2 > width) || (y1 > height && y2 > height)) continue;
      const style = link.kind === "contradiction" ? "contradiction" : link.kind === "version" ? "version" : link.live ? "live" : "history";
      const level = !f.set ? "normal" : f.set.has(link.from) && f.set.has(link.to) ? "hi" : "dim";
      const key = `${style}|${level}`;
      (groups.get(key) ?? groups.set(key, []).get(key)).push(x1, y1, x2, y2);
    }
    ctx.save();
    for (const [key, coords] of groups) {
      const [style, level] = key.split("|");
      const s = LINK_STYLE[style];
      const accent = level === "hi" && f.kind === "pointer" && style === "live";
      ctx.strokeStyle = accent ? palette.accent : level === "hi" && style === "live" ? palette.muted : palette[s.color];
      ctx.globalAlpha = level === "dim" ? s.alpha * 0.18 : s.alpha * (accent ? 0.85 : 1);
      ctx.lineWidth = s.width * (level === "hi" ? 1.35 : 1);
      ctx.setLineDash(s.dash ?? []);
      ctx.beginPath();
      for (let i = 0; i < coords.length; i += 4) {
        ctx.moveTo(coords[i], coords[i + 1]);
        ctx.lineTo(coords[i + 2], coords[i + 3]);
      }
      ctx.stroke();
    }
    ctx.restore();
  }

  function shapePath(x, y, r, shape) {
    ctx.beginPath();
    if (shape === "diamond") {
      const d = r * 1.25;
      ctx.moveTo(x, y - d); ctx.lineTo(x + d, y); ctx.lineTo(x, y + d); ctx.lineTo(x - d, y); ctx.closePath();
    } else if (shape === "square") {
      const s = r * 0.9;
      ctx.rect(x - s, y - s, s * 2, s * 2);
    } else {
      ctx.arc(x, y, r, 0, Math.PI * 2);
    }
  }

  function ring(x, y, r, color, width, dash, alpha) {
    ctx.globalAlpha = alpha;
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.setLineDash(dash ?? []);
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.stroke();
  }

  function drawNodes(f, now) {
    ctx.save();
    // Dimmed nodes first, so the focus always sits on top.
    for (const pass of [true, false]) {
      for (const item of scene.items) {
        const dimmed = !!f.set && !f.set.has(item.id);
        if (dimmed !== pass) continue;
        const x = sx(item.body.x);
        const y = sy(item.body.y);
        const r = radiusOf(item);
        if (!onScreen(x, y, r + 30)) continue;
        const base = dimmed ? DIM : item.state === "past" ? PAST : 1;
        const color = colorOf(item.cluster);

        if (item.recency > 0.25 && item.state === "live" && !dimmed) {
          ctx.globalAlpha = 0.16 * item.recency;
          ctx.fillStyle = color;
          ctx.setLineDash([]);
          ctx.beginPath();
          ctx.arc(x, y, r * 2.2, 0, Math.PI * 2);
          ctx.fill();
        }

        ctx.globalAlpha = base;
        shapePath(x, y, r, item.shape);
        if (item.state === "past") {
          ctx.fillStyle = palette.canvas;
          ctx.fill();
          ctx.setLineDash([2, 2]);
          ctx.strokeStyle = color;
          ctx.lineWidth = 1.3;
          ctx.stroke();
        } else if (item.shape === "hollow") {
          ctx.fillStyle = palette.canvas;
          ctx.fill();
          ctx.setLineDash([]);
          ctx.strokeStyle = color;
          ctx.lineWidth = Math.max(1.5, r * 0.28);
          ctx.stroke();
        } else {
          ctx.fillStyle = color;
          ctx.fill();
          ctx.setLineDash([]);
          ctx.strokeStyle = palette.canvas;
          ctx.lineWidth = 1.5;
          ctx.stroke();
        }

        if (item.node.type === "Agent" && r >= 11) {
          ctx.globalAlpha = base;
          ctx.fillStyle = palette.inverse;
          ctx.font = AGENT_FONT;
          ctx.textAlign = "center";
          ctx.textBaseline = "middle";
          ctx.fillText(initials(item.label), x, y + 0.5);
        }
        if (item.contradicted) ring(x, y, r + 3.5, palette.danger, 1.5, null, base);
        if (item.isNew) ring(x, y, r + 6, palette.accent, 1.2, [1.5, 2.5], base * 0.9);
        if (item.pinned) {
          ctx.globalAlpha = base;
          ctx.fillStyle = palette.muted;
          ctx.beginPath();
          ctx.arc(x + r * 0.78, y - r * 0.78, 2.2, 0, Math.PI * 2);
          ctx.fill();
        }
        if (item.id === scene.selectedId) {
          ring(x, y, r + 4.5, palette.accent, 2, null, 1);
          ring(x, y, r + 9, palette.accent, 4, null, 0.12);
        } else if (item.id === hoveredId) {
          ring(x, y, r + 3.5, palette.text, 1.2, null, 0.55);
        }
        const arrived = arrivals.get(item.id);
        if (arrived !== undefined) {
          const p = (now - arrived) / ARRIVAL_MS;
          if (p >= 1) arrivals.delete(item.id);
          else for (const lag of [0, 0.35]) {
            const q = p - lag;
            if (q > 0) ring(x, y, r + ease(q) * 26, palette.accent, 1.5, null, (1 - q) * 0.7);
          }
        }
      }
    }
    ctx.restore();
  }

  function measure(text, font) {
    const key = `${font}|${text}`;
    let w = textWidth.get(key);
    if (w === undefined) {
      ctx.font = font;
      w = ctx.measureText(text).width;
      if (textWidth.size > 4000) textWidth.clear();
      textWidth.set(key, w);
    }
    return w;
  }

  function drawLabels(f) {
    const k = camera.k;
    const candidates = [];
    for (const item of scene.items) {
      const emphasised = f.set?.has(item.id) ?? false;
      const dimmed = !!f.set && !emphasised;
      let priority;
      if (item.id === hoveredId || item.id === scene.selectedId) priority = 100;
      else if (dimmed) continue;
      else if (emphasised && f.set.size <= 48) priority = 50 + item.priority;
      else if (item.priority >= 3) priority = 40;
      else if (item.priority >= 2 && k > 0.32) priority = 30;
      else if (item.priority >= 1 && k > 0.75) priority = 20;
      else if (k > 1.55) priority = 10;
      else continue;
      const x = sx(item.body.x);
      const y = sy(item.body.y);
      if (!onScreen(x, y, 60)) continue;
      candidates.push({ item, x, y, priority });
    }
    candidates.sort((a, b) => b.priority - a.priority || b.item.body.radius - a.item.body.radius);
    const placed = [];
    ctx.save();
    ctx.textAlign = "left";
    ctx.textBaseline = "top";
    ctx.lineJoin = "round";
    ctx.setLineDash([]);
    let drawn = 0;
    for (const c of candidates) {
      if (drawn >= 160) break;
      const font = c.item.priority >= 3 ? AGENT_FONT : c.item.priority >= 2 ? HUB_FONT : LABEL_FONT;
      const text = truncate(c.item.label, c.item.priority >= 1 ? 30 : c.priority === 100 ? 64 : 40);
      const w = measure(text, font);
      const r = radiusOf(c.item);
      const left = c.x - w / 2;
      const top = c.y + r + 5;
      const box = [left - 3, top - 2, w + 6, 16];
      if (c.priority < 100 && placed.some((p) => overlap(p, box))) continue;
      placed.push(box);
      drawn += 1;
      ctx.font = font;
      ctx.globalAlpha = c.item.state === "past" ? 0.7 : 1;
      ctx.strokeStyle = palette.canvas;
      ctx.lineWidth = 3.5;
      ctx.strokeText(text, left, top);
      ctx.fillStyle = c.priority >= 50 || c.item.priority >= 2 ? palette.text : palette.muted;
      ctx.fillText(text, left, top);
    }
    ctx.restore();
  }

  /* Camera --------------------------------------------------------------- */

  function flyTo(target, ms = 420) {
    flight = { from: { ...camera }, to: { ...camera, ...target }, start: performance.now(), ms };
    handlers.onInvalidate();
  }

  function stepFlight(now) {
    if (!flight) return;
    const p = clamp((now - flight.start) / flight.ms, 0, 1);
    const e = ease(p);
    camera.x = flight.from.x + (flight.to.x - flight.from.x) * e;
    camera.y = flight.from.y + (flight.to.y - flight.from.y) * e;
    camera.k = flight.from.k * Math.pow(flight.to.k / flight.from.k, e);
    if (p >= 1) flight = null;
  }

  function bounds(ids) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const item of scene.items) {
      if (ids && !ids.has(item.id)) continue;
      const r = item.body.radius + 12;
      x0 = Math.min(x0, item.body.x - r); y0 = Math.min(y0, item.body.y - r);
      x1 = Math.max(x1, item.body.x + r); y1 = Math.max(y1, item.body.y + r);
    }
    return Number.isFinite(x0) ? { x0, y0, x1, y1 } : null;
  }

  function fit({ ids = null, animate = true, maxK = 1.8 } = {}) {
    if (width <= 1 || height <= 1) { pendingFit = { ids, maxK }; return; }
    pendingFit = null;
    const b = bounds(ids);
    if (!b) return;
    const pad = 56;
    const k = clamp(Math.min((width - pad * 2) / (b.x1 - b.x0), (height - pad * 2) / (b.y1 - b.y0)), MIN_K, maxK);
    const target = { x: (b.x0 + b.x1) / 2, y: (b.y0 + b.y1) / 2, k };
    if (animate) flyTo(target);
    else { Object.assign(camera, target); flight = null; handlers.onInvalidate(); }
  }

  function zoomAt(px, py, factor) {
    flight = null;
    const x = wx(px);
    const y = wy(py);
    camera.k = clamp(camera.k * factor, MIN_K, MAX_K);
    camera.x = x - (px - width / 2) / camera.k;
    camera.y = y - (py - height / 2) / camera.k;
    handlers.onInvalidate();
  }

  function centerOn(id, minK = 1.3) {
    const item = scene.byId.get(id);
    if (item) flyTo({ x: item.body.x, y: item.body.y, k: Math.max(camera.k, minK) });
  }

  /* Input ---------------------------------------------------------------- */

  function hit(px, py) {
    let best = null;
    let bestD = Infinity;
    for (const item of scene.items) {
      const dx = sx(item.body.x) - px;
      const dy = sy(item.body.y) - py;
      const r = radiusOf(item) + 4;
      const d = dx * dx + dy * dy;
      if (d <= r * r && d < bestD) { best = item; bestD = d; }
    }
    return best;
  }

  const local = (event) => {
    const rect = canvas.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  };
  const pointers = new Map();
  let gesture = null;

  function setCursor(value) {
    if (canvas.dataset.cursor !== value) canvas.dataset.cursor = value;
  }

  canvas.addEventListener("pointerdown", (event) => {
    if (event.button > 0) return;
    canvas.setPointerCapture(event.pointerId);
    const p = local(event);
    pointers.set(event.pointerId, p);
    flight = null;
    if (pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      gesture = { kind: "pinch", distance: Math.hypot(a.x - b.x, a.y - b.y), k: camera.k };
      return;
    }
    const item = hit(p.x, p.y);
    gesture = { kind: item ? "node" : "pan", id: item?.id, start: p, camera: { ...camera }, moved: false };
  });

  canvas.addEventListener("pointermove", (event) => {
    const p = local(event);
    if (!gesture) {
      const item = hit(p.x, p.y);
      setCursor(item ? "pointer" : "");
      setHovered(item?.id ?? null);
      handlers.onHover(item, p);
      return;
    }
    pointers.set(event.pointerId, p);
    if (gesture.kind === "pinch" && pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      const factor = (Math.hypot(a.x - b.x, a.y - b.y) / gesture.distance) * (gesture.k / camera.k);
      zoomAt((a.x + b.x) / 2, (a.y + b.y) / 2, factor);
      return;
    }
    if (!gesture.moved && Math.hypot(p.x - gesture.start.x, p.y - gesture.start.y) < 4) return;
    gesture.moved = true;
    setCursor("grabbing");
    handlers.onHover(null, p);
    if (gesture.kind === "node") {
      const item = scene.byId.get(gesture.id);
      if (!item) return;
      item.body.fx = wx(p.x);
      item.body.fy = wy(p.y);
      item.pinned = true;
      handlers.onDrag(gesture.id);
    } else if (gesture.kind === "pan") {
      camera.x = gesture.camera.x - (p.x - gesture.start.x) / camera.k;
      camera.y = gesture.camera.y - (p.y - gesture.start.y) / camera.k;
      handlers.onInvalidate();
    }
  });

  const end = (event) => {
    pointers.delete(event.pointerId);
    if (!gesture) return;
    const g = gesture;
    if (g.kind === "pinch") { if (pointers.size === 0) gesture = null; return; }
    gesture = null;
    setCursor("");
    if (event.type === "pointercancel") return;
    if (g.kind === "node" && !g.moved) handlers.onSelect(g.id);
    else if (g.kind === "node") handlers.onPinned(g.id);
    else if (!g.moved) handlers.onSelect(null);
  };
  canvas.addEventListener("pointerup", end);
  canvas.addEventListener("pointercancel", end);
  canvas.addEventListener("pointerleave", () => {
    if (gesture) return;
    setHovered(null);
    handlers.onHover(null);
  });

  canvas.addEventListener("dblclick", (event) => {
    const p = local(event);
    const item = hit(p.x, p.y);
    if (item) centerOn(item.id, 2);
    else zoomAt(p.x, p.y, 1.8);
  });

  canvas.addEventListener("wheel", (event) => {
    event.preventDefault();
    const p = local(event);
    const scale = event.deltaMode === 1 ? 16 : 1;
    zoomAt(p.x, p.y, Math.exp(-event.deltaY * scale * (event.ctrlKey ? 0.01 : 0.0016)));
  }, { passive: false });

  canvas.addEventListener("keydown", (event) => {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const arrows = { ArrowUp: [0, -1], ArrowDown: [0, 1], ArrowLeft: [-1, 0], ArrowRight: [1, 0] };
    let handled = true;
    if (arrows[event.key]) step(...arrows[event.key]);
    else if (event.key === "Enter" || event.key === " ") { if (scene.selectedId) handlers.onActivate(scene.selectedId); }
    else if (event.key === "Escape") handlers.onSelect(null);
    else if (event.key === "+" || event.key === "=") zoomAt(width / 2, height / 2, 1.3);
    else if (event.key === "-" || event.key === "_") zoomAt(width / 2, height / 2, 1 / 1.3);
    else if (event.key === "0") fit();
    else if (event.key === "c" && scene.selectedId) centerOn(scene.selectedId);
    else handled = false;
    if (handled) event.preventDefault();
  });

  /** Spatial navigation: the nearest node roughly in the arrow's direction. */
  function step(dx, dy) {
    const items = scene.items;
    if (!items.length) return;
    const origin = scene.byId.get(scene.selectedId) ?? nearest(camera.x, camera.y);
    if (!scene.selectedId) { handlers.onSelect(origin.id); keepInView(origin); return; }
    let best = null;
    let bestScore = Infinity;
    for (const item of items) {
      if (item === origin) continue;
      const vx = item.body.x - origin.body.x;
      const vy = item.body.y - origin.body.y;
      const d = Math.hypot(vx, vy);
      if (d < 1e-6) continue;
      const cos = (vx * dx + vy * dy) / d;
      if (cos < 0.35) continue;
      const score = d * (1 + 2.5 * (1 - cos));
      if (score < bestScore) { best = item; bestScore = score; }
    }
    if (best) { handlers.onSelect(best.id); keepInView(best); }
  }

  function nearest(x, y) {
    let best = scene.items[0];
    let bestD = Infinity;
    for (const item of scene.items) {
      const d = (item.body.x - x) ** 2 + (item.body.y - y) ** 2;
      if (d < bestD) { best = item; bestD = d; }
    }
    return best;
  }

  function keepInView(item) {
    const x = sx(item.body.x);
    const y = sy(item.body.y);
    if (!onScreen(x, y, -48)) flyTo({ x: item.body.x, y: item.body.y });
  }

  const onTheme = () => { palette = readPalette(); handlers.onInvalidate(); };
  window.addEventListener("themechange", onTheme);

  return {
    setScene,
    draw,
    fit,
    centerOn,
    zoomBy: (factor) => zoomAt(width / 2, height / 2, factor),
    /** Pulse nodes that just arrived through a live update. */
    markArrivals(ids, now = performance.now()) { for (const id of ids) arrivals.set(id, now); handlers.onInvalidate(); },
    animating: () => flight !== null || arrivals.size > 0,
    screenPosition(id) {
      const item = scene.byId.get(id);
      return item ? { x: sx(item.body.x), y: sy(item.body.y), r: radiusOf(item) } : null;
    },
    get size() { return { width, height }; },
    destroy() {
      observer.disconnect();
      window.removeEventListener("themechange", onTheme);
    },
  };
}

function overlap(a, b) {
  return a[0] < b[0] + b[2] && b[0] < a[0] + a[2] && a[1] < b[1] + b[3] && b[1] < a[1] + a[3];
}

