// 3D wiring harness from models/wiring.json.
//
// Everything lives in one THREE.Group added to ctx.robot.group (robot frame, mm, z up),
// so it follows the robot in drive mode. Nothing is added to robot.baseGroup/partsGroup.
//
// Geometry pipeline for one cable (CONTRACT §3.2, wiring.json "placement"):
//   1. End anchors are recomputed from the GLB-local connector points:
//        layout parts: robot.partLocalToRobot(partId, local, out, glbBboxCentre)
//        fixed parts:  origin' + R_ZXY(rot) · (scale ⊙ local)
//   2. wiring.json path/ties are valid only for the defaults() layout. They are first
//      morphed to the current base geometry (box/deck heights, wheel radius), then shifted
//      by the two end displacements, blended along the arc length (gland points stay put).
//   3. Spans between supports (route vertices and cable ties) sag as a parabola unless they
//      lie on the box floor; the polyline is lightly smoothed (bend radius) and kept above
//      the floor; a tube is swept along it with parallel-transport frames.
//   4. Tubes are merged per colour class: one draw call per class.
//
// Hard rules kept here: no THREE.Raycaster (picking is analytic ray-to-polyline distance),
// GLB materials are never tinted (highlights are separate overlay meshes).

// Base geometry the wiring.json coordinates were generated for: sim3d.html DEF_BASE
// (wheelD 250, track 600, clear 70, FRAME 20, ch 160, bodyL 190, cl 450, cw 400).
export const DEF_GEOM = { r: 125, track: 600, floorTop: 96, boxZ1: 250, deckTop: 256, boxTop: -95, boxBot: -545, cw: 400 };

// Colour classes by function (legend in the Elektrik panel). Colours follow wiring.json
// colour_code where it names one (36 V red, 24 V control dark blue, 12 V yellow).
export const CLASSES = [
  { id: 'p36', name: '+36 V güç (MCB sonrası / paket)', col: '#c0392b' },
  { id: 'mot', name: '+36 V motor (kontaktör sonrası)', col: '#e8731c' },
  { id: 'p12', name: '12 V (Jetson, siren, lamba)', col: '#e1b12c' },
  { id: 'ctl', name: '24 V acil stop döngüsü', col: '#22386f' },
  { id: 'phase', name: 'Motor fazı + Hall demeti', col: '#6d9a2f' },
  { id: 'usb', name: 'USB', col: '#4a5862' },
  { id: 'sig', name: 'Sinyal (UART, I²C, GPIO)', col: '#2a8a63' },
  { id: 'sonar', name: 'Sonar dönüştürücü (40 kHz)', col: '#8c6a5a' }
];
const CLS = Object.fromEntries(CLASSES.map((c) => [c.id, c]));

// Bare copper diameter from the AWG definition (exact): d = 0.127 mm · 92^((36 − n)/39)
export const awgDiameter = (awg) => 0.127 * Math.pow(92, (36 - awg) / 39);

// Outer diameter of the drawn cable (estimate): insulated conductors bundled, or a jacket.
export function cableDiameter(c) {
  const n = Math.max(1, (c.conductors || []).length);
  if (c.kind === 'usb') return { d: 4.2, basis: 'tahmin (USB kılıfı)' };
  if (c.kind === 'transducer') return { d: 3.0, basis: 'tahmin (koaksiyel kılıf)' };
  if (c.kind === 'phase') return { d: 8.0, basis: 'tahmin (3 faz + 5 Hall demeti)' };
  const cu = awgDiameter(+c.awg || 24);
  const ins = c.awg <= 14 ? 0.8 : c.awg <= 20 ? 0.5 : 0.3;      // silicone / PVC wall (estimate)
  const d1 = cu + 2 * ins;
  const bundle = [1, 1, 1.7, 2.15, 2.41, 2.7, 3, 3, 3.3][Math.min(n, 8)];
  return { d: +(d1 * bundle).toFixed(2), single: +d1.toFixed(2), basis: 'iletken AWG tablosu; yalıtım ve demet tahmin' };
}

function classOf(c, contProtects) {
  if (c.kind === 'phase') return 'phase';
  if (c.kind === 'usb') return 'usb';
  if (c.kind === 'transducer') return 'sonar';
  if (c.kind === 'control') return 'ctl';
  if (c.kind === 'signal') return 'sig';
  if (contProtects.has(c.id)) return 'mot';
  if (/\.(VOUT|OUT\+|NO)$/.test(c.from)) return 'p12';
  return 'p36';
}

const instOf = (cid) => String(cid).split('.')[0];

