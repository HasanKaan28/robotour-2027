// sim/autonomy/stack.js
// Our autonomous stack as it would run on the Jetson: no THREE, no DOM, no truth.
// Inputs are only the sensor records (sensors.js), the OSM routing graph, the robot's CAD geometry
// (footprint, track, sensor mounts) and the QR strings. Output: a (v, ω) command per 50 Hz tick and
// mission events (arrival signal, repeat decision, voluntary stop).
//
// Pipeline
//   EKF       state [x, y, ψ, δ, bx, by]  (m, rad): position, heading, IMU yaw offset (game rotation
//             vector has no north), GNSS bias (Gauss-Markov). Predict: wheel odometry. Updates: IMU yaw
//             (ψ + δ), GNSS position (x + bx, y + by) with latency compensation, GNSS course, camera lane
//             offset/heading against the planned OSM edge (map matching, makes the bias observable).
//   Planner   A* on in-area OSM edges (RouteGraph), start/goal projected on edges; edge penalties on replans.
//   Control   pure pursuit on the route offset to the right (keep right), speed profile (bends, junctions,
//             approach, uncertainty, lane loss), obstacle-aware arc selection (DWA-lite) inside the path
//             corridor; never leaves the path to avoid (off-path = −5 and the attempt ends).
//   Behaviour leave start (GNSS heading alignment), go, junction, approach/arrive, wait for keg, unload,
//             repeat decision, return; recovery: wait for pedestrians, back up, re-plan, re-localise; give up
//             with a voluntary stop (0 points) instead of driving off the path.
//
// Everything that is a tuning value comes from Params ("stack.*" = team estimates).

import { wrap, yawOf, leftOffset, D2R, R2D, parseQR, Route } from './geom.js';

/** Turkish labels for behaviours (UI and HUD). */
export const BEH_TR = {
  bosta: 'boşta', bekle_qr: 'yükleme QR bekleniyor', qr_oku: 'QR okunuyor', konum_bekle: 'GNSS konumu bekleniyor',
  hizalama: 'başlangıç: yön hizalama', git: 'yolda', kavsak: 'kavşak', yanasma: 'hedefe yanaşma',
  engel_bekle: 'engel / yaya bekleniyor', kacinma: 'yol içinde kaçınma', geri: 'geri çekiliyor', yeniden_planla: 'yeniden planlama',
  yeniden_konum: 'yeniden konumlanma', yuk_bekle: 'yükleme bekleniyor', bosaltma_bekle: 'boşaltma bekleniyor',
  donus: 'servis alanına dönüş', bitti: 'görev bitti', vazgecti: 'gönüllü durdu', ariza: 'arıza (Jetson yeniden başlıyor)',
  acil_stop: 'acil stop', sensor_bekle: 'sensör verisi bekleniyor', durdu: 'durduruldu', yerinde_don: 'yerinde dönüş', sikisti: 'sıkıştı'
};

/**
 * Speckle filter (rain drops, dust): a return nearer than 2 m needs an adjacent beam at a similar range. Real
 * objects that close span several 0.72° beams (a 5 cm pole at 1.5 m covers about 2.6).
 */
function speckle(R, i) {
  const r = R[i]; if (!(r < 2)) return false;
  const N = R.length, rp = R[(i + N - 1) % N], rn = R[(i + 1) % N];
  return !(Math.abs(rp - r) < 0.12 || Math.abs(rn - r) < 0.12);
}

const GOAL_TR = { L: 'yükleme', U: 'boşaltma', S: 'servis alanı' };

/* ------------------------------- EKF ------------------------------- */
class EKF {
  constructor() {
    this.x = new Float64Array(6); this.P = new Float64Array(36);
    this.ph = new Float64Array(6); this.H = new Float64Array(6); this.H2 = new Float64Array(6);
    this.ok = false; this.resets = 0;
  }
  setDiag(d) { this.P.fill(0); for (let i = 0; i < 6; i++) this.P[i * 7] = d[i]; }
  /** Odometry predict. q = { pos (m²/m), yaw (rad²/s), drift (rad²/s), bsd (m), btau (s) } */
  predict(v, w, dt, q) {
    const x = this.x, P = this.P, s = Math.sin(x[2]), c = Math.cos(x[2]);
    x[0] += -v * s * dt; x[1] += v * c * dt; x[2] = wrap(x[2] + w * dt);
    const phi = Math.exp(-dt / q.btau); x[4] *= phi; x[5] *= phi;
    const a = -v * c * dt, b = -v * s * dt;
    // P = F P Fᵀ with F = I + a e0e2ᵀ + b e1e2ᵀ, F44 = F55 = φ
    for (let j = 0; j < 6; j++) { P[j] += a * P[12 + j]; P[6 + j] += b * P[12 + j]; P[24 + j] *= phi; P[30 + j] *= phi; }
    for (let i = 0; i < 6; i++) { const r = i * 6; P[r] += a * P[r + 2]; P[r + 1] += b * P[r + 2]; P[r + 4] *= phi; P[r + 5] *= phi; }
    const d = Math.abs(v) * dt, qa = q.pos * d + 1e-8;   // along-track odometry noise
    P[0] += qa * s * s + 1e-8; P[7] += qa * c * c + 1e-8; P[1] -= qa * s * c; P[6] -= qa * s * c;
    P[14] += q.yaw * dt; P[21] += q.drift * dt;
    const qb = q.bsd * q.bsd * (1 - phi * phi); P[28] += qb; P[35] += qb;
  }
  /** Scalar update; returns false when gated out (|y| > gate σ). */
  update1(H, y, R, gate) {
    const P = this.P, ph = this.ph, x = this.x;
    let S = R;
    for (let i = 0; i < 6; i++) { let v = 0; for (let j = 0; j < 6; j++) v += P[i * 6 + j] * H[j]; ph[i] = v; }
    for (let i = 0; i < 6; i++) S += H[i] * ph[i];
    if (!(S > 0)) return false;
    if (gate && y * y > gate * gate * S) return false;
    for (let i = 0; i < 6; i++) x[i] += ph[i] / S * y;
    for (let i = 0; i < 6; i++) for (let j = 0; j < 6; j++) P[i * 6 + j] -= ph[i] * ph[j] / S;
    x[2] = wrap(x[2]); x[3] = wrap(x[3]);
    return true;
  }
  /** Mahalanobis² of a 2D measurement (H1,H2 rows, innovations y1,y2, iid variance R). */
  maha2(H1, H2, y1, y2, R) {
    const P = this.P; let s11 = R, s22 = R, s12 = 0;
    for (let i = 0; i < 6; i++) for (let j = 0; j < 6; j++) { const p = P[i * 6 + j]; s11 += H1[i] * p * H1[j]; s22 += H2[i] * p * H2[j]; s12 += H1[i] * p * H2[j]; }
    const det = s11 * s22 - s12 * s12; if (!(det > 0)) return Infinity;
    return (y1 * y1 * s22 - 2 * y1 * y2 * s12 + y2 * y2 * s11) / det;
  }
  finite() { for (let i = 0; i < 6; i++) if (!isFinite(this.x[i])) return false; for (let i = 0; i < 36; i++) if (!isFinite(this.P[i])) return false; return true; }
  symmetrize() { const P = this.P; for (let i = 0; i < 6; i++) for (let j = i + 1; j < 6; j++) { const m = (P[i * 6 + j] + P[j * 6 + i]) / 2; P[i * 6 + j] = P[j * 6 + i] = m; } }
  posSd() { return Math.sqrt(Math.max(0, this.P[0] + this.P[7])); }
}

