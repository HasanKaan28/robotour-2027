// sim/autonomy/viz.js
// Visual layer of the autonomy module (THREE only, no simulation logic, no RNG).
//   true pose = the robot model itself; estimated pose = blue arrow + 2σ ellipse; red line = estimate error
//   GNSS raw fixes (orange cloud), planned route (yellow), lookahead target (magenta), lidar obstacle points as
//   the stack sees them in its estimated frame (cyan), camera lane detection (green / orange / red lines on the
//   ground, drawn in layer 0 so the camera PiP shows them), state label above the robot.
// Overlay objects use layer 1 (core OVERLAY: main camera only); the lane lines stay in layer 0 (PiP too).
// Geometry is rebuilt from `frame` at ≤ 10 Hz and once after headless runs. 1 canvas texture.

const OVERLAY = 1;

export class Viz {
  constructor(ctx) {
    const T = ctx.THREE;
    this.ctx = ctx; this.T = T;
    this.g = new T.Group(); this.g.name = 'autonomy-viz'; this.g.visible = false;
    ctx.scene.add(this.g);
    this.show = { route: true, gnss: true, est: true, lidar: true, lane: true, label: true };
    const lineMat = (c, o) => new T.LineBasicMaterial({ color: c, transparent: true, opacity: o ?? 1, depthTest: false, toneMapped: false });
    const ptsMat = (c, s) => new T.PointsMaterial({ color: c, size: s, sizeAttenuation: false, depthTest: false, toneMapped: false });
    const buf = (n) => { const g = new T.BufferGeometry(); g.setAttribute('position', new T.BufferAttribute(new Float32Array(n * 3), 3)); g.setDrawRange(0, 0); return g; };
    const ov = (o, order) => { o.layers.set(OVERLAY); o.renderOrder = order || 10; o.frustumCulled = false; this.g.add(o); return o; };
    this.route = ov(new T.Line(buf(4000), lineMat('#f5c518', 0.95)), 11);
    this.gnss = ov(new T.Points(buf(600), ptsMat('#ff5a00', 6)), 12);
    this.lidar = ov(new T.Points(buf(560), ptsMat('#19d3e6', 3)), 12);
    this.err = ov(new T.Line(buf(2), lineMat('#e23b3b')), 13);
    this.look = ov(new T.Line(buf(2), lineMat('#d63cd6', 0.9)), 13);
    this.ell = ov(new T.LineLoop(buf(48), lineMat('#2f6fd6', 0.9)), 13);
    // estimated pose arrow (flat triangle, 600 mm long)
    const sh = new T.Shape(); sh.moveTo(0, 380); sh.lineTo(-170, -220); sh.lineTo(0, -120); sh.lineTo(170, -220); sh.closePath();
    this.arrow = ov(new T.Mesh(new T.ShapeGeometry(sh), new T.MeshBasicMaterial({ color: '#2f6fd6', transparent: true, opacity: 0.75, depthTest: false, toneMapped: false })), 14);
    this.tgt = ov(new T.Mesh(new T.SphereGeometry(70, 12, 8), new T.MeshBasicMaterial({ color: '#d63cd6', depthTest: false, toneMapped: false })), 14);
    // lane lines in layer 0 (seen by the camera PiP)
    // three flat strips (edges 50 mm wide, centre 25 mm), 18 vertices, so they stay visible in the small PiP
    this.laneMat = new T.MeshBasicMaterial({ color: '#2bd46a', toneMapped: false, transparent: true, opacity: 0.85, side: T.DoubleSide, polygonOffset: true, polygonOffsetFactor: -4, depthWrite: false });
    this.lane = new T.Mesh(buf(18), this.laneMat); this.lane.frustumCulled = false; this.lane.renderOrder = 9; this.g.add(this.lane);
    // state label
    this.cv = typeof document !== 'undefined' ? document.createElement('canvas') : null;
    if (this.cv) {
      this.cv.width = 512; this.cv.height = 96;
      this.tex = new T.CanvasTexture(this.cv); this.tex.colorSpace = T.SRGBColorSpace;
      this.label = ov(new T.Sprite(new T.SpriteMaterial({ map: this.tex, depthTest: false, toneMapped: false })), 20);
      this.label.scale.set(1150, 217, 1); this.labelText = '';   // ~1,2 m wide: readable in the follow view without hiding the robot
    }
  }

  setVisible(on) { this.g.visible = !!on; this.ctx.markDirty(); }
  toggle(key, on) { this.show[key] = !!on; this.ctx.markDirty(); }

  drawLabel(text, color) {
    if (!this.cv || text === this.labelText) return;
    this.labelText = text;
    const c = this.cv.getContext('2d'); c.clearRect(0, 0, 512, 96);
    c.fillStyle = 'rgba(20,30,44,.82)'; c.beginPath(); c.roundRect ? c.roundRect(4, 8, 504, 80, 16) : c.rect(4, 8, 504, 80); c.fill();
    c.fillStyle = color || '#ffffff'; c.font = '600 34px system-ui, sans-serif'; c.textAlign = 'center'; c.textBaseline = 'middle';
    c.fillText(text.length > 30 ? text.slice(0, 29) + '…' : text, 256, 49);
    this.tex.needsUpdate = true;
  }

