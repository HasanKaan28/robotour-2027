// sim/race.js - Robotour 2026 referee, world actors, scoring, report and "Ek testler" (sim/CONTRACT.md 4.4).
//
// Owns the toolbar button "Otonom testi başlat". One run = one round, or the whole day (pre-round + 4).
// Flow of a round (rules2026.json, every fact read as .value):
//   pre-start checks (e-stop reset, GNSS fix, battery, keg part, modules) -> countdown (interactive only)
//   -> round_start (loading place announced, 60 min clock) -> team enters the loading QR in the service
//   area -> robot drives -> arrival signal inside the 10 m zone -> referee walks over, loads the keg
//   (robot.setPayload: 5.6 kg part, statics/CoM change in the core) -> organiser enters the unloading QR
//   -> "done" -> unloading -> optional repeat -> return to the service area -> attempt end -> round end.
// Penalties end the attempt: off path, obstacle contact, E-STOP, leaving the polygon (-5 each); also
// time up, team removal after a long stall, traffic blocking (0). score = max(0, stages + penalties),
// published_style = max(0, stages) (2026 results showed no deductions).
//
// Files: sim/race/referee.js (pure scoring state machine), actors.js (visitors, rival robots, referee,
// escort, artificial obstacles), pilot.js (truth-pose "hakem test pilotu", only when autonomy is missing
// or #pilot=1), scenarios.js (Ek testler presets), report.js (Turkish texts), util.js (RNG, routing).
// Data: sim/data/rules2026.json (copied by race), sim/data/realism.json (autonomy's copy; embedded
// estimate fallback when missing), course via ctx.mods.course (degrades to QR-decoded zones without
// path/polygon checks when the course module is missing).
//
// URL flags (with #otonom; see CONTRACT 7): tur=0..4|gun, senaryo=<preset id>, seed=, kat=fici|teneke,
// hava=gunesli|bulutlu|yagmur|alcak_gunes, saat=HH:MM, yaya=<factor>, cezasiz=1, plus race-only:
// robot=<rival count 0..11>, bolge=10|5 (goal zone radius m), pilot=1 (force test pilot), hiz=<m/s>,
// soc=0..1, toplu=N (headless batch of N seeds, report in race.batch), toplu_sure=S (cap per batch run).
//
// RNG streams (seeded from opts.seed with the core hash, so batch runs can change the seed in-page):
// 7 traffic (visitors), 9 race (scenario, referee timing), 20 rival robots.
import { createReferee, PHASES } from './race/referee.js';
import { createActors, TRAFFIC_FALLBACK } from './race/actors.js';
import { createPilot } from './race/pilot.js';
import { PRESETS, DEFAULTS, NIGHT_NOTE, WEATHER, WEATHER_TR, makeScenario, fromFlags } from './race/scenarios.js';
import { PHASE_TR, STAGE_TR, REASON_TR, eventText, cardHtml, suggestions } from './race/report.js';
import { rngFor, clamp, psiOf, V, wrapGraph, nearestNode, route, mmss, pointAt, makePolyline } from './race/util.js';

const POLY_ONPATH_M = 2.0;   // extra polygon tolerance on a path surface (estimate, see checks())
const WIDTH_UNC_M = 0.5;     // extra off-path tolerance when the path width is a default estimate (+-1 m width, tahmin)
const BORDERLINE_M = 0.5;    // a violation within this of its tolerance is flagged as a borderline (estimated) ruling
const CARRY_MPS = 1.0;       // team carries the robot back at walking pace (tahmin)
// phases where a team intervention can restart the robot toward its current goal
const GOAL_PHASES = ['service', 'to_load', 'to_unload', 'to_load2', 'to_unload2'];
const QR_RE = /^geo:(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)(?:,(-?\d+(?:\.\d+)?))?(?:[;?].*)?$/;   // = rules2026 qr.parser_regex
const ROUND_KEY = { 0: 'pre', 1: 'r1', 2: 'r2', 3: 'r3', 4: 'r4' };
const TRACE_HZ = 5, ACTOR_SNAP_S = 1;

let ctx = null, RULES = null, REAL = null, DATA = { rules: 'missing', realism: 'missing' };
let RUN = null;          // current run (see newRun)
let UI = null;           // DOM handles
let health = { errors: 0, last: null };
const i18n = () => ctx && ctx.i18n;
const isEn = () => !!(i18n() && i18n().isEn());
const trEn = (tr, e) => (isEn() ? e : tr);

/* =============================== data =============================== */
async function loadData() {
  try { RULES = await ctx.fetchJSON('sim/data/rules2026.json'); DATA.rules = 'ok'; } catch (e) { RULES = null; DATA.rules = 'missing'; }
  try { REAL = await ctx.fetchJSON('sim/data/realism.json'); DATA.realism = 'ok'; } catch (e) { REAL = null; DATA.realism = 'fallback'; }
  if (RULES) {
    const rx = V(RULES.qr && RULES.qr.parser_regex, null);
    DATA.qr_regex_matches = rx === QR_RE.source;
  }
}
const rules = (path, d) => { let o = RULES; for (const k of path.split('.')) { if (!o) return d; o = o[k]; } return V(o, d); };
const traffic = () => (REAL && REAL.traffic) || TRAFFIC_FALLBACK;

/** lat/lon <-> scene mm: course.frame when loaded, else the same equirectangular formula (WGS84 at Home). */
function frame() {
  const c = ctx.mods.course;
  if (c && c.frame && typeof c.frame.fromLatLon === 'function') return c.frame;
  const H = rules('areas.service_area.anchor_qr_home', { lat: 50.1051273, lon: 14.4274079 }), p = H.lat * Math.PI / 180;
  const mLat = 111132.954 - 559.822 * Math.cos(2 * p) + 1.175 * Math.cos(4 * p), mLon = Math.PI / 180 * 6378137 * Math.cos(p) / Math.sqrt(1 - 0.00669438 * Math.sin(p) ** 2);
  return { origin: { lat: H.lat, lon: H.lon }, fallback: true,
    fromLatLon: (lat, lon) => [(lon - H.lon) * mLon * 1000, (lat - H.lat) * mLat * 1000],
    toLatLon: (x, y) => [H.lat + y / 1000 / mLat, H.lon + x / 1000 / mLon] };
}
/** Decode a QR string "geo:lat,lon" (rules qr.content_format) to scene mm, or null. */
export function parseQR(qr) {
  const m = QR_RE.exec(String(qr || '').trim()); if (!m) return null;
  const [x, y] = frame().fromLatLon(+m[1], +m[2]);
  return { lat: +m[1], lon: +m[2], x, y };
}

/** Round description: schedule (rules) + positions (course rounds, else decoded QR). */
function roundInfo(id) {
  const key = ROUND_KEY[id], sch = (rules('rounds.schedule_2026', []) || []).find((r) => r.id === key);
  if (!sch) return null;
  const cr = ctx.mods.course && Array.isArray(ctx.mods.course.rounds) ? ctx.mods.course.rounds.find((r) => String(r.id) === String(id)) : null;
  const pos = (k) => {
    const q = sch[k].qr, d = parseQR(q), c = cr && cr[k];
    return { qr: q, osm: sch[k].osm, x: c && isFinite(c.x) ? c.x : d ? d.x : 0, y: c && isFinite(c.y) ? c.y : d ? d.y : 0, src: c ? 'course' : 'qr' };
  };
  return { id: String(id), key, label: id === '0' || id === 0 ? trEn('Ön tur (puansız)', 'Pre-round (unscored)') : (isEn() ? 'Round ' + id : id + '. tur'), start: sch.start, end: sch.end, scored: !!sch.scored, L: pos('loading'), U: pos('unloading') };
}

/* =============================== run setup =============================== */
function newRun(sc, seed, headless) {
  return { sc, seed: seed >>> 0, headless: !!headless, rounds: sc.round === 'gun' ? ['0', '1', '2', '3', '4'] : [String(sc.round)], ri: -1,
    cur: null, results: [], finished: false, stopped: false, startPending: false, rng: rngFor(seed >>> 0, 9) };
}
function driverKind(sc) {
  const a = ctx.mods.autonomy;
  if (sc.pilot === true || ctx.flags.get('pilot') === '1') return 'test-pilot';
  return a && typeof a.start === 'function' ? 'autonomy' : 'test-pilot';
}
function weatherValues(id) {
  const W = REAL && REAL.weather && REAL.weather.presets && REAL.weather.presets[id];
  const out = { preset: id, est: true, src: W ? 'realism.json' : 'yok (varsayılan)' };
  if (W) for (const k of Object.keys(W)) out[k] = V(W[k]);
  return out;
}
function sunAt(hhmm) {
  const T = REAL && REAL.event && REAL.event.sun_2026_09_19 && REAL.event.sun_2026_09_19.table;
  if (!Array.isArray(T) || !hhmm) return null;
  const toMin = (s) => +s.slice(0, 2) * 60 + +s.slice(3, 5), m = toMin(hhmm);
  let best = T[0]; for (const r of T) if (Math.abs(toMin(r.local) - m) < Math.abs(toMin(best.local) - m)) best = r;
  return { local: best.local, elev_deg: best.elev_deg, azim_deg: best.azim_deg, basis: 'derived' };
}
/** Conditions published for other modules (race.conditions() + 'race:conditions'). */
/** Core payload kind for the scenario category ('barrel' keg | 'can'). */
function payloadKind(sc) { return sc && sc.category === 'can' ? 'can' : 'barrel'; }
function conditionsOf(sc, info) {
  const w = weatherValues(sc.weather), time = sc.time || (info && info.start) || '10:00';
  if (sc.slip) w.wet_slip_factor = sc.slip;
  return { weather: w, time_local: time, sun: sunAt(time), pedFactor: sc.pedFactor, gnss: sc.gnss, gnssSigma_m: sc.gnssSigma, faults: sc.faults || {}, est: true };
}
/** Flags for autonomy.start(): the page flags plus the scenario-derived module flags. */
function mergedFlags(sc, info) {
  const F = new URLSearchParams(ctx.flags.toString());
  const inv = Object.fromEntries(Object.entries(WEATHER).map(([k, v]) => [v, k]));
  F.set('hava', inv[sc.weather] || 'gunesli'); F.set('saat', sc.time || info.start);
  if (sc.gnss) F.set('gnss', sc.gnss);
  F.set('kat', sc.category === 'can' ? 'teneke' : 'fici');
  return F;
}
function setupParams(sc, first) {
  const a = ctx.mods.autonomy, h = ctx.mods.harness, res = { autonomy: [], harness: [] };
  // Scenario parameter overrides go to autonomy.start({overrides}) and apply to that run only. (setParams()
  // would persist them in the autonomy session and leak into later scenarios and batch runs.)
  const ov = {};
  if (sc.gnssSigma) for (const c of ['open', 'stromovka', 'avenue', 'dense']) ov['gnss.error_model.canopy_classes.' + c + '.sigma_m.value'] = sc.gnssSigma;
  // the speed limit caps the cruise speed too (the planner drives at min(cruise, v_max)): a value above the
  // default cruise speed would otherwise change nothing
  if (sc.vmax) { ov['drive.planner_limits_default.v_max_mps.value'] = sc.vmax; ov['stack.v_cruise_mps'] = sc.vmax; }
  res.overrides = ov;
  if (Object.keys(ov).length) res.autonomy.push(a ? 'start overrides: ' + Object.keys(ov).length : 'etkisiz (otonomi modülü yok)');
  if (h && !first) res.harness.push('gün içinde: batarya ve elektrik durumu önceki turdan sürer');
  else if (h) {
    try {
      // full electrical reset before every round (BMS, board latch, Jetson boot, e-stop loop, counters, Wh):
      // the same seed gives the same run whatever ran before. Start SoC/pack: the scenario value, else the
      // user's choice in the Elektrik panel or the #soc/#paket flag (harness keeps it; default 1 = full).
      const soc = sc.soc !== null && sc.soc !== undefined ? sc.soc : null;
      if (typeof h.resetRun === 'function') { const r = h.resetRun({ soc, pack: sc.pack || null }); res.harness.push('sıfırlandı: paket ' + (r && r.pack) + ', SoC ' + (r && r.soc)); }
      else {
        if (sc.pack && typeof h.setPack === 'function') { h.setPack(sc.pack); res.harness.push('paket ' + sc.pack); }
        if (soc !== null && typeof h.setSoc === 'function') { h.setSoc(soc); res.harness.push('SoC ' + soc); }
      }
    } catch (e) { res.harness.push('hata'); }
  } else if (sc.soc !== null || sc.pack) res.harness.push('etkisiz (harness modülü yok)');
  return res;
}

/** Pre-start checks (rules homologation + team practice). Returns [{id, level, text}]. */
function preChecks(R) {
  const C = [], st = ctx.robot.state(), a = ctx.mods.autonomy, h = ctx.mods.harness;
  if (st.estop) { ctx.robot.setEstop(false); C.push({ id: 'estop', level: 'ok', text: trEn('Acil stop basılıydı; tur öncesi serbest bırakıldı (sıfırlandı).', 'E-stop was pressed; released (reset) before round.') }); }
  else C.push({ id: 'estop', level: 'ok', text: trEn('Acil stop serbest.', 'E-stop released.') });
  let gn = null; try { gn = a && a.sensors ? (a.sensors() || {}).gnss : null; } catch (e) { gn = null; }
  if (R.driver === 'test-pilot') C.push({ id: 'gnss', level: 'na', text: trEn('GNSS denetlenmedi: hakem test pilotu gerçek konumu kullanıyor.', 'GNSS not checked: referee test pilot uses true pose.') });
  else if (gn && gn.fix) C.push({ id: 'gnss', level: 'ok', text: trEn('GNSS fix var', 'GNSS fix OK') + (gn.num_sats ? ', ' + gn.num_sats + trEn(' uydu', ' sats') : '') + '.' });
  else C.push({ id: 'gnss', level: 'warn', text: trEn('GNSS fix henüz yok (soğuk başlangıç ~26 s, datasheet). Robot fix gelmeden yola çıkmamalı.', 'No GNSS fix yet (cold start ~26 s, datasheet). Robot should wait for fix before start.') });
  let p = null; try { p = h && h.power ? h.power() : null; } catch (e) { p = null; }
  if (p && isFinite(p.soc)) {
    const socStr = isEn() ? Math.round(p.soc * 100) + '%' : '%' + Math.round(p.soc * 100);
    C.push({ id: 'battery', level: p.soc < 0.3 ? 'bad' : p.soc < 0.5 ? 'warn' : 'ok', text: trEn('Batarya ', 'Battery ') + socStr + (isFinite(p.v_pack) ? ', ' + ctx.ui.fmt(p.v_pack, 1) + ' V' : '') + trEn(' (tahmin modeli).', ' (est. model).') + (p.soc < 0.5 ? trEn(' Tur öncesi paketi değiştirin.', ' Swap pack before round.') : '') });
  } else C.push({ id: 'battery', level: 'na', text: trEn('Batarya denetlenmedi: harness modülü yok.', 'Battery not checked: harness module missing.') });
  const want = R.sc.category === 'can' ? 'can' : 'barrel', has = ctx.robot.parts().some((q) => q.k === want);
  const other = ctx.robot.parts().some((q) => q.k === (want === 'can' ? 'barrel' : 'can'));
  C.push({ id: 'payload_part', level: has ? 'ok' : other ? 'warn' : 'bad', text: has
    ? (want === 'barrel' ? trEn('Yerleşimde 5 L fıçı parçası var: yük kütlesi statiğe eklenecek.', 'Layout includes 5 L keg: payload mass adds to statics.') : trEn('Yerleşimde teneke parçası var: yük kütlesi statiğe eklenecek.', 'Layout includes 500 ml can: payload mass adds to statics.'))
    : other
      ? trEn('Yerleşimde ' + (want === 'barrel' ? 'fıçı' : 'teneke') + ' parçası yok: kütlesi diğer yük parçasının yerinde sayılır (yaklaşık; yerleşime ekleyin).', 'No ' + want + ' part in layout: its mass uses the other payload part slot (approx.; add it to layout).')
      : trEn('Yerleşimde yük parçası yok: yük kütlesi statiğe eklenemez (yerleşime ekleyin).', 'No payload part in layout: payload mass cannot enter statics (add to layout).') });
  C.push({ id: 'course', level: R.courseOk ? 'ok' : 'warn', text: R.courseOk ? trEn('Stromovka 2026 parkuru etkin.', 'Stromovka 2026 course active.') : trEn('Parkur modülü yok: yol dışı ve yarışma çokgeni denetlenmiyor; bölgeler QR kodundan hesaplandı.', 'Course module missing: off-path and polygon checks disabled; zones decoded from QR.') });
  C.push({ id: 'driver', level: R.driver === 'autonomy' ? 'ok' : 'warn', text: R.driver === 'autonomy' ? trEn('Otonomi modülü sürüyor.', 'Autonomy stack driving.') : trEn('Hakem test pilotu sürüyor (gerçek konum, sensör gürültüsü yok): robot yeteneğini göstermez.', 'Referee test pilot driving (truth pose, zero noise): does not test robot autonomy.') });
  // homologation (rules2026 homologation.tests, rule/high): a team may race only after these pass
  const hasEstop = !!(h && h.estop);
  C.push({ id: 'homolog_estop', level: hasEstop ? 'ok' : 'na', text: trEn('Homologasyon 1/3, acil stop testi: ', 'Homologation 1/3, E-stop test: ') + (hasEstop ? trEn('mantar → kontaktör zinciri modelde var (#oztest estopOk sınar). Gerçekte basınca durma mesafesini ve eğimde kaymayı ölçün (fren yok, models/HAZIRLIK.md).', 'mushroom -> contactor chain active in model (verified by #oztest estopOk). Measure real coast distance & slope roll (unbraked, models/HAZIRLIK.md).') : trEn('harness modülü yok, denetlenmedi.', 'harness module missing, skipped.')) });
  C.push({ id: 'homolog_load', level: R.driver === 'autonomy' ? 'ok' : 'na', text: trEn('Homologasyon 2/3, yükleme prosedürü: varış sinyali, elle yükleme, boşaltma QR girişi ve "tamam" düğmesiyle devam ', 'Homologation 2/3, loading drill: arrival signal, manual load, unloading QR scan & "done" button ') + (R.driver === 'autonomy' ? trEn('bu turda otonomiyle denenir.', 'tested with autonomy in this round.') : trEn('test pilotunda denetlenmez.', 'not tested with test pilot.')) });
  C.push({ id: 'homolog_10m', level: 'na', text: trEn('Homologasyon 3/3, engellere değmeden 10 m yol: simülasyonda denetlenmez; gerçek parkta, kayıtlı videoyla yapın.', 'Homologation 3/3, 10 m clear path past obstacles: not checked in sim; run on site with video.') });
  C.push({ id: 'payload_dynamics', level: 'na', text: trEn('Sınırlama: yük kütlesi enerji modelinde ve denge (ağırlık merkezi) hesabında var; sürüş modeli kinematik, ivme ve fren sınırı kütleden bağımsız. Yüklü fren mesafesini gerçekte ölçün.', 'Limitation: payload mass affects energy draw and static CoM/tip limits, while drive dynamics are kinematic (accel/brake limits do not scale with mass). Measure loaded braking distance on site.') });
  return C;
}

