// sim/autonomy/geom.js
// Pure geometry for the autonomy stack: no THREE, no DOM, no ctx. Units: metres and radians.
//
// Heading convention (sim/CONTRACT.md §2): ψ = 0 faces +y (north), counter-clockwise positive.
// Forward unit vector = (−sin ψ, cos ψ); left normal = (−cos ψ, −sin ψ); right = (cos ψ, sin ψ).
// We compute signed offsets and tangents ourselves from polyline points, so we never depend on the
// course module's pathQuery() sign or yaw conventions (they are not fixed by the contract).

export const TAU = Math.PI * 2;
export const D2R = Math.PI / 180, R2D = 180 / Math.PI;

/** Wrap an angle to (−π, π]. */
export function wrap(a) {
  a = (a + Math.PI) % TAU;
  if (a < 0) a += TAU;
  return a - Math.PI;
}

/** ψ of the direction (dx, dy). */
export const yawOf = (dx, dy) => Math.atan2(-dx, dy);

/** Signed offset of point p from the directed line through c with heading psi (positive = left of the line). */
export function leftOffset(px, py, cx, cy, psi) {
  return (px - cx) * -Math.cos(psi) + (py - cy) * -Math.sin(psi);
}

/** Uniform 2D grid over line segments with nearest-segment queries (no allocation per query). */
export class SegIndex {
  constructor(cell = 10) {
    this.c = cell;
    this.ax = []; this.ay = []; this.bx = []; this.by = []; this.own = []; this.s0 = [];
    this.cells = new Map();
    this.stamp = 0; this.st = [];
    this.out = { i: -1, d: Infinity, t: 0, cx: 0, cy: 0 };
  }
  key(ix, iy) { return (ix + 32768) * 65536 + (iy + 32768); }
  /** Add segment a-b owned by `owner`; s0 = arc length of a along the owner's polyline. */
  add(ax, ay, bx, by, owner, s0) {
    const i = this.ax.length;
    this.ax.push(ax); this.ay.push(ay); this.bx.push(bx); this.by.push(by); this.own.push(owner); this.s0.push(s0 || 0); this.st.push(0);
    const c = this.c;
    const x0 = Math.floor(Math.min(ax, bx) / c), x1 = Math.floor(Math.max(ax, bx) / c);
    const y0 = Math.floor(Math.min(ay, by) / c), y1 = Math.floor(Math.max(ay, by) / c);
    for (let iy = y0; iy <= y1; iy++) for (let ix = x0; ix <= x1; ix++) {
      const k = this.key(ix, iy); let L = this.cells.get(k);
      if (!L) { L = []; this.cells.set(k, L); }
      L.push(i);
    }
    return i;
  }
  /**
   * Nearest segment to (x, y) within radius r. Returns this.out (shared): { i, d, t, cx, cy } with i = −1 if none.
   * `accept(i)` optionally filters segments.
   */
  nearest(x, y, r, accept) {
    const o = this.out; o.i = -1; o.d = r;
    const c = this.c, st = ++this.stamp;
    const x0 = Math.floor((x - r) / c), x1 = Math.floor((x + r) / c), y0 = Math.floor((y - r) / c), y1 = Math.floor((y + r) / c);
    for (let iy = y0; iy <= y1; iy++) for (let ix = x0; ix <= x1; ix++) {
      const L = this.cells.get(this.key(ix, iy)); if (!L) continue;
      for (let n = 0; n < L.length; n++) {
        const i = L[n]; if (this.st[i] === st) continue; this.st[i] = st;
        if (accept && !accept(i)) continue;
        const ax = this.ax[i], ay = this.ay[i], dx = this.bx[i] - ax, dy = this.by[i] - ay;
        const l2 = dx * dx + dy * dy;
        let t = l2 > 1e-12 ? ((x - ax) * dx + (y - ay) * dy) / l2 : 0;
        t = t < 0 ? 0 : t > 1 ? 1 : t;
        const cx = ax + dx * t, cy = ay + dy * t, d = Math.hypot(x - cx, y - cy);
        if (d < o.d) { o.d = d; o.i = i; o.t = t; o.cx = cx; o.cy = cy; }
      }
    }
    return o;
  }
  segLen(i) { return Math.hypot(this.bx[i] - this.ax[i], this.by[i] - this.ay[i]); }
  segYaw(i) { return yawOf(this.bx[i] - this.ax[i], this.by[i] - this.ay[i]); }
}

