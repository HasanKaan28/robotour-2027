// sim/autonomy/shim.js
// Stand-in referee used ONLY when the race module is absent (or start({standalone: true})), so the stack
// can be exercised on its own. It is deliberately minimal and is not a scorer:
//   start pose in the service area -> team enters the loading QR -> robot arrives at L -> referee loads the
//   keg (load_s) and the organiser shows the unloading QR -> robot arrives at U -> keg taken (unload_s) ->
//   robot returns to S. All timings are estimates; race.js owns the real referee and scoring.

const LOAD_S = 20, UNLOAD_S = 15, QR_U_DELAY_S = 5, QR_L_DELAY_S = 2;   // estimates

export class Shim {
  constructor(ctx, api) { this.ctx = ctx; this.api = api; this.on = false; this.log = []; }

  /** Pick the round, place the robot, schedule the loading QR. Returns false without course data. */
  start(roundId) {
    const ctx = this.ctx, course = ctx.mods.course;
    this.on = true; this.log = []; this.timers = []; this.t = 0; this.done = false;
    const id = String(roundId ?? '1');
    const rounds = course && Array.isArray(course.rounds) ? course.rounds : null;
    this.round = rounds ? rounds.find((r) => String(r.id) === id) || rounds.find((r) => String(r.id) === '1') : null;
    if (course && typeof course.activate === 'function' && !course.active) { try { course.activate(); } catch (e) { this.note('course.activate: ' + e.message); } }
    // start pose: course.startPose (Home node, facing the first leg, as race does), else the Istrobotics start
    // cluster of that round (course2026.json service_area, derived), facing Home
    const sp = course && typeof course.startPose === 'function' ? course.startPose(id) : null;
    if (sp && isFinite(sp.x)) {
      ctx.robot.setPose(sp.x, sp.y, sp.yaw); ctx.robot.setPayload(false);
      this.note('start ' + (sp.x / 1000).toFixed(1) + ',' + (sp.y / 1000).toFixed(1) + ' (course.startPose)');
      if (this.round) this.after(QR_L_DELAY_S, () => this.api.enterQR(this.round.loading.qr, 'L'));
      return !!this.round;
    }
    const key = { 0: 'start_preround', 1: 'start_1a', 2: 'start_2a', 3: 'start_3', 4: 'start_4' }[id] || 'start_1a';
    const cl = course && course.data && course.data.service_area && course.data.service_area.clusters || [];
    let c = cl.find((q) => q.label === key && q.dist_home_m < 60) || cl.find((q) => q.label === 'start_1a');
    if (!c) c = { x: 20, y: 0 };
    const hx = course && course.home ? course.home.x / 1000 : 0, hy = course && course.home ? course.home.y / 1000 : 0;
    const yaw = Math.atan2(-(hx - c.x), hy - c.y);
    ctx.robot.setPose(c.x * 1000, c.y * 1000, yaw);
    ctx.robot.setPayload(false);
    this.note('start ' + c.x.toFixed(1) + ',' + c.y.toFixed(1) + ' (' + (c.label || 'varsayılan') + ', türetilmiş)');
    if (this.round) this.after(QR_L_DELAY_S, () => this.api.enterQR(this.round.loading.qr, 'L'));
    else this.note('tur verisi yok: QR girilmedi');
    return !!this.round;
  }

  note(text) { this.log.push({ t: +this.t.toFixed(2), text }); }
  after(s, fn) { this.timers.push({ at: this.t + s, fn }); }

  tick(dt) {
    if (!this.on) return;
    this.t += dt;
    for (let i = 0; i < this.timers.length; i++) {
      const T = this.timers[i];
      if (T.at <= this.t + 1e-9) { this.timers.splice(i--, 1); T.fn(); }
    }
  }

  onArrived(zone) {
    if (!this.on) return;
    this.note('varış ' + zone);
    if (zone === 'L') {
      this.after(LOAD_S, () => { this.ctx.robot.setPayload(true); this.api.loadDone(); this.note('fıçı yüklendi'); });
      this.after(QR_U_DELAY_S, () => { if (this.round) this.api.enterQR(this.round.unloading.qr, 'U'); });
    } else if (zone === 'U') {
      this.after(UNLOAD_S, () => { this.ctx.robot.setPayload(false); this.api.unloadDone(); this.note('fıçı alındı'); });
    } else if (zone === 'S') { this.done = true; this.note('servis alanı'); }
  }

  stop() { this.on = false; this.timers = []; }
  report() { return { active: this.on, round: this.round ? String(this.round.id) : null, done: this.done, log: this.log.slice(0, 60), est: true }; }
}