/** Start the next round of RUN (synchronous; may run inside a tick handler for day mode). */
function startRound(first) {
  const run = RUN; run.ri++;
  const id = run.rounds[run.ri], sc = run.sc, info = roundInfo(id);
  if (!info) throw new Error('tur bilgisi yok: ' + id);
  const course = ctx.mods.course;
  if (course && typeof course.activate === 'function' && !course.active) { try { course.activate(); } catch (e) { note(run, 'parkur etkinleştirilemedi: ' + e.message); } }
  const courseOk = !!(course && course.active !== false && typeof course.pathQuery === 'function');
  const G = course ? wrapGraph(course.graph) : null;
  const home = course && course.home && isFinite(course.home.x) ? { x: course.home.x, y: course.home.y } : { x: 0, y: 0 };
  // start pose: the Home node, facing along the route toward the loading point
  let yaw = psiOf(info.L.x - home.x, info.L.y - home.y);
  if (G) { const a = nearestNode(G, home.x, home.y), b = nearestNode(G, info.L.x, info.L.y), r = a && b ? route(G, a.id, b.id) : null; if (r && r.pts.length > 1) { const pl = makePolyline(r.pts), q = pointAt(pl, Math.min(pl.len, 4000), {}); yaw = psiOf(q.x - home.x, q.y - home.y); } }
  if (first) { ctx.clock.reset(); }
  ctx.robot.setPayload(false, payloadKind(sc));
  ctx.robot.setPose(home.x, home.y, yaw);
  ctx.robot.clearCmd();
  disposeRound(run.cur);
  const R = {
    id, info, sc, G, home, courseOk, driver: driverKind(sc), checks: null, params: null,
    rZ: sc.zoneRadius_m * 1000, rS: sc.serviceR_m * 1000, rSemi: sc.semiR_m * 1000,
    ref: createReferee(RULES, { category: sc.category, penalties: sc.penalties }), logN: 0,
    // 3 s countdown before the first round, in headless and interactive runs alike: the autonomy (sensor noise
    // streams) and the rivals' departure clock run through it, so a seed gives the same run from the UI and a batch
    phase: 'countdown', t0: ctx.clock.t + (first ? 3 : 0), tr: 0, qrL: null, qrU: info.U.qr,
    proc: null, lastV: 0, lastW: 0, lastCmd: null, dist: 0, last: ctx.robot.pose(), vmaxSeen: 0,
    offT: 0, polyT: 0, anchor: { x: home.x, y: home.y, t: 0 }, accuse: null, notes: [], brownouts: 0,
    estopByRace: false, coast: null, timeline: {}, extra: { badArrivals: 0 }, faultsOn: {}, mass: {}, trace: [], snaps: [], nextTrace: 0, nextSnap: 0,
    conditions: conditionsOf(sc, info), arrivedFlag: {}, hold: null, interventions: 0, teamAcc: null,
    // false-accusation warnings count over the whole day (the rules count warnings, no per-round reset)
    falseAcc: run.falseAcc || 0
  };
  run.cur = R;
  R.params = setupParams(sc, first);
  R.checks = preChecks(R);
  // actors
  const rs = rngFor(run.seed, 9);
  const hourAt = (tr) => { const m0 = (+((sc.time || info.start).slice(0, 2)) * 60 + +((sc.time || info.start).slice(3, 5))); return String(Math.floor((m0 + Math.max(0, tr) / 60) / 60)).padStart(2, '0'); };
  // rivals: the real 2026 scores of this round (rounds 1-4), else the all-day histogram
  const teams26 = rules('results_2026.teams', null), rIdx = +id;
  const roundScores = Array.isArray(teams26) && rIdx >= 1 && rIdx <= 4 ? teams26.map((t) => t && Array.isArray(t.rounds) ? +t.rounds[rIdx - 1] : NaN).filter((v) => isFinite(v)) : null;
  R.actors = createActors(ctx, { G, course, traffic: traffic(), hist: rules('results_2026.round_score_histogram', null), roundScores, weather: R.conditions.weather,
    hourAt: (t) => hourAt(t - R.t0), pedFactor: sc.pedFactor, pedSpeedFactor: sc.pedSpeed, bubble_m: sc.bubble_m, seed: run.seed + run.ri * 1000,
    others: { startDelayMax_s: sc.othersDelay_s } });
  ctx.world.addSource(R.actors.source);
  const pose = ctx.robot.pose(), ext = ctx.robot.extents();
  R.actors.setRobot(pose, ext, 0);
  R.actors.addCrew();
  if (sc.others > 0) R.actors.spawnRobots(Math.round(sc.others), { home, L: info.L, U: info.U });
  if (sc.loadingCluster) loadingCluster(R, rs);
  placeObstacles(R, rs);
  // driver
  if (R.driver === 'test-pilot') {
    R.pilot = createPilot(ctx, { G, vmax: sc.vmax || 0.8, lane_m: 0.5, sensing: true, arriveR_mm: Math.min(2500, R.rZ * 0.4), zoneArriveR_mm: R.rZ * 0.6, onArrived: (zone) => { if (zone !== 'S') onArrival(zone, 'pilot'); } });
  }
  buildVisuals(R);
  if (course && typeof course.setWeather === 'function') { try { course.setWeather(sc.weather || 'sunny'); } catch (e) { /* optional */ } }
  ctx.emit('race:conditions', R.conditions);
  if (R.driver === 'autonomy') {
    const a = ctx.mods.autonomy;
    try {
      const p = a.start({ round: id, seed: run.seed, headless: run.headless, flags: mergedFlags(sc, info), standalone: false, scenario: sc.id, overrides: R.params.overrides,
        conditions: R.conditions, faults: sc.faults || {}, category: sc.category, zoneRadius_m: sc.zoneRadius_m });
      if (p && typeof p.then === 'function') { R.autonomyStart = p; p.catch((e) => note(R, 'otonomi başlatılamadı: ' + (e && e.message))); }
    } catch (e) { note(R, 'otonomi başlatılamadı: ' + e.message); }
  }
  if (R.phase === 'countdown' && ctx.clock.t >= R.t0) beginRound(R);
  uiRoundStarted(R);
  return R;
}
/** 2026 R4 loading deadlock (rules2026 failure_modes_2026 loading_point_deadlock; main_cs: the loading point was on
 *  the polygon edge, four robots locked face to face). Every rival goes for the loading point and waits there long,
 *  on the path; three of them already stand on the last 7-12 m of the approach, in both lanes, and do not give way
 *  for 500-800 s (estimate). Positions and durations are our estimate of the situation, not measured. */
function loadingCluster(R, rs) {
  const B = R.actors.robots;
  for (const b of B) { if (b.outcome < 11) b.outcome = 21; b.depart = Math.min(b.depart, 60 * rs()); b.waitL = 400 + 400 * rs(); b.stopAt = Math.max(b.stopAt, b.cut[1] + 5000); b.noAside = true; }
  [[7000, 0], [9500, -1100], [12000, 0]].forEach(([d, lo], i) => {
    const b = B[i]; if (!b || !b.pl) return;
    const s = Math.max(0, b.cut[0] - d), q = pointAt(b.pl, s, {});
    Object.assign(b, { s, seg: { seg: 0 }, mode: 'wait', until: R.t0 + 500 + 300 * rs(), next: 'drive', didL: false, lo, aside: undefined,
      x: q.x + q.ty * lo, y: q.y - q.tx * lo, yaw: psiOf(q.tx, q.ty), clusterHold: true });
  });
  note(R, trEn('Yükleme noktasında sıkışma: üç rakip robot yükleme yolunun son 7-12 m\'sinde, iki şeritte duruyor ve 500-800 s yol vermiyor (2026 4. tur kilitlenmesinin tahmini modeli).', 'Loading deadlock: three rival robots stand in both lanes along the final 7-12 m and hold for 500-800 s (est. model of 2026 R4 deadlock).'));
}
function placeObstacles(R, rs) {
  const sc = R.sc; if (!sc.obstacles && !sc.blockRoute) return;
  let pl = null;
  if (R.G) { const a = nearestNode(R.G, R.home.x, R.home.y), b = nearestNode(R.G, R.info.L.x, R.info.L.y), r = a && b ? route(R.G, a.id, b.id) : null; if (r) pl = makePolyline(r.pts); }
  if (!pl) pl = makePolyline([[R.home.x, R.home.y], [R.info.L.x, R.info.L.y]]);
  const at = (f, lat) => { const p = pointAt(pl, pl.len * f, {}); return [p.x + p.ty * lat, p.y - p.tx * lat, psiOf(p.tx, p.ty)]; };
  if (sc.obstacles) {
    const [x1, y1, w1] = at(0.45 + 0.1 * rs(), 300); R.actors.addStatic('box', x1, y1, w1);
    const [x2, y2, w2] = at(0.7 + 0.1 * rs(), -500); R.actors.addStatic('figurant', x2, y2, w2);
    note(R, trEn('Yapay engeller yükleme yoluna kondu (muz kutusu, figüran; konum tahmin).', 'Artificial obstacles placed on loading leg (banana box, figurant; est. positions).'));
  }
  if (sc.blockRoute) { const [x, y, w] = at(0.55, 0); R.actors.addStatic('fence', x, y, w); note(R, trEn('Yükleme yolunun ortasına bariyer kondu (test için).', 'Barrier placed across middle of loading leg (for test).')); }
}
function beginRound(R) {
  R.phase = 'running'; R.t0 = ctx.clock.t;
  R.ref.roundStart(0, { round: R.id, label: R.info.label, start_local: R.sc.time || R.info.start, driver: R.driver, category: R.sc.category, scenario: R.sc.id });
  flush(R);
}

/* =============================== referee timing (tick:pre) =============================== */
function onPre(ev) {
  const run = RUN; if (!run || run.finished) return;
  if (run.startPending) { run.startPending = false; try { startRound(false); } catch (e) { fail(e); return; } }
  const R = run.cur; if (!R) return;
  try {
    const st = ctx.robot.state(); R.lastV = st.v; R.lastW = st.w; R.lastCmd = st.cmd;
    if (R.phase === 'countdown') { if (ev.t >= R.t0) beginRound(R); else return; }
    const pose = ctx.robot.pose();
      if (!R.actors) return;
    R.actors.tick(ev.t, ev.dt, pose, ctx.robot.extents(), st.v);
    if (R.phase !== 'running') { if (R.pilot) R.pilot.tick(ev.t, ev.dt); return; }
    const tr = R.tr = ev.t - R.t0;
    if (R.hold) { holdStep(R, tr); flush(R); return; }
    // team enters the loading QR (wrong QR scenario: the unloading code)
    if (!R.qrL && tr >= R.sc.qrDelay_s) {
      R.qrL = R.sc.wrongQR ? R.info.U.qr : R.info.L.qr;
      R.ref.qrLoading(tr, R.qrL, R.sc.wrongQR ? { wrong: true } : undefined);
      if (R.sc.wrongQR) R.extra.wrongQR = true;
      if (R.driver === 'autonomy') callA('enterQR', R.qrL, 'L');
      else { const d = parseQR(R.qrL); if (d) R.pilot.goTo(d, 'L'); }
    }
    stepProcess(R, tr, ev.dt, st);
    faults(R, tr);
    if (R.pilot) R.pilot.tick(ev.t, ev.dt);
    flush(R);
  } catch (e) { fail(e); }
}
// Loading / unloading by the referee: walk to the robot, handle the keg while the robot stands still.
function stepProcess(R, tr, dt, st) {
  const P = R.proc; if (!P) return;
  const judge = R.actors.crew.judge;
  if (P.stage === 'approach') {
    if (!judge || judge.atTask || tr - P.t > 90) { P.stage = 'handle'; P.t = tr; P.done = 0; }
    return;
  }
  if (P.stage === 'handle') {
    if (Math.abs(st.v) < 0.05 && Math.abs(st.w) < 0.05) P.done += dt; else P.done = 0;   // a moving robot cannot be loaded
    const need = P.kind === 'load' ? R.sc.load_s : R.sc.unload_s;
    if (P.done < need) return;
    if (P.kind === 'load') {
      const M0 = (ctx.robot.statics() || {}).M;
      ctx.robot.setPayload(true, payloadKind(R.sc));
      const M1 = (ctx.robot.statics() || {}).M;
      R.mass = { before_kg: M0, after_kg: M1, delta_kg: isFinite(M0) && isFinite(M1) ? +(M1 - M0).toFixed(3) : null };
      R.ref.loadDone(tr); if (!R.timeline.loaded_s) R.timeline.loaded_s = +tr.toFixed(1);
      if (R.kegL) R.kegL.visible = false;
      P.stage = 'qr'; P.t = tr; return;
    }
    ctx.robot.setPayload(false, payloadKind(R.sc));
    R.ref.unloadDone(tr); if (!R.timeline.unloaded_s) R.timeline.unloaded_s = +tr.toFixed(1);
    if (R.kegU) R.kegU.visible = true;
    if (judge) judge.task = null;
    R.proc = null;
    if (R.driver === 'autonomy') callA('unloadDone');
    else pilotAfterUnload(R, tr);
    return;
  }
  if (P.stage === 'qr' && tr - P.t >= R.sc.qrScan_s) {
    R.ref.qrUnloading(tr, R.qrU);
    if (judge) judge.task = null;
    R.proc = null;
    if (R.driver === 'autonomy') { callA('enterQR', R.qrU, 'U'); callA('loadDone'); }
    else { const d = parseQR(R.qrU); if (d) R.pilot.goTo(d, 'U'); }
  }
}
function pilotAfterUnload(R, tr) {
  const S = R.ref.state, dur = R.ref.tables.duration_s;
  if (S.deliveries === 1) {
    const lu = Math.hypot(R.info.U.x - R.info.L.x, R.info.U.y - R.info.L.y) / 1000 * 1.3;
    const rep = R.pilot.decide(dur - tr, 2 * lu + Math.hypot(R.info.U.x - R.home.x, R.info.U.y - R.home.y) / 1000 * 1.3);
    R.ref.decision(tr, rep);
    const d = parseQR(R.qrL || R.info.L.qr);
    if (rep && d) R.pilot.goTo(d, 'L'); else R.pilot.goTo(R.home, 'S');
  } else R.pilot.goTo(R.home, 'S');
}
function onArrival(zone, from) {
  const R = RUN && RUN.cur; if (!R || R.phase !== 'running') return;
  const tr = R.tr, act = R.ref.arrival(tr, zone);
  const last = R.ref.state.log[R.ref.state.log.length - 1];
  if (last && last.type === 'arrival_signal' && !last.data.inside) R.extra.badArrivals = (R.extra.badArrivals || 0) + 1;
  if (act === 'load' || act === 'unload') {
    if (act === 'load' && !R.timeline.loading_s) R.timeline.loading_s = +tr.toFixed(1);
    if (act === 'unload' && !R.timeline.unloading_s) R.timeline.unloading_s = +tr.toFixed(1);
    R.proc = { kind: act, stage: 'approach', t: tr };
    const j = R.actors.crew.judge; if (j) { j.task = { kind: 'side' }; j.atTask = false; }
  }
  flush(R);
}
/* ---------- team intervention: carry back from the semi-autonomous strip / fix in the service area ----------
 * rules2026 assistance.carry_back_from_semi_autonomous ("allowed, attempt continues", rule/high) and
 * self_return_and_resume (service or semi area, team intervention, continue; rule/high). The team carries the robot
 * to the start at walking pace, fixes it (sc.intervention_s, estimate) and restarts the program: autonomy.resume()
 * keeps the goals and the payload, the estimator and route start again. At most sc.maxInterventions per attempt
 * (estimate: a team gives up), then the attempt ends as before. One reading for every violation inside the service
 * area and the semi strip (contact, off path, polygon exit, E-STOP): no penalty, the team carries the robot back and
 * the attempt continues. English rules v11: "in a case of problem the team can take the robot back to service area
 * without penalization and continue with the trial" (Czech: the attempt does not end). Our reading, estimate.
 */
