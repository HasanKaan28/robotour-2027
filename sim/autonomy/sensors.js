// sim/autonomy/sensors.js
// Sensor models: ground truth + noise. This is the ONLY layer of the autonomy module that reads the
// truth (robot.pose(), robot.state(), terrain, the real path geometry); the stack sees only the records
// produced here (shapes as realism.json interface_for_sim.per_tick_outputs_expected).
//
// Models and sources (realism.json, schema robotour-sim3d-realism/1):
//   GNSS  u-blox M8N: per-axis Gauss-Markov bias (sigma, tau by canopy class) -> first-order output
//         smoothing, + white noise + multipath jumps (Poisson, exponential size, exponential decay)
//         + fix outages + SBAS on/off + latency; hAcc report with jump lag; velocity / course.
//   IMU   BNO085 game rotation vector: integrated Gauss-Markov rate bias + scale error + white noise,
//         arbitrary yaw zero at boot (no north). 9-axis mode: absolute heading with a body-fixed
//         magnetic disturbance (static residual + current coupling + rotor ripple + contactor coil).
//   ODOM  EFeru speed feedback: per-wheel scale error, surface slip (long + yaw), noise per sqrt(m),
//         +5 % reported speed bias, 0.0131 m/s quantisation.
//   LIDAR RPLidar C1: 500 rays / 10 Hz on ray proxies, range noise and resolution, reflectivity-limited
//         max range, direct-sun range factor and dropout, rain spurious returns, self-occlusion mask, latency.
//   CAM   C922 + SegFormer path mask: lane offset / heading error from the real path geometry with the
//         realism confidence model (surface|verge base, shadows, glare, contrast, wet, blur, auto
//         exposure), dark-patch false positives, inference rate and pipeline latency; QR decoding.
//   SONAR JSN-SR04T x3: sequential pings, cone of 5 rays, blind zone, ground echo geometry, false echoes
//         per surface / grass verge in beam, soft targets, weather dropout.
//
// RNG streams (CONTRACT §3.1): 1 gnss, 2 imu, 3 odometry, 4 lidar, 5 camera, 6 sonar. Stream 20 is a
// fixed hash seed for the spatial shadow pattern (no draws). Every draw happens inside tick handlers.

import { wrap, yawOf, D2R, R2D } from './geom.js';
import { surfaceRow } from './params.js';

const G0 = 9.81;
// Fallback copy of course2026.json meta.frame (used only when the course module is absent).
const FRAME_FALLBACK = { lat0: 50.1051273, lon0: 14.4274079, mLat: 111231.08951902101, mLon: 71539.29372277975 };
export const LIDAR_N = 500;

/** Reflectivity (realism lidar.reflectivity_defaults, estimates) from a Turkish hit name. */
function reflectivity(name, tab) {
  const n = String(name || '').toLocaleLowerCase('tr');
  const t = tab || {};
  if (/ağaç|agac|gövde|govde/.test(n)) return t.tree_bark ?? 0.15;
  if (/yaya|insan|kişi|kisi|çocuk|cocuk|bisiklet|köpek|kopek|hakem|takipçi|takipci/.test(n)) return t.person_clothing ?? 0.35;
  if (/bank/.test(n)) return t.bench_wood ?? 0.3;
  if (/robot/.test(n)) return t.robot_dark ?? 0.1;
  if (/koli|kutu|karton/.test(n)) return t.banana_box_cardboard ?? 0.6;
  if (/çim|cim/.test(n)) return t.grass ?? 0.3;
  return 0.3;   // estimate for walls, bins, posts
}

/** Deterministic value noise in [0, 1] (spatial shadow pattern), no RNG state. */
function hash2(ix, iy, seed) {
  let h = Math.imul(ix | 0, 0x27d4eb2d) ^ Math.imul(iy | 0, 0x165667b1) ^ seed;
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b); h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35); h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}
function valueNoise(x, y, cell, seed) {
  const fx = x / cell, fy = y / cell, ix = Math.floor(fx), iy = Math.floor(fy), tx = fx - ix, ty = fy - iy;
  const sx = tx * tx * (3 - 2 * tx), sy = ty * ty * (3 - 2 * ty);
  const a = hash2(ix, iy, seed), b = hash2(ix + 1, iy, seed), c = hash2(ix, iy + 1, seed), d = hash2(ix + 1, iy + 1, seed);
  return (a + (b - a) * sx) + ((c + (d - c) * sx) - (a + (b - a) * sx)) * sy;
}

/** Interpolate the realism sun table at local time (minutes since midnight). */
function sunAt(table, minutes) {
  if (!Array.isArray(table) || !table.length) return { elev: 40, az: 180 };
  const mins = (s) => { const [h, m] = String(s).split(':').map(Number); return h * 60 + (m || 0); };
  let prev = table[0];
  if (minutes <= mins(prev.local)) return { elev: prev.elev_deg, az: prev.azim_deg };
  for (const r of table) {
    const t1 = mins(r.local);
    if (minutes <= t1) {
      const t0 = mins(prev.local), k = t1 > t0 ? (minutes - t0) / (t1 - t0) : 0;
      return { elev: prev.elev_deg + (r.elev_deg - prev.elev_deg) * k, az: prev.azim_deg + (r.azim_deg - prev.azim_deg) * k };
    }
    prev = r;
  }
  return { elev: prev.elev_deg, az: prev.azim_deg };
}

