// sim/autonomy.js — our robot's autonomous stack for sim3d.html (contract: sim/CONTRACT.md, module "autonomy").
//
// Layers (helpers in sim/autonomy/):
//   params.js   realism.json accessor + "stack.*" tunables (Ek testler descriptors)
//   sensors.js  sensor models = truth + noise (the only code that reads robot.pose()/state() for control data)
//   stack.js    Jetson stack: EKF [x, y, ψ, IMU offset, GNSS bias], A* on the OSM graph, pure pursuit with lane
//               keeping, on-path lateral-offset local planner (lidar + sonar arcs), behaviours, recovery,
//               give-up rules (lidar lost, position too uncertain without lane, no loading, QR unreadable, route closed)
//   geom.js     geometry, route graph, path index, QR parser
//   viz.js      3D overlays (estimate vs truth, GNSS cloud, route, lookahead, lidar points, lane lines, label)
//   shim.js     stand-in referee when the race module is absent (not a scorer)
//
// Data: sim/data/realism.json (copied from the workflow scratchpad full/realism.json, unchanged).
//
// URL flags (location.hash, read from opts.flags or ctx.flags):
//   gnss=open|stromovka|avenue|dense   GNSS canopy class override (default: course.canopyAt, else "stromovka")
//   iz=1                               keep a 1 Hz trace (truth vs estimate) in the report for replay
//   hava=gunesli|bulutlu|yagmur|alcak_gunes, saat=HH:MM   read as well (race owns them; sensors need them)
//   oto_kamera=0, oto_lidar=0, oto_gnss=0, oto_sonar=0, oto_imu=0, oto_odom=0   switch a sensor off (Ek testler)
//   oto_imu_mod=rv9                    BNO085 9-axis (magnetometer) heading instead of the game rotation vector
//
// API extras beyond CONTRACT: setFault(dev, on) stops a device's data ('gnss'|'imu'|'odom'|'lidar'|'camera'|'sonar');
// setParams() overrides persist across start() until "Varsayılanlara dön" (never stored).
//
// RNG streams: 1 gnss, 2 imu, 3 odometry, 4 lidar, 5 camera, 6 sonar (sensors.js); 20 = spatial shadow hash
// seed (no draws). The stack itself draws no random numbers. Same seed + flags + ticks = same report
// (except report.perf, which holds wall-clock timings).
//
// Units: scene mm (ctx APIs), the stack works in metres; ψ = 0 north, counter-clockwise positive.

import { Params, HAVA, weatherPreset, PARAM_GROUPS, STACK_DEFAULTS } from './autonomy/params.js';
import { PathIndex, RouteGraph, Route, parseQR, wrap, leftOffset, yawOf, R2D, D2R, WIDTH_DEFAULT } from './autonomy/geom.js';
import { SensorSuite } from './autonomy/sensors.js';
import { Stack, BEH_TR } from './autonomy/stack.js';
import { Shim } from './autonomy/shim.js';
import { Viz } from './autonomy/viz.js';

const ROUND_KEY = { 0: 'pre', 1: 'R1', 2: 'R2', 3: 'R3', 4: 'R4' };
const FRAME_FALLBACK = { lat0: 50.1051273, lon0: 14.4274079, mLat: 111231.08951902101, mLon: 71539.29372277975 };   // course2026.json meta.frame copy
const MANUAL_QR_S = 10;   // team types the loading QR when the camera is off (estimate)
const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());   // perf metrics only, never in logic

// stop / give-up reason ids (stack.voluntary, stopRun) in Turkish for the panel and the HUD
const STOP_TR = {
  baslangic_kapali: 'başlangıçta yol kapalı', ilerleme_yok: 'ilerleme yok', konum_belirsiz: 'konum belirsiz', konum_kayip: 'konum kayboldu',
  konum_yok: 'konum yok', lidar_yok: 'lidar verisi yok', qr_okunamadi: 'QR okunamadı', rota_yok: 'rota bulunamadı', sure_bitti: 'süre bitti',
  yol_kapali: 'yol kapalı', yukleme_yok: 'yükleme yapılmadı', estop: 'acil stop', drive_off: 'sürüş kapatıldı', kullanici: 'kullanıcı durdurdu',
  restart: 'yeniden başlatıldı', stopped: 'durduruldu', team_intervention: 'takım müdahalesi', bitti: 'bitti'
};
const stopTr = (r, i18n) => {
  if (i18n && i18n.isEn()) return i18n.STOP_EN[r] || String(r || '').replace(/_/g, ' ');
  return STOP_TR[r] || String(r || '').replace(/_/g, ' ');
};

class Autonomy {
  constructor(ctx, realism, err) {
    this.ctx = ctx; this.realism = realism; this.loadErr = err || null;
    this.P = new Params(realism);
    this.saved = ctx.test ? {} : (ctx.store.get('autonomy-v1', {}) || {});
    this.session = {};   // setParams() overrides (race "Ek testler", probes): kept across start() until reset, never stored
    this.P.apply(this.saved);
    this.running = false; this.stack = null; this.sensors = null; this.shim = null; this.viz = null;
    this.qrQueue = []; this.qrLog = []; this.manual = [];
    this.lastSig = ''; this.domT = 0; this.vizT = 0; this.vizDirty = false; this.internalErr = null;
    this.api = this.makeApi();
    Object.defineProperty(this.api, '_internal', { value: this, enumerable: false });   // headless probes only
    this.hook();
    if (typeof document !== 'undefined' && ctx.ui) this.buildUI();
  }

  makeApi() {
    const A = this;
    return {
      start: (o) => A.start(o), stop: (r) => A.stopRun(r), resume: (o) => A.resume(o),
      enterQR: (qr, kind) => A.enterQR(qr, kind), loadDone: () => A.stack && A.stack.loadDone(), unloadDone: () => A.stack && A.stack.unloadDone(),
      status: () => A.status(), sensors: () => A.sensorsSnapshot(),
      setParams: (o) => A.setParams(o), params: () => A.P.describe(), groups: PARAM_GROUPS,
      // hardware fault injection: 'gnss'|'imu'|'odom'|'lidar'|'camera'|'sonar' stops delivering data (the stack is not told)
      setFault: (dev, on) => (A.sensors ? A.sensors.setFault(dev, on) : false),
      get running() { return A.running; },
      report: () => A.report(),
      viz: { toggle: (k, on) => A.viz && A.viz.toggle(k, on) }
    };
  }

