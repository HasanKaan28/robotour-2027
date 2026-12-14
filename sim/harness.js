// sim/harness.js: wiring harness, catalogue and electrical model (sim/CONTRACT.md §4.2).
//
// Data (read-only, never moved): models/wiring.json, models/catalog.json, models/power.json,
// models/parts_extra.json (+ the five extra GLBs it lists: din35, tblk, fuseh, gland, tiemount).
//
// What it does
//   1. 3D cables in ctx.robot.group: tubes sized by gauge/jacket, coloured by function, plugs at
//      the connector anchors, cable ties, sag between supports; re-routed when parts move
//      (debounced 'layout'/'base'). Hover shows a tooltip, click pins it (analytic picking).
//   2. "Katalog" panel (left column): every catalog.json row, search, category, specs, price,
//      links, hazırlık notes, totals in KM, "3D'de göster" draws a box around mounted parts.
//   3. Electrical model (tick:post, before race): pack SoC and sagging voltage from the drive
//      power, converter and USB loads, protection margins, e-stop -> contactor -> motor power,
//      EFeru power latch and BAT_DEAD, BMS cut-off with Jetson brown-out, low-battery speed cap
//      (robot.setSpeedCap, visible to autonomy as robot.limits().vmax and power().vcap_mps).
//      "Elektrik" panel (right column) with live numbers and a runtime estimate.
//
// URL flags (location.hash): paket=4.4|5.2 (start pack), soc=0..1 (start state of charge),
//   kablo=0|1 (cables hidden/shown), direnc=yeni|yasli (pack internal resistance 0,30 / 0,50 Ω).
//
// Events: emits 'harness:power' (power() snapshot, every 25 ticks = 2 Hz sim time),
//   'harness:brownout' { device: 'jetson', t, v, cause: 'bms'|'swap' },
//   'harness:fault' { kind: 'board_off'|'bms_trip', t, cause, v } (module event, informational).
//   Listens to 'estop', 'drive', 'layout', 'base', 'frame', 'report', 'autonomy:arrived',
//   'race:event' (round_start -> the team turns the board on; load_done/unload_done -> lamp off).
//
// RNG: none needed (the model is deterministic; stream 10 is reserved for this module).
// Determinism: tick handlers use only clock dt and robot state; DOM work happens in 'frame'.

import { createPowerModel, EST } from './harness/power-model.js';
import { createWiring3D, CLASSES } from './harness/cables.js';
import { buildCatalogPanel, catalogTotals, fmtKM } from './harness/catalog-panel.js';

// surface kinds (course surfaceAt) in Turkish for the drive-resistance line
const SURF_TR = {
  sett: 'küp taş (parke)', asphalt: 'asfalt', paving_stones: 'beton kilit taşı', compacted: 'sıkıştırılmış mıcır', fine_gravel: 'ince çakıl',
  gravel: 'çakıl', dirt: 'toprak', ground: 'orman toprağı', grass: 'çim', concrete: 'beton', paved: 'kaplamalı', metal: 'metal', wood: 'ahşap', steps: 'merdiven'
};
const CSS = `
.m-harness-tip { position: absolute; z-index: 6; max-width: min(300px, calc(100% - 20px)); background: rgba(255, 253, 247, .97); border: 1px solid var(--line); border-radius: 10px; padding: 7px 10px; font-size: .74rem; line-height: 1.4; box-shadow: var(--shadow); pointer-events: none; }
.m-harness-tip.pin { pointer-events: auto; }
.m-harness-tip b { font-weight: 700; }
.m-harness-tip .m-harness-x { float: right; margin: -3px -4px 0 6px; min-height: 26px; padding: 2px 9px; }
.m-harness-tip p { margin: 3px 0 0; }
.m-harness-sw { display: inline-block; width: 12px; height: 12px; border-radius: 3px; vertical-align: -2px; margin-right: 5px; border: 1px solid rgba(0,0,0,.25); }
.m-harness-leg { display: grid; grid-template-columns: 1fr; gap: 2px; font-size: .74rem; margin: 4px 0; }
.m-harness-it { border-bottom: 1px solid var(--line); padding: 3px 0; font-size: .78rem; }
.m-harness-it summary { cursor: pointer; display: flex; flex-wrap: wrap; gap: 2px 8px; align-items: baseline; min-height: 30px; padding: 3px 0; }
.m-harness-nm { flex: 1 1 100%; font-weight: 600; }
.m-harness-pr { font-family: var(--font-mono); font-size: .74rem; }
.m-harness-lv { font-size: .64rem; padding: 0 6px; border-radius: 999px; border: 1px solid var(--line); }
.m-harness-lv-datasheet { background: var(--sage-wash); }
.m-harness-lv-distributor { background: var(--blue-wash); }
.m-harness-lv-estimate { background: var(--warn-wash); }
.m-harness-ib dl { display: grid; grid-template-columns: auto 1fr; gap: 1px 8px; margin: 4px 0; font-size: .74rem; }
.m-harness-ib dt { color: var(--ink-soft); }
.m-harness-ib dd { margin: 0; overflow-wrap: anywhere; }
.m-harness-ib p { margin: 4px 0; font-size: .76rem; overflow-wrap: anywhere; }
.m-harness-mini { min-height: 30px; padding: 2px 9px; font-size: .74rem; }
.m-harness-tot { margin: 6px 0; }
.m-harness-flt { margin-top: 8px; }
.m-harness-ft { font-size: .76rem; margin-top: 6px; }
.m-harness-ft ul { padding-left: 18px; margin: 4px 0; }
.m-harness-bad { color: #a63a2c; font-style: normal; }
.m-harness-tbl { width: 100%; border-collapse: collapse; font-size: .74rem; margin: 4px 0; }
.m-harness-tbl td, .m-harness-tbl th { padding: 2px 4px; border-bottom: 1px solid var(--line); text-align: left; }
.m-harness-tbl td.n { font-family: var(--font-mono); text-align: right; white-space: nowrap; }
.m-harness-mbar { height: 6px; border-radius: 999px; background: var(--line); overflow: hidden; min-width: 50px; }
.m-harness-mbar i { display: block; height: 100%; background: var(--sage); }
.m-harness-mbar i.warn { background: var(--honey); }
.m-harness-mbar i.bad { background: #a63a2c; }
.m-harness-btns { display: flex; flex-wrap: wrap; gap: 6px; margin: 6px 0; }
.m-harness-cl { display: flex; flex-wrap: wrap; gap: 4px; }
@media (max-width: 900px) { .m-harness-mini, .m-harness-tip .m-harness-x { min-height: 38px; } .m-harness-it summary { min-height: 38px; } }
`;

const SEV_CLS = { 'yüksek': 'bad', 'orta': 'warn', 'düşük': '' };