function interventionZone(R, p) {
  if (!R.sc.interventions || R.hold || R.proc || R.ref.done()) return null;
  if (!GOAL_PHASES.includes(R.ref.state.phase)) return null;
  const dH = Math.hypot(p.x - R.home.x, p.y - R.home.y);
  const zone = dH < R.rS ? 'S' : dH < R.rSemi ? 'SEMI' : null;
  if (!zone) return null;
  if (R.interventions >= R.sc.maxInterventions) { if (!R.extra.interventionCap) { R.extra.interventionCap = true; note(R, trEn('Takım müdahale sınırına (' + R.sc.maxInterventions + ', tahmin) ulaştı: deneme normal kurallarla biter.', 'Team intervention cap (' + R.sc.maxInterventions + ', est.) reached: trial ends under standard rules.')); } return null; }
  return zone;
}
function intervene(R, tr, why, zone, data) {
  const p = ctx.robot.pose(), dist_m = Math.hypot(p.x - R.home.x, p.y - R.home.y) / 1000;
  const carried = zone === 'SEMI' || dist_m > 2;
  const hold_s = +((carried ? dist_m / CARRY_MPS : 0) + R.sc.intervention_s).toFixed(1);
  const sp = startPoseFor(R, R.ref.state.phase);
  R.hold = { until: tr + hold_s, why, zone, pose: sp };   // set first: stop/estop handlers below see the hold
  R.interventions++;
  R.extra.interventions = R.interventions;
  R.ref.intervention(tr, { why, zone, n: R.interventions, carried, dist_m: +dist_m.toFixed(1), hold_s, est: true, restart_moved_m: sp.moved_m || 0, ...(data || {}) });
  if (R.driver === 'autonomy') callA('stop', 'team_intervention');
  if (R.pilot) R.pilot.stop();
  if (ctx.robot.state().estop) ctx.robot.setEstop(false);
  ctx.robot.clearCmd();
  ctx.robot.setPose(sp.x, sp.y, sp.yaw); ctx.robot.setCmd(0, 0);
  R.last = ctx.robot.pose();
  R.anchor = { x: sp.x, y: sp.y, t: tr + hold_s }; R.offT = 0; R.polyT = 0; R.accuse = null;
  note(R, trEn('Müdahale nedeni: ', 'Intervention cause: ') + interventionWhy(why) + '.' + (sp.moved_m > 0 ? trEn(' Home dolu (başka robot ya da engel): takım robotu rota üzerinde ' + ctx.ui.fmt(sp.moved_m, 1) + ' m ötede boş yere koydu.', ' Home busy (rival robot or obstacle): team placed robot ' + ctx.ui.fmt(sp.moved_m, 1) + ' m ahead along route.') : sp.blocked ? trEn(' Home çevresinde boş yer bulunamadı.', ' No free spot found around Home.') : ''));
  flush(R);
}
function interventionWhy(w) {
  const s = String(w || '');
  if (s.startsWith('stop:')) return trEn('robot kendini durdurdu: ', 'robot stopped itself: ') + s.slice(5).replace(/_/g, ' ');
  if (isEn()) return { contact: 'contact', off_path: 'off path', polygon: 'outside polygon', stalled: 'stalled', estop: 'E-stop pressed' }[s] || s;
  return { contact: 'temas', off_path: 'yoldan çıktı', polygon: 'alan dışı', stalled: 'ilerlemedi', estop: 'acil stop basıldı' }[s] || s;
}
/** Restart pose for a team intervention: Home facing the route toward the current goal when that spot is free;
 *  else the team sets the robot down at the first free spot along that route inside the service area (another
 *  robot, e.g. a rival that failed at the start, may be parked on Home). Deterministic search order, no RNG. */
function startPoseFor(R, phase) {
  const tgt = phase === 'to_unload' || phase === 'to_unload2' ? R.info.U : R.info.L;
  let yaw = psiOf(tgt.x - R.home.x, tgt.y - R.home.y), pl = null;
  if (R.G) { const a = nearestNode(R.G, R.home.x, R.home.y), b = nearestNode(R.G, tgt.x, tgt.y), r = a && b ? route(R.G, a.id, b.id) : null; if (r && r.pts.length > 1) { pl = makePolyline(r.pts); const q = pointAt(pl, Math.min(pl.len, 4000), {}); yaw = psiOf(q.x - R.home.x, q.y - R.home.y); } }
  if (poseClear(R.home.x, R.home.y, yaw)) return { x: R.home.x, y: R.home.y, yaw, moved_m: 0 };
  const sMax = Math.min(pl ? pl.len : 0, R.rS * 0.8), Q = {};
  if (pl) for (let s = 1000; s <= sMax; s += 1000) {
    const q = pointAt(pl, s, Q), ya = psiOf(q.tx, q.ty);
    for (const lat of [0, 600, -600]) { const x = q.x + q.ty * lat, y = q.y - q.tx * lat; if (poseClear(x, y, ya)) return { x, y, yaw: ya, moved_m: +(Math.hypot(x - R.home.x, y - R.home.y) / 1000).toFixed(1) }; }
  }
  for (let r = 1500; r <= 10000; r += 1500) for (let k = 0; k < 16; k++) {
    const a = k / 16 * 2 * Math.PI, x = R.home.x + Math.cos(a) * r, y = R.home.y + Math.sin(a) * r;
    if (poseClear(x, y, yaw)) return { x, y, yaw, moved_m: +(r / 1000).toFixed(1) };
  }
  return { x: R.home.x, y: R.home.y, yaw, moved_m: 0, blocked: true };
}
/** A robot pose is free with a margin: the footprint 0.25 m to each side and 0.25 m back is free, and so is the
 *  footprint 1 and 2 m ahead (room to start the heading alignment drive). */
function poseClear(x, y, yaw) {
  const fx = -Math.sin(yaw), fy = Math.cos(yaw), rx = fy, ry = -fx;
  for (const [f, r] of [[0, 0], [0, 250], [0, -250], [-250, 0], [250, 0], [1000, 0], [2000, 0]]) {
    if (ctx.world.collides(x + fx * f + rx * r, y + fy * f + ry * r, yaw)) return false;
  }
  return true;
}
function holdStep(R, tr) {
  const H = R.hold; ctx.robot.setCmd(0, 0);
  if (tr < H.until) return;
  R.hold = null;
  const ph = R.ref.state.phase, toU = ph === 'to_unload' || ph === 'to_unload2';
  const p = ctx.robot.pose(); R.anchor = { x: p.x, y: p.y, t: tr };
  ctx.robot.clearCmd();
  if (R.driver === 'autonomy') {
    const a = ctx.mods.autonomy;
    if (a && typeof a.resume === 'function') callA('resume', { qrL: R.qrL || null, qrU: toU ? R.qrU : null, loaded: toU, delivery: /2$/.test(ph) ? 2 : 1, t_round: tr });
    else { note(R, trEn('otonomi yeniden başlatma (resume) desteklemiyor: deneme biter.', 'autonomy does not support resume(): trial ends.')); R.ref.endAttempt(tr, 'team_gave_up'); endAttempt(R); return; }
  } else if (R.pilot) { const d = parseQR(toU ? R.qrU : (R.qrL || R.info.L.qr)); if (d) R.pilot.goTo(d, toU ? 'U' : 'L'); }
  note(R, trEn('Robot yeniden başladı (' + (toU ? 'boşaltmaya' : 'yüklemeye') + ' gidiyor).', 'Robot resumed (heading to ' + (toU ? 'unloading' : 'loading') + ').'));
}

/* ---------- traffic-block accusation by our team (rules: any team may accuse; 3rd false accusation stops the accuser) ---------- */
function teamAccuse() {
  const R = RUN && RUN.cur; if (!R || R.phase !== 'running' || R.ref.done()) return { ok: false, why: trEn('tur çalışmıyor', 'round not running') };
  if (R.teamAcc) return { ok: false, why: trEn('bir bildirim zaten sürüyor', 'an accusation is already active') };
  const b = R.actors && R.actors.nearestRival ? R.actors.nearestRival(3000) : null;
  if (!b) return { ok: false, why: trEn('3 m içinde rakip robot yok', 'no rival robot within 3 m') };
  R.teamAcc = { t: R.tr, a: b, x: b.x, y: b.y, team: b.team };
  note(R, trEn('Takımımız rakip robotu (' + b.team + ') trafik engellemekle suçladı: 60 s içinde ±1 m dışına çıkmalı.', 'Our team accused rival (' + b.team + ') of blocking traffic: must move out of ±1 m within 60 s.'));
  flush(R); return { ok: true, team: b.team };
}
function teamAccuseStep(R, tr) {
  const A = R.teamAcc; if (!A) return;
  const win = rules('traffic_rules.traffic_block_window_s', 60), box = rules('traffic_rules.traffic_block_radius_m', 1) * 1000;
  const gone = !A.a || !A.a.alive || A.a.mode === 'gone' || A.a.next === 'removed';
  if (!gone && (Math.abs(A.a.x - A.x) > box || Math.abs(A.a.y - A.y) > box)) {
    R.teamAcc = null; R.falseAcc++; RUN.falseAcc = R.falseAcc; R.extra.falseAccusations = R.falseAcc;
    note(R, trEn('Rakip ' + win + ' s içinde yer açtı: takımımıza yanlış suçlama uyarısı (' + R.falseAcc + '/3).', 'Rival cleared within ' + win + ' s: false accusation warning (' + R.falseAcc + '/3).'));
    if (R.falseAcc >= 3) { R.ref.endAttempt(tr, 'false_accusation_3rd', { n: R.falseAcc }); flush(R); endAttempt(R); }
  } else if (gone || tr - A.t >= win) {
    R.teamAcc = null;
    if (!gone && R.actors.removeRival) R.actors.removeRival(A.a, ctx.clock.t);
    note(R, trEn('Rakip robot ' + win + ' s içinde yer açmadı: hakem durdurup yoldan aldı.', 'Rival failed to clear within ' + win + ' s: referee stopped and removed it.'));
  }
}

function faults(R, tr) {
  const F = R.sc.faults; if (!F) return;
  for (const dev of Object.keys(F)) {
    if (R.faultsOn[dev] !== undefined || !(tr >= (+F[dev].at_s || 0))) continue;
    R.faultsOn[dev] = +tr.toFixed(2);
    ctx.emit('race:fault', { device: dev, on: true, t: ctx.clock.t, t_round: tr });
    const a = ctx.mods.autonomy;
    if (R.driver === 'autonomy' && a && typeof a.setFault === 'function') { try { a.setFault(dev, true); } catch (e) { /* optional API */ } }
    const dName = isEn() ? ({ camera: 'camera', lidar: 'lidar', gnss: 'GNSS' }[dev] || dev) : ({ camera: 'kamera', lidar: 'lidar', gnss: 'GNSS' }[dev] || dev);
    note(R, mmss(tr) + trEn(' arıza: ', ' fault: ') + dName + (R.driver === 'test-pilot' && dev !== 'lidar' ? trEn(' (test pilotunda etkisiz)', ' (no effect on test pilot)') : R.driver === 'autonomy' && !(a && a.setFault) ? trEn(' (race:fault yayınlandı; otonomi dinlemiyorsa etkisiz)', ' (race:fault emitted; ignored if autonomy does not subscribe)') : ''));
    if (R.pilot && dev === 'lidar') rebuildPilotBlind(R);
  }
}
function rebuildPilotBlind(R) {
  // the pilot sees obstacles only through its ray fan; recreate it without sensing, keeping the goal
  const s = R.pilot.state();
  R.pilot = createPilot(ctx, { G: R.G, vmax: R.sc.vmax || 0.8, lane_m: 0.5, sensing: false, arriveR_mm: Math.min(2500, R.rZ * 0.4), zoneArriveR_mm: R.rZ * 0.6, onArrived: (zone) => { if (zone !== 'S') onArrival(zone, 'pilot'); } });
  if (s.mode === 'drive' && s.target) R.pilot.goTo(s.target, s.zone);
}

