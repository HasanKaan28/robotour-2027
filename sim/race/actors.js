// sim/race/actors.js - world actors for the race module (sim/CONTRACT.md 4.4).
//
// Everything that moves around our robot during a round:
//   park visitors  walkers (some in groups), joggers, cyclists, skaters/scooters, dogs (with an owner,
//                  some off the leash), strollers. Densities, shares, speeds and reactions come from
//                  realism.json `traffic` (all basis "estimate" except the 1.34 m/s walking speed).
//   rival robots   the other teams' robots on the same round route; for rounds 1-4 their outcomes are that
//                  round's real 2026 scores (rules2026 results_2026.teams, 11 of the 12 teams, shuffled), else
//                  drawn from the all-day 2026 round-score histogram (results_2026.round_score_histogram),
//                  speeds from realism traffic.competition_agents.other_robots (measured 2026 values).
//   referee + escort  walk with our robot (rules: escort 18+; referee follow mode is "observed, low").
//   artificial obstacles (rules traffic_rules.obstacles): banana box, standing figurant, blocked path.
//
// Visitors are simulated only inside a bubble around our robot (default 70 m radius, <= 48 agents),
// spawned on course graph edges with the density of their traffic kind. All motion is deterministic
// (seeded streams 7 traffic and 20 rival robots). Actors keep a hard stand-off from our robot's
// footprint, so any contact the core reports is caused by our robot moving, never by an actor stepping
// into a robot standing still (CONTRACT 3.2). Rendering uses one InstancedMesh per shape (<= 10 draw calls).
import { rngFor, gaussOf, clamp, psiOf, V, makePolyline, pointAt, project, route, nearestNode } from './util.js';

// Shapes in mm. r = stand-off radius used for avoidance; fp = collision footprint kind.
const KIND = {
  walker: { name: 'yaya', r: 250, h: 1700, fp: 'cyl' },
  jogger: { name: 'koşucu', r: 250, h: 1750, fp: 'cyl' },
  cyclist: { name: 'bisikletli', r: 450, h: 1650, fp: 'box', w: 600, l: 1750 },
  skater: { name: 'kaykay / scooter', r: 300, h: 1700, fp: 'cyl' },
  dog: { name: 'köpek', r: 300, h: 550, fp: 'box', w: 300, l: 800 },
  stroller: { name: 'bebek arabası', r: 450, h: 1000, fp: 'box', w: 600, l: 950 },
  robot: { name: 'robot', r: 520, h: 600, fp: 'box', w: 600, l: 800 },
  judge: { name: 'hakem', r: 250, h: 1750, fp: null },
  escort: { name: 'takım refakatçisi', r: 250, h: 1800, fp: null },
  figurant: { name: 'figüran (yapay engel)', r: 250, h: 1750, fp: 'cyl' },
  box: { name: 'muz kutusu (yapay engel)', r: 350, h: 400, fp: 'box', w: 400, l: 600 },
  fence: { name: 'yol kapalı (bariyer)', r: 300, h: 1000, fp: 'box', w: 4000, l: 300 }
};
// Fallback traffic table when realism.json is missing (same numbers as realism.json traffic, all estimates).
export const TRAFFIC_FALLBACK = {
  density_per_km_path: { main_avenue: 60, side_path: 15, near_restaurant_or_planetarium: 100,
    time_profile: { '09': 0.4, '10': 0.6, '11': 0.8, '12': 0.9, '13': 1, '14': 1, '15': 1, '16': 0.9 } },
  agents: { walker: { share: 0.55, speed_mps: { value: 1.34, min: 0.97, max: 1.65 }, group_size_mean: 1.8 },
    jogger: { share: 0.1, speed_mps: { value: 2.8, min: 2.2, max: 3.8 } }, cyclist: { share: 0.1, speed_mps: { value: 4.5, min: 3, max: 7 } },
    inline_skater_or_scooter: { share: 0.07, speed_mps: { value: 4, min: 2.5, max: 6 } }, dog: { share: 0.08, speed_mps: { value: 1.4, min: 0.5, max: 6 }, off_leash_prob: 0.3 },
    stroller_or_child: { share: 0.1, speed_mps: { value: 1.1, min: 0, max: 3 } } },
  reaction_to_robot: { ignore_and_pass: { p: 0.7, lateral_clearance_m: { value: 0.8 } }, slow_or_stop_to_watch: { p: 0.18, duration_s: { value: 8, min: 3, max: 30 } },
    approach_or_walk_along: { p: 0.06, min_distance_m: { value: 0.6 } }, block_in_front: { p: 0.04, duration_s: { value: 15, min: 5, max: 60 } },
    touch_or_push: { p: 0.02 }, dog_reacts: { p: 0.3 }, cyclists_and_skaters_yield: { p: 0.5 } },
  competition_agents: { team_follower: { distance_behind_m: { value: 3 } }, judge: { distance_m: { value: 4 } },
    other_robots: { count: { value: 11 }, speed_mps: { value: 0.7, min: 0.3, max: 1.6 }, stop_distance_m: { value: 0.7 } } }
};
const HIST_FALLBACK = { counts: { 0: 10, 1: 21, 11: 6, 21: 5, 31: 0, 41: 1, 51: 5 } };

/** Draw from a parameter object {value, min, max} with a truncated normal (sd = range / 4). */
function drawParam(r, p, k = 1) {
  const v = +V(p, 1), lo = p && p.min !== undefined ? +p.min : v * 0.7, hi = p && p.max !== undefined ? +p.max : v * 1.3;
  return clamp(v + gaussOf(r) * (hi - lo) / 4, lo, hi) * k;
}

/**
 * @param ctx  sim3d ctx
 * @param opt  { G (wrapGraph), course (api or null), traffic, hist, weather (preset values), hourAt(t) -> 'HH',
 *               pedFactor, pedSpeedFactor, bubble_m, maxAgents, seed, home:{x,y}, zones:{L,U}, others:{count, startDelayMax_s},
 *               statics:[{kind, x, y, yaw}], lane_m }
 */
