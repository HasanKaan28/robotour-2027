// sim/course.js: Robotour 2026 course (Praha Stromovka, 19 Sep 2026) for sim3d.html.
//
// Contract: sim/CONTRACT.md §4.1 (module "course"). Data: sim/data/course2026.json, a copy of the
// workflow's course2026.json with the Istrobotics track points removed (licence unchecked).
// Optional: sim/data/realism.json (copied by the autonomy module) for the surface table and the
// wet/dry weather presets; a fallback copy of the surface table is built in (geo.js).
//
// Files:
//   sim/course.js         this module: life cycle, env, proxies, camera presets, UI, report, selfTest
//   sim/course/geo.js     pure queries (no THREE): frame, paths, areas, canopy, graph, trees, props
//   sim/course/visual.js  three.js meshes and procedural textures (built on first activate())
//   sim/course/qr.js      QR encoder for the printed 2026 QR boards (geo:lat,lon, EC level Q)
//
// What is real, derived or estimated (also shown in the panel):
//   real       paths and surfaces of the organisers' 2026 map, the start (Home) and all ten QR
//              points, OSM areas, benches, lamps, bins, buildings' footprints
//   derived    competition polygon (digitised, ±2 m), service area, trees along mapped tree rows
//   estimate   path widths (only steps carry a width tag), most trees (OSM maps very few), building
//              heights, furniture sizes, the service tent and the QR stands, pond depth
//              (report().trees gives the osm / derived / estimate counts)
//
// URL flags (location.hash):
//   parkur[=harita|takip|hakem]  activate the course without a run, robot at the start, camera preset
//   kamera=harita|takip|hakem    camera preset once the course is active and the robot placed
//   hava=gunesli|bulutlu|yagmur|alcak_gunes   surface friction (wet mu in rain); race owns the rest
//   kanopi=open|stromovka|avenue|dense        force the canopy class (extra tests)
//
// RNG: stream 8 (course scatter) for the tree placement, consumed once in init in a fixed order.
// Determinism: queries use no Math.random/Date/performance.now; the visuals may.

import { buildModel, HAVA_TO_PRESET, CANOPY, AREA_NAME, lcg } from './course/geo.js';
import { encode as qrEncode } from './course/qr.js';

const DATA_URL = 'sim/data/course2026.json';
const REALISM_URL = 'sim/data/realism.json';
const ATTRIBUTION = '<a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">© OpenStreetMap contributors (ODbL)</a>';

const SURF_TR = {
  sett: 'küp taş (parke)', asphalt: 'asfalt', paving_stones: 'beton kilit taşı', compacted: 'sıkıştırılmış mıcır (mlat)', fine_gravel: 'ince çakıl',
  gravel: 'çakıl', dirt: 'toprak', ground: 'orman toprağı', grass: 'çim', concrete: 'beton', paved: 'kaplamalı', metal: 'metal', wood: 'ahşap', water: 'su', steps: 'merdiven'
};
const KIND_TR = { footway: 'yaya yolu', path: 'patika', pedestrian: 'yaya alanı', bridleway: 'atlı yolu', service: 'servis yolu', residential: 'yerleşim yolu', steps: 'merdiven', tram: 'tramvay', rail: 'demiryolu' };
const CANOPY_TR = { open: 'açık gökyüzü', stromovka: 'park (seyrek ağaç)', avenue: 'ağaçlı yol', dense: 'sık orman' };
const TRAFFIC_TR = { main_avenue: 'ana yol', side_path: 'yan yol', near_restaurant_or_planetarium: 'restoran / planetaryum çevresi' };
const CAMERAS = { harita: 'Harita', takip: 'Takip', hakem: 'Hakem', serbest: 'Serbest' };

// Ray and collision proxies of props (sizes in mm, estimates). cyl: [diameter, height]; box: [w, l, h]
const PROXY = {
  bench: { box: [1800, 600, 850] }, bin: { cyl: [460, 900] }, lamp: { cyl: [260, 4600] }, block: { box: [1000, 500, 500] },
  bollard: { cyl: [200, 900] }, flagpole: { cyl: [160, 8000] }, mast: { cyl: [240, 7000] }, sign: { cyl: [100, 2200] },
  fountain: { cyl: [3000, 600] }, tap: { cyl: [250, 1000] }, plinth: { box: [1200, 1200, 2600] }, gatepost: { cyl: [220, 1300] },
  kiosk: { box: [4000, 3000, 2800] }, toilet: { box: [3000, 2200, 2700] }, bikerack: { box: [2500, 700, 800] }, beertable: { box: [2200, 1600, 800] },
  qrstand: { box: [660, 160, 1700], ly: -40 }, flag: { cyl: [420, 2200] }
};

let api = null;