/* ------------------------------ Stack ------------------------------ */
export class Stack {
  /**
   * @param P     Params
   * @param map   { graph: RouteGraph|null, fromLatLon(lat, lon) -> [xm, ym] | null, homeQR: string|null }
   * @param robot { foot: {x0,x1,y0,y1} m (robot frame), track_m, accCore (m/s², core decel without hard brake) }
   * @param emit  (type, data) => void   ('arrived' | 'decision' | 'stop' | 'status')
   */
  constructor(P, map, robot, emit) {
    this.P = P; this.map = map; this.robot = robot; this.emit = emit || (() => {});
    this.ekf = new EKF();
    this.obs = new Float64Array(2 * 520); this.nObs = 0;   // obstacle points, est world frame (m)
    this.son = [];                                         // confirmed sonar points
    this.gnssCloud = new Float64Array(2 * 600); this.gnssN = 0; this.gnssI = 0;
    this.hist = new Float64Array(3 * 64); this.histI = 0; this.histN = 0;   // est (t, x, y) for latency compensation
    this.laneBuf = [];
    this.cmd = { v: 0, w: 0 };
    this._pr = {}; this._at = {};
    this.reset();
  }

  cfg() {
    const g = (k, d) => this.P.get(k, d);
    const S = this.P.stack;
    this.K = {
      ...S,
      a_max: g('drive.planner_limits_default.a_max_mps2', 0.5), decel: g('drive.planner_limits_default.decel_max_mps2', 0.8),
      a_lat: g('drive.planner_limits_default.lat_accel_max_mps2', 0.3), v_limit_rules: 2.5,
      v_max: g('drive.planner_limits_default.v_max_mps', 1.2),   // planner cap (race "Ek testler" vmax)
      sonar_half_beam: g('sonar.beam_full_angle_deg', 60) / 2 * D2R, sonar_rmax: g('sonar.range_max_m', 4.5),
      conf_min: g('camera.confidence_model.conf_min', 0.6), lat0: g('camera.confidence_model.lat0_m', 0.05), lat1: g('camera.confidence_model.lat1_m', 0.25),
      q: { pos: S.ekf_odom_sd_per_sqrt_m ** 2, yaw: (S.ekf_yawrate_sd_dps * D2R) ** 2, drift: (S.ekf_imu_drift_deg_per_min / 60 * D2R) ** 2 * 60, bsd: S.ekf_gnss_bias_sd_m, btau: S.ekf_gnss_bias_tau_s }
    };
    const f = this.robot.foot;
    this.halfW = Math.max(Math.abs(f.x0), Math.abs(f.x1));
  }

  reset() {
    this._fresh = {}; this._imu = null; this._odom = null;
    this.cfg();
    this.t = 0; this.t0 = 0; this.mode = 'idle'; this.beh = 'bosta'; this.phase = 'idle'; this.delivery = 1;
    this.goals = { L: null, U: null, S: null }; this.loaded = false; this.unloaded = false; this.qrPending = [];
    this.route = null; this.goalKey = null; this.s = 0; this.bestRemain = Infinity; this.bestT = 0;
    this.ekf.ok = false; this.ekf.resets = 0; this.headingOk = false; this.align = null; this.initFixes = [];
    this.v = 0; this.w = 0; this.cmd.v = 0; this.cmd.w = 0;
    this.timer = 0; this.blindT = 0; this.laneDist = 0; this.laneTimes = []; this.legReplans = 0; this.lastBlock = null; this.waitT = 0; this.backup = null; this.stuckT = 0; this.laneLostT = 0; this.laneOk = false; this.laneUsed = 0; this.laneRej = 0;
    this.lastLane = null; this.target = null; this.freeD = Infinity; this.decided = false;
    this.gnssRej = 0; this.gnssRejRun = 0; this.gnssUsed = 0; this.badPosT = 0;
    this.counts = { replans: 0, stops: 0, backups: 0, relocs: 0, stuck: 0, ekf_resets: 0, lane_updates: 0, lane_rejected: 0, gnss_rejected: 0, plans: 0, rotations: 0 };
    this.events = []; this.stopReason = null; this.arrivals = []; this.decision = null; this.faultT = 0;
    this.nObs = 0; this.son.length = 0; this.gnssN = 0; this.gnssI = 0; this.histN = 0; this.laneBuf.length = 0;
    this.lastOdom = { v: 0, w: 0 }; this.odomDist = 0; this.movingT = 0; this.ctrlN = 0; this.planFail = 0;
    this.behT = {}; this.behStart = 0;
  }

  /* ---------------------------- commands ---------------------------- */
  start(t) {
    this.reset(); this.t = t; this.t0 = t; this.mode = 'run'; this.phase = 'toL'; this.setBeh('bekle_qr');
    if (this.map.homeQR) this.goals.S = this.goalFromQR(this.map.homeQR);
  }
  stop(reason) { this.mode = 'stopped'; this.setBeh(reason === 'estop' ? 'acil_stop' : reason === 'completed' ? 'bitti' : 'durdu'); this.stopReason = this.stopReason || reason || 'stop'; this.cmd.v = this.cmd.w = 0; }
  estop() { this.stop('estop'); }
  /** Brown-out: Jetson reboots; the mission state is assumed to be persisted on disk and resumed. */
  fault(seconds) { if (this.mode === 'stopped' || this.mode === 'idle') return; this.prevMode = this.mode === 'fault' ? this.prevMode : this.mode; this.mode = 'fault'; this.setBeh('ariza'); this.faultT = seconds; this.cmd.v = this.cmd.w = 0; }
  goalFromQR(qr) {
    const g = parseQR(qr); if (!g) return null;
    const xy = this.map.fromLatLon ? this.map.fromLatLon(g.lat, g.lon) : null;
    return xy ? { x: xy[0], y: xy[1], qr: String(qr) } : null;
  }
  /** A decoded QR string arrives from the camera (or manual entry for L). */
  onQR(qr, kind) {
    const g = this.goalFromQR(qr);
    this.log('qr', { kind, ok: !!g });
    if (!g) return false;
    if (kind === 'L') { this.goals.L = g; if (this.beh === 'bekle_qr' || this.beh === 'qr_oku') this.setBeh(this.ekf.ok ? 'git' : 'konum_bekle'); }
    else if (kind === 'U') this.goals.U = g;
    else if (kind === 'S') this.goals.S = g;
    return true;
  }
  loadDone() { this.loaded = true; this.log('load_done', {}); }
  unloadDone() { this.unloaded = true; this.log('unload_done', {}); }

  setBeh(b) {
    if (this.beh === b) return;
    this.behT[this.beh] = (this.behT[this.beh] || 0) + (this.t - this.behStart);
    this.beh = b; this.behStart = this.t;
    this.emit('status', null);
  }
  log(type, data) { if (this.events.length < 400) this.events.push({ t: +(this.t - this.t0).toFixed(2), type, ...data }); }

  /* ---------------------------- estimation -------------------------- */
  initFromGnss(fx, fy, t) {
    const e = this.ekf, x = e.x, K = this.K, sb2 = K.ekf_gnss_bias_sd_m ** 2, sw2 = K.ekf_gnss_white_sd_m ** 2;
    x[0] = fx; x[1] = fy; x[4] = 0; x[5] = 0;
    const keepYaw = this.headingOk;
    if (!keepYaw) { x[2] = 0; x[3] = 0; }
    const P = e.P, p22 = P[14], p33 = P[21], p23 = P[15];
    e.setDiag([sb2 + sw2, sb2 + sw2, keepYaw ? p22 : 1, keepYaw ? p33 : 1, sb2, sb2]);
    if (keepYaw) { P[15] = P[20] = p23; }
    P[4] = P[24] = -sb2; P[11] = P[31] = -sb2;   // x = z − b: position and bias are anti-correlated
    e.ok = true; this.histN = 0;
    this.log('ekf_init', { x: +fx.toFixed(1), y: +fy.toFixed(1) });
    void t;
  }

  /** Heading known: set ψ (and δ from the current IMU yaw) with variance varPsi. */
  setHeading(psi, varPsi, imuYaw) {
    const e = this.ekf, x = e.x, P = e.P;
    x[2] = wrap(psi);
    for (let i = 0; i < 6; i++) { P[2 * 6 + i] = P[i * 6 + 2] = 0; P[3 * 6 + i] = P[i * 6 + 3] = 0; }
    P[14] = varPsi;
    if (imuYaw !== null && imuYaw !== undefined) { x[3] = wrap(imuYaw - psi); P[21] = varPsi + (0.5 * D2R) ** 2; P[15] = P[20] = -varPsi; }
    else { x[3] = 0; P[21] = 1; }
    this.headingOk = true;
  }

