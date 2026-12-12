// sim/course/geo.js: pure query layer of the Stromovka 2026 course (no THREE, no DOM).
//
// Everything here works in scene millimetres (x east, y north, z up, origin = the QR "Home"
// node, OSM 252419271), the frame of sim/CONTRACT.md §2. course2026.json is in metres; it is
// multiplied by 1000 once while the model is built.
//
// The model holds:
//   - frame          lat/lon <-> mm with the meta.frame constants (also used by GNSS and QR)
//   - ways           every OSM line feature, classified (drive | steps | rail | barrier | other)
//   - segment grid   nearest-way queries (pathQuery, isOnPath, distToPathEdge) in O(1) cells
//   - area raster    2 m cells of ground cover (grass, wood, water, plaza, playground, building)
//   - canopy raster  4 m cells, realism.json interface_for_sim.course_link fallback rule
//   - graph          organisers' routing graph in mm, adjacency, Dijkstra
//   - trees, props   positions of everything the visual layer draws and the proxies cover
//
// Estimates are marked with est / basis fields; nothing invented is presented as data.
// It runs unchanged in node (used by the offline checks) and in the browser.

export const M_TO_MM = 1000;

/* ------------------------------------------------------------------ small geometry helpers */

// Point in polygon (even-odd). ring: flat Float64Array [x0,y0,x1,y1,...] (not closed).
export function inRing(ring, x, y) {
  let inside = false;
  const n = ring.length / 2;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const xi = ring[2 * i], yi = ring[2 * i + 1], xj = ring[2 * j], yj = ring[2 * j + 1];
    if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

// Squared distance from point to segment, plus the parameter t in [0,1] (written to out[0]).
export function segDist2(px, py, ax, ay, bx, by, out) {
  const dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy;
  let t = L2 > 0 ? ((px - ax) * dx + (py - ay) * dy) / L2 : 0;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  const qx = ax + dx * t - px, qy = ay + dy * t - py;
  if (out) out[0] = t;
  return qx * qx + qy * qy;
}

// Distance from point to the boundary of a ring (mm).
export function ringEdgeDist(ring, x, y) {
  let best = Infinity;
  const n = ring.length / 2;
  for (let i = 0, j = n - 1; i < n; j = i++) best = Math.min(best, segDist2(x, y, ring[2 * j], ring[2 * j + 1], ring[2 * i], ring[2 * i + 1]));
  return Math.sqrt(best);
}

export function ringArea(ring) {
  let a = 0;
  const n = ring.length / 2;
  for (let i = 0, j = n - 1; i < n; j = i++) a += ring[2 * j] * ring[2 * i + 1] - ring[2 * i] * ring[2 * j + 1];
  return a / 2;
}

function ringBBox(ring) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let i = 0; i < ring.length; i += 2) { x0 = Math.min(x0, ring[i]); x1 = Math.max(x1, ring[i]); y0 = Math.min(y0, ring[i + 1]); y1 = Math.max(y1, ring[i + 1]); }
  return [x0, y0, x1, y1];
}

const toRing = (pts) => { const r = new Float64Array(pts.length * 2); pts.forEach((p, i) => { r[2 * i] = p[0] * M_TO_MM; r[2 * i + 1] = p[1] * M_TO_MM; }); return r; };

// Heading in the contract convention: ψ = 0 faces +y (north), counter-clockwise positive.
export const yawOf = (dx, dy) => Math.atan2(-dx, dy);

/* ------------------------------------------------------------------ surfaces and weather */

// Fallback copy of realism.json surfaces.table (crr, mu_dry, mu_wet) for when sim/data/realism.json
// (copied by the autonomy builder) is absent. All mu values there are estimates; crr is literature.
const SURF_FALLBACK = {
  asphalt: [0.012, 0.75, 0.5], sett: [0.025, 0.6, 0.35], paving_stones: [0.017, 0.7, 0.45], compacted: [0.03, 0.55, 0.4],
  fine_gravel: [0.035, 0.5, 0.4], gravel: [0.06, 0.45, 0.4], dirt: [0.05, 0.55, 0.3], grass: [0.1, 0.4, 0.25], concrete: [0.012, 0.75, 0.5],
  paved: [0.017, 0.7, 0.45], ground: [0.05, 0.55, 0.3], metal: [0.012, 0.5, 0.25], wood: [0.012, 0.6, 0.3]
};
// Not in realism.json at all (pure estimates of this module): open water and steps.
const SURF_EXTRA = { water: [0.3, 0.1, 0.1], steps: [0.02, 0.6, 0.35] };
const WET_FALLBACK = { sunny: false, overcast: false, rain: true, low_sun: false };
// URL flag "hava" values (race, CONTRACT §7) -> realism.json weather preset ids
export const HAVA_TO_PRESET = { gunesli: 'sunny', bulutlu: 'overcast', yagmur: 'rain', alcak_gunes: 'low_sun' };

// Builds { table: {kind: {crr, mu_dry, mu_wet}}, surface_default, wetByPreset, src } from realism.json or the fallback.
export function surfaceSpec(realism) {
  const table = {};
  let src = 'fallback (sim/data/realism.json yok)', def = 'sett';
  const wetByPreset = { ...WET_FALLBACK };
  const tab = realism && realism.surfaces && realism.surfaces.table;
  if (tab) {
    src = 'realism.json surfaces.table';
    def = realism.surfaces.surface_default || 'sett';
    for (const k of Object.keys(tab)) {
      const e = tab[k], v = (p) => (p && typeof p === 'object' && 'value' in p ? +p.value : +p);
      if (e && isFinite(v(e.crr)) && isFinite(v(e.mu_dry))) table[k] = { crr: v(e.crr), mu_dry: v(e.mu_dry), mu_wet: isFinite(v(e.mu_wet)) ? v(e.mu_wet) : v(e.mu_dry) };
    }
    const pr = realism.weather && realism.weather.presets;
    if (pr) for (const k of Object.keys(pr)) { const w = pr[k] && pr[k].surface_wet; wetByPreset[k] = !!(w && typeof w === 'object' ? w.value : w); }
  }
  for (const [k, [crr, md, mw]] of Object.entries(SURF_FALLBACK)) if (!table[k]) table[k] = { crr, mu_dry: md, mu_wet: mw };
  for (const [k, [crr, md, mw]] of Object.entries(SURF_EXTRA)) if (!table[k]) table[k] = { crr, mu_dry: md, mu_wet: mw, est: true };
  return { table, surface_default: table[def] ? def : 'sett', wetByPreset, src };
}

/* ------------------------------------------------------------------ way classification */