export class SensorSuite {
  /**
   * @param ctx      sim3d ctx
   * @param P        Params
   * @param world    { paths: PathIndex|null, weather (weatherPreset), timeMin0 (local minutes at start) }
   */
  constructor(ctx, P, world) {
    this.ctx = ctx; this.P = P; this.W = world;
    this.m4 = ctx.THREE ? new ctx.THREE.Matrix4() : null;
    this.selfMaskDirty = true;
    this.selfR = new Float32Array(LIDAR_N).fill(Infinity);
    this.cosT = new Float64Array(LIDAR_N); this.sinT = new Float64Array(LIDAR_N);
    for (let i = 0; i < LIDAR_N; i++) { const a = i / LIDAR_N * Math.PI * 2; this.cosT[i] = Math.cos(a); this.sinT[i] = Math.sin(a); }
    this.scanBack = new Float32Array(LIDAR_N); this.scanFront = new Float32Array(LIDAR_N);
    this.hitPts = new Float32Array(LIDAR_N * 3);   // world mm of the last truth scan (debug only)
    this.rayOpt = { near: 50, self: false, ground: true, world: true };
    this.selfOpt = { near: 50, self: true, world: false, ground: false, exclude: 0 };
    this.sonOpt = { near: 0, self: false, ground: false, skipUp: true };
    this.cfg();
  }

  /** Read every parameter once (fast per-tick access). Call again after setParams. */
  cfg() {
    const P = this.P, g = (p, d) => P.get(p, d);
    const cc = (c, k, d) => g('gnss.error_model.canopy_classes.' + c + '.' + k, d);
    this.C = {
      gnss: {
        rate: g('gnss.rate_hz', 5), latency: g('gnss.latency_s', 0.1),
        classes: Object.fromEntries(['open', 'stromovka', 'avenue', 'dense'].map((c, i) => [c, {
          sigma: cc(c, 'sigma_m', [2.1, 2.5, 3, 4.5][i]), tau: cc(c, 'tau_s', [820, 1150, 300, 180][i]),
          sats: cc(c, 'num_sats', [18, 14, 10, 7][i]), hdop: cc(c, 'hdop', [0.8, 1.1, 1.6, 2.5][i]),
          outRate: g('gnss.fix_outage.rate_per_min_by_canopy.' + c, [0, 0, 0.01, 0.05][i]),
          jumpRate: g('gnss.jumps.rate_per_min_by_canopy.' + c, [0, 0.05, 0.3, 0.8][i])
        }])),
        defClass: g('gnss.error_model.default_canopy_class', 'stromovka'),
        white: g('gnss.error_model.white_sd_m', 0.15), tauOut: g('gnss.error_model.output_smoothing_tau_s', 1),
        outDur: g('gnss.fix_outage.duration_s', 5), sbasAvail: g('gnss.sbas.availability', 0.953), noSbas: g('gnss.sbas.no_sbas_sigma_factor', 1.2),
        jumpMean: g('gnss.jumps.magnitude_m', 2.5), jumpMin: P.meta('gnss.jumps.magnitude_m')?.min ?? 1, jumpMax: P.meta('gnss.jumps.magnitude_m')?.max ?? 8,
        jumpTau: g('gnss.jumps.decay_tau_s', 6), speedSd: g('gnss.velocity.speed_sd_mps', 0.05), cogMin: g('gnss.velocity.cog_valid_min_speed_mps', 0.5),
        hrMean: g('gnss.hacc_report.ratio_mean', 1), hrSd: g('gnss.hacc_report.ratio_sd', 0.3), jumpLag: g('gnss.hacc_report.jump_report_lag_s', 3),
        clusterR: g('gnss.robot_cluster_degradation.radius_m', 3), clusterK: g('gnss.robot_cluster_degradation.sigma_factor', 1.5)
      },
      imu: {
        drift: g('imu.game_rotation_vector.heading_drift_deg_per_min', 0.5), scale: g('imu.yaw_rate_scale_error', 0.005),
        rv9Static: g('imu.rotation_vector_9axis.static_error_deg', 2), H: g('imu.magnetic_disturbance.earth_horizontal_uT', 19.7),
        bStatic: g('imu.magnetic_disturbance.static_residual_uT', 2), bPerA: g('imu.magnetic_disturbance.current_coupling_uT_per_A', 0.1),
        bRipple: g('imu.magnetic_disturbance.rotor_ripple_uT', 1), bCoil: g('imu.magnetic_disturbance.contactor_coil_uT', 1)
      },
      odom: {
        scale: g('odometry.scale_error_fraction', 0.02), noise: g('odometry.noise_per_sqrt_m', 0.01), trackK: g('odometry.track_width_effective_factor', 1.05),
        bias: g('drive.speed_bias_fraction', 0.05), quantum: g('drive.firmware.speed_quantum_mps', 0.0131), wheelR: g('drive.wheel_radius_m', 0.125)
      },
      lidar: {
        rate: g('lidar.scan_rate_hz', 10), rmin: g('lidar.range_min_m', 0.05), rWhite: g('lidar.range_max_white_m', 12), rBlack: g('lidar.range_max_black_m', 6),
        acc: g('lidar.accuracy_m', 0.03), res: g('lidar.resolution_m', 0.015), sunK: g('lidar.sunlight_model.range_factor_in_direct_sun', 0.6),
        sunDrop: g('lidar.sunlight_model.dropout_prob_in_direct_sun', 0.1), latency: g('lidar.latency_s', 0.05), refl: P.node('lidar.reflectivity_defaults') || {}
      },
      cam: {
        fps: g('camera.inference_fps', 20), latency: g('camera.pipeline_latency_s', 0.12), aeRec: g('camera.auto_exposure_recovery_s', 0.5),
        base: P.node('camera.confidence_model.base_by_pair') || {}, shadowK: g('camera.confidence_model.shadow_k', 0.35),
        blurSett: g('camera.confidence_model.blur_factor_on_sett', 0.95), confMin: g('camera.confidence_model.conf_min', 0.6),
        lat0: g('camera.confidence_model.lat0_m', 0.05), lat1: g('camera.confidence_model.lat1_m', 0.25), pfp: g('camera.confidence_model.p_fp_dark_patch_per_frame', 0.02),
        fovDiag: g('camera.fov_diag_deg', 78), w: g('camera.capture.width_px', 1280), h: g('camera.capture.height_px', 720)
      },
      sonar: {
        rmin: g('sonar.range_min_m', 0.25), rmax: g('sonar.range_max_m', 4.5), beam: g('sonar.beam_full_angle_deg', 60), acc: g('sonar.accuracy_m', 0.01),
        period: g('sonar.ping_period_s', 0.06), fAsph: g('sonar.false_echo_prob_per_ping.asphalt', 0.01), fSett: g('sonar.false_echo_prob_per_ping.sett', 0.03),
        fGrass: g('sonar.false_echo_prob_per_ping.grass_verge_in_beam', 0.1), groundP: g('stack.sonar_ground_echo_p', 0.5)
      },
      shadowMean: { open: g('stack.shadow_frac_open', 0.05), stromovka: g('stack.shadow_frac_stromovka', 0.25), avenue: g('stack.shadow_frac_avenue', 0.5), dense: g('stack.shadow_frac_dense', 0.7) },
      imuMode: g('stack.imu_mode', 'game'), canopy: g('stack.canopy', 'auto'),
      sun: P.node('event.sun_2026_09_19.table') || []
    };
    const c = this.C.cam, diag = Math.hypot(c.w, c.h);
    c.hfov = 2 * Math.atan(Math.tan(c.fovDiag / 2 * D2R) * c.w / diag);   // ≈ 70.4° for 78° diagonal 16:9
  }