export async function init(ctx) {
  const { THREE, ui, robot } = ctx;
  const i18n = ctx.i18n || null;
  const en = () => !!(i18n && i18n.isEn());
  const trEn = (tr, enTxt) => (en() ? enTxt : tr);
  const esc = (s) => ui.esc(s == null ? '' : String(s));
  const fmt = ui.fmt;
  const surfTxt = (k) => (en() && i18n.COURSE_SURF_EN[k]) || SURF_TR[k] || k;
  const classTxt = (c) => (en() && i18n.CABLE_CLASS_EN[c.id]) || c.name;
  const ratTxt = (rr) => (en() && i18n.RATING_NAME_EN[rr.id]) || rr.name;
  const packTxt = (p) => (en() && i18n.PACK_NAME_EN[p.id]) || p.name_tr;
  const capWhyTxt = (w) => (i18n ? i18n.capWhyText(w) : w);

  // ---------- data ----------
  const errors = [];
  const load = async (p) => { try { return await ctx.fetchJSON(p); } catch (e) { errors.push(p + ': ' + (e && e.message || e)); return null; } };
  const [W, CATD, PWR, PE] = await Promise.all([load('models/wiring.json'), load('models/catalog.json'), load('models/power.json'), load('models/parts_extra.json')]);

  if (!document.getElementById('sim-harness-css')) { const st = document.createElement('style'); st.id = 'sim-harness-css'; st.textContent = CSS; document.head.appendChild(st); }

  // ---------- extra GLBs (parts_extra.json): loaded here, the core only loads parts.json models ----------
  const extra = await loadExtras(ctx, PE);

  // ---------- electrical model ----------
  const M = PWR && W ? createPowerModel(PWR, W) : null;
  const flags = ctx.flags;
  if (M) {
    M.reset(flags.get('paket') || saved('pack') || M.packs[0].id, flags.has('soc') ? clamp(parseFloat(flags.get('soc')), 0, 1) : 1);
    const r = flags.get('direnc') || saved('r');
    if (r === 'yasli' || r === 'aged') M.setR('aged');
  }
  const run = { soc0: M ? M.st.soc : null, pack0: M ? M.st.pack : null, estopPresses: 0, lastBrown: 0, lastBoardOffs: 0, lastBms: 0, ticks: 0, ownEstop: false, pendingPowerOn: false };
  // the user's start choice (flag #soc/#paket or the Elektrik panel); resetRun() starts every race run from it
  const user = { soc: M ? M.st.soc : 1, pack: M ? M.st.pack : null };
  /**
   * Full electrical reset before a race run (CONTRACT 4.2 v1.2): BMS, board latch, Jetson boot, pack swap, e-stop
   * loop, counters and the Wh meter, so the same seed gives the same run whatever ran before. o.soc / o.pack: the
   * scenario's values; null = the user's choice. Returns { pack, soc }.
   */
  function resetRun(o) {
    if (!M) return null;
    o = o || {};
    const pack = o.pack || user.pack, soc = o.soc !== null && o.soc !== undefined && isFinite(+o.soc) ? clamp(+o.soc, 0, 1) : user.soc;
    M.reset(pack, soc);
    Object.assign(run, { soc0: M.st.soc, pack0: M.st.pack, estopPresses: 0, lastBrown: 0, lastBoardOffs: 0, lastBms: 0, ownEstop: false, pendingPowerOn: false });
    robot.setSpeedCap(M.st.vcap);
    if (typeof robot.setPowerCut === 'function') robot.setPowerCut(false);
    if (robot.state().estop) robot.setEstop(false);
    updatePanel(true);
    return { pack: M.st.pack, soc: +M.st.soc.toFixed(3) };
  }

  function saved(k) { const s = ctx.store.get('harness-v1', null); return s && s[k] != null ? s[k] : null; }
  function save(patch) { const s = ctx.store.get('harness-v1', {}) || {}; ctx.store.set('harness-v1', { ...s, ...patch }); }

  // ---------- 3D wiring ----------
  const H3 = W ? createWiring3D(ctx, W, extra) : null;
  let visible = true;
  if (flags.has('kablo')) visible = flags.get('kablo') !== '0';
  else if (saved('cables') != null) visible = !!saved('cables');
  if (H3) { H3.rebuild(); H3.group.visible = visible; }
  const anchors0 = H3 ? H3.anchorCheck() : null;

  // rebuild on layout/base changes, debounced to ≤ 10 Hz in 'frame'
  let dirty3d = false, last3d = 0;
  ctx.on('layout', () => { dirty3d = true; });
  ctx.on('base', () => { dirty3d = true; });

  // ---------- tick: electrical model, then speed cap for the next tick ----------
  const fallbackMass = PWR ? PWR.drive_model.mass.total_kg : 28.6;
  const defaultCrr = PWR ? PWR.drive_model.crr['asfalt'] : 0.015;
  const inp = { v: 0, w: 0, a: 0, pitch: 0, crr: defaultCrr, mass: fallbackMass, track: 0.6, still: true, coreEstop: false };
  let crrKind = null;

  ctx.on('tick:post', (ev) => {
    if (!M) return;
    const s = robot.state(), P = robot.pose(), sf = ctx.world.surfaceAt(P.x, P.y), stt = robot.statics(), lim = robot.limits();
    inp.v = s.v; inp.w = s.w; inp.a = s.a; inp.pitch = s.pitch || 0;
    inp.crr = sf && isFinite(sf.crr) ? sf.crr : defaultCrr; crrKind = sf && isFinite(sf.crr) ? (sf.kind || '?') : null;
    inp.mass = stt && isFinite(stt.M) ? stt.M : fallbackMass; inp.track = lim.track_m || 0.6;
    inp.still = Math.abs(s.v) < EST.board_still_mps && Math.abs(s.w) < 0.05;
    // someone else (race remote stop, referee) cut the motor power: the e-stop loop is open
    inp.coreEstop = s.estop && !run.ownEstop;
    M.params.auxMode = ctx.mods.autonomy ? 'event' : 'avg';
    M.step(ev.dt, inp);
    if (run.pendingPowerOn && M.st.contactor) { if (M.powerButton()) run.pendingPowerOn = false; }
    // mushroom pressed in this module -> contactor open -> core e-stop (motors coast)
    if (M.st.mushroom && !s.estop) { run.ownEstop = true; robot.setEstop(true); }
    else if (!M.st.mushroom && run.ownEstop) { run.ownEstop = false; if (s.estop) robot.setEstop(false); }
    robot.setSpeedCap(M.st.vcap);
    // board off (power latch, BAT_DEAD), BMS cut-off or pack swap: no motor power, the robot coasts without an e-stop event
    if (typeof robot.setPowerCut === 'function') robot.setPowerCut(!(M.st.bmsOn && M.st.swapT <= 0 && M.st.boardOn));
    // module events
    if (M.st.brownouts > run.lastBrown) { run.lastBrown = M.st.brownouts; const b = M.st.lastBrownout || {}; ctx.emit('harness:brownout', { device: 'jetson', t: ctx.clock.t, v: b.v, cause: b.cause }); }
    if (M.st.boardOffs > run.lastBoardOffs) { run.lastBoardOffs = M.st.boardOffs; ctx.emit('harness:fault', { kind: 'board_off', t: ctx.clock.t, cause: 'bat_dead', v: +(M.st.vBoardF || 0).toFixed(2) }); }
    if (M.st.bmsTrips > run.lastBms) { run.lastBms = M.st.bmsTrips; ctx.emit('harness:fault', { kind: 'bms_trip', t: ctx.clock.t, cause: 'bms', v: M.st.lastBrownout ? M.st.lastBrownout.v : +M.st.vTerm.toFixed(2) }); }
    if (++run.ticks % 25 === 0) ctx.emit('harness:power', power());
  });

  ctx.on('drive', (e) => {
    // leaving drive mode clears the core e-stop without an event: reset the operator state too
    if (!e.on && M) { M.releaseEstop(); run.ownEstop = false; M.st.extStop = false; M.settle(); M.powerButton(); }
  });
  ctx.on('estop', (e) => { if (e.on) run.estopPresses++; });
  ctx.on('autonomy:arrived', () => { if (M) M.arrival(); });
  ctx.on('race:event', (e) => {
    if (!M || !e) return;
    if (e.type === 'round_start') run.pendingPowerOn = true;
    if (e.type === 'load_done' || e.type === 'unload_done' || e.type === 'attempt_end') M.signalOff();
  });

  // ---------- power() snapshot (contract §4.2) ----------
  function power() {
    if (!M) return { est: true, error: 'power.json yok' };
    const s = M.st;
    return {
      soc: +s.soc.toFixed(4), v_pack: +s.vTerm.toFixed(2), v_ocv: +s.vOcv.toFixed(2), v_bus: +s.vBus.toFixed(2), v_board: +s.vBoard.toFixed(2),
      i_pack: +s.iPack.toFixed(3), i_motor: +s.iMot.toFixed(3), p_w: +s.pTot.toFixed(2), p_hotel_w: +s.pHotel.toFixed(2), p_drive_w: +s.pDrive.toFixed(2),
      wh_used: +s.wh.toFixed(3), wh_left: +M.whRemaining().toFixed(2), pack: s.pack,
      vcap_mps: isFinite(s.vcap) ? s.vcap : null, vcap_reason: s.capWhy || null,
      jetson_ok: !!s.jetsonOk, jetson_boot_s: +s.jetBoot.toFixed(1), board_on: s.boardOn, contactor: s.contactor, estop_pressed: s.mushroom, external_stop: s.extStop,
      bms_on: s.bmsOn, swapping: s.swapT > 0, motor_power: s.bmsOn && s.swapT <= 0 && s.contactor && s.boardOn,
      runtime_h: isFinite(M.runtimeH()) ? +M.runtimeH().toFixed(2) : null, est: true
    };
  }

  // ---------- UI: toolbar ----------
  const bCab = ui.addButton(trEn('Kablolar', 'Cables'), () => setVisible(!visible), { id: 'bKablo', title: trEn('Kablo demetini göster / gizle', 'Show / hide wiring harness') });
  const bStop = ui.addButton(trEn('Acil stop', 'E-stop'), () => toggleEstop(), { id: 'bAcilStop', cls: 'dng', title: trEn('Sanal mantar düğme: kontaktör bobinini keser, motor gücü gider', 'Virtual mushroom E-stop: drops contactor coil, cuts motor power') });
  function syncButtons() {
    bCab.setAttribute('aria-pressed', String(visible));
    if (M) { bStop.setAttribute('aria-pressed', String(M.st.mushroom)); bStop.textContent = M.st.mushroom ? trEn('Acil stop: BASILI', 'E-stop: PRESSED') : trEn('Acil stop', 'E-stop'); }
  }
  function setVisible(on) { visible = !!on; if (H3) H3.group.visible = visible; if (!visible) { hideTip(true); if (H3) H3.setHover(null); } save({ cables: visible }); syncButtons(); ctx.markDirty(); updatePanel(true); }
  function toggleEstop() {
    if (!M) return;
    if (M.st.mushroom) { M.releaseEstop(); ui.hint(trEn('Mantar çevrilip bırakıldı: kontaktör çekti. Hoverboard kartı kapalı: Elektrik panelinden “Kartı aç”.', 'E-stop twisted & released: contactor closed. Hoverboard board off: click "Power on board" in Electrical panel.'), 6000); }
    else { M.pressEstop(); if (!robot.state().estop) { run.ownEstop = true; robot.setEstop(true); } ui.hint(trEn('Acil stop basıldı: kontaktör düştü, motorlar serbest yuvarlanır.', 'E-stop pressed: contactor opened, motors coast freely.'), 5000); }
    syncButtons(); updatePanel(true);
  }

  // ---------- UI: Elektrik panel ----------
  const pb = ui.addPanel({ id: 'harness-el', title: trEn('Elektrik ve kablolar', 'Electrical & cables'), col: 'right' });
  const $ = (id) => pb.querySelector('#' + id);
  let selectedCableId = null;

  function dayHtml() {
    if (!PWR || !PWR.day) return '';
    const d = PWR.day, rt = d.runtime_h || {};
    const swTxt = (d.sim_on_real_profile.swaps || []).map((s) => en() ? ('at ' + s.at + ' before ' + s.before.replace(/^Tur /, 'Round ')) : (s.before + ' öncesi ' + s.at)).join(', ');
    if (en()) {
      return '<p class="note">Our electrical model on the Istrobotics 2026 day profile (another team\'s robot): total ≈ ' + fmt(d.sim_on_real_profile.total_wh, 0) + ' Wh; one pack is not enough, pack swap ' +
        esc(swTxt) + '.</p>' +
        '<p class="note">Design round (60 min, 1.2 m/s): ≈ ' + fmt(d.design_round.energy_wh, 1) + ' Wh. Hotel load only: main pack ≈ ' + fmt(rt.hotel_only_typ && rt.hotel_only_typ.bat, 1) + ' h, spare ≈ ' + fmt(rt.hotel_only_typ && rt.hotel_only_typ.spare, 1) + ' h (estimate).</p>' +
        '<p class="note">' + esc(i18n.DAY_PLAN_EN) + '</p>';
    }
    return '<p class="note">Istrobotics 2026 gün profili (başka takımın robotu) üzerinde bizim modelimiz: toplam ≈ ' + fmt(d.sim_on_real_profile.total_wh, 0) + ' Wh; tek paket yetmez, ' +
      esc(swTxt) + ' paket değişimi.</p>' +
      '<p class="note">Tasarım turu (60 dk, 1,2 m/s): ≈ ' + fmt(d.design_round.energy_wh, 1) + ' Wh. Yalnız otel yükü: ana paket ≈ ' + fmt(rt.hotel_only_typ && rt.hotel_only_typ.bat, 1) + ' sa, yedek ≈ ' + fmt(rt.hotel_only_typ && rt.hotel_only_typ.spare, 1) + ' sa (tahmin).</p>' +
      (d.plan_tr ? '<p class="note">' + esc(d.plan_tr) + '</p>' : '');
  }

  function renderElectricalPanel() {
    const packOpts = M ? M.packs.map((p) => '<option value="' + esc(p.id) + '">' + esc(packTxt(p)) + ' (' + fmt(p.capacity_ah, 1) + ' Ah)</option>').join('') : '';
    const sevEn = { yüksek: 'high', orta: 'medium', düşük: 'low' };
    const flagsHtml = PWR ? PWR.flags.map((f) => {
      const sv = en() ? (sevEn[f.sev] || f.sev) : f.sev;
      const ft = (en() && i18n.POWER_FLAG_EN[f.item]) || f.text_tr;
      return '<p class="note ' + (SEV_CLS[f.sev] || '') + '"><b>' + esc(sv) + ':</b> ' + esc(ft) + '</p>';
    }).join('') : '';
    pb.innerHTML =
      (errors.length ? '<p class="note m-harness-bad">' + trEn('Veri yüklenemedi: ', 'Failed to load data: ') + esc(errors.join('; ')) + '</p>' : '') +
      '<p class="note">' + trEn('Model: power.json (çoğu değer <b>tahmin</b>); sürüş gücü, otel yükü, paket iç direnci ve kablo dirençleri her adımda hesaplanır.', 'Model: power.json (most values are <b>estimates</b>); drive power, hotel load, pack internal resistance, and harness drops are updated every tick.') + '</p>' +
      '<div class="stats" id="mHarnessStats" aria-live="off"></div>' +
      '<div class="m-harness-btns">' +
      '<button type="button" class="tb" id="mHarnessPwr">' + trEn('Kartı aç (güç düğmesi)', 'Power on board') + '</button>' +
      '<button type="button" class="tb" id="mHarnessSwap">' + trEn('Paketi değiştir', 'Swap pack') + '</button>' +
      '</div>' +
      '<div class="form two">' +
      '<label>' + trEn('Paket', 'Pack') + '<select id="mHarnessPack" aria-label="' + trEn('Batarya paketi', 'Battery pack') + '">' + packOpts + '</select></label>' +
      '<label>' + trEn('Doluluk (%)', 'State of charge (%)') + '<input type="number" id="mHarnessSoc" min="0" max="100" step="1" aria-label="' + trEn('Doluluk yüzdesi', 'SoC percent') + '"></label>' +
      '<label>' + trEn('İç direnç (tahmin)', 'Internal R (est.)') + '<select id="mHarnessR" aria-label="' + trEn('Paket iç direnci', 'Pack internal resistance') + '"><option value="new">' + trEn('Yeni', 'New') + ' ' + (PWR ? fmt(PWR.battery.r_internal_ohm.new, 2) : '') + ' Ω</option><option value="aged">' + trEn('Yaşlı', 'Aged') + ' ' + (PWR ? fmt(PWR.battery.r_internal_ohm.aged, 2) : '') + ' Ω</option></select></label>' +
      '<label class="chk2"><input type="checkbox" id="mHarnessCab"> ' + trEn('Kabloları göster', 'Show cables') + '</label>' +
      '</div>' +
      '<h3>' + trEn('Çeviriciler ve USB', 'Converters & USB') + '</h3><table class="m-harness-tbl" id="mHarnessConv"></table>' +
      '<h3>' + trEn('Koruma payları (canlı / tepe)', 'Protection margins (live / peak)') + '</h3><table class="m-harness-tbl" id="mHarnessProt"></table>' +
      '<details class="m-harness-ft"><summary>' + trEn('Tasarım bayrakları (power.json)', 'Design flags (power.json)') + '</summary>' + flagsHtml + '</details>' +
      '<details class="m-harness-ft"><summary>' + trEn('Gün planı ve süre (power.json)', 'Day plan & runtime (power.json)') + '</summary>' + dayHtml() + '</details>' +
      '<h3>' + trEn('Kablolar', 'Cables') + '</h3><div class="m-harness-leg">' + CLASSES.map((c) => '<span><i class="m-harness-sw" style="background:' + c.col + '"></i>' + esc(classTxt(c)) + '</span>').join('') + '</div>' +
      '<p class="note">' + trEn('Sahnede bir kablonun üstüne gelin (dokunmatikte dokunun): işlevi, kesiti, sigortası ve boyu görünür. Kablo çapları AWG tablosundan; kılıf ve demet çapı tahmin. Konumlar varsayılan yerleşimden türetildi, parça taşınınca güzergâh uçlarla birlikte esner.', 'Hover (or tap) a cable in the 3D view to inspect function, gauge, fuse, and length. Copper diameters follow AWG tables; jackets/bundles are estimates. Endpoints follow mounted parts as they move.') + '</p>' +
      '<div id="mHarnessSel" aria-live="polite"></div>' +
      '<details class="m-harness-ft"><summary>' + trEn('Kablo listesi', 'Cable list') + ' (' + (W ? W.cables.length : 0) + ')</summary><div class="m-harness-cl" id="mHarnessCl"></div></details>' +
      '<p class="note" id="mHarnessUnm"></p>';
    if (H3) $('mHarnessCl').innerHTML = H3.cables.map((k) => '<button type="button" class="tb m-harness-mini" data-cable="' + esc(k.id) + '" title="' + esc((en() && i18n.CABLE_FN_EN[k.id]) || k.c.function_tr) + '"><i class="m-harness-sw" style="background:' + (CLASSES.find((c) => c.id === k.cls) || {}).col + '"></i>' + esc(k.id) + '</button>').join('');
    if (M) { $('mHarnessPack').value = M.st.pack; $('mHarnessR').value = M.params.rKey; }
    if (selectedCableId && H3 && H3.info(selectedCableId)) $('mHarnessSel').innerHTML = '<div class="stat w2">' + cableHtml(selectedCableId, true) + '</div>';
  }

  renderElectricalPanel();
  pb.addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    if (b.dataset.cable) { selectCable(b.dataset.cable, true); return; }
    if (b.id === 'mHarnessPwr') {
      if (!M) return;
      const ok = M.powerButton();
      ui.hint(ok ? trEn('Hoverboard kartı açıldı.', 'Hoverboard board turned on.') : M.st.contactor ? trEn('Kart açılamadı (güç yok).', 'Could not turn on board (no power).') : trEn('Önce acil stopu bırakın: kontaktör açıkken kartta 36 V yok.', 'Release E-stop first: no 36 V to board while contactor is open.'), 4000);
      updatePanel(true);
    } else if (b.id === 'mHarnessSwap') {
      if (!M) return;
      const id = M.swapPack();
      $('mHarnessPack').value = id;
      ui.hint(trEn('Paket değişti (' + id + '): Jetson yeniden açılıyor (≈ ' + EST.jetson_boot_s + ' s, tahmin).', 'Pack swapped (' + id + '): Jetson rebooting (≈ ' + EST.jetson_boot_s + ' s, estimate).'), 5000);
      updatePanel(true);
    }
  });
  pb.addEventListener('change', (e) => {
    const t = e.target;
    if (t.id === 'mHarnessPack') { if (M && M.setPack(t.value)) { save({ pack: t.value }); user.pack = M.st.pack; } updatePanel(true); }
    else if (t.id === 'mHarnessSoc') { if (M) { M.setSoc(clamp(parseFloat(t.value) / 100, 0, 1)); user.soc = M.st.soc; } updatePanel(true); }
    else if (t.id === 'mHarnessR') { if (M) { M.setR(t.value); save({ r: t.value }); } updatePanel(true); }
    else if (t.id === 'mHarnessCab') setVisible(t.checked);
  });

  const RAT_NAME = M ? Object.fromEntries(M.RATINGS.map((r) => [r.id, r])) : {};
  let uiPeak = {};          // max margin since the last UI refresh (so short peaks are visible)
  ctx.on('tick:post', () => { if (!M) return; for (const k in M.st.margins) if (!(uiPeak[k] >= M.st.margins[k])) uiPeak[k] = M.st.margins[k]; });

  function stat(label, val, cls, w2) { return '<div class="stat' + (w2 ? ' w2' : '') + (cls ? ' ' + cls : '') + '"><b>' + label + '</b><span>' + val + '</span></div>'; }
  function hm(h) { if (!isFinite(h)) return '-'; const m = Math.round(h * 60); return Math.floor(m / 60) + (en() ? ' h ' : ' sa ') + (m % 60) + (en() ? ' min' : ' dk'); }

  let lastUi = -1e9;
  function updatePanel(force) {
    syncButtons();
    if (!M) return;
    const s = M.st, fw = PWR.battery.firmware, cells = M.cells;
    const restV = s.vOcv, lvl = restV < fw.BAT_LVL1 * cells ? 'bad' : restV < fw.BAT_LVL2 * cells ? 'warn' : 'ok';
    const rt = M.runtimeH(), design = PWR.day && PWR.day.design_round ? PWR.day.design_round.energy_wh : null;
    const stopTxt = s.mushroom ? trEn('BASILI (mantar)', 'PRESSED (mushroom)') : s.extStop ? trEn('AÇIK (dış durdurma)', 'OPEN (external stop)') : trEn('kapalı devre', 'closed loop');
    const crrText = crrKind ? (trEn('zemin: ', 'surface: ') + surfTxt(crrKind)) : trEn('varsayılan (asfalt, power.json)', 'default (asphalt, power.json)');
    $('mHarnessStats').innerHTML =
      stat(trEn('Doluluk', 'State of charge'), (en() ? fmt(s.soc * 100, 0) + '%' : '%' + fmt(s.soc * 100, 0)) + '<div class="bar"><i style="width:' + clamp(s.soc * 100, 0, 100).toFixed(1) + '%"></i></div>', lvl, true) +
      stat(trEn('Paket uç / dinlenme', 'Terminal / resting V'), fmt(s.vTerm, 1) + ' / ' + fmt(s.vOcv, 1) + ' V', lvl) +
      stat(trEn('Akım / güç', 'Current / power'), fmt(s.iPack, 2) + ' A / ' + fmt(s.pTot, 0) + ' W') +
      stat(trEn('Sabit yük (bilgisayar, sensör) / sürüş', 'Hotel load (compute, sensors) / drive'), fmt(s.pHotel, 1) + ' / ' + fmt(s.pDrive, 1) + ' W') +
      stat(trEn('Kullanılan', 'Energy used'), fmt(s.wh, 1) + ' Wh') +
      stat(trEn('Kalan (kart kapanma gerilimine)', 'Remaining (to board cutoff)'), '≈ ' + fmt(M.whRemaining(), 0) + ' Wh') +
      stat(trEn('Süre tahmini', 'Runtime est.'), hm(rt) + (design ? ' · ≈ ' + fmt(M.whRemaining() / design, 1) + trEn(' tam tur (60 dk)', ' full rounds (60 min)') : ''), isFinite(rt) && rt < 1 ? 'warn' : '', true) +
      stat(trEn('Hız sınırı', 'Speed cap'), isFinite(s.vcap) ? fmt(s.vcap, 1) + ' m/s' : trEn('yok', 'none'), isFinite(s.vcap) ? (s.vcap <= 0 ? 'bad' : 'warn') : 'ok') +
      stat(trEn('Acil stop döngüsü', 'E-stop loop'), stopTxt, s.mushroom || s.extStop ? 'bad' : 'ok') +
      stat(trEn('Kontaktör / kart', 'Contactor / board'), (s.contactor ? trEn('kapalı', 'closed') : trEn('açık', 'open')) + ' / ' + (s.boardOn ? trEn('açık', 'ON') : trEn('KAPALI', 'OFF')), s.contactor && s.boardOn ? 'ok' : 'bad') +
      stat('Jetson', !s.bmsOn ? trEn('güç yok (BMS)', 'no power (BMS)') : s.swapT > 0 ? trEn('paket değişiyor', 'swapping pack') : s.jetBoot > 0 ? trEn('açılıyor ', 'booting ') + fmt(s.jetBoot, 0) + ' s' : trEn('çalışıyor', 'running'), s.jetsonOk ? 'ok' : 'bad') +
      stat(trEn('Kart gerilimi / min', 'Board V / min V'), fmt(s.vBoard, 1) + ' / ' + (isFinite(s.minV) ? fmt(s.minV, 1) : '-') + ' V', '', false) +
      (isFinite(s.vcap) && s.capWhy ? stat(trEn('Sınır nedeni', 'Cap reason'), esc(capWhyTxt(s.capWhy)), '', true) : '') +
      stat(trEn('Zemin direnci', 'Rolling resistance'), 'Crr ' + fmt(inp.crr, 3) + ' · ' + esc(crrText) + trEn(' · kütle ', ' · mass ') + fmt(inp.mass, 1) + ' kg', '', true);
    const r = s.rails, C = PWR.converters.reduce((o, c) => (o[c.id] = c, o), {});
    const row = (n, a, max, extra) => '<tr><td>' + n + '</td><td class="n">' + fmt(a, 2) + ' A</td><td class="n">' + (max ? '/ ' + fmt(max, 1) + ' A' : '') + '</td><td>' + (extra || '') + '</td></tr>';
    $('mHarnessConv').innerHTML = '<tr><th>' + trEn('Çevirici', 'Converter') + '</th><th>' + trEn('çıkış', 'out') + '</th><th>' + trEn('sınır', 'limit') + '</th><th>' + trEn('giriş', 'in') + '</th></tr>' +
      row('Pololu 12 V (Jetson)', r.iPololuOut, C.pololu.i_out_max_a, fmt(r.iPololuIn, 2) + ' A') +
      row(trEn('LM2596 24 V (bobin)', 'LM2596 24 V (coil)'), r.iLm24Out, C.lm24.i_out_max_a, fmt(r.iLm24In, 2) + ' A' + (s.vBus > 0 && s.vBus < C.lm24.vin_range[0] ? ' <b class="m-harness-bad">' + trEn('giriş < ', 'in < ') + C.lm24.vin_range[0] + ' V</b>' : '')) +
      row(trEn('LM2596 12 V (siren, lamba)', 'LM2596 12 V (siren, lamp)'), r.iLm12Out, C.lm12.i_out_max_a, fmt(r.iLm12In, 2) + ' A') +
      row(trEn('USB 5 V, hub portu (lidar ve kamera ayrı portlarda)', 'USB 5 V hub port (lidar & cam on own ports)'), r.iUsb, RAT_NAME.usb ? RAT_NAME.usb.rating : 0.9, fmt(r.p5hub || 0, 1) + trEn(' W (USB toplam ', ' W (USB total ') + fmt(r.p5, 1) + ' W)') +
      row(trEn('Motor kolu (kontaktör sonrası)', 'Motor feed (post-contactor)'), s.iMot, null, trEn('faz ', 'phase ') + fmt(s.iPhase, 1) + ' A');
    $('mHarnessProt').innerHTML = M.RATINGS.map((rr) => {
      const now = uiPeak[rr.id] != null ? uiPeak[rr.id] : s.margins[rr.id], pk = s.marginPeak[rr.id];
      const cls = pk >= 1 ? 'bad' : pk >= 0.8 ? 'warn' : '';
      const pct = (v) => (en() ? fmt(v * 100, 0) + '%' : '%' + fmt(v * 100, 0));
      return '<tr><td>' + esc(ratTxt(rr)) + ' <small>(' + fmt(rr.rating, 1) + ' A)</small></td><td class="n">' + pct(now) + '</td><td class="n">' + pct(pk) + '</td><td><div class="m-harness-mbar"><i class="' + cls + '" style="width:' + clamp(pk * 100, 2, 100).toFixed(0) + '%"></i></div></td></tr>';
    }).join('');
    $('mHarnessCab').checked = visible;
    if (document.activeElement !== $('mHarnessSoc')) $('mHarnessSoc').value = Math.round(s.soc * 100);
    $('mHarnessPwr').disabled = s.boardOn || !s.contactor;
    $('mHarnessUnm').textContent = H3 && H3.unmatched.length ? trEn('Yerleşimde bulunamayan parçalar (kabloları gizli): ', 'Parts missing from layout (cables hidden): ') + H3.unmatched.join(', ') : '';
    // live warnings (only conditions that are true now; the design flags stay in the panel)
    ui.setWarn('harness-estop', 'bad', s.mushroom ? trEn('Acil stop basılı: kontaktör açık, motor gücü yok', 'E-stop pressed: contactor open, no motor power') : s.extStop ? trEn('Dış durdurma: kontaktör açık, motor gücü yok', 'External stop: contactor open, no motor power') : null);
    ui.setWarn('harness-board', 'bad', !s.boardOn && s.contactor && s.bmsOn && s.swapT <= 0 ? trEn('Hoverboard kartı kapalı: Elektrik panelinden “Kartı aç”', 'Hoverboard board off: click "Power on board" in Electrical') : null);
    ui.setWarn('harness-bms', 'bad', !s.bmsOn ? trEn('BMS kesti (paket gerilimi < ' + PWR.battery.v_bms_cutoff_approx + ' V, tahmin): robotta güç yok', 'BMS cut off (pack voltage < ' + PWR.battery.v_bms_cutoff_approx + ' V, estimate): no power') : null);
    ui.setWarn('harness-jet', 'warn', s.bmsOn && s.jetBoot > 0 ? trEn('Jetson açılıyor (' + fmt(s.jetBoot, 0) + ' s, tahmin)', 'Jetson booting (' + fmt(s.jetBoot, 0) + ' s, estimate)') : null);
    ui.setWarn('harness-batt', lvl === 'ok' ? 'ok' : lvl, lvl === 'ok' ? null : trEn('Batarya ' + fmt(restV, 1) + ' V: ', 'Battery ' + fmt(restV, 1) + ' V: ') + (lvl === 'bad' ? trEn('EFeru hızlı bip (LVL1), turdan sonra paket değiştir', 'EFeru fast beep (LVL1), swap pack after round') : trEn('EFeru hafif bip (LVL2)', 'EFeru slow beep (LVL2)')));
    ui.setWarn('harness-cap', 'warn', isFinite(s.vcap) && s.vcap > 0 ? trEn('Batarya hız sınırı ' + fmt(s.vcap, 1) + ' m/s (tahmin)', 'Battery speed cap ' + fmt(s.vcap, 1) + ' m/s (estimate)') : null);
    for (const rr of M.RATINGS) {
      const v = uiPeak[rr.id] || 0;
      ui.setWarn('harness-m-' + rr.id, v >= 1 ? 'bad' : 'warn', v >= 0.8 ? ratTxt(rr) + trEn(': akım %' + fmt(v * 100, 0) + ' (sınır ', ': current ' + fmt(v * 100, 0) + '% (limit ') + fmt(rr.rating, 1) + ' A)' : null);
    }
    uiPeak = {};
    if (ctx.isDriving()) {
      const socStr = en() ? fmt(s.soc * 100, 0) + '%' : '%' + fmt(s.soc * 100, 0);
      ui.setHud('harness', esc(trEn('Batarya ', 'Battery ') + socStr + ' · ' + fmt(s.vTerm, 1) + ' V · ' + fmt(s.iPack, 1) + ' A' + (isFinite(s.vcap) ? trEn(' · sınır ', ' · cap ') + fmt(s.vcap, 1) + ' m/s' : '') + (!s.contactor ? trEn(' · ACİL STOP', ' · E-STOP') : !s.boardOn ? trEn(' · kart kapalı', ' · board off') : '')));
    } else ui.setHud('harness', null);
  }

  // ---------- UI: Katalog panel ----------
  const kb = ui.addPanel({ id: 'harness-cat', title: trEn('Katalog', 'Catalog'), col: 'left' });
  let catalogUi = null;
  if (CATD) {
    catalogUi = buildCatalogPanel(ctx, kb, CATD, {
      cablesFor: (it) => cablesForItem(it),
      showItem: (it) => showItem(it),
      showCable: (id) => selectCable(id, true)
    });
  } else kb.innerHTML = '<p class="note m-harness-bad">' + trEn('catalog.json yüklenemedi.', 'Could not load catalog.json.') + '</p>';

  function cablesForItem(it) {
    if (!W) return [];
    const ids = new Set(it.wiring || []);
    if (it.bom_no) for (const c of W.cables) if (c.bom_no === it.bom_no) ids.add(c.id);
    return [...ids].filter((id) => W.cables.some((c) => c.id === id));
  }
  // Oriented boxes (robot frame) of everything an item covers; shown for 8 s.
  let boxTimer = 0;
  function showItem(it) {
    const out = [], ids = new Set(it.part_ids || []);
    const sv = new THREE.Vector3(), q = new THREE.Quaternion(), p0 = new THREE.Vector3();
    for (const p of robot.parts()) {
      if (!ids.has(p.k)) continue;
      const m = robot.partMatrix(p.id); if (!m) continue;
      m.decompose(p0, q, sv); out.push(new THREE.Matrix4().compose(p0, q, sv.set(p.w, p.l, p.h)));
    }
    if (H3) for (const k of ids) out.push(...H3.fixedBoxes(k));
    const b = robot.base();
    if (b && b.params && b.geom) {
      const bp = b.params, g = b.geom;
      if (ids.has('hbBody') && b.surfaces && b.surfaces.hb) { const s = b.surfaces.hb; out.push(boxM([(s.min[0] + s.max[0]) / 2, (s.min[1] + s.max[1]) / 2, (s.min[2] + s.max[2]) / 2], [s.max[0] - s.min[0], s.max[1] - s.min[1], s.max[2] - s.min[2]])); }
      if (ids.has('hbWheel')) for (const sg of [-1, 1]) out.push(boxM([sg * bp.track / 2, 0, g.r], [bp.wheelW, bp.wheelD, bp.wheelD]));
      if (ids.has('caster')) out.push(boxM([0, (g.pivotY + g.contactY) / 2, g.casterTop / 2], [bp.casterW + 20, bp.casterD + Math.abs(g.pivotY - g.contactY), g.casterTop]));
    }
    if (H3) H3.setBoxes(out);
    clearTimeout(boxTimer); boxTimer = setTimeout(() => { if (H3) H3.setBoxes([]); }, 8000);
    if (out.length) ui.hint(((en() && i18n.CAT_ITEM_EN[it.id] && i18n.CAT_ITEM_EN[it.id][0]) || it.name_tr || '') + ': ' + out.length + trEn(' parça işaretlendi', ' part(s) highlighted'), 4000);
    return { n: out.length };
  }
  function boxM(c, s) { return new THREE.Matrix4().compose(new THREE.Vector3(c[0], c[1], c[2]), new THREE.Quaternion(), new THREE.Vector3(s[0], s[1], s[2])); }

  // ---------- cable info ----------
  const catByBom = new Map(); if (CATD) for (const it of CATD.items) { if (it.bom_no) catByBom.set(it.bom_no, it); for (const id of it.wiring || []) catByBom.set('w:' + id, it); }
  const conName = (cid) => (i18n ? i18n.connectorName(cid, W) : (() => { const c = W && W.connectors.find((x) => x.id === cid); return c ? c.name_tr + ' (' + cid.split('.')[0] + ')' : cid; })());
  function liveCurrent(k) {
    if (!M) return null;
    const s = M.st, r = s.rails, c = k.c, f = c.from, t = c.to;
    if (k.cls === 'phase') return s.iPhase;
    if (k.cls === 'mot' || /^cont\./.test(t) || /^hbmb\.bat/.test(t)) return s.iMot;
    if (/^(bat|xt60_bat|mcb)\./.test(f)) return s.iPack;
    if (/^pololu\./.test(t)) return r.iPololuIn; if (/^pololu\./.test(f)) return r.iPololuOut;
    if (/^lm24\./.test(t)) return r.iLm24In; if (/^lm24\./.test(f)) return r.iLm24Out;
    if (/^lm12\./.test(t)) return r.iLm12In;
    if (/^jet\.usb/.test(t)) return /^hub\./.test(f) ? r.iUsb : null;   // U04/U05: own ports, not modelled live
    return null;
  }
  function cableHtml(id, full) {
    const k = H3 && H3.info(id); if (!k) return '';
    const c = k.c, cl = CLASSES.find((x) => x.id === k.cls) || {};
    const pr = c.protection || {}, live = liveCurrent(k);
    const it = catByBom.get('w:' + id) || (c.bom_no ? catByBom.get(c.bom_no) : null);
    const fn = (en() && i18n.CABLE_FN_EN[id]) || c.function_tr;
    const bas = (en() && i18n.CABLE_BASIS_EN[k.dia.basis]) || k.dia.basis;
    const prTxt = i18n ? i18n.cableProtText(pr) : (pr.type || pr.device || '-');
    const colTxt = (col) => (en() && i18n.COLOUR_EN[col]) || col;
    const itName = it ? ((en() && i18n.CAT_ITEM_EN[it.id] && i18n.CAT_ITEM_EN[it.id][0]) || it.name_tr) : '';
    let h = '<b><i class="m-harness-sw" style="background:' + cl.col + '"></i>' + esc(id) + '</b> · ' + esc(classTxt(cl)) +
      '<p>' + esc(fn) + '</p>' +
      '<p>' + trEn('Kesit:', 'Gauge:') + ' ' + esc(c.awg) + ' AWG (' + fmt(c.mm2, 3) + ' mm²), ' + trEn('çizilen dış çap ≈ ', 'drawn OD ≈ ') + fmt(k.dia.d, 1) + ' mm <small>(' + esc(bas) + ')</small></p>' +
      '<p>' + trEn('Koruma:', 'Protection:') + ' ' + esc(prTxt) + (pr.rating_a ? ' (' + fmt(pr.rating_a, 1) + ' A)' : '') + '</p>' +
      '<p>' + trEn('Boy:', 'Length:') + ' ' + fmt(c.length_mm, 0) + ' mm (' + trEn('güzergâh ', 'route ') + fmt(c.route_len_mm, 0) + ' mm × ' + fmt(1.1, 2) + ')' + (c.stock_len_mm ? trEn(', stok ', ', stock ') + fmt(c.stock_len_mm, 0) + ' mm' : '') + trEn(' · gidiş-dönüş ', ' · round-trip ') + fmt(c.r_loop_mohm, 1) + ' mΩ</p>' +
      '<p>' + trEn('Akım: tipik ', 'Current: typ ') + fmt(c.i_typ_a, 2) + trEn(' A, tepe ', ' A, peak ') + fmt(c.i_peak_a, 2) + ' A' + (live != null ? trEn(' · şimdi ≈ ', ' · now ≈ ') + fmt(live, 2) + trEn(' A (model)', ' A (model)') : '') + '</p>';
    if (full) {
      h += '<p>' + trEn('Uçlar:', 'Endpoints:') + ' ' + esc(conName(c.from)) + ' → ' + esc(conName(c.to)) + '</p>' +
        '<p>' + trEn('İletkenler:', 'Conductors:') + ' ' + esc((c.conductors || []).map((d) => d.name + ' ' + colTxt(d.colour)).join('; ')) + '</p>' +
        (c.connectors ? '<p>' + trEn('Konnektör:', 'Connectors:') + ' ' + esc(c.connectors.from) + ' / ' + esc(c.connectors.to) + '</p>' : '') +
        ((c.glands || []).length ? '<p>' + trEn('Rakor:', 'Glands:') + ' ' + esc(c.glands.join(', ')) + '</p>' : '') +
        (c.notes ? '<p class="note">' + esc(c.notes) + '</p>' : '') +
        (it ? '<p>' + trEn('Katalog:', 'Catalog:') + ' ' + esc(itName) + (c.bom_no ? ' (BOM #' + esc(c.bom_no) + ')' : '') + '</p>' : '') +
        (!k.visible ? '<p class="m-harness-bad">' + trEn('Çizilmedi: ', 'Hidden: ') + esc(k.why) + '</p>' : '');
    }
    return h;
  }
  function selectCable(id, fromPanel) {
    if (!H3 || !H3.info(id)) return;
    selectedCableId = id;
    if (!visible) setVisible(true);
    H3.setSelected(id);
    $('mHarnessSel').innerHTML = '<div class="stat w2">' + cableHtml(id, true) + '</div>';
    if (fromPanel) ui.hint(id + trEn(' sahnede mavi işaretlendi', ' highlighted blue in 3D view'), 3000);
  }

  // ---------- hover / click picking (analytic, no Raycaster intersection) ----------
  const cvs = ctx.renderer.domElement, vpEl = cvs.parentElement;
  const tip = document.createElement('div'); tip.className = 'm-harness-tip'; tip.hidden = true; tip.setAttribute('role', 'status'); vpEl.appendChild(tip);
  let ptr = null, ptrDirty = false, pinned = null, down = null;
  const rc = new THREE.Raycaster();
  cvs.addEventListener('pointermove', (e) => { if (e.pointerType === 'mouse') { ptr = { x: e.clientX, y: e.clientY }; ptrDirty = true; } });
  cvs.addEventListener('pointerleave', () => { ptr = null; ptrDirty = true; });
  cvs.addEventListener('pointerdown', (e) => { down = { x: e.clientX, y: e.clientY, id: e.pointerId, t: performance.now(), type: e.pointerType }; });
  window.addEventListener('pointerup', (e) => {
    if (!down || e.pointerId !== down.id) return;
    const d = down; down = null;
    if (e.target !== cvs || Math.hypot(e.clientX - d.x, e.clientY - d.y) > 6 || performance.now() - d.t > 800) return;
    const hit = pickAt(e.clientX, e.clientY, d.type === 'mouse' ? 6 : 14);
    if (hit) { pinned = hit.id; selectCable(hit.id); showTip(hit.id, e.clientX, e.clientY, true); }
    else if (pinned) hideTip(true);
  });
  tip.addEventListener('click', (e) => { if (e.target.closest('.m-harness-x')) hideTip(true); });
  window.addEventListener('keydown', (e) => { if (e.key === 'Escape' && pinned) hideTip(true); });
  function pickAt(cx, cy, px) {
    if (!H3 || !visible) return null;
    const r = cvs.getBoundingClientRect(); if (!r.width) return null;
    const ndc = new THREE.Vector2(((cx - r.left) / r.width) * 2 - 1, -((cy - r.top) / r.height) * 2 + 1);
    rc.setFromCamera(ndc, ctx.camera);
    const k = 2 * Math.tan(ctx.camera.fov * Math.PI / 360) / r.height * px;
    return H3.pick(rc.ray, (t) => t * k);
  }
  function showTip(id, cx, cy, pin) {
    const r = vpEl.getBoundingClientRect();
    tip.innerHTML = (pin ? '<button type="button" class="tb m-harness-x" aria-label="Kapat">×</button>' : '') + cableHtml(id, pin);
    tip.classList.toggle('pin', !!pin); tip.hidden = false;
    const w = tip.offsetWidth, h = tip.offsetHeight;
    let x = cx - r.left + 14, y = cy - r.top + 14;
    if (x + w > r.width - 6) x = Math.max(6, cx - r.left - w - 14);
    if (y + h > r.height - 6) y = Math.max(6, r.height - h - 6);
    tip.style.left = x + 'px'; tip.style.top = y + 'px';
  }
  function hideTip(unpin) { if (unpin) { pinned = null; if (H3) H3.setSelected(null); } if (!pinned) tip.hidden = true; }

  // ---------- frame: debounced rebuild, hover, DOM refresh ----------
  ctx.on('frame', () => {
    const now = performance.now();
    if (dirty3d && H3 && now - last3d > 100) { dirty3d = false; last3d = now; H3.rebuild(); }
    if (ptrDirty && H3) {
      ptrDirty = false;
      const hit = ptr && !down ? pickAt(ptr.x, ptr.y, 6) : null;
      H3.setHover(hit ? hit.id : null);
      if (hit && !pinned) showTip(hit.id, ptr.x, ptr.y, false); else if (!pinned) tip.hidden = true;
      cvs.style.cursor = hit ? 'help' : '';
    }
    if (now - lastUi > 250) { lastUi = now; updatePanel(); }
  });
  ctx.on('report', () => updatePanel(true));
  ctx.on('ready', () => updatePanel(true));
  ctx.on('lang', () => {
    bCab.textContent = trEn('Kablolar', 'Cables');
    bCab.title = trEn('Kablo demetini göster / gizle', 'Show / hide wiring harness');
    bStop.title = trEn('Sanal mantar düğme: kontaktör bobinini keser, motor gücü gider', 'Virtual mushroom E-stop: drops contactor coil, cuts motor power');
    if (ui.setPanelTitle) {
      ui.setPanelTitle('harness-el', trEn('Elektrik ve kablolar', 'Electrical & cables'));
      ui.setPanelTitle('harness-cat', trEn('Katalog', 'Catalog'));
    }
    renderElectricalPanel();
    updatePanel(true);
    if (catalogUi && catalogUi.render) catalogUi.render();
    if (pinned) tip.innerHTML = '<button type="button" class="tb m-harness-x" aria-label="' + trEn('Kapat', 'Close') + '">×</button>' + cableHtml(pinned, true);
  });
  updatePanel(true);

  // ---------- report ----------
  function report() {
    const s = M && M.st;
    const anchors = H3 ? H3.anchorCheck() : null;
    return {
      ok: !errors.length && !!M && !!H3,
      errors, est: true, basis: 'power.json / wiring.json modeli; çoğu değer tahmin (level=estimate)',
      pack_start: run.pack0, pack: s ? s.pack : null, soc_start: run.soc0, soc_end: s ? +s.soc.toFixed(4) : null,
      wh_used: s ? +s.wh.toFixed(3) : null, ah_used: s ? +s.ahUsed.toFixed(4) : null, wh_left: M ? +M.whRemaining().toFixed(2) : null,
      min_v: s && isFinite(s.minV) ? +s.minV.toFixed(2) : null, max_i_a: s ? +s.maxI.toFixed(2) : null,
      brownouts: s ? s.brownouts : 0, bms_trips: s ? s.bmsTrips : 0, board_offs: s ? s.boardOffs : 0, estop_events: run.estopPresses,
      speed_cap_mps: s && isFinite(s.vcap) ? s.vcap : null, cap_reason: s ? s.capWhy || null : null,
      margins_peak: s ? Object.fromEntries(Object.entries(s.marginPeak).map(([k, v]) => [k, +v.toFixed(3)])) : null,
      power: power(), model_events: s ? s.events.slice(-50) : [],
      cable_count: W ? W.cables.length : 0, cables_drawn: H3 ? H3.cables.filter((k) => k.visible).length : 0,
      unmatched_instances: H3 ? H3.unmatched : [], ambiguous_instances: H3 ? H3.ambiguous : [],
      anchors, anchors_at_load: anchors0, render: H3 ? H3.stats : null, cables_visible: visible,
      extra_glb: extra.status, catalog: catalogUi ? { items: CATD.items.length, totals_match_site: catalogUi.totals.ok } : null
    };
  }

  // ---------- public API (contract §4.2) ----------
  const api = {
    power,
    setPack: (id) => { const ok = M ? M.setPack(id) : false; updatePanel(true); return ok; },
    setSoc: (soc) => { if (M) M.setSoc(soc); updatePanel(true); },
    /** Full electrical reset to the user's start choice (or o.soc / o.pack); race calls it before every run. */
    resetRun: (o) => resetRun(o),
    swapPack: (id) => { const r = M ? M.swapPack(id) : null; updatePanel(true); return r; },
    powerButton: () => { const r = M ? M.powerButton() : false; updatePanel(true); return r; },
    estop: { press: () => { if (M && !M.st.mushroom) toggleEstop(); }, release: () => { if (M && M.st.mushroom) toggleEstop(); }, get pressed() { return !!(M && M.st.mushroom); } },
    cables: { get visible() { return visible; }, setVisible, list: () => (H3 ? H3.cables.map((k) => ({ id: k.id, cls: k.cls, visible: k.visible, function_tr: k.c.function_tr, awg: k.c.awg, length_mm: k.c.length_mm, d_mm: k.dia.d })) : []), select: (id) => selectCable(id), points: (id) => { const k = H3 && H3.info(id); return k && k.pts ? k.pts.map((q) => q.slice()) : null; }, route: (id) => { const k = H3 && H3.info(id); return k ? { id: k.id, visible: k.visible, why: k.why || null, ends: k.anchors ? k.anchors.map((a) => a.slice()) : null, points: k.pts ? k.pts.length : 0 } : null; }, rebuild: () => (H3 ? H3.rebuild() : null), anchor: (cid) => (H3 ? H3.anchor(cid, true) : null) },
    catalog: CATD, wiring: W, powerData: PWR,
    model: M,
    report
  };
  return api;
}