export async function init(ctx) {
  const { THREE } = ctx;
  const flags = ctx.flags;
  const data = await ctx.fetchJSON(DATA_URL);
  let realism = null;
  try { realism = await ctx.fetchJSON(REALISM_URL); } catch (e) { realism = null; }
  const weather = HAVA_TO_PRESET[flags.get('hava')] || 'sunny';
  const t0 = performance.now();
  const M = buildModel(data, { realism, rng: ctx.rng(8), weather });
  let canopyOverride = flags.has('kanopi') ? M.setCanopyOverride(flags.get('kanopi')) : null;
  const buildMs = performance.now() - t0;
  // visual layer (three.js meshes, canvases); loaded before any UI exists so a click during
  // init can never reach it half-initialised. Failure leaves the queries working without visuals.
  let visualFactory = null;
  try { visualFactory = (await import('./course/visual.js')).buildVisual; } catch (e) { console.error('[course] visual layer', e); }

  /* ---- ray / collision proxies (all static course objects) ---- */
  const R = ctx.ray, prims = [];
  const cyl = (x, y, d, h, name) => prims.push(R.cyl(x, y, h / 2, d, h, { name, fp: { t: 'cyl', x, y, r: d / 2, name } }));
  const box = (x, y, w, l, h, yaw, name, z0 = 0) => prims.push(R.box(x, y, z0 + h / 2, w, l, h, yaw, { name, fp: { t: 'box', x, y, w, l, yaw, name } }));
  for (const t of M.trees) cyl(t.x, t.y, t.trunkD, Math.max(2500, t.crownBase), 'ağaç');
  for (const p of M.props) {
    const c = Math.cos(p.yaw || 0), s = Math.sin(p.yaw || 0), at = (lx, ly) => [p.x + lx * c - ly * s, p.y + lx * s + ly * c];
    if (p.type === 'tent') {
      // legs only (the roof is above every sensor plane) and the table
      for (const [a, b] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) { const [x, y] = at(a * 1450, b * 1450); cyl(x, y, 60, 2400, 'servis çadırı'); }
      const [tx, ty] = at(0, -400); box(tx, ty, 1800, 750, 760, p.yaw, 'masa');
      continue;
    }
    // QR stands and unloading flags are visual aids (no physical stand is documented for 2026, geo.js): no ray or
    // collision proxy, so they can never block a path or create a lidar return the real course does not have
    if (p.type === 'qrstand' || p.type === 'flag') continue;
    const d = PROXY[p.type]; if (!d) continue;
    const [x, y] = at(0, d.ly || 0);
    if (d.cyl) cyl(x, y, d.cyl[0], d.cyl[1], p.name); else box(x, y, d.box[0], d.box[1], d.box[2], p.yaw || 0, p.name);
  }
  for (const a of M.areas) {
    if (a.kind !== 'building') continue;
    const H = buildingHeightMm(a), r = a.outer, n = r.length / 2;
    for (let i = 0; i < n; i++) {
      const ax = r[2 * i], ay = r[2 * i + 1], bx = r[2 * ((i + 1) % n)], by = r[2 * ((i + 1) % n) + 1], L = Math.hypot(bx - ax, by - ay);
      if (L < 50) continue;
      box((ax + bx) / 2, (ay + by) / 2, L + 300, 300, H, Math.atan2(by - ay, bx - ax), a.name ? 'bina: ' + a.name : 'bina');
    }
  }
  for (const b of M.barriers) {
    const H = b.kind === 'hedge' ? 1300 : b.kind === 'retaining_wall' ? 900 : 1500, Wd = b.kind === 'hedge' ? 800 : b.kind === 'fence' ? 100 : b.kind === 'retaining_wall' ? 500 : 400;
    const name = b.kind === 'hedge' ? 'çit (bitki)' : b.kind === 'fence' ? 'tel çit' : 'duvar';
    for (let k = 0; k + 1 < b.pts.length; k++) {
      const [ax, ay] = b.pts[k], [bx, by] = b.pts[k + 1], L = Math.hypot(bx - ax, by - ay);
      if (L < 20) continue;
      box((ax + bx) / 2, (ay + by) / 2, L, Wd, H, Math.atan2(by - ay, bx - ax), name);
    }
  }
  const index = R.index(prims, 4000);
  const source = ctx.world.addSource({ id: 'course', enabled: false, raycast: index.raycast, near: index.near });

  /* ---- environment for the core physics ---- */
  const env = {
    id: 'stromovka2026',
    terrain: (x, y) => M.terrain(x, y),
    surface: (x, y) => M.surfaceAt(x, y),
    groundZ: 0,
    view: { far: 900000, fogNear: 150000, fogFar: 700000, maxDistance: 3000000 }
  };

  /* ---- state ---- */
  const lite = typeof matchMedia === 'function' && (matchMedia('(pointer: coarse)').matches || Math.min(innerWidth, innerHeight) < 700);
  let active = false, vis = null, visMs = 0, chase = null, pendingCam = flags.get('kamera') || null, zoneRound = null;
  const cam0 = { near: ctx.camera.near };
  const layerOn = { polygon: true, service: true, zones: true };
  const boards = [{ id: 'H', title: 'BAŞLANGIÇ', sub: 'Home · servis alanı', qr: M.home.qr, color: '#4d555c' }];
  for (const rd of M.rounds) {
    boards.push({ id: 'L' + rd.id, title: 'YÜKLEME QR', sub: rd.label, qr: rd.loading.qr, color: '#1f5fbf' });
    if (rd.unloading) boards.push({ id: 'U' + rd.id, title: 'BOŞALTMA QR', sub: rd.label, qr: rd.unloading.qr, color: '#1d8048' });
  }

  function buildVisuals() {
    if (vis) return;
    const t = performance.now();
    vis = visualFactory(THREE, M, { renderer: ctx.renderer, lite, sun: [-0.37, -0.29, 0.88], boards });
    ctx.scene.add(vis.group);
    for (const k of Object.keys(layerOn)) vis.setLayer(k, layerOn[k]);
    vis.showRound(zoneRound);
    visMs = Math.round(performance.now() - t);
  }

  function activate() {
    if (active) return;
    if (visualFactory) buildVisuals();
    active = true;
    source.enabled = true;
    ctx.world.setEnv(env);
    if (vis) vis.group.visible = true;
    adaptView(true);
    syncButtons();
    ctx.markDirty();
  }
  function deactivate() {
    if (!active) return;
    active = false; chase = null;
    source.enabled = false;
    ctx.world.setEnv(null);
    if (vis) { vis.dispose(); vis = null; }
    ctx.camera.near = cam0.near; ctx.camera.updateProjectionMatrix();
    ctx.ui.setWarn('course', null, null); ctx.ui.setHud('course', null);
    syncButtons();
    ctx.markDirty();
  }

  /* ---- start pose: Home node, facing the first leg of the round's route ---- */
  function startPose(roundId) {
    const rd = M.roundById(roundId == null ? '1' : roundId) || M.rounds[1] || M.rounds[0];
    const r = M.route(M.home.node, rd.loading.node);
    let yaw = 0;
    if (r) {
      const pl = M.routePolyline(r);
      for (let i = 1; i < pl.length; i++) { const dx = pl[i][0] - pl[0][0], dy = pl[i][1] - pl[0][1]; if (Math.hypot(dx, dy) > 1500) { yaw = Math.atan2(-dx, dy); break; } }
    }
    return { x: M.home.x, y: M.home.y, yaw };
  }

  /* ---- camera presets ---- */
  const V = new THREE.Vector3();
  function chaseGoal(kind, P) {
    const f = [-Math.sin(P.yaw), Math.cos(P.yaw)], r = [Math.cos(P.yaw), Math.sin(P.yaw)];
    const z0 = P.z || 0;
    if (kind === 'hakem') {
      // the escort/judge walks about 3 m behind and to the right of the robot, eye height 1.65 m
      return { pos: [P.x - f[0] * 3000 + r[0] * 1200, P.y - f[1] * 3000 + r[1] * 1200, z0 + 1650], tgt: [P.x + f[0] * 900, P.y + f[1] * 900, z0 + 350] };
    }
    // follow view: the look-at point sits 0.5 m behind the robot, so the robot is drawn above the screen centre,
    // clear of the HUD and the camera inset at the bottom; narrow (portrait) screens pull the camera back
    const k = Math.min(1.8, Math.max(1, 0.9 / Math.max(0.3, ctx.camera.aspect || 1)));
    return { pos: [P.x - f[0] * 4300 * k, P.y - f[1] * 4300 * k, z0 + 2600 * k], tgt: [P.x - f[0] * 500, P.y - f[1] * 500, z0 + 150] };
  }
  function setCamera(kind) {
    const cam = ctx.camera, ctl = ctx.controls;
    if (kind === 'harita') {
      chase = null;
      const [x0, y0, x1, y1] = M.polyBox, cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
      const tv = Math.tan(cam.fov / 2 * Math.PI / 180), hw = (x1 - x0) / 2 * 1.08, hh = (y1 - y0) / 2 * 1.08;
      const dist = Math.max(hh / tv, hw / (tv * cam.aspect));
      ctl.target.set(cx, cy, 0); cam.position.set(cx, cy - dist * 0.02, dist);
    } else if (kind === 'takip' || kind === 'hakem') {
      chase = kind;
      const g = chaseGoal(kind, ctx.robot.pose());
      cam.position.set(...g.pos); ctl.target.set(...g.tgt);
    } else chase = null;
    ctl.update(); adaptView(true); ctx.markDirty(); syncButtons();
    return kind;
  }
  ctx.controls.addEventListener('start', () => { if (chase) { chase = null; syncButtons(); } });

  // adaptive near plane, far plane and fog with the camera distance (depth precision and the map view)
  let lastNear = 0, lastFar = 0;
  function adaptView(force) {
    if (!active) return;
    const cam = ctx.camera, d = cam.position.distanceTo(ctx.controls.target), z = Math.max(cam.position.z, 1);
    const near = Math.min(3000, Math.max(10, Math.min(d, z) / 300)), fogNear = Math.max(150000, d * 1.6), fogFar = Math.max(700000, d * 5), far = Math.min(6e6, fogFar * 1.1);
    if (ctx.scene.fog) { ctx.scene.fog.near = fogNear; ctx.scene.fog.far = fogFar; }
    if (force || Math.abs(near - lastNear) > lastNear * 0.1 || Math.abs(far - lastFar) > lastFar * 0.1) { cam.near = near; cam.far = far; cam.updateProjectionMatrix(); lastNear = near; lastFar = far; }
    if (vis) vis.setViewDistance(d);
  }

  /* ---- per-frame work (rendering only; no simulation state) ---- */
  let uiAcc = 0;
  ctx.on('frame', ({ dt }) => {
    if (!active) return;
    if (pendingCam && ctx.isDriving()) { setCamera(pendingCam); pendingCam = null; }
    if (chase && ctx.isDriving()) {
      const g = chaseGoal(chase, ctx.robot.pose()), k = 1 - Math.exp(-(dt || 0.016) * 4);
      ctx.camera.position.lerp(V.set(...g.pos), k); ctx.controls.target.lerp(V.set(...g.tgt), k);
      ctx.markDirty();
    }
    adaptView(false);
    if (vis && ctx.isDriving()) vis.animate(dt || 0);
    uiAcc += dt || 0;
    if (uiAcc >= 0.25) { uiAcc = 0; updateReadout(); }
  });
  ctx.on('drive', ({ on }) => { if (!on) { chase = null; syncButtons(); ctx.ui.setHud('course', null); ctx.ui.setWarn('course', null, null); } });

  /* ---- UI ---- */
  const ui = ctx.ui, i18n = ctx.i18n, esc = ui.esc || ((s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])));
  const fmt = ui.fmt || ((v, d) => (+v).toFixed(d).replace('.', ','));
  const en = () => !!(i18n && i18n.isEn());
  const trEn = (tr, enTxt) => (en() ? enTxt : tr);
  const surfTxt = (k) => (en() && i18n.COURSE_SURF_EN[k]) || SURF_TR[k] || k;
  const kindTxt = (k) => (en() && i18n.COURSE_KIND_EN[k]) || KIND_TR[k] || k;
  const canopyTxt = (k) => (en() && i18n.COURSE_CANOPY_EN[k]) || CANOPY_TR[k] || k;
  const trafficTxt = (k) => (en() && i18n.COURSE_TRAFFIC_EN[k]) || TRAFFIC_TR[k] || k;
  const camTxt = (k) => (en() && i18n.COURSE_CAMERAS_EN[k]) || CAMERAS[k] || k;
  const rdTxt = (r) => (i18n ? i18n.roundLabel(r.id, r.label) : r.label);
  ui.setAttribution('osm', ATTRIBUTION);
  injectCss();
  const bTool = ui.addButton(trEn('Parkur', 'Course'), () => (active ? deactivate() : activate()), { id: 'bParkur', title: trEn('Stromovka 2026 parkurunu aç ya da kapat', 'Toggle Stromovka 2026 course') });
  bTool.setAttribute('aria-pressed', 'false');
  const body = ui.addPanel({ id: 'course', title: trEn('Parkur: Stromovka 2026', 'Course: Stromovka 2026'), col: 'right' });
  body.classList.add('m-course-panel');
  const $ = (sel) => body.querySelector(sel);
  function renderCoursePanel() {
    body.innerHTML =
      '<div class="m-course-row">' +
        '<button type="button" class="tb pri" data-act="toggle" aria-pressed="false">' + trEn('Parkuru aç', 'Open course') + '</button>' +
        '<button type="button" class="tb" data-act="start">' + trEn('Robotu başlangıca koy', 'Place robot at start') + '</button>' +
      '</div>' +
      '<div class="m-course-row" role="group" aria-label="' + trEn('Kamera', 'Camera') + '">' +
        Object.keys(CAMERAS).map((k) => '<button type="button" class="tb" data-cam="' + k + '" aria-pressed="false">' + esc(camTxt(k)) + '</button>').join('') +
      '</div>' +
      '<label class="m-course-field">' + trEn('Hedef bölgeleri', 'Goal zones') + ' <select data-act="round" aria-label="' + trEn('Gösterilecek tur', 'Round to display') + '">' +
        '<option value="">' + trEn('Tüm turlar', 'All rounds') + '</option>' + M.rounds.map((r) => '<option value="' + esc(r.id) + '">' + esc(rdTxt(r)) + '</option>').join('') +
      '</select></label>' +
      '<div class="m-course-row m-course-checks">' +
        '<label><input type="checkbox" data-layer="polygon"' + (layerOn.polygon ? ' checked' : '') + '> ' + trEn('Yarışma alanı sınırı', 'Competition boundary') + '</label>' +
        '<label><input type="checkbox" data-layer="service"' + (layerOn.service ? ' checked' : '') + '> ' + trEn('Servis alanı', 'Service area') + '</label>' +
        '<label><input type="checkbox" data-layer="zones"' + (layerOn.zones ? ' checked' : '') + '> ' + trEn('Hedef çemberleri', 'Goal circles') + '</label>' +
      '</div>' +
      '<div class="m-course-read" data-read aria-live="off">' + trEn('Parkur kapalı.', 'Course closed.') + '</div>' +
      '<details class="m-course-legend"><summary>' + trEn('Veri: gerçek, türetilmiş, tahmin', 'Data: real, derived, estimated') + '</summary>' +
        (en()
          ? '<p><b>Real:</b> paths and surfaces from the organisers\' 2026 map, start (Home) and all 10 QR coordinates (robotika.cz, 17 Sep 2026), OSM areas, benches, lamps, trash bins, building footprints.</p>' +
            '<p><b>Derived:</b> competition polygon boundary (digitised from map, ±2 m), service area (from Istrobotics waiting spots), ' + M.est.trees.derived + ' trees along mapped rows.</p>' +
            '<p><b>Estimated:</b> path widths (only steps carry tags), most trees (' + M.est.trees.osm + ' from OSM and ' + M.est.trees.derived + ' derived out of ' + M.trees.length + ' total), building heights, furniture dims, service tent, QR stands & flags (no physical boards documented), pond depth, restaurant tables.</p>' +
            '<p>Boundary lines, service area, and goal circles are not painted on the real ground (visual aids only). Goal radius 10 m (Robotour rules v11, goal_radius_m).</p>'
          : '<p><b>Gerçek:</b> düzenleyicilerin 2026 haritasındaki yollar ve yüzeyleri, başlangıç (Home) ve 10 QR noktası (robotika.cz, 17 Eylül 2026), OSM alanları, bank, lamba, çöp kutusu, bina tabanları.</p>' +
            '<p><b>Türetilmiş:</b> yarışma alanı sınırı (resimden sayısallaştırıldı, ±2 m), servis alanı (Istrobotics bekleme noktalarından), ağaç sıralarındaki ' + M.est.trees.derived + ' ağaç.</p>' +
            '<p><b>Tahmin:</b> yol genişlikleri (yalnız merdivenlerde etiket var), ağaçların çoğu (' + M.trees.length + ' ağacın ' + M.est.trees.osm + ' tanesi OSM\'den, ' + M.est.trees.derived + ' tanesi türetilmiş), bina yükseklikleri, mobilya ölçüleri, servis çadırı, QR panoları ve işaret bayrakları (sahada böyle bir pano belgelenmedi), gölet derinliği, restoran masaları.</p>' +
            '<p>Sınır çizgisi, servis alanı ve hedef çemberleri sahada boyalı değildir; yalnız görselleştirmedir. Hedef yarıçapı 10 m (Robotour kuralları v11, veride goal_radius_m).</p>') +
      '</details>';
    const sel = $('[data-act="round"]'); if (sel) sel.value = zoneRound || '';
    syncButtons();
    if (active) updateReadout();
  }
  renderCoursePanel();
  let readEl = $('[data-read]');
  body.addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    if (b.dataset.act === 'toggle') active ? deactivate() : activate();
    else if (b.dataset.act === 'start') { activate(); const s = startPose(zoneRound || '1'); ctx.robot.setPose(s.x, s.y, s.yaw); if (!chase) setCamera('takip'); }
    else if (b.dataset.cam) { if (!active) activate(); if (b.dataset.cam !== 'harita' && !ctx.isDriving()) { const s = startPose(zoneRound || '1'); ctx.robot.setPose(s.x, s.y, s.yaw); } setCamera(b.dataset.cam); }
  });
  body.addEventListener('change', (e) => {
    const t = e.target;
    if (t.dataset.act === 'round') showRound(t.value || null);
    else if (t.dataset.layer) { layerOn[t.dataset.layer] = t.checked; if (vis) vis.setLayer(t.dataset.layer, t.checked); ctx.markDirty(); }
  });
  function syncButtons() {
    bTool.setAttribute('aria-pressed', String(active));
    const t = $('[data-act="toggle"]'); if (t) { t.textContent = active ? trEn('Parkuru kapat', 'Close course') : trEn('Parkuru aç', 'Open course'); t.setAttribute('aria-pressed', String(active)); }
    body.querySelectorAll('[data-cam]').forEach((b) => b.setAttribute('aria-pressed', String(active && (chase ? b.dataset.cam === chase : false))));
  }
  function showRound(rid) {
    zoneRound = rid == null || rid === '' ? null : String(rid);
    if (vis) vis.showRound(zoneRound);
    const sel = $('[data-act="round"]'); if (sel && sel.value !== (zoneRound || '')) sel.value = zoneRound || '';
    ctx.markDirty();
    return zoneRound;
  }
  const PQ = {};
  function updateReadout() {
    readEl = $('[data-read]');
    if (!readEl) return;
    const P = ctx.robot.pose(), q = M.pathQuery(P.x, P.y, PQ), s = M.surfaceAt(P.x, P.y);
    if (!q || !s) { readEl.textContent = trEn('Robot parkur verisinin dışında.', 'Robot is outside course map data.'); return; }
    const inPoly = M.insidePolygon(P.x, P.y), dEdge = M.distToPolygonEdge(P.x, P.y), can = M.canopyAt(P.x, P.y), tr = M.trafficKindAt(P.x, P.y);
    const onTxt = q.onPath
      ? (q.plaza ? trEn('meydan', 'plaza') : trEn('yolda, kenara ', 'on path, edge ') + fmt(Math.max(0, q.edge_mm) / 1000, 1) + ' m')
      : trEn('yol dışı, yola ', 'off path, ') + fmt(Math.max(0, -q.edge_mm) / 1000, 1) + trEn(' m', ' m to path');
    const html = en()
      ? '<div><b>Surface:</b> ' + esc(surfTxt(s.kind)) + ' · μ ' + fmt(s.mu, 2) + ', rolling ' + fmt(s.crr, 3) + (s.wet ? ' (wet)' : '') + ' <span class="m-course-est">est.</span></div>' +
        '<div><b>Path:</b> ' + esc(onTxt) + (q.way ? ' · ' + esc(kindTxt(q.way.kind)) + ', width ' + fmt(q.way.width_m, 1) + ' m' + (q.way.width_src === 'tag' ? '' : ' <span class="m-course-est">est.</span>') : '') + '</div>' +
        '<div><b>Polygon:</b> ' + (inPoly ? 'inside, edge ' : 'OUTSIDE, ') + fmt(dEdge / 1000, 1) + ' m <span class="m-course-est">±2 m</span>' + (M.inServiceArea(P.x, P.y) ? ' · in service area' : '') + '</div>' +
        '<div><b>Tree canopy:</b> ' + esc(canopyTxt(can)) + ' · <b>GNSS class:</b> ' + esc(canopyTxt(M.gnssClassAt(P.x, P.y)) || '-') + ' · <b>ped. density class:</b> ' + esc(trafficTxt(tr)) + '</div>'
      : '<div><b>Zemin:</b> ' + esc(SURF_TR[s.kind] || s.kind) + ' · μ ' + fmt(s.mu, 2) + ', yuvarlanma ' + fmt(s.crr, 3) + (s.wet ? ' (ıslak)' : '') + ' <span class="m-course-est">tahmin</span></div>' +
        '<div><b>Yol:</b> ' + esc(onTxt) + (q.way ? ' · ' + esc(KIND_TR[q.way.kind] || q.way.kind) + ', genişlik ' + fmt(q.way.width_m, 1) + ' m' + (q.way.width_src === 'tag' ? '' : ' <span class="m-course-est">tahmin</span>') : '') + '</div>' +
        '<div><b>Alan sınırı:</b> ' + (inPoly ? 'içeride, kenara ' : 'DIŞARIDA, ') + fmt(dEdge / 1000, 1) + ' m <span class="m-course-est">±2 m</span>' + (M.inServiceArea(P.x, P.y) ? ' · servis alanında' : '') + '</div>' +
        '<div><b>Ağaç örtüsü:</b> ' + esc(CANOPY_TR[can] || can) + ' · <b>GNSS sınıfı:</b> ' + esc(CANOPY_TR[M.gnssClassAt(P.x, P.y)] || '-') + ' · <b>yaya yoğunluğu sınıfı:</b> ' + esc(TRAFFIC_TR[tr] || tr) + '</div>';
    readEl.innerHTML = active ? html : trEn('Parkur kapalı.', 'Course closed.');
    if (active && ctx.isDriving()) {
      ui.setHud('course', esc(surfTxt(s.kind)) + ' · ' + esc(onTxt) + ' · ' + esc(canopyTxt(can)));
      ui.setWarn('course', !inPoly ? 'bad' : !q.onPath ? 'warn' : null, !inPoly ? trEn('Robot yarışma alanının dışında (türetilmiş sınır)', 'Robot outside competition polygon (derived boundary)') : !q.onPath ? trEn('Robot yol dışında', 'Robot off path') : null);
    }
  }
  ctx.on('lang', () => {
    bTool.textContent = trEn('Parkur', 'Course');
    bTool.title = trEn('Stromovka 2026 parkurunu aç ya da kapat', 'Toggle Stromovka 2026 course');
    if (ui.setPanelTitle) ui.setPanelTitle('course', trEn('Parkur: Stromovka 2026', 'Course: Stromovka 2026'));
    renderCoursePanel();
  });

  /* ---- api ---- */
  const frame = {
    origin: { lat: M.frame.origin.lat, lon: M.frame.origin.lon, osm_node: M.frame.origin.osm_node },
    m_per_deg_lat: M.frame.m_per_deg_lat, m_per_deg_lon: M.frame.m_per_deg_lon,
    toLatLon: M.frame.toLatLon, fromLatLon: M.frame.fromLatLon, parseQR: M.frame.parseQR
  };
  api = {
    data, frame, model: M,
    activate, deactivate,
    get active() { return active; },
    home: { x: M.home.x, y: M.home.y, qr: M.home.qr, lat: M.home.lat, lon: M.home.lon, node: M.home.node },
    rounds: M.rounds,
    polygon: M.polygon, serviceArea: M.serviceArea,
    polygonStatus: data.polygon.status, serviceAreaStatus: data.service_area.status,
    insidePolygon: M.insidePolygon, distToPolygonEdge: M.distToPolygonEdge, inServiceArea: M.inServiceArea,
    graph: M.graph, nearestNode: M.nearestNode, route: M.route, routePolyline: M.routePolyline,
    pathQuery: M.pathQuery, isOnPath: M.isOnPath, distToPathEdge: M.distToPathEdge,
    surfaceAt: M.surfaceAt, canopyAt: M.canopyAt, gnssClassAt: M.gnssClassAt, trafficKindAt: M.trafficKindAt, terrain: M.terrain,
    areaAt: (x, y) => (M.inWater(x, y) ? 'water' : AREA_NAME[M.areaCodeAt(x, y)]),
    setWeather: (id) => M.setWeather(HAVA_TO_PRESET[id] || id),
    get weather() { return M.weather; },
    setCanopyOverride: (c) => (canopyOverride = M.setCanopyOverride(c)),
    obstacles: index, source,
    proposePoints: (rng, n) => M.proposePoints(rng, n),
    startPose, camera: setCamera, cameras: Object.keys(CAMERAS), showRound,
    setLayer: (name, on) => { if (name in layerOn) layerOn[name] = !!on; return vis ? vis.setLayer(name, on) : false; },
    qr: (text, ecl) => qrEncode(text, { ecl: ecl || 'Q' }),
    stats: () => (vis ? vis.stats() : null),
    report() {
      const st = vis ? vis.stats() : null;
      const routes = data.routes_2026.map((r) => {
        const rd = M.roundById(r.round === 'preround' ? '0' : r.round);
        const legs = [[M.home.node, rd.loading.node], [rd.loading.node, rd.unloading.node], [rd.unloading.node, M.home.node]].map(([a, b]) => M.route(a, b));
        const tot = legs.every(Boolean) ? legs.reduce((s, l) => s + l.len_mm, 0) / 1000 : null;
        return { round: rd.id, total_m: tot == null ? null : +tot.toFixed(1), data_total_m: r.total_m, ok: tot != null && Math.abs(tot - r.total_m) < 0.5 };
      });
      const ok = routes.every((r) => r.ok) && (!st || (st.drawCalls <= 120 && st.triangles <= 400000 && st.textures <= 12));
      return {
        ok, active, weather: M.weather, surfaces_src: M.surfaceSpec.src, canopy_override: canopyOverride,
        ways: M.ways.length, segments: M.segGrid.segments, areas: M.areas.length, graph: { nodes: M.graph.nodes.length, edges: M.graph.edges.length },
        prims: prims.length, trees: { ...M.est.trees, total: M.trees.length, basis: 'osm + derived rows + estimate scatter (rng 8)' }, props: M.props.length, moved_props: M.est.movedProps,
        barriers: M.barriers.length, routes, build_ms: Math.round(buildMs), visual_ms: visMs,
        drawCalls: st ? st.drawCalls : null, triangles: st ? st.triangles : null, textures: st ? st.textures : null,
        render: st, lite, polygon: { status: data.polygon.status, area_m2: data.polygon.area_m2 }, attribution: '© OpenStreetMap contributors (ODbL)',
        est: { widths: 'default_estimate except steps', trees: 'mostly estimate', buildings: 'heights estimate', stands: 'visual aid, estimate', service_area: 'derived', water_drop_mm: M.waterDrop }
      };
    }
  };
  Object.defineProperty(api, '_prims', { value: prims, enumerable: false });

  if (flags.has('parkur')) {
    activate();
    const s = startPose(flags.get('tur') || '1');
    ctx.robot.setPose(s.x, s.y, s.yaw);
    const k = flags.get('parkur');
    setCamera(CAMERAS[k] ? k : 'takip');
  }
  ctx.emit('course:ready', {});
  return api;
}