  /* ----------------------------- world ----------------------------- */
  buildWorld() {
    const course = this.ctx.mods.course || null, data = course && course.data || null;
    if (this.world && this.world.course === course) return this.world;
    const wayW = new Map(), wd = { ...WIDTH_DEFAULT, ...(data && data.meta && data.meta.width_defaults_m || {}) };
    for (const w of (data && data.ways) || []) if (!wayW.has(w.id)) wayW.set(w.id, isFinite(w.width_m) && w.width_m > 0 ? +w.width_m : (wd[w.kind] || 3));
    const graph = new RouteGraph((course && course.graph) || (data && data.graph) || null, (id) => wayW.get(id) || 3);
    const paths = data && Array.isArray(data.ways) ? new PathIndex(data.ways, data.meta && data.meta.width_defaults_m) : null;
    const fr = course && course.frame;
    const fromLatLon = fr && typeof fr.fromLatLon === 'function'
      ? (lat, lon) => { const p = fr.fromLatLon(lat, lon); return [p[0] / 1000, p[1] / 1000]; }
      : (lat, lon) => [(lon - FRAME_FALLBACK.lon0) * FRAME_FALLBACK.mLon, (lat - FRAME_FALLBACK.lat0) * FRAME_FALLBACK.mLat];
    const home = course && course.home ? { x: course.home.x / 1000, y: course.home.y / 1000 } : null;
    const homeQR = (course && course.home && course.home.qr) || (data && data.start && data.start.qr) || null;
    this.world = { course, graph: graph.ok ? graph : null, paths, fromLatLon, home, homeQR };
    return this.world;
  }

  /* ---------------------------- lifecycle -------------------------- */
  start(opts) {
    const ctx = this.ctx;
    opts = opts || {};
    if (this.running) this.stopRun('restart');
    const flags = opts.flags && typeof opts.flags.get === 'function' ? opts.flags : ctx.flags;
    const P = this.P;
    P.reset(); P.apply(this.saved); P.apply(this.session); if (opts.overrides) P.apply(opts.overrides);
    const fl = (k) => (flags && flags.has && flags.has(k) ? flags.get(k) : null);
    if (fl('gnss')) P.set('stack.canopy', fl('gnss'));
    if (fl('saat') && /^\d{1,2}:\d{2}$/.test(fl('saat'))) P.set('stack.time_local', fl('saat'));
    if (fl('hava') && HAVA[fl('hava')] && !P.stack.weather) P.set('stack.weather', HAVA[fl('hava')]);
    for (const k of ['kamera', 'lidar', 'gnss', 'sonar', 'imu', 'odom']) if (fl('oto_' + k) === '0') P.set('stack.use_' + (k === 'kamera' ? 'camera' : k), false);
    if (fl('oto_imu_mod') === 'rv9') P.set('stack.imu_mode', 'rv9');
    this.round = String(opts.round ?? fl('tur') ?? '1');
    this.trace = fl('iz') === '1' ? [] : null;
    const W = this.buildWorld();
    const weather = weatherPreset(P, P.stack.weather || null);
    const tl = P.stack.time_local || ((P.node('event.rounds_local') || []).find((r) => r.id === ROUND_KEY[this.round]) || {}).start || '10:00';
    const [hh, mm] = String(tl).split(':').map(Number);
    this.cmdOpt = { decel: P.get('stack.brake_decel_mps2', 1.5) };
    // noise streams follow the run seed (race batches change it in-page); ctx.rngFor exists in core v1.1+
    const seed = opts.seed !== undefined && opts.seed !== null && isFinite(+opts.seed) ? (+opts.seed >>> 0) : ctx.seed;
    const sctx = typeof ctx.rngFor === 'function' && seed !== ctx.seed ? Object.assign(Object.create(ctx), { seed, rng: (k) => ctx.rngFor(seed, k) }) : ctx;
    this.seed = seed;
    this.sensors = new SensorSuite(sctx, P, { paths: W.paths, weather, timeMin0: hh * 60 + (mm || 0) });
    this.sensors.reset();
    const map = { graph: W.graph, fromLatLon: W.fromLatLon, home: W.home, homeQR: W.homeQR };
    if (W.graph) { W.graph.penalty.clear(); W.graph.blocks.length = 0; }
    this.stack = new Stack(P, map, this.robotGeom(), (type, data) => this.onStack(type, data));
    this.t = 0; this.ticks = 0; this.qrQueue = []; this.qrLog = []; this.manual = []; this.fw = { vL: 0, vR: 0, qL: 0, qR: 0, hold: 0 };
    this.M = { dist: 0, moving: 0, errs: [], herrs: [], maxLat: 0, offPath: 0, samples: 0, perfS: 0, perfK: 0, perfN: 0 };
    this.weather = weather; this.timeLocal = tl;
    this.stack.start(0);
    this.standalone = !!opts.standalone || !ctx.mods.race;
    this.shim = this.standalone ? new Shim(ctx, this.api) : null;
    this.running = true;
    ctx.drive(true);
    if (this.shim) this.shim.start(this.round);
    if (this.viz) this.viz.setVisible(true);
    this.vizDirty = true;
    this.emitStatus(true);
    return this.status();
  }

  stopRun(reason) {
    if (!this.running) return;
    this.running = false;
    if (this.stack && this.stack.mode !== 'stopped') this.stack.stop(reason || 'stop');
    if (this.shim) this.shim.stop();
    try { this.ctx.robot.clearCmd(); } catch (e) { /* core may be tearing down */ }
    this.ctx.ui && this.ctx.ui.setHud('autonomy', null);
    this.vizDirty = true; this.emitStatus(true);
  }