// ---------- self-test (#modtest): data oracles and the e-stop chain; restores state ----------
export async function selfTest(ctx) {
  const H = ctx.mods.harness; if (!H || !H.model) return { ok: false, error: 'harness yüklenmedi' };
  const M = H.model, P = H.powerData, R = {};
  // 1. drive formula reproduces power.json drive_model.check_rows (board idle added back)
  let worst = 0;
  for (const r of P.drive_model.check_rows) {
    const th = Math.atan(r.slope_pct / 100) * 180 / Math.PI;
    const p = M.drivePower(r.v_mps, 0, 0, th, P.drive_model.crr[r.surface], P.drive_model.mass.total_kg, 0.6).p + P.drive_model.p_board_idle_w;
    worst = Math.max(worst, Math.abs(p - r.p_batt_w) / r.p_batt_w);
  }
  R.check_rows_max_rel_err = +worst.toFixed(4);
  // 2. usable energy per pack vs power.json
  R.usable_wh = M.packs.map((p) => ({ pack: p.id, model: +M.whUsable(p.id).toFixed(1), data: p.usable_wh_derated }));
  const usableOk = R.usable_wh.every((u) => Math.abs(u.model - u.data) / u.data < 0.02);
  // 3. hotel load and e-stop chain on a throw-away copy of the state
  const snap = structuredClone(M.st), auxMode = M.params.auxMode;
  M.params.auxMode = 'avg';
  M.settle({ v: 0, w: 0, a: 0, pitch: 0, crr: 0.015, mass: 28.6, track: 0.6 });
  R.hotel_w = +M.st.pTot.toFixed(2); R.hotel_w_data = P.hotel_summary.typ.total_hotel_w;
  M.pressEstop(); const e1 = { contactor: M.st.contactor, board: M.st.boardOn };
  M.releaseEstop(); const e2 = { contactor: M.st.contactor, board: M.st.boardOn, vcap: M.st.vcap };
  const pb = M.powerButton(); const e3 = { board: M.st.boardOn, vcap: M.st.vcap };
  R.estop_chain = { pressed: e1, released: e2, power_button: pb, after: e3 };
  const estopOk = !e1.contactor && !e1.board && e2.contactor && !e2.board && e2.vcap === 0 && pb && e3.board && e3.vcap !== 0;
  Object.assign(M.st, snap);
  M.params.auxMode = auxMode; M.settle();
  // 4. connector anchors at the default layout match wiring.json
  H.cables.rebuild();
  const rep = H.report();
  R.anchors = rep.anchors; R.cables_drawn = rep.cables_drawn; R.cable_count = rep.cable_count; R.render = rep.render; R.extra_glb = rep.extra_glb;
  R.catalog_totals_match_site = catalogTotals(H.catalog).ok;
  // 5. no drawn cable (built polyline, after sag and smoothing) runs through a 20x20 chassis profile:
  // analytic boxes from the profile meshes' bounding boxes, no raycast (CONTRACT 2). Default layout only.
  R.cable_profile_hits = cableProfileHits(ctx);
  // 6. no drawn cable runs through a part body (wiring.json layout instances, axis-aligned boxes shrunk by 1 mm),
  // except the parts it ends at (its connectors and its conductors' connectors) and its glands. Default layout only.
  R.cable_part_hits = cablePartHits(ctx, H.wiring);
  const profOk = !rep.anchors.base_default || (R.cable_profile_hits.length === 0 && R.cable_part_hits.length === 0);
  R.ok = worst < 0.02 && usableOk && Math.abs(R.hotel_w - R.hotel_w_data) < 0.2 && estopOk && profOk &&
    (!rep.anchors.checked || rep.anchors.max_err_mm < 1.5) && R.cables_drawn === R.cable_count - rep.unmatched_instances.length && R.catalog_totals_match_site &&
    rep.render.calls <= 40 && rep.render.tris <= 60000;
  return R;
}