/* =============================== referee checks (tick:post) =============================== */
function onPost(ev) {
  const run = RUN; if (!run || run.finished) return;
  const R = run.cur; if (!R || R.phase === 'countdown') return;
  try {
    const p = ctx.robot.pose(), st = ctx.robot.state();
    const d = Math.hypot(p.x - R.last.x, p.y - R.last.y); if (d < 2000) R.dist += d; R.last = p;
    if (Math.abs(st.v) > R.vmaxSeen) R.vmaxSeen = Math.abs(st.v);
    if (R.coast && R.coast.active) { if (Math.abs(st.v) < 0.01) { R.coast.active = false; R.coast.m = +(Math.hypot(p.x - R.coast.x, p.y - R.coast.y) / 1000).toFixed(2); R.extra.coast_m = R.coast.m; } }
    trace(R, ev.t, p, st);
    if (R.phase !== 'running') { if (R.phase === 'over' && !(R.coast && R.coast.active)) finishRound(R); return; }
    const tr = R.tr = ev.t - R.t0;
    if (ctx.clock.n % 5 === 0 && !R.hold) { checks(R, tr, p, st); teamAccuseStep(R, tr); }
    if (!R.ref.done() && tr >= R.ref.tables.duration_s) R.ref.endAttempt(tr, 'time_up');
    flush(R);
    if (R.ref.done()) endAttempt(R);
  } catch (e) { fail(e); }
}
function checks(R, tr, p, st) {
  const dx = p.x - R.home.x, dy = p.y - R.home.y, dH = Math.hypot(dx, dy);
  const z = { S: dH < R.rS, SEMI: dH < R.rSemi, L: Math.hypot(p.x - R.info.L.x, p.y - R.info.L.y) < R.rZ, U: Math.hypot(p.x - R.info.U.x, p.y - R.info.U.y) < R.rZ };
  R.ref.zones(tr, z);
  if (R.ref.done()) return;
  const course = ctx.mods.course, dt = 5 * ctx.clock.dt;
  // polygon first (an exit is also off path), then the path. Judged everywhere outside the service area (the
  // semi strip too: the rules exempt nothing there); a violation in the semi strip is a carry-back case.
  if (R.courseOk && !z.S) {
    let q = null; try { q = course.pathQuery(p.x, p.y); } catch (e) { q = null; }
    let outPoly = false, de = 0, polyTol = 0;
    if (typeof course.insidePolygon === 'function' && !course.insidePolygon(p.x, p.y)) {
      de = typeof course.distToPolygonEdge === 'function' ? course.distToPolygonEdge(p.x, p.y) : Infinity;
      // Some in-area path junctions lie just outside the drawn polygon (e.g. n2385093178, 1.2 m out): a
      // robot on the path surface there gets an extra POLY_ONPATH_M of tolerance (estimate of judge practice).
      // The polygon itself is digitised to +-2 m, so the base tolerance is at least that (sc.polygonMargin_m).
      polyTol = (R.sc.polygonMargin_m + (q && q.onPath ? POLY_ONPATH_M : 0)) * 1000;
      outPoly = de > polyTol;
    }
    R.polyT = outPoly ? R.polyT + dt : 0;
    if (R.polyT >= R.sc.debounce_s) {
      const info = { out_m: +(de / 1000).toFixed(2), tol_m: +(polyTol / 1000).toFixed(2), borderline: de - polyTol < BORDERLINE_M * 1000, est: true, basis: 'çokgen çizimden türetildi (±2 m)' };
      if (z.SEMI) { const zn = interventionZone(R, p); if (zn) { intervene(R, tr, 'polygon', zn, info); return; } }
      violation(R, tr, 'left_competition_polygon', { ...info, where: whereText(R, p) }); return;
    }
    let off = false, info = {};
    if (!q) { off = true; info = { data: 'veri dışı' }; }
    else {
      // Judged on the footprint (rules2026 termination.off_path: "robot footprint leaves park path"), not on the
      // origin point: each corner of the robot's footprint box is tested against its own nearest way, and the
      // worst corner decides. Tolerance per corner: margin beyond the path half-width, plus the width uncertainty
      // when that way's width is a default estimate.
      const W = footprintOff(R, p, course);
      off = W.off;
      if (q.way && q.way.kind === 'steps' && !R.sc.stairs) { off = true; info.steps = true; }
      if (W.q) {
        info.way = W.q.way ? W.q.way.uid || W.q.way.kind : null; info.excess_m = +(W.excess / 1000).toFixed(2); info.tol_m = +(W.tol / 1000).toFixed(2);
        info.width_src = W.q.way ? W.q.way.width_src : null; info.width_m = W.q.way && isFinite(W.q.way.width_m) ? W.q.way.width_m : null;
        info.borderline = W.excess - W.tol < BORDERLINE_M * 1000; info.est = W.estW || info.borderline; info.judged = 'footprint';
      } else { off = true; info.data = 'veri dışı'; }
    }
    R.offT = off ? R.offT + dt : 0;
    if (R.offT >= R.sc.debounce_s) {
      if (z.SEMI) { const zn = interventionZone(R, p); if (zn) { intervene(R, tr, 'off_path', zn, info); return; } }
      if (info.steps) R.extra.steps = true; violation(R, tr, 'off_path', { ...info, where: whereText(R, p) }); return;
    }
  }
  // stall: the team removes a robot that has not moved 1 m for stall_s (not while the referee works)
  if (Math.hypot(p.x - R.anchor.x, p.y - R.anchor.y) > 1000) R.anchor = { x: p.x, y: p.y, t: tr };
  const waiting = R.proc || ['at_load', 'at_unload', 'at_load2', 'at_unload2'].includes(R.ref.state.phase);
  if (waiting) R.anchor.t = tr;
  if (tr - R.anchor.t > R.sc.stall_s && R.qrL) {
    const zn = interventionZone(R, p); if (zn) { intervene(R, tr, 'stalled', zn); return; }
    R.ref.endAttempt(tr, 'stalled', { where: whereText(R, p), phase: R.ref.state.phase }); return;
  }
  // traffic block (rules traffic_rules): accused robot has 60 s to leave +-1 m of its position
  const win = rules('traffic_rules.traffic_block_window_s', 60), box = rules('traffic_rules.traffic_block_radius_m', 1) * 1000;
  if (!R.accuse) {
    // a robot that is itself queuing behind someone is not accused (estimate of judge practice)
    const B = R.actors.usHeld() ? null : R.actors.blockedByUs(ctx.clock.t).find((b) => b.wait_s >= R.sc.accuse_s);
    if (B) { R.accuse = { t: tr, x: p.x, y: p.y, team: B.team }; R.accusations = (R.accusations || 0) + 1; note(R, mmss(tr) + trEn(' rakip robot ' + R.sc.accuse_s + ' s bekledikten sonra (tahmin: rakip takım davranışı) trafik engelleme bildirdi: ' + win + ' s içinde ±1 m dışına çıkılmalı.', ' rival robot reported traffic block after waiting ' + R.sc.accuse_s + ' s (est. rival behaviour): must leave ±1 m within ' + win + ' s.')); }
  } else if (Math.abs(p.x - R.accuse.x) > box || Math.abs(p.y - R.accuse.y) > box) { note(R, mmss(tr) + trEn(' trafik engeli kalktı.', ' traffic block cleared.')); R.accuse = null; }
  else if (tr - R.accuse.t >= win) R.ref.penalty(tr, 'traffic_block', { where: whereText(R, p) });
}
/** Off-path test of the footprint box corners (robot frame extents, mm). Returns the worst corner:
 *  { off, q (its pathQuery), excess, tol, estW }; q null when a corner lies outside the map data. */
function footprintOff(R, p, course) {
  const e = ctx.robot.extents(), c = Math.cos(p.yaw), s = Math.sin(p.yaw);
  let W = null;
  for (const [lx, ly] of [[e.x0, e.y0], [e.x1, e.y0], [e.x1, e.y1], [e.x0, e.y1]]) {
    let q = null; try { q = course.pathQuery(p.x + lx * c - ly * s, p.y + lx * s + ly * c); } catch (err) { q = null; }
    if (!q) return { off: true, q: null, excess: Infinity, tol: 0, estW: false };
    const excess = q.onPath ? 0 : Math.max(0, (+q.dist_mm || 0) - (+q.halfWidth_mm || 0));
    const estW = !!(q.way && /estimate|default/.test(String(q.way.width_src || '')));
    const tol = (R.sc.offPathMargin_m + (estW ? WIDTH_UNC_M : 0)) * 1000;
    if (!W || excess - tol > W.excess - W.tol) W = { q, excess, tol, estW };
  }
  W.off = W.excess > W.tol;
  return W;
}
function violation(R, tr, id, data) {
  R.extra = { ...R.extra, ...data };
  R.ref.penalty(tr, id, data);
}
function whereText(R, p) {
  const dH = Math.hypot(p.x - R.home.x, p.y - R.home.y) / 1000;
  const dL = Math.hypot(p.x - R.info.L.x, p.y - R.info.L.y) / 1000, dU = Math.hypot(p.x - R.info.U.x, p.y - R.info.U.y) / 1000;
  const f = ctx.ui.fmt;
  return isEn()
    ? ('Home ' + f(dH, 0) + ' m, loading ' + f(dL, 0) + ' m, unloading ' + f(dU, 0) + ' m away (x ' + f(p.x / 1000, 1) + ', y ' + f(p.y / 1000, 1) + ' m)')
    : ('Home ' + f(dH, 0) + ' m, yükleme ' + f(dL, 0) + ' m, boşaltma ' + f(dU, 0) + ' m uzakta (x ' + f(p.x / 1000, 1) + ', y ' + f(p.y / 1000, 1) + ' m)');
}
function onCollision(e) {
  const R = RUN && RUN.cur; if (!R || R.phase === 'countdown') return;
  if (R.hold) return;   // the team is handling the robot
  if (R.phase !== 'running' || R.ref.done()) { if (R.coast && R.coast.active) note(R, trEn('Acil stop sonrası kayarken temas: ', 'Contact while coasting after E-stop: ') + (i18n() ? i18n().entityName(e.name) : e.name)); return; }
  const cmd = R.lastCmd, moving = Math.abs(R.lastV) > 0.02 || Math.abs(R.lastW) > 0.05 || (cmd && (Math.abs(cmd.v) > 0.02 || Math.abs(cmd.w) > 0.05));
  if (!moving) { note(R, mmss(R.tr) + trEn(' duran robota temas (', ' contact while stationary (') + (i18n() ? i18n().entityName(e.name) : e.name) + trEn('): ceza yok (tahmin: hakem uygulaması; kural metni istisna saymaz).', '): no penalty (est. referee practice; rules text makes no explicit exception).')); return; }
  const pose = ctx.robot.pose(), v_mps = +Math.abs(R.lastV).toFixed(2), zn = interventionZone(R, pose);
  // service area or semi strip: no penalty, carried back, attempt continues (same reading as off path, tahmin)
  if (zn) { intervene(R, R.tr, 'contact', zn, { with: e.name, v_mps }); return; }
  R.extra.with = e.name; R.extra.v_at_contact = v_mps;
  R.ref.penalty(R.tr, 'obstacle_contact', { with: e.name, v_mps, where: whereText(R, pose) });
  flush(R); endAttempt(R);
}
function onEstop(e) {
  const R = RUN && RUN.cur; if (!R || !e.on) return;
  if (R.estopByRace || R.hold) return;
  if (R.phase === 'running' && !R.ref.done()) {
    // inside the service area or the semi strip the team may stop the robot and carry it back (no penalty, tahmin)
    const zn = interventionZone(R, ctx.robot.pose());
    if (zn) { intervene(R, R.tr, 'estop', zn, { by: 'robot/ekip' }); return; }
    R.ref.penalty(R.tr, 'estop_used', { by: 'robot/ekip' }); flush(R); endAttempt(R); }
}
function callA(fn, ...args) {
  const a = ctx.mods.autonomy; if (!a || typeof a[fn] !== 'function') return;
  try { a[fn](...args); } catch (e) { note(RUN.cur, 'otonomi.' + fn + ' hata: ' + e.message); }
}

/** Attempt ended: stop the robot, stop the driver. The rules name E-STOP only for leaving the polygon (the referee
 *  stops the robot); after off-path, contact or a traffic block the team must stop and clear it (modelled as a
 *  braked stop by the board; estimate). */
function endAttempt(R) {
  if (R.phase !== 'running') return;
  const S = R.ref.state, estop = S.end_reason === 'left_competition_polygon';
  R.phase = 'over'; R.hold = null;
  if (R.driver === 'autonomy') callA('stop', S.end_reason);
  if (R.pilot) R.pilot.stop();
  ctx.robot.clearCmd();
  if (estop) { const p = ctx.robot.pose(), v0 = Math.abs(ctx.robot.state().v); R.estopByRace = true; ctx.robot.setEstop(true); R.coast = { active: v0 > 0.01, x: p.x, y: p.y, m: 0 }; R.extra.coast_v0 = +v0.toFixed(2); }
  else ctx.robot.setCmd(0, 0, { decel: 1.5 });
  if (S.end_reason === 'time_up' || S.end_reason === 'completed') R.timeline.return_s = S.end_reason === 'completed' ? S.t_end : undefined;
}
function finishRound(R) {
  if (R.phase === 'done') return;
  R.phase = 'done';
  R.ref.roundEnd(R.ref.state.t_end || R.tr);
  flush(R);
  ctx.robot.clearCmd();
  const res = roundResult(R);
  RUN.results.push(res);
  uiRoundFinished(R, res);
  if (RUN.ri < RUN.rounds.length - 1 && !RUN.stopped) {
    if (RUN.sc.round === 'gun' && RUN.rounds[RUN.ri + 1] === '3' && ctx.mods.harness && typeof ctx.mods.harness.swapPack === 'function') {
      try { ctx.mods.harness.swapPack(); note(R, '3. turdan önce paket değiştirildi (models/HAZIRLIK.md planı).'); } catch (e) { /* optional */ }
    }
    RUN.startPending = true;
  } else { RUN.finished = true; uiRunFinished(); }
}
function roundResult(R) {
  const S = R.ref.state, max = R.ref.tables.max[R.sc.category] || 51, p = ctx.robot.pose();
  const hp = ctx.mods.harness && ctx.mods.harness.power ? safe(() => ctx.mods.harness.power()) : null;
  const r = {
    round: R.id, label: R.info.label, scored: R.info.scored, start_local: R.sc.time || R.info.start, category: R.sc.category, driver: R.driver,
    score: R.ref.score(), published_style: R.ref.publishedStyle(), max, end_reason: S.end_reason, end_phase: S.endPhase, t_end_s: S.t_end,
    stages: S.stages, penalties: S.penalties, timeline: R.timeline, distance_m: +(R.dist / 1000).toFixed(1),
    mean_speed_mps: S.t_end > 0 ? +((R.dist / 1000) / S.t_end).toFixed(3) : 0, max_speed_mps: +R.vmaxSeen.toFixed(2),
    where: S.end_reason === 'completed' ? null : whereText(R, p), deliveries: S.deliveries, arrivals: S.arrivals, run_seed: RUN.seed, page_seed: ctx.seed,
    extra: { ...R.extra, badArrivals: S.badArrivals, brownouts: R.brownouts, speedOver: R.vmaxSeen > rules('robot_constraints.speed_limit_mps', 2.5) },
    payload_mass: R.mass, checks: R.checks, params: R.params, notes: R.notes.slice(0, 60), conditions: R.conditions,
    actors: { ...(R.actors ? R.actors.stats() : {}), accusations: R.accusations || 0, team_accusations_false: R.falseAcc || 0 }, pilot: R.pilot ? R.pilot.report() : null, battery_end: hp ? { soc: hp.soc, v_pack: hp.v_pack, est: true } : null,
    zones: { radius_m: R.sc.zoneRadius_m, service_m: R.sc.serviceR_m, semi_m: R.sc.semiR_m, est: 'service/semi geometry is an estimate (rules ambiguity service_area_geometry)', L: { x: R.info.L.x, y: R.info.L.y, qr: R.info.L.qr, src: R.info.L.src }, U: { x: R.info.U.x, y: R.info.U.y, qr: R.info.U.qr, src: R.info.U.src } },
    events: S.log.slice(0, 400)
  };
  r.success = { reached_loading: S.stages.some((s) => s.id === 'reach_loading'), delivery: S.deliveries >= 1, full: r.score >= max };
  r.card = { title: ((isEn() && i18n().REASON_EN[r.end_reason]) || REASON_TR[r.end_reason] || [r.end_reason])[0], suggestions: suggestions(r, i18n()) };
  return r;
}
const safe = (f) => { try { return f(); } catch (e) { return null; } };
function note(R, text) { if (R && R.notes) R.notes.push({ t_s: R.tr ? +R.tr.toFixed(1) : 0, text }); if (UI) UI.dirtyLog = true; }
function fail(e) { health.errors++; health.last = String(e && e.stack || e); if (health.errors <= 3) console.error('[race]', e); }

/** Emit new referee log entries as race:event and queue them for the judge log. */
function flush(R) {
  const L = R.ref.state.log;
  while (R.logN < L.length) { const e = L[R.logN++]; ctx.emit('race:event', e); if (UI) UI.dirtyLog = true; }
}
function trace(R, t, p, st) {
  const tr = t - R.t0;
  if (tr >= R.nextTrace) {
    R.nextTrace = tr + 1 / TRACE_HZ;
    R.trace.push(+tr.toFixed(2), Math.round(p.x), Math.round(p.y), +p.yaw.toFixed(3), +st.v.toFixed(2), PHASES.indexOf(R.ref.state.phase), R.ref.score());
  }
  if (tr >= R.nextSnap) { R.nextSnap = tr + ACTOR_SNAP_S; R.snaps.push([+tr.toFixed(1), R.actors.snapshot(30000)]); }
}

