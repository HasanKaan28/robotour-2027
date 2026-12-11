// sim/race/util.js - small pure helpers for the race module: seeded RNG, graph routing, polylines.
// No DOM, no THREE. Units: mm unless a name says otherwise.

/**
 * Seeded stream k for an arbitrary base seed, with the same hash as the core's ctx.rng(k)
 * (sim3d.html rngStream), so rngFor(ctx.seed, k) yields exactly ctx.rng(k). The race needs its
 * own copy because batch runs change the seed inside one page.
 */
export function rngFor(seed, k) {
  let a = ((seed >>> 0) + (k | 0)) >>> 0;
  a = Math.imul(a ^ (a >>> 16), 0x45d9f3b) >>> 0; a = Math.imul(a ^ (a >>> 16), 0x45d9f3b) >>> 0; a = (a ^ (a >>> 16)) >>> 0;
  return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
export function gaussOf(r) { let u = 0; while (u === 0) u = r(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * r()); }
export const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
export const wrapPi = (a) => { while (a > Math.PI) a -= 2 * Math.PI; while (a < -Math.PI) a += 2 * Math.PI; return a; };
/** Heading psi (0 = +y north, CCW +) of a direction vector. */
export const psiOf = (dx, dy) => Math.atan2(-dx, dy);

/** Read a rules/realism fact or parameter: obj.value when present, else the object itself, else d. */
export function V(o, d) {
  if (o === undefined || o === null) return d;
  if (typeof o === 'object' && !Array.isArray(o) && 'value' in o) return o.value === undefined || o.value === null ? d : o.value;
  return o;
}

/** Polyline with cumulative arc length (mm). pts: [[x, y], ...]. */
export function makePolyline(pts) {
  const n = pts.length, xs = new Float64Array(n), ys = new Float64Array(n), cum = new Float64Array(n);
  for (let i = 0; i < n; i++) { xs[i] = pts[i][0]; ys[i] = pts[i][1]; if (i) cum[i] = cum[i - 1] + Math.hypot(xs[i] - xs[i - 1], ys[i] - ys[i - 1]); }
  return { n, xs, ys, cum, len: n ? cum[n - 1] : 0, seg: 0 };
}
/**
 * Point at arc length s on a polyline, with the unit tangent. `hint` speeds up monotone walks
 * (pass and store pl.seg). out = {x, y, tx, ty, seg}.
 */
export function pointAt(pl, s, out) {
  const n = pl.n; out = out || {};
  if (n < 2) { out.x = n ? pl.xs[0] : 0; out.y = n ? pl.ys[0] : 0; out.tx = 0; out.ty = 1; out.seg = 0; return out; }
  s = clamp(s, 0, pl.len);
  let i = clamp(out.seg | 0, 0, n - 2);
  while (i < n - 2 && pl.cum[i + 1] < s) i++;
  while (i > 0 && pl.cum[i] > s) i--;
  const L = pl.cum[i + 1] - pl.cum[i] || 1, f = (s - pl.cum[i]) / L;
  const dx = pl.xs[i + 1] - pl.xs[i], dy = pl.ys[i + 1] - pl.ys[i], dl = Math.hypot(dx, dy) || 1;
  out.x = pl.xs[i] + dx * f; out.y = pl.ys[i] + dy * f; out.tx = dx / dl; out.ty = dy / dl; out.seg = i;
  return out;
}
/** Closest arc length on a polyline to (x, y), searching segments [i0, i1). */
export function project(pl, x, y, i0 = 0, i1 = pl.n - 1) {
  let best = Infinity, bs = 0;
  for (let i = Math.max(0, i0); i < Math.min(pl.n - 1, i1); i++) {
    const ax = pl.xs[i], ay = pl.ys[i], dx = pl.xs[i + 1] - ax, dy = pl.ys[i + 1] - ay, L2 = dx * dx + dy * dy || 1;
    const f = clamp(((x - ax) * dx + (y - ay) * dy) / L2, 0, 1), px = ax + dx * f, py = ay + dy * f, d = (px - x) ** 2 + (py - y) ** 2;
    if (d < best) { best = d; bs = pl.cum[i] + f * Math.sqrt(L2); }
  }
  return { s: bs, d: Math.sqrt(best) };
}

/**
 * Graph wrapper over course.graph (contract 4.1): nodes [{id, x, y}], edges [{id, a, b, len_mm, pts, in_area}],
 * adj Map(nodeId -> [edgeIdx]). Builds missing pieces defensively (adj from edges, len from pts).
 */
export function wrapGraph(g) {
  if (!g || !Array.isArray(g.nodes) || !Array.isArray(g.edges) || !g.nodes.length) return null;
  const nodes = new Map(g.nodes.map((n) => [n.id, n]));
  const edges = g.edges.map((e) => {
    const pts = Array.isArray(e.pts) && e.pts.length >= 2 ? e.pts : [[nodes.get(e.a)?.x || 0, nodes.get(e.a)?.y || 0], [nodes.get(e.b)?.x || 0, nodes.get(e.b)?.y || 0]];
    const pl = makePolyline(pts);
    return { id: e.id, a: e.a, b: e.b, len: +e.len_mm > 0 ? +e.len_mm : pl.len, in_area: e.in_area !== false, way: e.way, pl, pts };
  });
  let adj = g.adj instanceof Map ? g.adj : null;
  if (!adj) { adj = new Map(); edges.forEach((e, i) => { for (const k of [e.a, e.b]) { if (!adj.has(k)) adj.set(k, []); adj.get(k).push(i); } }); }
  return { nodes, edges, adj };
}
/** Nearest node to (x, y); inAreaOnly limits to nodes touching an in-area edge. */
export function nearestNode(G, x, y, inAreaOnly = true) {
  let best = null, bd = Infinity;
  for (const n of G.nodes.values()) {
    if (inAreaOnly) { const L = G.adj.get(n.id) || []; if (!L.some((i) => G.edges[i].in_area)) continue; }
    const d = Math.hypot(n.x - x, n.y - y); if (d < bd) { bd = d; best = n; }
  }
  return best;
}
/**
 * Dijkstra between node ids over edges (in-area only by default; `blocked` = Set of edge indices).
 * Returns { nodes: [ids], edges: [idx], pts: [[x, y]...] (oriented), len } or null.
 */
export function route(G, fromId, toId, { inAreaOnly = true, blocked = null } = {}) {
  if (!G || !G.nodes.has(fromId) || !G.nodes.has(toId)) return null;
  const dist = new Map([[fromId, 0]]), prev = new Map(), done = new Set(), Q = [[0, fromId]];
  while (Q.length) {
    let bi = 0; for (let i = 1; i < Q.length; i++) if (Q[i][0] < Q[bi][0]) bi = i;
    const [d, u] = Q.splice(bi, 1)[0];
    if (done.has(u)) continue; done.add(u);
    if (u === toId) break;
    for (const ei of G.adj.get(u) || []) {
      const e = G.edges[ei]; if ((inAreaOnly && !e.in_area) || (blocked && blocked.has(ei))) continue;
      const v = e.a === u ? e.b : e.a, nd = d + e.len;
      if (nd < (dist.has(v) ? dist.get(v) : Infinity)) { dist.set(v, nd); prev.set(v, [u, ei]); Q.push([nd, v]); }
    }
  }
  if (!dist.has(toId)) return null;
  const nodes = [toId], edges = []; let c = toId;
  while (c !== fromId) { const [p, ei] = prev.get(c); edges.push(ei); nodes.push(p); c = p; }
  nodes.reverse(); edges.reverse();
  const pts = [];
  edges.forEach((ei, k) => {
    const e = G.edges[ei], fwd = e.a === nodes[k], P = fwd ? e.pts : e.pts.slice().reverse();
    for (let i = pts.length ? 1 : 0; i < P.length; i++) pts.push([P[i][0], P[i][1]]);
  });
  if (!pts.length) { const n = G.nodes.get(fromId); pts.push([n.x, n.y]); }
  return { nodes, edges, pts, len: dist.get(toId) };
}

/** mm:ss for round time; negative values (countdown) as -s. */
export function mmss(t) {
  if (!(t >= 0)) return '-' + Math.ceil(-t || 0) + ' s';
  const m = Math.floor(t / 60), s = Math.floor(t - m * 60);
  return String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0');
}