  /**
   * Restart after a team intervention (race: robot carried back to the start, CONTRACT 4.6). Keeps the mission
   * (goals, delivery number, payload) and the sensor noise streams; restarts the estimator, heading alignment,
   * route and give-up timers like a fresh program start. o: { qrL, qrU, loaded, delivery, t_round }.
   */
  resume(o) {
    if (!this.stack || !this.sensors) return null;
    o = o || {};
    const st = this.stack, keep = { counts: st.counts, events: st.events, arrivals: st.arrivals, behT: st.behT, decision: st.decision };
    st.start(this.t);
    st.t0 = this.t - (+o.t_round || 0);
    Object.assign(st, keep);
    st.delivery = o.delivery === 2 ? 2 : 1;
    if (o.qrU) st.goals.U = st.goalFromQR(o.qrU);
    st.loaded = !!o.loaded;
    if (st.loaded && st.goals.U) st.phase = 'toU';
    if (o.qrL) st.onQR(o.qrL, 'L');
    st.log('resume', { phase: st.phase, delivery: st.delivery, loaded: st.loaded });
    this.qrQueue = []; this.manual = []; this.fw = { vL: 0, vR: 0, qL: 0, qR: 0, hold: 0 };
    this.resumes = (this.resumes || 0) + 1;
    this.running = true;
    this.ctx.drive(true);
    if (this.viz) this.viz.setVisible(true);
    this.vizDirty = true; this.emitStatus(true);
    return this.status();
  }

  robotGeom() {
    const ex = this.ctx.robot.extents(), lim = this.ctx.robot.limits();
    return { foot: { x0: ex.x0 / 1000, x1: ex.x1 / 1000, y0: ex.y0 / 1000, y1: ex.y1 / 1000 }, track_m: lim.track_m || 0.53, accCore: lim.acc || 1 };
  }

  enterQR(qr, kind) {
    kind = kind === 'U' ? 'U' : kind === 'S' ? 'S' : 'L';
    if (!this.running || !this.stack) return false;
    const ok = !!parseQR(qr);
    this.qrLog.push({ kind, entered_t: +this.t.toFixed(2), valid: ok });
    if (!ok) return false;
    if (this.P.stack.use_camera) { this.qrQueue.push({ qr: String(qr), kind }); this.nextQR(); }
    else if (kind === 'L') this.manual.push({ at: this.t + MANUAL_QR_S, qr: String(qr), kind });
    else this.qrLog.push({ kind, unreadable: true, t: +this.t.toFixed(2), why: 'kamera kapalı' });
    if (kind === 'L' && this.stack.beh === 'bekle_qr') this.stack.setBeh('qr_oku');
    return true;
  }
  nextQR() { if (this.sensors && !this.sensors.c.qr && this.qrQueue.length) { const q = this.qrQueue.shift(); this.sensors.presentQR(q.qr, q.kind); } }

  onStack(type, data) {
    const ctx = this.ctx, t = ctx.clock.t;
    if (type === 'arrived') {
      ctx.emit('autonomy:arrived', { zone: data.zone, t, est: { x: data.est.x * 1000, y: data.est.y * 1000 } });
      if (this.shim) this.shim.onArrived(data.zone);
    } else if (type === 'decision') ctx.emit('autonomy:decision', { repeat: !!data.repeat, t });
    else if (type === 'stop') ctx.emit('autonomy:stop', { reason: data.reason, t });
    this.statusChanged = true;
  }

  /* ------------------------------ ticks ---------------------------- */
  hook() {
    const ctx = this.ctx;
    ctx.on('tick:control', (ev) => { if (this.running) this.safe(() => this.control(ev.dt)); });
    ctx.on('tick:post', (ev) => { if (this.running) this.safe(() => this.post(ev.dt)); });
    ctx.on('frame', (ev) => this.safe(() => this.frame(ev.dt)));
    ctx.on('drive', (d) => { if (d && d.on === false) { if (this.running) this.stopRun('drive_off'); this.hideViz(); } });
    // the estimate/route drawing belongs to the course modes; Tasarım and the test course hide it
    ctx.on('mode', (e) => { if (e && e.mode === 'tasarim') this.hideViz(); });
    ctx.on('env', (e) => { if (e && e.id === 'test') this.hideViz(); });
    ctx.on('estop', (d) => { if (this.running && d && d.on && this.stack) { this.stack.estop(); this.statusChanged = true; } });
    ctx.on('harness:brownout', () => {
      if (!this.running || !this.stack) return;
      this.stack.fault(this.P.get('stack.reboot_s', 60)); this.sensors.rebootImu(); this.fw.hold = 0.8; this.statusChanged = true;
    });
    const dirty = () => { if (this.sensors) this.sensors.selfMaskDirty = true; if (this.stack) { const g = this.robotGeom(); this.stack.robot.foot = g.foot; this.stack.robot.track_m = g.track_m; this.stack.cfg(); } };
    ctx.on('layout', dirty); ctx.on('base', dirty); ctx.on('payload', () => { if (this.sensors) this.sensors.selfMaskDirty = true; });
    ctx.on('report', () => { if (this.viz && (this.running || this.vizDirty)) this.safe(() => this.drawViz()); });
    ctx.on('lang', () => {
      if (this.panel) {
        const i18n = ctx.i18n, en = !!(i18n && i18n.isEn());
        if (ctx.ui && ctx.ui.setPanelTitle) ctx.ui.setPanelTitle('autonomy', en ? 'Autonomous stack (Jetson simulation)' : 'Otonom yığın (Jetson benzetimi)');
        this.renderUI();
        this.updateDom();
        if (this.viz && this.stack) this.drawViz();
      }
    });
  }

  hideViz() { if (this.viz && !this.running) { this.viz.setVisible(false); this.ctx.markDirty && this.ctx.markDirty(); } }

  safe(fn) {
    try { fn(); } catch (e) {
      if (!this.internalErr) { this.internalErr = String(e && e.stack || e); console.error('[autonomy]', e); }
      if (this.running) { this.running = false; try { this.ctx.robot.setCmd(0, 0); } catch (e2) { /* ignore */ } }
    }
  }