/* =============================== visuals =============================== */
function buildVisuals(R) {
  const T = ctx.THREE, g = new T.Group(); g.name = 'race-zones'; ctx.scene.add(g); R.vis = g;
  const ring = (x, y, r, col, dash) => {
    const pts = []; for (let i = 0; i <= 96; i++) { const a = i / 96 * Math.PI * 2; pts.push(new T.Vector3(x + Math.cos(a) * r, y + Math.sin(a) * r, (ctx.world.terrain(x + Math.cos(a) * r, y + Math.sin(a) * r) || 0) + 40)); }
    const geo = new T.BufferGeometry().setFromPoints(pts);
    const m = dash ? new T.LineDashedMaterial({ color: col, dashSize: 1500, gapSize: 1000 }) : new T.LineBasicMaterial({ color: col });
    const l = new T.Line(geo, m); if (dash) l.computeLineDistances(); g.add(l); return l;
  };
  ring(R.info.L.x, R.info.L.y, R.rZ, 0x2d7a3a); ring(R.info.U.x, R.info.U.y, R.rZ, 0x1f5fa8);
  ring(R.home.x, R.home.y, R.rS, 0xb07a1a, true); ring(R.home.x, R.home.y, R.rSemi, 0xb07a1a, true);
  const kg = new T.CylinderGeometry(82, 82, 248, 16).rotateX(Math.PI / 2).translate(0, 0, 124), km = new T.MeshLambertMaterial({ color: 0x9aa3ab });
  R.kegL = new T.Mesh(kg, km); R.kegL.position.set(R.info.L.x + 1200, R.info.L.y, ctx.world.terrain(R.info.L.x, R.info.L.y) || 0); g.add(R.kegL);
  R.kegU = new T.Mesh(kg, km); R.kegU.position.set(R.info.U.x + 1200, R.info.U.y, ctx.world.terrain(R.info.U.x, R.info.U.y) || 0); R.kegU.visible = false; g.add(R.kegU);
  const tg = new T.BufferGeometry(); tg.setAttribute('position', new T.BufferAttribute(new Float32Array(3 * 20000), 3)); tg.setDrawRange(0, 0);
  R.trail = new T.Line(tg, new T.LineBasicMaterial({ color: 0xd94c4c })); R.trail.frustumCulled = false; g.add(R.trail); R.trailN = 0;
  const gg = new T.Group(); gg.visible = false; g.add(gg); R.ghost = gg;
  gg.add(new T.Mesh(new T.BoxGeometry(660, 900, 500).translate(0, -250, 250), new T.MeshBasicMaterial({ color: 0xd94c4c, transparent: true, opacity: 0.35, depthWrite: false })));
  const pg = new T.BufferGeometry(); pg.setAttribute('position', new T.BufferAttribute(new Float32Array(3 * 80), 3)); pg.setDrawRange(0, 0);
  R.ghostPts = new T.Points(pg, new T.PointsMaterial({ color: 0x7a4bd9, size: 600, sizeAttenuation: true })); R.ghostPts.frustumCulled = false; R.ghostPts.visible = false; g.add(R.ghostPts);
}
function disposeRound(R) {
  if (!R) return;
  if (R.actors) { R.actors.dispose(); R.actors = null; }
  if (R.vis) { ctx.scene.remove(R.vis); R.vis.traverse((o) => { if (o.geometry) o.geometry.dispose(); if (o.material) o.material.dispose(); }); R.vis = null; }
  R.ghost = null; R.ghostPts = null; R.trail = null; R.kegL = null; R.kegU = null;
}
/** Leaving the course (Tasarım, Sür on the test course, drive off): remove actors (world source) and zone drawings
 *  of the current/last round, running or finished. The report and the trace data stay. */
function cleanupWorld(why) {
  if (!RUN) return;
  if (!RUN.finished && !batchJob) stop(why || 'stopped');
  disposeRound(RUN.cur);
  ctx.markDirty && ctx.markDirty();
}
function updateTrail(R) {
  if (!R || !R.trail) return;
  const T = R.trace, pos = R.trail.geometry.attributes.position.array;
  let n = R.trailN;
  for (let i = n * 2 * 7; i < T.length && n < 20000; i += 14) { pos[n * 3] = T[i + 1]; pos[n * 3 + 1] = T[i + 2]; pos[n * 3 + 2] = (ctx.world.terrain(T[i + 1], T[i + 2]) || 0) + 60; n++; }
  if (n !== R.trailN) { R.trailN = n; R.trail.geometry.setDrawRange(0, n); R.trail.geometry.attributes.position.needsUpdate = true; R.trail.geometry.computeBoundingSphere(); }
}

/* =============================== public run control =============================== */
/** Start a run. opts: { round, scenario, seed, headless, flags, over (scenario overrides) } */
async function start(opts = {}) {
  if (!RULES) throw new Error('rules2026.json yüklenemedi');
  stop('restart');
  if (RUN) disposeRound(RUN.cur);
  const F = opts.flags instanceof URLSearchParams ? opts.flags : ctx.flags;
  const over = { ...fromFlags(F), ...(opts.over || {}) };
  // opts.round (core: tur flag, default '1') applies unless the chosen preset has its own round and no tur flag was given
  const presetRound = (PRESETS.find((p) => p.id === opts.scenario) || PRESETS[0]).round;
  if (opts.round !== undefined && opts.round !== null && !(opts.over && opts.over.round) && (F.has('tur') || presetRound === '1')) over.round = /^(gun|tum|hepsi)$/.test(String(opts.round)) ? 'gun' : String(opts.round);
  const sc = makeScenario(opts.scenario || 'tam_tur_2026', over);
  const seed = (opts.seed !== undefined ? opts.seed : ctx.seed) >>> 0;
  const toplu = F.has('toplu') && opts.headless && !opts.inBatch ? clamp(Math.round(+F.get('toplu') || 0), 1, 200) : 0;
  if (toplu) { await runBatchSync(sc, seed, toplu, clamp(+F.get('toplu_sure') || rules('rounds.duration_s', 3600) + 60, 10, 86400)); return api.state(); }
  RUN = newRun(sc, seed, !!opts.headless);
  startRound(true);
  if (RUN.cur && RUN.cur.autonomyStart) { try { await RUN.cur.autonomyStart; } catch (e) { /* noted */ } }
  if (UI) {
    // started from a flag or the API: show the running preset in the "Ek testler" panel
    if (UI.preset.value !== sc.id && PRESETS.some((q) => q.id === sc.id)) { UI.preset.value = sc.id; UI.fill(sc); }
    ctx.ui.showTab('oto'); UI.dirty = true;
  }
  return api.state();
}
function stop(reason) {
  if (!RUN) return;
  const R = RUN.cur;
  RUN.stopped = true;
  if (R && R.phase === 'running') { R.ref.endAttempt(R.tr, reason === 'drive_off' ? 'drive_off' : 'stopped'); flush(R); endAttempt(R); }
  if (R && R.phase !== 'done') finishRound(R);
  RUN.finished = true;
  ctx.robot.clearCmd();
}
const done = () => !RUN || RUN.finished;

/* ---------- batch: N seeds, headless, success rate / mean points / failure histogram ---------- */
function summarize(rows, sc) {
  const n = rows.length, mean = (k) => (n ? rows.reduce((s, r) => s + r[k], 0) / n : 0);
  const hist = {}, scores = {};
  for (const r of rows) { hist[r.end_reason] = (hist[r.end_reason] || 0) + 1; scores[r.score] = (scores[r.score] || 0) + 1; }
  return { scenario: sc.id, page_seed: ctx.seed, n, success_delivery: n ? rows.filter((r) => r.delivery).length / n : 0, reached_loading: n ? rows.filter((r) => r.reached_loading).length / n : 0,
    mean_score: +mean('score').toFixed(2), mean_published: +mean('published_style').toFixed(2), end_reasons: hist, scores, rows };
}
function batchRow(seed) {
  const r = RUN.results.length ? RUN.results : [];
  const tot = r.filter((x) => x.scored || RUN.rounds.length === 1).reduce((s, x) => s + x.score, 0);
  const pub = r.filter((x) => x.scored || RUN.rounds.length === 1).reduce((s, x) => s + x.published_style, 0);
  const last = r[r.length - 1] || {};
  // per-round published scores (a whole-day run has 4 scored rounds): the 2026 comparison is per team-round
  const per = r.filter((x) => x.scored || RUN.rounds.length === 1).map((x) => x.published_style);
  return { seed, page_seed: ctx.seed, score: tot, published_style: pub, round_scores: per, end_reason: last.end_reason || 'cap', end_phase: last.end_phase || null, t_end_s: last.t_end_s || null,
    interventions: r.reduce((s, x) => s + ((x.extra && x.extra.interventions) || 0), 0),
    delivery: r.some((x) => x.success && x.success.delivery), reached_loading: r.some((x) => x.success && x.success.reached_loading) };
}
async function runBatchSync(sc, seed0, n, capS) {
  const rows = [], paused = ctx.clock.paused; ctx.clock.pause(true);
  for (let i = 0; i < n; i++) {
    const seed = (seed0 + i) >>> 0;
    await start({ over: { ...sc }, scenario: sc.id, seed, headless: true, inBatch: true, round: sc.round });
    ctx.clock.runUntil(() => done(), Math.round(capS * (RUN.rounds.length) * ctx.clock.hz));
    if (!done()) stop('stopped');
    rows.push(batchRow(seed));
  }
  ctx.clock.pause(paused);
  const B = summarize(rows, sc); B.cap_s = capS;
  if (RUN) RUN.batch = B;
  lastBatch = B;
  return B;
}
let lastBatch = null, batchJob = null;
/** Cancel a running "Toplu çalıştır" batch (toolbar stop, Durdur, mode change). stop() alone ends only one seed. */
function cancelBatch(why) { if (!batchJob) return false; batchJob.cancel = true; batchJob.why = why || 'stopped'; if (why === 'mode') batchJob.cleanup = true; return true; }
async function runBatchAsync(sc, seed0, n, capS, onProgress) {
  const job = { cancel: false }; batchJob = job;
  const rows = [], paused = ctx.clock.paused; ctx.clock.pause(true);
  for (let i = 0; i < n && !job.cancel; i++) {
    const seed = (seed0 + i) >>> 0;
    await start({ over: { ...sc }, scenario: sc.id, seed, headless: true, inBatch: true, round: sc.round });
    const cap = Math.round(capS * RUN.rounds.length * ctx.clock.hz); let ran = 0;
    while (!done() && ran < cap && !job.cancel) { ran += ctx.clock.step(2500, () => done()) || 1; onProgress && onProgress(i, n, ran / cap); await new Promise((r) => setTimeout(r, 0)); }
    if (!done()) stop('stopped');
    if (job.cancel) break;   // the interrupted seed is not a result: leave it out of the statistics
    rows.push(batchRow(seed));
  }
  ctx.clock.pause(paused); batchJob = null;
  // cancelled by a mode change (Tasarım, Katalog...): the mode handlers skipped the clean-up while the batch ran
  if (job.cancel && job.cleanup && RUN) { disposeRound(RUN.cur); ctx.markDirty && ctx.markDirty(); }
  const B = summarize(rows, sc); B.cap_s = capS; B.cancelled = job.cancel; lastBatch = B;
  return B;
}

/* =============================== report =============================== */
function report() {
  const R = RUN && RUN.cur, res = RUN ? RUN.results : [];
  const live = R && R.phase !== 'done' ? roundResult(R) : null;
  const cur = live || res[res.length - 1] || null;
  const scored = res.filter((x) => x.scored);
  const out = {
    ok: health.errors === 0 && DATA.rules === 'ok', schema: 'robotour-race-report/1', est: true,
    data: { rules: DATA.rules, realism: DATA.realism, qr_regex_matches_rules: DATA.qr_regex_matches, course: ctx.mods.course ? 'ok' : 'missing', autonomy: ctx.mods.autonomy ? 'ok' : 'missing', harness: ctx.mods.harness ? 'ok' : 'missing' },
    errors: health.errors, last_error: health.last ? health.last.slice(0, 400) : null,
    running: !!(RUN && !RUN.finished), scenario: RUN ? RUN.sc : null, seed: RUN ? RUN.seed : null,
    // the run seed drives traffic, rivals, referee timing and sensor noise; the page seed (#seed=, ctx.seed) drives the
    // course scatter (estimated trees, rng stream 8). Both are needed to reproduce a run.
    page_seed: ctx.seed, seeds_note: 'koşu tohumu: trafik, rakipler, hakem, sensör gürültüsü; sayfa tohumu (#seed): parkur saçılımı (tahmini ağaçlar)',
    round: cur ? cur.round : null, score: cur ? cur.score : null, published_style: cur ? cur.published_style : null,
    stages: cur ? cur.stages : [], penalties: cur ? cur.penalties : [], end_reason: cur ? cur.end_reason : null,
    events: cur ? cur.events : [], timeline: cur ? cur.timeline : {}, distance_m: cur ? cur.distance_m : 0, driver: cur ? cur.driver : null,
    current: cur, rounds: res.map((r) => ({ ...r, events: undefined, checks: undefined, conditions: undefined })),
    total_scored: RUN && RUN.rounds.length > 1 ? { score: scored.reduce((s, r) => s + r.score, 0), published_style: scored.reduce((s, r) => s + r.published_style, 0), rounds: scored.length } : null,
    batch: (RUN && RUN.batch) || lastBatch || null
  };
  if (out.batch && out.batch.rows && out.batch.rows.length > 200) out.batch = { ...out.batch, rows: out.batch.rows.slice(0, 200) };
  return out;
}
function exportJSON() {
  const R = RUN && RUN.cur;
  return { schema: 'robotour-race-export/1', report: report(), seeds: { run: RUN ? RUN.seed : null, page: ctx.seed },
    trace: R ? { fields: ['t_s', 'x_mm', 'y_mm', 'yaw_rad', 'v_mps', 'phase_idx', 'score'], phases: PHASES, data: R.trace } : null,
    actors: R ? { every_s: ACTOR_SNAP_S, radius_m: 30, fields: ['x_mm', 'y_mm', 'type'], types: { 1: 'yaya', 2: 'koşucu', 3: 'bisikletli', 4: 'kaykay', 5: 'köpek', 6: 'bebek arabası', 7: 'robot', 8: 'figüran', 9: 'kutu', 10: 'bariyer' }, data: R.snaps } : null,
    notes: R ? R.notes : [], attribution: '© OpenStreetMap contributors (ODbL)' };
}

