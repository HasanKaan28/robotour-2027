// Electrical model of the robot, driven from models/power.json and models/wiring.json.
//
// Pure module: no DOM, no three.js, no randomness, no wall-clock time. The same inputs
// and the same sequence of step(dt) calls always give the same state (CONTRACT §3.1).
//
// Topology (power.json rails / converters, wiring.json cables):
//   pack (10S2P, OCV curve, R_int) -> P01..P03 -> MCB -> +36 V bus bar
//     bus -> fuse 5 A -> Pololu 12 V -> Jetson (+ Jetson 5 V USB -> hub -> sensors)
//     bus -> fuse 1 A -> LM2596 24 V -> e-stop loop -> contactor coil
//     bus -> fuse 2 A -> LM2596 12 V -> relays -> siren, lamp
//     bus -> P04 -> contactor (3 poles in series) -> P05/P06 -> hoverboard board (EFeru FOC)
//
// Every number that is not in a datasheet is an estimate and is labelled as such in
// power.json ("level"). The few extra constants introduced here are collected in EST
// below with a note each; the UI shows them as "tahmin".

const G = 9.81;

// Constants that the data files do not give. All are estimates (basis 'estimate').
export const EST = {
  bms_trip_delay_s: 0.1,        // BMS under-voltage response time
  bms_recover_margin_v: 1.0,    // pack OCV must exceed the cut-off by this to reconnect
  bms_recover_delay_s: 1.0,     // load removed -> BMS reconnects
  jetson_boot_s: 60,            // power.json flags.pack_swap: "Jetson yeniden başlar (~1 dk)"
  lidar_start_s: 2.0,           // RPLidar C1 start-up current (0.8 A, datasheet) lasts about this long
  board_dead_delay_s: 2.0,      // EFeru BAT_DEAD: beeps, then powers off while standing still
  board_dead_filter_s: 1.0,     // low-pass on the board voltage used for BAT_DEAD
  board_still_mps: 0.05,        // "not driving" for BAT_DEAD
  swap_off_s: 20,               // pack swap: bus is dead this long (XT60 out, spare in)
  v_floor_margin_v: 1.5,        // speed cap keeps the sagged terminal voltage above BMS cut-off + this
  cap_design_slope_pct: 5,      // speed cap is checked on this slope (Stromovka is near flat)
  cap_policy: [                 // team policy (not firmware): rest voltage -> speed cap, with hysteresis
    { below_v: 36.0, release_v: 36.3, cap_mps: 1.0, why: 'EFeru LVL2 (36,0 V) altı: takım politikası, tahmin' },
    { below_v: 35.0, release_v: 35.3, cap_mps: 0.6, why: 'EFeru LVL1 (35,0 V) altı: takım politikası, tahmin' }
  ],
  arrival_lamp_max_s: 60,       // lamp stays on while waiting at a zone, at most this long
  arrival_siren_s: 2.0          // siren burst on arrival
};

function interp(points, x) {
  // points: [[x, y], ...] sorted by x ascending
  if (x <= points[0][0]) return points[0][1];
  for (let i = 1; i < points.length; i++) {
    if (x <= points[i][0]) {
      const [x0, y0] = points[i - 1], [x1, y1] = points[i];
      return y0 + (y1 - y0) * (x - x0) / (x1 - x0);
    }
  }
  return points[points.length - 1][1];
}

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const sgn = (v) => (v > 1e-6 ? 1 : v < -1e-6 ? -1 : 0);

// Walk power cables from one instance to the first instance accepted by `stop`;
// returns the cables of that chain (used to split pack-side and motor-side resistance).
function cableChain(W, start, stop, exclude) {
  const cables = (W && W.cables || []).filter((c) => c.kind === 'power' && !(exclude && exclude.has(c.id)));
  const inst = (cid) => String(cid).split('.')[0];
  const out = [], seen = new Set();
  let at = start;
  for (let guard = 0; guard < 12; guard++) {
    const c = cables.find((k) => !seen.has(k.id) && (inst(k.from) === at || inst(k.to) === at));
    if (!c) return null;
    seen.add(c.id); out.push(c);
    at = inst(c.from) === at ? inst(c.to) : inst(c.from);
    if (stop(at)) return out;
  }
  return null;
}