  /** New run: fresh RNG streams and state. `bootYaw` randomises the IMU yaw zero (game vector). */
  reset() {
    const ctx = this.ctx;
    this.r = { gnss: ctx.rng(1), imu: ctx.rng(2), odom: ctx.rng(3), lidar: ctx.rng(4), cam: ctx.rng(5), sonar: ctx.rng(6) };
    this.shadowSeed = (ctx.seed + 20) | 0;
    this.t = 0; this.n = 0;
    const C = this.C, rg = this.r.gnss, ga = (r) => ctx.gauss(r);
    const cls = C.gnss.classes[C.gnss.defClass] || C.gnss.classes.stromovka;
    // GNSS: stationary start of the bias process, smoothing state equal to it
    this.g = { bE: cls.sigma * ga(rg), bN: cls.sigma * ga(rg), sE: 0, sN: 0, jE: 0, jN: 0, jHist: [], out: 0, sbas: true, sbasT: 0, hz: 0, next: 0, pend: [], fixes: 0, jumps: 0, outages: 0, cls: C.gnss.defClass, clusterK: 1, clusterT: 0 };
    this.g.sE = this.g.bE; this.g.sN = this.g.bN;
    // IMU
    this.i = { boot: (this.r.imu() * 2 - 1) * Math.PI, err: 0, b: 0, psiPrev: null, magDir: this.r.imu() * Math.PI * 2, curDir: this.r.imu() * Math.PI * 2 };
    // odometry: fixed per-wheel scale errors for the run
    this.o = { kL: 1 + C.odom.scale * ga(this.r.odom), kR: 1 + C.odom.scale * ga(this.r.odom) };
    // camera / lidar / sonar schedules (own clock: race may reset ctx.clock)
    this.c = { next: 0, pend: [], ae: 0, lastShadow: null, lens: 0, frames: 0, okFrames: 0, fp: 0, qr: null, qrDone: [] };
    this.l = { next: 0, pendT: -1, scans: 0, ready: false, ms: 0 };
    this.s = { next: 0, k: 0, pings: 0, falseEchoes: 0, ground: 0 };
    this.out = { gnss: null, imu: null, odom: null, lidar: null, camera: null, sonar: [null, null, null], gnssNew: false, camNew: false, lidarNew: false, sonarNew: -1 };
    this.surfaceKey = 'sett'; this.surfT = -1; this.canopyCls = C.gnss.defClass; this.canT = -1;
    this.selfMaskDirty = true;
    this.fault = this.fault || { gnss: false, imu: false, odom: false, lidar: false, camera: false, sonar: false };
  }

  /** Hardware fault injection (race "Ek testler"): the device stops delivering data; the stack is not told. */
  setFault(dev, on) { if (this.fault && dev in this.fault) { this.fault[dev] = !!on; return true; } return false; }

  /** Simulated IMU reboot (e.g. Jetson brown-out resets the USB-powered Nano and the BNO085). */
  rebootImu() { this.i.boot = (this.r.imu() * 2 - 1) * Math.PI; this.i.err = 0; this.i.b = 0; }