  estAt(t) {
    // est (x, y) at time t from the history ring (nearest sample); falls back to now
    let best = -1, bd = Infinity;
    for (let k = 0; k < this.histN; k++) { const j = k * 3, d = Math.abs(this.hist[j] - t); if (d < bd) { bd = d; best = j; } }
    return best >= 0 && bd < 0.05 ? [this.hist[best + 1], this.hist[best + 2]] : [this.ekf.x[0], this.ekf.x[1]];
  }

  odomVW(S) {
    const K = this.K, o = this._odom;
    if (!K.use_odom || !o) return [this.cmd.v, this.cmd.w];
    const k = 1 / (1 + K.odom_bias_corr), tr = this.robot.track_m || 0.53;
    return [(o.v_left_mps + o.v_right_mps) / 2 * k, (o.v_right_mps - o.v_left_mps) / tr * k];
  }

  estimate(dt, S) {
    const K = this.K, e = this.ekf, x = e.x;
    const [v, w] = this.odomVW(S);
    this.lastOdom.v = v; this.lastOdom.w = w; this.odomDist += Math.abs(v) * dt; this.laneDist += Math.abs(v) * dt;
    const imu = K.use_imu && this._imu ? this._imu : null;
    const imuYaw = imu ? imu.yaw_deg * D2R : null;
    // GNSS record (if any) in local metres
    let fx = null, fy = null, g = null;
    if (K.use_gnss && S.gnssNew && S.gnss && S.gnss.fix) {
      g = S.gnss;
      const xy = g.lat !== null && this.map.fromLatLon ? this.map.fromLatLon(g.lat, g.lon) : [g.x_m, g.y_m];
      fx = xy[0]; fy = xy[1];
      this.gnssCloud[this.gnssI * 2] = fx; this.gnssCloud[this.gnssI * 2 + 1] = fy;
      this.gnssI = (this.gnssI + 1) % 600; this.gnssN = Math.min(600, this.gnssN + 1);
    }
    if (!e.ok) {
      if (fx !== null) {
        this.initFixes.push([fx, fy]);
        if (this.initFixes.length >= 5) {
          const n = this.initFixes.length; let sx = 0, sy = 0; for (const p of this.initFixes) { sx += p[0]; sy += p[1]; }
          this.initFromGnss(sx / n, sy / n, this.t); this.initFixes.length = 0;
          if (K.imu_mode === 'rv9' && imuYaw !== null) this.setHeading(imuYaw, (5 * D2R) ** 2, null);
        }
      } else if (!K.use_gnss && this.map.home && this.t - this.t0 > 2) {
        // no GNSS: the team knows the robot starts near the Home QR (dead reckoning only, large prior)
        this.initFromGnss(this.map.home.x, this.map.home.y, this.t); this.ekf.P[0] = this.ekf.P[7] = 100;
      }
      return;
    }
    // before the heading is known the position is not propagated (only its uncertainty grows)
    if (this.headingOk) e.predict(v, w, dt, K.q);
    else { e.predict(0, w, dt, K.q); e.P[0] += 0.01 * Math.abs(v); e.P[7] += 0.01 * Math.abs(v); }
    // IMU yaw: z = ψ + δ (game vector: δ is the unknown boot offset)
    if (imuYaw !== null && this.headingOk) {
      const H = e.H; H.fill(0); H[2] = 1; H[3] = 1;
      e.update1(H, wrap(imuYaw - x[2] - x[3]), (K.ekf_imu_sd_deg * D2R) ** 2, 0);
    }
    // GNSS position with latency compensation
    if (fx !== null) {
      const [ex, ey] = this.estAt(g.t);
      const zx = fx + (x[0] - ex), zy = fy + (x[1] - ey);
      const H1 = e.H, H2 = e.H2; H1.fill(0); H2.fill(0); H1[0] = 1; H1[4] = 1; H2[1] = 1; H2[5] = 1;
      const R = Math.max(K.ekf_gnss_white_sd_m ** 2, (0.15 * g.hacc_m) ** 2);
      const y1 = zx - x[0] - x[4], y2 = zy - x[1] - x[5];
      if (e.maha2(H1, H2, y1, y2, R) < 18.4) {   // χ²(2) 99.99 %
        e.update1(H1, y1, R, 0);
        const H = e.H; H.fill(0); H[1] = 1; H[5] = 1;
        e.update1(H, zy - x[1] - x[5], R, 0);
        this.gnssRejRun = 0; this.gnssUsed++;
      } else { this.gnssRej++; this.gnssRejRun++; this.counts.gnss_rejected++; }
      // course over ground -> heading (only while driving straight)
      if (g.cog_deg !== null && this.headingOk && Math.abs(v) > 0.6 && Math.abs(w) < 0.1 && v > 0) {
        const H = e.H; H.fill(0); H[2] = 1;
        const sd = Math.atan(0.05 / Math.abs(v)) + 3 * D2R;
        e.update1(H, wrap(-g.cog_deg * D2R - x[2]), sd * sd, 3);
      }
    }
    // camera lane: map matching against the planned edge
    this.laneUpdate(S);
    if (!e.finite()) {
      e.ok = false; this.headingOk = false; this.counts.ekf_resets++; e.resets++; this.log('ekf_reset', {});
      if (this.mode === 'run' || this.mode === 'returning') this.setBeh('konum_bekle');
      return;
    }
    e.symmetrize();
    // history for latency compensation
    const j = this.histI * 3; this.hist[j] = this.t; this.hist[j + 1] = x[0]; this.hist[j + 2] = x[1];
    this.histI = (this.histI + 1) % 64; this.histN = Math.min(64, this.histN + 1);
  }

  laneUpdate(S) {
    const K = this.K, e = this.ekf, x = e.x, c = S.camera;
    this.laneOk = false;
    if (!K.use_camera || !c) return;
    if (!S.camNew) { this.laneOk = !!(this.lastLane && this.lastLane.used && this.t - this.lastLane.t < 0.3); return; }
    this.lastLane = { t: this.t, used: false, rec: c };
    if (!c.mask_ok || c.conf < K.conf_min || !this.route || !this.headingOk || K.lane_gain <= 0) return;
    if (Math.abs(c.heading_err_deg) > K.lane_max_angle_deg) return;
    const pr = this.route.project(x[0], x[1], this.s - 5, this.s + 8, this._pr);
    if (pr.d > pr.half + 2) return;
    // ambiguous right at junctions (the mask merges two paths); the tangent check below rejects the other branch
    for (const js of this.route.junctions) if (pr.s > js - 2.5 && pr.s < js + 1.5) return;
    // align route tangent with the robot direction
    let ty = pr.yaw, off = pr.off;
    if (Math.abs(wrap(x[2] - ty)) > Math.PI / 2) { ty = wrap(ty + Math.PI); off = -off; }
    const camTangent = wrap(x[2] - c.heading_err_deg * D2R);
    if (Math.abs(wrap(camTangent - ty)) > 20 * D2R) { this.counts.lane_rejected++; return; }   // camera sees another path
    // consistency: median of recent lateral readings rejects single false-positive frames
    const L = this.laneBuf; L.push(c.lateral_err_m); if (L.length > 5) L.shift();
    if (L.length >= 3) { const m = L.slice().sort((a, b) => a - b)[L.length >> 1]; if (Math.abs(c.lateral_err_m - m) > 0.35) { this.counts.lane_rejected++; return; } }
    const sl = K.lat0 + K.lat1 * (1 - Math.min(1, c.conf)) + 0.05, gain = K.lane_gain;
    const H = e.H; H.fill(0);
    const nx = -Math.cos(ty), ny = -Math.sin(ty);
    H[0] = nx; H[1] = ny;
    const innov = c.lateral_err_m - off;
    // no covariance reset on persistent gated innovations: tried, it latched onto neighbouring paths under
    // bad GNSS (gnss_kotu scenario) and did more harm than good
    const ok = e.update1(H, innov, (sl / gain) ** 2, 4);
    if (ok) {
      H.fill(0); H[2] = 1;
      const sh = Math.atan(sl / 3) + 2 * D2R;
      e.update1(H, wrap(ty + c.heading_err_deg * D2R - x[2]), (sh / gain) ** 2, 4);
      this.lastLane.used = true; this.laneOk = true; this.laneDist *= 0.85; this.laneTimes.push(this.t); if (this.laneTimes.length > 64) this.laneTimes.shift(); this.counts.lane_updates++;
    } else this.counts.lane_rejected++;
  }

