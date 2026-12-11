// sim/race/pilot.js - "hakem test pilotu": a minimal truth-pose driver for the race module.
//
// It exists only so the referee, the actors and the report can be exercised when sim/autonomy.js is
// missing (or with the #pilot=1 flag). It is NOT a model of our robot: it reads the true pose
// (robot.pose()), has no GNSS/IMU/camera noise, plans on the course graph with Dijkstra and follows the
// route with pure pursuit, keeping right. Obstacles are seen with a 5-ray forward fan through ctx.ray
// (proxy rays only) unless the scenario disables it (lidar failure). Every report marks the driver as
// 'test-pilot'. Commands are sent from tick:pre (tick:control is reserved for autonomy, CONTRACT 3.1).
import { clamp, wrapPi, psiOf, makePolyline, pointAt, project, route, nearestNode } from './util.js';

/**
 * @param ctx sim3d ctx
 * @param o { G (wrapGraph or null), vmax (m/s), lane_m (keep-right offset), sensing (bool), arriveR_mm, zoneArriveR_mm (signal when
 *            blocked inside this radius), onArrived(zone) }
 */
export function createPilot(ctx, o) {
  const st = { mode: 'idle', zone: null, target: null, pl: null, s: 0, waitT: 0, shiftUntil: -1, arrived: false, dist_mm: 0, replans: 0, waits: 0, lastLog: '' };
  const vmax = clamp(+o.vmax || 0.8, 0.1, 2.5), lane = (o.lane_m === undefined ? 0.5 : +o.lane_m) * 1000;
  const P = {};
  let ext = null;

  /** Plan to a point (mm) and announce `zone` ('L'|'U'|'S') on arrival. */
  function goTo(target, zone) {
    const p = ctx.robot.pose();
    ext = ctx.robot.extents();
    let pts = null;
    if (o.G) {
      const a = nearestNode(o.G, p.x, p.y, true), b = nearestNode(o.G, target.x, target.y, true);
      let r = a && b ? route(o.G, a.id, b.id) : null;
      if (!r && a && b) r = route(o.G, a.id, b.id, { inAreaOnly: false });
      if (r) {
        // keep the route from our projection onto its first segments onward (we may be past the nearest node)
        const pl0 = makePolyline(r.pts), pj = project(pl0, p.x, p.y, 0, 6);
        pts = [];
        for (let i = 0; i < pl0.n; i++) if (pl0.cum[i] > pj.s + 300) pts.push([pl0.xs[i], pl0.ys[i]]);
        if (!pts.length) pts = [[target.x, target.y]];
      }
    }
    if (!pts) pts = [[target.x, target.y]];
    pts.unshift([p.x, p.y]);
    const last = pts[pts.length - 1];
    if (Math.hypot(last[0] - target.x, last[1] - target.y) > 1000) pts.push([target.x, target.y]);
    st.pl = makePolyline(pts); st.s = 0; st.mode = 'drive'; st.zone = zone; st.target = { x: target.x, y: target.y }; st.arrived = false; st.replans++;
    P.seg = 0;
  }
  function hold() { st.mode = 'idle'; ctx.robot.setCmd(0, 0); }
  function stop() { st.mode = 'stopped'; ctx.robot.clearCmd(); }

  // Nearest obstacle (mm, along the heading) inside our own driving corridor, from a 7-ray fan 0.4 m above
  // the ground; hits beside the corridor do not block, so the pilot can pass obstacles. Infinity = clear.
  function obstacleAhead(p) {
    if (o.sensing === false) return Infinity;
    const fwd = (ext ? ext.y1 : 300) + 30, ox = p.x - Math.sin(p.yaw) * fwd, oy = p.y + Math.cos(p.yaw) * fwd, oz = (p.z || 0) + 400;
    const half = (ext ? Math.max(-ext.x0, ext.x1) : 350) + 150;
    let best = Infinity;
    for (let i = -3; i <= 3; i++) {
      const a = i * 0.16, dx = -Math.sin(p.yaw + a), dy = Math.cos(p.yaw + a);
      const h = ctx.ray.cast(ox, oy, oz, dx, dy, 0, 3500, { self: false, ground: false });
      if (h && Math.abs(h.d * Math.sin(a)) < half) best = Math.min(best, h.d * Math.cos(a));
    }
    return best;
  }

  function tick(t, dt) {
    if (st.mode !== 'drive' || !st.pl) return;
    const p = ctx.robot.pose(), v0 = ctx.robot.state().v;
    const pj = project(st.pl, p.x, p.y, Math.max(0, P.seg - 2), P.seg + 40);
    st.s = Math.max(st.s, pj.s);
    const rem = st.pl.len - st.s, dTarget = Math.hypot(st.target.x - p.x, st.target.y - p.y);
    if (dTarget < (o.arriveR_mm || 2500) && (rem < 3000 || dTarget < 1200)) {
      ctx.robot.setCmd(0, 0);
      if (Math.abs(v0) < 0.03 && !st.arrived) { st.arrived = true; st.mode = 'idle'; if (o.onArrived) o.onArrived(st.zone, t); }
      return;
    }
    const Ld = 1500 + Math.abs(v0) * 1000;
    const la = pointAt(st.pl, Math.min(st.pl.len, st.s + Ld), P);
    // keep right; after a long wait overtake on the left for a while (rules traffic_rules.right_of_way)
    const off = t < st.shiftUntil ? -1200 : lane;
    const tx = la.x + la.ty * off * (st.s + Ld < st.pl.len - 2000 ? 1 : 0), ty = la.y - la.tx * off * (st.s + Ld < st.pl.len - 2000 ? 1 : 0);
    const alpha = wrapPi(psiOf(tx - p.x, ty - p.y) - p.yaw), dist = Math.hypot(tx - p.x, ty - p.y) / 1000;
    let v = vmax * clamp(1 - Math.abs(alpha) / 1.2, 0.25, 1), w;
    v = Math.min(v, Math.sqrt(2 * 0.4 * Math.max(0, rem / 1000 - 0.5)) + 0.1);
    const ob = obstacleAhead(p);
    // blocked (e.g. another robot parked on the goal node) but already well inside the goal zone: stop and signal
    if (ob < 1500 && dTarget < (o.zoneArriveR_mm || 0)) {
      ctx.robot.setCmd(0, 0);
      if (Math.abs(v0) < 0.03 && !st.arrived) { st.arrived = true; st.mode = 'idle'; if (o.onArrived) o.onArrived(st.zone, t); }
      return;
    }
    if (ob < 900 + Math.abs(v0) * 900) {
      v = 0;
      if (!st.waitT) { st.waitT = t; st.waits++; }
      if (t - st.waitT > 8 && t > st.shiftUntil) { st.shiftUntil = t + 12; st.waitT = 0; }
    } else { st.waitT = 0; if (ob < 2500) v *= 0.5; }
    if (Math.abs(alpha) > 1.1) { v = 0; w = Math.sign(alpha) * 0.7; } else w = 2 * v * Math.sin(alpha) / Math.max(0.5, dist);
    // blocked: turn on the spot toward the (possibly shifted) lookahead so the corridor can clear
    if (v === 0 && Math.abs(alpha) <= 1.1) w = clamp(alpha * 1.2, -0.5, 0.5);
    ctx.robot.setCmd(v, w);
  }
  /** Repeat-delivery policy: repeat when the time left covers the remaining legs with a 25 % margin (estimate). */
  function decide(timeLeft_s, legs_m) { return timeLeft_s > 1.25 * (legs_m / Math.max(0.2, vmax * 0.85)) + 60; }

  return { goTo, hold, stop, tick, decide, state: () => ({ ...st, pl: undefined, target: st.target }), report: () => ({ driver: 'test-pilot', truth_pose: true, vmax, lane_m: lane / 1000, sensing: o.sensing !== false, replans: st.replans, waits: st.waits }) };
}