  control(dt) {
    const ctx = this.ctx, S = this.sensors, st = this.stack;
    this.t += dt; this.ticks++;
    if (this.shim) this.shim.tick(dt);
    const t0 = now();
    S.tick(dt);
    const t1 = now();
    // decoded QR codes reach the stack; manual entries (camera off) after their delay
    while (S.c.qrDone.length) { const q = S.c.qrDone.shift(); this.qrLog.push({ kind: q.kind, read_s: +q.read_s.toFixed(2), d_m: q.d_m, t: +q.t.toFixed(2) }); st.onQR(q.qr, q.kind); this.nextQR(); }
    for (let i = 0; i < this.manual.length; i++) if (this.manual[i].at <= this.t) { const q = this.manual.splice(i--, 1)[0]; this.qrLog.push({ kind: q.kind, manual: true, t: +this.t.toFixed(2) }); st.onQR(q.qr, q.kind); }
    st.tick(this.t, dt, S.out);
    this.M.perfS += t1 - t0; this.M.perfK += now() - t1; this.M.perfN++;
    this.motor(dt);
    const sig = st.mode + '|' + st.beh + '|' + st.goalKey;
    if (sig !== this.lastSig || this.statusChanged) { this.lastSig = sig; this.statusChanged = false; ctx.emit('autonomy:status', this.status()); }
    // standalone: once the stack has stopped (mission done or gave up) and the wheels are still, end the run
    // (with the race module, the race ends the attempt and calls stop())
    if (this.standalone && st.mode === 'stopped' && this.fw.vL === 0 && this.fw.vR === 0) this.stopRun(st.stopReason || 'bitti');
  }

  /**
   * EFeru hub-motor board model between the stack and the core: 1-tick command latency, first-order speed
   * loop per wheel (drive.speed_loop_tau_s), reported-speed bias (+5 %: the loop regulates the reported speed,
   * so the true speed is lower), serial timeout (drive.firmware.serial_timeout_s) when the Jetson is down.
   */
  motor(dt) {
    const P = this.P, st = this.stack, F = this.fw, tr = this.stack.robot.track_m;
    const bias = P.get('drive.speed_bias_fraction', 0.05), corr = P.stack.odom_bias_corr;
    const tau = P.get('drive.speed_loop_tau_s', 0.15), a = 1 - Math.exp(-dt / Math.max(0.01, tau));
    let vLc, vRc;
    if (st.mode === 'fault') {
      F.hold -= dt;
      if (F.hold > 0) { vLc = F.qL; vRc = F.qR; } else { vLc = 0; vRc = 0; }
    } else {
      const v = st.cmd.v * (1 + corr), w = st.cmd.w * (1 + corr);
      vLc = F.qL; vRc = F.qR; F.qL = v - w * tr / 2; F.qR = v + w * tr / 2;   // one tick latency
    }
    F.vL += a * (vLc - F.vL); F.vR += a * (vRc - F.vR);
    if (Math.abs(F.vL) < 1e-4) F.vL = 0; if (Math.abs(F.vR) < 1e-4) F.vR = 0;
    const k = 1 / (1 + bias);
    // the board's speed loop also brakes (motor braking): the core applies it up to the tyre grip (decel option)
    this.ctx.robot.setCmd((F.vL + F.vR) / 2 * k, (F.vR - F.vL) / tr * k, this.cmdOpt || (this.cmdOpt = { decel: 1.5 }));
  }

  /** Truth-side metrics (report only). */
  post(dt) {
    const ctx = this.ctx, M = this.M, st = ctx.robot.state();
    M.dist += Math.abs(st.v) * dt; if (Math.abs(st.v) > 0.05) M.moving += dt;
    if (this.ticks % 5) return;
    const p = ctx.robot.pose(), e = this.stack.ekf, xm = p.x / 1000, ym = p.y / 1000;
    if (e.ok && this.stack.headingOk) {
      M.errs.push(Math.hypot(e.x[0] - xm, e.x[1] - ym));
      M.herrs.push(Math.abs(wrap(e.x[2] - p.yaw)) * R2D);
    }
    const W = this.world, drivingBeh = this.stack.mode === 'run' || this.stack.mode === 'returning';
    if (W && W.paths && drivingBeh && this.stack.route && this.stack.beh !== 'hizalama') {
      const course = W.course, inSA = course && typeof course.inServiceArea === 'function' ? course.inServiceArea(p.x, p.y) : false;
      const q = W.paths.query(xm, ym, 12);
      if (!inSA && q.found) {
        M.samples++;
        if (q.d > M.maxLat) M.maxLat = q.d;
        if (q.d > q.half) M.offPath += 0.1;
      }
    }
    if (this.trace && this.ticks % 50 === 0 && this.trace.length < 4000) {
      this.trace.push([+this.t.toFixed(1), +xm.toFixed(2), +ym.toFixed(2), e.ok ? +e.x[0].toFixed(2) : null, e.ok ? +e.x[1].toFixed(2) : null, this.stack.beh]);
    }
  }

  /* --------------------------- status / API ------------------------ */
  status() {
    if (!this.stack) return { mode: 'idle', behaviour: 'bosta', goal: null, est: null, err_m: null };
    const s = this.stack.status();
    if (s.est) { const p = this.ctx.robot.pose(); s.err_m = Math.hypot(s.est.x - p.x, s.est.y - p.y) / 1000; } else s.err_m = null;
    s.standalone = this.standalone; s.running = this.running;
    return s;
  }

  emitStatus() { this.lastSig = this.stack ? this.stack.mode + '|' + this.stack.beh + '|' + this.stack.goalKey : ''; this.ctx.emit('autonomy:status', this.status()); }

  sensorsSnapshot() {
    const o = this.sensors && this.sensors.out;
    if (!o) return { gnss: null, imu: null, odom: null, lidar: null, camera: null, sonar: [] };
    const l = o.lidar ? { ...o.lidar, ranges_m: Array.from(o.lidar.ranges_m, (v) => (isFinite(v) ? +v.toFixed(3) : null)) } : null;
    return { gnss: o.gnss && { ...o.gnss }, imu: o.imu && { ...o.imu }, odom: o.odom && { ...o.odom }, lidar: l, camera: o.camera && { ...o.camera }, sonar: o.sonar.map((r) => r && { ...r }) };
  }

  setParams(over) {
    const bad = this.P.apply(over || {});
    for (const k of Object.keys(over || {})) if (!bad.includes(k)) this.session[k] = over[k];
    if (this.sensors) this.sensors.cfg();
    if (this.stack) this.stack.cfg();
    return { rejected: bad, overrides: { ...this.P.overrides } };
  }