  /* ------------------------------ perception ------------------------ */
  ingestLidar(S) {
    const K = this.K, l = S.lidar;
    if (!K.use_lidar || !S.lidarNew || !l || !l.mount || !this.ekf.ok) return;
    const x = this.ekf.x, [ex, ey] = this.estAt(l.t), psi = x[2];
    const c = Math.cos(psi), s = Math.sin(psi), f = this.robot.foot, m = l.mount, da = (l.dangle_deg || 0.72) * D2R;
    let n = 0;
    for (let i = 0; i < l.ranges_m.length; i++) {
      const r = l.ranges_m[i]; if (!(r < 6)) continue;
      if (speckle(l.ranges_m, i)) { this.counts.speckle = (this.counts.speckle || 0) + 1; continue; }
      const a = m.yaw + i * da, px = m.x + r * Math.cos(a), py = m.y + r * Math.sin(a);
      if (px > f.x0 - 0.05 && px < f.x1 + 0.05 && py > f.y0 - 0.05 && py < f.y1 + 0.05) continue;   // self
      // robot frame (x right, y forward) -> est world: right = (cos ψ, sin ψ), forward = (−sin ψ, cos ψ)
      this.obs[n * 2] = ex + px * c - py * s; this.obs[n * 2 + 1] = ey + px * s + py * c; n++;
      if (n >= 500) break;
    }
    this.nObs = n;
  }

  ingestSonar(S) {
    const K = this.K;
    if (!K.use_sonar || S.sonarNew < 0 || !this.ekf.ok) return;
    const rec = S.sonar[S.sonarNew]; if (!rec) return;
    this.sonarLastT = this.t;
    const st = this._son || (this._son = [{ n: 0, last: null }, { n: 0, last: null }, { n: 0, last: null }]);
    const q = st[rec.id] || (st[rec.id] = { n: 0, last: null });
    const r = rec.range_m;
    // latest reading per sensor for free-space carving (no echo = free up to the maximum range)
    const last = this._sonLast || (this._sonLast = []);
    if (r === null || r >= K.sonar_min_valid_m) last[rec.id] = { r: r === null ? K.sonar_rmax : r, t: this.t, m: rec.mount };
    // blind-zone readings (transducer ringing, < min valid) say nothing either way: skip without resetting the track.
    // A miss resets it only when repeated (single dropouts are common).
    if (r !== null && r < K.sonar_min_valid_m) return;
    if (r === null || r > 2.5) { q.miss = (q.miss || 0) + 1; if (q.miss >= 2) { q.n = 0; q.last = null; } return; }
    q.miss = 0;
    // range-rate consistency: a real obstacle closes at about the robot speed; a ground echo stays constant while driving
    const v = this.lastOdom.v, dtp = q.lastT ? this.t - q.lastT : 0.18;
    const consistent = q.last === null || Math.abs(v) < 0.1 || Math.abs((q.last - r) - v * dtp) < 0.12 + 0.3 * Math.abs(v) * dtp;
    const ground = q.last !== null && Math.abs(v) > 0.2 && Math.abs(q.last - r) < 0.02;
    q.n = consistent && !ground ? q.n + 1 : 0; q.last = r; q.lastT = this.t;
    if (q.n < K.sonar_confirm) return;
    // the echo comes from somewhere on an arc across the beam: place arc points every 5°, then drop the ones that
    // another sonar sees as free space (inside its beam and nearer than its own echo)
    // the arc spans the inner half of the beam: strong echoes come from near the axis, and the full 60° arc makes
    // a pedestrian beside the path look like a wall across it (estimate, tune on the robot)
    const x = this.ekf.x, m = rec.mount, half = K.sonar_half_beam * 0.5, c = Math.cos(x[2]), s = Math.sin(x[2]);
    for (let da = -half; da <= half + 1e-9; da += 5 * D2R) {
      const a = m.yaw + da, px = m.x - Math.sin(a) * r, py = m.y + Math.cos(a) * r;   // robot frame (x right, y fwd)
      let carved = false;
      for (let j = 0; j < last.length && !carved; j++) {
        const L = last[j]; if (!L || j === rec.id || this.t - L.t > 0.4) continue;
        const dx = px - L.m.x, dy = py - L.m.y, dist = Math.hypot(dx, dy), ang = wrap(Math.atan2(-dx, dy) - L.m.yaw);
        if (Math.abs(ang) < K.sonar_half_beam * 0.9 && dist < L.r - 0.15) carved = true;
      }
      if (!carved) this.son.push({ x: x[0] + px * c - py * s, y: x[1] + px * s + py * c, t: this.t });
    }
    if (this.son.length > 400) this.son.splice(0, this.son.length - 400);
  }

  /**
   * Free distance (m) along the route when the robot shifts from lateral offset o0 to d (m, + right of the route)
   * over T metres (smoothstep) and then holds d. Footprint inflated by side_clear (sides) and 0.05 m (front).
   */
  offsetFree(o0, d, D, T = 2.0) {
    const r = this.route, e = this.ekf.x, f = this.robot.foot, m = this.K.side_clear_m;
    const pts = this._pts2 || (this._pts2 = new Float64Array(2 * 540));
    let n = 0;
    const take = (wx, wy) => { if ((wx - e[0]) ** 2 + (wy - e[1]) ** 2 < (D + 2) ** 2 && n < 540) { pts[n * 2] = wx; pts[n * 2 + 1] = wy; n++; } };
    for (let i = 0; i < this.nObs; i++) take(this.obs[i * 2], this.obs[i * 2 + 1]);
    for (const p of this.son) take(p.x, p.y);
    if (!n) return D;
    const x0 = f.x0 - m, x1 = f.x1 + m, y0 = f.y0, y1 = f.y1 + 0.05, at = this._at2 || (this._at2 = {});
    for (let ds = 0; ds <= D + 1e-9; ds += 0.2) {
      const u = Math.min(1, ds / T), sm = u * u * (3 - 2 * u), o = o0 + (d - o0) * sm;
      const dsm = ds < T ? (d - o0) * 6 * u * (1 - u) / T : 0;   // d(offset)/ds
      r.at(Math.min(r.len, this.s + ds), at);
      const psi = at.yaw - Math.atan(dsm);   // + right shift turns the robot right (clockwise = −ψ)
      const px = at.x + Math.cos(at.yaw) * o, py = at.y + Math.sin(at.yaw) * o, c = Math.cos(psi), sn = Math.sin(psi);
      for (let i = 0; i < n; i++) {
        const dx = pts[i * 2] - px, dy = pts[i * 2 + 1] - py, lx = dx * c + dy * sn, ly = -dx * sn + dy * c;
        if (lx > x0 && lx < x1 && ly > y0 && ly < y1) return Math.max(0, ds - 0.2);
      }
    }
    return D;
  }