export function createActors(ctx, opt) {
  const { THREE } = ctx;
  const TR = opt.traffic || TRAFFIC_FALLBACK, G = opt.G;
  const rT = rngFor(opt.seed, 7), rR = rngFor(opt.seed, 20);
  const bubble = (opt.bubble_m || 70) * 1000, maxAgents = opt.maxAgents || 48;
  const agents = [], robots = [], statics = [], crew = { judge: null, escort: null };
  const prims = [], fpsNear = [];
  const stats = { spawned: 0, despawned: 0, maxAlive: 0, reactions: {}, robotOutcomes: {}, accusations: 0, detours: 0, rivalsPickedUp: 0 };
  let tickN = 0;
  const P = {}; // scratch

  /* ---------- per-edge traffic density and spawn samples (every 10 m) ---------- */
  const dens = TR.density_per_km_path || TRAFFIC_FALLBACK.density_per_km_path;
  const samples = [];
  const edgeKind = [];
  if (G) G.edges.forEach((e, ei) => {
    const mid = pointAt(e.pl, e.pl.len / 2, {});
    let kind = 'side_path';
    try { kind = (opt.course && opt.course.trafficKindAt && opt.course.trafficKindAt(mid.x, mid.y)) || 'side_path'; } catch (err) { kind = 'side_path'; }
    let hw = 1500;
    try { const q = opt.course && opt.course.pathQuery && opt.course.pathQuery(mid.x, mid.y); if (q && q.halfWidth_mm > 0) hw = q.halfWidth_mm; } catch (err) { /* keep default */ }
    edgeKind[ei] = { kind, hw, perKm: +V(dens[kind], 15) || 15 };
    for (let s = 5000; s < e.pl.len; s += 10000) { const p = pointAt(e.pl, s, {}); samples.push({ x: p.x, y: p.y, ei, s }); }
  });
  function profile(t) {
    const tp = dens.time_profile || {}, h = opt.hourAt ? opt.hourAt(t) : '10';
    const v = tp[h]; return typeof v === 'number' ? v : 1;
  }
  const wF = opt.weather && typeof V(opt.weather.pedestrian_density_factor) === 'number' ? V(opt.weather.pedestrian_density_factor) : 1;

  /* ---------- prims (ray + collision proxies) ---------- */
  function makePrim(a) {
    const K = KIND[a.type], z = K.h / 2;
    const meta = { name: K.name, race: true };
    const pr = K.fp === 'box' || a.type === 'robot' || a.type === 'box' || a.type === 'fence'
      ? ctx.ray.box(a.x, a.y, z, K.w || 500, K.l || 500, K.h, a.yaw, meta)
      : ctx.ray.cyl(a.x, a.y, z, K.r * 2, K.h, meta);
    if (K.fp === 'cyl') pr.fp = { t: 'cyl', x: a.x, y: a.y, r: K.r - 30, name: K.name };
    else if (K.fp === 'box') pr.fp = { t: 'box', x: a.x, y: a.y, w: K.w, l: K.l, yaw: a.yaw, name: K.name };
    return pr;
  }
  function addAgent(a) {
    a.K = KIND[a.type]; a.prim = makePrim(a); a.alive = true; a.id = stats.spawned++;
    // clearance radius: a box footprint (bike, stroller, robot) is covered by its half-diagonal, so the
    // stand-off also holds for its front and back (K.r alone is the body width)
    a.rc = a.K.fp === 'box' ? Math.max(a.K.r, Math.hypot((a.K.w || 0) / 2, (a.K.l || 0) / 2)) : a.K.r;
    a.v = a.v || 0; a.lat = a.lat || 0; a.latT = a.lat; a.react = null; a.until = 0; a.free = false; a.seg = { seg: 0 };
    prims.push(a.prim);
    if (a.type === 'robot') robots.push(a); else if (a.type === 'judge' || a.type === 'escort') crew[a.type] = a;
    else if (a.type === 'box' || a.type === 'figurant' || a.type === 'fence') statics.push(a); else agents.push(a);
    return a;
  }
  function removeAgent(a) {
    a.alive = false; stats.despawned++;
    const i = prims.indexOf(a.prim); if (i >= 0) prims.splice(i, 1);
    for (const L of [agents, robots, statics]) { const j = L.indexOf(a); if (j >= 0) L.splice(j, 1); }
  }
  const source = {
    id: 'race-actors', prims,
    near(x, y, r) {
      fpsNear.length = 0;
      for (const p of prims) if (p.fp && Math.abs(p.fp.x - x) < r && Math.abs(p.fp.y - y) < r) fpsNear.push(p.fp);
      return fpsNear;
    }
  };

  /* ---------- our robot footprint (robot frame box), refreshed by the race each tick ---------- */
  const R = { x: 0, y: 0, psi: 0, c: 1, s: 0, x0: -350, x1: 350, y0: -700, y1: 250, v: 0, hw: 350, on: false };
  function setRobot(pose, ext, v) {
    R.x = pose.x; R.y = pose.y; R.psi = pose.yaw; R.c = Math.cos(pose.yaw); R.s = Math.sin(pose.yaw); R.v = v || 0; R.on = true;
    if (ext) { R.x0 = ext.x0; R.x1 = ext.x1; R.y0 = ext.y0; R.y1 = ext.y1; R.hw = Math.max(-ext.x0, ext.x1); }
  }
  /** Signed clearance of a circle (x, y, r) to our robot's footprint box (mm, < 0 = overlap). */
  function clearance(x, y, r) {
    if (!R.on) return 1e9;
    const dx = x - R.x, dy = y - R.y, lx = dx * R.c + dy * R.s, ly = -dx * R.s + dy * R.c;
    const ox = lx < R.x0 ? R.x0 - lx : lx > R.x1 ? lx - R.x1 : 0, oy = ly < R.y0 ? R.y0 - ly : ly > R.y1 ? ly - R.y1 : 0;
    return Math.hypot(ox, oy) - r;
  }
  const DETOUR_S = 3;   // s held up by our robot before a visitor walks around it (estimate)
  const RIVAL_GIVEUP_S = 120;   // s a stuck rival waits before its team picks it up (estimate)
  const RIVAL_YIELD_S = 20;   // s a rival waits for us before it sidesteps (estimate)
  const STANDOFF = 250; // mm, hard minimum gap actors keep to our robot (estimate)

  /* ---------- spawning park visitors ---------- */
  const shares = (() => {
    const A = TR.agents || TRAFFIC_FALLBACK.agents, L = [];
    const map = { walker: 'walker', jogger: 'jogger', cyclist: 'cyclist', inline_skater_or_scooter: 'skater', dog: 'dog', stroller_or_child: 'stroller' };
    for (const k of Object.keys(map)) if (A[k]) L.push([map[k], +A[k].share || 0, A[k]]);
    const tot = L.reduce((s, x) => s + x[1], 0) || 1; let c = 0;
    return L.map(([t, p, a]) => { c += p / tot; return { t, c, a }; });
  })();
  function placeOnEdge(a, ei, s, dir) {
    a.ei = ei; a.s = s; a.dir = dir; a.seg = { seg: 0 };
    const e = G.edges[ei], p = pointAt(e.pl, s, a.seg);
    const hx = p.tx * dir, hy = p.ty * dir;
    a.x = p.x + hy * a.lat; a.y = p.y - hx * a.lat; a.yaw = psiOf(hx, hy);
  }
  function spawnGroupAt(smp, t) {
    const u = rT(); const sh = shares.find((q) => u <= q.c) || shares[0];
    const dir = rT() < 0.5 ? 1 : -1, hw = (edgeKind[smp.ei] || {}).hw || 1500;
    const base = { ei: smp.ei, s: smp.s, dir };
    const mk = (type, latK, vv) => {
      const a = { type, lat: clamp(latK, -hw - 800, hw + 800), vDes: vv, ...base };
      placeOnEdge(a, smp.ei, smp.s, dir);
      if (clearance(a.x, a.y, KIND[type].r) < 2000) return null;     // never spawn next to our robot
      return addAgent(a);
    };
    const spd = (sh.a && sh.a.speed_mps) || { value: 1.3 };
    const sf = opt.pedSpeedFactor || 1;
    const lat0 = hw * (0.15 + 0.5 * rT());                                 // keep right (estimate)
    if (sh.t === 'walker') {
      const gm = +(sh.a.group_size_mean || 1.8), n = 1 + Math.min(3, Math.floor(-Math.log(1 - rT() * 0.999) * (gm - 1)));
      const v = drawParam(rT, spd, sf);
      for (let i = 0; i < n; i++) mk('walker', lat0 - i * 650, v);
    } else if (sh.t === 'dog') {
      const v = drawParam(rT, (TR.agents.walker || {}).speed_mps || { value: 1.34, min: 0.97, max: 1.65 }, sf);
      const owner = mk('walker', lat0, v);
      if (owner) { const d = mk('dog', lat0 - 700, v); if (d) { d.owner = owner; d.offLeash = rT() < (+sh.a.off_leash_prob || 0.3); } }
    } else {
      const v = sh.t === 'stroller' ? clamp(drawParam(rT, spd, sf), 0.6, 1.6) : drawParam(rT, spd, sf);
      mk(sh.t, sh.t === 'cyclist' || sh.t === 'skater' ? hw * 0.1 + rT() * hw * 0.4 : lat0, v);
    }
  }
  function targetCount(t) {
    // expected people inside the bubble: sum of per-10 m sample densities
    let exp = 0;
    for (const sm of samples) { if (Math.hypot(sm.x - R.x, sm.y - R.y) < bubble) exp += edgeKind[sm.ei].perKm * 0.01; }
    return Math.min(maxAgents, exp * profile(t) * wF * (opt.pedFactor === undefined ? 1 : opt.pedFactor));
  }
  function maintain(t, initial) {
    if (!G || !samples.length) return;
    for (const a of agents.slice()) if (Math.hypot(a.x - R.x, a.y - R.y) > bubble + 15000) removeAgent(a);
    const want = targetCount(t);
    let guard = 0;
    while (agents.length < want - 0.5 && guard++ < 40) {
      // candidate samples in the spawn ring, weighted by density
      const rMin = initial ? 8000 : bubble * 0.6;
      let tot = 0; const cand = [];
      for (const sm of samples) { const d = Math.hypot(sm.x - R.x, sm.y - R.y); if (d >= rMin && d < bubble) { tot += edgeKind[sm.ei].perKm; cand.push(sm); } }
      if (!cand.length) break;
      let u = rT() * tot, pick = cand[cand.length - 1];
      for (const sm of cand) { u -= edgeKind[sm.ei].perKm; if (u <= 0) { pick = sm; break; } }
      spawnGroupAt(pick, t);
    }
    stats.maxAlive = Math.max(stats.maxAlive, agents.length);
  }

  /* ---------- reactions (realism traffic.reaction_to_robot, estimates) ---------- */
  const RX = TR.reaction_to_robot || TRAFFIC_FALLBACK.reaction_to_robot;
  function drawReaction(a, t) {
    let kind = 'pass';
    if (a.type === 'dog') kind = rT() < (+(RX.dog_reacts || {}).p || 0.3) ? 'approach' : 'pass';
    else if (a.type === 'cyclist' || a.type === 'skater') kind = rT() < (+(RX.cyclists_and_skaters_yield || {}).p || 0.5) ? 'yield' : 'pass';
    else {
      const u = rT(), p1 = +(RX.ignore_and_pass || {}).p || 0.7, p2 = p1 + (+(RX.slow_or_stop_to_watch || {}).p || 0.18),
        p3 = p2 + (+(RX.approach_or_walk_along || {}).p || 0.06), p4 = p3 + (+(RX.block_in_front || {}).p || 0.04);
      kind = u < p1 ? 'pass' : u < p2 ? 'watch' : u < p3 ? 'approach' : u < p4 ? 'block' : 'approach';
    }
    a.react = kind; stats.reactions[kind] = (stats.reactions[kind] || 0) + 1;
    if (kind === 'watch') a.dur = drawParam(rT, (RX.slow_or_stop_to_watch || {}).duration_s || { value: 8, min: 3, max: 30 });
    if (kind === 'block') a.dur = drawParam(rT, (RX.block_in_front || {}).duration_s || { value: 15, min: 5, max: 60 });
    if (kind === 'approach') a.dur = a.type === 'dog' ? 5 : 20;
    a.reactT = t;
  }

  /* ---------- motion primitives ---------- */
  // Move freely toward (tx, ty) at speed v; keeps the stand-off and walks around our robot when the
  // straight line is blocked (tries directions turned up to 90 degrees, keeping the side it chose).
  const TURNS = [0, 0.5, 1.0, 1.57], TURNS_OUT = [0, 0.5, 1.0, 1.57, 2.36, 3.14];
  function moveFree(a, tx, ty, v, dt) {
    const dx = tx - a.x, dy = ty - a.y, d = Math.hypot(dx, dy);
    if (d < 1) { a.v = 0; return d; }
    const st = Math.min(d, v * 1000 * dt), c0 = clearance(a.x, a.y, a.rc), base = Math.atan2(dy, dx);
    if (!a.side) a.side = (a.id % 2) ? 1 : -1;
    // inside the stand-off (our robot was set down next to it): it may also step back, away from its target
    for (const tu of (c0 < STANDOFF ? TURNS_OUT : TURNS)) for (const sg of tu ? [a.side, -a.side] : [1]) {
      const ang = base + sg * tu, nx = a.x + Math.cos(ang) * st, ny = a.y + Math.sin(ang) * st, c = clearance(nx, ny, a.rc);
      if (c >= STANDOFF || c > c0 + 0.5) { a.x = nx; a.y = ny; a.yaw = psiOf(Math.cos(ang), Math.sin(ang)); a.v = st / 1000 / dt; if (tu) a.side = sg; return d - st; }
    }
    a.v = 0; return d;
  }
  // Walk along the graph edge with a lateral offset; choose a new edge at nodes.
  function walkEdge(a, v, dt) {
    const e = G.edges[a.ei];
    let s = a.s + a.dir * v * 1000 * dt;
    if (s < 0 || s > e.pl.len) {
      const node = s < 0 ? e.a : e.b, over = s < 0 ? -s : s - e.pl.len;
      const L = (G.adj.get(node) || []).filter((i) => i !== a.ei);
      // keep the agent's world position across a reversal or an edge change: the lateral offset is measured
      // against the right normal of the walking direction, so it flips sign on a reversal, and on a new edge it is
      // re-measured from the agent's real position (a sharp junction would otherwise mirror it across the path)
      if (!L.length) { a.dir = -a.dir; a.lat = -a.lat; s = clamp(s, 0, e.pl.len); }
      else {
        const ni = L[Math.floor(rT() * L.length)], ne = G.edges[ni];
        a.ei = ni; a.dir = ne.a === node ? 1 : -1; a.seg.seg = 0;
        const pj = project(ne.pl, a.x, a.y), q = pointAt(ne.pl, pj.s, {}), hx = q.tx * a.dir, hy = q.ty * a.dir;
        s = clamp(pj.s + a.dir * over, 0, ne.pl.len); a.seg.seg = 0;
        a.lat = (a.x - q.x) * hy - (a.y - q.y) * hx;
        const hw = (edgeKind[ni] || {}).hw || 1500; if (a.type !== 'dog') a.latT = clamp(a.latT, -hw, hw);
      }
    }
    const ee = G.edges[a.ei], p = pointAt(ee.pl, clamp(s, 0, ee.pl.len), a.seg), hx = p.tx * a.dir, hy = p.ty * a.dir;
    // lateral relaxation toward latT (0.8 m/s, estimate)
    const dl = clamp(a.latT - a.lat, -800 * dt, 800 * dt), lat = a.lat + dl;
    let nx = p.x + hy * lat, ny = p.y - hx * lat;
    // rate limit: an agent never moves faster than 1.5x its speed + 0.5 m/s in one step (no tunnelling through
    // our robot after a rejoin or an offset change); it then catches up with its lane point over a few steps
    const jd = Math.hypot(nx - a.x, ny - a.y), lim = (1.5 * Math.max(v, 0) + 0.5) * 1000 * dt;
    if (jd > lim) { nx = a.x + (nx - a.x) * lim / jd; ny = a.y + (ny - a.y) * lim / jd; }
    const cNew = clearance(nx, ny, a.rc), cOld = clearance(a.x, a.y, a.rc);
    if (cNew >= STANDOFF || cNew > cOld + 1) { a.s = clamp(s, 0, ee.pl.len); a.lat = lat; a.x = nx; a.y = ny; a.yaw = psiOf(hx, hy); a.v = v; return true; }
    // blocked by the stand-off: only take the lateral step if it opens the gap
    const lx = a.x + hy * dl, ly = a.y - hx * dl;
    if (clearance(lx, ly, a.rc) > cOld) { a.lat = lat; a.x = lx; a.y = ly; }
    a.v = 0; return false;
  }
  // Snap a free-moving agent back onto its edge (keeps it on the path network).
  function rejoin(a) {
    const e = G.edges[a.ei], pj = project(e.pl, a.x, a.y);
    a.s = pj.s; const p = pointAt(e.pl, pj.s, a.seg), hx = p.tx * a.dir, hy = p.ty * a.dir;
    a.lat = clamp((a.x - p.x) * hy - (a.y - p.y) * hx, -3000, 3000); a.latT = clamp(a.lat, -1500, 1500); a.free = false;
  }

  function stepVisitor(a, t, dt) {
    if (a.owner) { // dog: stay with the owner (leash 1.5 m, off-leash wander 5 m) unless it reacts
      if (!a.owner.alive) { removeAgent(a); return; }
      const dR = Math.hypot(a.x - R.x, a.y - R.y);
      if (!a.react && dR < 8000) drawReaction(a, t);
      if (a.react === 'approach' && t - a.reactT < a.dur) {
        const ang = Math.atan2(a.y - R.y, a.x - R.x), rr = Math.max(R.y1, R.hw) + 500 + a.rc + STANDOFF;
        moveFree(a, R.x + Math.cos(ang) * rr, R.y + Math.sin(ang) * rr, 2.5, dt); return;
      }
      const o = a.owner, fx = -Math.sin(o.yaw), fy = Math.cos(o.yaw);
      if (a.offLeash) { if (!a.wT || t > a.wT) { a.wx = (rT() - 0.5) * 8000; a.wy = (rT() - 0.2) * 8000; a.wT = t + 4 + rT() * 6; } moveFree(a, o.x + a.wx, o.y + a.wy, 2.2, dt); }
      else moveFree(a, o.x + fx * 900 + fy * 600, o.y + fy * 900 - fx * 600, Math.max(1.6, o.v + 0.5), dt);
      return;
    }
    const dR = Math.hypot(a.x - R.x, a.y - R.y);
    // detour: a visitor held up by the stand-off for DETOUR_S walks around the robot (over the grass if
    // needed) to a point 3 m past it on its own edge, then rejoins the path. Prevents face-to-face deadlocks.
    if (a.detour) {
      if (moveFree(a, a.detour.x, a.detour.y, Math.max(0.8, a.vDes), dt) < 300 || t > a.detour.until) { a.detour = null; rejoin(a); }
      return;
    }
    if (!a.react && dR < 10000) drawReaction(a, t);
    const hx = -Math.sin(a.yaw), hy = Math.cos(a.yaw);
    const rx = R.x - a.x, ry = R.y - a.y, ahead = rx * hx + ry * hy, side = rx * hy - ry * hx; // side > 0: robot on the agent's right
    const W = R.hw + a.K.r + (+V((RX.ignore_and_pass || {}).lateral_clearance_m, 0.8)) * 1000;
    let v = a.vDes;
    if (a.react === 'watch' && dR < 4000) {
      if (!a.watchT) a.watchT = t;
      if (t - a.watchT < a.dur) v = 0; else a.react = 'pass';
    } else if (a.react === 'block' && t - a.reactT < a.dur + 20) {
      if (R.v > 0.05 || a.free) { // step in front of the moving robot at 1-1.5 m and stand (realism block_in_front)
        if (!a.free) { a.free = true; a.blockT = t; }
        const fx = -R.s, fy = R.c, d = R.y1 + 1200 + a.K.r;
        if (t - a.blockT < a.dur) { moveFree(a, R.x + fx * d, R.y + fy * d, 1.4, dt); return; }
        rejoin(a); a.react = 'pass';
      }
    } else if (a.react === 'approach' && t - a.reactT < a.dur && dR < 8000) {
      const rr = R.hw + (+V((RX.approach_or_walk_along || {}).min_distance_m, 0.6)) * 1000 + a.K.r;
      a.free = true; moveFree(a, R.x + R.c * rr, R.y + R.s * rr, Math.max(0.8, R.v + 0.3), dt); return;
    } else if (a.free) { rejoin(a); a.react = 'pass'; }
    else if (a.react === 'yield' && ahead > 0 && ahead < 8000 && Math.abs(side) < W + 1000) v = Math.min(v, 1.5);
    // pass: shift laterally away from the robot when it is in the walking corridor ahead
    if (ahead > -1000 && ahead < 7000 && Math.abs(side) < W) a.latT = a.lat + (side >= 0 ? -(W - side) : (W + side));
    else if (ahead < -2000 || ahead > 9000) { const hw = (edgeKind[a.ei] || {}).hw || 1500; a.latT = clamp(a.latT, -hw, hw); }
    // do not walk through rival robots: wait behind them
    let held = null;   // what holds this visitor up: our robot (stand-off) or a rival robot ahead
    for (const b of robots) { const bx = b.x - a.x, by = b.y - a.y, al = bx * hx + by * hy; if (al > 0 && al < 1500 && Math.abs(bx * hy - by * hx) < 700 && a.vDes > 0) { v = 0; held = b; break; } }
    const moved = walkEdge(a, v, dt);
    if (!held && !moved && v > 0 && dR < 5000) held = R;
    a.stuckT = held ? (a.stuckT || 0) + dt : 0;
    if (a.stuckT > DETOUR_S) {
      const e = G.edges[a.ei], pj = project(e.pl, held.x, held.y), sT = clamp(pj.s + a.dir * 3800, 0, e.pl.len);
      const q = pointAt(e.pl, sT, {}), qx = q.ty * a.dir, qy = -q.tx * a.dir;   // right normal of the walking direction
      a.detour = { x: q.x + qx * a.lat, y: q.y + qy * a.lat, until: t + 25 }; a.free = true; a.stuckT = 0; a.react = 'pass'; stats.detours++;
    }
  }

  /* ---------- rival robots ---------- */
  const OR = (TR.competition_agents || TRAFFIC_FALLBACK.competition_agents).other_robots || {};
  function drawOutcome() {
    const H = (opt.hist && opt.hist.counts) || HIST_FALLBACK.counts, keys = Object.keys(H).filter((k) => +H[k] > 0);
    const tot = keys.reduce((s, k) => s + +H[k], 0); let u = rR() * tot;
    for (const k of keys) { u -= +H[k]; if (u <= 0) return +k; }
    return 1;
  }
  function spawnRobots(n, plan) {
    if (!G || !plan) return;
    const startNode = nearestNode(G, plan.home.x, plan.home.y, true);
    const nL = nearestNode(G, plan.L.x, plan.L.y, true), nU = nearestNode(G, plan.U.x, plan.U.y, true);
    if (!startNode || !nL || !nU) return;
    const legs = [route(G, startNode.id, nL.id), route(G, nL.id, nU.id), route(G, nU.id, startNode.id)];
    if (legs.some((l) => !l)) return;
    const pts = [...legs[0].pts, ...legs[1].pts.slice(1), ...legs[2].pts.slice(1)];
    const cut = [legs[0].len, legs[0].len + legs[1].len, legs[0].len + legs[1].len + legs[2].len];
    // offset the whole route 0.6 m to the right (keep right, estimate)
    const off = (+(opt.lane_m || 0.6)) * 1000, opts = [];
    for (let i = 0; i < pts.length; i++) {
      const a = pts[Math.max(0, i - 1)], b = pts[Math.min(pts.length - 1, i + 1)], dx = b[0] - a[0], dy = b[1] - a[1], d = Math.hypot(dx, dy) || 1;
      opts.push([pts[i][0] + dy / d * off, pts[i][1] - dx / d * off]);
    }
    const pl = makePolyline(opts);
    // the round's real 2026 scores, shuffled (opt.roundScores); else the all-day histogram
    let pool = null;
    if (Array.isArray(opt.roundScores) && opt.roundScores.length) {
      pool = opt.roundScores.slice();
      for (let k = pool.length - 1; k > 0; k--) { const j = Math.floor(rR() * (k + 1)); const x = pool[k]; pool[k] = pool[j]; pool[j] = x; }
    }
    for (let i = 0; i < n; i++) {
      const outcome = pool ? pool[i % pool.length] : drawOutcome();
      stats.robotOutcomes[outcome] = (stats.robotOutcomes[outcome] || 0) + 1;
      const v = drawParam(rR, OR.speed_mps || { value: 0.7, min: 0.3, max: 1.6 });
      const spot = parkingSpot(plan.home, i);
      const a = { type: 'robot', x: spot[0], y: spot[1], yaw: rR() * 6.28,
        outcome, vDes: v, depart: (opt.others && opt.others.startDelayMax_s !== undefined ? opt.others.startDelayMax_s : 240) * rR(),
        stopAt: outcome === 0 ? -1 : outcome === 1 ? cut[0] * (0.15 + 0.7 * rR()) : outcome === 11 ? cut[0] + legs[1].len * (0.1 + 0.6 * rR())
          : outcome === 21 ? cut[1] + legs[2].len * (0.1 + 0.6 * rR()) : cut[2],
        waitL: 40 + 50 * rR(), waitU: 30 + 30 * rR(), s: 0, mode: 'park', blockedBy: null, blockedT: 0, team: i, accused: false };
      a.pl = pl; a.cut = cut;
      addAgent(a);
    }
  }
  // Parking spot in the service area (estimate): 5-16 m from Home, beside our start heading (not ahead of
  // or behind us) and, with the course loaded, off the path surface so a parked robot blocks nobody.
  function parkingSpot(home, i) {
    let best = null;
    for (let k = 0; k < 16; k++) {
      const side = (i + k) % 2 ? 1 : -1, ang = R.psi + side * (Math.PI / 2 + (rR() - 0.5));   // heading +-90 deg +-0.5 rad
      const rad = 5000 + rR() * 11000, x = home.x - Math.sin(ang) * rad, y = home.y + Math.cos(ang) * rad;
      if (clearance(x, y, 700) < 2500) continue;
      let ok = true;
      try { const q = opt.course && opt.course.pathQuery ? opt.course.pathQuery(x, y) : null; if (q && (q.onPath || q.dist_mm < q.halfWidth_mm + 900)) ok = false; } catch (e) { ok = true; }
      if (ok && robots.every((b) => Math.hypot(b.x - x, b.y - y) > 1500)) return [x, y];
      if (!best) best = [x, y];
    }
    return best || [home.x + 8000, home.y];
  }
  function stepRobot(a, t, dt) {
    if (a.mode === 'park') {
      if (a.outcome === 0 || t < a.depart) return;
      // drive from the parking spot onto the route start
      const p0 = pointAt(a.pl, 0, P), rem = Math.hypot(p0.x - a.x, p0.y - a.y);
      if (rem < 300) { a.mode = 'drive'; a.seg = { seg: 0 }; return; }
      if (blockerAhead(a, p0.x - a.x, p0.y - a.y)) { a.v = 0; return; }
      moveFree(a, p0.x, p0.y, a.vDes, dt); return;
    }
    if (a.mode === 'gone') return;
    if (a.mode === 'wait') {
      a.v = 0;
      // loading/unloading or a finished attempt: the robot is moved 1.5 m to the right of the path (off the
      // lane) while it waits, so others can pass (estimate of team practice), and back when it leaves
      if (a.aside !== undefined) {
        const p = pointAt(a.pl, Math.min(a.s, a.pl.len), a.seg), tgt = t >= a.until - 6 && a.next === 'drive' ? 0 : a.aside;
        const lo = (a.lo || 0) + clamp(tgt - (a.lo || 0), -300 * dt, 300 * dt), nx = p.x + p.ty * lo, ny = p.y - p.tx * lo;
        if (clearance(nx, ny, a.rc) >= STANDOFF) { a.lo = lo; a.x = nx; a.y = ny; }
      }
      if (t >= a.until) { a.mode = a.next; a.aside = undefined; if (a.mode === 'removed') { removeAgent(a); a.mode = 'gone'; } }
      return;
    }
    // stopping points: loading / unloading waits, failure stop
    const sNext = a.s + a.vDes * 1000 * dt;
    if (!a.didL && a.outcome >= 11 && sNext >= a.cut[0]) { a.didL = true; a.mode = 'wait'; a.until = t + a.waitL; a.next = 'drive'; a.aside = a.noAside ? undefined : 1500; return; }
    if (!a.didU && a.outcome >= 21 && sNext >= a.cut[1]) { a.didU = true; a.mode = 'wait'; a.until = t + a.waitU; a.next = 'drive'; a.aside = 1500; return; }
    if (sNext >= a.stopAt) { a.mode = 'wait'; a.until = t + (a.outcome >= 31 ? 1e9 : 90 + 120 * rR()); a.next = 'removed'; a.failed = a.outcome < 31; a.aside = 1500; return; }
    const p = pointAt(a.pl, Math.min(sNext, a.pl.len), a.seg);
    // yielding: a rival held up by us for RIVAL_YIELD_S moves up to 1 m further right for 40 s (their
    // teams' robots also avoid; estimate), then drifts back to its lane
    if (a.yieldUntil && t > a.yieldUntil) { a.loT = 0; a.yieldUntil = 0; }
    a.lo = a.lo || 0;
    const dlo = clamp((a.loT || 0) - a.lo, -300 * dt, 300 * dt), rnx = p.ty, rny = -p.tx;   // right normal
    const bl = blockerAhead(a, p.tx, p.ty);
    // a rival stuck for RIVAL_GIVEUP_S is picked up by its team (attempt over), as teams did in 2026
    if (bl) a.heldT = (a.heldT || 0) + dt;   // reset only when it actually moves (below)
    if (a.heldT > RIVAL_GIVEUP_S) { a.mode = 'wait'; a.until = t + 20; a.next = 'removed'; a.failed = true; a.v = 0; stats.rivalsPickedUp++; return; }
    if (bl) {
      a.v = 0;
      if (bl === 'us') { if (a.blockedBy !== 'us') { a.blockedBy = 'us'; a.blockedT = t; } }
      else a.blockedBy = bl;
      if (bl === 'us' && !a.yieldUntil && t - a.blockedT > RIVAL_YIELD_S) { a.loT = 1000; a.yieldUntil = t + 40; }
      // sidestep in place while yielding, only if it opens the gap to our robot
      if (dlo) { const lx = a.x + rnx * dlo, ly = a.y + rny * dlo; if (clearance(lx, ly, a.rc) > clearance(a.x, a.y, a.rc)) { a.x = lx; a.y = ly; a.lo += dlo; } }
      return;
    }
    const lo = a.lo + dlo, nx = p.x + rnx * lo, ny = p.y + rny * lo;
    if (clearance(nx, ny, a.rc) < STANDOFF) { a.v = 0; a.heldT = (a.heldT || 0) + dt; if (a.blockedBy !== 'us') { a.blockedBy = 'us'; a.blockedT = t; } return; }
    a.blockedBy = null; a.heldT = 0;
    a.s = sNext; a.lo = lo; a.x = nx; a.y = ny; a.yaw = psiOf(p.tx, p.ty); a.v = a.vDes;
  }
  // Something within stop distance (0.7 m measured) in a 1.2 m wide corridor ahead? 'us' | 'robot' | 'person' | null
  function blockerAhead(a, hx, hy) {
    const hl = Math.hypot(hx, hy) || 1; hx /= hl; hy /= hl;
    const stop = (+V(OR.stop_distance_m, 0.7)) * 1000 + 400;
    // our robot: blocks only when its real footprint enters this robot's forward corridor (probe discs of
    // the rival's half width + 0.1 m), or when it is already inside the stand-off ahead. Passing side by
    // side on a path (each keeping right) is not a block.
    const rx = R.x - a.x, ry = R.y - a.y, al = rx * hx + ry * hy;
    if (al > -200) for (const fr of [0.35, 0.7, 1]) if (clearance(a.x + hx * stop * fr, a.y + hy * stop * fr, (a.K.w || 600) / 2 + 100) < 0) return 'us';
    if (al > 0 && clearance(a.x, a.y, a.rc) < STANDOFF) return 'us';
    for (const b of robots) { if (b === a || b.mode === 'gone') continue; const bx = b.x - a.x, by = b.y - a.y, bl = bx * hx + by * hy; if (bl > 0 && bl < stop + 500 && Math.abs(bx * hy - by * hx) < 650) return 'robot'; }
    for (const b of agents) { const bx = b.x - a.x, by = b.y - a.y, bl = bx * hx + by * hy; if (bl > 0 && bl < stop + b.K.r && Math.abs(bx * hy - by * hx) < 400 + b.K.r) return 'person'; }
    for (const b of statics) { const bx = b.x - a.x, by = b.y - a.y, bl = bx * hx + by * hy; if (bl > 0 && bl < stop + b.K.r && Math.abs(bx * hy - by * hx) < 400 + b.K.r) return 'robot'; }
    return null;
  }

  /* ---------- referee and escort ---------- */
  const CA = TR.competition_agents || TRAFFIC_FALLBACK.competition_agents;
  const escortBehind = (+V((CA.team_follower || {}).distance_behind_m, 3)) * 1000, judgeDist = (+V((CA.judge || {}).distance_m, 4)) * 1000;
  function stepCrew(a, t, dt) {
    const fx = -R.s, fy = R.c, rx = R.c, ry = R.s;
    let tx, ty, v = 1.6;
    if (a.task && a.task.kind === 'side') { // referee walks to the robot's right side to load / unload
      const d = R.x1 + STANDOFF + a.rc + 150; tx = R.x + rx * d; ty = R.y + ry * d; v = 1.4;
      a.atTask = Math.hypot(tx - a.x, ty - a.y) < 400;
    } else if (a.type === 'escort') { tx = R.x - fx * escortBehind + rx * 400; ty = R.y - fy * escortBehind + ry * 400; }
    else { tx = R.x - fx * judgeDist * 0.8 - rx * 1500; ty = R.y - fy * judgeDist * 0.8 - ry * 1500; }
    const d = Math.hypot(tx - a.x, ty - a.y);
    if (d > 20000) { a.x = tx; a.y = ty; return; } // teleport if left behind (e.g. after a pose reset)
    moveFree(a, tx, ty, d > 3000 ? 2.2 : v, dt);
  }

  /* ---------- public tick ---------- */
  function tick(t, dt, robotPose, ext, v) {
    tickN++;
    setRobot(robotPose, ext, v);
    if (tickN % 50 === 1) maintain(t, tickN === 1);
    for (const a of agents.slice()) if (a.alive) stepVisitor(a, t, dt);
    for (const a of robots.slice()) stepRobot(a, t, dt);
    for (const k of ['judge', 'escort']) if (crew[k]) stepCrew(crew[k], t, dt);
    // re-place proxies: near ones every other tick (25 Hz), far ones every 10 ticks
    for (const a of [...agents, ...robots, crew.judge, crew.escort]) {
      if (!a || !a.alive) continue;
      const near = Math.abs(a.x - R.x) < 30000 && Math.abs(a.y - R.y) < 30000;
      if ((near && tickN % 2 === 0) || tickN % 10 === 0) {
        const z = (ctx.world.terrain(a.x, a.y) || 0) + a.K.h / 2;
        ctx.ray.move(a.prim, a.x, a.y, z, a.yaw);
      }
    }
  }
  /** Is our robot itself held up by something in its own forward corridor (within ahead_mm)? Then it is
   *  queuing, not the cause of a block (a judge would not call traffic_block on a robot in a queue). */
  function usHeld(ahead_mm = 1500) {
    const fx = -R.s, fy = R.c;
    for (const L of [robots, agents, statics]) for (const b of L) {
      if (!b.alive || b.mode === 'gone') continue;
      const bx = b.x - R.x, by = b.y - R.y, al = bx * fx + by * fy, lat = Math.abs(bx * fy - by * fx);
      if (al > 0 && al < R.y1 + ahead_mm + b.rc && lat < R.hw + b.rc) return b.K.name;
    }
    return null;
  }
  /** Nearest rival robot within maxD (our team's traffic-block accusation). */
  function nearestRival(maxD = 3000) {
    let best = null, bd = maxD;
    for (const b of robots) { if (!b.alive || b.mode === 'gone' || b.next === 'removed') continue; const d = Math.hypot(b.x - R.x, b.y - R.y); if (d < bd) { bd = d; best = b; } }
    return best;
  }
  /** The referee stops a rival that did not clear the +-1 m box in time; its team carries it away (20 s). */
  function removeRival(a, t) {
    if (!a || a.mode === 'gone') return;
    a.mode = 'wait'; a.until = t + 20; a.next = 'removed'; a.failed = true; a.v = 0; stats.rivalsPickedUp++;
  }
  /** Rival robots currently blocked by us (for the traffic-block rule). */
  function blockedByUs(t) { return robots.filter((a) => a.blockedBy === 'us').map((a) => ({ team: a.team, since: a.blockedT, wait_s: t - a.blockedT, a })); }

  /* ---------- statics: artificial obstacles ---------- */
  function addStatic(kind, x, y, yaw) { const a = addAgent({ type: kind, x, y, yaw: yaw || 0 }); const z = (ctx.world.terrain(x, y) || 0) + a.K.h / 2; ctx.ray.move(a.prim, x, y, z, a.yaw); return a; }
  // Escort 3 m behind, referee 4 m behind-left of the robot (realism competition_agents, estimates).
  function addCrew() {
    const fx = -R.s, fy = R.c;
    for (const [k, back, side] of [['escort', escortBehind, 400], ['judge', judgeDist, -1500]]) {
      if (crew[k]) continue;
      addAgent({ type: k, x: R.x - fx * back + R.c * side, y: R.y - fy * back + R.s * side, yaw: R.psi });
    }
  }

  /* ---------- rendering (instanced) ---------- */
  const group = new THREE.Group(); group.name = 'race-actors'; ctx.scene.add(group);
  const geo = {
    body: new THREE.CylinderGeometry(0.17, 0.22, 1, 10).rotateX(Math.PI / 2).translate(0, 0, 0.5),
    head: new THREE.SphereGeometry(0.5, 10, 8),
    box: new THREE.BoxGeometry(1, 1, 1).translate(0, 0, 0.5)
  };
  const mat = new THREE.MeshLambertMaterial({ color: 0xffffff });
  function inst(g, n, name) { const m = new THREE.InstancedMesh(g, mat, n); m.name = name; m.count = 0; m.frustumCulled = false; m.instanceMatrix.setUsage(THREE.DynamicDrawUsage); m.setColorAt(0, new THREE.Color(1, 1, 1)); group.add(m); return m; }
  const IM = { body: inst(geo.body, 110, 'person'), head: inst(geo.head, 110, 'head'), box: inst(geo.box, 120, 'boxes') };
  const _m = new THREE.Matrix4(), _q = new THREE.Quaternion(), _p = new THREE.Vector3(), _s = new THREE.Vector3(), _c = new THREE.Color(), _e = new THREE.Euler();
  const SHIRTS = [0x3d6fb0, 0xb04a3d, 0x4f8a4a, 0x8a6bb0, 0xd0a040, 0x444444, 0xc7c2b5, 0x2e8c8c];
  function put(mesh, i, x, y, z, yaw, sx, sy, sz, col) {
    _e.set(0, 0, yaw); _q.setFromEuler(_e); _m.compose(_p.set(x, y, z), _q, _s.set(sx, sy, sz));
    mesh.setMatrixAt(i, _m); mesh.setColorAt(i, _c.set(col));
  }
  function render() {
    let nb = 0, nh = 0, nx = 0;
    const person = (a, col, hgt, lean) => {
      const z = ctx.world.terrain(a.x, a.y) || 0, h = hgt || a.K.h;
      put(IM.body, nb++, a.x, a.y, z + (lean || 0), a.yaw, 1000 * 1.0, 1000 * 1.0, h - 240, col);
      put(IM.head, nh++, a.x, a.y, z + (lean || 0) + h - 120, a.yaw, 230, 230, 240, 0xe0b890);
    };
    for (const a of [...agents, ...statics, ...robots, crew.judge, crew.escort]) {
      if (!a || !a.alive || nb >= 108 || nx >= 118) continue;
      const z = ctx.world.terrain(a.x, a.y) || 0, K = a.K;
      if (a.type === 'walker' || a.type === 'jogger' || a.type === 'skater' || a.type === 'figurant') person(a, SHIRTS[a.id % SHIRTS.length]);
      else if (a.type === 'judge') person(a, 0xf08a24);
      else if (a.type === 'escort') person(a, 0x1f5fa8);
      else if (a.type === 'cyclist') { put(IM.box, nx++, a.x, a.y, z + 250, a.yaw, 120, K.l, 600, 0x333333); person(a, SHIRTS[a.id % SHIRTS.length], 1050, 600); }
      else if (a.type === 'dog') put(IM.box, nx++, a.x, a.y, z + 150, a.yaw, K.w, K.l, 400, a.id % 2 ? 0x8a5a2b : 0x2b2b2b);
      else if (a.type === 'stroller') { put(IM.box, nx++, a.x, a.y, z + 250, a.yaw, K.w, K.l * 0.7, 700, 0x5a6a8a); const fx = -Math.sin(a.yaw), fy = Math.cos(a.yaw); person({ ...a, x: a.x - fx * 700, y: a.y - fy * 700 }, SHIRTS[(a.id + 3) % SHIRTS.length]); }
      else if (a.type === 'robot') { put(IM.box, nx++, a.x, a.y, z + 120, a.yaw, K.w, K.l, 420, 0x3a3f47); put(IM.box, nx++, a.x, a.y, z + 540, a.yaw, 160, 160, 380, [0xd94c4c, 0x4cd9a0, 0xd9c84c, 0x4c8cd9][a.team % 4]); }
      else if (a.type === 'box') put(IM.box, nx++, a.x, a.y, z, a.yaw, K.w, K.l, K.h, 0xc9a36a);
      else if (a.type === 'fence') put(IM.box, nx++, a.x, a.y, z, a.yaw, K.w, K.l, K.h, 0xd23c2c);
    }
    IM.body.count = nb; IM.head.count = nh; IM.box.count = nx;
    for (const m of Object.values(IM)) { m.instanceMatrix.needsUpdate = true; if (m.instanceColor) m.instanceColor.needsUpdate = true; }
  }
  function snapshot(maxDist) {
    const out = [];
    for (const a of [...agents, ...robots, ...statics]) if (a.alive && Math.hypot(a.x - R.x, a.y - R.y) < maxDist) out.push([Math.round(a.x), Math.round(a.y), TYPE_CODE[a.type] || 0]);
    return out;
  }
  /** Inspection list of actors within maxDist mm of our robot (tests and debugging; not used per tick). */
  function inspect(maxDist) {
    const out = [];
    for (const a of [...agents, ...robots, ...statics]) {
      const d = Math.hypot(a.x - R.x, a.y - R.y);
      if (a.alive && d < maxDist) out.push({ type: a.type, name: a.K && a.K.name, d_m: +(d / 1000).toFixed(2), v: +(a.v || 0).toFixed(2), react: a.react || null, free: !!a.free, detour: !!a.detour, stuck_s: +(a.stuckT || 0).toFixed(1), outcome: a.outcome });
    }
    return out.sort((p, q) => p.d_m - q.d_m);
  }
  function dispose() {
    ctx.world.removeSource('race-actors');
    ctx.scene.remove(group);
    for (const m of Object.values(IM)) m.dispose();
    for (const g of Object.values(geo)) g.dispose();
    mat.dispose();
  }

  return {
    source, tick, render, setRobot, dispose, snapshot, inspect, blockedByUs, usHeld, nearestRival, removeRival, addStatic, addCrew, spawnRobots, clearance,
    get crew() { return crew; }, get agents() { return agents; }, get robots() { return robots; }, get statics() { return statics; },
    stats: () => ({ ...stats, alive: agents.length, robots: robots.filter((r) => r.mode !== 'gone').length, statics: statics.length }),
    kindName: (t) => (KIND[t] ? KIND[t].name : t)
  };
}
export const TYPE_CODE = { walker: 1, jogger: 2, cyclist: 3, skater: 4, dog: 5, stroller: 6, robot: 7, figurant: 8, box: 9, fence: 10 };