  report() {
    const st = this.stack, M = this.M, q = (a, p) => { if (!a.length) return null; const s = a.slice().sort((x, y) => x - y); return +s[Math.min(s.length - 1, Math.floor(p * s.length))].toFixed(3); };
    const base = { ok: !this.internalErr, est: true, schema: 'robotour-autonomy-report/1', realism: this.P.source, realism_error: this.loadErr };
    if (this.internalErr) base.error = this.internalErr.slice(0, 2000);
    if (!st) return { ...base, started: false };
    const c = st.counts;
    return {
      ...base, started: true, running: this.running, standalone: this.standalone, round: this.round, weather: this.weather.id, time_local: this.timeLocal,
      overrides: { ...this.P.overrides },
      mission: { mode: st.mode, behaviour: st.beh, phase: st.phase, delivery: st.delivery, arrivals: st.arrivals, decision: st.decision, stop_reason: st.stopReason, done: st.phase === 'done' },
      t_s: +this.t.toFixed(2), distance_m: +M.dist.toFixed(1), moving_s: +M.moving.toFixed(1), mean_speed: M.moving > 0 ? +(M.dist / M.moving).toFixed(3) : 0,
      max_lat_err_m: +M.maxLat.toFixed(2), off_path_s: +M.offPath.toFixed(1), lat_samples: M.samples,
      est_err_p50_m: q(M.errs, 0.5), est_err_p95_m: q(M.errs, 0.95), est_err_max_m: M.errs.length ? +Math.max(...M.errs).toFixed(2) : null, heading_err_p95_deg: q(M.herrs, 0.95),
      replans: c.replans, stops: c.stops, backups: c.backups, relocs: c.relocs, stuck: c.stuck, ekf_resets: c.ekf_resets, rotations: c.rotations,
      lane_updates: c.lane_updates, lane_rejected: c.lane_rejected, gnss_rejected: c.gnss_rejected, plans: c.plans,
      behaviour_s: Object.fromEntries(Object.entries({ ...st.behT, [st.beh]: (st.behT[st.beh] || 0) + (st.t - st.behStart) }).map(([k, v]) => [k, +v.toFixed(1)])),
      sensors: this.sensors.stats(), qr: this.qrLog.slice(0, 20), events: st.events.slice(0, 300),
      shim: this.shim ? this.shim.report() : null,
      perf: { note: 'wall-clock, not deterministic', ticks: M.perfN, sensors_ms_per_tick: M.perfN ? +(M.perfS / M.perfN).toFixed(4) : 0, stack_ms_per_tick: M.perfN ? +(M.perfK / M.perfN).toFixed(4) : 0 },
      trace: this.trace || undefined
    };
  }

  /* ------------------------------ visuals --------------------------- */
  frame(dt) {
    if (!this.viz && !this.panel) return;
    this.vizT += dt; this.domT += dt;
    if ((this.running || this.vizDirty) && this.vizT >= 0.1) { this.vizT = 0; this.drawViz(); }
    if (this.domT >= 0.25) { this.domT = 0; this.updateDom(); }
  }

  drawViz() {
    if (!this.viz || !this.stack) return;
    this.vizDirty = false;
    const i18n = this.ctx.i18n, en = !!(i18n && i18n.isEn());
    const p = this.ctx.robot.pose(), z0 = this.ctx.world.terrain ? this.ctx.world.terrain(p.x, p.y) : 0;
    const st = this.stack, bad = st.mode === 'stopped' && st.beh === 'vazgecti';
    const bTxt = en ? (i18n.BEH_EN[st.beh] || st.beh) : (BEH_TR[st.beh] || st.beh);
    const gMap = en ? i18n.GOAL_EN : { L: 'yükleme', U: 'boşaltma', S: 'servis' };
    const label = (st.mode === 'fault' ? '⚠ ' : '') + bTxt + (st.goalKey && st.route && st.mode !== 'stopped' ? ' → ' + (gMap[st.goalKey] || st.goalKey) : '');
    this.viz.update({ truth: p, z0, stack: st, sensors: this.sensors, label, labelColor: bad ? '#ff8f8f' : st.mode === 'fault' ? '#ffd27a' : '#ffffff' });
    this.ctx.markDirty();
  }

  /* -------------------------------- UI ------------------------------ */
  buildUI() {
    const ctx = this.ctx, ui = ctx.ui, i18n = ctx.i18n;
    const en = () => !!(i18n && i18n.isEn());
    if (!document.getElementById('sim-autonomy-css')) {
      const st = document.createElement('style'); st.id = 'sim-autonomy-css';
      st.textContent = `
.m-autonomy-grid{display:grid;grid-template-columns:auto 1fr;gap:2px 10px;font-size:.82rem;margin:0 0 8px}
.m-autonomy-grid dt{color:#5b6677}.m-autonomy-grid dd{margin:0;font-variant-numeric:tabular-nums}
.m-autonomy-row{display:flex;flex-wrap:wrap;gap:6px;margin:6px 0}
.m-autonomy-row .tb{min-height:38px}
.m-autonomy-det{border-top:1px solid var(--line,#d8dee6);padding:4px 0}
.m-autonomy-det summary{cursor:pointer;font-weight:600;font-size:.84rem;min-height:30px;display:flex;align-items:center}
.m-autonomy-f{display:grid;grid-template-columns:1fr 92px;gap:4px 8px;align-items:center;font-size:.8rem;margin:4px 0}
.m-autonomy-f input[type=number],.m-autonomy-f select{width:100%;min-height:32px;box-sizing:border-box}
.m-autonomy-f input[type=checkbox]{width:22px;height:22px;justify-self:start}
.m-autonomy-est{font-size:.7rem;color:#9a6b00;margin-left:4px}
.m-autonomy-leg{display:flex;flex-wrap:wrap;gap:4px 10px;font-size:.76rem;margin:4px 0}
.m-autonomy-leg label{display:flex;align-items:center;gap:4px;min-height:30px}
.m-autonomy-sw{display:inline-block;width:12px;height:12px;border-radius:2px}
.m-autonomy-note{font-size:.74rem;color:#5b6677;margin:6px 0 0}`;
      document.head.appendChild(st);
    }
    this.vizChecks = { est: true, gnss: true, route: true, lidar: true, lane: true, label: true };
    const body = ui.addPanel({ id: 'autonomy', title: en() ? 'Autonomous stack (Jetson simulation)' : 'Otonom yığın (Jetson benzetimi)', col: 'right' });
    this.panel = body;
    if (ctx.THREE && ctx.scene && !this.viz) this.viz = new Viz(ctx);
    this.renderUI();
  }