// Same height table as the visual layer (estimates; OSM carries no height tags here).
function buildingHeightMm(a) {
  if (/Planet/.test(a.name)) return 9000;
  if (/Průmyslový palác/.test(a.name)) return 24000;
  if (/panorama/i.test(a.name)) return 12000;
  if (a.area_m2 > 1500) return 10000;
  if (a.area_m2 > 300) return 6500;
  return 4200;
}

function injectCss() {
  if (document.getElementById('sim-course-css')) return;
  const st = document.createElement('style'); st.id = 'sim-course-css';
  st.textContent =
    '.m-course-panel{display:flex;flex-direction:column;gap:8px}' +
    '.m-course-row{display:flex;flex-wrap:wrap;gap:6px}' +
    '.m-course-row .tb{min-height:38px}' +
    '.m-course-field{display:flex;align-items:center;gap:8px;font-size:13px}' +
    '.m-course-field select{min-height:34px}' +
    '.m-course-checks label{display:flex;align-items:center;gap:6px;font-size:13px;min-height:32px}' +
    '.m-course-read{font-size:12.5px;line-height:1.45;border:1px solid var(--line,#ddd);border-radius:6px;padding:6px 8px}' +
    '.m-course-est{font-size:11px;padding:0 4px;border-radius:4px;background:#fff3cd;color:#6b5200}' +
    '.m-course-legend{font-size:12.5px;line-height:1.45}' +
    '.m-course-legend p{margin:4px 0}';
  document.head.appendChild(st);
}