  /**
   * Free distance (m) along an arc of curvature k (1/m, + left) from the current est pose, using lidar
   * and confirmed sonar points; footprint inflated by side_clear (sides) and 0.05 m (front).
   */
  arcFree(k, D) {
    const e = this.ekf.x, c = Math.cos(e[2]), s = Math.sin(e[2]), f = this.robot.foot, m = this.K.side_clear_m;
    const pts = this._local || (this._local = new Float64Array(2 * 540));
    let n = 0;
    const take = (wx, wy) => {
      const dx = wx - e[0], dy = wy - e[1];
      const rx = dx * c + dy * s, ry = -dx * s + dy * c;   // world -> robot (x right, y forward)
      if (ry < f.y0 - 0.3 || rx * rx + ry * ry > (D + 1.5) ** 2) return;
      pts[n * 2] = rx; pts[n * 2 + 1] = ry; n++;
    };
    for (let i = 0; i < this.nObs; i++) take(this.obs[i * 2], this.obs[i * 2 + 1]);
    for (const p of this.son) if (n < 540) take(p.x, p.y);
    if (!n) return D;
    const x0 = f.x0 - m, x1 = f.x1 + m, y0 = f.y0, y1 = f.y1 + 0.05;
    for (let d = 0; d <= D + 1e-9; d += 0.1) {
      let px, py, th;
      if (Math.abs(k) < 1e-4) { px = 0; py = d; th = 0; } else { th = k * d; px = -(1 - Math.cos(th)) / k; py = Math.sin(th) / k; }
      const ct = Math.cos(th), st = Math.sin(th);
      for (let i = 0; i < n; i++) {
        const dx = pts[i * 2] - px, dy = pts[i * 2 + 1] - py;
        const lx = ct * dx + st * dy, ly = -st * dx + ct * dy;
        if (lx > x0 && lx < x1 && ly > y0 && ly < y1) return Math.max(0, d - 0.1);
      }
    }
    return D;
  }

  /** Can the robot turn in place by `ang` (rad, + left) without touching a point? */
  rotFree(ang) {
    const e = this.ekf.x, f = this.robot.foot, R = Math.max(Math.hypot(f.x0, f.y0), Math.hypot(f.x1, f.y1), Math.hypot(f.x0, f.y1)) + 0.05;
    for (let i = 0; i < this.nObs; i++) if (Math.hypot(this.obs[i * 2] - e[0], this.obs[i * 2 + 1] - e[1]) < R) return false;
    void ang;
    return true;
  }

  rearFree(dist) {
    const e = this.ekf.x, c = Math.cos(e[2]), s = Math.sin(e[2]), f = this.robot.foot;
    for (let i = 0; i < this.nObs; i++) {
      const dx = this.obs[i * 2] - e[0], dy = this.obs[i * 2 + 1] - e[1], rx = dx * c + dy * s, ry = -dx * s + dy * c;
      if (rx > f.x0 - 0.1 && rx < f.x1 + 0.1 && ry < f.y0 && ry > f.y0 - dist - 0.2) return false;
    }
    return true;
  }

  /* ------------------------------ planning -------------------------- */
  plan(key) {
    const goal = this.goals[key], G = this.map.graph, x = this.ekf.x;
    this.goalKey = key; this.s = 0; this.bestRemain = Infinity; this.bestT = this.t; this.freeD = undefined; this.avoiding = false; this.latOff = null; this.blockedNow = false; this.goalOff = 0;
    if (!goal) { this.route = null; return false; }
    this.counts.plans++;
    let r = null;
    if (G && G.ok) {
      const S = G.project(x[0], x[1], 120), Gp = G.project(goal.x, goal.y, 60);
      if (S && Gp) {
        r = G.plan(S, Gp);
        // leave an off-graph start (service area) straight onto the path. Within half width + 2.5 m the robot is
        // most likely ON the path with a GNSS bias: start on the path and let the lane camera correct the estimate.
        if (r && S.d > G.ehalf[S.e] + 2.5) {
          const pts = [[x[0], x[1]], ...r.pts], se = [-1, ...r.segEdge];
          r = new Route(pts, se, [], (e) => (e >= 0 ? G.ehalf[e] : 1.5), r.cost);
          r.junctions = this.junctionsOf(r, G);
        } else if (r) r.junctions = this.junctionsOf(r, G);
      }
    } else r = Route.straight(x[0], x[1], goal.x, goal.y);
    this.route = r;
    if (r && r.n) { const q = r.pts[r.n - 1]; this.goalOff = Math.hypot(q[0] - goal.x, q[1] - goal.y); }
    if (!r) { this.planFail++; this.log('plan_fail', { goal: key }); return false; }
    this.log('plan', { goal: key, len_m: +r.len.toFixed(1) });
    return true;
  }

  junctionsOf(r, G) {
    const out = [];
    for (let i = 0; i < r.n; i++) {
      const p = r.pts[i];
      const k = G.idx.nearest(p[0], p[1], 0.5);
      if (k.i < 0) continue;
      for (let v = 0; v < G.nx.length; v++) if (G.deg[v] >= 3 && Math.abs(G.nx[v] - p[0]) < 0.3 && Math.abs(G.ny[v] - p[1]) < 0.3) { out.push(r.cum[i]); break; }
    }
    return out;
  }

  /** 1σ position error across the current heading (m). */
  sdLat() {
    const x = this.ekf.x, P = this.ekf.P, c = Math.cos(x[2]), sn = Math.sin(x[2]);
    return Math.sqrt(Math.max(0, c * c * P[0] + 2 * c * sn * P[1] + sn * sn * P[7]));
  }

  /** Mark the blocked point 1.5 m ahead on the graph; A* then avoids crossing it (either direction of travel). */
  penaliseHere() {
    const G = this.map.graph;
    if (!this.route || !G) return;
    const at = this.route.at(Math.min(this.route.len, this.s + 1.5), this._at), q = G.project(at.x, at.y, 5);
    if (q && q.e >= 0) { G.blocks.push({ e: q.e, s: q.s }); this.log('block_mark', { edge: q.e }); }
  }