const DRIVE_KINDS = new Set(['footway', 'path', 'pedestrian', 'cycleway', 'bridleway', 'service', 'residential', 'track', 'living_street', 'unclassified']);
// Width defaults (m) for kinds course2026.json leaves without width (estimates of this module,
// except footway/path/pedestrian/steps which are the dataset's own width_defaults_m).
const WIDTH_EXTRA_M = { service: 3.5, residential: 5.5, bridleway: 2.5, track: 3, cycleway: 2.5, platform: 2.5, tram: 3, rail: 4, living_street: 5, unclassified: 5 };

export function wayClass(kind) {
  if (DRIVE_KINDS.has(kind)) return 'drive';
  if (kind === 'steps') return 'steps';
  if (kind === 'tram' || kind === 'rail') return 'rail';
  if (kind && kind.startsWith('barrier:')) return 'barrier';
  return 'other';
}

// Visual material group of a way (the physics key stays the exact OSM surface string).
export function renderGroup(w) {
  const c = wayClass(w.kind);
  if (c === 'steps') return 'steps';
  if (c === 'rail') return 'rail';
  const s = w.surface;
  if (s === 'asphalt' || s === 'concrete' || s === 'metal') return 'asphalt';
  if (s === 'paving_stones' || s === 'paved') return 'paving';
  if (s === 'compacted' || s === 'fine_gravel' || s === 'gravel') return 'gravel';
  if (s === 'dirt' || s === 'ground' || s === 'wood' || s === 'grass') return 'dirt';
  return 'sett';   // sett, and null/unknown (realism lookup rule: surface_default = sett)
}

/* ------------------------------------------------------------------ area raster codes */

export const AREA = { grass: 0, wood: 1, playground: 2, plaza: 3, water: 4, building: 5 };
export const AREA_NAME = ['grass', 'wood', 'playground', 'plaza', 'water', 'building'];
export const CANOPY = ['open', 'stromovka', 'avenue', 'dense'];

/* ------------------------------------------------------------------ the model */