/* ------------------------------------------------------------------ self test (#modtest, < 2 s) */
export async function selfTest(ctx) {
  const a = ctx.mods.course;
  if (!a) return { ok: false, error: 'course not loaded' };
  const M = a.model, out = { checks: {} };
  let ok = true;
  const chk = (k, pass, detail) => { out.checks[k] = { ok: !!pass, ...(detail || {}) }; if (!pass) ok = false; };
  const t0 = performance.now();

  // 1. QR strings decode to the published x/y through the frame (data rounded to 1 cm)
  let worst = 0;
  for (const z of [M.home, ...M.rounds.flatMap((r) => [r.loading, r.unloading].filter(Boolean))]) { const p = M.frame.parseQR(z.qr); worst = Math.max(worst, p ? Math.hypot(p.x - z.x, p.y - z.y) : Infinity); }
  chk('qr_frame_roundtrip', worst <= 10, { worst_mm: +worst.toFixed(2) });

  // 2. QR boards: version 3, level Q (2026 format), for all 11 strings
  const vers = [M.home, ...M.rounds.flatMap((r) => [r.loading, r.unloading].filter(Boolean))].map((z) => { const q = a.qr(z.qr); return q.version + q.ecl; });
  chk('qr_encode', vers.every((v) => v === '3Q'), { versions: [...new Set(vers)] });

  // 3. 2026 route lengths reproduce routes_2026 (Dijkstra on in_area edges)
  const rep = a.report();
  chk('routes_2026', rep.routes.every((r) => r.ok), { routes: rep.routes.map((r) => r.round + ':' + r.total_m) });

  // 4. along every 2026 route: on a path, inside the polygon (or within its ±2 m accuracy + 1 m),
  //    and no collision with any course proxy (robot footprint heading along the route)
  const prevEnv = ctx.world.env, prevEn = a.source.enabled;
  if (!a.active) { ctx.world.setEnv({ id: 'course-selftest', terrain: M.terrain, surface: M.surfaceAt, groundZ: 0 }); a.source.enabled = true; }
  let samples = 0, offPath = 0, outside = 0, hits = 0; const hitNames = {};
  try {
    for (const rd of M.rounds) for (const [s, e] of [[M.home.node, rd.loading.node], [rd.loading.node, rd.unloading.node], [rd.unloading.node, M.home.node]]) {
      const r = M.route(s, e); if (!r) { offPath++; continue; }
      const pl = M.routePolyline(r);
      for (let i = 0; i + 1 < pl.length; i++) {
        const dx = pl[i + 1][0] - pl[i][0], dy = pl[i + 1][1] - pl[i][1], L = Math.hypot(dx, dy), psi = Math.atan2(-dx, dy);
        for (let d = 0; d < L; d += 1000) {
          const x = pl[i][0] + dx * d / L, y = pl[i][1] + dy * d / L; samples++;
          if (!M.isOnPath(x, y)) offPath++;
          if (!M.insidePolygon(x, y) && M.distToPolygonEdge(x, y) > 3000) outside++;
          const h = ctx.world.collides(x, y, psi); if (h) { hits++; hitNames[h] = (hitNames[h] || 0) + 1; }
        }
      }
    }
    const st = a.startPose('1');
    const hs = ctx.world.collides(st.x, st.y, st.yaw);
    chk('start_pose_free', !hs, { hit: hs || null });

    // 5. rays: a horizontal lidar-height ray hits a tree trunk, a bench and a building wall
    const ray = (o, target, name) => {
      const dx = target[0] - o[0], dy = target[1] - o[1], L = Math.hypot(dx, dy);
      const h = ctx.ray.cast(o[0], o[1], 400, dx / L, dy / L, 0, L + 3000, { self: false, ground: false });
      return h ? { name: h.name, src: h.src, d: Math.round(h.d) } : null;
    };
    const tree = M.trees.find((t) => t.src === 'estimate' && !M.trees.some((u) => u !== t && Math.hypot(u.x - t.x, u.y - t.y) < 6000));
    const bench = M.props.find((p) => p.type === 'bench');
    const hT = tree ? ray([tree.x - 4000, tree.y], [tree.x, tree.y]) : null;
    const hB = bench ? ray([bench.x - Math.sin(bench.yaw) * 3000, bench.y + Math.cos(bench.yaw) * 3000], [bench.x, bench.y]) : null;
    chk('ray_tree', hT && hT.name === 'ağaç' && hT.src === 'course' && Math.abs(hT.d - (4000 - tree.trunkD / 2)) < 30, { hit: hT });
    chk('ray_bench', hB && hB.name === 'bank' && hB.src === 'course', { hit: hB });
  } finally {
    if (!a.active) { ctx.world.setEnv(prevEnv || null); a.source.enabled = prevEn; }
  }
  chk('route_on_path', offPath === 0, { samples, offPath });
  chk('route_in_polygon', outside === 0, { samples, outside });
  chk('route_no_collision', hits === 0, { samples, hits, names: hitNames });

  // 6. queries: classes and speed (≤ 20 µs each, CONTRACT §6)
  const s0 = M.surfaceAt(M.home.x, M.home.y);
  chk('home_surface', s0 && s0.kind === 'sett' && s0.onPath && M.inServiceArea(M.home.x, M.home.y), { kind: s0 && s0.kind });
  chk('canopy_classes', [M.home, ...M.rounds.map((r) => r.loading)].every((z) => CANOPY.includes(M.canopyAt(z.x, z.y)) && CANOPY.includes(M.gnssClassAt(z.x, z.y))));
  chk('outside_data_null', M.pathQuery(1e9, 1e9) === null && M.surfaceAt(1e9, 1e9) === null);
  const rng = lcg(7), q = {}, N = 20000;
  const tq = performance.now();
  for (let i = 0; i < N; i++) { const x = M.polyBox[0] + rng() * (M.polyBox[2] - M.polyBox[0]), y = M.polyBox[1] + rng() * (M.polyBox[3] - M.polyBox[1]); M.pathQuery(x, y, q); M.surfaceAt(x, y); M.canopyAt(x, y); }
  const us = (performance.now() - tq) / N * 1000;
  chk('query_speed', us <= 20, { us_per_point_3_queries: +us.toFixed(2) });

  // 7. determinism of the scatter: the same seed gives the same trees
  const M2 = buildModel(M.data, { rng: ctx.rng(8), weather: M.weather });
  chk('tree_determinism', M2.trees.length === M.trees.length && M2.trees.every((t, i) => t.x === M.trees[i].x && t.y === M.trees[i].y), { trees: M.trees.length });

  // 8. proposed extra-test points: inside the polygon, legal route from Home ≤ 1 km
  const pp = M.proposePoints(lcg(3), 5);
  chk('propose_points', pp.length === 5 && pp.every((p) => M.insidePolygon(p.x, p.y) && p.dist_home_m <= 1000));

  out.ms = Math.round(performance.now() - t0);
  return { ok, ...out };
}