  /* ------------------------------ control --------------------------- */
  /** Pure pursuit + speed profile + on-path lateral-offset obstacle planner. Returns [v, w, proj, remain]; v = null when blocked. */
  follow(dt) {
    const K = this.K, e = this.ekf.x, r = this.route;
    const pr = r.project(e[0], e[1], this.s - 3, this.s + 15, this._pr);
    if (pr.s > this.s - 1) this.s = Math.max(this.s - 0.5, pr.s);
    const remain = Math.max(0, r.len - this.s);
    if (remain < this.bestRemain - 1) { this.bestRemain = remain; this.bestT = this.t; }
    const v0 = Math.max(0, this.v);
    const L = Math.min(K.lookahead_max_m, Math.max(K.lookahead_min_m, K.lookahead_min_m + K.lookahead_k_s * v0));
    // while avoiding, a short lookahead makes the shift happen sooner than the planned smoothstep (conservative)
    const sharp = this.avoiding && this.shiftT < 2;
    const sT = Math.min(r.len, this.s + (this.avoiding ? Math.min(L, sharp ? 0.8 : 1.1) : L)), at = r.at(sT, this._at);
    // keep right inside the corridor; centre on the final metres
    const room = Math.max(0, at.half - this.halfW - K.edge_margin_m);
    const kr = remain < 6 ? 0 : Math.min(K.keep_right_m, room);
    if (this.latOff === undefined || this.latOff === null) this.latOff = kr;
    const off = this.avoiding ? this.latOff : kr;   // + right of the route; obstacle avoidance moves it
    const tx = at.x + Math.cos(at.yaw) * off, ty = at.y + Math.sin(at.yaw) * off;   // right = (cos ψ, sin ψ)
    this.target = { x: tx, y: ty };
    const alpha = wrap(yawOf(tx - e[0], ty - e[1]) - e[2]), Ld = Math.max(0.3, Math.hypot(tx - e[0], ty - e[1]));
    let k = 2 * Math.sin(alpha) / Ld;
    // speed profile
    let v = Math.min(K.v_cruise_mps, K.v_limit_rules, K.v_max);
    if ((K.use_imu && !this._imu) || (K.use_odom && !this._odom)) v = Math.min(v, K.v_approach_mps);   // degraded dead reckoning
    if (K.use_lidar && this.lidarStale) v = Math.min(v, K.v_align_mps);   // sonar-only obstacle sensing: creep
    const turn = r.maxTurnAhead(this.s, 4);
    let nearJ = false; for (const js of r.junctions) if (js > this.s - 2 && js < this.s + 5) nearJ = true;
    if (nearJ || turn > 35 * D2R) v = Math.min(v, K.v_junction_mps);
    v = Math.min(v, Math.sqrt(K.a_lat / Math.max(1e-3, Math.abs(k))));
    v = Math.min(v, Math.max(K.v_approach_mps, Math.sqrt(2 * K.decel * Math.max(0, remain - 0.5))));
    const psd = this.ekf.posSd();
    if (psd > 1.5) v *= 0.7;
    if (K.use_camera && this.t - this.laneLostT > 3 && !this.laneOk) v *= 0.8;
    this.behDrive = remain < 8 ? 'yanasma' : nearJ ? 'kavsak' : 'git';
    // turn in place when the target is far to the side or behind
    if (Math.abs(alpha) > 75 * D2R) {
      this.behDrive = 'yerinde_don';
      // something inside the swept circle (e.g. a robot queuing at the loading point): treat as blocked so the
      // wait -> back up -> re-plan recovery runs (holding still forever only ends in 'ilerleme_yok')
      if (!this.rotFree(alpha)) return [null, null, pr, remain];
      return [0, Math.sign(alpha) * K.w_turn_radps, pr, remain];
    }
    // obstacles (10 Hz decision cached between scans)
    const stopD = (vv) => vv * vv / (2 * Math.min(K.decel, this.robot.accCore)) + vv * 0.15 + K.safety_dist_m;
    if (this.ctrlN % 5 === 0 || this.freeD === undefined) {
      const D = Math.max(3, stopD(v) + 1.5), need = stopD(Math.max(0.3, v));
      const free = this.arcFree(k, D);
      if (!this.avoiding && free >= D) { this.freeD = free; this.blockedNow = false; }
      else {
        // local planner on the path (Frenet candidates): shift sideways to lateral offset d over ~2 m, then hold it.
        // Candidates stay inside the path (edge_margin_m); prefer the keep-right offset, then the
        // smallest shift, then the right side (rules: keep right).
        // the sideways room shrinks with the lateral position uncertainty (2σ)
        const o0 = -pr.off, lim = Math.max(0, pr.half - this.halfW - Math.max(K.edge_margin_m, 2 * this.sdLat()));
        let best = null, bestScore = -Infinity;
        // T = shift length: 2 m normally, 1 m (sharper, slower) when the obstacle is already close
        const tryOff = (d, T) => {
          const f2 = this.offsetFree(o0, d, D, T);
          if (f2 < need) return;
          const score = Math.min(f2, D) / D * 3 - Math.abs(d - kr) * 0.6 - Math.abs(d - (this.avoiding ? this.latOff : o0)) * 0.3 + (d > o0 ? 0.05 : 0) - (T < 2 ? 0.3 : 0);
          if (score > bestScore) { bestScore = score; best = { d, f: f2, T }; }
        };
        tryOff(Math.max(-lim, Math.min(lim, kr)), 2);
        if (!best || best.f < D) for (let d = -lim; d <= lim + 1e-9; d += 0.1) tryOff(d, 2);
        if (!best || best.f < D) for (let d = -lim; d <= lim + 1e-9; d += 0.1) tryOff(d, 1);
        if (!best && free >= need) { this.freeD = free; this.blockedNow = false; }   // no way around yet: keep the lane, slow down towards it
        else if (!best) { this.freeD = 0; this.blockedNow = true; }
        else {
          this.blockedNow = false; this.freeD = best.f;
          this.avoiding = Math.abs(best.d - kr) > 0.05; this.latOff = best.d; this.shiftT = best.T;
        }
      }
    } else this.freeD = Math.max(0, this.freeD - Math.abs(this.v) * dt);
    if (this.blockedNow) return [null, null, pr, remain];   // blocked
    if (this.avoiding) { this.behDrive = 'kacinma'; v = Math.min(v, sharp ? K.v_align_mps : K.v_approach_mps); }
    v = Math.min(v, Math.sqrt(2 * K.decel * Math.max(0, this.freeD - K.safety_dist_m)));
    return [v, v * k, pr, remain];
  }

  rampTo(v, w, dt) {
    const K = this.K;
    const dv = v - this.v, lim = (dv > 0 ? K.a_max : K.decel) * dt;
    this.v += Math.max(-lim, Math.min(lim, dv));
    this.w = w;
    this.cmd.v = this.v; this.cmd.w = this.w;
  }
  halt() { this.v = 0; this.w = 0; this.cmd.v = 0; this.cmd.w = 0; }

  /* ------------------------------ main tick ------------------------- */
  /** Record `rec` if its timestamp changed within the last maxAge s, else null (logs the loss once). */
  fresh(rec, key, t, maxAge = 0.25) {
    if (!rec) return null;
    const F = this._fresh || (this._fresh = {});
    if (!(key + 'At' in F) || F[key] !== rec.t) { if (F[key + 'Lost']) { F[key + 'Lost'] = false; this.log('sensor_back', { dev: key }); } F[key] = rec.t; F[key + 'At'] = t; }
    if (t - F[key + 'At'] > maxAge) { if (!F[key + 'Lost']) { F[key + 'Lost'] = true; this.log('sensor_lost', { dev: key }); } return null; }
    return rec;
  }

  tick(t, dt, S) {
    this.t = t;
    if (this.mode === 'idle' || this.mode === 'stopped') { this.halt(); return this.cmd; }
    if (this.mode === 'fault') {
      this.halt(); this.faultT -= dt;
      if (this.faultT <= 0) {
        // the stack restarts: estimator from scratch, mission state resumed
        this.mode = this.prevMode || 'run'; this.ekf.ok = false; this.headingOk = false; this.initFixes.length = 0; this.route = null;
        this.setBeh('konum_bekle'); this.log('reboot_done', {});
      }
      return this.cmd;
    }
    this.ctrlN++;
    // a device that stops publishing (fault, cable) leaves its last record behind: treat it as missing after 0.25 s
    this._imu = this.fresh(S.imu, 'imu', t); this._odom = this.fresh(S.odom, 'odom', t);
    this.lidarStale = this.fresh(S.lidar, 'lidar', t, 0.6) === null;
    this.estimate(dt, S);
    this.ingestLidar(S); this.ingestSonar(S);
    // confirmed sonar points are kept in the estimated world frame for a while: an obstacle that enters the sonar
    // blind zone (< 0.25 m) or drops out must not look free again
    if (this.son.length) this.son = this.son.filter((p) => this.t - p.t < this.K.sonar_memory_s);
    if (this.laneOk) this.laneLostT = this.t;
    if (this.t - this.t0 > this.K.round_s + 60) { this.voluntary('sure_bitti'); return this.cmd; }
    this.mission(dt, S);
    return this.cmd;
  }

  voluntary(reason) {
    this.halt(); this.mode = 'stopped'; this.setBeh('vazgecti'); this.stopReason = reason;
    this.log('voluntary_stop', { reason }); this.emit('stop', { reason });
  }

  arrive(zone) {
    this.legReplans = 0; this.lastBlock = null;   // the re-plan budget is per leg
    this.halt();
    const x = this.ekf.x;
    this.arrivals.push({ zone, t: +(this.t - this.t0).toFixed(2), est: [+x[0].toFixed(2), +x[1].toFixed(2)] });
    this.log('arrived', { zone }); this.emit('arrived', { zone, est: { x: x[0], y: x[1] } });
    this.route = null;
  }