  renderUI() {
    const ctx = this.ctx, i18n = ctx.i18n, body = this.panel;
    if (!body) return;
    const en = !!(i18n && i18n.isEn());
    const trEn = (tr, enTxt) => (en ? enTxt : tr);
    const openGroups = new Set([...body.querySelectorAll('.m-autonomy-det[open]')].map((d) => d.dataset.g));
    body.innerHTML = '';
    const dl = document.createElement('dl'); dl.className = 'm-autonomy-grid'; body.appendChild(dl);
    this.dom = {};
    const fields = en
      ? [['mode', 'State'], ['beh', 'Behaviour'], ['goal', 'Goal'], ['err', 'Pose error (true)'], ['sd', 'Pose uncertainty'], ['gnss', 'GNSS'], ['lane', 'Camera lane'], ['obs', 'Obstacle']]
      : [['mode', 'Durum'], ['beh', 'Davranış'], ['goal', 'Hedef'], ['err', 'Konum hatası (gerçek)'], ['sd', 'Konum belirsizliği'], ['gnss', 'GNSS'], ['lane', 'Kamera şerit'], ['obs', 'Engel']];
    for (const [k, lab] of fields) {
      const dt = document.createElement('dt'); dt.textContent = lab; const dd = document.createElement('dd'); dd.textContent = '–'; dl.append(dt, dd); this.dom[k] = dd;
    }
    const row = document.createElement('div'); row.className = 'm-autonomy-row'; body.appendChild(row);
    const btn = (label, fn, cls, aria) => { const b = document.createElement('button'); b.type = 'button'; b.className = 'tb' + (cls ? ' ' + cls : ''); b.textContent = label; if (aria) b.setAttribute('aria-label', aria); b.addEventListener('click', fn); row.appendChild(b); return b; };
    this.bSolo = btn(trEn('Hakemsiz dene (tur 1)', 'Run without referee (R1)'), () => this.start({ round: '1', standalone: true }), 'pri', trEn('Yığını hakem modülü olmadan dene', 'Run stack without referee module'));
    btn(trEn('Durdur', 'Stop'), () => this.stopRun('kullanici'), 'dng', trEn('Otonom yığını durdur', 'Stop autonomous stack'));
    // legend + visual toggles
    const leg = document.createElement('div'); leg.className = 'm-autonomy-leg'; body.appendChild(leg);
    const legItems = en
      ? [['est', '#2f6fd6', 'estimated pose'], ['gnss', '#ff5a00', 'raw GNSS'], ['route', '#f5c518', 'route + lookahead'], ['lidar', '#19d3e6', 'lidar (est. frame)'], ['lane', '#2bd46a', 'lane perception'], ['label', '#1d2a3a', 'behaviour label']]
      : [['est', '#2f6fd6', 'tahmini konum'], ['gnss', '#ff5a00', 'GNSS ham'], ['route', '#f5c518', 'rota + ileri bakış'], ['lidar', '#19d3e6', 'lidar (tahmin çerçevesi)'], ['lane', '#2bd46a', 'şerit algısı'], ['label', '#1d2a3a', 'davranış etiketi']];
    for (const [k, col, lab] of legItems) {
      const l = document.createElement('label'); const c = document.createElement('input'); c.type = 'checkbox'; c.checked = this.vizChecks[k] !== false;
      c.setAttribute('aria-label', lab); c.addEventListener('change', () => { this.vizChecks[k] = c.checked; if (this.viz) { this.viz.toggle(k, c.checked); this.vizDirty = true; } });
      const sw = document.createElement('span'); sw.className = 'm-autonomy-sw'; sw.style.background = col;
      l.append(c, sw, document.createTextNode(lab)); leg.appendChild(l);
    }
    // parameters
    const groups = {};
    for (const d of this.P.describe()) {
      if (!groups[d.g]) {
        const det = document.createElement('details'); det.className = 'm-autonomy-det'; det.dataset.g = d.g;
        if (openGroups.has(d.g)) det.open = true;
        const sm = document.createElement('summary'); sm.textContent = (en && i18n.PARAM_GROUPS_EN[d.g]) || PARAM_GROUPS[d.g] || d.g; det.appendChild(sm); body.appendChild(det); groups[d.g] = det;
      }
      const f = document.createElement('label'); f.className = 'm-autonomy-f';
      const lbl = (en && i18n.PARAM_LABEL_EN[d.path]) || d.label;
      const unitTxt = en && d.unit === '°/dk' ? '°/min' : en && d.unit === '/kare' ? '/frame' : d.unit;
      const name = document.createElement('span'); name.textContent = lbl + (unitTxt ? ' (' + unitTxt + ')' : '');
      if (d.basis === 'estimate') { const e = document.createElement('span'); e.className = 'm-autonomy-est'; e.textContent = trEn('tahmin', 'est.'); name.appendChild(e); }
      else if (d.basis) { const e = document.createElement('span'); e.className = 'm-autonomy-est'; e.style.color = '#3b6b3b'; e.textContent = d.basis; name.appendChild(e); }
      let inp;
      if (d.kind === 'bool') { inp = document.createElement('input'); inp.type = 'checkbox'; inp.checked = !!d.value; }
      else if (d.kind === 'enum') {
        inp = document.createElement('select');
        for (const [v, t] of d.options) {
          const o = document.createElement('option'); o.value = v; o.textContent = (en && i18n.PARAM_OPT_EN[v]) || t;
          if (String(d.value) === v) o.selected = true; inp.appendChild(o);
        }
      } else { inp = document.createElement('input'); inp.type = 'number'; if (isFinite(d.min)) inp.min = d.min; if (isFinite(d.max)) inp.max = d.max; inp.step = d.step || 'any'; inp.value = d.value; }
      inp.setAttribute('aria-label', lbl);
      inp.title = d.path + (isFinite(d.min) ? ' [' + d.min + ' … ' + d.max + ']' : '');
      inp.addEventListener('change', () => {
        let v = d.kind === 'bool' ? inp.checked : d.kind === 'enum' ? inp.value : +inp.value;
        if (d.kind === 'num' && isFinite(d.min) && isFinite(d.max)) { v = Math.min(d.max, Math.max(d.min, v)); inp.value = v; }
        this.P.set(d.path, v); this.saved[d.path] = v;
        if (!ctx.test) ctx.store.set('autonomy-v1', this.saved);
        this.setParams({});
      });
      f.append(name, inp); groups[d.g].appendChild(f);
    }
    const reset = document.createElement('div'); reset.className = 'm-autonomy-row'; body.appendChild(reset);
    const rb = document.createElement('button'); rb.type = 'button'; rb.className = 'tb'; rb.textContent = trEn('Varsayılanlara dön', 'Reset to defaults'); rb.setAttribute('aria-label', trEn('Otonom parametrelerini varsayılana döndür', 'Reset autonomy parameters to defaults'));
    rb.addEventListener('click', () => { this.saved = {}; this.session = {}; if (!ctx.test) ctx.store.set('autonomy-v1', {}); this.P.reset(); this.setParams({}); this.renderUI(); this.updateDom(); });
    reset.appendChild(rb);
    const note = document.createElement('p'); note.className = 'm-autonomy-note';
    note.textContent = en
      ? ('Sensor error models come from sim/data/realism.json; most values are estimates (unmeasured). "stack.*" parameters are team estimates. The stack never reads true pose: it works only from sensor records, the OSM road graph, and QR strings.' + (this.P.source === 'fallback' ? ' realism.json failed to load: using built-in defaults.' : ''))
      : ('Sensör hata modelleri sim/data/realism.json dosyasından gelir; çoğu değer tahmindir (ölçülmedi). "stack.*" ayarları ekibin tahminidir. Yığın gerçek konumu görmez: yalnızca sensör kayıtları, OSM yol ağı ve QR metinleriyle çalışır.' + (this.P.source === 'fallback' ? ' realism.json yüklenemedi: yerleşik varsayılanlar kullanılıyor.' : ''));
    body.appendChild(note);
  }