  /** Local time of day in minutes (sun position). */
  timeMin() { return (this.W.timeMin0 || 600) + this.t / 60; }

  /** GNSS canopy class at the true position (course.gnssClassAt, else canopyAt; stack.canopy overrides). */
  canopyAt(x, y) {
    const ov = this.C.canopy;
    if (ov && ov !== 'auto') return ov;
    const c = this.ctx.mods.course;
    const v = c && typeof c.gnssClassAt === 'function' ? c.gnssClassAt(x, y) : c && typeof c.canopyAt === 'function' ? c.canopyAt(x, y) : null;
    return this.C.gnss.classes[v] ? v : this.C.gnss.defClass;
  }
  /** Tree cover for the camera shade model (course.canopyAt raster; the GNSS override does not change shade). */
  shadeAt(x, y) {
    const c = this.ctx.mods.course;
    const v = c && typeof c.canopyAt === 'function' ? c.canopyAt(x, y) : null;
    return v || this.canopyCls;
  }

  /** One 50 Hz tick. Fills this.out with the latest records and sets the *New flags. */
  tick(dt) {
    const ctx = this.ctx, R = ctx.robot;
    const P = R.pose(), st = R.state();
    const xm = P.x / 1000, ym = P.y / 1000, psi = P.yaw;
    const o = this.out; o.gnssNew = false; o.camNew = false; o.lidarNew = false; o.sonarNew = -1;
    // slow environment lookups (1–2 Hz)
    if (this.t >= this.canT) { this.canopyCls = this.canopyAt(P.x, P.y); this.shadeCls = this.shadeAt(P.x, P.y); this.canT = this.t + 1; }
    if (this.t >= this.surfT) { this.updateSurface(xm, ym); this.surfT = this.t + 0.5; }
    const F = this.fault;
    if (!F.imu) this.imuTick(dt, psi, st);
    if (!F.odom) this.odomTick(dt, st);
    this.gnssTick(dt, xm, ym, psi, st);
    if (!F.camera) this.cameraTick(dt, xm, ym, psi);
    if (!F.lidar) this.lidarTick();
    if (!F.sonar) this.sonarTick(xm, ym, psi);
    this.t += dt; this.n++;
  }

  updateSurface(xm, ym) {
    const q = this.W.paths ? this.W.paths.query(xm, ym, 6) : null;
    this.onPath = !!(q && q.found && q.d <= q.half);
    this.surfaceKey = this.onPath ? (q.way.surface || null) : (q ? 'grass' : null);
    this.surf = surfaceRow(this.P, this.surfaceKey);
    if (!this.W.paths) this.surf = surfaceRow(this.P, null);
  }