// data: parsed course2026.json; opt: { realism?, rng?: () => [0,1), weather?: preset id, treeScale? }
export function buildModel(data, opt) {
  opt = opt || {};
  const M = { data, est: {} };
  const F = data.meta.frame, lat0 = F.origin.lat, lon0 = F.origin.lon, mLat = F.m_per_deg_lat, mLon = F.m_per_deg_lon;

  /* ---- frame (CONTRACT §2: only these constants convert lat/lon) ---- */
  M.frame = {
    origin: { lat: lat0, lon: lon0, osm_node: F.origin.osm_node },
    m_per_deg_lat: mLat, m_per_deg_lon: mLon,
    toLatLon: (x, y) => [lat0 + y / M_TO_MM / mLat, lon0 + x / M_TO_MM / mLon],
    fromLatLon: (lat, lon) => [(lon - lon0) * mLon * M_TO_MM, (lat - lat0) * mLat * M_TO_MM],
    // geo:lat,lon (ZXing geo URI, 2026 QR content) -> { lat, lon, x, y } | null. Race owns the
    // official rules2026 parser_regex; this one is a tolerant helper for the course's own boards.
    parseQR(s) {
      const m = /^\s*geo:\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)/i.exec(String(s || ''));
      if (!m) return null;
      const lat = +m[1], lon = +m[2], [x, y] = M.frame.fromLatLon(lat, lon);
      return { lat, lon, x, y };
    }
  };

  /* ---- zones ---- */
  const zone = (z) => ({
    x: z.x * M_TO_MM, y: z.y * M_TO_MM, lat: z.lat, lon: z.lon, qr: z.qr, osm: z.osm_ref, node: z.graph_node,
    radius_mm: (z.radius_m || 10) * M_TO_MM, status: z.status, inside_polygon: z.inside_polygon, dist_to_polygon_edge_mm: z.dist_to_polygon_edge_m * M_TO_MM, note: z.note || null
  });
  const st = data.start;
  M.home = { x: st.x * M_TO_MM, y: st.y * M_TO_MM, lat: st.lat, lon: st.lon, qr: st.qr, osm: st.osm_ref, node: st.graph_node, status: st.status };
  const rid = (r) => (r === 'preround' ? '0' : String(r));
  M.rounds = data.loading.map((L) => {
    const U = data.unloading.find((u) => u.round === L.round);
    return { id: rid(L.round), label: L.round === 'preround' ? 'Ön tur' : 'Tur ' + L.round, loading: zone(L), unloading: U ? zone(U) : null };
  }).sort((a, b) => a.id.localeCompare(b.id));
  M.roundById = (id) => M.rounds.find((r) => r.id === String(id)) || null;

  /* ---- polygon and service area ---- */
  M.polyRing = toRing(data.polygon.pts);
  M.polygon = data.polygon.pts.map((p) => [p[0] * M_TO_MM, p[1] * M_TO_MM]);
  M.polyBox = ringBBox(M.polyRing);
  M.svcRing = toRing(data.service_area.poly);
  M.serviceArea = data.service_area.poly.map((p) => [p[0] * M_TO_MM, p[1] * M_TO_MM]);
  const svcBox = ringBBox(M.svcRing);
  M.insidePolygon = (x, y) => x >= M.polyBox[0] && x <= M.polyBox[2] && y >= M.polyBox[1] && y <= M.polyBox[3] && inRing(M.polyRing, x, y);
  M.distToPolygonEdge = (x, y) => ringEdgeDist(M.polyRing, x, y);
  M.inServiceArea = (x, y) => x >= svcBox[0] && x <= svcBox[2] && y >= svcBox[1] && y <= svcBox[3] && inRing(M.svcRing, x, y);

  /* ---- data bounding box (all ways and areas) ---- */
  let bx0 = Infinity, by0 = Infinity, bx1 = -Infinity, by1 = -Infinity;
  const grow = (p) => { bx0 = Math.min(bx0, p[0]); bx1 = Math.max(bx1, p[0]); by0 = Math.min(by0, p[1]); by1 = Math.max(by1, p[1]); };
  data.ways.forEach((w) => w.pts.forEach(grow)); data.areas.forEach((a) => a.poly.forEach(grow));
  M.bbox = [bx0 * M_TO_MM, by0 * M_TO_MM, bx1 * M_TO_MM, by1 * M_TO_MM];   // mm
  const inData = (x, y) => x >= M.bbox[0] - 50000 && x <= M.bbox[2] + 50000 && y >= M.bbox[1] - 50000 && y <= M.bbox[3] + 50000;
  M.inData = inData;

  /* ---- areas (exact rings for water and plaza; raster for the rest) ---- */
  M.areas = data.areas.map((a, i) => {
    const outer = toRing(a.poly), holes = (a.holes || []).map(toRing);
    return { i, uid: a.uid, kind: a.kind, name: a.name || '', src: a.src, outer, holes, box: ringBBox(outer), area_m2: Math.abs(ringArea(outer)) / 1e6 };
  });
  const inArea = (a, x, y) => x >= a.box[0] && x <= a.box[2] && y >= a.box[1] && y <= a.box[3] && inRing(a.outer, x, y) && !a.holes.some((h) => inRing(h, x, y));
  const waters = M.areas.filter((a) => a.kind === 'water'), plazas = M.areas.filter((a) => a.kind === 'plaza');
  M.inWater = (x, y) => { for (const a of waters) if (inArea(a, x, y)) return a; return null; };
  M.inPlaza = (x, y) => { for (const a of plazas) if (inArea(a, x, y)) return a; return null; };

  // 2 m ground-cover raster, filled by scanlines; later kinds overwrite earlier ones.
  const RC = 2000, rx0 = M.bbox[0] - 20000, ry0 = M.bbox[1] - 20000;
  const rnx = Math.ceil((M.bbox[2] + 20000 - rx0) / RC), rny = Math.ceil((M.bbox[3] + 20000 - ry0) / RC);
  const rast = new Uint8Array(rnx * rny);
  const fillArea = (a, code) => {
    const rings = [a.outer, ...a.holes];
    const j0 = Math.max(0, Math.floor((a.box[1] - ry0) / RC)), j1 = Math.min(rny - 1, Math.floor((a.box[3] - ry0) / RC));
    const xs = [];
    for (let j = j0; j <= j1; j++) {
      const y = ry0 + (j + 0.5) * RC; xs.length = 0;
      for (const r of rings) {
        const n = r.length / 2;
        for (let i = 0, k = n - 1; i < n; k = i++) {
          const yi = r[2 * i + 1], yk = r[2 * k + 1];
          if ((yi > y) !== (yk > y)) xs.push(r[2 * i] + (y - yi) * (r[2 * k] - r[2 * i]) / (yk - yi));
        }
      }
      xs.sort((p, q) => p - q);
      for (let q = 0; q + 1 < xs.length; q += 2) {
        const i0 = Math.max(0, Math.ceil((xs[q] - rx0) / RC - 0.5)), i1 = Math.min(rnx - 1, Math.floor((xs[q + 1] - rx0) / RC - 0.5));
        for (let i = i0; i <= i1; i++) rast[j * rnx + i] = code;
      }
    }
  };
  for (const kind of ['wood', 'playground', 'plaza', 'water', 'building']) for (const a of M.areas) if (a.kind === kind) fillArea(a, AREA[kind]);
  M.raster = { x0: rx0, y0: ry0, cell: RC, nx: rnx, ny: rny, data: rast };
  M.areaCodeAt = (x, y) => {
    const i = Math.floor((x - rx0) / RC), j = Math.floor((y - ry0) / RC);
    return i < 0 || j < 0 || i >= rnx || j >= rny ? 0 : rast[j * rnx + i];
  };

  /* ---- ways ---- */
  const wdef = data.meta.width_defaults_m || {};
  const areaUids = new Set(data.areas.map((a) => a.uid));
  M.ways = data.ways.map((w, i) => {
    // a closed way that is also listed as an area (the planetarium plaza w956523901) is an area
    // outline, not a path: the plaza polygon covers it (class 'outline', never a corridor)
    const p = w.pts, closed = p.length > 3 && p[0][0] === p[p.length - 1][0] && p[0][1] === p[p.length - 1][1];
    const cls = closed && areaUids.has('a' + w.uid) ? 'outline' : wayClass(w.kind);
    let width = w.width_m, width_src = w.width_src;
    if (!(width > 0)) { width = wdef[w.kind] || WIDTH_EXTRA_M[w.kind] || (cls === 'barrier' ? 0.5 : 2); width_src = 'module_estimate'; }
    const pts = toRing(w.pts);
    const info = Object.freeze({
      uid: w.uid, id: w.id, kind: w.kind, surface: w.surface, width_m: width, width_src, src: w.src, routable: !!w.routable,
      cls, group: renderGroup(w)
    });
    return { i, uid: w.uid, id: w.id, kind: w.kind, surface: w.surface, cls, hw: width * M_TO_MM / 2, width_m: width, width_src, src: w.src, routable: !!w.routable, pts, info, frac_inside_polygon: w.frac_inside_polygon };
  });

  /* ---- segment grid (nearest way); 8 m cells; each segment listed in the cells its bbox covers ---- */
  const SC = 8000, gx0 = rx0, gy0 = ry0, gnx = Math.ceil((M.bbox[2] + 20000 - gx0) / SC), gny = Math.ceil((M.bbox[3] + 20000 - gy0) / SC);
  const segList = [];
  for (const w of M.ways) { if (w.cls === 'barrier') continue; for (let k = 0; k + 3 < w.pts.length; k += 2) segList.push([w.pts[k], w.pts[k + 1], w.pts[k + 2], w.pts[k + 3], w.i]); }
  const NS = segList.length;
  const SAX = new Float64Array(NS), SAY = new Float64Array(NS), SBX = new Float64Array(NS), SBY = new Float64Array(NS), SW = new Int32Array(NS);
  segList.forEach((s, k) => { SAX[k] = s[0]; SAY[k] = s[1]; SBX[k] = s[2]; SBY[k] = s[3]; SW[k] = s[4]; });
  const cellLists = Array.from({ length: gnx * gny }, () => []);
  const gci = (v, o, n) => Math.min(n - 1, Math.max(0, Math.floor((v - o) / SC)));
  for (let k = 0; k < NS; k++) {
    for (let j = gci(Math.min(SAY[k], SBY[k]), gy0, gny); j <= gci(Math.max(SAY[k], SBY[k]), gy0, gny); j++)
      for (let i = gci(Math.min(SAX[k], SBX[k]), gx0, gnx); i <= gci(Math.max(SAX[k], SBX[k]), gx0, gnx); i++) cellLists[j * gnx + i].push(k);
  }
  // CSR layout for cache-friendly scans
  const cellStart = new Int32Array(gnx * gny + 1); let tot = 0;
  for (let c = 0; c < gnx * gny; c++) { cellStart[c] = tot; tot += cellLists[c].length; }
  cellStart[gnx * gny] = tot;
  const cellSegs = new Int32Array(tot); { let q = 0; for (const L of cellLists) for (const k of L) cellSegs[q++] = k; }
  const segStamp = new Uint32Array(NS); let stamp = 0;
  const T1 = [0];
  M.segGrid = { cell: SC, nx: gnx, ny: gny, segments: NS };

  // Nearest segment of ways passing filter(way) -> index k (or -1); writes squared distance and t into res.
  const near = (x, y, filter, maxR, res) => {
    stamp = (stamp + 1) >>> 0 || 1;
    const ci = Math.floor((x - gx0) / SC), cj = Math.floor((y - gy0) / SC);
    let best = Infinity, bk = -1, bt = 0;
    const rMax = Math.ceil(maxR / SC);
    for (let r = 0; r <= rMax; r++) {
      for (let j = cj - r; j <= cj + r; j++) {
        if (j < 0 || j >= gny) continue;
        const ring = j === cj - r || j === cj + r;
        for (let i = ci - r; i <= ci + r; i += ring ? 1 : 2 * r || 1) {
          if (i < 0 || i >= gnx) continue;
          const c = j * gnx + i;
          for (let q = cellStart[c], e = cellStart[c + 1]; q < e; q++) {
            const k = cellSegs[q];
            if (segStamp[k] === stamp) continue; segStamp[k] = stamp;
            if (filter && !filter(M.ways[SW[k]])) continue;
            const d2 = segDist2(x, y, SAX[k], SAY[k], SBX[k], SBY[k], T1);
            if (d2 < best) { best = d2; bk = k; bt = T1[0]; }
          }
        }
      }
      // every unvisited cell is farther than r*SC from the query cell border
      if (bk >= 0 && Math.sqrt(best) <= r * SC) break;
    }
    res.d2 = best; res.k = bk; res.t = bt;
    return bk;
  };
  const RES = { d2: 0, k: -1, t: 0 };
  const isDrive = (w) => w.cls === 'drive';
  M.nearestWayAny = (x, y, maxR) => (near(x, y, null, maxR || 30000, RES) >= 0 ? { way: M.ways[SW[RES.k]], dist_mm: Math.sqrt(RES.d2) } : null);

  /* ---- graph (mm), adjacency, way -> edges ---- */
  const G = data.graph;
  const nodes = G.nodes.map((n) => ({ id: n.id, x: n.x * M_TO_MM, y: n.y * M_TO_MM, osm: n.osm, src: n.src }));
  const nodeIx = new Map(nodes.map((n, i) => [n.id, i]));
  const edges = G.edges.map((e, i) => ({ i, id: e.id, a: e.a, b: e.b, len_mm: e.len_m * M_TO_MM, way: e.way, in_area: !!e.in_area, outside_m: e.outside_m, pts: e.pts.map((p) => [p[0] * M_TO_MM, p[1] * M_TO_MM]) }));
  const adj = new Map(nodes.map((n) => [n.id, []]));
  edges.forEach((e) => { adj.get(e.a).push(e.i); adj.get(e.b).push(e.i); });
  const edgesByWay = new Map();
  edges.forEach((e) => { if (!edgesByWay.has(e.way)) edgesByWay.set(e.way, []); edgesByWay.get(e.way).push(e); });
  M.graph = { nodes, edges, adj, rule: G.rule, nodeById: (id) => nodes[nodeIx.get(id)] || null };
  const nodeInArea = nodes.map((n) => adj.get(n.id).some((ei) => edges[ei].in_area));
  M.nearestNode = (x, y, o) => {
    const inAreaOnly = !o || o.inAreaOnly !== false;
    let best = Infinity, bn = null;
    nodes.forEach((n, i) => { if (inAreaOnly && !nodeInArea[i]) return; const d = (n.x - x) ** 2 + (n.y - y) ** 2; if (d < best) { best = d; bn = n; } });
    return bn;
  };
  // Dijkstra on the organisers' graph. Returns { len_mm, nodes: [ids], edges: [edge index] } | null.
  M.route = (aId, bId, o) => {
    const inAreaOnly = !o || o.inAreaOnly !== false, blocked = (o && o.blocked) || null;   // blocked: Set of edge ids
    const ia = nodeIx.get(aId), ib = nodeIx.get(bId);
    if (ia === undefined || ib === undefined) return null;
    const N = nodes.length, dist = new Float64Array(N).fill(Infinity), prevE = new Int32Array(N).fill(-1), done = new Uint8Array(N);
    dist[ia] = 0;
    for (;;) {
      let u = -1, du = Infinity;
      for (let i = 0; i < N; i++) if (!done[i] && dist[i] < du) { du = dist[i]; u = i; }
      if (u < 0 || u === ib) break;
      done[u] = 1;
      for (const ei of adj.get(nodes[u].id)) {
        const e = edges[ei];
        if ((inAreaOnly && !e.in_area) || (blocked && blocked.has(e.id))) continue;
        const v = nodeIx.get(e.a === nodes[u].id ? e.b : e.a);
        if (du + e.len_mm < dist[v]) { dist[v] = du + e.len_mm; prevE[v] = ei; }
      }
    }
    if (!isFinite(dist[ib])) return null;
    const out = [], eo = [];
    for (let v = ib; v !== ia;) { const e = edges[prevE[v]]; eo.push(e.i); out.push(nodes[v].id); v = nodeIx.get(e.a === nodes[v].id ? e.b : e.a); }
    out.push(aId);
    return { len_mm: dist[ib], nodes: out.reverse(), edges: eo.reverse() };
  };
  // Polyline (mm) of a route, oriented from its first to its last node.
  M.routePolyline = (r) => {
    const pts = [];
    r.edges.forEach((ei, k) => {
      const e = edges[ei], fwd = e.a === r.nodes[k];
      const seq = fwd ? e.pts : e.pts.slice().reverse();
      seq.forEach((p, q) => { if (pts.length && q === 0) return; pts.push(p); });
    });
    return pts;
  };

  /* ---- per-way derived classes: verge and traffic kind (realism course_link fallbacks) ---- */
  for (const w of M.ways) {
    let plazaN = 0, n = 0;
    for (let k = 0; k < w.pts.length; k += 2) { n++; if (M.inPlaza(w.pts[k], w.pts[k + 1])) plazaN++; }
    w.verge = w.kind === 'pedestrian' || plazaN * 2 > n ? 'paved' : 'grass';
    w.traffic = w.kind === 'pedestrian' || plazaN * 2 > n ? 'near_restaurant_or_planetarium'
      : (w.kind === 'footway' && (w.width_m >= 4 || w.surface === 'asphalt')) || w.kind === 'service' || w.kind === 'residential' ? 'main_avenue' : 'side_path';
  }

  /* ---- surfaces (weather-dependent shared result objects; no allocation per query) ---- */
  const SPEC = surfaceSpec(opt.realism);
  M.surfaceSpec = SPEC;
  let SOBJ = null;
  M.weather = opt.weather && SPEC.wetByPreset[opt.weather] !== undefined ? opt.weather : 'sunny';
  const mk = (osm, kind, onPath, verge) => {
    const e = SPEC.table[kind] || SPEC.table[SPEC.surface_default];
    const wet = !!SPEC.wetByPreset[M.weather];
    return Object.freeze({ kind, osm_surface: osm, mu: wet ? e.mu_wet : e.mu_dry, crr: e.crr, onPath, verge, wet, est: true });
  };
  const buildSurfaces = () => {
    const tableKey = (s) => (s && SPEC.table[s] ? s : SPEC.surface_default);
    SOBJ = {
      way: M.ways.map((w) => (w.cls === 'steps' ? mk(w.surface, 'steps', false, w.verge) : mk(w.surface, tableKey(w.surface), w.cls === 'drive', w.verge))),
      plaza: mk(null, 'paving_stones', true, 'paved'),        // plaza areas carry no surface tag: paving estimate
      area: [mk(null, 'grass', false, 'grass'), mk(null, 'ground', false, 'leaf_litter'), mk(null, 'fine_gravel', false, 'grass'),
        mk(null, 'paving_stones', true, 'paved'), mk(null, 'water', false, 'none'), mk(null, 'concrete', false, 'none')]
    };
  };
  buildSurfaces();
  M.setWeather = (id) => { if (SPEC.wetByPreset[id] === undefined) return false; M.weather = id; buildSurfaces(); return true; };

  /* ---- path queries ---- */
  // pathQuery(x, y, out?) -> {
  //   onPath        inside the half-width of a drivable way (any source) or inside a plaza area
  //   onMapPath     inside the half-width of a routable way of the organisers' 2026 map
  //   plaza         true when only a plaza area makes it onPath
  //   dist_mm       distance to the nearest drivable way's centreline
  //   halfWidth_mm  that way's half width (mostly estimated widths, see way.width_src)
  //   edge_mm       halfWidth_mm - dist_mm: > 0 inside the path, < 0 outside (distance to the edge)
  //   lat_mm        signed lateral offset, + = left of the way direction (first -> last OSM vertex)
  //   tangentYaw    way direction as ψ (0 = north, CCW +); paths are two-way: add π for the reverse
  //   way           frozen info { uid, id, kind, surface, width_m, width_src, src, routable, cls, group }
  //   edgeId        id of the nearest graph edge of that way (routable ways only), else null
  //   cx, cy        closest centreline point (mm)
  // } | null outside the data box. A fresh object unless out is given.
  M.pathQuery = (x, y, out) => {
    if (!inData(x, y)) return null;
    const o = out || {};
    const k = near(x, y, isDrive, 60000, RES);
    const pl = M.inPlaza(x, y);
    if (k < 0) {
      Object.assign(o, { onPath: !!pl, onMapPath: false, plaza: !!pl, dist_mm: Infinity, halfWidth_mm: 0, edge_mm: -Infinity, lat_mm: 0, tangentYaw: 0, way: null, edgeId: null, cx: x, cy: y });
      return o;
    }
    const w = M.ways[SW[k]], d = Math.sqrt(RES.d2);
    const ax = SAX[k], ay = SAY[k], dx = SBX[k] - ax, dy = SBY[k] - ay, L = Math.hypot(dx, dy) || 1;
    const cx = ax + dx * RES.t, cy = ay + dy * RES.t;
    const lat = ((x - cx) * -dy + (y - cy) * dx) / L;   // left normal of (dx, dy) is (-dy, dx)
    const onWay = d <= w.hw;
    let edgeId = null;
    if (w.routable) {
      const es = edgesByWay.get(w.id);
      if (es && es.length === 1) edgeId = es[0].id;
      else if (es) {
        let eb = Infinity;
        for (const e of es) for (let q = 0; q + 1 < e.pts.length; q++) {
          const d2 = segDist2(x, y, e.pts[q][0], e.pts[q][1], e.pts[q + 1][0], e.pts[q + 1][1]);
          if (d2 < eb) { eb = d2; edgeId = e.id; }
        }
      }
    }
    o.onPath = onWay || !!pl; o.onMapPath = onWay && w.routable && w.src === 'organisers_map'; o.plaza = !onWay && !!pl;
    o.dist_mm = d; o.halfWidth_mm = w.hw; o.edge_mm = w.hw - d; o.lat_mm = lat; o.tangentYaw = yawOf(dx, dy);
    o.way = w.info; o.edgeId = edgeId; o.cx = cx; o.cy = cy;
    return o;
  };
  const PQ = {};
  M.isOnPath = (x, y) => { const q = M.pathQuery(x, y, PQ); return !!(q && q.onPath); };
  // Distance to the nearest drivable path edge: > 0 inside the path, < 0 outside (mm). Plazas count as inside.
  M.distToPathEdge = (x, y) => { const q = M.pathQuery(x, y, PQ); if (!q) return -Infinity; return q.plaza ? Math.max(q.edge_mm, 0) : q.edge_mm; };

  const wayIx = new Map(M.ways.map((w) => [w.info, w.i]));
  const wayIndexOf = (info) => wayIx.get(info);
  // surfaceAt(x, y) -> shared frozen { kind, osm_surface, mu, crr, onPath, verge, wet, est } | null
  M.surfaceAt = (x, y) => {
    if (!inData(x, y)) return null;
    if (M.inWater(x, y)) return SOBJ.area[AREA.water];
    const q = M.pathQuery(x, y, PQ);
    if (q && q.way && q.dist_mm <= q.halfWidth_mm) return SOBJ.way[wayIndexOf(q.way)];
    if (q && q.plaza) return SOBJ.plaza;
    // a steps way is not drivable: report it when inside its width
    const s = near(x, y, (w) => w.cls === 'steps', 4000, RES);
    if (s >= 0 && Math.sqrt(RES.d2) <= M.ways[SW[s]].hw) return SOBJ.way[SW[s]];
    return SOBJ.area[M.areaCodeAt(x, y)];
  };

  M.trafficKindAt = (x, y) => {
    if (M.inPlaza(x, y)) return 'near_restaurant_or_planetarium';
    const q = M.pathQuery(x, y, PQ);
    if (!q || !q.way) return 'side_path';
    return M.ways[wayIndexOf(q.way)].traffic;
  };

  // Terrain: flat park (course2026 meta.elevation = flat); ponds are a 400 mm drop (estimate) so a
  // robot that leaves the bank ends up in the water instead of driving on it.
  M.waterDrop = -400;
  M.terrain = (x, y) => (M.inWater(x, y) ? M.waterDrop : 0);

  /* ---- canopy raster: realism interface_for_sim.course_link fallback rule ----
     open      inside a plaza
     avenue    inside or within 8 m of a wood area, or >= 3 mapped/derived trees within 25 m (3 per 50 m)
     stromovka everywhere else (default class)
     dense     only through setCanopyOverride (extra tests); no data supports it */
  const CC = 4000, cnx = Math.ceil(rnx * RC / CC), cny = Math.ceil(rny * RC / CC);
  const canopy = new Uint8Array(cnx * cny);
  const dataTrees = data.points.filter((p) => p.kind === 'tree').map((p) => [p.x * M_TO_MM, p.y * M_TO_MM]);
  const woodR = Math.ceil(8000 / RC);
  for (let j = 0; j < cny; j++) for (let i = 0; i < cnx; i++) {
    const x = rx0 + (i + 0.5) * CC, y = ry0 + (j + 0.5) * CC;
    let cls = 1;
    if (M.inPlaza(x, y)) cls = 0;
    else {
      const ri = Math.floor((x - rx0) / RC), rj = Math.floor((y - ry0) / RC);
      let wood = false;
      for (let b = -woodR; b <= woodR && !wood; b++) for (let a = -woodR; a <= woodR; a++) {
        if (a * a + b * b > woodR * woodR) continue;
        const ii = ri + a, jj = rj + b;
        if (ii >= 0 && jj >= 0 && ii < rnx && jj < rny && rast[jj * rnx + ii] === AREA.wood) { wood = true; break; }
      }
      if (wood) cls = 2;
      else { let c = 0; for (const t of dataTrees) if ((t[0] - x) ** 2 + (t[1] - y) ** 2 <= 25000 * 25000) c++; if (c >= 3) cls = 2; }
    }
    canopy[j * cnx + i] = cls;
  }
  let canopyOverride = null;
  M.canopy = { x0: rx0, y0: ry0, cell: CC, nx: cnx, ny: cny, data: canopy };
  M.canopyAt = (x, y) => {
    if (canopyOverride) return canopyOverride;
    const i = Math.floor((x - rx0) / CC), j = Math.floor((y - ry0) / CC);
    return i < 0 || j < 0 || i >= cnx || j >= cny ? 'stromovka' : CANOPY[canopy[j * cnx + i]];
  };
  M.setCanopyOverride = (c) => { canopyOverride = CANOPY.includes(c) ? c : null; return canopyOverride; };
  // GNSS error class (autonomy sensors). The raster above is tree cover (shade, HUD); its "avenue" covers almost
  // the whole 2026 area (Stromovka is wooded everywhere), but the "stromovka" class is the one calibrated on
  // robot runs in this park on these paths (realism gnss canopy_classes.stromovka, Istrobotics). So: plazas open,
  // inside the competition polygon stromovka, outside it the tree-cover class (avenue/dense stay for extra tests).
  M.gnssClassAt = (x, y) => {
    if (canopyOverride) return canopyOverride;
    const i = Math.floor((x - rx0) / CC), j = Math.floor((y - ry0) / CC);
    const c = i < 0 || j < 0 || i >= cnx || j >= cny ? 1 : canopy[j * cnx + i];
    if (c === 0) return 'open';
    return M.insidePolygon(x, y) ? 'stromovka' : CANOPY[c];
  };

  /* ---- barrier runs: fences, hedges and walls cut where they cross a drivable corridor ----
     OSM barriers end at gates, but the estimated path widths can overlap them; a real opening
     exists wherever a mapped path crosses, so pieces inside a corridor (+0.3 m) are dropped. */
  M.barriers = [];
  for (const w of M.ways) {
    if (w.cls !== 'barrier') continue;
    let run = null;
    const flush = () => { if (run && run.length >= 2) M.barriers.push({ way: w.info, kind: w.kind.slice(8), pts: run }); run = null; };
    for (let k = 0; k + 3 < w.pts.length; k += 2) {
      const ax = w.pts[k], ay = w.pts[k + 1], bx = w.pts[k + 2], by = w.pts[k + 3], L = Math.hypot(bx - ax, by - ay);
      const n = Math.max(1, Math.ceil(L / 1000));
      for (let s = 0; s < n; s++) {
        const f0 = s / n, f1 = (s + 1) / n, mx = ax + (bx - ax) * (f0 + f1) / 2, my = ay + (by - ay) * (f0 + f1) / 2;
        const q = M.pathQuery(mx, my, PQ);
        const blocked = (q && q.way && q.edge_mm > -300) || (q && q.plaza);
        if (blocked) { flush(); continue; }
        const p0 = [ax + (bx - ax) * f0, ay + (by - ay) * f0], p1 = [ax + (bx - ax) * f1, ay + (by - ay) * f1];
        // collinear pieces of one OSM segment extend the last vertex instead of adding one
        if (!run) { run = [p0, p1]; run.seg = k; } else if (run.seg === k) run[run.length - 1] = p1; else { run.push(p1); run.seg = k; }
      }
    }
    flush();
  }

  /* ---- trees and props (positions only) ---- */
  placeTrees(M, opt.rng || lcg(20260919 + 8), opt.treeScale == null ? 1 : opt.treeScale);
  placeProps(M);

  /* ---- extra-test candidate points ---- */
  M.proposePoints = (rng, n) => {
    const r = rng || lcg(20260919 + 9), out = [];
    const cands = nodes.filter((nd, i) => nodeInArea[i] && M.insidePolygon(nd.x, nd.y) && M.distToPolygonEdge(nd.x, nd.y) >= 10000 && Math.hypot(nd.x - M.home.x, nd.y - M.home.y) > 30000);
    const withLen = [];
    for (const nd of cands) { const rt = M.route(M.home.node, nd.id); if (rt && rt.len_mm <= 1000000) withLen.push({ x: nd.x, y: nd.y, node: nd.id, dist_home_m: +(rt.len_mm / 1000).toFixed(1), status: 'proposed' }); }
    for (let i = withLen.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); const t = withLen[i]; withLen[i] = withLen[j]; withLen[j] = t; }
    for (let i = 0; i < Math.min(n | 0, withLen.length); i++) out.push(withLen[i]);
    return out;
  };

  return M;
}