// Cables whose drawn centreline lies inside a chassis profile (ExtrudeGeometry members of robot.baseGroup) for
// more than 2 mm. Boxes are the members' bounding boxes in the robot frame; points are the built tube polylines.
function cableProfileHits(ctx) {
  const THREE = ctx.THREE, rg = ctx.robot.group, H = ctx.mods.harness, out = [];
  if (!rg || !ctx.robot.baseGroup || !H || !H.cables) return out;
  rg.updateWorldMatrix(true, true);
  const inv = new THREE.Matrix4().copy(rg.matrixWorld).invert(), boxes = [];
  ctx.robot.baseGroup.traverse((o) => {
    if (!o.isMesh || !o.geometry || o.geometry.type !== 'ExtrudeGeometry') return;
    if (!o.geometry.boundingBox) o.geometry.computeBoundingBox();
    boxes.push(o.geometry.boundingBox.clone().applyMatrix4(new THREE.Matrix4().multiplyMatrices(inv, o.matrixWorld)));
  });
  const p = new THREE.Vector3();
  for (const c of H.cables.list()) {
    const P = H.cables.points ? H.cables.points(c.id) : null; if (!P) continue;
    let len = 0;
    for (let i = 1; i < P.length; i++) {
      p.set((P[i][0] + P[i - 1][0]) / 2, (P[i][1] + P[i - 1][1]) / 2, (P[i][2] + P[i - 1][2]) / 2);
      if (boxes.some((b) => b.containsPoint(p))) len += Math.hypot(P[i][0] - P[i - 1][0], P[i][1] - P[i - 1][1], P[i][2] - P[i - 1][2]);
    }
    if (len > 2) out.push({ id: c.id, mm: Math.round(len) });
  }
  return out;
}