  /* ------------------------------ GNSS ------------------------------ */
  gnssTick(dt, xm, ym, psi, st) {
    const C = this.C.gnss, g = this.g, r = this.r.gnss, ctx = this.ctx, W = this.W;
    // deliver delayed records
    if (g.pend.length && g.pend[0].due <= this.t + 1e-9) { const rec = g.pend.shift(); this.out.gnss = rec.rec; this.out.gnssNew = true; }
    if (this.t + 1e-9 < g.next) return;
    const h = 1 / C.rate; g.next = (g.next || this.t) + h;
    const cls = C.classes[this.canopyCls] || C.classes.stromovka;
    // SBAS on/off as a two-state process with mean dwell 120 s (estimate) and the measured availability
    if (this.t >= g.sbasT) { g.sbas = r() < C.sbasAvail; g.sbasT = this.t + 30 + r() * 180; }
    // robot cluster degradation (organiser 2026: GPS disturbed next to the cluster of robots), 1 Hz
    if (this.t >= g.clusterT) {
      g.clusterT = this.t + 1; g.clusterK = 1;
      for (const s of ctx.world.sources ? ctx.world.sources() : []) {
        if (s.id !== 'race-actors' || !Array.isArray(s.prims)) continue;
        for (const p of s.prims) {
          if (!/^robot/i.test(p.name || '')) continue;
          const px = (p.fp ? p.fp.x : p.x) / 1000, py = (p.fp ? p.fp.y : p.y) / 1000;
          if (isFinite(px) && Math.hypot(px - xm, py - ym) < C.clusterR) { g.clusterK = C.clusterK; break; }
        }
      }
    }
    const sig = cls.sigma * W.weather.gnss_sigma_factor * (g.sbas ? 1 : C.noSbas) * g.clusterK;
    const phi = Math.exp(-h / Math.max(1, cls.tau)), q = sig * Math.sqrt(1 - phi * phi);
    g.bE = phi * g.bE + q * ctx.gauss(r); g.bN = phi * g.bN + q * ctx.gauss(r);
    const a = C.tauOut > 0 ? 1 - Math.exp(-h / C.tauOut) : 1;
    g.sE += a * (g.bE - g.sE); g.sN += a * (g.bN - g.sN);
    // multipath jumps
    const jd = Math.exp(-h / Math.max(0.5, C.jumpTau)); g.jE *= jd; g.jN *= jd;
    if (r() < cls.jumpRate / 60 * h) {
      let m = -C.jumpMean * Math.log(1 - r()); m = Math.min(C.jumpMax, Math.max(C.jumpMin, m));
      const az = r() * Math.PI * 2; g.jE += m * Math.cos(az); g.jN += m * Math.sin(az); g.jumps++;
    }
    g.jHist.push(Math.hypot(g.jE, g.jN)); if (g.jHist.length > 64) g.jHist.shift();
    // outages
    let fix = this.fault.gnss ? 0 : 1;
    if (g.out > 0) { g.out -= h; fix = 0; } else if (r() < cls.outRate / 60 * h) { g.out = C.outDur; g.outages++; fix = 0; }
    const wE = C.white * ctx.gauss(r), wN = C.white * ctx.gauss(r);
    const ex = g.sE + g.jE + wE, ey = g.sN + g.jN + wN;
    // reported accuracy: ratio (slowly varying) × horizontal sigma; jumps show up after the report lag
    g.hz = g.hz * 0.98 + 0.2 * ctx.gauss(r);
    const ratio = Math.max(0.3, C.hrMean + C.hrSd * g.hz);
    const lagI = Math.max(0, g.jHist.length - 1 - Math.round(C.jumpLag * C.rate));
    const hacc = Math.max(0.5, ratio * sig * Math.SQRT2 + (g.jHist[lagI] || 0));
    const vT = st.v, spd = Math.max(0, Math.abs(vT) + C.speedSd * ctx.gauss(r));
    let cog = null;
    if (spd >= C.cogMin) {
      const mot = vT >= 0 ? psi : psi + Math.PI;
      const sd = Math.atan(C.speedSd / Math.max(0.05, Math.abs(vT)));
      cog = ((-(mot + sd * ctx.gauss(r)) * R2D) % 360 + 360) % 360;
    }
    const x = xm + ex, y = ym + ey;
    let lat = null, lon = null;
    if (fix) {
      const fr = ctx.mods.course && ctx.mods.course.frame;
      if (fr && typeof fr.toLatLon === 'function') { const ll = fr.toLatLon(x * 1000, y * 1000); lat = ll[0]; lon = ll[1]; }
      else { lat = FRAME_FALLBACK.lat0 + y / FRAME_FALLBACK.mLat; lon = FRAME_FALLBACK.lon0 + x / FRAME_FALLBACK.mLon; }
    }
    const rec = {
      t: +this.t.toFixed(3), lat, lon, x_m: fix ? x : null, y_m: fix ? y : null, hacc_m: fix ? hacc : 99,
      num_sats: fix ? Math.max(4, Math.round(cls.sats + 1.5 * ctx.gauss(r))) : 0, hdop: fix ? Math.max(0.5, cls.hdop * (1 + 0.1 * ctx.gauss(r))) : 99,
      speed_mps: fix ? spd : 0, cog_deg: fix ? cog : null, fix, sbas: g.sbas && !!fix,
      err_m: Math.hypot(ex, ey)   // truth-side diagnostic, not used by the stack
    };
    if (fix) g.fixes++;
    g.pend.push({ due: this.t + C.latency, rec });
  }

  /* ------------------------------ IMU ------------------------------- */
  imuTick(dt, psi, st) {
    const C = this.C.imu, I = this.i, r = this.r.imu, ctx = this.ctx;
    if (I.psiPrev === null) I.psiPrev = psi;
    const dpsi = wrap(psi - I.psiPrev); I.psiPrev = psi;
    let yaw, src;
    if (this.C.imuMode === 'rv9') {
      // absolute heading from the magnetometer, disturbed by body-fixed fields (hard iron) that rotate with the robot
      const harness = ctx.mods.harness, pw = harness && typeof harness.power === 'function' ? harness.power() : null;
      const amps = pw && isFinite(pw.i_pack) ? Math.abs(pw.i_pack) : 1 + 8 * Math.abs(st.v);   // estimate without harness
      const dB = C.bStatic + C.bPerA * amps + C.bRipple * Math.sin(2 * Math.PI * Math.abs(st.v) / (2 * Math.PI * 0.125) * this.t) + C.bCoil;
      const bx = dB * Math.cos(I.magDir), by = dB * Math.sin(I.magDir);
      // body (x right, y forward) -> world (E, N)
      const wx = bx * Math.cos(psi) - by * Math.sin(psi), wy = bx * Math.sin(psi) + by * Math.cos(psi);
      const e = yawOf(wx, C.H + wy);
      yaw = wrap(psi - e + (C.rv9Static * 0.25) * D2R * ctx.gauss(r));
      src = 'rv9';
    } else {
      // game rotation vector: gyro integration, Gauss-Markov rate bias (sigma = drift/60 deg/s, tau 300 s)
      const sb = C.drift / 60 * D2R, phi = Math.exp(-dt / 300);
      I.b = phi * I.b + sb * Math.sqrt(1 - phi * phi) * ctx.gauss(r);
      I.err += I.b * dt + C.scale * dpsi;
      yaw = wrap(psi + I.boot + I.err + 0.05 * D2R * ctx.gauss(r));
      src = 'game';
    }
    const rate = st.w * (1 + C.scale) + 0.1 * D2R * ctx.gauss(r);
    const rec = this.out.imu || (this.out.imu = { t: 0, yaw_deg: 0, yaw_rate_dps: 0, source: src });
    rec.t = this.t; rec.yaw_deg = yaw * R2D; rec.yaw_rate_dps = rate * R2D; rec.source = src;
  }