  /**
   * @param d { truth: {x,y,yaw} mm, z0 mm, stack: Stack, sensors: SensorSuite, label, labelColor }
   */
  update(d) {
    const st = d.stack, e = st.ekf, z0 = d.z0 || 0, S = this.show;
    const setPts = (obj, arr, n, z) => {
      const a = obj.geometry.attributes.position.array, m = Math.min(n, a.length / 3);
      for (let i = 0; i < m; i++) { a[i * 3] = arr[i * 2] * 1000; a[i * 3 + 1] = arr[i * 2 + 1] * 1000; a[i * 3 + 2] = z; }
      obj.geometry.setDrawRange(0, m); obj.geometry.attributes.position.needsUpdate = true;
    };
    // route
    const r = st.route;
    this.route.visible = S.route && !!r;
    if (r) {
      const a = this.route.geometry.attributes.position.array, m = Math.min(r.n, 4000);
      for (let i = 0; i < m; i++) { a[i * 3] = r.pts[i][0] * 1000; a[i * 3 + 1] = r.pts[i][1] * 1000; a[i * 3 + 2] = z0 + 60; }
      this.route.geometry.setDrawRange(0, m); this.route.geometry.attributes.position.needsUpdate = true;
    }
    this.gnss.visible = S.gnss; setPts(this.gnss, st.gnssCloud, st.gnssN, z0 + 80);
    this.lidar.visible = S.lidar; setPts(this.lidar, st.obs, st.nObs, z0 + 400);
    const ok = e.ok && st.headingOk, x = e.x;
    this.arrow.visible = this.ell.visible = this.err.visible = S.est && e.ok;
    if (e.ok) {
      this.arrow.position.set(x[0] * 1000, x[1] * 1000, z0 + 70); this.arrow.rotation.set(0, 0, ok ? x[2] : 0);
      this.arrow.material.opacity = ok ? 0.75 : 0.3;
      // 2σ ellipse from the 2x2 position covariance
      const P = e.P, a = P[0], b = P[1], c = P[7], tr = (a + c) / 2, df = Math.sqrt(Math.max(0, (a - c) * (a - c) / 4 + b * b));
      const l1 = Math.sqrt(Math.max(1e-6, tr + df)) * 2000, l2 = Math.sqrt(Math.max(1e-6, tr - df)) * 2000, th = 0.5 * Math.atan2(2 * b, a - c);
      const E = this.ell.geometry.attributes.position.array;
      for (let i = 0; i < 48; i++) {
        const t = i / 48 * Math.PI * 2, u = l1 * Math.cos(t), v = l2 * Math.sin(t);
        E[i * 3] = x[0] * 1000 + u * Math.cos(th) - v * Math.sin(th); E[i * 3 + 1] = x[1] * 1000 + u * Math.sin(th) + v * Math.cos(th); E[i * 3 + 2] = z0 + 70;
      }
      this.ell.geometry.setDrawRange(0, 48); this.ell.geometry.attributes.position.needsUpdate = true;
      const R = this.err.geometry.attributes.position.array;
      R[0] = d.truth.x; R[1] = d.truth.y; R[2] = z0 + 90; R[3] = x[0] * 1000; R[4] = x[1] * 1000; R[5] = z0 + 90;
      this.err.geometry.setDrawRange(0, 2); this.err.geometry.attributes.position.needsUpdate = true;
    }
    // lookahead
    const tg = st.target;
    this.tgt.visible = this.look.visible = S.route && !!tg && ok && !!r;
    if (tg && e.ok) {
      this.tgt.position.set(tg.x * 1000, tg.y * 1000, z0 + 120);
      const L = this.look.geometry.attributes.position.array;
      L[0] = x[0] * 1000; L[1] = x[1] * 1000; L[2] = z0 + 120; L[3] = tg.x * 1000; L[4] = tg.y * 1000; L[5] = z0 + 120;
      this.look.geometry.setDrawRange(0, 2); this.look.geometry.attributes.position.needsUpdate = true;
    }
    // lane detection relative to the TRUE robot pose (what the camera saw), 0.6–3.5 m ahead
    const cam = d.sensors && d.sensors.out.camera;
    this.lane.visible = S.lane && !!cam && cam.width_m > 0;
    if (this.lane.visible) {
      const psi = d.truth.yaw, py = psi - cam.heading_err_deg * Math.PI / 180;   // detected path direction
      const fx = -Math.sin(py), fy = Math.cos(py), lx = -Math.cos(py), ly = -Math.sin(py);
      // centre point under the robot: robot is lateral_err left of the centre -> centre is lateral_err to the right
      const cx = d.truth.x / 1000 - lx * cam.lateral_err_m, cy = d.truth.y / 1000 - ly * cam.lateral_err_m;
      const h = cam.width_m / 2, A = this.lane.geometry.attributes.position.array;
      let k = 0;
      const put = (s, o) => { A[k++] = (cx + fx * s + lx * o) * 1000; A[k++] = (cy + fy * s + ly * o) * 1000; A[k++] = z0 + 12; };
      for (const [o, w] of [[-h, 0.025], [0, 0.0125], [h, 0.025]]) {
        put(0.6, o - w); put(3.5, o - w); put(3.5, o + w);
        put(0.6, o - w); put(3.5, o + w); put(0.6, o + w);
      }
      this.lane.geometry.setDrawRange(0, 18); this.lane.geometry.attributes.position.needsUpdate = true;
      this.laneMat.color.set(cam.fp ? '#e23b3b' : cam.mask_ok ? '#2bd46a' : '#f0a020');
    }
    if (this.label) {
      this.label.visible = S.label;
      this.label.position.set(d.truth.x, d.truth.y, z0 + 1700);
      this.drawLabel(d.label || '', d.labelColor);
    }
  }

  dispose() {
    this.g.traverse((o) => { if (o.geometry) o.geometry.dispose(); if (o.material) { if (o.material.map) o.material.map.dispose(); o.material.dispose(); } });
    this.ctx.scene.remove(this.g);
  }
}