/* =============================== UI =============================== */
const CSS = `
.m-race-row{display:flex;flex-wrap:wrap;gap:6px;margin:8px 0}
.m-race-row .tb{min-height:38px}
.m-race-checks{list-style:none;padding:0;margin:6px 0;font-size:.76rem}
.m-race-checks li{padding:2px 0 2px 18px;position:relative}
.m-race-checks li::before{content:'';position:absolute;left:4px;top:7px;width:8px;height:8px;border-radius:50%;background:var(--line)}
.m-race-checks li.ok::before{background:var(--sage)}.m-race-checks li.warn::before{background:var(--honey)}.m-race-checks li.bad::before{background:#a63a2c}
.m-race-log{max-height:220px;overflow:auto;font-family:var(--font-mono);font-size:.72rem;background:var(--bg);border:1px solid var(--line);border-radius:8px;padding:4px 6px;margin:6px 0}
.m-race-log p{margin:1px 0}.m-race-log .pen{color:#a63a2c;font-weight:600}.m-race-log .pts{color:#2d7a3a;font-weight:600}.m-race-log .nt{color:var(--ink-soft)}
.m-race-card{border:1px solid var(--line);border-radius:10px;padding:8px 10px;margin:8px 0;background:var(--bg)}
.m-race-card.ok{border-color:var(--sage)}.m-race-card.warn{border-color:var(--honey)}.m-race-card.bad{border-color:#a63a2c}
.m-race-big{display:flex;align-items:baseline;gap:8px}.m-race-big b{font-size:2rem;font-family:var(--font-display)}.m-race-big span{font-size:.8rem;color:var(--ink-soft)}
.m-race-tbl{width:100%;border-collapse:collapse;font-size:.74rem;margin:4px 0}.m-race-tbl td,.m-race-tbl th{border-bottom:1px solid var(--line);padding:2px 4px;text-align:left}
.m-race-num{text-align:right!important;font-family:var(--font-mono)}.m-race-t{white-space:nowrap}.m-race-bad td{color:#a63a2c}
.m-race-ul{margin:4px 0;padding-left:18px;font-size:.76rem;line-height:1.4}.m-race-dim{color:var(--ink-soft)}
.m-race-rep{display:flex;gap:6px;align-items:center;margin:6px 0}.m-race-rep input[type=range]{flex:1;min-height:38px}
.m-race-bars{font-size:.72rem;margin:4px 0}.m-race-bars div{display:flex;align-items:center;gap:6px;margin:2px 0}
.m-race-bars i{display:inline-block;height:10px;background:var(--blue);border-radius:3px}
.m-race-prog{height:6px;background:var(--line);border-radius:3px;overflow:hidden;margin:4px 0}.m-race-prog i{display:block;height:100%;background:var(--blue);width:0}
.m-race-rng{display:flex;align-items:center;gap:6px}.m-race-rng input{flex:1;min-height:32px}.m-race-rng output{font-family:var(--font-mono);font-size:.74rem;min-width:3.2em;text-align:right}
`;
function el(tag, attrs, html) { const e = document.createElement(tag); if (attrs) for (const k of Object.keys(attrs)) e.setAttribute(k, attrs[k]); if (html !== undefined) e.innerHTML = html; return e; }
function buildUI() {
  if (typeof document === 'undefined') return;
  if (!document.getElementById('sim-race-css')) { const s = el('style', { id: 'sim-race-css' }); s.textContent = CSS; document.head.appendChild(s); }
  const esc = ctx.ui.esc, saved = ctx.store.get('race-v1', { last: {}, saved: [] }) || { last: {}, saved: [] };
  UI = { dirty: true, dirtyLog: true, lastDom: 0, logShown: 0, replayT: null, playing: false };
  // the main button always runs a standard 2026 round (round + category from the race panel); the "Ek testler"
  // settings apply only to "Bu testi başlat" and the batch
  UI.btn = ctx.ui.addButton(trEn('Otonom testi başlat', 'Start autonomous test'), () => { if (cancelBatch('toolbar')) return; if (RUN && !RUN.finished) stop('stopped'); else startFromUI(standardSc()); }, { id: 'bOtonom', cls: 'pri', title: trEn('Robotour 2026 kurallarıyla standart otonom tur (Ek testler ayarları uygulanmaz)', 'Standard autonomous round under Robotour 2026 rules (Extra test settings do not apply)') });
  const b = ctx.ui.addPanel({ id: 'race', title: trEn('Otonom yarış (Robotour 2026 kuralları)', 'Autonomous race (Robotour 2026 rules)'), col: 'right' });
  const e = ctx.ui.addPanel({ id: 'race-tests', title: trEn('Ek testler', 'Extra tests'), col: 'right' });
  UI.bPanel = b; UI.ePanel = e;

  const ids = ['mRacePed', 'mRacePedV', 'mRaceOthers', 'mRaceGnss', 'mRaceSlip', 'mRaceV', 'mRaceSoc', 'mRaceStall', 'mRaceAcc', 'mRaceInt'];
  const state = {
    round: (ctx.flags.get('tur') && ['0', '1', '2', '3', '4', 'gun'].includes(ctx.flags.get('tur'))) ? ctx.flags.get('tur') : (saved.last && saved.last.round) || '1',
    cat: (saved.last && saved.last.category) || 'keg',
    speed: '20',
    preset: PRESETS[0].id,
    seed: ctx.seed,
    nRuns: 10,
    cap: 3660,
    sc: null
  };

  function captureUI() {
    if (UI.round) state.round = UI.round.value;
    if (UI.cat) state.cat = UI.cat.value;
    if (UI.speed) state.speed = UI.speed.value;
    if (UI.preset) state.preset = UI.preset.value;
    if (UI.readSc) state.sc = UI.readSc();
    const sEl = e.querySelector('#mRaceSeed'), nEl = e.querySelector('#mRaceN'), cEl = e.querySelector('#mRaceCap');
    if (sEl) state.seed = sEl.value;
    if (nEl) state.nRuns = nEl.value;
    if (cEl) state.cap = cEl.value;
  }

  function renderPanels() {
    const en = isEn(), I = i18n();
    const rOpts = en
      ? [['0', 'Pre-round (unscored)'], ['1', 'Round 1 · 10:00'], ['2', 'Round 2 · 11:30'], ['3', 'Round 3 · 14:00'], ['4', 'Round 4 · 15:30'], ['gun', 'Full day']]
      : [['0', 'Ön tur (puansız)'], ['1', '1. tur 10:00'], ['2', '2. tur 11:30'], ['3', '3. tur 14:00'], ['4', '4. tur 15:30'], ['gun', 'Tüm gün']];
    const runningNow = RUN && !RUN.finished;
    UI.btn.textContent = runningNow ? trEn('Testi durdur', 'Stop test') : trEn('Otonom testi başlat', 'Start autonomous test');
    UI.btn.title = trEn('Robotour 2026 kurallarıyla standart otonom tur (Ek testler ayarları uygulanmaz)', 'Standard autonomous round under Robotour 2026 rules (Extra test settings do not apply)');
    if (ctx.ui.setPanelTitle) {
      ctx.ui.setPanelTitle('race', trEn('Otonom yarış (Robotour 2026 kuralları)', 'Autonomous race (Robotour 2026 rules)'));
      ctx.ui.setPanelTitle('race-tests', trEn('Ek testler', 'Extra tests'));
    }

    b.innerHTML = '<div class="form">' +
      '<label>' + trEn('Tur', 'Round') + '<select id="mRaceRound" aria-label="' + trEn('Tur', 'Round') + '">' + rOpts.map(([v, t]) => '<option value="' + v + '"' + (v === state.round ? ' selected' : '') + '>' + esc(t) + '</option>').join('') + '</select></label>' +
      '<label>' + trEn('Yük', 'Payload') + '<select id="mRaceCat" aria-label="' + trEn('Yük kategorisi', 'Payload category') + '"><option value="keg"' + (state.cat === 'keg' ? ' selected' : '') + '>' + trEn('5 L fıçı', '5 L keg') + '</option><option value="can"' + (state.cat === 'can' ? ' selected' : '') + '>' + trEn('0,5 L teneke', '0.5 L can') + '</option></select></label>' +
      '<label>' + trEn('Hız', 'Sim speed') + '<select id="mRaceSpeed" aria-label="' + trEn('Simülasyon hızı', 'Simulation speed') + '">' + ['1', '5', '20', '60'].map((s) => '<option value="' + s + '"' + (state.speed === s ? ' selected' : '') + '>×' + s + '</option>').join('') + '</select></label></div>' +
      '<div class="m-race-row"><button type="button" class="tb pri" id="mRaceStart">' + trEn('Başlat', 'Start') + '</button><button type="button" class="tb dng" id="mRaceStop">' + trEn('Durdur', 'Stop') + '</button><button type="button" class="tb" id="mRaceExport">' + trEn('JSON indir', 'Export JSON') + '</button>' +
      '<button type="button" class="tb" id="mRaceAccuse" title="' + trEn('Yolumuzu kapatan rakip robotu trafik engellemekle suçla (kural: 60 s içinde ±1 m dışına çıkmazsa durdurulur; yanlış suçlamada uyarı, 3. uyarıda robotumuz durur)', 'Report a blocking rival robot (rule: stopped & removed if it fails to clear ±1 m within 60 s; false report gives a warning, 3rd stops our robot)') + '">' + trEn('Trafik engeli bildir', 'Report traffic block') + '</button></div>' +
      '<p class="note" id="mRaceInfo">' + (en
        ? 'Played on 2026 loading & unloading QR coordinates. For rules zones, the referee uses the 35 m service circle around Home and 35–50 m semi-autonomous ring (both estimates; orange dashed lines). The park service-area polygon derived from Istrobotics waiting spots is visual only. Path widths are mostly estimates; border calls on estimated widths are flagged "estimated referee ruling". Inside the service or semi-autonomous area, team intervention returns the robot to start without penalty (English rules interpretation; duration estimated).'
        : 'Tur, 2026 yükleme ve boşaltma QR noktalarıyla oynanır. Hakem servis alanı için Home çevresindeki 35 m daireyi, yarı otonom şerit için 35–50 m halkayı kullanır (ikisi de tahmin; turuncu kesikli çizgiler). Parkurdaki servis alanı çokgeni Istrobotics duruş noktalarından türetilmiş görsel ipucudur, hakem kullanmaz. Yol genişlikleri çoğunlukla tahmindir; tahmini genişlikte yol dışı kararı "tahmini hakem kararı" olarak işaretlenir. Servis alanında ve yarı otonom şeritte sorun çıkarsa (temas, yol dışı, alan dışı, acil stop) takım robotu cezasız başa taşıyıp yeniden başlatır (İngilizce kural metni; okumamız tahmin); süre tahmin.') + '</p>' +
      '<div class="stats" id="mRaceStats"></div>' +
      '<h3>' + trEn('Tur öncesi kontroller', 'Pre-round checks') + '</h3><ul class="m-race-checks" id="mRaceChecks"><li>' + trEn('Tur başlamadı.', 'Round not started.') + '</li></ul>' +
      '<h3>' + trEn('Hakem günlüğü', 'Referee log') + '</h3><div class="m-race-log" id="mRaceLog" role="log" aria-live="polite"></div>' +
      '<div id="mRaceCard"></div>' +
      '<h3>' + trEn('Tekrar izle', 'Replay') + '</h3><div class="m-race-rep"><button type="button" class="tb" id="mRacePlay" aria-label="' + trEn('Oynat', 'Play') + '">▶</button><input type="range" id="mRaceScrub" min="0" max="0" step="0.2" value="0" aria-label="' + trEn('Tekrar zamanı', 'Replay time') + '"><button type="button" class="tb" id="mRaceLive">' + trEn('Canlı', 'Live') + '</button></div><p class="note" id="mRaceRepLab">' + trEn('Tur bitince ya da sürerken kaydırıcıyla geçmişe bakın.', 'Use the slider to scrub history once a round starts or finishes.') + '</p>';

    UI.round = b.querySelector('#mRaceRound'); UI.cat = b.querySelector('#mRaceCat'); UI.speed = b.querySelector('#mRaceSpeed');
    UI.stats = b.querySelector('#mRaceStats'); UI.checks = b.querySelector('#mRaceChecks'); UI.log = b.querySelector('#mRaceLog'); UI.card = b.querySelector('#mRaceCard');
    UI.scrub = b.querySelector('#mRaceScrub'); UI.repLab = b.querySelector('#mRaceRepLab');

    const sl = (id, label, min, max, step, val, unit) => '<label class="wide">' + esc(label) + '<span class="m-race-rng"><input type="range" id="' + id + '" min="' + min + '" max="' + max + '" step="' + step + '" value="' + val + '" aria-label="' + esc(label) + '"><output id="' + id + 'O">' + val + (unit || '') + '</output></span></label>';
    const wxMap = (en && I.WEATHER_EN) || WEATHER_TR;
    const pTitle = (p) => (en && I.PRESET_EN[p.id] && I.PRESET_EN[p.id][0]) || p.title;
    const pDesc = (p) => (en && I.PRESET_EN[p.id] && I.PRESET_EN[p.id][1]) || p.desc || '';
    e.innerHTML = '<div class="form two">' +
      '<label class="wide">' + trEn('Hazır test', 'Preset') + '<select id="mRacePreset" aria-label="' + trEn('Hazır test', 'Preset scenario') + '">' + PRESETS.map((p) => '<option value="' + esc(p.id) + '">' + esc(pTitle(p)) + '</option>').join('') + '</select></label></div>' +
      '<p class="note" id="mRacePresetDesc"></p><p class="note">' + esc(en ? I.NIGHT_NOTE_EN : NIGHT_NOTE) + '</p>' +
      '<h3>' + trEn('Özel ayarlar (tahmin değerler)', 'Custom parameters (estimates)') + '</h3><div class="form two">' +
      sl('mRacePed', trEn('Yaya yoğunluğu çarpanı', 'Visitor density factor'), 0, 4, 0.1, 1, '×') +
      sl('mRacePedV', trEn('Yaya hızı çarpanı', 'Visitor speed factor'), 0.5, 1.5, 0.05, 1, '×') +
      sl('mRaceOthers', trEn('Rakip robot sayısı', 'Rival robot count'), 0, 11, 1, 11, '') +
      sl('mRaceGnss', trEn('GNSS sigma (0 = model varsayılanı)', 'GNSS sigma (0 = model default)'), 0, 10, 0.5, 0, ' m') +
      sl('mRaceSlip', trEn('Kayma çarpanı (ıslak zemin)', 'Slip multiplier (wet surface)'), 1, 2.5, 0.1, 1, '×') +
      sl('mRaceV', trEn('Robot hız sınırı', 'Robot speed limit'), 0.3, 2.5, 0.1, 0.8, ' m/s') +
      sl('mRaceSoc', trEn('Batarya başlangıç şarjı (1 = Elektrik paneli)', 'Start battery SoC (1 = Electrical panel)'), 0.05, 1, 0.05, 1, '') +
      sl('mRaceStall', trEn('Takılma sınırı (takım alır)', 'Stall timeout (team removes)'), 60, 900, 30, 300, ' s') +
      sl('mRaceAcc', trEn('Rakip bekleyince suçlar (tahmin)', 'Rival accuses after wait (est.)'), 10, 120, 5, 30, ' s') +
      sl('mRaceInt', trEn('Takım müdahalesi süresi (tahmin)', 'Team intervention duration (est.)'), 20, 300, 10, 60, ' s') +
      '<label>' + trEn('Hava', 'Weather') + '<select id="mRaceWx" aria-label="' + trEn('Hava', 'Weather') + '">' + Object.entries(wxMap).map(([k, t]) => '<option value="' + k + '">' + esc(t) + '</option>').join('') + '</select></label>' +
      '<label>' + trEn('Hedef bölge', 'Goal zone') + '<select id="mRaceZone" aria-label="' + trEn('Hedef bölge yarıçapı', 'Goal zone radius') + '"><option value="10">' + trEn('10 m yarıçap (Çekçe kural)', '10 m radius (Czech rules)') + '</option><option value="5">' + trEn('5 m (İngilizce: 10 m çap)', '5 m radius (English: 10 m dia.)') + '</option></select></label>' +
      '<label>' + trEn('Tohum', 'Seed') + '<input type="number" id="mRaceSeed" min="0" step="1" value="' + esc(state.seed) + '" aria-label="' + trEn('Tohum', 'Seed') + '"></label>' +
      '<label>' + trEn('Saat', 'Local time') + '<input type="text" id="mRaceTime" placeholder="' + trEn('tur saati', 'round time') + '" aria-label="' + trEn('Saat (SS:DD)', 'Time (HH:MM)') + '"></label>' +
      '<label class="chk2 wide"><input type="checkbox" id="mRacePen" checked> ' + trEn('Cezalar uygulansın (kapalı: 2026 sonuç tablosu gibi, ceza düşülmez)', 'Apply penalties (unchecked: published 2026 table style, no deductions)') + '</label>' +
      '<label class="chk2 wide"><input type="checkbox" id="mRacePilot"> ' + trEn('Hakem test pilotunu zorla (otonomi yerine)', 'Force referee test pilot (instead of autonomy)') + '</label></div>' +
      '<div class="m-race-row"><button type="button" class="tb pri" id="mRaceRunSc">' + trEn('Bu testi başlat', 'Run this scenario') + '</button><button type="button" class="tb" id="mRaceSave">' + trEn('Ayarları kaydet', 'Save preset') + '</button>' +
      '<select id="mRaceSaved" aria-label="' + trEn('Kayıtlı testler', 'Saved tests') + '" class="tb"></select><button type="button" class="tb" id="mRaceLoad">' + trEn('Yükle', 'Load') + '</button><button type="button" class="tb dng" id="mRaceDel">' + trEn('Sil', 'Delete') + '</button></div>' +
      '<h3>' + trEn('Toplu test (başsız)', 'Batch run (headless)') + '</h3><div class="form two"><label>' + trEn('Koşu sayısı', 'Number of runs') + '<input type="number" id="mRaceN" min="1" max="200" value="' + esc(state.nRuns) + '" aria-label="' + trEn('Koşu sayısı', 'Number of runs') + '"></label>' +
      '<label>' + trEn('Koşu başına en çok', 'Max seconds per run') + '<input type="number" id="mRaceCap" min="30" max="18000" value="' + esc(state.cap) + '" aria-label="' + trEn('Koşu başına en çok saniye', 'Max seconds per run') + '"></label></div>' +
      '<div class="m-race-row"><button type="button" class="tb pri" id="mRaceBatch">' + trEn('Toplu çalıştır', 'Run batch') + '</button><button type="button" class="tb dng" id="mRaceBatchStop">' + trEn('Toplu testi durdur', 'Stop batch') + '</button></div>' +
      '<div class="m-race-prog" aria-hidden="true"><i id="mRaceProg"></i></div><div id="mRaceBatchOut" class="note"></div>';

    const $ = (id) => e.querySelector('#' + id);
    UI.preset = $('mRacePreset');
    UI.preset.value = state.preset;
    for (const id of ids) { const i = $(id), o = $(id + 'O'), u = o.textContent.replace(/^[\d.,-]+/, ''); i.addEventListener('input', () => { o.textContent = ctx.ui.fmt(+i.value, i.step < 1 ? 2 : 0) + u; }); }
    const fill = (s) => {
      $('mRacePed').value = s.pedFactor; $('mRacePedV').value = s.pedSpeed; $('mRaceOthers').value = s.others; $('mRaceGnss').value = s.gnssSigma || 0;
      $('mRaceSlip').value = s.slip || 1; $('mRaceV').value = s.vmax || effectiveVmax(); $('mRaceSoc').value = s.soc === null ? 1 : s.soc; $('mRaceStall').value = s.stall_s;
      $('mRaceAcc').value = s.accuse_s; $('mRaceInt').value = s.intervention_s;
      $('mRaceWx').value = s.weather; $('mRaceZone').value = String(s.zoneRadius_m); $('mRaceTime').value = s.time || ''; $('mRacePen').checked = s.penalties !== false; $('mRacePilot').checked = !!s.pilot;
      for (const id of ids) $(id).dispatchEvent(new Event('input'));
      const matched = PRESETS.find((q) => q.id === s.id);
      $('mRacePresetDesc').textContent = (matched && s.desc === matched.desc) ? pDesc(matched) : (s.desc || '');
    };
    UI.readSc = () => {
      const p = UI.preset.value, base = PRESETS.find((q) => q.id === p) || PRESETS[0];
      const soc = +$('mRaceSoc').value, g = +$('mRaceGnss').value, slip = +$('mRaceSlip').value, tm = $('mRaceTime').value.trim();
      return makeScenario(p, { pedFactor: +$('mRacePed').value, pedSpeed: +$('mRacePedV').value, others: +$('mRaceOthers').value, gnssSigma: g > 0 ? g : base.gnssSigma,
        slip: slip > 1.001 ? slip : null, vmax: Math.abs(+$('mRaceV').value - (base.vmax || effectiveVmax())) > 0.051 ? +$('mRaceV').value : base.vmax,
        soc: soc < 0.999 ? soc : base.soc, stall_s: +$('mRaceStall').value, accuse_s: +$('mRaceAcc').value, intervention_s: +$('mRaceInt').value, weather: $('mRaceWx').value,
        zoneRadius_m: +$('mRaceZone').value, time: /^\d{1,2}:\d{2}$/.test(tm) ? tm : base.time, penalties: $('mRacePen').checked, pilot: $('mRacePilot').checked || null,
        round: base.round !== '1' ? base.round : UI.round.value, category: UI.cat.value });
    };
    UI.seed = () => (+$('mRaceSeed').value >>> 0);
    UI.fill = fill;
    fill(state.sc || PRESETS.find((q) => q.id === state.preset) || PRESETS[0]);
    const refreshSaved = () => { const L = (ctx.store.get('race-v1', { saved: [] }) || {}).saved || []; $('mRaceSaved').innerHTML = L.length ? L.map((s, i) => '<option value="' + i + '">' + esc(s.title || ('Test ' + (i + 1))) + '</option>').join('') : '<option value="">' + trEn('(kayıt yok)', '(none saved)') + '</option>'; };
    refreshSaved();
    if (lastBatch) $('mRaceBatchOut').innerHTML = batchHtml(lastBatch);
    if (RUN && RUN.cur) {
      UI.checks.innerHTML = (RUN.cur.checks || []).map((c) => '<li class="' + c.level + '">' + esc(c.text) + '</li>').join('');
      UI.dirtyLog = true; UI.dirty = true;
      for (let i = RUN.results.length - 1; i >= 0; i--) UI.card.insertAdjacentHTML('beforeend', cardHtml(RUN.results[i], RULES, ctx.ui.esc, ctx.ui.fmt, i18n()));
      if (RUN.finished && RUN.rounds.length > 1) uiRenderDayCard();
      showReplay();
    }
  }

  renderPanels();

  b.addEventListener('click', (ev) => {
    const t = ev.target.closest('button'); if (!t) return;
    if (t.id === 'mRaceStart') startFromUI(standardSc());
    else if (t.id === 'mRaceAccuse') { const r = teamAccuse(); ctx.ui.hint(r.ok ? trEn('Bildirim yapıldı: rakip ' + r.team + ' 60 s içinde yer açmalı.', 'Reported: rival ' + r.team + ' must clear within 60 s.') : trEn('Bildirim yapılamadı: ', 'Could not report: ') + r.why + '.', 2500); }
    else if (t.id === 'mRaceStop') { if (!cancelBatch('stop')) stop('stopped'); }
    else if (t.id === 'mRaceExport') download(exportJSON(), 'robotour-race-' + (RUN ? RUN.seed : 'empty') + '.json');
    else if (t.id === 'mRaceLive') { UI.replayT = null; UI.playing = false; showReplay(); }
    else if (t.id === 'mRacePlay') { const R = RUN && RUN.cur; if (!R) return; UI.playing = !UI.playing; if (UI.replayT === null) UI.replayT = 0; }
  });
  b.addEventListener('change', (ev) => { if (ev.target.id === 'mRaceSpeed') ctx.clock.setScale(+UI.speed.value); });
  b.addEventListener('input', (ev) => { if (ev.target.id === 'mRaceScrub') { UI.replayT = +UI.scrub.value; UI.playing = false; showReplay(); } });

  e.addEventListener('change', (ev) => {
    if (ev.target.id === 'mRacePreset') UI.fill(PRESETS.find((q) => q.id === UI.preset.value) || PRESETS[0]);
  });
  e.addEventListener('click', async (ev) => {
    const t = ev.target.closest('button'); if (!t) return;
    const $ = (id) => e.querySelector('#' + id);
    const refreshSaved = () => { const L = (ctx.store.get('race-v1', { saved: [] }) || {}).saved || []; $('mRaceSaved').innerHTML = L.length ? L.map((s, i) => '<option value="' + i + '">' + esc(s.title || ('Test ' + (i + 1))) + '</option>').join('') : '<option value="">' + trEn('(kayıt yok)', '(none saved)') + '</option>'; };
    if (t.id === 'mRaceRunSc') startFromUI(UI.readSc());
    else if (t.id === 'mRaceSave') { const s = UI.readSc(); s.title = ((isEn() && i18n().PRESET_EN[s.id] && i18n().PRESET_EN[s.id][0]) || s.title) + ' · ' + new Date().toLocaleString(isEn() ? 'en-GB' : 'tr-TR'); if (!api.scenarios.save(s)) ctx.ui.hint(trEn('Test modunda kayıt yapılmaz.', 'Saving is disabled in test mode.'), 2000); refreshSaved(); }
    else if (t.id === 'mRaceLoad') { const s = api.scenarios.load(+$('mRaceSaved').value); if (s) { UI.preset.value = PRESETS.some((q) => q.id === s.id) ? s.id : PRESETS[0].id; UI.fill(s); } }
    else if (t.id === 'mRaceDel') { const st = ctx.store.get('race-v1', { saved: [] }) || { saved: [] }; st.saved = (st.saved || []).filter((_, i) => i !== +$('mRaceSaved').value); ctx.store.set('race-v1', st); refreshSaved(); }
    else if (t.id === 'mRaceBatch') {
      if (batchJob) return;
      const sc = UI.readSc(), n = clamp(Math.round(+$('mRaceN').value || 1), 1, 200), cap = clamp(+$('mRaceCap').value || 3660, 30, 18000);
      const out = $('mRaceBatchOut'), bar = $('mRaceProg'); out.textContent = trEn('Çalışıyor…', 'Running…');
      const B = await runBatchAsync(sc, UI.seed(), n, cap, (i, N, f) => { bar.style.width = ((i + f) / N * 100).toFixed(1) + '%'; out.textContent = (i + 1) + ' / ' + N + trEn(' koşu…', ' runs…'); });
      bar.style.width = '100%'; out.innerHTML = batchHtml(B);
    } else if (t.id === 'mRaceBatchStop') cancelBatch('stop');
  });

  UI.refreshLang = () => { captureUI(); renderPanels(); };
}
function batchHtml(B) {
  const esc = ctx.ui.esc, fmt = ctx.ui.fmt, en = isEn(), I = i18n(), max = Math.max(1, ...Object.values(B.end_reasons));
  const reasons = (en && I.REASON_EN) || REASON_TR;
  const bars = (o, lab) => Object.entries(o).sort((a, b) => b[1] - a[1]).map(([k, v]) => '<div><span style="min-width:12em">' + esc(lab(k)) + '</span><i style="width:' + (v / max * 120).toFixed(0) + 'px"></i>' + v + '</div>').join('');
  return '<p><b>' + B.n + trEn(' koşu', ' runs') + (B.cancelled ? trEn(' (durduruldu)', ' (stopped)') : '') + '</b>: ' +
    trEn('teslimat başarısı %' + fmt(B.success_delivery * 100, 0) + ', yüklemeye varış %' + fmt(B.reached_loading * 100, 0) + ', ortalama puan ' + fmt(B.mean_score, 1) + ' (ceza düşülmeden ' + fmt(B.mean_published, 1) + ').',
      'delivery rate ' + fmt(B.success_delivery * 100, 0) + '%, reached loading ' + fmt(B.reached_loading * 100, 0) + '%, mean score ' + fmt(B.mean_score, 1) + ' (published-style ' + fmt(B.mean_published, 1) + ').') +
    '</p><p>' + trEn('Bitiş nedenleri', 'End reasons') + '</p><div class="m-race-bars">' + bars(B.end_reasons, (k) => (reasons[k] || [k])[0]) +
    '</div><p>' + trEn('Puan dağılımı', 'Score distribution') + '</p><div class="m-race-bars">' + bars(B.scores, (k) => k + trEn(' puan', ' pts')) + '</div>' + real2026Html(B);
}
/** Batch result next to the real 2026 round scores (rules2026 calibration_targets / histogram, official results). */
function real2026Html(B) {
  const fmt = ctx.ui.fmt, esc = ctx.ui.esc, en = isEn(), cal = rules('calibration_targets', null);
  const per = (B.rows || []).flatMap((r) => (Array.isArray(r.round_scores) && r.round_scores.length ? r.round_scores : [r.published_style]));
  const n = per.length;
  if (!cal || !n) return '';
  const pct = (v) => (en ? v + '%' : '%' + v);
  const share = (f) => fmt(100 * per.filter(f).length / n, 0);
  const row = (lab, sim, real) => '<tr><td>' + esc(lab) + '</td><td class="m-race-num">' + pct(sim) + '</td><td class="m-race-num">' + pct(fmt(real * 100, 0)) + '</td></tr>';
  return '<table class="m-race-tbl"><thead><tr><th>' + trEn('Tur puanı (' + n + ' tur)', 'Round score (' + n + ' rounds)') + '</th><th>' + trEn('Bu toplu test', 'This batch') + '</th><th>' + trEn('2026 gerçek', '2026 actual') + '</th></tr></thead><tbody>' +
    row(trEn('51 puan', '51 pts'), share((v) => v >= 51), cal.share_team_rounds_score_51) +
    row(trEn('En az 11 puan (51 dahil)', 'At least 11 pts (incl. 51)'), share((v) => v >= 11), cal.share_team_rounds_score_ge_11) +
    row(trEn('Yalnız 1 puan', '1 pt only'), share((v) => v === 1), cal.share_team_rounds_score_1) +
    row(trEn('0 puan', '0 pts'), share((v) => v === 0), cal.share_team_rounds_score_0) + '</tbody></table>' +
    '<p class="note">' + trEn('2026 sütunu 48 takım-turunun resmî sonuçlarından (yayımlanan puanlama, ceza düşülmemiş). Bu simülasyondaki otonomi yığını idealize bir modeldir: gerçek takımlardaki donanım arızaları, yükleme yerinde kilitlenme ve yazılım hatalarının karışımını üretmez; tam puan oranı bu yüzden gerçekten yüksek çıkabilir. Sonucu üst sınır gibi okuyun.', 'The 2026 column is derived from official results across 48 team-rounds (published scoring without deductions). The simulated autonomy stack is idealised and omits real teams\' mix of hardware faults, loading deadlocks, and software bugs; read this as an upper bound.') + '</p>';
}
/** Speed the autonomy actually drives at without a scenario override: min(cruise, planner v_max, 2.5 m/s rule).
 *  The test pilot (no autonomy module) drives at 0.8 m/s. */