/** Default path widths (m) per OSM kind: course2026.json meta.width_defaults_m plus estimates for the rest. */
export const WIDTH_DEFAULT = { footway: 3, path: 1.5, pedestrian: 5, steps: 2, service: 3.5, residential: 5, bridleway: 2.5, cycleway: 2.5, track: 3, living_street: 5 };
export const PATH_KINDS = new Set(Object.keys(WIDTH_DEFAULT));

/**
 * Walkable-path index from course2026.json ways (metres). This is the ground truth the camera model
 * looks at; the OSM map is the world in this simulator. Returns null without data.
 */
export class PathIndex {
  constructor(ways, widthDefaults) {
    const wd = { ...WIDTH_DEFAULT, ...(widthDefaults || {}) };
    this.idx = new SegIndex(8);
    this.ways = [];
    this.byOsm = new Map();
    for (const w of ways || []) {
      if (!w || !PATH_KINDS.has(w.kind) || !Array.isArray(w.pts) || w.pts.length < 2) continue;
      const k = this.ways.length;
      const width = isFinite(w.width_m) && w.width_m > 0 ? +w.width_m : (wd[w.kind] || 3);
      const rec = { uid: w.uid, id: w.id, kind: w.kind, surface: w.surface || null, width, width_src: w.width_src || (isFinite(w.width_m) ? 'tag' : 'default_estimate'), routable: w.routable !== false };
      this.ways.push(rec);
      if (!this.byOsm.has(w.id)) this.byOsm.set(w.id, rec);
      let s = 0;
      for (let i = 0; i + 1 < w.pts.length; i++) {
        const a = w.pts[i], b = w.pts[i + 1];
        this.idx.add(a[0], a[1], b[0], b[1], k, s); s += Math.hypot(b[0] - a[0], b[1] - a[1]);
      }
    }
    this.q = { found: false, d: 0, off: 0, yaw: 0, half: 0, way: null, cx: 0, cy: 0 };
  }
  /**
   * Nearest path to (x, y) within r. Returns a shared record:
   * { found, d (unsigned), off (signed, + = point left of the segment direction), yaw (segment ψ), half, way, cx, cy }.
   */
  query(x, y, r = 15) {
    const q = this.q, o = this.idx.nearest(x, y, r);
    q.found = o.i >= 0;
    if (!q.found) return q;
    const i = o.i, w = this.ways[this.idx.own[i]];
    q.d = o.d; q.cx = o.cx; q.cy = o.cy; q.yaw = this.idx.segYaw(i);
    q.off = leftOffset(x, y, o.cx, o.cy, q.yaw);
    q.half = w.width / 2; q.way = w;
    return q;
  }
}

/**
 * Routing graph built from the course module's graph (contract §4.1: nodes{id,x,y}, edges{a,b,len_mm,pts,in_area,way}).
 * Only in_area edges are kept (legal routing, rules: leaving the polygon ends the attempt).
 * Units of pts are detected (mm in the contract, metres in raw course2026.json).
 */