  mission(dt, S) {
    const K = this.K, e = this.ekf;
    // waiting states that do not need the estimator
    if (this.beh === 'yuk_bekle') {
      this.halt();
      // keg loaded but the unloading QR never decoded (camera fault / unreadable), or nobody loads (wrong point,
      // e.g. the unloading QR was entered at the start): give up before the queue behind us calls traffic_block
      if (this.loaded && !this.goals.U) { this.qrWait = (this.qrWait || 0) + dt; if (this.qrWait > K.qr_wait_s) return this.voluntary('qr_okunamadi'); }
      if (!this.loaded) { this.loadWait = (this.loadWait || 0) + dt; if (K.load_wait_s > 0 && this.loadWait > K.load_wait_s) return this.voluntary('yukleme_yok'); }
      if (this.loaded && this.goals.U) { this.phase = 'toU'; this.mode = 'run'; this.setBeh('git'); this.plan('U'); }
      return;
    }
    if (this.beh === 'bosaltma_bekle') {
      this.halt();
      if (!this.unloaded) return;
      let repeat = false;
      if (this.delivery === 1) {
        const left = K.round_s - (this.t - this.t0);
        const meanV = this.movingT > 30 ? Math.max(0.3, this.odomDist / this.movingT) : 0.6;
        const lenUL = this.routeLen('U', 'L'), lenLU = lenUL, lenUS = this.routeLen('U', 'S');
        const need = (lenUL + lenLU + lenUS) / meanV + 90 + K.repeat_margin_s;
        repeat = K.repeat === 'yes' || (K.repeat === 'auto' && left > need);
        this.decision = { repeat, t: +(this.t - this.t0).toFixed(1), left_s: Math.round(left), need_s: Math.round(need) };
        this.log('decision', this.decision); this.emit('decision', { repeat });
      }
      this.unloaded = false;
      if (repeat) { this.delivery = 2; this.loaded = false; this.phase = 'toL'; this.mode = 'run'; this.setBeh('git'); this.plan('L'); }
      else { this.phase = 'toS'; this.mode = 'returning'; this.setBeh('donus'); this.plan('S'); }
      return;
    }
    if (!this.goals.L) { this.halt(); this.setBeh(this.beh === 'qr_oku' ? 'qr_oku' : 'bekle_qr'); return; }
    if (!e.ok) { this.halt(); this.setBeh('konum_bekle'); if (!K.use_gnss && !this.map.home) this.voluntary('konum_yok'); return; }
    // no fresh lidar scan: never drive blind. With live sonars creep on (follow() caps the speed); with neither,
    // hold (behaviour kept for resume) and give up after 30 s.
    const sonarLive = K.use_sonar && this.t - (this.sonarLastT ?? -1e9) < 0.6;
    if (K.use_lidar && this.lidarStale && !sonarLive) {
      this.halt();
      if (this.beh !== 'sensor_bekle') { this.behBefore = this.beh; this.setBeh('sensor_bekle'); }
      this.sensorWait = (this.sensorWait || 0) + dt;
      if (this.sensorWait > 30) this.voluntary('lidar_yok');
      return;
    }
    if (this.beh === 'sensor_bekle') { this.setBeh(this.behBefore || 'git'); this.sensorWait = 0; }
    if (!this.headingOk) { this.alignStep(dt, S); return; }
    if (!this.route) { if (!this.plan(this.phaseGoal())) { this.halt(); if (this.planFail > 20) this.voluntary('rota_yok'); } return; }
    // recovery behaviours
    if (this.beh === 'geri') return this.backupStep(dt);
    if (this.beh === 'yeniden_konum') return this.relocStep(dt);
    // re-localisation trigger: GNSS keeps disagreeing or uncertainty explodes
    if (this.gnssRejRun >= 15 || e.posSd() > K.max_pos_sd_m) { this.badPosT += dt; } else this.badPosT = 0;
    if (this.badPosT > 3) { this.counts.relocs++; if (this.counts.relocs > 3) return this.voluntary('konum_kayip'); this.setBeh('yeniden_konum'); this.timer = K.reloc_s; this.halt(); return; }
    // far from the route (estimate) -> re-plan from here
    const pr0 = this.route.project(e.x[0], e.x[1], this.s - 3, this.s + 15, this._pr);
    if (pr0.d > Math.max(4, pr0.half + 3)) { this.counts.replans++; this.log('replan', { why: 'off_route' }); this.plan(this.goalKey); return; }
    // give-up rule: no lane fix and the 2σ lateral position error reaches past the path edge for blind_stop_s.
    // Leaving the path ends the attempt with a penalty; a voluntary stop does not (rules2026).
    if (K.blind_stop_s > 0) {
      // the filter's own σ misses unmodelled heading and scale errors: add a budget that grows with the distance
      // driven since the last lane fix (blind_growth_m_per_m, estimate)
      const g = K.blind_growth_m_per_m * this.laneDist, sdLat = Math.sqrt(this.sdLat() ** 2 + g * g);
      // the lane counts only when it keeps coming (≥ 10 fixes in the last 5 s); single fixes barely move the estimate
      let nLane = 0; for (const lt of this.laneTimes) if (this.t - lt < 5) nLane++;
      const laneRecent = K.use_camera && nLane >= 10;
      if (!laneRecent && 2 * sdLat > (pr0.half || 1.5) + 0.3) this.blindT = (this.blindT || 0) + dt; else this.blindT = Math.max(0, (this.blindT || 0) - dt);
      if (this.blindT > K.blind_stop_s) return this.voluntary('konum_belirsiz');
    }
    // stuck: commanded forward but the wheels do not turn (collision with an unseen obstacle)
    if (this.cmd.v > 0.15 && Math.abs(this.lastOdom.v) < 0.03) this.stuckT += dt; else this.stuckT = 0;
    if (this.stuckT > 2) { this.stuckT = 0; this.counts.stuck++; this.log('stuck', {}); this.startBackup(); return; }
    // stall: no progress
    if (this.t - this.bestT > K.stall_s) return this.voluntary('ilerleme_yok');
    const [v, w, pr, remain] = this.follow(dt);
    void pr;
    // arrival
    const goal = this.goals[this.goalKey];
    const dGoal = goal ? Math.hypot(goal.x - e.x[0], goal.y - e.x[1]) : Infinity;
    if (remain < 1.0 && dGoal <= Math.max(K.arrive_radius_m, this.goalOff + 0.5)) { this.arriveAt(this.goalKey); return; }
    if (v === null) {
      // blocked inside the corridor: stop and wait (pedestrians usually pass), then back up and re-plan
      this.halt();
      if (this.beh !== 'engel_bekle') { this.setBeh('engel_bekle'); this.waitT = 0; this.counts.stops++; this.log('blocked', {}); }
      this.waitT += dt;
      // robots queue around the loading and unloading points: wait twice as long there
      let nearZone = false;
      for (const z of ['L', 'U']) { const g = this.goals[z]; if (g && Math.hypot(g.x - e.x[0], g.y - e.x[1]) < 15) nearZone = true; }
      if (this.waitT >= K.wait_obstacle_s * (nearZone ? 2 : 1)) {
        // first time at this spot: back up and try the same route again; second time: penalise the edge and re-plan
        const B = this.lastBlock, same = B && Math.hypot(B.x - e.x[0], B.y - e.x[1]) < 5;
        this.lastBlock = { x: e.x[0], y: e.x[1], n: same ? B.n + 1 : 1 };
        if (this.lastBlock.n >= 2) {
          this.counts.replans++; this.legReplans = (this.legReplans || 0) + 1;
          if (this.legReplans > K.max_replans) return this.voluntary('yol_kapali');
          this.penaliseHere();
        }
        this.startBackup();
      }
      return;
    }
    if (this.beh === 'engel_bekle' && this.waitT < 1.0) { this.waitT += dt; this.halt(); return; }   // hysteresis
    this.setBeh(this.mode === 'returning' && this.behDrive === 'git' ? 'donus' : this.behDrive);
    if (Math.abs(this.lastOdom.v) > 0.1) this.movingT += dt;
    this.rampTo(v, w, dt);
  }

  phaseGoal() { return this.phase === 'toU' ? 'U' : this.phase === 'toS' ? 'S' : 'L'; }

  routeLen(a, b) {
    const G = this.map.graph, A = this.goals[a], B = this.goals[b];
    if (!A || !B) return 400;
    if (!G || !G.ok) return Math.hypot(A.x - B.x, A.y - B.y) * 1.3;
    const pa = G.project(A.x, A.y, 60), pb = G.project(B.x, B.y, 60);
    const r = pa && pb ? G.plan(pa, pb) : null;
    return r ? r.len : 400;
  }