function effectiveVmax() {
  const a = ctx.mods.autonomy;
  if (!a || typeof a.params !== 'function') return 0.8;
  let L = []; try { L = a.params() || []; } catch (e) { L = []; }
  const get = (path, d) => { const x = L.find((q) => q.path === path); return x && isFinite(+x.value) && +x.value > 0 ? +x.value : d; };
  return Math.min(get('stack.v_cruise_mps', 1.0), get('drive.planner_limits_default.v_max_mps', 1.2), rules('robot_constraints.speed_limit_mps', 2.5));
}
function standardSc() { return makeScenario('tam_tur_2026', { round: UI ? UI.round.value : '1', category: UI ? UI.cat.value : 'keg' }); }
function startFromUI(sc) {
  if (batchJob) { ctx.ui.hint(trEn('Önce toplu testi durdurun.', 'Stop the running batch first.'), 2000); return; }
  sc = sc || standardSc();
  ctx.store.set('race-v1', { ...(ctx.store.get('race-v1', {}) || {}), last: { round: UI.round.value, category: UI.cat.value } });
  ctx.clock.pause(false); ctx.clock.setScale(+UI.speed.value);
  UI.logShown = 0; UI.log.innerHTML = ''; UI.card.innerHTML = ''; UI.replayT = null;
  start({ over: sc, scenario: sc.id, seed: UI.seed ? UI.seed() : ctx.seed, headless: false, round: sc.round }).catch((e) => { fail(e); ctx.ui.hint(trEn('Yarış başlatılamadı: ', 'Failed to start race: ') + e.message, 4000); });
}
function download(obj, name) {
  const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([JSON.stringify(obj, null, 1)], { type: 'application/json' })); a.download = name;
  document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 3000);
}
function uiRoundStarted(R) {
  if (!UI) return;
  const esc = ctx.ui.esc;
  UI.checks.innerHTML = R.checks.map((c) => '<li class="' + c.level + '">' + esc(c.text) + '</li>').join('');
  ctx.ui.setWarn('race-driver', R.driver === 'autonomy' ? null : 'warn', R.driver === 'autonomy' ? null : trEn('Otonom yarış: hakem test pilotu sürüyor (gerçek konum, sensörsüz)', 'Autonomous race: referee test pilot driving (truth pose, no sensors)'));
  if (!ctx.mods.course) ctx.ui.setWarn('race-course', 'warn', trEn('Parkur modülü yok: yol dışı ve çokgen denetimi yapılmıyor', 'Course module missing: off-path & polygon checks disabled'));
  if (UI.btn) { UI.btn.textContent = trEn('Testi durdur', 'Stop test'); UI.btn.classList.remove('pri'); UI.btn.classList.add('dng'); }
  UI.dirty = true;
}
function uiRoundFinished(R, res) {
  if (!UI) return;
  UI.card.insertAdjacentHTML('afterbegin', cardHtml(res, RULES, ctx.ui.esc, ctx.ui.fmt, i18n()));
  UI.dirty = true;
}
function uiRenderDayCard() {
  const sc = RUN.results.filter((r) => r.scored), tot = sc.reduce((s, r) => s + r.score, 0), pub = sc.reduce((s, r) => s + r.published_style, 0);
  const cal = rules('calibration_targets', null);
  UI.card.insertAdjacentHTML('afterbegin', '<div class="m-race-card"><div class="m-race-big"><b>' + tot + '</b><span>' + trEn('gün toplamı (4 puanlı tur; ceza düşülmeden ' + pub + ')', 'day total (4 scored rounds; published-style ' + pub + ')') + '</span></div>' +
    (cal ? '<p class="note">' + ctx.ui.esc(trEn('2026: kazanan ' + cal.winner_total + ', ilk üç için ' + cal.podium_threshold + ', ilk beş için ' + cal.top5_threshold + ' puan gerekti; ortanca takım ' + ctx.ui.fmt(cal.median_total, 1) + ' (resmî sonuçlar).', '2026: winner scored ' + cal.winner_total + ', podium ' + cal.podium_threshold + ', top-5 ' + cal.top5_threshold + '; median team ' + ctx.ui.fmt(cal.median_total, 1) + ' (official results).')) + '</p>' : '') + '</div>');
}
function uiRunFinished() {
  if (!UI) return;
  if (UI.btn) { UI.btn.textContent = trEn('Otonom testi başlat', 'Start autonomous test'); UI.btn.classList.add('pri'); UI.btn.classList.remove('dng'); }
  if (RUN && RUN.rounds.length > 1) uiRenderDayCard();
  ctx.ui.setHud('race', null);
  if (!batchJob && !(RUN && RUN.headless)) ctx.clock.setScale(1);
  UI.dirty = true;
}
function onFrame(ev) {
  const R = RUN && RUN.cur;
  if (R && R.actors) R.actors.render();
  if (!UI) return;
  const now = ev.t || 0;
  if (UI.playing && R) { UI.replayT = Math.min((UI.replayT || 0) + ev.dt * 20, R.trace.length ? R.trace[R.trace.length - 7] : 0); showReplay(); if (R.trace.length && UI.replayT >= R.trace[R.trace.length - 7]) UI.playing = false; }
  if (now - UI.lastDom < 100 && !UI.dirty) return;
  UI.lastDom = now; UI.dirty = false;
  if (!R) return;
  updateTrail(R);
  const S = R.ref.state, f = ctx.ui.fmt, esc = ctx.ui.esc, st = ctx.robot.state(), en = isEn(), I = i18n();
  const dur = R.ref.tables.duration_s, t = R.phase === 'countdown' ? ctx.clock.t - R.t0 : R.phase === 'running' ? R.tr : S.t_end || R.tr;
  let bat = '-'; const hp = ctx.mods.harness && ctx.mods.harness.power ? safe(() => ctx.mods.harness.power()) : null;
  if (hp && isFinite(hp.soc)) bat = (en ? f(hp.soc * 100, 0) + '%' : '%' + f(hp.soc * 100, 0)) + (isFinite(hp.v_pack) ? ' · ' + f(hp.v_pack, 1) + ' V' : '') + trEn(' (tahmin)', ' (est.)');
  const phases = (en && I.PHASE_EN) || PHASE_TR;
  const phaseTr = R.phase === 'countdown' ? trEn('Geri sayım', 'Countdown') : phases[S.phase] || S.phase;
  const rdLbl = I ? I.roundLabel(R.id, R.info.label) : R.info.label;
  const stat = (k, v, w) => '<div class="stat' + (w ? ' w2' : '') + '"><b>' + esc(k) + '</b><span>' + esc(v) + '</span></div>';
  UI.stats.innerHTML = stat(trEn('Süre', 'Time'), mmss(t) + ' / ' + mmss(dur)) + stat(trEn('Puan', 'Score'), R.ref.score() + (R.ref.score() !== R.ref.publishedStyle() ? trEn(' (yayın ', ' (pub. ') + R.ref.publishedStyle() + ')' : '')) +
    stat(trEn('Aşama', 'Phase'), phaseTr, true) + stat(trEn('Yol', 'Distance'), f(R.dist / 1000, 0) + ' m') + stat(trEn('Hız', 'Speed'), f(st.v, 2) + ' m/s') + stat(trEn('Batarya', 'Battery'), bat, true);
  if (R.phase === 'running' || R.phase === 'countdown') ctx.ui.setHud('race', esc(rdLbl + ' · ' + mmss(t) + ' · ' + phaseTr + ' · ' + R.ref.score() + trEn(' puan · ', ' pts · ') + f(R.dist / 1000, 0) + ' m · ' + f(st.v, 2) + ' m/s' + (bat !== '-' ? ' · ' + bat : '')));
  if (UI.dirtyLog) {
    UI.dirtyLog = false;
    const L = S.log, lines = [];
    const items = L.map((e) => ({ t: e.t_s, txt: eventText(e, I), cls: e.type === 'penalty' || e.type === 'estop' ? 'pen' : (e.data && e.data.points > 0) || e.type === 'return_service' ? 'pts' : '' }))
      .concat(R.notes.map((n) => ({ t: n.t_s, txt: String(n.text).replace(/^\d{1,3}:\d{2} /, ''), cls: 'nt' })))
      .sort((a, b) => a.t - b.t);
    for (const it of items) lines.push('<p class="' + it.cls + '">' + esc(mmss(it.t)) + ' ' + esc(it.txt) + '</p>');
    UI.log.innerHTML = lines.join(''); UI.log.scrollTop = UI.log.scrollHeight;
  }
  if (R.trace.length) { UI.scrub.max = String(R.trace[R.trace.length - 7]); if (UI.replayT === null) UI.scrub.value = UI.scrub.max; }
}
function showReplay() {
  const R = RUN && RUN.cur; if (!R || !R.ghost) return;
  if (UI.replayT === null) { R.ghost.visible = false; R.ghostPts.visible = false; UI.repLab.textContent = trEn('Canlı görünüm.', 'Live view.'); ctx.markDirty(); return; }
  const T = R.trace, n = T.length / 7; if (!n) return;
  let i = 0; while (i < n - 1 && T[(i + 1) * 7] <= UI.replayT) i++;
  const o = i * 7, x = T[o + 1], y = T[o + 2], yaw = T[o + 3];
  R.ghost.position.set(x, y, ctx.world.terrain(x, y) || 0); R.ghost.rotation.set(0, 0, yaw); R.ghost.visible = true;
  let snap = R.snaps[0]; for (const s of R.snaps) { if (s[0] <= UI.replayT) snap = s; else break; }
  const pos = R.ghostPts.geometry.attributes.position.array; let k = 0;
  if (snap) for (const a of snap[1]) { if (k >= 80) break; pos[k * 3] = a[0]; pos[k * 3 + 1] = a[1]; pos[k * 3 + 2] = 900; k++; }
  R.ghostPts.geometry.setDrawRange(0, k); R.ghostPts.geometry.attributes.position.needsUpdate = true; R.ghostPts.visible = true;
  const ph = PHASES[T[o + 5]] || '', phases = (isEn() && i18n().PHASE_EN) || PHASE_TR;
  const evs = R.ref.state.log.filter((e) => e.t_s <= UI.replayT).slice(-1)[0];
  UI.repLab.textContent = mmss(T[o]) + ' · ' + (phases[ph] || ph) + ' · ' + T[o + 6] + trEn(' puan · ', ' pts · ') + ctx.ui.fmt(T[o + 4], 2) + ' m/s' + (evs ? trEn(' · son olay: ', ' · last event: ') + eventText(evs, i18n()) : '');
  if (!UI.playing) UI.scrub.value = String(T[o]);
  ctx.markDirty();
}