  /* --------------------------- odometry ----------------------------- */
  odomTick(dt, st) {
    const C = this.C.odom, r = this.r.odom, ctx = this.ctx, sf = this.surf || surfaceRow(this.P, null);
    const wk = this.W.weather.wet_slip_factor && this.W.weather.surface_wet ? this.W.weather.wet_slip_factor : 1;
    const vC = (st.vL + st.vR) / 2, vD = (st.vR - st.vL) / 2;
    // wheel speed over ground -> wheel surface speed: slip makes the wheel turn more than the ground moves
    const vc = vC * (1 + sf.slip_long * wk), vd = vD * (1 + sf.slip_yaw * wk);
    let vL = (vc - vd) * this.o.kL * (1 + C.bias), vR = (vc + vd) * this.o.kR * (1 + C.bias);
    const nsd = (v) => (C.noise * Math.sqrt(Math.abs(v) * dt)) / dt;
    vL += nsd(vL) * ctx.gauss(r); vR += nsd(vR) * ctx.gauss(r);
    const q = C.quantum; vL = Math.round(vL / q) * q; vR = Math.round(vR / q) * q;
    const rpm = (v) => v / (2 * Math.PI * C.wheelR) * 60;
    const rec = this.out.odom || (this.out.odom = { t: 0, v_left_mps: 0, v_right_mps: 0, rpm_left: 0, rpm_right: 0 });
    rec.t = this.t; rec.v_left_mps = vL; rec.v_right_mps = vR; rec.rpm_left = rpm(vL); rec.rpm_right = rpm(vR);
  }

  /* ----------------------------- lidar ------------------------------ */
  lidarPart() { const L = this.ctx.robot.sensors('lidar'); return L && L.length ? L[0] : null; }

  /** Lidar origin and axes in world mm from the part matrix. Returns false without a lidar. */
  lidarFrame(out) {
    const p = this.lidarPart(); if (!p) return false;
    const m = this.ctx.robot.partWorld(p.id, this.m4); if (!m) return false;
    const e = m.elements, off = p.h * (29.8 / 41.3 - 0.5);   // scan plane 29.8 mm above the base (C1 datasheet), as the core
    out.id = p.id; out.ox = e[12] + e[8] * off; out.oy = e[13] + e[9] * off; out.oz = e[14] + e[10] * off;
    out.X0 = e[0]; out.X1 = e[1]; out.X2 = e[2]; out.Y0 = e[4]; out.Y1 = e[5]; out.Y2 = e[6];
    return true;
  }

  /** Self-occlusion mask in the sensor frame (rigid on the robot): recomputed after layout changes. */
  buildSelfMask(F) {
    this.selfOpt.exclude = F.id;
    for (let i = 0; i < LIDAR_N; i++) {
      const c = this.cosT[i], s = this.sinT[i];
      const h = this.ctx.ray.cast(F.ox, F.oy, F.oz, c * F.X0 + s * F.Y0, c * F.X1 + s * F.Y1, c * F.X2 + s * F.Y2, 12000, this.selfOpt);
      this.selfR[i] = h ? h.d / 1000 : Infinity;
    }
    this.selfMaskDirty = false;
  }

  lidarTick() {
    const C = this.C.lidar, L = this.l, o = this.out, Wt = this.W.weather;
    const due = this.t + 1e-9 >= L.next;
    // deliver the pending scan after its latency, or at once when the next scan is due (latency >= period)
    if (L.pendT >= 0 && (this.t + 1e-9 >= L.pendT || due)) {
      const tmp = this.scanFront; this.scanFront = this.scanBack; this.scanBack = tmp;
      L.pendT = -1; L.ready = true;
      const rec = o.lidar || (o.lidar = { t: 0, ranges_m: null, angle0_deg: 0, dangle_deg: 360 / LIDAR_N, mount: null });
      rec.t = L.scanT; rec.ranges_m = this.scanFront; rec.mount = L.mount; o.lidarNew = true;
    }
    if (!due) return;
    L.next = (L.next || this.t) + 1 / C.rate;
    const F = this._F || (this._F = {});
    if (!this.lidarFrame(F)) return;
    if (this.selfMaskDirty) this.buildSelfMask(F);
    const r = this.r.lidar, ctx = this.ctx, ray = ctx.ray, B = this.scanBack;
    const sunK = Wt.lidar_in_direct_sun ? C.sunK : 1, drop = Wt.lidar_in_direct_sun ? C.sunDrop : 0;
    const sdR = C.acc / 2, opt = this.rayOpt;
    for (let i = 0; i < LIDAR_N; i++) {
      const c = this.cosT[i], s = this.sinT[i];
      const h = ray.cast(F.ox, F.oy, F.oz, c * F.X0 + s * F.Y0, c * F.X1 + s * F.Y1, c * F.X2 + s * F.Y2, C.rWhite * 1000, opt);
      let d = Infinity;
      if (h) {
        const rho = reflectivity(h.name, C.refl);
        const rmax = (C.rBlack + (C.rWhite - C.rBlack) * Math.min(1, Math.max(0, (rho - 0.1) / 0.6))) * sunK;
        const dm = h.d / 1000;
        if (dm <= rmax && !(drop > 0 && r() < drop)) d = Math.round((dm + sdR * ctx.gauss(r)) / C.res) * C.res;
        this.hitPts[i * 3] = h.x; this.hitPts[i * 3 + 1] = h.y; this.hitPts[i * 3 + 2] = h.z;
      }
      if (this.selfR[i] < d) d = this.selfR[i];
      B[i] = d < C.rmin ? Infinity : d;
    }
    // rain: spurious short returns (drops on the window)
    const k = Wt.lidar_spurious_returns_per_scan || 0;
    if (k > 0) { let n = 0; const lim = Math.exp(-k); let p = r(); while (p > lim && n < 50) { n++; p *= r(); } for (let j = 0; j < n; j++) B[Math.floor(r() * LIDAR_N)] = 0.1 + r() * 1.4; }
    // mount pose in the robot frame (known to the team from CAD): sensor x axis yaw and position
    const pm = this.ctx.robot.partMatrix(F.id, this.m4b || (this.m4b = ctx.THREE ? new ctx.THREE.Matrix4() : null));
    if (pm) { const e = pm.elements; L.mount = { x: e[12] / 1000, y: e[13] / 1000, yaw: Math.atan2(e[1], e[0]) }; }
    L.scanT = this.t; L.pendT = this.t + C.latency; L.scans++;
  }

