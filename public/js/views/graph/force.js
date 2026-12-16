/**
 * A deterministic force layout. No DOM, no randomness: the same graph and
 * seeds always settle to the same picture, and unit tests run it in Node.
 *
 * Forces: links (spring to a rest length), many-body repulsion (Barnes-Hut
 * quadtree), a radial pull towards each node's ring (Sentinel's semantic
 * layout: agents inside, projects around them, knowledge outside), a weak
 * anchor to the seed, and collision. Nodes with `fx`/`fy` are pinned.
 *
 * Node: { x, y, vx, vy, r, ring, ax, ay, charge, fx?, fy? }
 * Link: { source, target, distance, strength } (indices into nodes)
 */
const THETA2 = 0.81;
const DISTANCE_MIN2 = 1;
const DISTANCE_MAX2 = 420 * 420;

export function createSimulation({ aspect = 1, radial = 0.06, anchor = 0.012, collide = 0.75, velocityDecay = 0.42 } = {}) {
  let nodes = [];
  let links = [];
  let bias = [];
  let alpha = 1;
  const alphaMin = 0.002;
  const alphaDecay = 1 - Math.pow(alphaMin, 1 / 280);

  function setGraph(nextNodes, nextLinks) {
    nodes = nextNodes;
    links = nextLinks;
    const count = new Array(nodes.length).fill(0);
    for (const l of links) { count[l.source] += 1; count[l.target] += 1; }
    bias = links.map((l) => count[l.source] / (count[l.source] + count[l.target]));
    for (const [i, n] of nodes.entries()) {
      n.vx ??= 0;
      n.vy ??= 0;
      if (!Number.isFinite(n.x) || !Number.isFinite(n.y)) { n.x = jitter(i); n.y = jitter(i + 7); }
    }
  }

  function tick() {
    if (alpha < alphaMin) return alpha;
    alpha += -alpha * alphaDecay;
    forceLinks();
    forceCharge();
    forceRadial();
    forceCollide();
    for (const n of nodes) {
      if (n.fx !== undefined && n.fx !== null) { n.x = n.fx; n.vx = 0; } else { n.vx *= 1 - velocityDecay; n.x += n.vx; }
      if (n.fy !== undefined && n.fy !== null) { n.y = n.fy; n.vy = 0; } else { n.vy *= 1 - velocityDecay; n.y += n.vy; }
    }
    return alpha;
  }

  function forceLinks() {
    for (let i = 0; i < links.length; i += 1) {
      const link = links[i];
      const s = nodes[link.source];
      const t = nodes[link.target];
      let dx = t.x + t.vx - s.x - s.vx || jitter(i);
      let dy = t.y + t.vy - s.y - s.vy || jitter(i + 3);
      let l = Math.sqrt(dx * dx + dy * dy);
      l = ((l - link.distance) / l) * alpha * link.strength;
      dx *= l;
      dy *= l;
      const b = bias[i];
      t.vx -= dx * b;
      t.vy -= dy * b;
      s.vx += dx * (1 - b);
      s.vy += dy * (1 - b);
    }
  }

  function forceCharge() {
    if (nodes.length < 2) return;
    const tree = buildQuadtree(nodes);
    for (let i = 0; i < nodes.length; i += 1) applyCharge(tree, nodes, i, alpha);
  }

  function forceRadial() {
    for (const n of nodes) {
      if (n.ring === null || n.ring === undefined) continue;
      const ex = n.x / aspect;
      const rho = Math.sqrt(ex * ex + n.y * n.y);
      if (rho < 1e-6) continue;
      const k = (n.ring / rho - 1) * radial * alpha;
      n.vx += n.x * k;
      n.vy += n.y * k;
      n.vx += (n.ax - n.x) * anchor * alpha;
      n.vy += (n.ay - n.y) * anchor * alpha;
    }
  }

  function forceCollide() {
    // Uniform grid: each node checks its own and neighbouring cells.
    let maxR = 1;
    for (const n of nodes) if (n.r > maxR) maxR = n.r;
    const size = maxR * 2 + 2;
    const grid = new Map();
    const keyOf = (cx, cy) => cx * 73856093 ^ cy * 19349663;
    for (let i = 0; i < nodes.length; i += 1) {
      const n = nodes[i];
      const key = keyOf(Math.floor((n.x + n.vx) / size), Math.floor((n.y + n.vy) / size));
      const cell = grid.get(key);
      if (cell) cell.push(i); else grid.set(key, [i]);
    }
    for (let i = 0; i < nodes.length; i += 1) {
      const a = nodes[i];
      const ax = a.x + a.vx;
      const ay = a.y + a.vy;
      const cx = Math.floor(ax / size);
      const cy = Math.floor(ay / size);
      for (let gx = cx - 1; gx <= cx + 1; gx += 1) {
        for (let gy = cy - 1; gy <= cy + 1; gy += 1) {
          const cell = grid.get(keyOf(gx, gy));
          if (!cell) continue;
          for (const j of cell) {
            if (j <= i) continue;
            const b = nodes[j];
            const min = a.r + b.r + 2;
            let dx = ax - (b.x + b.vx);
            let dy = ay - (b.y + b.vy);
            let l = dx * dx + dy * dy;
            if (l >= min * min) continue;
            if (l === 0) { dx = jitter(i + j); dy = jitter(i * 3 + j); l = dx * dx + dy * dy; }
            l = Math.sqrt(l);
            const push = ((min - l) / l) * collide;
            dx *= push;
            dy *= push;
            const share = (b.r * b.r) / (a.r * a.r + b.r * b.r);
            a.vx += dx * share;
            a.vy += dy * share;
            b.vx -= dx * (1 - share);
            b.vy -= dy * (1 - share);
          }
        }
      }
    }
  }

  return {
    setGraph,
    tick,
    /** Run synchronously until cool or out of budget. Returns ticks run. */
    run(maxTicks = 300, budgetMs = Infinity) {
      const start = typeof performance === "undefined" ? Date.now() : performance.now();
      const clock = () => (typeof performance === "undefined" ? Date.now() : performance.now());
      let ticks = 0;
      while (alpha >= alphaMin && ticks < maxTicks && clock() - start < budgetMs) { tick(); ticks += 1; }
      return ticks;
    },
    reheat(value = 0.3) { alpha = Math.max(alpha, value); },
    get alpha() { return alpha; },
    get hot() { return alpha >= alphaMin; },
    get nodes() { return nodes; },
  };
}