/* ------------------------------------------------------------------ deterministic fallback rng */
export function lcg(seed) { let s = seed >>> 0; return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; }; }

/* ------------------------------------------------------------------ trees
   Mapped trees: course2026 points kind=tree (5 single trees + 42 derived along tree rows).
   Scatter (estimate, basis: none in the data; OSM maps only 5 trees, course2026.md):
     - wood areas: jittered 8 m grid, 80 % kept
     - lawns: park clumps on a 34 m grid, 1 to 4 trees each
   Every candidate consumes a fixed number of rng draws, so the set depends on the seed only.
   Clearance: off every way corridor (half width + 1.2 m in wood, + 3.5 m on lawns), not in
   water/building/plaza/playground, not within 12 m of the start or a QR point, not in the service area. */
function placeTrees(M, r, scale) {
  const T = [];
  const zones = [[M.home.x, M.home.y]];
  M.rounds.forEach((rd) => { zones.push([rd.loading.x, rd.loading.y]); if (rd.unloading) zones.push([rd.unloading.x, rd.unloading.y]); });
  const nearZone = (x, y, d) => zones.some((z) => (z[0] - x) ** 2 + (z[1] - y) ** 2 < d * d);
  const clear = (x, y, margin) => {
    const c = M.areaCodeAt(x, y);
    if (c === AREA.water || c === AREA.building || c === AREA.plaza || c === AREA.playground) return false;
    if (M.inWater(x, y) || M.inPlaza(x, y)) return false;
    const nw = M.nearestWayAny(x, y, 30000);
    if (nw && nw.dist_mm < nw.way.hw + margin) return false;
    return true;
  };
  const attrs = (src) => {
    // dimensions (estimates for mature park trees: oak, lime, chestnut, plane)
    const h = 13000 + r() * 11000, crownD = 6500 + r() * 6500, trunkD = 350 + r() * 450, base = 2800 + r() * 2200, tone = r();
    return { h, crownD, trunkD, crownBase: Math.min(base, h * 0.4), tone, src };
  };
  // mapped and derived trees from the data; pushed out of path corridors when needed
  for (const p of M.data.points) {
    if (p.kind !== 'tree') continue;
    let x = p.x * M_TO_MM, y = p.y * M_TO_MM, moved = false;
    const q = M.pathQuery(x, y);
    if (q && q.way && q.edge_mm > -900) {
      const s = q.lat_mm >= 0 ? 1 : -1, nx = -Math.cos(q.tangentYaw), ny = -Math.sin(q.tangentYaw);   // left normal of ψ
      const off = q.halfWidth_mm + 900;
      x = q.cx + nx * off * s; y = q.cy + ny * off * s; moved = true;
    }
    T.push({ x, y, ...attrs(p.src === 'derived' ? 'derived' : 'osm'), moved });
  }
  const [x0, y0, x1, y1] = M.bbox;
  // wood scatter
  const WS = 8000;
  for (let j = 0; y0 + j * WS < y1; j++) for (let i = 0; x0 + i * WS < x1; i++) {
    const x = x0 + (i + r()) * WS, y = y0 + (j + r()) * WS, keep = r() < 0.8 * scale, a = attrs('estimate');
    if (!keep || M.areaCodeAt(x, y) !== AREA.wood || nearZone(x, y, 12000) || M.inServiceArea(x, y) || !clear(x, y, 1200)) continue;
    T.push({ x, y, ...a });
  }
  // lawn clumps
  const LS = 34000;
  for (let j = 0; y0 + j * LS < y1; j++) for (let i = 0; x0 + i * LS < x1; i++) {
    const cx = x0 + (i + r()) * LS, cy = y0 + (j + r()) * LS, has = r() < 0.55 * scale, n = 1 + Math.floor(r() * 4);
    for (let k = 0; k < 4; k++) {
      const ang = r() * Math.PI * 2, rad = 2500 + r() * 8000, a = attrs('estimate');
      if (!has || k >= n) continue;
      const x = cx + Math.cos(ang) * rad, y = cy + Math.sin(ang) * rad;
      if (M.areaCodeAt(x, y) !== AREA.grass || nearZone(x, y, 14000) || M.inServiceArea(x, y) || !clear(x, y, 3500)) continue;
      if (T.some((t) => (t.x - x) ** 2 + (t.y - y) ** 2 < 4500 * 4500)) continue;
      T.push({ x, y, ...a });
    }
  }
  M.trees = T;
  M.est.trees = { osm: T.filter((t) => t.src === 'osm').length, derived: T.filter((t) => t.src === 'derived').length, estimate: T.filter((t) => t.src === 'estimate').length, moved: T.filter((t) => t.moved).length };
}