  arriveAt(key) {
    this.arrive(key);
    if (key === 'L') { this.mode = 'wait_load'; this.qrWait = 0; this.loadWait = 0; this.setBeh('yuk_bekle'); }
    else if (key === 'U') { this.mode = 'wait_unload'; this.setBeh('bosaltma_bekle'); this.loaded = false; }
    else { this.mode = 'stopped'; this.setBeh('bitti'); this.phase = 'done'; }
  }

  /* --------------------------- behaviours --------------------------- */
  /** Leave start: drive straight by IMU yaw for align_dist_m, heading = bearing of the GNSS displacement. */
  alignStep(dt, S) {
    const K = this.K, imu = K.use_imu && this._imu ? this._imu.yaw_deg * D2R : null;
    this.setBeh('hizalama');
    if (!K.use_gnss) { this.setHeading(0, 1, imu); return; }   // no way to align; dead reckoning will fail visibly
    if (!this.align) this.align = { yaw0: imu, fix: [], dist: 0, rot: 0, rotTarget: null };
    const A = this.align;
    if (S.gnssNew && S.gnss && S.gnss.fix) {
      const xy = S.gnss.lat !== null && this.map.fromLatLon ? this.map.fromLatLon(S.gnss.lat, S.gnss.lon) : [S.gnss.x_m, S.gnss.y_m];
      A.fix.push([xy[0], xy[1], A.dist]);
    }
    // forward clearance from the lidar (robot frame, no heading needed)
    let free = Infinity;
    const l = K.use_lidar ? S.lidar : null;
    if (l && l.mount) {
      const f = this.robot.foot, m = l.mount, da = (l.dangle_deg || 0.72) * D2R;
      for (let i = 0; i < l.ranges_m.length; i++) {
        const r = l.ranges_m[i]; if (!(r < 8) || speckle(l.ranges_m, i)) continue;
        const a = m.yaw + i * da, px = m.x + r * Math.cos(a), py = m.y + r * Math.sin(a);
        if (px > f.x0 - 0.05 && px < f.x1 + 0.05 && py > f.y0 - 0.05 && py < f.y1 + 0.05) continue;
        if (py > 0 && px > f.x0 - 0.25 && px < f.x1 + 0.25) free = Math.min(free, py - f.y1);
      }
    }
    if (A.rotTarget !== null) {   // turning to find a clear direction
      const err = imu !== null ? wrap(A.rotTarget - imu) : 0;
      A.rotT = (A.rotT || 0) + dt;
      // a turn that does not finish in 15 s is blocked (wheels held by an obstacle): count it as a failed try
      if (A.rotT > 15) { A.rotT = 0; A.rotTarget = null; A.rot++; this.counts.stuck++; this.log('stuck', { where: 'align_turn' }); this.halt(); if (A.rot > 8) return this.voluntary('baslangic_kapali'); return; }
      if (Math.abs(err) < 3 * D2R || imu === null) { A.rotTarget = null; A.rotT = 0; A.fix.length = 0; A.dist = 0; this.halt(); }
      else this.rampTo(0, Math.sign(err) * K.w_turn_radps, dt);
      return;
    }
    if (free < K.align_dist_m - A.dist + K.safety_dist_m) {
      A.rot++; this.counts.rotations++;
      if (A.rot > 8) return this.voluntary('baslangic_kapali');
      A.rotTarget = imu !== null ? wrap(imu + 45 * D2R) : null; this.halt(); return;
    }
    const [v] = this.odomVW(S);
    A.dist += Math.abs(v) * dt;
    // no odometry while driving forward: the wheels are held (an obstacle the lidar plane misses, or the robot was
    // set down touching something). Turn 45 degrees and try again, like a blocked start direction.
    if (this.cmd.v > 0.15 && Math.abs(v) < 0.03) A.stuckT = (A.stuckT || 0) + dt; else A.stuckT = 0;
    if (A.stuckT > 3) {
      A.stuckT = 0; A.rot++; this.counts.stuck++; this.counts.rotations++; this.log('stuck', { where: 'align' });
      if (A.rot > 8) return this.voluntary('baslangic_kapali');
      A.rotTarget = imu !== null ? wrap(imu + 45 * D2R) : null; A.rotT = 0; this.halt(); return;
    }
    const yawErr = imu !== null && A.yaw0 !== null ? wrap(A.yaw0 - imu) : 0;
    this.rampTo(K.v_align_mps, 1.5 * yawErr, dt);
    if (A.dist >= K.align_dist_m && A.fix.length >= 6) {
      // least-squares direction of the fixes (correlated bias cancels in the displacement)
      const n = A.fix.length, h = Math.floor(n / 3);
      let ax = 0, ay = 0, bx = 0, by = 0;
      for (let i = 0; i < h; i++) { ax += A.fix[i][0]; ay += A.fix[i][1]; }
      for (let i = n - h; i < n; i++) { bx += A.fix[i][0]; by += A.fix[i][1]; }
      ax /= h; ay /= h; bx /= h; by /= h;
      const d = Math.hypot(bx - ax, by - ay);
      if (d < 0.5 * K.align_dist_m) { A.fix.length = 0; A.dist = 0; return; }   // GNSS jumped; try again
      const psi = yawOf(bx - ax, by - ay), sd = Math.atan(2 * K.ekf_gnss_white_sd_m / Math.sqrt(h) / d) + 2 * D2R;
      this.setHeading(psi, sd * sd, imu);
      this.log('aligned', { psi_deg: +(psi * R2D).toFixed(1), sd_deg: +(sd * R2D).toFixed(1), d_m: +d.toFixed(2) });
      this.align = null; this.halt(); this.route = null;
    }
  }

  startBackup() {
    this.setBeh('geri'); this.counts.backups++;
    this.backup = { dist: 0, max: this.K.backup_m, t: 0 }; this.halt();
  }
  backupStep(dt) {
    const B = this.backup;
    B.t += dt; B.dist += Math.abs(this.lastOdom.v) * dt;
    if (B.dist >= B.max || B.t > 8 || !this.rearFree(0.3)) {
      this.halt(); this.backup = null; this.setBeh('yeniden_planla'); this.log('replan', { why: 'blocked' });
      this.plan(this.goalKey); this.freeD = undefined; this.avoiding = false; this.latOff = null; this.blockedNow = false; this.setBeh('git'); return;
    }
    this.rampTo(-0.25, 0, dt);
  }
  relocStep(dt) {
    // stand still, forget the bias estimate and accept GNSS again
    this.halt(); this.timer -= dt;
    if (this.timer <= 0) {
      // re-initialise the position from the next averaged GNSS fixes (heading kept); the lane camera then
      // re-anchors it laterally. Inflating the covariance alone cannot recover from a jump beyond the gate.
      this.gnssRejRun = 0; this.badPosT = 0; this.counts.ekf_resets = (this.counts.ekf_resets || 0) + 1;
      this.ekf.ok = false; this.initFixes.length = 0; this.route = null;
      this.log('reloc', {}); this.setBeh('konum_bekle');
    }
  }

  /* ------------------------------ status ---------------------------- */
  status() {
    const x = this.ekf.x, P = this.ekf.P;
    const goal = this.goalKey ? this.goals[this.goalKey] : null;
    return {
      mode: this.mode, behaviour: this.beh, behaviour_tr: BEH_TR[this.beh] || this.beh, phase: this.phase, delivery: this.delivery,
      goal: goal ? { zone: this.goalKey, zone_tr: GOAL_TR[this.goalKey], x: goal.x * 1000, y: goal.y * 1000 } : null,
      est: this.ekf.ok ? { x: x[0] * 1000, y: x[1] * 1000, yaw: x[2], cov_xx: P[0], cov_yy: P[7], heading_ok: this.headingOk } : null,
      remain_m: this.route ? Math.max(0, this.route.len - this.s) : null, v_cmd: this.cmd.v, lane_ok: this.laneOk,
      stop_reason: this.stopReason
    };
  }
}