export function createPowerModel(P, W) {
  const bat = P.battery, cells = bat.cells_series;
  const ocvPts = bat.ocv_curve_cell.points.map((p) => [p[0], p[1]]).sort((a, b) => a[0] - b[0]);
  const fw = bat.firmware;
  const conv = Object.fromEntries(P.converters.map((c) => [c.id, c]));
  const loads = Object.fromEntries(P.loads.map((l) => [l.id, l]));
  const dm = P.drive_model;
  const packs = bat.packs.map((p) => ({ ...p }));
  // Derate factor: usable_wh_derated / usable_wh_new (power.json: × 0,85, estimate)
  const derate = packs[0] && packs[0].usable_wh_new ? packs[0].usable_wh_derated / packs[0].usable_wh_new : 0.85;

  // Wiring resistance (mΩ, loop): pack side carries all current, motor side only the board current.
  const packChain = cableChain(W, 'bat', (i) => /^tb_p/.test(i));
  const motChain = packChain && cableChain(W, 'tb_p1', (i) => i === 'hbmb', new Set(packChain.map((c) => c.id)));
  const sumR = (ch) => (ch || []).reduce((s, c) => s + (+c.r_loop_mohm || 0), 0);
  const rPackSide = (sumR(packChain) + (conv.mcb ? conv.mcb.series_r_mohm || 0 : 0)) / 1000;
  const rMotSide = (sumR(motChain) + (conv.cont ? conv.cont.series_r_mohm || 0 : 0)) / 1000;
  const wiringOk = !!(packChain && motChain);

  // Ratings for the live margin check (A). Sources: wiring.json protections, power.json converters/firmware.
  const prot = Object.fromEntries((W && W.protections || []).map((p) => [p.id, p]));
  const fl = dm.firmware_limits || {};
  const RATINGS = [
    { id: 'mcb', name: 'MCB C20', rating: prot.mcb ? prot.mcb.rating_a : 20, src: 'wiring.json' },
    { id: 'cont', name: 'Kontaktör (AC-3 12 A; DC değeri doğrulanmadı)', rating: prot.cont ? prot.cont.rating_a : 12, src: 'wiring.json' },
    // I_DC_MAX is a per-motor limit (EFeru bldc.c: each side compares its own DC current); compared with one
    // motor's share of the board current below, not with the pack total
    { id: 'idc', name: 'EFeru I_DC_MAX (motor başına)', rating: fl.I_DC_MAX_a || 17, src: 'power.json firmware_limits' },
    { id: 'phase', name: 'EFeru I_MOT_MAX (faz, teker başına)', rating: fl.I_MOT_MAX_a || 15, src: 'power.json firmware_limits' },
    { id: 'fuse_jet', name: 'Sigorta 5 A (Jetson kolu)', rating: prot.fuse_jet ? prot.fuse_jet.rating_a : 5, src: 'wiring.json' },
    { id: 'pololu', name: 'Pololu 12 V çıkışı', rating: conv.pololu ? conv.pololu.i_out_max_a : 4.5, src: 'power.json' },
    { id: 'fuse_lm24', name: 'Sigorta 1 A (bobin kolu)', rating: prot.fuse_lm24 ? prot.fuse_lm24.rating_a : 1, src: 'wiring.json' },
    { id: 'fuse_lm12', name: 'Sigorta 2 A (siren/lamba)', rating: prot.fuse_lm12 ? prot.fuse_lm12.rating_a : 2, src: 'wiring.json' },
    { id: 'usb', name: 'Jetson USB portu, hub (tahmin 0,9 A)', rating: prot.usb_port ? prot.usb_port.rating_a : 0.9, src: 'wiring.json (tahmin)' }
  ];

  // Cumulative ∫ OCV_cell ds on a fine grid: energy between two SoC values without loss terms.
  const NG = 1000, CUM = new Float64Array(NG + 1);
  for (let i = 1; i <= NG; i++) {
    const s0 = (i - 1) / NG, s1 = i / NG;
    CUM[i] = CUM[i - 1] + 0.5 * (interp(ocvPts, s0) + interp(ocvPts, s1)) / NG;
  }
  const cum = (s) => { const x = clamp(s, 0, 1) * NG, i = Math.floor(x), f = x - i; return i >= NG ? CUM[NG] : CUM[i] + (CUM[i + 1] - CUM[i]) * f; };
  const socDead = bat.soc_at_bat_dead != null ? bat.soc_at_bat_dead : 0.05;

  const st = {};
  const params = { rKey: 'new', latch: true, auxMode: 'avg' };

  function packById(id) {
    const s = String(id == null ? '' : id).toLowerCase().replace(/\s/g, '').replace('ah', '');
    return packs.find((p) => p.id === s) || packs.find((p) => String(p.capacity_ah) === s || String(p.capacity_ah).replace('.', ',') === s) || null;
  }

  function reset(packId, soc) {
    const pk = packById(packId) || packs[0];
    Object.assign(st, {
      t: 0, pack: pk.id, ah: pk.capacity_ah, ahEff: pk.capacity_ah * derate, soc: clamp(soc == null ? 1 : +soc, 0, 1), soc0: 0,
      wh: 0, ahUsed: 0, minV: Infinity, maxI: 0,
      vOcv: 0, vTerm: 0, vBus: 0, vBoard: 0, vBoardF: null, iPack: 0, iMot: 0, iPhase: 0,
      pHotel: 0, pDrive: 0, pMot: 0, pTot: 0, pEma: null,
      bmsOn: true, bmsLowT: 0, bmsOffT: 0,
      mushroom: false, extStop: false, contactor: true,
      boardOn: true, boardLowT: 0,
      jetPowered: true, jetBoot: 0, lidarStart: 0,
      lampT: 0, sirenT: 0, swapT: 0,
      capLevel: -1, vcap: Infinity, capWhy: '', sagCap: Infinity, capT: 0,
      rails: {}, margins: {}, marginPeak: {},
      brownouts: 0, boardOffs: 0, bmsTrips: 0, events: []
    });
    st.soc0 = st.soc;
    RATINGS.forEach((r) => { st.margins[r.id] = 0; st.marginPeak[r.id] = 0; });
    settle();
  }

  const rInt = () => (bat.r_internal_ohm[params.rKey] != null ? bat.r_internal_ohm[params.rKey] : bat.r_internal_ohm.new);
  const ocvPack = (soc) => interp(ocvPts, soc) * cells;

  // ---------- drive power (power.json drive_model.formula, per wheel) ----------
  // F_i = ½·m·(a + g·sinθ) + ½·Crr·m·g·cosθ·sgn(v_i); T_i = F_i·r; I_i = |T_i|/Kt
  // P_drive = (Σ max(F_i·v_i, 0) + Σ R·I_i² + c_v·(|vL|+|vR|)/2) / η   (no regeneration credited)
  // The board's idle power is the 'hbmb_idle' load, not part of P_drive.
  function drivePower(v, w, a, pitchDeg, crr, mass, track) {
    const th = (pitchDeg || 0) * Math.PI / 180, r = dm.wheel_r_m;
    const vL = v - w * track / 2, vR = v + w * track / 2;
    const fLong = mass * (a + G * Math.sin(th)) / 2, fRr = crr * mass * G * Math.cos(th) / 2;
    const fL = fLong + fRr * sgn(vL), fR = fLong + fRr * sgn(vR);
    const iL = Math.abs(fL * r) / dm.kt_nm_per_a, iR = Math.abs(fR * r) / dm.kt_nm_per_a;
    const pMech = Math.max(0, fL * vL) + Math.max(0, fR * vR);
    const pCu = dm.r_phase_ohm * (iL * iL + iR * iR);
    const pCv = dm.c_v_w_per_mps * (Math.abs(vL) + Math.abs(vR)) / 2;
    return { p: (pMech + pCu + pCv) / dm.eta_inverter, iPhase: Math.max(iL, iR) };
  }

  // ---------- hotel loads per rail ----------
  const L = (id, k) => (loads[id] ? loads[id][k] || 0 : 0);
  function hotel() {
    const R = {};
    const busUp = st.bmsOn && st.swapT <= 0;
    const jetOn = busUp && st.jetPowered;
    const booting = st.jetBoot > 0;
    // 5 V USB from the Jetson's 5 V: lidar and camera on their own ports (wiring U04/U05), the rest on the hub port
    let p5 = 0, p5hub = 0;
    if (jetOn) {
      for (const l of P.loads) {
        if (l.rail !== 'v5_usb') continue;
        let p = l.typ_w;
        if (l.id === 'lidar' && st.lidarStart > 0) p = l.peak_w;               // start-up current
        if (params.auxMode === 'event' && (l.id === 'relay_siren' || l.id === 'relay_lamp')) {
          const on = l.id === 'relay_siren' ? st.sirenT > 0 : st.lampT > 0;
          p = on ? l.peak_w : l.idle_w;
        }
        p5 += p;
        if (l.id !== 'lidar' && l.id !== 'cam') p5hub += p;
      }
    }
    const pJet = jetOn ? (booting ? L('jet', 'idle_w') : L('jet', 'typ_w')) : 0;
    const p12j = jetOn ? pJet + p5 / conv.jet_usb.eff : 0;
    const pPololuIn = jetOn ? p12j / conv.pololu.eff + conv.pololu.p_quiescent_w : 0;
    const coilOn = busUp && !st.mushroom && !st.extStop;
    const pCoil = coilOn ? L('cont_coil', 'typ_w') : 0;
    const pLm24In = busUp ? pCoil / conv.lm24.eff + conv.lm24.p_quiescent_w : 0;
    let pAux = 0;
    if (busUp) {
      if (params.auxMode === 'event') pAux = (st.sirenT > 0 ? L('siren', 'peak_w') : L('siren', 'idle_w')) + (st.lampT > 0 ? L('lamp', 'peak_w') : L('lamp', 'idle_w'));
      else pAux = L('siren', 'typ_w') + L('lamp', 'typ_w');
    }
    const pLm12In = busUp ? pAux / conv.lm12.eff + conv.lm12.p_quiescent_w : 0;
    R.p5 = p5; R.p5hub = p5hub; R.pJet = pJet; R.p12j = p12j; R.pPololuIn = pPololuIn; R.pCoil = pCoil; R.pLm24In = pLm24In; R.pAux = pAux; R.pLm12In = pLm12In;
    R.busHotel = pPololuIn + pLm24In + pLm12In;
    R.coilOn = coilOn; R.jetOn = jetOn; R.busUp = busUp;
    return R;
  }

  // Pack + series resistance solve: P = V·I, V = OCV − I·R  ->  I = (OCV − √(OCV² − 4RP)) / 2R
  function solve(pTot) {
    const R = rInt() + rPackSide, ocv = st.vOcv;
    if (pTot <= 0) return { i: 0, collapse: false };
    const disc = ocv * ocv - 4 * R * pTot;
    if (disc < 0) return { i: ocv / (2 * R), collapse: true };
    return { i: (ocv - Math.sqrt(disc)) / (2 * R), collapse: false };
  }

  // Compute every electrical quantity from the current state and drive inputs (no time advance).
  let lastIn = { v: 0, w: 0, a: 0, pitch: 0, crr: 0.015, mass: dm.mass.total_kg, track: 0.6 };
  function settle(inp) {
    if (inp) lastIn = inp;
    const I = lastIn;
    st.vOcv = ocvPack(st.soc);
    const h = hotel();
    const was = st.contactor;
    st.contactor = h.coilOn;                                   // coil energised -> contacts closed
    // EFeru power latch: losing 36 V switches the board off; it needs its power button afterwards
    if (was && !st.contactor && st.boardOn && params.latch) { st.boardOn = false; event('board_off', { cause: 'estop' }); }
    const motorPowered = h.busUp && st.contactor && st.boardOn;
    const d = motorPowered ? drivePower(I.v, I.w, I.a, I.pitch, I.crr, I.mass, I.track) : { p: 0, iPhase: 0 };
    st.pDrive = d.p; st.iPhase = d.iPhase;
    st.pMot = motorPowered ? L('hbmb_idle', 'typ_w') + d.p : 0;
    st.pHotel = h.busHotel + (motorPowered ? L('hbmb_idle', 'typ_w') : 0);
    st.pTot = h.busHotel + st.pMot;
    const s = h.busUp ? solve(st.pTot) : { i: 0, collapse: false };
    st.collapse = s.collapse;
    st.iPack = s.i;
    st.vTerm = st.vOcv - s.i * rInt();
    st.vBus = h.busUp ? st.vOcv - s.i * (rInt() + rPackSide) : 0;
    st.iMot = st.vBus > 1 ? st.pMot / st.vBus : 0;
    st.vBoard = motorPowered ? st.vBus - st.iMot * rMotSide : 0;
    const vb = Math.max(st.vBus, 1);
    st.rails = {
      bus36: st.vBus, mot36: st.contactor && h.busUp ? st.vBus - st.iMot * rMotSide : 0,
      v12_jet: h.jetOn ? 12 : 0, v24_coil: h.busUp ? (st.vBus >= (conv.lm24.vin_range || [26])[0] ? 24 : Math.max(0, st.vBus - 2)) : 0,
      v12_aux: h.busUp ? 12 : 0, v5_usb: h.jetOn ? 5 : 0,
      p5: h.p5, p5hub: h.p5hub, p12j: h.p12j, pJet: h.pJet, pCoil: h.pCoil, pAux: h.pAux,
      iPololuIn: h.pPololuIn / vb, iPololuOut: h.p12j / 12, iLm24In: h.pLm24In / vb, iLm24Out: h.pCoil / 24,
      iLm12In: h.pLm12In / vb, iLm12Out: h.pAux / 12, iUsb: h.p5hub / 5, iUsbAll: h.p5 / 5
    };
    const m = st.margins, rr = st.rails;
    // idc: one motor's DC current, taken as half the board current (the model has no left/right split; in a turn
    // one side carries more, estimate)
    const cur = { mcb: st.iPack, cont: st.iMot, idc: st.iMot / 2, phase: st.iPhase, fuse_jet: rr.iPololuIn, pololu: rr.iPololuOut, fuse_lm24: rr.iLm24In, fuse_lm12: rr.iLm12In, usb: rr.iUsb };
    for (const r of RATINGS) { m[r.id] = r.rating ? cur[r.id] / r.rating : 0; if (m[r.id] > st.marginPeak[r.id]) st.marginPeak[r.id] = m[r.id]; }
    st.cur = cur;
    st.jetsonOk = h.jetOn && st.jetBoot <= 0;
  }

  function event(type, data) { st.events.push({ t_s: +st.t.toFixed(2), type, ...(data || {}) }); if (st.events.length > 200) st.events.shift(); }

  // Speed cap (policy + sag limit). Re-evaluated at 2 Hz by the caller; deterministic.
  function updateCap() {
    const restV = ocvPack(st.soc);
    // policy level with hysteresis
    let lvl = st.capLevel;
    for (let i = EST.cap_policy.length - 1; i >= 0; i--) { if (restV < EST.cap_policy[i].below_v && lvl < i) { lvl = i; break; } }
    while (lvl >= 0 && restV > EST.cap_policy[lvl].release_v) lvl--;
    st.capLevel = lvl;
    let cap = lvl >= 0 ? EST.cap_policy[lvl].cap_mps : Infinity, why = lvl >= 0 ? EST.cap_policy[lvl].why : '';
    // sag limit: highest v (0,1 m/s steps) whose current on the design slope keeps V_term above the floor
    const vFloor = bat.v_bms_cutoff_approx + EST.v_floor_margin_v;
    const R = rInt() + rPackSide, ocv = st.vOcv;
    const pMax = ocv > vFloor ? vFloor * (ocv - vFloor) / R : 0;
    const slope = Math.atan(EST.cap_design_slope_pct / 100) * 180 / Math.PI;
    const I = lastIn;
    let sag = Infinity;
    const pAt = (v) => st.pHotel + drivePower(v, 0, 0, slope, I.crr, I.mass, I.track).p;
    if (pAt(2.5) > pMax) { sag = 0; for (let v = 0.1; v <= 2.5 + 1e-9; v += 0.1) { if (pAt(v) <= pMax) sag = v; else break; } sag = Math.round(sag * 10) / 10; }
    st.sagCap = sag;
    if (sag < cap) { cap = sag; why = 'Gerilim çökmesi sınırı (BMS kesimi ≈ ' + bat.v_bms_cutoff_approx + ' V + pay, tahmin)'; }
    if (!st.jetsonOk) { cap = 0; why = st.jetBoot > 0 ? 'Jetson açılıyor: komut yok, kart seri zaman aşımında durur' : 'Jetson kapalı: komut yok'; }
    if (!st.boardOn) { cap = 0; why = 'Hoverboard kartı kapalı (güç düğmesiyle açılmalı)'; }
    if (!st.bmsOn || st.swapT > 0) { cap = 0; why = st.swapT > 0 ? 'Paket değişiyor' : 'BMS kesti: robotta güç yok'; }
    st.vcap = cap; st.capWhy = why;
  }

  // Advance the model by dt seconds. inp: { v, w, a, pitch, crr, mass, track, still, coreEstop }
  function step(dt, inp) {
    st.t += dt;
    // timers
    if (st.lampT > 0) st.lampT = Math.max(0, st.lampT - dt);
    if (st.sirenT > 0) st.sirenT = Math.max(0, st.sirenT - dt);
    if (st.lidarStart > 0) st.lidarStart = Math.max(0, st.lidarStart - dt);
    if (st.jetBoot > 0) { st.jetBoot = Math.max(0, st.jetBoot - dt); if (st.jetBoot === 0 && st.jetPowered) event('jetson_ready'); }
    // after a swap the team turns the board on with its power button (HAZIRLIK.md)
    if (st.swapT > 0) { st.swapT = Math.max(0, st.swapT - dt); if (st.swapT === 0) { st.boardOn = true; powerUp('swap'); } }
    // external stop (another module called robot.setEstop) is mirrored as an open e-stop loop
    st.extStop = !!inp.coreEstop && !st.mushroom;
    settle(inp);
    // BMS under-voltage
    if (st.bmsOn && st.swapT <= 0) {
      if (st.vTerm < bat.v_bms_cutoff_approx || st.collapse) st.bmsLowT += dt; else st.bmsLowT = 0;
      if (st.bmsLowT >= EST.bms_trip_delay_s) {
        st.bmsOn = false; st.bmsOffT = 0; st.bmsTrips++; st.bmsLowT = 0;
        event('bms_trip', { v: +st.vTerm.toFixed(2) });
        powerDown('bms');
        settle();
      }
    } else if (!st.bmsOn) {
      st.bmsOffT += dt;
      if (st.bmsOffT >= EST.bms_recover_delay_s && ocvPack(st.soc) > bat.v_bms_cutoff_approx + EST.bms_recover_margin_v) { st.bmsOn = true; powerUp('bms'); }
    }
    // EFeru BAT_DEAD: board powers itself off below 33,7 V while standing still
    if (st.boardOn && st.vBoard > 0) {
      const k = Math.min(1, dt / EST.board_dead_filter_s);
      st.vBoardF = st.vBoardF == null ? st.vBoard : st.vBoardF + (st.vBoard - st.vBoardF) * k;
      if (inp.still && st.vBoardF < fw.BAT_DEAD * cells) st.boardLowT += dt; else st.boardLowT = 0;
      if (st.boardLowT >= EST.board_dead_delay_s) { st.boardOn = false; st.boardOffs++; st.boardLowT = 0; event('board_off', { cause: 'bat_dead', v: +st.vBoardF.toFixed(2) }); }
    } else { st.vBoardF = null; st.boardLowT = 0; }
    // integrate charge and energy
    const i = st.iPack;
    st.soc = Math.max(0, st.soc - i * dt / 3600 / st.ahEff);
    st.ahUsed += i * dt / 3600;
    st.wh += st.vTerm * i * dt / 3600;
    if (st.bmsOn && st.swapT <= 0 && st.vTerm < st.minV) st.minV = st.vTerm;
    if (i > st.maxI) st.maxI = i;
    const k2 = Math.min(1, dt / 120);
    st.pEma = st.pEma == null ? st.pTot : st.pEma + (st.pTot - st.pEma) * k2;
    // cap at 2 Hz
    st.capT -= dt;
    if (st.capT <= 0) { st.capT = 0.5; updateCap(); }
  }

  function powerDown(cause) {
    if (st.jetPowered) { st.jetPowered = false; st.brownouts++; event('jetson_off', { cause }); st.lastBrownout = { cause, v: +st.vTerm.toFixed(2), t: st.t }; }
    if (st.boardOn) { st.boardOn = false; event('board_off', { cause }); }
    st.jetBoot = 0;
  }
  function powerUp(cause) {
    st.jetPowered = true; st.jetBoot = EST.jetson_boot_s; st.lidarStart = EST.lidar_start_s;
    event('power_up', { cause });
    settle(); updateCap();
  }

  // ---------- operator actions ----------
  const api = {
    st, params, packs, RATINGS, EST, derate, rPackSide, rMotSide, wiringOk, cells, socDead,
    reset, step, settle, updateCap, drivePower, ocvPack, packById,
    // usable energy (Wh) from soc down to BAT_DEAD, rest-voltage integral × derated capacity
    whRemaining() { return st.soc <= socDead ? 0 : st.ahEff * cells * (cum(st.soc) - cum(socDead)); },
    whUsable(pack) { const pk = packById(pack) || packs[0]; return pk.capacity_ah * derate * cells * (cum(1) - cum(socDead)); },
    // a new start charge also restarts the Wh/Ah meters (they count from the start state)
    setSoc(s) { st.soc = clamp(+s, 0, 1); st.soc0 = st.soc; st.wh = 0; st.ahUsed = 0; settle(); updateCap(); },
    setPack(id) { const pk = packById(id); if (!pk) return false; st.pack = pk.id; st.ah = pk.capacity_ah; st.ahEff = pk.capacity_ah * derate; settle(); updateCap(); return true; },
    // Swap to the other pack, fully charged. The bus is dead for swap_off_s, so the Jetson reboots.
    swapPack(toId) {
      const other = packById(toId) || packs.find((p) => p.id !== st.pack) || packs[0];
      st.pack = other.id; st.ah = other.capacity_ah; st.ahEff = other.capacity_ah * derate; st.soc = 1;
      st.swapT = EST.swap_off_s; st.bmsOn = true; st.bmsLowT = 0;
      powerDown('swap'); event('pack_swap', { pack: other.id });
      settle(); updateCap();
      return other.id;
    },
    pressEstop() { if (!st.mushroom) { st.mushroom = true; event('estop_press'); } settle(); updateCap(); },
    releaseEstop() { if (st.mushroom) { st.mushroom = false; event('estop_release'); } settle(); updateCap(); },
    powerButton() {
      if (!st.bmsOn || st.swapT > 0) return false;
      if (!st.contactor) return false;          // no 36 V at the board while the e-stop loop is open
      if (!st.boardOn) { st.boardOn = true; st.boardLowT = 0; event('board_on'); }
      settle(); updateCap(); return true;
    },
    arrival() { st.lampT = EST.arrival_lamp_max_s; st.sirenT = EST.arrival_siren_s; },
    signalOff() { st.lampT = 0; st.sirenT = 0; },
    setR(k) { if (bat.r_internal_ohm[k] != null) params.rKey = k; settle(); updateCap(); },
    // runtime estimate (h): remaining usable energy / average power
    runtimeH(pAvg) { const p = pAvg || st.pEma || st.pTot; return p > 0.5 ? api.whRemaining() / p : Infinity; }
  };
  reset(packs[0] && packs[0].id, 1);
  return api;
}