/* ------------------------------------------------------------------ props (street furniture etc.)
   Each prop: { type, x, y, yaw (ψ), src, est, name } plus type parameters. Real positions come from
   course2026 points; dimensions are estimates. Benches, bins and lamps that fall inside an
   estimated path width are moved to the path edge (the widths are estimates, the furniture is real). */
function placeProps(M) {
  const P = [];
  const PQ = {};
  const edgeOut = (x, y, off) => { const a = edgeOut1(x, y, off), b = a.moved ? edgeOut1(a.x, a.y, off) : a; return { ...b, moved: a.moved || b.moved }; };
  const edgeOut1 = (x, y, off) => {
    const q = M.pathQuery(x, y, PQ);
    if (!q || !q.way || q.edge_mm <= -off) return { x, y, moved: false, face: q && q.way ? yawOf(q.cx - x, q.cy - y) : 0 };
    const s = q.lat_mm >= 0 ? 1 : -1, nx = -Math.cos(q.tangentYaw), ny = -Math.sin(q.tangentYaw), o = q.halfWidth_mm + off;
    const X = q.cx + nx * o * s, Y = q.cy + ny * o * s;
    return { x: X, y: Y, moved: true, face: yawOf(q.cx - X, q.cy - Y) };
  };
  for (const p of M.data.points) {
    const x = p.x * M_TO_MM, y = p.y * M_TO_MM, tag = p.tag || '';
    const base = { src: p.src, tag, id: p.id };
    switch (p.kind) {
      case 'bench': { const e = edgeOut(x, y, 700); P.push({ type: 'bench', x: e.x, y: e.y, yaw: e.face, moved: e.moved, ...base, name: 'bank' }); break; }
      case 'bin': { const e = edgeOut(x, y, 500); P.push({ type: 'bin', x: e.x, y: e.y, yaw: 0, moved: e.moved, ...base, name: 'çöp kutusu' }); break; }
      case 'lamp': { const e = edgeOut(x, y, 400); P.push({ type: 'lamp', x: e.x, y: e.y, yaw: e.face, moved: e.moved, ...base, name: 'aydınlatma direği' }); break; }
      case 'bollard': {
        if (tag === 'barrier=kerb') break;   // a kerb node is not an object
        P.push({ type: tag === 'barrier=block' ? 'block' : 'bollard', x, y, yaw: 0, ...base, name: tag === 'barrier=block' ? 'beton blok' : 'bariyer direği' }); break;
      }
      case 'pole': { const kind = /flagpole/.test(tag) ? 'flagpole' : 'mast'; P.push({ type: kind, x, y, yaw: 0, ...base, name: kind === 'flagpole' ? 'bayrak direği' : 'direk' }); break; }
      case 'sign': P.push({ type: 'sign', x, y, yaw: edgeOut(x, y, 600).face, ...base, name: 'bilgi tabelası' }); break;
      case 'water_point': P.push({ type: /fountain/.test(tag) ? 'fountain' : 'tap', x, y, yaw: 0, ...base, name: /fountain/.test(tag) ? 'çeşme havuzu' : 'su musluğu' }); break;
      case 'artwork': P.push({ type: 'plinth', x, y, yaw: 0, ...base, name: 'anıt' }); break;
      case 'gate': {
        const q = M.pathQuery(x, y, PQ);
        if (q && q.way && q.onPath && !q.plaza) {
          // posts on both sides of the path; the opening stays as wide as the path estimate
          const nx = -Math.cos(q.tangentYaw), ny = -Math.sin(q.tangentYaw), o = q.halfWidth_mm + 250;
          P.push({ type: 'gatepost', x: q.cx + nx * o, y: q.cy + ny * o, yaw: 0, ...base, name: 'kapı direği' });
          P.push({ type: 'gatepost', x: q.cx - nx * o, y: q.cy - ny * o, yaw: 0, ...base, name: 'kapı direği' });
        } else P.push({ type: 'gatepost', x, y, yaw: 0, ...base, name: 'kapı direği' });
        break;
      }
      case 'amenity': {
        const e = edgeOut(x, y, 2500);
        if (/fast_food|cafe|ice_cream/.test(tag)) P.push({ type: 'kiosk', x: e.x, y: e.y, yaw: e.face, ...base, name: 'büfe' });
        else if (/toilets/.test(tag)) P.push({ type: 'toilet', x: e.x, y: e.y, yaw: e.face, ...base, name: 'tuvalet' });
        else if (/bicycle_parking/.test(tag)) P.push({ type: 'bikerack', x: e.x, y: e.y, yaw: e.face, ...base, name: 'bisiklet parkı' });
        else if (/restaurant|biergarten|pub/.test(tag)) {
          // the kiosk is at the mapped point; the beer-garden tables around it are an estimate
          // (2026 blog: a judge stopped fast driving between restaurant tables)
          P.push({ type: 'kiosk', x: e.x, y: e.y, yaw: e.face, ...base, name: 'restoran' });
          for (let k = 0; k < 6; k++) {
            const a = e.face + Math.PI + (k - 2.5) * 0.42, rr = 6000 + (k % 2) * 2600;
            const tx = e.x - Math.sin(a) * rr, ty = e.y + Math.cos(a) * rr;
            const q = M.pathQuery(tx, ty, PQ);
            if (q && q.way && q.edge_mm > -1200 && !q.plaza) continue;
            if (M.inWater(tx, ty) || M.areaCodeAt(tx, ty) === AREA.building) continue;
            P.push({ type: 'beertable', x: tx, y: ty, yaw: a, src: 'estimate', est: true, tag: 'tahmin: restoran masası', id: p.id + '_t' + k, name: 'restoran masası' });
          }
        }
        break;
      }
      default: break;
    }
  }

  // Service area: a pop-up tent with a table for the teams' QR sheets (estimate: no layout is
  // published). The spot is the lawn point of the service polygon farthest from every way and point.
  {
    let best = null;
    const [sx0, sy0, sx1, sy1] = ringBBox(M.svcRing);
    for (let y = sy0; y <= sy1; y += 1000) for (let x = sx0; x <= sx1; x += 1000) {
      const ac = M.areaCodeAt(x, y);
      if (!M.inServiceArea(x, y) || (ac !== AREA.grass && ac !== AREA.wood) || M.inPlaza(x, y)) continue;
      const nw = M.nearestWayAny(x, y, 30000), dWay = nw ? nw.dist_mm - nw.way.hw : 30000;
      let dPt = Infinity;
      for (const p of P) dPt = Math.min(dPt, Math.hypot(p.x - x, p.y - y));
      const sc = Math.min(dWay, dPt - 1500) - Math.hypot(x - M.home.x, y - M.home.y) * 0.02;
      if (dWay >= 2500 && dPt >= 3000 && (!best || sc > best.sc)) best = { x, y, sc, dWay };
    }
    if (best) {
      const q = M.pathQuery(best.x, best.y, PQ);
      const face = q && q.way ? yawOf(q.cx - best.x, q.cy - best.y) : 0;
      P.push({ type: 'tent', x: best.x, y: best.y, yaw: face, src: 'estimate', est: true, name: 'servis çadırı' });
      M.tent = { x: best.x, y: best.y, yaw: face };
    }
  }

  // QR stands. At each loading point the organiser holds the unloading QR (rules: the organiser
  // enters the unloading QR at the loading zone); at each unloading point a marker flag. Both stand
  // beside the path (the points are path centreline nodes). These are simulation markers: no
  // physical stand is documented for 2026 (estimate / visual aid), so course.js gives them no ray or
  // collision proxy.
  M.stands = [];
  // Placed outside EVERY way (not only the one nearest the zone point): the spot must clear the nearest way's
  // edge there by 0.8 m (half a robot plus margin); else further out, then the other side.
  const besidePath = (z, off) => {
    const q = M.pathQuery(z.x, z.y, PQ);
    if (!q || !q.way) return { x: z.x + off, y: z.y, face: 0 };
    const nx = Math.cos(q.tangentYaw), ny = Math.sin(q.tangentYaw);   // right normal of ψ
    const cx = q.cx, cy = q.cy, hw = q.halfWidth_mm;
    let first = null;
    for (const side of [1, -1]) for (let extra = 0; extra <= 6000; extra += 500) {
      const o = side * (hw + off + extra), X = cx + nx * o, Y = cy + ny * o, q2 = M.pathQuery(X, Y, {});
      const cand = { x: X, y: Y, face: yawOf(cx - X, cy - Y) };
      if (!first) first = cand;
      if (!q2 || (!q2.onPath && q2.dist_mm - q2.halfWidth_mm >= 800)) return cand;
    }
    return first;
  };
  for (const rd of M.rounds) {
    const L = besidePath(rd.loading, 1100);
    const s1 = { type: 'qrstand', x: L.x, y: L.y, yaw: L.face, round: rd.id, board: 'U' + rd.id, src: 'estimate', est: true, name: 'QR panosu' };
    P.push(s1); M.stands.push(s1);
    if (rd.unloading) {
      const U = besidePath(rd.unloading, 1100);
      const s2 = { type: 'flag', x: U.x, y: U.y, yaw: U.face, round: rd.id, src: 'estimate', est: true, name: 'boşaltma işareti' };
      P.push(s2); M.stands.push(s2);
    }
  }
  M.props = P;
  M.est.props = P.length;
  M.est.movedProps = P.filter((p) => p.moved).length;
}