// Cables whose drawn centreline lies inside a part body for more than 2 mm. Boxes come from the wiring.json layout
// instances (centre_robot_mm, size_mm; only unrotated ones), shrunk by 1 mm; a cable's own end parts are skipped.
function cablePartHits(ctx, W) {
  const H = ctx.mods.harness, out = [];
  if (!W || !Array.isArray(W.instances) || !H || !H.cables || !H.cables.points) return out;
  const boxes = [];
  for (const i of W.instances) {
    if (i.placement !== 'layout' || !Array.isArray(i.centre_robot_mm) || !Array.isArray(i.size_mm)) continue;
    if (i.rot_deg && i.rot_deg.some((r) => Math.abs(r) > 1e-6)) continue;
    if (i.k === 'mast') continue;   // hollow tube: cables run inside the masts by design (wiring.json notes)
    // centre_robot_mm is the robot-frame position of the GLB box centre (wiring.json placement.layout)
    const c = i.centre_robot_mm, z = i.size_mm;
    boxes.push({ id: i.id, x0: c[0] - z[0] / 2 + 1, x1: c[0] + z[0] / 2 - 1, y0: c[1] - z[1] / 2 + 1, y1: c[1] + z[1] / 2 - 1, z0: c[2] - z[2] / 2 + 1, z1: c[2] + z[2] / 2 - 1 });
  }
  const inst = (cid) => String(cid || '').split('.')[0];
  for (const c of W.cables || []) {
    const P = H.cables.points(c.id); if (!P) continue;
    const skip = new Set([inst(c.from), inst(c.to), ...(c.glands || [])]);
    for (const k of c.conductors || []) { skip.add(inst(k.from)); skip.add(inst(k.to)); }
    const by = {};
    for (let i = 1; i < P.length; i++) {
      const x = (P[i][0] + P[i - 1][0]) / 2, y = (P[i][1] + P[i - 1][1]) / 2, zz = (P[i][2] + P[i - 1][2]) / 2;
      for (const b of boxes) if (!skip.has(b.id) && x > b.x0 && x < b.x1 && y > b.y0 && y < b.y1 && zz > b.z0 && zz < b.z1) by[b.id] = (by[b.id] || 0) + Math.hypot(P[i][0] - P[i - 1][0], P[i][1] - P[i - 1][1], P[i][2] - P[i - 1][2]);
    }
    for (const [id, mm] of Object.entries(by)) if (mm > 2) out.push({ id: c.id, part: id, mm: Math.round(mm) });
  }
  return out;
}