/** Deterministic tiny offset, used where two points coincide. */
function jitter(seed) {
  const x = Math.sin(seed * 12.9898 + 78.233) * 43758.5453;
  return ((x - Math.floor(x)) - 0.5) * 1e-3;
}

/* Barnes-Hut ------------------------------------------------------------- */

function buildQuadtree(nodes) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const n of nodes) {
    if (n.x < x0) x0 = n.x;
    if (n.y < y0) y0 = n.y;
    if (n.x > x1) x1 = n.x;
    if (n.y > y1) y1 = n.y;
  }
  const size = Math.max(x1 - x0, y1 - y0, 1) * 1.0001;
  const root = quad(x0, y0, size);
  for (let i = 0; i < nodes.length; i += 1) insert(root, nodes, i, 0);
  accumulate(root, nodes);
  return root;
}

function quad(x, y, size) {
  return { x, y, size, children: null, points: null, cx: 0, cy: 0, strength: 0 };
}

function insert(q, nodes, i, depth) {
  if (!q.children) {
    if (!q.points) { q.points = [i]; return; }
    if (depth >= 24) { q.points.push(i); return; }
    const held = q.points;
    q.points = null;
    q.children = [null, null, null, null];
    for (const j of held) insertChild(q, nodes, j, depth);
  }
  insertChild(q, nodes, i, depth);
}

function insertChild(q, nodes, i, depth) {
  const half = q.size / 2;
  const right = nodes[i].x >= q.x + half ? 1 : 0;
  const bottom = nodes[i].y >= q.y + half ? 1 : 0;
  const index = bottom * 2 + right;
  q.children[index] ??= quad(q.x + right * half, q.y + bottom * half, half);
  insert(q.children[index], nodes, i, depth + 1);
}

function accumulate(q, nodes) {
  let strength = 0, weight = 0, cx = 0, cy = 0;
  if (q.points) {
    for (const i of q.points) {
      const c = nodes[i].charge;
      const w = Math.abs(c);
      strength += c;
      weight += w;
      cx += nodes[i].x * w;
      cy += nodes[i].y * w;
    }
  } else {
    for (const child of q.children) {
      if (!child) continue;
      accumulate(child, nodes);
      const w = Math.abs(child.strength);
      strength += child.strength;
      weight += w;
      cx += child.cx * w;
      cy += child.cy * w;
    }
  }
  q.strength = strength;
  q.cx = weight ? cx / weight : q.x + q.size / 2;
  q.cy = weight ? cy / weight : q.y + q.size / 2;
}

function applyCharge(root, nodes, index, alpha) {
  const node = nodes[index];
  const stack = [root];
  while (stack.length) {
    const q = stack.pop();
    if (!q.strength) continue;
    if (q.children) {
      const dx = q.cx - node.x;
      const dy = q.cy - node.y;
      let l = dx * dx + dy * dy;
      if ((q.size * q.size) / THETA2 < l) {
        // Far enough: the whole cell acts as one body at its centroid.
        if (l < DISTANCE_MAX2) {
          if (l < DISTANCE_MIN2) l = Math.sqrt(DISTANCE_MIN2 * l);
          node.vx += (dx * q.strength * alpha) / l;
          node.vy += (dy * q.strength * alpha) / l;
        }
      } else {
        for (const child of q.children) if (child) stack.push(child);
      }
      continue;
    }
    for (const j of q.points) {
      if (j === index) continue;
      const other = nodes[j];
      let px = other.x - node.x;
      let py = other.y - node.y;
      if (px === 0 && py === 0) { px = jitter(index + j); py = jitter(index * 7 + j); }
      let d = px * px + py * py;
      if (d >= DISTANCE_MAX2) continue;
      if (d < DISTANCE_MIN2) d = Math.sqrt(DISTANCE_MIN2 * d);
      node.vx += (px * other.charge * alpha) / d;
      node.vy += (py * other.charge * alpha) / d;
    }
  }
}