/* =============================== module API =============================== */
const api = {
  start, stop, done,
  /** Our team accuses the nearest rival robot (<= 3 m) of traffic blocking (rules traffic_rules). */
  accuse: () => teamAccuse(),
  /** Actors within r_m metres of the robot (inspection for tests; not part of the report). */
  actorsNear(r_m = 10) { const R = RUN && RUN.cur; return R && R.actors ? R.actors.inspect(r_m * 1000) : []; },
  state() {
    const R = RUN && RUN.cur;
    if (!R) return { round: null, phase: 'idle', t_round_s: 0, score: 0, published_style: 0, attempt: null, penalties: [] };
    const S = R.ref.state;
    return { round: R.id, phase: R.phase === 'running' ? S.phase : R.phase, t_round_s: +(R.tr || 0).toFixed(2), score: R.ref.score(), published_style: R.ref.publishedStyle(),
      attempt: { ended: S.ended, reason: S.end_reason, deliveries: S.deliveries, payload: S.payload }, penalties: S.penalties, driver: R.driver, finished: RUN.finished };
  },
  log: () => (RUN && RUN.cur ? RUN.cur.ref.state.log.slice() : []),
  conditions: () => (RUN && RUN.cur ? RUN.cur.conditions : null),
  scenarios: {
    presets: PRESETS,
    list() { return [...PRESETS, ...(((ctx.store.get('race-v1', { saved: [] }) || {}).saved) || [])]; },
    save(s) { const st = ctx.store.get('race-v1', { saved: [] }) || { saved: [] }; st.saved = [...(st.saved || []), makeScenario(s.id, s)].slice(-20); st.saved[st.saved.length - 1].title = s.title || 'Kayıtlı test'; return ctx.store.set('race-v1', st); },
    load(id) { if (typeof id === 'string') { const p = PRESETS.find((q) => q.id === id); if (p) return { ...p }; } const L = ((ctx.store.get('race-v1', { saved: [] }) || {}).saved) || []; return L[+id] ? makeScenario(L[+id].id, L[+id]) : null; }
  },
  parseQR, roundInfo: (id) => roundInfo(String(id)), report, exportJSON,
  batch: (opts = {}) => runBatchSync(makeScenario(opts.scenario || 'tam_tur_2026', opts.over || {}), (opts.seed !== undefined ? opts.seed : ctx.seed) >>> 0, clamp(opts.n || 5, 1, 200), opts.cap_s || 3660)
};

export async function init(c) {
  ctx = c;
  await loadData();
  ctx.on('tick:pre', onPre);
  ctx.on('tick:post', onPost);
  ctx.on('collision', onCollision);
  ctx.on('estop', onEstop);
  ctx.on('frame', onFrame);
  ctx.on('autonomy:arrived', (e) => onArrival(e && e.zone, 'autonomy'));
  ctx.on('autonomy:decision', (e) => { const R = RUN && RUN.cur; if (R && R.phase === 'running') { R.ref.decision(R.tr, !!(e && e.repeat)); flush(R); } });
  ctx.on('autonomy:stop', (e) => {
    const R = RUN && RUN.cur; if (!R || R.phase !== 'running' || R.ref.done() || R.hold) return;
    // in the service area or the semi strip the team may intervene and restart instead of ending the attempt
    const zn = interventionZone(R, ctx.robot.pose());
    if (zn) { intervene(R, R.tr, 'stop:' + ((e && e.reason) || '?'), zn, { reason: e && e.reason }); return; }
    R.ref.penalty(R.tr, 'voluntary_stop_with_indication', { reason: e && e.reason }); flush(R); endAttempt(R);
  });
  ctx.on('harness:brownout', (e) => {
    const R = RUN && RUN.cur; if (!R) return;
    const v = e && isFinite(e.v) ? ', ' + ctx.ui.fmt(e.v, 1) + ' V' : '';
    // a planned pack swap (cause 'swap') restarts the Jetson too, but is not a low-voltage fault
    if (e && e.cause === 'swap') { note(R, mmss(R.tr) + trEn(' Paket değişti' + v + ': Jetson yeniden açılıyor (planlı).', ' Pack swapped' + v + ': Jetson rebooting (planned).')); return; }
    R.brownouts++; note(R, mmss(R.tr) + trEn(' Jetson gerilim düşümü (brownout' + v + '): otonomi yeniden başlıyor.', ' Jetson brownout' + v + ': autonomy rebooting.'));
  });
  // board off (EFeru BAT_DEAD) or BMS cut-off: the robot loses motor power without an e-stop; log it for the card
  ctx.on('harness:fault', (e) => { const R = RUN && RUN.cur; if (!R || !e) return; note(R, mmss(R.tr) + (e.kind === 'bms_trip' ? trEn(' BMS akımı kesti', ' BMS tripped') : trEn(' Hoverboard kartı kapandı (düşük gerilim)', ' Hoverboard board turned off (low voltage)')) + (isFinite(e.v) ? ', ' + ctx.ui.fmt(e.v, 1) + ' V' : '') + trEn(': motor gücü yok (tahmin modeli).', ': no motor power (est. model).')); });
  ctx.on('drive', (e) => { if (e && e.on === false && RUN && !batchJob) cleanupWorld('drive_off'); });
  // Tasarım, or back on the test course (course deactivated): remove actors and zone drawings, whether the race is
  // running or finished
  ctx.on('mode', (e) => {
    if (!e) return;
    // leaving the race modes cancels a running batch (it would otherwise re-activate the course for its next seed)
    if (batchJob && e.mode !== 'otonom' && e.mode !== 'ek') { cancelBatch('mode'); return; }
    if (e.mode === 'tasarim' && RUN && !batchJob) cleanupWorld('mode');
  });
  ctx.on('env', (e) => { if (e && e.id === 'test' && RUN && !batchJob) cleanupWorld('mode'); });
  ctx.on('lang', () => { if (UI && UI.refreshLang) UI.refreshLang(); });
  if (!ctx.mods.course) ctx.ui.setAttribution('osm', '© OpenStreetMap contributors (ODbL)');
  try { buildUI(); } catch (e) { fail(e); }
  if (DATA.rules !== 'ok' && UI) ctx.ui.note(trEn('Yarış kuralları (sim/data/rules2026.json) yüklenemedi; otonom yarış çalışmaz.', 'Could not load race rules (sim/data/rules2026.json); autonomous race disabled.'));
  return api;
}

/** #modtest: pure checks that run in < 2 s (no round is started). */
export async function selfTest(c) {
  const out = { ok: true, checks: {} };
  const keg = (steps) => { const r = createReferee(RULES, { category: 'keg' }); let t = 0; r.roundStart(0); r.qrLoading(0, 'geo:0,0');
    const Z = { o: [{ S: 0, SEMI: 1 }, { S: 0, SEMI: 0 }], L: [{ L: 1 }], U: [{ U: 1 }], A: [{}], h: [{ SEMI: 1 }, { S: 1, SEMI: 1 }], H: [{ S: 1, SEMI: 1 }] };
    for (const s of steps) { t += 10; if (Z[s]) for (const z of Z[s]) r.zones(t, { S: !!z.S, SEMI: !!z.SEMI, L: !!z.L, U: !!z.U }); else if (s === 'sL') r.arrival(t, 'L'); else if (s === 'sU') r.arrival(t, 'U'); else if (s === 'ld') r.loadDone(t); else if (s === 'ud') r.unloadDone(t); else if (s === 'rep') r.decision(t, true); else if (s === 'no') r.decision(t, false); else if (s === 'I') r.intervention(t, { why: 'test' }); }
    return r.score(); };
  const exp = [[[], 0], [['o'], 1], [['o', 'L', 'sL'], 11], [['o', 'L', 'sL', 'ld', 'A', 'U', 'sU'], 21], [['o', 'L', 'sL', 'ld', 'A', 'U', 'sU', 'ud', 'no', 'A', 'h'], 31],
    [['o', 'L', 'sL', 'ld', 'A', 'U', 'sU', 'ud', 'rep', 'A', 'L', 'sL', 'ld', 'A', 'U', 'sU', 'ud'], 41], [['o', 'L', 'sL', 'ld', 'A', 'U', 'sU', 'ud', 'rep', 'A', 'L', 'sL', 'ld', 'A', 'U', 'sU', 'ud', 'A', 'h'], 51]];
  out.checks.keg_scores = exp.map(([s, e]) => keg(s) === e);
  // return points: not for passing the service area mid-repeat, not for being carried in, yes when unloading ends inside it
  out.checks.return_rules = [
    keg(['o', 'L', 'sL', 'ld', 'A', 'U', 'sU', 'ud', 'rep', 'A', 'h', 'A', 'L', 'sL', 'ld', 'A', 'U', 'sU', 'ud', 'A', 'h']) === 51,
    keg(['o', 'L', 'sL', 'ld', 'A', 'U', 'sU', 'ud', 'no', 'I', 'H']) === 21,
    keg(['o', 'L', 'sL', 'ld', 'A', 'U', 'sU', 'h', 'ud', 'no']) === 31];
  out.checks.rules = DATA.rules === 'ok';
  out.checks.qr_regex_matches_rules = DATA.qr_regex_matches !== false;
  // every 2026 QR decodes; with the course loaded it must land within 0.5 m of the course zone position
  const q = [];
  for (const id of ['0', '1', '2', '3', '4']) { const ri = roundInfo(id); if (!ri) { q.push(false); continue; } for (const k of ['L', 'U']) { const d = parseQR(ri[k].qr); q.push(!!d && (ri[k].src !== 'course' || Math.hypot(d.x - ri[k].x, d.y - ri[k].y) < 500)); } }
  out.checks.qr_points = q;
  out.ok = out.checks.keg_scores.every(Boolean) && out.checks.return_rules.every(Boolean) && out.checks.rules && q.every(Boolean);
  return out;
}