export class RouteGraph {
  constructor(g, widthOf) {
    this.ok = false;
    if (!g || !Array.isArray(g.nodes) || !Array.isArray(g.edges)) return;
    // unit detection on the first edge with geometry
    let scale = 0.001;
    for (const e of g.edges) {
      if (!e.pts || e.pts.length < 2) continue;
      let L = 0; for (let i = 0; i + 1 < e.pts.length; i++) L += Math.hypot(e.pts[i + 1][0] - e.pts[i][0], e.pts[i + 1][1] - e.pts[i][1]);
      const ref = isFinite(e.len_mm) ? e.len_mm / 1000 : (isFinite(e.len_m) ? e.len_m : null);
      if (ref && L > 0) scale = Math.abs(L / ref - 1) < 0.2 ? 1 : 0.001; else scale = L > 5000 ? 0.001 : 1;
      break;
    }
    // (scale 1 means pts are already metres; 0.001 converts mm -> m)
    const nodeScale = scale;
    this.nid = new Map();
    this.nx = []; this.ny = []; this.nodeId = []; this.adj = []; this.deg = [];
    const addNode = (n) => { const i = this.nx.length; this.nid.set(n.id, i); this.nx.push(n.x * nodeScale); this.ny.push(n.y * nodeScale); this.nodeId.push(n.id); this.adj.push([]); this.deg.push(0); return i; };
    for (const n of g.nodes) addNode(n);
    this.ea = []; this.eb = []; this.elen = []; this.epts = []; this.ecum = []; this.eway = []; this.ehalf = []; this.eid = [];
    this.idx = new SegIndex(15);
    for (const e of g.edges) {
      if (e.in_area === false) continue;
      const a = this.nid.get(e.a), b = this.nid.get(e.b);
      if (a === undefined || b === undefined) continue;
      const pts = (e.pts && e.pts.length >= 2 ? e.pts : [[this.nx[a] / nodeScale, this.ny[a] / nodeScale], [this.nx[b] / nodeScale, this.ny[b] / nodeScale]]).map((p) => [p[0] * scale, p[1] * scale]);
      const k = this.ea.length, cum = [0];
      for (let i = 0; i + 1 < pts.length; i++) {
        this.idx.add(pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1], k, cum[i]);
        cum.push(cum[i] + Math.hypot(pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1]));
      }
      this.ea.push(a); this.eb.push(b); this.elen.push(cum[cum.length - 1]); this.epts.push(pts); this.ecum.push(cum);
      this.eway.push(e.way ?? null); this.eid.push(e.id ?? String(k));
      this.ehalf.push((widthOf ? widthOf(e.way) : 3) / 2);
      this.adj[a].push(k); this.adj[b].push(k); this.deg[a]++; this.deg[b]++;
    }
    this.ok = this.ea.length > 0;
    this.penalty = new Map();   // edge index -> extra cost (m), set by replanning
    this.blocks = [];           // [{ e, s }] blocked points on edges (directional: only a span crossing s pays BLOCK_COST)
  }

  /** Project (x, y) on the nearest legal edge within r: { e, s, cx, cy, d } or null. */
  project(x, y, r = 80) {
    const o = this.idx.nearest(x, y, r);
    if (o.i < 0) return null;
    const i = o.i;
    return { e: this.idx.own[i], s: this.idx.s0[i] + o.t * this.idx.segLen(i), cx: o.cx, cy: o.cy, d: o.d };
  }

  /** Point and tangent ψ at arc length s along edge e (direction a -> b). */
  pointAt(e, s) {
    const pts = this.epts[e], cum = this.ecum[e];
    s = Math.max(0, Math.min(cum[cum.length - 1], s));
    let i = 0; while (i + 2 < cum.length && cum[i + 1] < s) i++;
    const L = cum[i + 1] - cum[i] || 1e-9, t = (s - cum[i]) / L;
    const a = pts[i], b = pts[i + 1];
    return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, yawOf(b[0] - a[0], b[1] - a[1])];
  }

  /** Polyline of edge e between arc lengths s1 and s2 (either direction), as [[x, y], …]. */
  slice(e, s1, s2) {
    const pts = this.epts[e], cum = this.ecum[e], out = [];
    const p1 = this.pointAt(e, s1), p2 = this.pointAt(e, s2);
    out.push([p1[0], p1[1]]);
    if (s2 >= s1) { for (let i = 1; i < pts.length - 1; i++) if (cum[i] > s1 && cum[i] < s2) out.push([pts[i][0], pts[i][1]]); }
    else { for (let i = pts.length - 2; i >= 1; i--) if (cum[i] < s1 && cum[i] > s2) out.push([pts[i][0], pts[i][1]]); }
    out.push([p2[0], p2[1]]);
    return out;
  }

  /**
   * A* from projection S to projection G (both from project()). Edge costs = length + penalty.
   * Returns a Route or null when G is unreachable.
   */
  plan(S, G) {
    const N = this.nx.length, VS = N, VG = N + 1, M = N + 2;
    const g = new Float64Array(M).fill(Infinity), f = new Float64Array(M).fill(Infinity);
    const prevV = new Int32Array(M).fill(-1), prevE = new Int32Array(M).fill(-1), done = new Uint8Array(M);
    const gx = G.cx, gy = G.cy;
    const h = (v) => (v === VG ? 0 : v === VS ? Math.hypot(S.cx - gx, S.cy - gy) : Math.hypot(this.nx[v] - gx, this.ny[v] - gy));
    // cost of travelling along edge e between positions a and b (m from its start)
    const cost = (e, a, b) => {
      let c = Math.abs(b - a) + (this.penalty.get(e) || 0);
      const lo = Math.min(a, b), hi = Math.max(a, b);
      for (const B of this.blocks) if (B.e === e && B.s > lo - 0.5 && B.s < hi + 0.5) c += BLOCK_COST;
      return c;
    };
    g[VS] = 0; f[VS] = h(VS);
    const relax = (u, v, c, e) => { const ng = g[u] + c; if (ng < g[v]) { g[v] = ng; f[v] = ng + h(v); prevV[v] = u; prevE[v] = e; } };
    for (let it = 0; it < M; it++) {
      let u = -1, best = Infinity;
      for (let v = 0; v < M; v++) if (!done[v] && f[v] < best) { best = f[v]; u = v; }
      if (u < 0 || u === VG) break;
      done[u] = 1;
      if (u === VS) {
        relax(VS, this.ea[S.e], cost(S.e, S.s, 0), S.e);
        relax(VS, this.eb[S.e], cost(S.e, S.s, this.elen[S.e]), S.e);
        if (S.e === G.e) relax(VS, VG, cost(S.e, S.s, G.s), S.e);
        continue;
      }
      for (const e of this.adj[u]) {
        const v = this.ea[e] === u ? this.eb[e] : this.ea[e];
        relax(u, v, cost(e, 0, this.elen[e]), e);
      }
      if (u === this.ea[G.e]) relax(u, VG, cost(G.e, 0, G.s), G.e);
      if (u === this.eb[G.e]) relax(u, VG, cost(G.e, this.elen[G.e], G.s), G.e);
    }
    if (!isFinite(g[VG])) return null;
    // reconstruct vertex chain VS -> … -> VG
    const chain = []; for (let v = VG; v >= 0; v = prevV[v]) { chain.push(v); if (v === VS) break; }
    chain.reverse();
    const pts = [], segEdge = [], nodesAt = [];
    const push = (arr, e) => { for (const p of arr) { const L = pts[pts.length - 1]; if (L && Math.hypot(L[0] - p[0], L[1] - p[1]) < 1e-6) continue; pts.push(p); segEdge.push(e); } };
    for (let k = 1; k < chain.length; k++) {
      const u = chain[k - 1], v = chain[k], e = prevE[v];
      let s1, s2;
      if (u === VS) s1 = S.s; else s1 = this.ea[e] === u ? 0 : this.elen[e];
      if (v === VG) s2 = G.s; else s2 = this.ea[e] === v ? 0 : this.elen[e];
      if (u === VS && v !== VG) s2 = this.ea[e] === v ? 0 : this.elen[e];
      push(this.slice(e, s1, s2), e);
      if (v < N) nodesAt.push([pts.length - 1, v]);
    }
    return new Route(pts, segEdge, nodesAt.map(([i, v]) => ({ i, node: this.nodeId[v], deg: this.deg[v] })), (e) => (e >= 0 ? this.ehalf[e] : 1.5), g[VG]);
  }
}