// ---------- helpers ----------
function clamp(v, a, b) { return isFinite(v) ? Math.max(a, Math.min(b, v)) : a; }

// Load parts_extra.json GLBs with the core's conversion (glTF metres, Y up -> mm, Z up) and
// split them into baked primitives for InstancedMesh. Missing files fall back to a box.
async function loadExtras(ctx, PE) {
  const THREE = ctx.THREE, kinds = new Map(), status = {};
  let Loader = null;
  try { Loader = (await import('three/addons/loaders/GLTFLoader.js')).GLTFLoader; } catch (e) { Loader = null; }
  const fb = new THREE.MeshStandardMaterial({ color: '#8a8f94', roughness: 0.6 });
  await Promise.all(((PE && PE.parts) || []).map(async (p) => {
    let prims = null;
    if (Loader && p.glb) {
      try {
        const r = await fetch(p.glb);
        if (!r.ok) throw new Error('HTTP ' + r.status);
        const g = await new Loader().parseAsync(await r.arrayBuffer(), '');
        const wrap = new THREE.Group(); wrap.rotation.x = Math.PI / 2; wrap.scale.setScalar(1000); wrap.add(g.scene); wrap.updateMatrixWorld(true);
        prims = []; const box = new THREE.Box3();
        g.scene.traverse((c) => {
          if (!c.isMesh) return;
          const geo = c.geometry.clone().applyMatrix4(c.matrixWorld); geo.computeBoundingSphere(); geo.computeBoundingBox(); box.union(geo.boundingBox);
          ctx.keep(geo); ctx.keep(c.material);
          prims.push({ geo, mat: c.material, tris: (geo.index ? geo.index.count : geo.attributes.position.count) / 3 });
        });
        const bb = p.glb_bbox_mm, err = bb ? Math.max(...[0, 1, 2].map((i) => Math.max(Math.abs(box.min.getComponent(i) - bb.min[i]), Math.abs(box.max.getComponent(i) - bb.max[i])))) : null;
        status[p.id] = { status: 'glb', bbox_err_mm: err != null ? +err.toFixed(2) : null };
      } catch (e) { prims = null; status[p.id] = { status: 'fallback', err: String(e && e.message || e) }; }
    } else status[p.id] = { status: 'fallback', err: Loader ? 'glb yok' : 'GLTFLoader yok' };
    if (!prims || !prims.length) {
      const geo = new THREE.BoxGeometry(p.w, p.l, p.h).translate(0, 0, p.h / 2); ctx.keep(geo);
      prims = [{ geo, mat: fb, tris: 12 }];
    }
    kinds.set(p.id, prims);
  }));
  return { kinds: new Set(kinds.keys()), prims: (k) => kinds.get(k) || [], status };
}