export function createWiring3D(ctx, W, extra) {
  const THREE = ctx.THREE, robot = ctx.robot;
  const CON = new Map(W.connectors.map((c) => [c.id, c]));
  const INST = new Map(W.instances.map((i) => [i.id, i]));
  const contProtects = new Set(((W.protections || []).find((p) => p.id === 'cont') || { protects: [] }).protects);

  const group = new THREE.Group(); group.name = 'harness';
  robot.group.add(group);
  const tubeGroup = new THREE.Group(), hwGroup = new THREE.Group(), hlGroup = new THREE.Group();
  group.add(tubeGroup, hwGroup, hlGroup);

  const mats = {};
  for (const k of CLASSES) mats[k.id] = new THREE.MeshStandardMaterial({ color: k.col, roughness: 0.62, metalness: 0.02 });
  const hlMat = new THREE.MeshBasicMaterial({ color: '#ffe14d', transparent: true, opacity: 0.55, depthTest: false, depthWrite: false });
  const selMat = new THREE.MeshBasicMaterial({ color: '#2f7df6', transparent: true, opacity: 0.6, depthTest: false, depthWrite: false });
  const boxLineMat = new THREE.LineBasicMaterial({ color: '#ff3b8b', depthTest: false, transparent: true, opacity: 0.95 });
  const markerMat = new THREE.MeshStandardMaterial({ color: '#ffffff', roughness: 0.5 });
  const unitBox = new THREE.BoxGeometry(1, 1, 1);
  const unitEdges = new THREE.EdgesGeometry(unitBox);

  // ---------- cable data, precomputed once from the default layout ----------
  const cables = W.cables.map((c) => {
    const pd = c.path.map((p) => p.slice());
    const s = [0]; for (let i = 1; i < pd.length; i++) s.push(s[i - 1] + dist(pd[i - 1], pd[i]));
    const L = s[s.length - 1] || 1;
    const dia = cableDiameter(c);
    // gland pins: route vertex nearest each gland centre (within 25 mm) does not follow part moves
    const pins = [];
    for (const gid of c.glands || []) {
      const gi = INST.get(gid); if (!gi) continue;
      const gc = gi.centre_robot_mm || gi.origin_robot_mm;
      let best = -1, bd = 25;
      for (let i = 1; i < pd.length - 1; i++) { const d = dist(pd[i], gc); if (d < bd) { bd = d; best = i; } }
      if (best > 0) pins.push({ s: s[best], gland: gid });
    }
    const ties = (c.ties || []).map((t) => ({ s: projectS(pd, s, t.p), zone: t.zone }));
    // conductors that leave the trunk at another connector (e.g. the 0 V lead of P05)
    const stubs = [];
    for (const k of c.conductors || []) {
      for (const end of ['from', 'to']) {
        const cid = k[end]; if (!cid || cid === c[end] || !CON.has(cid)) continue;
        const a = CON.get(cid), b = CON.get(c[end]);
        if (a && b && instOf(cid) === instOf(c[end]) && dist(a.robot, b.robot) < 30) continue;   // same plug
        if (!stubs.some((x) => x.cid === cid)) stubs.push({ cid, cond: k.name, colour: k.colour });
      }
    }
    return { c, id: c.id, cls: classOf(c, contProtects), dia, pd, s, L, pins, ties, stubs, visible: true, pts: null, why: '' };
  });
  const byId = new Map(cables.map((k) => [k.id, k]));

  // ---------- instance matching ----------
  let match = new Map(), unmatched = [], ambiguous = [];
  function resolve() {
    match = new Map(); unmatched = []; ambiguous = [];
    const parts = robot.parts(), claimed = new Set();
    const byLabel = new Map();
    for (const p of parts) { if (!byLabel.has(p.label)) byLabel.set(p.label, []); byLabel.get(p.label).push(p); }
    const near = (list, c) => list.slice().sort((a, b) => dist([a.x, a.y, a.z], c) - dist([b.x, b.y, b.z], c))[0];
    for (const inst of W.instances) {
      if (inst.placement !== 'layout') { match.set(inst.id, { inst, fixed: true }); continue; }
      let cands = (byLabel.get(inst.layout_label) || []).filter((p) => p.k === inst.k && !claimed.has(p.id));
      if (!cands.length) {
        // renamed part: accept the only unclaimed part of the same kind
        const same = parts.filter((p) => p.k === inst.k && !claimed.has(p.id) && !W.instances.some((j) => j.placement === 'layout' && j.k === p.k && j.layout_label === p.label));
        if (same.length === 1) cands = same;
      }
      if (!cands.length) { unmatched.push(inst.id); continue; }
      if (cands.length > 1) ambiguous.push(inst.id);
      const p = near(cands, inst.centre_robot_mm);
      claimed.add(p.id);
      const bb = inst.glb_bbox_mm, ctr = bb ? [0, 1, 2].map((i) => (bb.min[i] + bb.max[i]) / 2) : [0, 0, 0];
      match.set(inst.id, { inst, part: p, ctr });
    }
  }

  // ---------- base geometry morph (default layout -> current base) ----------
  let G = { ...DEF_GEOM };
  function geomNow() {
    const b = robot.base(), s = b.surfaces || {}, g = b.geom || {}, p = b.params || {};
    if (!s.floor || !s.deck) return { ...DEF_GEOM };
    return { r: g.r, track: p.track, floorTop: s.floor.max[2], boxZ1: s.deck.min[2], deckTop: s.deck.max[2], boxTop: s.floor.max[1], boxBot: s.floor.min[1], cw: p.cw };
  }
  function morph(p, out) {
    const D = DEF_GEOM, x = p[0], y = p[1], z = p[2];
    const dFloor = G.floorTop - D.floorTop, dTop = G.boxZ1 - D.boxZ1, dDeck = G.deckTop - D.deckTop, dR = G.r - D.r;
    let y2 = y, dz;
    if (y <= D.boxTop + 1) {
      if (y <= D.boxBot) y2 = y + (G.boxBot - D.boxBot);
      else { const t = (y - D.boxTop) / (D.boxBot - D.boxTop); y2 = G.boxTop + t * (G.boxBot - G.boxTop); }
      if (z <= D.floorTop) dz = dFloor;
      else if (z >= D.boxZ1) dz = z >= D.deckTop - 1 ? dDeck : dTop;
      else dz = dFloor + (dTop - dFloor) * (z - D.floorTop) / (D.boxZ1 - D.floorTop);
    } else dz = z >= D.deckTop - 30 ? dDeck : dR;
    out = out || [0, 0, 0]; out[0] = x; out[1] = y2; out[2] = z + dz; return out;
  }
  function fixedOrigin(inst) {
    const o = inst.origin_robot_mm;
    if (/^wheel_/.test(inst.id)) return [Math.sign(o[0]) * G.track / 2, o[1], G.r];
    if (inst.id === 'hbBody') return [o[0], o[1], G.r - 50];
    return morph(o);
  }
  const _m4 = new THREE.Matrix4(), _e = new THREE.Euler(), _v = new THREE.Vector3(), _q = new THREE.Quaternion();
  function fixedMatrix(inst, out) {
    const o = fixedOrigin(inst), r = inst.rot_deg || [0, 0, 0], sc = inst.scale || [1, 1, 1];
    _e.set(r[0] * Math.PI / 180, r[1] * Math.PI / 180, r[2] * Math.PI / 180, 'ZXY');
    return (out || new THREE.Matrix4()).compose(_v.set(o[0], o[1], o[2]), _q.setFromEuler(_e), new THREE.Vector3(sc[0], sc[1], sc[2]));
  }

  // Connector anchor (robot frame mm) and outward direction for the current layout; null if unmatched.
  const _pm = new THREE.Matrix4(), _dv = new THREE.Vector3(), _pv = new THREE.Vector3();
  function anchor(cid, wantDir) {
    const c = CON.get(cid); if (!c) return null;
    const m = match.get(c.inst); if (!m) return null;
    let pos, dir = null;
    if (m.fixed) {
      fixedMatrix(m.inst, _pm);
      _pv.set(c.local[0], c.local[1], c.local[2]).applyMatrix4(_pm); pos = [_pv.x, _pv.y, _pv.z];
      if (wantDir) { const dl = c.dir_local || c.dir_robot || [0, 0, 1]; _dv.set(dl[0], dl[1], dl[2]).transformDirection(_pm); dir = [_dv.x, _dv.y, _dv.z]; }
    } else {
      const v = robot.partLocalToRobot(m.part.id, c.local, _pv, m.ctr); if (!v) return null;
      pos = [v.x, v.y, v.z];
      if (wantDir) { robot.partMatrix(m.part.id, _pm); const dl = c.dir_local || [0, 0, 1]; _dv.set(dl[0], dl[1], dl[2]).transformDirection(_pm); dir = [_dv.x, _dv.y, _dv.z]; }
    }
    return { pos, dir };
  }

  // ---------- geometry build ----------
  let built = { calls: 0, tris: 0, ms: 0 };
  let classMeshes = [];
  function disposeChildren(g) {
    for (const o of g.children.slice()) { g.remove(o); if (o.geometry && o.geometry !== unitBox && o.geometry !== unitEdges && !o.userData.keepGeo) o.geometry.dispose(); if (o.isInstancedMesh) o.dispose(); }
  }

  function rebuild() {
    const t0 = performance.now();
    G = geomNow();
    resolve();
    disposeChildren(tubeGroup); disposeChildren(hwGroup);
    const buf = Object.fromEntries(CLASSES.map((k) => [k.id, { pos: [], nor: [], idx: [] }]));
    const markers = [];   // { pos, dir, size:[w,len,h], col }
    const tieMounts = [];
    for (const k of cables) {
      const fa = anchor(k.c.from, true), ta = anchor(k.c.to, true);
      if (!fa || !ta) { k.visible = false; k.pts = null; k.why = 'uç parçası yerleşimde yok (' + (!fa ? instOf(k.c.from) : instOf(k.c.to)) + ')'; continue; }
      k.visible = true; k.why = '';
      const pts = routeCable(k, fa.pos, ta.pos);
      k.pts = pts.dense; k.anchors = [fa.pos, ta.pos];
      tube(buf[k.cls], pts.dense, k.dia.d / 2, k.dia.d >= 3 ? 8 : 6);
      markers.push(plug(fa, k), plug(ta, k));
      for (const t of pts.ties) tieMounts.push(t);
      // branch conductors: thin lead from their own connector to the nearest trunk point
      for (const sb of k.stubs) {
        const a = anchor(sb.cid, true); if (!a) continue;
        const near = nearestOnPolyline(pts.dense, a.pos);
        const lead = sagged([a.pos, near], (k.dia.single || k.dia.d / 2) / 2);
        tube(buf[k.cls], lead, (k.dia.single || k.dia.d / 2) / 2, 6);
        markers.push(plug(a, k, true));
      }
    }
    let tris = 0, calls = 0;
    classMeshes = [];
    for (const kk of CLASSES) {
      const b = buf[kk.id]; if (!b.idx.length) continue;
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(b.pos, 3));
      g.setAttribute('normal', new THREE.Float32BufferAttribute(b.nor, 3));
      g.setIndex(b.idx);
      g.computeBoundingSphere();
      const m = new THREE.Mesh(g, mats[kk.id]); m.name = 'kablo:' + kk.id; m.castShadow = false; m.receiveShadow = false;
      m.raycast = () => {};
      tubeGroup.add(m); classMeshes.push(m); tris += b.idx.length / 3; calls++;
    }
    // connector plugs (one instanced call)
    if (markers.length) {
      const im = new THREE.InstancedMesh(unitBox, markerMat, markers.length); im.name = 'konnektörler'; im.raycast = () => {};
      const col = new THREE.Color();
      markers.forEach((mk, i) => { im.setMatrixAt(i, orientBox(mk.pos, mk.dir, mk.size)); im.setColorAt(i, col.set(mk.col)); });
      im.instanceMatrix.needsUpdate = true; if (im.instanceColor) im.instanceColor.needsUpdate = true;
      hwGroup.add(im); calls++; tris += markers.length * 12;
    }
    // fixed hardware (DIN rail, terminal blocks, fuse holders, glands) and tie mounts
    const r2 = buildHardware(tieMounts); calls += r2.calls; tris += r2.tris;
    built = { calls, tris: Math.round(tris), ms: +(performance.now() - t0).toFixed(2), markers: markers.length, ties: tieMounts.length };
    refreshHighlight();
    ctx.markDirty();
    return built;
  }

  function plug(a, k, small) {
    const kind = k.c.kind;
    const size = kind === 'usb' ? [12, 18, 6] : kind === 'phase' ? [12, 16, 10] : kind === 'power' ? (k.c.awg <= 14 ? [9, 14, 8] : [6, 10, 5]) : [3, 10, 3];
    const s = small ? [size[0] * 0.6, size[1] * 0.7, size[2] * 0.6] : size;
    const dir = a.dir || [0, 0, 1];
    return { pos: [a.pos[0] + dir[0] * s[1] / 2, a.pos[1] + dir[1] * s[1] / 2, a.pos[2] + dir[2] * s[1] / 2], dir, size: s, col: '#2b2b2b' };
  }
  const _ob = new THREE.Matrix4(), _up = new THREE.Vector3(0, 1, 0);
  function orientBox(pos, dir, size) {
    _dv.set(dir[0], dir[1], dir[2]); if (_dv.lengthSq() < 1e-9) _dv.set(0, 1, 0); _dv.normalize();
    _q.setFromUnitVectors(_up, _dv);
    return _ob.compose(_v.set(pos[0], pos[1], pos[2]), _q, new THREE.Vector3(size[0], size[1], size[2]));
  }

  // Displacement-blended route through the current anchors, with ties, sag and smoothing.
  function routeCable(k, aF, aT) {
    const pd = k.pd, n = pd.length;
    const mF = morph(pd[0]), mT = morph(pd[n - 1]);
    const dF = sub(aF, mF), dT = sub(aT, mT);
    const pins = [{ s: 0, d: dF }, ...k.pins.map((p) => ({ s: p.s, d: [0, 0, 0] })), { s: k.L, d: dT }].sort((a, b) => a.s - b.s);
    const disp = (s) => {
      for (let i = 1; i < pins.length; i++) if (s <= pins[i].s + 1e-6) { const a = pins[i - 1], b = pins[i], u = b.s > a.s ? (s - a.s) / (b.s - a.s) : 0; return lerp3(a.d, b.d, u); }
      return pins[pins.length - 1].d;
    };
    // supports: route vertices and ties in arc-length order
    const sup = [];
    for (let i = 0; i < n; i++) {
      const p = i === 0 ? aF.slice() : i === n - 1 ? aT.slice() : add(morph(pd[i]), disp(k.s[i]));
      sup.push({ s: k.s[i], p, tie: false });
    }
    const ties = [];
    for (const t of k.ties) {
      const p0 = pointAtS(pd, k.s, t.s), p = add(morph(p0), disp(t.s));
      sup.push({ s: t.s, p, tie: true, zone: t.zone }); ties.push({ p, zone: t.zone });
    }
    sup.sort((a, b) => a.s - b.s);
    // dense points with sag on free spans
    const e = k.c.awg <= 16 || k.c.kind === 'phase' ? 0.003 : 0.006;      // slack fraction (estimate)
    const dense = [];
    const rad = k.dia.d / 2;
    for (let i = 0; i < sup.length - 1; i++) {
      const A = sup[i].p, B = sup[i + 1].p, len = dist(A, B); if (len < 1e-6) continue;
      const lying = onFloor(A, rad) && onFloor(B, rad);
      const lh = Math.hypot(B[0] - A[0], B[1] - A[1]);
      const h = lying ? 0 : Math.min(20, lh * Math.sqrt(3 * e / 8));
      const m = Math.max(1, Math.ceil(len / 14));
      for (let j = 0; j < m; j++) { const u = j / m; const p = lerp3(A, B, u); p[2] -= h * 4 * u * (1 - u); dense.push(p); }
    }
    dense.push(sup[sup.length - 1].p.slice());
    smooth(dense, 3);
    for (const p of dense) clampFloor(p, rad);
    for (const t of ties) t.mount = tieMount(t);
    return { dense, ties };
  }
  function sagged(seg, rad) {
    const [A, B] = seg, len = dist(A, B), m = Math.max(2, Math.ceil(len / 10)), out = [];
    const h = Math.min(12, Math.hypot(B[0] - A[0], B[1] - A[1]) * 0.06);
    for (let j = 0; j <= m; j++) { const u = j / m, p = lerp3(A, B, u); p[2] -= h * 4 * u * (1 - u); clampFloor(p, rad); out.push(p); }
    return out;
  }
  function inBox(p) { return Math.abs(p[0]) <= G.cw / 2 - 5 && p[1] <= G.boxTop - 5 && p[1] >= G.boxBot + 5 && p[2] < G.boxZ1; }
  function onFloor(p, rad) { return inBox(p) && p[2] <= G.floorTop + rad + 12; }
  function clampFloor(p, rad) { if (inBox(p) && p[2] < G.floorTop + rad) p[2] = G.floorTop + rad; }

  // Tie mount position/orientation on the surface named by the tie zone.
  function tieMount(t) {
    const p = t.p;
    if (t.zone === 'güverte altı') return { pos: [p[0], p[1], G.boxZ1], rot: [Math.PI, 0, 0] };
    // under a 20x20 top profile (bottom face at boxZ1 - 20): tie base on the profile's lower slot face
    if (t.zone === 'profil altı') return { pos: [p[0], p[1], G.boxZ1 - 20], rot: [Math.PI, 0, 0] };
    if (t.zone === 'kutu duvarı') {
      const walls = [
        { d: Math.abs(p[0] - (-G.cw / 2 + 6)), pos: [-G.cw / 2 + 6, p[1], p[2]], rot: [0, Math.PI / 2, 0] },
        { d: Math.abs(p[0] - (G.cw / 2 - 6)), pos: [G.cw / 2 - 6, p[1], p[2]], rot: [0, -Math.PI / 2, 0] },
        { d: Math.abs(p[1] - (G.boxTop - 6)), pos: [p[0], G.boxTop - 6, p[2]], rot: [Math.PI / 2, 0, 0] },
        { d: Math.abs(p[1] - (G.boxBot + 6)), pos: [p[0], G.boxBot + 6, p[2]], rot: [-Math.PI / 2, 0, 0] }
      ].sort((a, b) => a.d - b.d);
      return { pos: walls[0].pos, rot: walls[0].rot };
    }
    return { pos: [p[0], p[1], G.floorTop], rot: [0, 0, 0] };
  }

  // ---------- fixed hardware: instanced per GLB primitive ----------
  function buildHardware(tieMounts) {
    let calls = 0, tris = 0;
    const groups = new Map();      // glb kind -> [Matrix4]
    for (const inst of W.instances) {
      if (inst.placement !== 'fixed' || !inst.k) continue;
      if (!extra.kinds.has(inst.k)) continue;
      if (!groups.has(inst.k)) groups.set(inst.k, []);
      groups.get(inst.k).push(fixedMatrix(inst, new THREE.Matrix4()));
    }
    if (tieMounts.length) {
      const L = [];
      for (const t of tieMounts) { const m = t.mount; _e.set(m.rot[0], m.rot[1], m.rot[2], 'XYZ'); L.push(new THREE.Matrix4().compose(_v.set(m.pos[0], m.pos[1], m.pos[2]), _q.setFromEuler(_e), new THREE.Vector3(1, 1, 1))); }
      groups.set('tiemount', L);
    }
    for (const [kind, mats4] of groups) {
      const prims = extra.prims(kind);
      for (const pr of prims) {
        const im = new THREE.InstancedMesh(pr.geo, pr.mat, mats4.length); im.name = 'donanım:' + kind; im.raycast = () => {};
        im.userData.keepGeo = true;
        mats4.forEach((m, i) => im.setMatrixAt(i, m));
        im.instanceMatrix.needsUpdate = true; im.castShadow = false; im.receiveShadow = true;
        hwGroup.add(im); calls++; tris += (pr.tris || 0) * mats4.length;
      }
    }
    // estimated parts without a placed model: hoverboard board (inside the shell), lidar USB adapter
    const proxies = [];
    const hb = INST.get('hbmb'); if (hb) { const bb = hb.glb_bbox_mm; proxies.push({ inst: hb, size: bb ? [bb.max[0] - bb.min[0], bb.max[1] - bb.min[1], bb.max[2] - bb.min[2]] : [160, 70, 25], col: '#2f6b3a' }); }
    const lu = INST.get('lidar_usb'); if (lu) proxies.push({ inst: lu, size: [26, 20, 5], col: '#3d5a80' });
    if (proxies.length) {
      const im = new THREE.InstancedMesh(unitBox, markerMat, proxies.length); im.name = 'tahmini parçalar'; im.raycast = () => {};
      const col = new THREE.Color();
      proxies.forEach((p, i) => { const o = fixedOrigin(p.inst); im.setMatrixAt(i, new THREE.Matrix4().compose(_v.set(o[0], o[1], o[2] + p.size[2] / 2), _q.identity(), new THREE.Vector3(...p.size))); im.setColorAt(i, col.set(p.col)); });
      im.instanceMatrix.needsUpdate = true; if (im.instanceColor) im.instanceColor.needsUpdate = true;
      hwGroup.add(im); calls++; tris += proxies.length * 12;
    }
    return { calls, tris };
  }

  // ---------- picking (analytic, robot frame) ----------
  const _ray = new THREE.Ray(), _inv = new THREE.Matrix4(), _a = new THREE.Vector3(), _b = new THREE.Vector3(), _pr = new THREE.Vector3(), _ps = new THREE.Vector3();
  // worldRay: THREE.Ray in world space; tolAt(distanceAlongRay) -> world tolerance (mm)
  function pick(worldRay, tolAt) {
    if (!group.visible) return null;
    robot.group.updateMatrixWorld(true);
    _inv.copy(robot.group.matrixWorld).invert();
    _ray.copy(worldRay).applyMatrix4(_inv);
    let best = null;
    for (const k of cables) {
      if (!k.visible || !k.pts) continue;
      const P = k.pts, r = k.dia.d / 2;
      for (let i = 0; i < P.length - 1; i++) {
        _a.set(P[i][0], P[i][1], P[i][2]); _b.set(P[i + 1][0], P[i + 1][1], P[i + 1][2]);
        const d2 = _ray.distanceSqToSegment(_a, _b, _pr, _ps);
        const t = _pr.distanceTo(_ray.origin), tol = r + tolAt(t);
        if (d2 <= tol * tol && (!best || t < best.t - 2)) best = { id: k.id, t, d: Math.sqrt(d2) };
      }
    }
    return best;
  }

  // ---------- highlights (separate overlay meshes, never tinted GLB materials) ----------
  let hoverId = null, selId = null, boxes = [];
  function refreshHighlight() {
    for (const o of hlGroup.children.slice()) { hlGroup.remove(o); if (o.geometry && o.geometry !== unitEdges) o.geometry.dispose(); }
    for (const [id, mat] of [[selId, selMat], [hoverId !== selId ? hoverId : null, hlMat]]) {
      const k = id && byId.get(id); if (!k || !k.visible || !k.pts) continue;
      const b = { pos: [], nor: null, idx: [] };
      tube(b, k.pts, Math.max(2.2, k.dia.d * 0.8), 8);
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(b.pos, 3)); g.setIndex(b.idx);
      const m = new THREE.Mesh(g, mat); m.renderOrder = 998; m.raycast = () => {}; hlGroup.add(m);
    }
    for (const bx of boxes) {
      const ls = new THREE.LineSegments(unitEdges, boxLineMat); ls.matrixAutoUpdate = false; ls.matrix.copy(bx); ls.renderOrder = 999; ls.raycast = () => {};
      hlGroup.add(ls);
    }
    ctx.markDirty();
  }
  function setHover(id) { if (id === hoverId) return; hoverId = id; refreshHighlight(); }
  function setSelected(id) { if (id === selId) return; selId = id; refreshHighlight(); }
  // boxes: [Matrix4 robot frame, unit box scaled to the part]
  function setBoxes(list) { boxes = list || []; refreshHighlight(); }

  // Oriented boxes (robot frame) of fixed instances whose catalogue id is k.
  function fixedBoxes(k) {
    const out = [];
    for (const inst of W.instances) {
      if (inst.placement !== 'fixed' || inst.k !== k) continue;
      const bb = inst.glb_bbox_mm; if (!bb) continue;
      const m = fixedMatrix(inst, new THREE.Matrix4());
      const c = [0, 1, 2].map((i) => (bb.min[i] + bb.max[i]) / 2), s = [0, 1, 2].map((i) => Math.max(2, bb.max[i] - bb.min[i]));
      out.push(m.multiply(new THREE.Matrix4().compose(_v.set(c[0], c[1], c[2]), _q.identity(), new THREE.Vector3(s[0], s[1], s[2]))));
    }
    return out;
  }

  // Max anchor error (mm) against wiring.json connectors[].robot, for connectors whose part sits at
  // its defaults() place (others moved legitimately). Used by selfTest and the report.
  function anchorCheck() {
    const geomOk = Object.keys(DEF_GEOM).every((k) => Math.abs(G[k] - DEF_GEOM[k]) < 0.01);
    let max = 0, n = 0, worst = null, skipped = 0;
    for (const c of W.connectors) {
      const m = match.get(c.inst); if (!m) { skipped++; continue; }
      if (!m.fixed) {
        const p = m.part, i = m.inst, rot = i.rot_deg || [0, 0, 0];
        const atDef = dist([p.x, p.y, p.z], i.centre_robot_mm) < 0.6 && Math.abs(p.rx - rot[0]) < 0.01 && Math.abs(p.ry - rot[1]) < 0.01 && Math.abs(p.rz - rot[2]) < 0.01 &&
          Math.abs(p.w - i.size_mm[0]) < 0.01 && Math.abs(p.l - i.size_mm[1]) < 0.01 && Math.abs(p.h - i.size_mm[2]) < 0.01;
        if (!atDef) { skipped++; continue; }
      } else if (!geomOk) { skipped++; continue; }
      const a = anchor(c.id); if (!a) { skipped++; continue; }
      const e = dist(a.pos, c.robot); n++;
      if (e > max) { max = e; worst = c.id; }
    }
    return { max_err_mm: +max.toFixed(3), checked: n, skipped, worst, base_default: geomOk };
  }

  function info(id) { return byId.get(id) || null; }

  return {
    group, cables, byId, CLASSES, rebuild, resolve, anchor, pick, setHover, setSelected, setBoxes, fixedBoxes, anchorCheck, info,
    get stats() { return built; }, get unmatched() { return unmatched.slice(); }, get ambiguous() { return ambiguous.slice(); },
    get hover() { return hoverId; }, get selected() { return selId; },
    dispose() { disposeChildren(tubeGroup); disposeChildren(hwGroup); disposeChildren(hlGroup); robot.group.remove(group); }
  };
}