/** A planned polyline with arc lengths, per-segment edge ids and junction marks. */
export class Route {
  /**
   * @param pts [[x,y]…] metres; @param segEdge edge index per point (segment i..i+1 uses segEdge[i+1]);
   * @param nodes [{i, node, deg}] graph nodes passed (point index); @param halfOf(e) -> path half width (m)
   */
  constructor(pts, segEdge, nodes, halfOf, cost) {
    this.pts = pts; this.n = pts.length;
    this.cum = new Float64Array(this.n);
    for (let i = 1; i < this.n; i++) this.cum[i] = this.cum[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
    this.len = this.n ? this.cum[this.n - 1] : 0;
    this.segEdge = segEdge || [];
    this.half = new Float64Array(Math.max(1, this.n));
    for (let i = 0; i + 1 < this.n; i++) this.half[i] = halfOf ? halfOf(this.segEdge[i + 1] ?? -1) : 1.5;
    this.junctions = (nodes || []).filter((q) => q.deg >= 3).map((q) => this.cum[q.i]);
    this.cost = cost ?? this.len;
  }
  static straight(x0, y0, x1, y1) { return new Route([[x0, y0], [x1, y1]], [-1, -1], [], () => 1.5); }

  /** Point, tangent ψ, segment index and half width at arc length s. */
  at(s, out) {
    out = out || {};
    if (this.n < 2) { out.x = this.n ? this.pts[0][0] : 0; out.y = this.n ? this.pts[0][1] : 0; out.yaw = 0; out.i = 0; out.half = 1.5; return out; }
    s = Math.max(0, Math.min(this.len, s));
    let i = 0, hi = this.n - 2;
    while (i < hi) { const m = (i + hi + 1) >> 1; if (this.cum[m] <= s) i = m; else hi = m - 1; }
    const a = this.pts[i], b = this.pts[i + 1], L = this.cum[i + 1] - this.cum[i] || 1e-9, t = (s - this.cum[i]) / L;
    out.x = a[0] + (b[0] - a[0]) * t; out.y = a[1] + (b[1] - a[1]) * t; out.yaw = yawOf(b[0] - a[0], b[1] - a[1]); out.i = i; out.half = this.half[i];
    return out;
  }

  /** Project (x, y) on the route within arc window [s0, s1]: { s, d (unsigned), off (+ left), yaw, i, half }. */
  project(x, y, s0 = 0, s1 = Infinity, out) {
    out = out || {};
    let best = Infinity;
    out.s = 0; out.d = Infinity; out.off = 0; out.yaw = 0; out.i = 0; out.half = 1.5;
    for (let i = 0; i + 1 < this.n; i++) {
      if (this.cum[i + 1] < s0 || this.cum[i] > s1) continue;
      const a = this.pts[i], b = this.pts[i + 1], dx = b[0] - a[0], dy = b[1] - a[1], l2 = dx * dx + dy * dy;
      let t = l2 > 1e-12 ? ((x - a[0]) * dx + (y - a[1]) * dy) / l2 : 0;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const cx = a[0] + dx * t, cy = a[1] + dy * t, d = Math.hypot(x - cx, y - cy);
      if (d < best) {
        best = d; out.d = d; out.s = this.cum[i] + t * Math.sqrt(l2); out.i = i; out.yaw = yawOf(dx, dy);
        out.off = leftOffset(x, y, cx, cy, out.yaw); out.half = this.half[i];
      }
    }
    return out;
  }

  /** Largest heading change (rad) within [s, s + ahead] (for speed limits before bends). */
  maxTurnAhead(s, ahead) {
    let m = 0;
    for (let i = 1; i + 1 < this.n; i++) {
      if (this.cum[i] < s) continue; if (this.cum[i] > s + ahead) break;
      const a = this.pts[i - 1], b = this.pts[i], c = this.pts[i + 1];
      const d = Math.abs(wrap(yawOf(c[0] - b[0], c[1] - b[1]) - yawOf(b[0] - a[0], b[1] - a[1])));
      if (d > m) m = d;
    }
    return m;
  }
}

/** Parse a geo: QR string with the rules2026 qr.parser_regex (copied: race owns rules2026.json). */
/** Extra cost (m) of passing a point where the robot was blocked (closed path, barrier). */
const BLOCK_COST = 2000;

export const QR_RE = /^geo:(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)(?:,(-?\d+(?:\.\d+)?))?(?:[;?].*)?$/;
export function parseQR(s) {
  const m = QR_RE.exec(String(s || '').trim());
  if (!m) return null;
  const lat = +m[1], lon = +m[2];
  if (!(Math.abs(lat) <= 90 && Math.abs(lon) <= 180)) return null;
  return { lat, lon };
}