  /* ----------------------------- camera ----------------------------- */
  /** Present a QR code to the camera (team at the start, organiser at the loading zone). */
  presentQR(qr, kind) {
    const r = this.r.cam;
    this.c.qr = { qr: String(qr), kind, t0: this.t, d: 0.5 + r() * 1.5, ang: r() * 50, nextAdj: this.t + 3, tries: 0 };
  }

  cameraTick(dt, xm, ym, psi) {
    const C = this.C.cam, S = this.c, o = this.out, r = this.r.cam, ctx = this.ctx, Wt = this.W.weather;
    if (S.pend.length && S.pend[0].due <= this.t + 1e-9) { o.camera = S.pend.shift().rec; o.camNew = true; }
    if (S.lens > 0) S.lens -= dt;
    else if (Wt.lens_drop_prob_per_min > 0 && r() < Wt.lens_drop_prob_per_min / 60 * dt) S.lens = 120;   // drop stays until wiped (estimate)
    if (this.t + 1e-9 < S.next) return;
    S.next = (S.next || this.t) + 1 / C.fps;
    S.frames++;
    // QR decoding on this frame
    if (S.qr) this.qrFrame(S.qr);
    const q = this.W.paths ? this.W.paths.query(xm, ym, 8) : null;
    let conf = 0, lat = 0, head = 0, ok = false, fp = false, width = 0, surfKey = null, verge = 'grass';
    if (q && q.found) {
      let ty = q.yaw, off = q.off;
      if (Math.abs(wrap(psi - ty)) > Math.PI / 2) { ty = wrap(ty + Math.PI); off = -off; }
      const herr = wrap(psi - ty), visible = q.d <= q.half + 1.5 && Math.abs(herr) <= C.hfov / 2 + 0.1;
      surfKey = surfaceRow(this.P, q.way.surface).key;
      verge = q.way.kind === 'pedestrian' ? 'paved' : 'grass';
      const base = C.base[surfKey + '|' + verge] ?? C.base.default ?? 0.75;
      // shadows: canopy mean × spatial pattern (5 m cells), hardness from weather
      const mean = this.C.shadowMean[this.shadeCls || this.canopyCls] ?? 0.25;
      const sh = Math.min(1, Math.max(0, mean + (valueNoise(xm, ym, 5, this.shadowSeed) - 0.5) * mean * 1.6));
      if (S.lastShadow !== null && Math.abs(sh - S.lastShadow) > 0.3) S.ae = C.aeRec;
      S.lastShadow = sh;
      if (S.ae > 0) S.ae -= 1 / C.fps;
      let glare = 1;
      if (Wt.glare_rule_active) {
        const sun = sunAt(this.C.sun, this.timeMin()), hd = ((-psi * R2D) % 360 + 360) % 360;
        if (sun.elev < 30 && Math.abs(wrap((sun.az - hd) * D2R)) < 25 * D2R) glare = 0.5;
      }
      conf = base * (1 - C.shadowK * sh * Wt.shadow_hardness) * glare * Wt.camera_contrast_factor * (Wt.surface_wet ? Wt.camera_wet_factor : 1) *
        (surfKey === 'sett' ? C.blurSett : 1) * (S.ae > 0 ? 0.6 : 1) * (S.lens > 0 ? 0.75 : 1);
      ok = visible && conf >= C.confMin;
      const sl = C.lat0 + C.lat1 * (1 - Math.min(1, conf));
      lat = off + sl * ctx.gauss(r);
      head = (herr + Math.atan(sl / 3) * ctx.gauss(r)) * R2D;
      width = 2 * q.half * (1 + 0.05 * ctx.gauss(r));
      if (visible && r() < C.pfp) { fp = true; lat += (r() < 0.5 ? -1 : 1) * (0.4 + 0.8 * r()); conf = Math.max(conf, C.confMin + 0.05); ok = true; S.fp++; }
      if (!visible) conf *= 0.3;
    }
    if (ok) S.okFrames++;
    const rec = { t: +this.t.toFixed(3), conf, lateral_err_m: lat, heading_err_deg: head, mask_ok: ok, width_m: width, fp, surface: surfKey, verge };
    S.pend.push({ due: this.t + C.latency, rec });
  }