  updateDom() {
    if (!this.dom) return;
    const ui = this.ctx.ui, i18n = this.ctx.i18n, en = !!(i18n && i18n.isEn());
    const fmt = ui.fmt || ((v, d) => (+v).toFixed(d)), D = this.dom;
    const trEn = (tr, enTxt) => (en ? enTxt : tr);
    if (this.bSolo) this.bSolo.hidden = !!this.ctx.mods.race;
    if (!this.stack) { D.mode.textContent = trEn('hazır (başlatılmadı)', 'ready (not started)'); return; }
    const s = this.status(), st = this.stack, o = this.sensors.out;
    const MODE = en ? i18n.AUTO_MODE_EN : { idle: 'boşta', run: 'çalışıyor', wait_load: 'yükleme bekliyor', wait_unload: 'boşaltma bekliyor', returning: 'dönüyor', stopped: 'durdu', fault: 'arıza' };
    D.mode.textContent = (MODE[s.mode] || s.mode) + (this.standalone ? trEn(' · hakemsiz', ' · no referee') : '') + (this.running ? '' : trEn(' · kapalı', ' · idle'));
    const bStr = en ? (i18n.BEH_EN[st.beh] || s.behaviour_tr) : s.behaviour_tr;
    D.beh.textContent = bStr + (s.stop_reason ? ' (' + stopTr(s.stop_reason, i18n) + ')' : '');
    const gStr = s.goal ? (en ? (i18n.GOAL_EN[s.goal.zone] || s.goal.zone_tr) : s.goal.zone_tr) : '';
    D.goal.textContent = s.goal ? gStr + (s.remain_m !== null ? ' · ' + fmt(s.remain_m, 0) + trEn(' m kaldı', ' m left') : '') : '–';
    D.err.textContent = s.err_m !== null && s.err_m !== undefined ? fmt(s.err_m, 2) + ' m' : '–';
    D.sd.textContent = st.ekf.ok ? '±' + fmt(st.ekf.posSd(), 2) + ' m (1σ)' + (st.headingOk ? '' : trEn(' · yön bilinmiyor', ' · heading unknown')) : '–';
    const g = o.gnss;
    D.gnss.textContent = g ? (g.fix ? 'fix' + (g.sbas ? ' SBAS' : '') + ' · hAcc ' + fmt(g.hacc_m, 1) + ' m · ' + g.num_sats + trEn(' uydu · ', ' sats · ') + this.sensors.canopyCls : trEn('fix yok', 'no fix')) : '–';
    const c = o.camera;
    D.lane.textContent = c ? (c.mask_ok ? trEn('var', 'ok') : trEn('yok', 'none')) + trEn(' · güven ', ' · conf ') + fmt(c.conf, 2) + (c.fp ? trEn(' · YANLIŞ YOL', ' · WRONG LANE') : '') + (st.laneOk ? trEn(' · kullanılıyor', ' · active') : '') : '–';
    D.obs.textContent = st.freeD < 3 ? trEn('serbest ', 'clear ') + fmt(st.freeD, 1) + ' m' : trEn('yol açık', 'path clear');
    if (this.running) {
      ui.setHud('autonomy', '<b>' + trEn('Otonom:', 'Autonomy:') + '</b> ' + ui.esc(bStr) + (s.err_m !== null && s.err_m !== undefined ? trEn(' · hata ', ' · err ') + fmt(s.err_m, 1) + ' m' : '') + ' · v ' + fmt(st.cmd.v, 2) + ' m/s');
      ui.setWarn('autonomy', st.beh === 'vazgecti' ? 'bad' : st.mode === 'fault' ? 'bad' : 'warn',
        st.beh === 'vazgecti' ? trEn('Otonom: gönüllü durdu (', 'Autonomy: voluntary stop (') + stopTr(st.stopReason, i18n) + ')' : st.mode === 'fault' ? trEn('Otonom: Jetson yeniden başlıyor', 'Autonomy: Jetson rebooting') : st.ekf.ok && st.ekf.posSd() > 2.5 ? trEn('Otonom: konum belirsiz', 'Autonomy: pose uncertain') : null);
    } else ui.setWarn('autonomy', 'warn', null);
  }
}

/* ------------------------------ module API ---------------------------- */
let INSTANCE = null;
export async function init(ctx) {
  let realism = null, err = null;
  try { realism = await ctx.fetchJSON('sim/data/realism.json'); } catch (e) { err = String(e && e.message || e); console.warn('[autonomy] realism.json:', err); }
  INSTANCE = new Autonomy(ctx, realism, err);
  return INSTANCE.api;
}