// ---------- small vector helpers (arrays [x, y, z]) ----------
function dist(a, b) { return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]); }
function sub(a, b) { return [a[0] - b[0], a[1] - b[1], a[2] - b[2]]; }
function add(a, b) { return [a[0] + b[0], a[1] + b[1], a[2] + b[2]]; }
function lerp3(a, b, u) { return [a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u, a[2] + (b[2] - a[2]) * u]; }
function pointAtS(P, S, s) {
  for (let i = 1; i < P.length; i++) if (s <= S[i] + 1e-9) { const u = S[i] > S[i - 1] ? (s - S[i - 1]) / (S[i] - S[i - 1]) : 0; return lerp3(P[i - 1], P[i], u); }
  return P[P.length - 1].slice();
}
// arc length of the closest point on polyline P to q
function projectS(P, S, q) {
  let best = 0, bd = Infinity;
  for (let i = 0; i < P.length - 1; i++) {
    const a = P[i], b = P[i + 1], ab = sub(b, a), l2 = ab[0] * ab[0] + ab[1] * ab[1] + ab[2] * ab[2];
    const u = l2 > 0 ? Math.max(0, Math.min(1, ((q[0] - a[0]) * ab[0] + (q[1] - a[1]) * ab[1] + (q[2] - a[2]) * ab[2]) / l2)) : 0;
    const d = dist(lerp3(a, b, u), q);
    if (d < bd) { bd = d; best = S[i] + u * (S[i + 1] - S[i]); }
  }
  return best;
}
function nearestOnPolyline(P, q) {
  let best = P[0], bd = Infinity;
  for (let i = 0; i < P.length - 1; i++) {
    const a = P[i], b = P[i + 1], ab = sub(b, a), l2 = ab[0] * ab[0] + ab[1] * ab[1] + ab[2] * ab[2];
    const u = l2 > 0 ? Math.max(0, Math.min(1, ((q[0] - a[0]) * ab[0] + (q[1] - a[1]) * ab[1] + (q[2] - a[2]) * ab[2]) / l2)) : 0;
    const p = lerp3(a, b, u), d = dist(p, q);
    if (d < bd) { bd = d; best = p; }
  }
  return best;
}
// Laplacian smoothing; the two points at each end stay fixed so plugs keep their direction.
function smooth(P, iters) {
  if (P.length < 5) return;
  const tmp = P.map((p) => p.slice());
  for (let it = 0; it < iters; it++) {
    for (let i = 2; i < P.length - 2; i++) for (let k = 0; k < 3; k++) tmp[i][k] = P[i][k] + 0.5 * ((P[i - 1][k] + P[i + 1][k]) / 2 - P[i][k]);
    for (let i = 2; i < P.length - 2; i++) for (let k = 0; k < 3; k++) P[i][k] = tmp[i][k];
  }
}
// Sweep a circle of radius r along polyline P (parallel transport by projection) into buffer b.
export function tube(b, P, r, R) {
  if (!P || P.length < 2) return;
  const n = P.length, base = b.pos.length / 3;
  let nx = 0, ny = 0, nz = 0;
  for (let i = 0; i < n; i++) {
    const a = P[Math.max(0, i - 1)], c = P[Math.min(n - 1, i + 1)];
    let tx = c[0] - a[0], ty = c[1] - a[1], tz = c[2] - a[2];
    const tl = Math.hypot(tx, ty, tz) || 1; tx /= tl; ty /= tl; tz /= tl;
    if (i === 0) {
      // initial normal: any vector not parallel to the tangent
      const ax = Math.abs(tz) < 0.9 ? [0, 0, 1] : [1, 0, 0];
      nx = ty * ax[2] - tz * ax[1]; ny = tz * ax[0] - tx * ax[2]; nz = tx * ax[1] - ty * ax[0];
    } else {
      const d = nx * tx + ny * ty + nz * tz; nx -= d * tx; ny -= d * ty; nz -= d * tz;
    }
    let nl = Math.hypot(nx, ny, nz);
    if (nl < 1e-6) { const ax = Math.abs(tz) < 0.9 ? [0, 0, 1] : [1, 0, 0]; nx = ty * ax[2] - tz * ax[1]; ny = tz * ax[0] - tx * ax[2]; nz = tx * ax[1] - ty * ax[0]; nl = Math.hypot(nx, ny, nz) || 1; }
    nx /= nl; ny /= nl; nz /= nl;
    const bx = ty * nz - tz * ny, by = tz * nx - tx * nz, bz = tx * ny - ty * nx;
    const p = P[i];
    for (let j = 0; j < R; j++) {
      const th = 2 * Math.PI * j / R, cs = Math.cos(th), sn = Math.sin(th);
      const dx = nx * cs + bx * sn, dy = ny * cs + by * sn, dz = nz * cs + bz * sn;
      b.pos.push(p[0] + r * dx, p[1] + r * dy, p[2] + r * dz);
      if (b.nor) b.nor.push(dx, dy, dz);
    }
  }
  for (let i = 0; i < n - 1; i++) {
    for (let j = 0; j < R; j++) {
      const a = base + i * R + j, b2 = base + i * R + (j + 1) % R, c = a + R, d = b2 + R;
      b.idx.push(a, c, b2, b2, c, d);
    }
  }
}