  /** One decode attempt: QR module size in pixels decides the probability (version 3, 29 modules, estimate). */
  qrFrame(Q) {
    const C = this.C.cam, r = this.r.cam;
    if (this.t >= Q.nextAdj) { Q.d = Math.max(0.35, Q.d * 0.8); Q.ang *= 0.7; Q.nextAdj = this.t + 3; }
    const size = this.P.get('stack.qr_print_m', 0.15), mods = 29;
    const px = size / (2 * Q.d * Math.tan(C.hfov / 2)) * C.w * Math.cos(Q.ang * D2R) / mods;
    const light = Math.min(1, this.W.weather.camera_contrast_factor);
    const p = Math.min(1, Math.max(0, (px - 1.5) / 1.5)) * 0.5 * light;
    Q.tries++;
    if (r() < p) { this.c.qrDone.push({ qr: Q.qr, kind: Q.kind, t: this.t, read_s: this.t - Q.t0, d_m: +Q.d.toFixed(2) }); this.c.qr = null; }
  }

  /* ----------------------------- sonar ------------------------------ */
  sonarTick(xm, ym, psi) {
    const C = this.C.sonar, S = this.s, ctx = this.ctx;
    if (this.t + 1e-9 < S.next) return;
    S.next = (S.next || this.t) + C.period;
    const parts = ctx.robot.sensors('us'); if (!parts.length) return;
    const k = S.k % Math.min(3, parts.length); S.k++;
    const p = parts[k], m = ctx.robot.partWorld(p.id, this.m4); if (!m) return;
    const e = m.elements, r = this.r.sonar, Wt = this.W.weather;
    const ox = e[12] + e[4] * p.l / 2, oy = e[13] + e[5] * p.l / 2, oz = e[14] + e[6] * p.l / 2;
    const half = C.beam / 2 * D2R, rmax = C.rmax * 1000;
    let best = Infinity, name = '';
    const dirs = [[0, 0], [0.8, 0], [-0.8, 0], [0, 0.8], [0, -0.8]];
    for (const [ax, az] of dirs) {
      const a = ax * half, b = az * half, ca = Math.cos(a) * Math.cos(b), sa = Math.sin(a) * Math.cos(b), sb = Math.sin(b);
      // local: forward = +Y, right = +X, up = +Z
      const dx = ca * e[4] + sa * e[0] + sb * e[8], dy = ca * e[5] + sa * e[1] + sb * e[9], dz = ca * e[6] + sa * e[2] + sb * e[10];
      const h = ctx.ray.cast(ox, oy, oz, dx, dy, dz, rmax, this.sonOpt);
      if (h && h.d < best) { best = h.d; name = h.name; }
    }
    let d = best / 1000;
    if (isFinite(d) && /yaya|insan|kişi|köpek/i.test(name) && d > 2 && r() > 0.7) d = Infinity;   // soft target (estimate 0.7)
    // ground echo: lower beam edge meets the ground (realism sonar.ground_echo_rule)
    const zg = oz - (ctx.world.terrain ? ctx.world.terrain(ox, oy) : 0);
    const elev = Math.asin(Math.max(-1, Math.min(1, e[6])));
    const down = half - elev;   // angle of the lower edge below the horizontal
    if (down > 0.01 && zg > 0) {
      const dg = zg / 1000 / Math.sin(down);
      if (dg < d && dg <= C.rmax && r() < C.groundP) { d = dg; S.ground++; }
    }
    // false echoes per surface; grass verge inside the beam footprint within 2 m
    let pf = this.surfaceKey === 'asphalt' ? C.fAsph : C.fSett;
    if (this.W.paths) {
      const q = this.W.paths.query(xm, ym, 6);
      if (q.found) { const edgeDist = q.half - Math.abs(q.off); if (edgeDist < 2 * Math.tan(half) + 0.2) pf = Math.max(pf, C.fGrass); }
    }
    if (r() < pf) { d = Math.min(d, C.rmin + r() * (2 - C.rmin)); S.falseEchoes++; }
    if (Wt.sonar_dropout_prob > 0 && r() < Wt.sonar_dropout_prob) d = Infinity;
    let out = null;
    if (isFinite(d) && d >= C.rmin && d <= C.rmax) out = Math.round((d + C.acc * ctx.gauss(r)) * 1000) / 1000;
    S.pings++;
    // mount (robot frame) for the stack: position and forward axis yaw
    const pm = ctx.robot.partMatrix(p.id, this.m4b || (this.m4b = ctx.THREE ? new ctx.THREE.Matrix4() : null));
    const mount = pm ? { x: pm.elements[12] / 1000, y: pm.elements[13] / 1000, yaw: yawOf(pm.elements[4], pm.elements[5]) } : { x: 0, y: 0.2, yaw: 0 };
    this.out.sonar[k] = { t: +this.t.toFixed(3), id: k, range_m: out, mount };
    this.out.sonarNew = k;
    void psi;
  }

  stats() {
    return {
      gnss: { fixes: this.g.fixes, jumps: this.g.jumps, outages: this.g.outages, canopy: this.canopyCls },
      camera: { frames: this.c.frames, ok_frac: this.c.frames ? +(this.c.okFrames / this.c.frames).toFixed(3) : 0, false_positives: this.c.fp },
      lidar: { scans: this.l.scans }, sonar: { pings: this.s.pings, false_echoes: this.s.falseEchoes, ground_echoes: this.s.ground }
    };
  }
}