/**
 * Self-test (< 2 s): QR parser, geometry sign conventions, a closed-loop stack run on a synthetic 210 m
 * path with a 2.5 m GNSS bias and an unknown IMU yaw zero (must align, keep the lane and arrive), and —
 * with the course module — the round 1 A* length against course2026.json routes_2026.
 */
export async function selfTest(ctx) {
  const checks = {}, t0 = now();
  checks.qr = !!parseQR('geo:50.1038082,14.4240751') && !!parseQR('geo:50.10382085,14.42407514') && !parseQR('geo:abc') && !parseQR('http://x');
  checks.sign_left = leftOffset(-1, 0, 0, 0, 0) > 0 && Math.abs(yawOf(-1, 0) - Math.PI / 2) < 1e-9;
  const syn = synthRun(INSTANCE ? INSTANCE.realism : null);
  checks.synthetic = syn;
  const course = ctx.mods.course;
  if (course && INSTANCE) {
    const W = INSTANCE.buildWorld(), data = course.data;
    if (W.graph && data && Array.isArray(data.routes_2026)) {
      const r1 = data.routes_2026.find((r) => String(r.round) === '1'), L = data.loading.find((l) => String(l.round) === '1');
      const S = W.graph.project(0, 0), G = W.graph.project(L.x, L.y);
      const rt = S && G ? W.graph.plan(S, G) : null;
      checks.route_r1 = { ok: !!rt && Math.abs(rt.len - r1.start_to_load_m) < 0.1 * r1.start_to_load_m, len_m: rt ? +rt.len.toFixed(1) : null, ref_m: r1.start_to_load_m };
    }
  }
  const ok = checks.qr && checks.sign_left && syn.ok && (!checks.route_r1 || checks.route_r1.ok);
  return { ok, checks, ms: Math.round(now() - t0) };
}

/** Closed-loop synthetic test of the stack (no ctx): unicycle truth, simple sensor stand-ins. */
export function synthRun(realism, opt) {
  opt = opt || {};
  const P = new Params(realism);
  P.set('stack.use_lidar', false); P.set('stack.use_sonar', false);   // the synthetic world has no obstacles and no scan source
  if (opt.overrides) P.apply(opt.overrides);
  // 210 m path north then north-east, 3 m wide
  const g = { nodes: [{ id: 'a', x: 0, y: 0 }, { id: 'b', x: 30000, y: 180000 }], edges: [{ id: 'e0', a: 'a', b: 'b', len_mm: 100000 + Math.hypot(30000, 80000), pts: [[0, 0], [0, 100000], [30000, 180000]], in_area: true, way: 1 }] };
  const graph = new RouteGraph(g, () => 3);
  const truthRoute = new Route([[0, 0], [0, 100], [30, 180]], [-1, -1, -1], [], () => 1.5);
  const map = { graph, fromLatLon: (lat, lon) => [lon * 10, lat * 10], home: { x: 0, y: 0 }, homeQR: 'geo:0,0' };
  const events = [];
  const st = new Stack(P, map, { foot: { x0: -0.33, x1: 0.33, y0: -0.6, y1: 0.2 }, track_m: 0.53, accCore: 1 }, (type, d) => events.push([type, d]));
  let s = 12345; const rnd = () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
  const gau = () => { let u = 0; while (u === 0) u = rnd(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rnd()); };
  const T = { x: 0.4, y: -3, psi: 0.15, v: 0, w: 0 }, bias = [2.0, -1.5], boot = 0.7, dt = 0.02;
  const S = { gnss: null, imu: { t: 0, yaw_deg: 0, yaw_rate_dps: 0, source: 'game' }, odom: { t: 0, v_left_mps: 0, v_right_mps: 0 }, lidar: null, camera: null, sonar: [null, null, null], gnssNew: false, camNew: false, lidarNew: false, sonarNew: -1 };
  st.start(0); st.onQR('geo:18,3', 'L');
  let maxOff = 0, t = 0, arrived = false;
  const pr = {};
  for (let n = 0; n < 40000 && !arrived; n++) {
    t += dt;
    S.gnssNew = n % 10 === 0; S.camNew = n % 3 === 0;
    if (S.gnssNew) S.gnss = { t, lat: (T.y + bias[1] + 0.15 * gau()) / 10, lon: (T.x + bias[0] + 0.15 * gau()) / 10, x_m: null, y_m: null, hacc_m: 2.5, fix: 1, sbas: true, speed_mps: Math.abs(T.v), cog_deg: null };
    S.imu.yaw_deg = (T.psi + boot) * R2D; S.imu.t = t;
    S.odom.v_left_mps = (T.v - T.w * 0.265) * 1.05; S.odom.v_right_mps = (T.v + T.w * 0.265) * 1.05; S.odom.t = t;   // +5 % reported speed (realism drive.speed_bias_fraction)
    if (S.camNew) {
      const q = truthRoute.project(T.x, T.y, 0, Infinity, pr); let off = q.off, ty = q.yaw;
      if (Math.abs(wrap(T.psi - ty)) > Math.PI / 2) { ty = wrap(ty + Math.PI); off = -off; }
      S.camera = { t, conf: 0.9, lateral_err_m: off + 0.08 * gau(), heading_err_deg: wrap(T.psi - ty) * R2D + gau(), mask_ok: q.d < 3, width_m: 3 };
    }
    const c = st.tick(t, dt, S);
    T.v += Math.max(-dt, Math.min(dt, c.v - T.v)); T.w = c.w;
    T.psi = wrap(T.psi + T.w * dt); T.x += -Math.sin(T.psi) * T.v * dt; T.y += Math.cos(T.psi) * T.v * dt;
    if (st.headingOk && T.y > 3) maxOff = Math.max(maxOff, truthRoute.project(T.x, T.y, 0, Infinity, pr).d);
    arrived = events.some((e) => e[0] === 'arrived');
  }
  const err = st.ekf.ok ? Math.hypot(st.ekf.x[0] - T.x, st.ekf.x[1] - T.y) : null;
  const goalD = Math.hypot(T.x - 30, T.y - 180);
  return { ok: arrived && maxOff < 1.0 && err !== null && err < 0.8 && goalD < 10, arrived, t_s: +t.toFixed(1), max_off_m: +maxOff.toFixed(2), est_err_m: err === null ? null : +err.toFixed(2), goal_dist_m: +goalD.toFixed(2), lane_updates: st.counts.lane_updates };
}

export { STACK_DEFAULTS, D2R };
