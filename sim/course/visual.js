// sim/course/visual.js: three.js scene of the Stromovka 2026 course.
//
// Built from the pure model (geo.js) on the first course activation and disposed on deactivation.
// Budget (sim/CONTRACT.md §6): ≤ 120 draw calls, ≤ 400k triangles, ≤ 12 procedural textures.
// This file uses 11 textures and about 22 draw calls:
//   ground (2), wood floor, playground, plaza, water, kerbs and banks, five path surfaces,
//   markings (polygon line, service area, zones, start box), props and buildings (one merged
//   mesh), tree trunks and crowns (instanced), blob shadows (instanced), QR boards.
// Ground layers are coplanar at z = 0 and ordered with polygonOffset (no z gaps that would
// z-fight at map distance). Path texture coordinates run along each way (metres).
// Textures are canvases drawn here; no image is downloaded. Nothing carries a logo.

import { encode as qrEncode } from './qr.js';
import { AREA } from './geo.js';

/* ------------------------------------------------------------------ deterministic noise for textures */
function hashRng(seed) { let s = seed >>> 0; return () => { s = (s + 0x6d2b79f5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
// tileable value noise, N px, `cells` lattice cells per tile
function vnoise(N, cells, seed) {
  const r = hashRng(seed), g = new Float32Array(cells * cells);
  for (let i = 0; i < g.length; i++) g[i] = r();
  const out = new Float32Array(N * N), at = (a, b) => g[(b % cells) * cells + (a % cells)];
  for (let y = 0; y < N; y++) {
    const fy = y / N * cells, y0 = Math.floor(fy), ty = fy - y0, sy = ty * ty * (3 - 2 * ty);
    for (let x = 0; x < N; x++) {
      const fx = x / N * cells, x0 = Math.floor(fx), tx = fx - x0, sx = tx * tx * (3 - 2 * tx);
      const a = at(x0, y0) + (at(x0 + 1, y0) - at(x0, y0)) * sx, b = at(x0, y0 + 1) + (at(x0 + 1, y0 + 1) - at(x0, y0 + 1)) * sx;
      out[y * N + x] = a + (b - a) * sy;
    }
  }
  return out;
}
function fbm(N, base, oct, seed) {
  const out = new Float32Array(N * N); let amp = 1, tot = 0;
  for (let o = 0; o < oct; o++) { const f = vnoise(N, base << o, seed + o * 101); for (let i = 0; i < out.length; i++) out[i] += f[i] * amp; tot += amp; amp *= 0.5; }
  for (let i = 0; i < out.length; i++) out[i] /= tot;
  return out;
}
const clamp8 = (v) => (v < 0 ? 0 : v > 255 ? 255 : v | 0);

/* ------------------------------------------------------------------ textures */
function makeTextures(THREE, renderer, lite) {
  const aniso = Math.min(8, renderer.capabilities.getMaxAnisotropy());
  const all = [];
  const canvasTex = (cv, { srgb = true, repeat = true } = {}) => {
    const t = new THREE.CanvasTexture(cv);
    if (srgb) t.colorSpace = THREE.SRGBColorSpace;
    if (repeat) t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.anisotropy = aniso; t.needsUpdate = true; all.push(t); return t;
  };
  const N = lite ? 256 : 512;
  const pix = (n, fn) => {
    const cv = document.createElement('canvas'); cv.width = cv.height = n;
    const c = cv.getContext('2d'), im = c.createImageData(n, n), d = im.data;
    fn(d, n, c);
    c.putImageData(im, 0, 0);
    return { cv, c };
  };
  // normal map from a height field (tileable central differences)
  const normalFrom = (h, n, strength) => pix(n, (d) => {
    for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
      const hl = h[y * n + (x + n - 1) % n], hr = h[y * n + (x + 1) % n], hu = h[((y + n - 1) % n) * n + x], hd = h[((y + 1) % n) * n + x];
      let nx = (hl - hr) * strength, ny = (hu - hd) * strength, nz = 1; const l = Math.hypot(nx, ny, nz); nx /= l; ny /= l; nz /= l;
      const i = (y * n + x) * 4; d[i] = (nx * 0.5 + 0.5) * 255; d[i + 1] = (ny * 0.5 + 0.5) * 255; d[i + 2] = (nz * 0.5 + 0.5) * 255; d[i + 3] = 255;
    }
  }).cv;

  const T = {};
  // 1. park lawn, tile 4 m: fine blades, clover and dry spots, two mowing stripes per tile (subtle)
  {
    const f = fbm(N, 6, 4, 11), r = hashRng(12);
    T.lawn = canvasTex(pix(N, (d) => {
      for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
        const i = y * N + x, blade = r(), stripe = x < N / 2 ? 1.025 : 0.975, dry = f[i] > 0.66 ? (f[i] - 0.66) * 2.2 : 0;
        const k = (0.78 + 0.22 * f[i] + (blade - 0.5) * 0.28) * stripe;
        d[i * 4] = clamp8((74 + dry * 70) * k); d[i * 4 + 1] = clamp8((112 + dry * 28) * k); d[i * 4 + 2] = clamp8((46 + dry * 8) * k); d[i * 4 + 3] = 255;
      }
    }).cv);
    T.lawn.repeat.set(1 / 4, 1 / 4);
  }
  // 2. woodland floor, tile 6 m: Stromovka's wooded parts are shaded park grass with bare soil
  //    patches and early-autumn leaf litter (19 September)
  {
    const f = fbm(N, 5, 4, 21), m = fbm(N, 3, 3, 22), r = hashRng(23);
    const { cv, c } = pix(N, (d) => {
      for (let i = 0; i < N * N; i++) {
        const soil = m[i] < 0.42 ? Math.min(1, (0.42 - m[i]) * 5) : 0, k = 0.74 + 0.32 * f[i] + (r() - 0.5) * 0.24;
        d[i * 4] = clamp8((64 * (1 - soil) + 98 * soil) * k); d[i * 4 + 1] = clamp8((92 * (1 - soil) + 80 * soil) * k); d[i * 4 + 2] = clamp8((42 * (1 - soil) + 56 * soil) * k); d[i * 4 + 3] = 255;
      }
    });
    const cols = ['#8a5a2b', '#a46a2c', '#6e4a2a', '#9b7a3a', '#5d4b2e', '#7a6a32'];
    for (let k = 0; k < N * 3; k++) {
      const x = r() * N, y = r() * N, a = r() * Math.PI, s = 1.2 + r() * 2.4;
      c.fillStyle = cols[(r() * cols.length) | 0]; c.globalAlpha = 0.55 + r() * 0.4;
      for (const dx of [0, -N, N]) for (const dy of [0, -N, N]) { c.beginPath(); c.ellipse(x + dx, y + dy, s, s * 0.55, a, 0, Math.PI * 2); c.fill(); }
    }
    c.globalAlpha = 1;
    T.wood = canvasTex(cv); T.wood.repeat.set(1 / 6, 1 / 6);
  }
  // 3. granite setts (Prague small cobbles ~ 9 cm), tile 1.5 m, with a height field for the normal map
  {
    const n = N, h = new Float32Array(n * n), r = hashRng(31), f = fbm(n, 8, 3, 32);
    const rowH = n / 16;                       // 16 rows per tile
    const { cv } = pix(n, (d) => {
      for (let i = 0; i < n * n; i++) { d[i * 4] = 86; d[i * 4 + 1] = 80; d[i * 4 + 2] = 70; d[i * 4 + 3] = 255; }   // joint: sand and soil
      for (let row = 0; row < 16; row++) {
        // stone widths of this row, scaled to fill the tile exactly (tileable)
        const ws = []; let tot = 0;
        while (tot < n) { const w = rowH * (0.85 + r() * 0.45); ws.push(w); tot += w; }
        const sc = n / tot, off = r() * n;
        let x0 = off;
        for (const w0 of ws) {
          const w = w0 * sc, g = 0.5 + r() * 0.2, warm = (r() - 0.5) * 10, jx = 1.6, jy = 1.6, rad = rowH * 0.22;
          for (let yy = Math.floor(row * rowH); yy < Math.floor((row + 1) * rowH); yy++) for (let xx = Math.floor(x0); xx < Math.floor(x0 + w); xx++) {
            const lx = xx - x0, ly = yy - row * rowH, ex = Math.min(lx, w - lx) - jx, ey = Math.min(ly, rowH - ly) - jy;
            if (ex < 0 || ey < 0) continue;
            if (ex < rad && ey < rad && Math.hypot(rad - ex, rad - ey) > rad) continue;
            const X = ((xx % n) + n) % n, i = yy * n + X;
            const dome = Math.min(1, Math.min(ex, ey) / (rowH * 0.3)), k = g * (0.86 + 0.28 * f[i]) * (0.9 + 0.1 * dome);
            d[i * 4] = clamp8(255 * k + warm); d[i * 4 + 1] = clamp8(250 * k); d[i * 4 + 2] = clamp8(242 * k - warm); h[i] = dome * (0.8 + 0.2 * f[i]);
          }
          x0 += w;
        }
      }
    });
    T.sett = canvasTex(cv); T.sett.repeat.set(1 / 1.5, 1 / 1.5);
    T.settN = canvasTex(normalFrom(h, n, 2.2), { srgb: false }); T.settN.repeat.set(1 / 1.5, 1 / 1.5);
  }
  // 4. asphalt (mid grey; ways tint it darker, concrete lighter), tile 3 m
  {
    const f = fbm(N, 6, 4, 41), r = hashRng(42);
    T.asphalt = canvasTex(pix(N, (d) => {
      for (let i = 0; i < N * N; i++) {
        const s = r(), spec = s > 0.985 ? 70 : s < 0.02 ? -40 : 0, v = 150 + (f[i] - 0.5) * 36 + (r() - 0.5) * 26 + spec;
        d[i * 4] = clamp8(v); d[i * 4 + 1] = clamp8(v); d[i * 4 + 2] = clamp8(v + 3); d[i * 4 + 3] = 255;
      }
    }).cv);
    T.asphalt.repeat.set(1 / 3, 1 / 3);
  }
  // 5. concrete pavers 20 × 10 cm in running bond, tile 1.6 m
  {
    const f = fbm(N, 8, 3, 51), r = hashRng(52), pw = N / 8, ph = N / 16;
    const tone = []; for (let k = 0; k < 16 * 8; k++) tone.push(0.88 + r() * 0.18);
    T.paving = canvasTex(pix(N, (d) => {
      for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
        const row = Math.floor(y / ph), xs = (x + (row % 2) * pw / 2) % N, col = Math.floor(xs / pw);
        const lx = xs - col * pw, ly = y - row * ph, joint = lx < 1.5 || ly < 1.5;
        const i = y * N + x, k = joint ? 0.55 : tone[row * 8 + col] * (0.9 + 0.2 * f[i]) + (r() - 0.5) * 0.06;
        d[i * 4] = clamp8(168 * k); d[i * 4 + 1] = clamp8(160 * k); d[i * 4 + 2] = clamp8(150 * k); d[i * 4 + 3] = 255;
      }
    }).cv);
    T.paving.repeat.set(1 / 1.6, 1 / 1.6);
  }
  // 6. water-bound gravel (Czech "mlat"), tile 2 m
  {
    const f = fbm(N, 6, 4, 61), r = hashRng(62);
    const { cv, c } = pix(N, (d) => {
      for (let i = 0; i < N * N; i++) { const k = 0.82 + 0.26 * f[i] + (r() - 0.5) * 0.18; d[i * 4] = clamp8(184 * k); d[i * 4 + 1] = clamp8(164 * k); d[i * 4 + 2] = clamp8(128 * k); d[i * 4 + 3] = 255; }
    });
    for (let k = 0; k < N * 5; k++) {
      const x = r() * N, y = r() * N, s = 0.8 + r() * 1.8, v = 120 + r() * 110 | 0;
      c.fillStyle = 'rgb(' + v + ',' + (v * 0.93 | 0) + ',' + (v * 0.8 | 0) + ')';
      for (const dx of [0, -N, N]) for (const dy of [0, -N, N]) { c.beginPath(); c.arc(x + dx, y + dy, s, 0, Math.PI * 2); c.fill(); }
    }
    T.gravel = canvasTex(cv); T.gravel.repeat.set(1 / 2, 1 / 2);
  }
  // 7. dirt path, tile 3 m: packed soil, ruts and a few grass tufts
  {
    const f = fbm(N, 5, 4, 71), g = fbm(N, 4, 3, 72), r = hashRng(73);
    T.dirt = canvasTex(pix(N, (d) => {
      for (let i = 0; i < N * N; i++) {
        const grass = g[i] > 0.62 ? Math.min(1, (g[i] - 0.62) * 5) * (r() > 0.4 ? 1 : 0.3) : 0, k = 0.8 + 0.3 * f[i] + (r() - 0.5) * 0.16;
        d[i * 4] = clamp8((126 * (1 - grass) + 80 * grass) * k); d[i * 4 + 1] = clamp8((102 * (1 - grass) + 112 * grass) * k); d[i * 4 + 2] = clamp8((74 * (1 - grass) + 50 * grass) * k); d[i * 4 + 3] = 255;
      }
    }).cv);
    T.dirt.repeat.set(1 / 3, 1 / 3);
  }
  // 8. water ripples (normal map), tile 6 m
  {
    const n = 256, h = fbm(n, 8, 4, 81);
    T.waterN = canvasTex(normalFrom(h, n, 1.6), { srgb: false }); T.waterN.repeat.set(1 / 6, 1 / 6);
  }
  // 9. soft blob for the static tree shadows
  {
    const n = 128, cv = document.createElement('canvas'); cv.width = cv.height = n;
    const c = cv.getContext('2d'), gr = c.createRadialGradient(n / 2, n / 2, 0, n / 2, n / 2, n / 2);
    gr.addColorStop(0, 'rgba(0,0,0,1)'); gr.addColorStop(0.55, 'rgba(0,0,0,0.8)'); gr.addColorStop(1, 'rgba(0,0,0,0)');
    c.fillStyle = gr; c.fillRect(0, 0, n, n);
    T.blob = canvasTex(cv, { repeat: false });
  }
  return { T, all };
}

/* ------------------------------------------------------------------ QR board atlas */
// 1024² atlas, 4 × 3 cells of 256 × 341 px; one board per cell (Home, 5 loading, 5 unloading).
export const ATLAS = { W: 1024, H: 1024, cols: 4, rows: 3, cw: 256, ch: 341 };
function makeAtlas(THREE, renderer, boards) {
  const cv = document.createElement('canvas'); cv.width = ATLAS.W; cv.height = ATLAS.H;
  const c = cv.getContext('2d');
  c.fillStyle = '#ffffff'; c.fillRect(0, 0, ATLAS.W, ATLAS.H);
  boards.forEach((b, i) => {
    const ox = (i % ATLAS.cols) * ATLAS.cw, oy = Math.floor(i / ATLAS.cols) * ATLAS.ch;
    c.fillStyle = '#f7f7f4'; c.fillRect(ox + 2, oy + 2, ATLAS.cw - 4, ATLAS.ch - 4);
    c.fillStyle = b.color; c.fillRect(ox + 2, oy + 2, ATLAS.cw - 4, 40);
    c.fillStyle = '#ffffff'; c.font = 'bold 21px system-ui, Arial, sans-serif'; c.textAlign = 'center'; c.textBaseline = 'middle';
    c.fillText(b.title, ox + ATLAS.cw / 2, oy + 23);
    const q = qrEncode(b.qr, { ecl: 'Q' }), mods = q.size + 8, px = Math.floor(222 / mods), side = px * mods;
    const qx = ox + Math.floor((ATLAS.cw - side) / 2), qy = oy + 50;
    c.fillStyle = '#ffffff'; c.fillRect(qx, qy, side, side);
    c.fillStyle = '#111111';
    for (let y = 0; y < q.size; y++) for (let x = 0; x < q.size; x++) if (q.get(x, y)) c.fillRect(qx + (x + 4) * px, qy + (y + 4) * px, px, px);
    c.fillStyle = '#222222'; c.font = 'bold 17px system-ui, Arial, sans-serif';
    c.fillText(b.sub, ox + ATLAS.cw / 2, qy + side + 18);
    c.font = '12px ui-monospace, Consolas, monospace'; c.fillStyle = '#444444';
    c.fillText(b.qr, ox + ATLAS.cw / 2, qy + side + 40);
    b.qrInfo = { version: q.version, ecl: q.ecl, mask: q.mask };
  });
  const t = new THREE.CanvasTexture(cv);
  t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());
  t.magFilter = THREE.NearestFilter; t.generateMipmaps = true; t.minFilter = THREE.LinearMipmapLinearFilter;
  return t;
}
// texture rectangle of board i (with v flipped for three.js UVs)
function atlasUV(i) {
  const x0 = (i % ATLAS.cols) * ATLAS.cw / ATLAS.W, x1 = x0 + ATLAS.cw / ATLAS.W;
  const yTop = Math.floor(i / ATLAS.cols) * ATLAS.ch / ATLAS.H, yBot = yTop + ATLAS.ch / ATLAS.H;
  return [x0, 1 - yBot, x1, 1 - yTop];
}

/* ------------------------------------------------------------------ geometry batches */
const NON_INDEXED = new WeakMap();   // CPU-side copies of the unit shapes (never uploaded)
// Non-indexed triangle soup with position, normal, colour, uv. Every static object of one
// material ends up in one BufferGeometry (one draw call).
class Batch {
  constructor() { this.p = []; this.n = []; this.c = []; this.uv = []; }
  get tris() { return this.p.length / 9; }
  // triangle a, b, c (each [x, y, z]), upward normal by default, colour [r, g, b], uv pairs optional
  tri(a, b, c, col, uva, uvb, uvc, nrm) {
    let nx, ny, nz;
    if (nrm) { [nx, ny, nz] = nrm; } else {
      const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2], vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
      nx = uy * vz - uz * vy; ny = uz * vx - ux * vz; nz = ux * vy - uy * vx; const l = Math.hypot(nx, ny, nz) || 1; nx /= l; ny /= l; nz /= l;
    }
    this.p.push(...a, ...b, ...c); this.n.push(nx, ny, nz, nx, ny, nz, nx, ny, nz);
    this.c.push(...col, ...col, ...col);
    this.uv.push(...(uva || [0, 0]), ...(uvb || [0, 0]), ...(uvc || [0, 0]));
  }
  // flat ground triangle at z, wound counter-clockwise seen from above
  gtri(ax, ay, bx, by, cx, cy, z, col, uvf) {
    if ((bx - ax) * (cy - ay) - (by - ay) * (cx - ax) < 0) { const tx = bx, ty = by; bx = cx; by = cy; cx = tx; cy = ty; }
    this.tri([ax, ay, z], [bx, by, z], [cx, cy, z], col, uvf && uvf(ax, ay), uvf && uvf(bx, by), uvf && uvf(cx, cy), [0, 0, 1]);
  }
  // add a three.js geometry with a matrix (positions/normals transformed), one colour
  geom(THREE, g, m, col) {
    let ni = NON_INDEXED.get(g);
    if (!ni) { ni = g.index ? g.toNonIndexed() : g; NON_INDEXED.set(g, ni); }
    const P = ni.attributes.position, Nn = ni.attributes.normal;
    const nm = new THREE.Matrix3().getNormalMatrix(m), v = new THREE.Vector3();
    for (let i = 0; i < P.count; i++) {
      v.fromBufferAttribute(P, i).applyMatrix4(m); this.p.push(v.x, v.y, v.z);
      v.fromBufferAttribute(Nn, i).applyMatrix3(nm).normalize(); this.n.push(v.x, v.y, v.z);
      this.c.push(...col); this.uv.push(0, 0);
    }
  }
  build(THREE) {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.p, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(this.n, 3));
    g.setAttribute('color', new THREE.Float32BufferAttribute(this.c, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(this.uv, 2));
    g.computeBoundingSphere(); g.computeBoundingBox();
    return g;
  }
}

// Ribbon along a polyline (mm) with round joints: per segment a quad, per vertex a disc fan.
// uv: (u = lateral offset, v = distance along the way), in metres; texture.repeat scales them.
function ribbon(B, pts, hw, col, z) {
  const fan = 10;
  let s = 0;
  for (let k = 0; k + 1 < pts.length; k++) {
    const [ax, ay] = pts[k], [bx, by] = pts[k + 1], L = Math.hypot(bx - ax, by - ay);
    if (L < 1) continue;
    const tx = (bx - ax) / L, ty = (by - ay) / L, nx = -ty, ny = tx;
    const s0 = s / 1000, s1 = (s + L) / 1000, u = hw / 1000;
    const p1 = [ax + nx * hw, ay + ny * hw, z], p2 = [ax - nx * hw, ay - ny * hw, z], p3 = [bx - nx * hw, by - ny * hw, z], p4 = [bx + nx * hw, by + ny * hw, z];
    const N = [0, 0, 1];
    B.tri(p2, p3, p4, col, [-u, s0], [-u, s1], [u, s1], N); B.tri(p2, p4, p1, col, [-u, s0], [u, s1], [u, s0], N);
    // joint fan at the start vertex (and at the final vertex), uv in this segment's frame
    const fanAt = (cx, cy, sv) => {
      for (let i = 0; i < fan; i++) {
        const a0 = i / fan * Math.PI * 2, a1 = (i + 1) / fan * Math.PI * 2;
        const o0x = Math.cos(a0) * hw, o0y = Math.sin(a0) * hw, o1x = Math.cos(a1) * hw, o1y = Math.sin(a1) * hw;
        const uv0 = [(o0x * nx + o0y * ny) / 1000, sv + (o0x * tx + o0y * ty) / 1000], uv1 = [(o1x * nx + o1y * ny) / 1000, sv + (o1x * tx + o1y * ty) / 1000];
        B.tri([cx, cy, z], [cx + o0x, cy + o0y, z], [cx + o1x, cy + o1y, z], col, [0, sv], uv0, uv1, N);
      }
    };
    fanAt(ax, ay, s0);
    if (k + 2 === pts.length) fanAt(bx, by, s1);
    s += L;
  }
}
const ptsOf = (flat) => { const a = []; for (let i = 0; i < flat.length; i += 2) a.push([flat[i], flat[i + 1]]); return a; };

// polygon (outer + holes, flat mm arrays) triangulated into a ground batch
function polyFill(THREE, B, outer, holes, col, z, uvScale) {
  const v2 = (f) => { const a = []; for (let i = 0; i < f.length; i += 2) a.push(new THREE.Vector2(f[i], f[i + 1])); return a; };
  const contour = v2(outer), hs = holes.map(v2);
  const tris = THREE.ShapeUtils.triangulateShape(contour, hs);
  const all = contour.concat(...hs);
  const uvf = (x, y) => [x / uvScale, y / uvScale];
  for (const [a, b, c] of tris) B.gtri(all[a].x, all[a].y, all[b].x, all[b].y, all[c].x, all[c].y, z, col, uvf);
}

/* ------------------------------------------------------------------ colour helpers */
const hex = (h) => { const n = parseInt(h.slice(1), 16); return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255].map((v) => Math.pow(v, 2.2)); };
const mulc = (c, k) => [c[0] * k, c[1] * k, c[2] * k];
const C = {
  wood: hex('#8a5a35'), iron: hex('#2b2f2c'), binGreen: hex('#2f4a35'), post: hex('#2c312e'), lantern: hex('#e9e3c9'), concrete: hex('#a9a59c'),
  white: hex('#ebebe8'), grey: hex('#8c8f91'), board: hex('#2e5d86'), stone: hex('#a39d90'), bronze: hex('#6b5a3e'), water: hex('#4d7587'),
  kiosk: hex('#d9d2c3'), roof: hex('#5b4a3a'), wall: hex('#d8d0bf'), roofGrey: hex('#6f6a64'), hedge: hex('#3f6b35'), fence: hex('#3a423c'),
  tent: hex('#e3e9f0'), tentEdge: hex('#2f5f8f'), orange: hex('#e8732a'), steel: hex('#5b6066'), dome: hex('#b9c2c6')
};

/* ------------------------------------------------------------------ the scene */
// opt: { renderer, lite, sun: [x, y, z] (direction towards the light), boards: [{ title, sub, qr, color }] }
export function buildVisual(THREE, M, opt) {
  const lite = !!opt.lite, renderer = opt.renderer;
  const group = new THREE.Group(); group.name = 'course';
  const owned = { geos: [], mats: [], texs: [] };
  const own = (x, kind) => { owned[kind].push(x); return x; };
  const { T, all } = makeTextures(THREE, renderer, lite);
  all.forEach((t) => own(t, 'texs'));
  const layerMat = (m, L) => { if (L) { m.polygonOffset = true; m.polygonOffsetFactor = -0.6 * L; m.polygonOffsetUnits = -3 * L; } return own(m, 'mats'); };
  const meshes = {};
  // visibility: a layer flag per base name, and map mode (camera far away) that swaps the
  // ground-scale markings for their wide "...Map" versions and hides small things
  const layerOn = { polygon: true, service: true, zones: true, start: true };
  let mapMode = false, lod = { props: true, trunks: true, boards: true, blobs: true };
  const applyVis = () => {
    for (const [name, m] of Object.entries(meshes)) {
      if (!m) continue;
      const isMap = name.endsWith('Map'), base = isMap ? name.slice(0, -3) : name;
      if (base in layerOn) m.visible = layerOn[base] && (isMap ? mapMode : !mapMode);
      else if (base in lod) m.visible = lod[base];
    }
  };
  const addMesh = (name, B, mat, o = {}) => {
    if (!B.tris) return null;
    const g = own(B.build(THREE), 'geos');
    const m = new THREE.Mesh(g, mat); m.name = 'course-' + name; m.matrixAutoUpdate = false;
    m.receiveShadow = o.receive !== false; m.castShadow = !!o.cast; if (o.order) m.renderOrder = o.order;
    group.add(m); meshes[name] = m; return m;
  };
  const std = (o) => new THREE.MeshStandardMaterial({ roughness: 0.92, metalness: 0, ...o });

  const [bx0, by0, bx1, by1] = M.bbox, MARG = 60000;
  const gx0 = bx0 - MARG, gx1 = bx1 + MARG, gy0 = by0 - MARG, gy1 = by1 + MARG;

  /* ---- ground: subdivided lawn with large-scale colour patches, plus a plain outer ring ---- */
  {
    const B = new Batch(), step = lite ? 20000 : 10000, nx = Math.ceil((gx1 - gx0) / step), ny = Math.ceil((gy1 - gy0) / step);
    const big = fbm(64, 4, 3, 91), r = hashRng(92);
    const colAt = (i, j) => { const v = big[((j * 7) % 64) * 64 + (i * 5) % 64], k = 0.84 + 0.2 * v + (r() - 0.5) * 0.04; return [k * (0.98 + 0.06 * v), k, k * (0.92 + 0.08 * (1 - v))]; };
    const cols = []; for (let j = 0; j <= ny; j++) for (let i = 0; i <= nx; i++) cols.push(colAt(i, j));
    const P = (i, j) => [gx0 + i * step, gy0 + j * step, 0];
    const uv = (p) => [p[0] / 1000, p[1] / 1000];
    for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
      const a = P(i, j), b = P(i + 1, j), c = P(i + 1, j + 1), d = P(i, j + 1);
      const ca = cols[j * (nx + 1) + i], cb = cols[j * (nx + 1) + i + 1], cc = cols[(j + 1) * (nx + 1) + i + 1], cd = cols[(j + 1) * (nx + 1) + i];
      // per-vertex colours: push the two triangles manually
      B.p.push(...a, ...b, ...c, ...a, ...c, ...d); for (let k = 0; k < 6; k++) B.n.push(0, 0, 1);
      B.c.push(...ca, ...cb, ...cc, ...ca, ...cc, ...cd); B.uv.push(...uv(a), ...uv(b), ...uv(c), ...uv(a), ...uv(c), ...uv(d));
    }
    // outer ring to the horizon (4 rectangles around the inner box)
    const R = 3000000, k = [0.8, 0.82, 0.76];
    const rect = (x0, y0, x1, y1) => { B.gtri(x0, y0, x1, y0, x1, y1, 0, k, (x, y) => [x / 1000, y / 1000]); B.gtri(x0, y0, x1, y1, x0, y1, 0, k, (x, y) => [x / 1000, y / 1000]); };
    rect(gx0 - R, gy0 - R, gx1 + R, gy0); rect(gx0 - R, gy1, gx1 + R, gy1 + R); rect(gx0 - R, gy0, gx0, gy1); rect(gx1, gy0, gx1 + R, gy1);
    addMesh('ground', B, layerMat(std({ map: T.lawn, vertexColors: true, roughness: 0.97 }), 0));
  }

  /* ---- areas ---- */
  {
    const wood = new Batch(), play = new Batch(), plaza = new Batch(), water = new Batch(), kerb = new Batch();
    for (const a of M.areas) {
      if (a.kind === 'wood') polyFill(THREE, wood, a.outer, a.holes, [1, 1, 1], 0, 1000);
      else if (a.kind === 'playground') polyFill(THREE, play, a.outer, a.holes, [1, 0.93, 0.8], 0, 1000);
      else if (a.kind === 'plaza') polyFill(THREE, plaza, a.outer, a.holes, [0.95, 0.95, 0.95], 0, 1000);
      else if (a.kind === 'water') {
        polyFill(THREE, water, a.outer, a.holes, [1, 1, 1], 0, 1000);
        // stone and mud bank along the shore (estimate: Stromovka ponds have soft and stone edges)
        const ring = ptsOf(a.outer); ring.push(ring[0]);
        ribbon(kerb, ring, 450, mulc(C.stone, 0.75), 0);
      }
    }
    addMesh('wood', wood, layerMat(std({ map: T.wood, vertexColors: true, roughness: 0.98 }), 1));
    addMesh('playground', play, layerMat(std({ map: T.gravel, vertexColors: true }), 2));
    addMesh('plaza', plaza, layerMat(std({ map: T.paving, vertexColors: true, roughness: 0.85 }), 3));
    addMesh('water', water, layerMat(std({ color: '#3f6470', roughness: 0.08, metalness: 0.1, normalMap: T.waterN, normalScale: new THREE.Vector2(0.35, 0.35), envMapIntensity: 1.2 }), 4));
    meshes._kerbBatch = kerb;
  }

  /* ---- paths: five surface groups + kerbs/edges underneath ---- */
  {
    const groups = { dirt: new Batch(), gravel: new Batch(), paving: new Batch(), asphalt: new Batch(), sett: new Batch() };
    const kerb = meshes._kerbBatch; delete meshes._kerbBatch;
    const tint = (w) => {
      if (w.cls === 'steps') return [0.72, 0.72, 0.74];
      if (w.cls === 'rail') return [0.62, 0.62, 0.64];
      if (w.surface === 'asphalt') return [0.42, 0.42, 0.43];
      if (w.surface === 'metal') return [0.5, 0.53, 0.58];
      if (w.surface === 'wood') return [0.8, 0.62, 0.45];
      if (w.surface === 'grass') return [0.7, 0.85, 0.6];
      if (w.surface === 'ground') return [0.92, 0.88, 0.85];
      if (w.surface === 'fine_gravel') return [1.04, 1.02, 1];
      return [1, 1, 1];
    };
    for (const w of M.ways) {
      if (w.cls === 'barrier' || w.cls === 'outline') continue;
      const g = w.cls === 'steps' ? 'paving' : w.cls === 'rail' ? 'gravel' : w.info.group;
      const pts = ptsOf(w.pts);
      ribbon(groups[g], pts, w.hw, tint(w), 0);
      // kerb (granite edge) for paved ways; a worn verge band for gravel and dirt (estimates)
      if (w.cls === 'drive' || w.cls === 'steps') {
        const paved = g === 'sett' || g === 'asphalt' || g === 'paving';
        ribbon(kerb, pts, w.hw + (paved ? 120 : 320), paved ? mulc(C.concrete, 0.95) : [0.36, 0.33, 0.22], 0);
      }
    }
    addMesh('kerb', kerb, layerMat(std({ vertexColors: true, roughness: 0.85 }), 5));
    addMesh('path-dirt', groups.dirt, layerMat(std({ map: T.dirt, vertexColors: true, roughness: 0.97 }), 6));
    addMesh('path-gravel', groups.gravel, layerMat(std({ map: T.gravel, vertexColors: true, roughness: 0.96 }), 7));
    addMesh('path-paving', groups.paving, layerMat(std({ map: T.paving, vertexColors: true, roughness: 0.86 }), 8));
    addMesh('path-asphalt', groups.asphalt, layerMat(std({ map: T.asphalt, vertexColors: true, roughness: 0.9 }), 9));
    addMesh('path-sett', groups.sett, layerMat(std({ map: T.sett, normalMap: T.settN, normalScale: new THREE.Vector2(0.9, 0.9), vertexColors: true, roughness: 0.8 }), 10));
  }

  /* ---- markings (visual aids; nothing of this is painted on the real ground) ---- */
  const markMat = layerMat(new THREE.MeshBasicMaterial({ vertexColors: true, toneMapped: false, fog: true }), 12);
  const dashed = (B, ring, hw, c1, c2, dash) => {
    // split the closed ring into dash pieces of alternating colours
    const pts = ring.concat([ring[0]]);
    let acc = 0, on = true, cur = [pts[0]];
    for (let k = 0; k + 1 < pts.length; k++) {
      let [ax, ay] = pts[k]; const [bx, by] = pts[k + 1];
      let L = Math.hypot(bx - ax, by - ay);
      while (L > 0) {
        const take = Math.min(L, dash - acc), f = take / L, nx = ax + (bx - ax) * f, ny = ay + (by - ay) * f;
        cur.push([nx, ny]); acc += take; L -= take; ax = nx; ay = ny;
        if (acc >= dash - 1e-6) { ribbon(B, cur, hw, on ? c1 : c2, 0); on = !on; acc = 0; cur = [[ax, ay]]; }
      }
    }
    if (cur.length > 1) ribbon(B, cur, hw, on ? c1 : c2, 0);
  };
  // each marking exists twice: ground scale and map scale (wide lines, shown from far away)
  for (const [suffix, k] of [['', 1], ['Map', 14]]) {
    const B = new Batch();
    dashed(B, M.polygon, 160 * k, [0.85, 0.08, 0.06], [0.97, 0.97, 0.95], 2500 * (k > 1 ? 5 : 1));
    addMesh('polygon' + suffix, B, markMat, { receive: false });
    const S = new Batch();
    dashed(S, M.serviceArea, 110 * (k > 1 ? 8 : 1), [0.95, 0.55, 0.08], [0.2, 0.2, 0.2], k > 1 ? 4000 : 1000);
    addMesh('service' + suffix, S, markMat, { receive: false });
  }
  {
    // map pin of the start (Home): white disc with a dark rim
    const B = new Batch(), disc = (cx, cy, r, col) => { const ring = []; for (let i = 0; i < 24; i++) { const a = i / 24 * Math.PI * 2; ring.push(cx + Math.cos(a) * r, cy + Math.sin(a) * r); } polyFill(THREE, B, ring, [], col, 0, 1000); };
    disc(M.home.x, M.home.y, 5200, [0.1, 0.1, 0.1]); disc(M.home.x, M.home.y, 3800, [0.97, 0.97, 0.97]);
    addMesh('startMap', B, markMat, { receive: false });
  }
  // start box: white tape 1.2 m × 1.6 m around Home, aligned with the path (visual aid)
  {
    const B = new Batch(), q = M.pathQuery(M.home.x, M.home.y), yaw = q && q.way ? q.tangentYaw : 0;
    const f = [-Math.sin(yaw), Math.cos(yaw)], l = [-Math.cos(yaw), -Math.sin(yaw)], hx = 600, hy = 800;
    const P = (a, b) => [M.home.x + l[0] * a + f[0] * b, M.home.y + l[1] * a + f[1] * b];
    ribbon(B, [P(-hx, -hy), P(hx, -hy), P(hx, hy), P(-hx, hy), P(-hx, -hy)], 30, [0.97, 0.97, 0.97], 0);
    ribbon(B, [P(-hx, 0), P(hx, 0)], 22, [0.97, 0.97, 0.97], 0);
    addMesh('start', B, markMat, { receive: false });
  }
  // goal zones: rebuilt by showRound (active round strong, the rest faint)
  let zoneRound = null;
  const buildZones = (rid) => {
    for (const nm of ['zones', 'zonesMap']) {
      const m = meshes[nm]; if (!m) continue;
      group.remove(m); m.geometry.dispose(); owned.geos = owned.geos.filter((g) => g !== m.geometry); delete meshes[nm];
    }
    zoneRound = rid;
    for (const [nm, k] of [['zones', 1], ['zonesMap', 10]]) {
      const B = new Batch();
      const circle = (z, col, hw) => {
        const ring = []; for (let i = 0; i < 64; i++) { const a = i / 64 * Math.PI * 2; ring.push([z.x + Math.cos(a) * z.radius_mm, z.y + Math.sin(a) * z.radius_mm]); }
        dashed(B, ring, hw * k, col, mulc(col, 0.35), k > 1 ? 4000 : 1500);
        if (k > 1) { const d = []; for (let i = 0; i < 20; i++) { const a = i / 20 * Math.PI * 2; d.push(z.x + Math.cos(a) * 3000, z.y + Math.sin(a) * 3000); } polyFill(THREE, B, d, [], col, 0, 1000); }
      };
      for (const rd of M.rounds) {
        if (rid != null && rd.id !== String(rid)) continue;
        circle(rd.loading, [0.12, 0.42, 0.95], rid != null ? 120 : 80);
        if (rd.unloading) circle(rd.unloading, [0.1, 0.75, 0.3], rid != null ? 120 : 80);
      }
      addMesh(nm, B, markMat, { receive: false });
    }
    applyVis();
  };

  /* ---- props and buildings: one merged mesh ---- */
  const unit = {
    box: own(new THREE.BoxGeometry(1, 1, 1), 'geos'),
    cyl8: own(new THREE.CylinderGeometry(0.5, 0.5, 1, 8).rotateX(Math.PI / 2), 'geos'),
    cyl16: own(new THREE.CylinderGeometry(0.5, 0.5, 1, 16).rotateX(Math.PI / 2), 'geos'),
    cone4: own(new THREE.ConeGeometry(Math.SQRT1_2, 1, 4, 1).rotateX(Math.PI / 2).rotateZ(Math.PI / 4), 'geos'),
    dome: own(new THREE.SphereGeometry(1, 20, 8, 0, Math.PI * 2, 0, Math.PI / 2).rotateX(Math.PI / 2), 'geos'),
    ball: own(new THREE.SphereGeometry(0.5, 8, 6), 'geos')
  };
  const props = new Batch(), m4 = new THREE.Matrix4(), q4 = new THREE.Quaternion(), e3 = new THREE.Euler(), v3 = new THREE.Vector3(), s3 = new THREE.Vector3();
  // place a unit shape: local offset (lx, ly, lz) in the prop frame (x right, y front, z up), size (w, l, h)
  const put = (g, X, Y, yaw, lx, ly, lz, w, l, h, col, rx = 0) => {
    const c = Math.cos(yaw), s = Math.sin(yaw);
    e3.set(rx, 0, yaw, 'ZXY'); q4.setFromEuler(e3);
    m4.compose(v3.set(X + lx * c - ly * s, Y + lx * s + ly * c, lz), q4, s3.set(w, l, h));
    props.geom(THREE, g, m4, col);
  };
  const B_ = unit.box, CY = unit.cyl8;
  for (const p of M.props) {
    const { x, y } = p, yaw = p.yaw || 0;
    switch (p.type) {
      case 'bench':
        for (const sx of [-780, 780]) put(B_, x, y, yaw, sx, -40, 230, 60, 520, 460, C.iron);
        for (const sy of [-150, -20, 110]) put(B_, x, y, yaw, 0, sy, 450, 1800, 110, 35, C.wood);
        for (const sz of [600, 730]) put(B_, x, y, yaw, 0, -250, sz, 1800, 30, 100, C.wood, -0.2);
        break;
      case 'bin': put(CY, x, y, 0, 0, 0, 425, 420, 420, 850, C.binGreen); put(CY, x, y, 0, 0, 0, 870, 460, 460, 40, C.iron); break;
      case 'lamp':
        put(CY, x, y, 0, 0, 0, 200, 260, 260, 400, C.post); put(CY, x, y, 0, 0, 0, 2200, 130, 130, 4000, C.post);
        put(B_, x, y, yaw, 0, 0, 4350, 320, 320, 420, C.lantern); put(unit.cone4, x, y, yaw, 0, 0, 4650, 420, 420, 220, C.post); break;
      case 'block': put(B_, x, y, 0, 0, 0, 250, 1000, 500, 500, C.concrete); break;
      case 'bollard': put(CY, x, y, 0, 0, 0, 450, 200, 200, 900, C.post); break;
      case 'flagpole': put(CY, x, y, 0, 0, 0, 4000, 110, 110, 8000, C.white); put(unit.ball, x, y, 0, 0, 0, 8050, 160, 160, 160, C.grey); break;
      case 'mast': put(CY, x, y, 0, 0, 0, 3500, 240, 240, 7000, C.grey); break;
      case 'sign': put(CY, x, y, 0, 0, 0, 1100, 80, 80, 2200, C.post); put(B_, x, y, yaw, 0, 0, 1800, 1000, 50, 700, C.board); break;
      case 'fountain': put(unit.cyl16, x, y, 0, 0, 0, 250, 3000, 3000, 500, C.stone); put(unit.cyl16, x, y, 0, 0, 0, 470, 2600, 2600, 60, C.water); break;
      case 'tap': put(CY, x, y, 0, 0, 0, 500, 250, 250, 1000, hex('#5a6a6e')); break;
      case 'plinth': put(B_, x, y, 0, 0, 0, 700, 1200, 1200, 1400, C.stone); put(CY, x, y, 0, 0, 0, 2000, 420, 420, 1200, C.bronze); break;
      case 'gatepost': put(CY, x, y, 0, 0, 0, 650, 220, 220, 1300, C.post); break;
      case 'kiosk':
        put(B_, x, y, yaw, 0, 0, 1350, 4000, 3000, 2700, C.kiosk); put(B_, x, y, yaw, 0, 0, 2780, 4400, 3400, 160, C.roof);
        put(B_, x, y, yaw, 0, 1700, 2300, 3600, 800, 60, hex('#2f6f4f'), -0.25); break;
      case 'toilet': put(B_, x, y, yaw, 0, 0, 1300, 3000, 2200, 2600, hex('#c9c4b8')); put(B_, x, y, yaw, 0, 0, 2680, 3300, 2500, 160, C.roofGrey); break;
      case 'bikerack': for (let k = -2; k <= 2; k++) put(B_, x, y, yaw, k * 600, 0, 400, 40, 700, 800, C.steel); break;
      case 'beertable':
        put(B_, x, y, yaw, 0, 0, 760, 2200, 500, 40, C.wood); put(B_, x, y, yaw, 0, 0, 370, 60, 400, 740, C.iron);
        for (const sy of [-550, 550]) { put(B_, x, y, yaw, 0, sy, 450, 2200, 250, 40, C.wood); put(B_, x, y, yaw, 0, sy, 215, 60, 200, 430, C.iron); }
        break;
      case 'tent': {
        for (const [a, b] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) put(CY, x, y, yaw, a * 1450, b * 1450, 1200, 45, 45, 2400, C.steel);
        put(unit.cone4, x, y, yaw, 0, 0, 2750, 3100, 3100, 700, C.tent);
        for (const [a, b, w, l] of [[0, -1, 3000, 20], [0, 1, 3000, 20], [-1, 0, 20, 3000], [1, 0, 20, 3000]]) put(B_, x, y, yaw, a * 1500, b * 1500, 2280, w, l, 240, C.tentEdge);
        put(B_, x, y, yaw, 0, -400, 740, 1800, 750, 30, hex('#e9e7e0'));
        for (const [a, b] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) put(B_, x, y, yaw, a * 850, -400 + b * 330, 370, 40, 40, 740, C.steel);
        break;
      }
      case 'qrstand':
        for (const sx of [-260, 260]) put(B_, x, y, yaw, sx, -60, 650, 40, 40, 1300, C.steel);
        put(B_, x, y, yaw, 0, -40, 1250, 660, 24, 880, hex('#d0d2d4'));
        break;
      case 'flag': put(CY, x, y, 0, 0, 0, 1100, 50, 50, 2200, C.steel); put(B_, x, y, yaw, 300, 0, 1950, 600, 8, 400, C.orange); put(unit.cone4, x, y, 0, 0, 0, 160, 420, 420, 320, C.orange); break;
      default: break;
    }
  }
  // rails of the tram/rail ways: two steel bars at standard gauge (1435 mm)
  for (const w of M.ways) {
    if (w.cls !== 'rail') continue;
    for (let k = 0; k + 3 < w.pts.length; k += 2) {
      const ax = w.pts[k], ay = w.pts[k + 1], bx = w.pts[k + 2], by = w.pts[k + 3], L = Math.hypot(bx - ax, by - ay); if (L < 10) continue;
      const yaw = Math.atan2(by - ay, bx - ax), nx = -(by - ay) / L, ny = (bx - ax) / L;
      for (const o of [-717, 717]) {
        e3.set(0, 0, yaw); q4.setFromEuler(e3); m4.compose(v3.set((ax + bx) / 2 + nx * o, (ay + by) / 2 + ny * o, 40), q4, s3.set(L, 70, 80)); props.geom(THREE, B_, m4, C.steel);
      }
    }
  }
  // barriers (already cut at path crossings in the model)
  for (const b of M.barriers) {
    const kind = b.kind;
    const H = kind === 'hedge' ? 1300 : kind === 'fence' ? 1500 : kind === 'retaining_wall' ? 900 : 1500;
    const Wd = kind === 'hedge' ? 800 : kind === 'fence' ? 40 : kind === 'retaining_wall' ? 500 : 400;
    const col = kind === 'hedge' ? C.hedge : kind === 'fence' ? C.fence : C.stone;
    for (let k = 0; k + 1 < b.pts.length; k++) {
      const [ax, ay] = b.pts[k], [bx, by] = b.pts[k + 1], L = Math.hypot(bx - ax, by - ay); if (L < 20) continue;
      const yaw = Math.atan2(by - ay, bx - ax);
      e3.set(0, 0, yaw); q4.setFromEuler(e3);
      if (kind === 'fence') {
        // see-through fence: two rails and posts every 2.5 m
        for (const zz of [300, 1450]) { m4.compose(v3.set((ax + bx) / 2, (ay + by) / 2, zz), q4, s3.set(L, 40, 50)); props.geom(THREE, B_, m4, col); }
        const n = Math.max(1, Math.round(L / 2500));
        for (let i = 0; i <= n; i++) { m4.compose(v3.set(ax + (bx - ax) * i / n, ay + (by - ay) * i / n, H / 2), q4, s3.set(60, 60, H)); props.geom(THREE, B_, m4, col); }
      } else { m4.compose(v3.set((ax + bx) / 2, (ay + by) / 2, H / 2), q4, s3.set(L + Wd * 0.5, Wd, H)); props.geom(THREE, B_, m4, col); }
    }
  }
  // buildings: walls + flat roof; the planetarium gets a dome (heights are estimates)
  for (const a of M.areas) {
    if (a.kind !== 'building') continue;
    const H = buildingHeight(a), ring = ptsOf(a.outer), n = ring.length;
    if (signedArea(ring) < 0) ring.reverse();   // counter-clockwise: outward normal is the right side of each edge
    const wallC = /Planet/.test(a.name) ? hex('#e4e1d8') : mulc(C.wall, 0.9 + 0.1 * ((a.i * 37) % 10) / 10);
    for (let i = 0; i < n; i++) {
      const [ax, ay] = ring[i], [bx, by] = ring[(i + 1) % n];
      const nrm = [by - ay, -(bx - ax), 0]; const l = Math.hypot(nrm[0], nrm[1]) || 1; nrm[0] /= l; nrm[1] /= l;
      const p1 = [ax, ay, 0], p2 = [bx, by, 0], p3 = [bx, by, H], p4 = [ax, ay, H];
      props.tri(p1, p2, p3, wallC, null, null, null, nrm); props.tri(p1, p3, p4, wallC, null, null, null, nrm);
    }
    polyFill(THREE, props, a.outer, a.holes, C.roofGrey, H, 1000);
    if (/Planet/.test(a.name)) {
      let cx = 0, cy = 0; ring.forEach((p) => { cx += p[0]; cy += p[1]; }); cx /= n; cy /= n;
      const R = Math.min(11500, Math.sqrt(a.area_m2 / Math.PI) * 1000 * 0.55);
      m4.compose(v3.set(cx, cy, H), q4.identity(), s3.set(R, R, R * 0.85)); props.geom(THREE, unit.dome, m4, C.dome);
    }
  }
  addMesh('props', props, own(std({ vertexColors: true, roughness: 0.8 }), 'mats'), { cast: true });

  /* ---- QR boards (atlas) ---- */
  const boards = opt.boards || [];
  if (boards.length) {
    const atlas = own(makeAtlas(THREE, renderer, boards), 'texs');
    const B = new Batch();
    const quad = (cx, cy, cz, yaw, w, h, bi) => {
      // the board faces local +y (forward of yaw); seen from the front, the viewer's right is -x
      const c = Math.cos(yaw), s = Math.sin(yaw), fx = -s, fy = c;
      const P = (rx, lz) => [cx - rx * c, cy - rx * s, cz + lz];
      const [u0, v0, u1, v1] = atlasUV(bi), N = [fx, fy, 0];
      const a = P(-w / 2, -h / 2), b = P(w / 2, -h / 2), cc = P(w / 2, h / 2), d = P(-w / 2, h / 2);
      // shift slightly in front of the backing board
      for (const p of [a, b, cc, d]) { p[0] += fx * 14; p[1] += fy * 14; }
      B.tri(a, b, cc, [1, 1, 1], [u0, v0], [u1, v0], [u1, v1], N); B.tri(a, cc, d, [1, 1, 1], [u0, v0], [u1, v1], [u0, v1], N);
    };
    // loading stands: the round's unloading QR (organiser's sheet at the loading zone)
    for (const st of M.stands) if (st.type === 'qrstand') {
      const bi = boards.findIndex((b) => b.id === st.board); if (bi < 0) continue;
      quad(st.x - Math.sin(st.yaw) * -40, st.y + Math.cos(st.yaw) * -40, 1250, st.yaw, 600, 800, bi);
    }
    // tent table: Home and the teams' loading QR sheets standing in a row
    if (M.tent) {
      const t = M.tent, ids = boards.map((b, i) => (b.id === 'H' || b.id[0] === 'L' ? i : -1)).filter((i) => i >= 0);
      const c = Math.cos(t.yaw), s = Math.sin(t.yaw);
      ids.forEach((bi, k) => {
        const lx = (k - (ids.length - 1) / 2) * 290, ly = -700;
        quad(t.x + lx * c - ly * s, t.y + lx * s + ly * c, 920, t.yaw, 260, 346, bi);
      });
    }
    const mat = own(std({ map: atlas, roughness: 0.6 }), 'mats');
    addMesh('boards', B, mat, { receive: false });
    meshes.boards.userData.boards = boards.map((b) => ({ id: b.id, qr: b.qr, ...b.qrInfo }));
  }

  /* ---- trees: instanced trunks and crowns, blob shadows ---- */
  const trees = M.trees, NT = trees.length;
  {
    const trunkG = own(new THREE.CylinderGeometry(0.42, 0.5, 1, 7, 1, true).rotateX(Math.PI / 2).translate(0, 0, 0.5), 'geos');
    const crownG = own(new THREE.IcosahedronGeometry(1, lite ? 0 : 1), 'geos');
    // irregular crowns: deterministic vertex jitter (same jitter for shared vertices), darker underside
    {
      const P = crownG.attributes.position, r = hashRng(101), seen = new Map(), cols = [];
      for (let i = 0; i < P.count; i++) {
        const key = P.getX(i).toFixed(3) + ',' + P.getY(i).toFixed(3) + ',' + P.getZ(i).toFixed(3);
        if (!seen.has(key)) seen.set(key, 0.84 + r() * 0.3);
        const k = seen.get(key); P.setXYZ(i, P.getX(i) * k, P.getY(i) * k, P.getZ(i) * k);
        const z = P.getZ(i), ao = 0.58 + 0.42 * Math.min(1, Math.max(0, (z + 1) / 1.6)); cols.push(ao, ao, ao);
      }
      crownG.setAttribute('color', new THREE.Float32BufferAttribute(cols, 3));
      // smooth, sphere-like shading: normal = direction from the crown centre
      const Nn = crownG.attributes.normal, v = new THREE.Vector3();
      for (let i = 0; i < P.count; i++) { v.fromBufferAttribute(P, i).normalize(); Nn.setXYZ(i, v.x, v.y, v.z); }
      Nn.needsUpdate = true;
    }
    const trunkM = own(std({ color: '#5a4c40', roughness: 0.95 }), 'mats');
    const crownM = own(std({ color: '#ffffff', vertexColors: true, roughness: 0.88 }), 'mats');
    const trunks = new THREE.InstancedMesh(trunkG, trunkM, NT), crowns = new THREE.InstancedMesh(crownG, crownM, NT);
    const col = new THREE.Color();
    trees.forEach((t, i) => {
      const crownH = t.h - t.crownBase;
      m4.compose(v3.set(t.x, t.y, 0), q4.identity(), s3.set(t.trunkD, t.trunkD, t.crownBase + crownH * 0.35)); trunks.setMatrixAt(i, m4);
      e3.set(0, 0, t.tone * 6.283); q4.setFromEuler(e3);
      m4.compose(v3.set(t.x, t.y, t.crownBase + crownH * 0.5), q4, s3.set(t.crownD / 2, t.crownD / 2 * (0.9 + 0.2 * t.tone), crownH / 2)); crowns.setMatrixAt(i, m4);
      // oak/lime/chestnut greens in September; derived and OSM trees use the same palette
      col.setRGB(0.16 + 0.1 * t.tone, 0.3 + 0.12 * (1 - t.tone), 0.11 + 0.05 * t.tone, THREE.SRGBColorSpace); crowns.setColorAt(i, col);
    });
    trunks.instanceMatrix.needsUpdate = crowns.instanceMatrix.needsUpdate = true; if (crowns.instanceColor) crowns.instanceColor.needsUpdate = true;
    trunks.computeBoundingSphere(); crowns.computeBoundingSphere();
    trunks.name = 'course-trunks'; crowns.name = 'course-crowns';
    trunks.receiveShadow = true;
    group.add(trunks, crowns); meshes.trunks = trunks; meshes.crowns = crowns;

    // static blob shadows under the crowns, offset away from the sun (core sun direction)
    const sun = opt.sun || [-0.37, -0.29, 0.88], sx = -sun[0] / sun[2], sy = -sun[1] / sun[2], ang = Math.atan2(sy, sx), stretch = 1 + Math.hypot(sx, sy) * 0.35;
    const blobG = own(new THREE.PlaneGeometry(1, 1), 'geos');
    const blobM = layerMat(new THREE.MeshBasicMaterial({ map: T.blob, color: '#000000', transparent: true, opacity: 0.42, depthWrite: false, fog: true }), 13);
    const blobs = new THREE.InstancedMesh(blobG, blobM, NT);
    e3.set(0, 0, ang); q4.setFromEuler(e3);
    trees.forEach((t, i) => {
      const hc = t.crownBase + (t.h - t.crownBase) * 0.5;
      m4.compose(v3.set(t.x + sx * hc, t.y + sy * hc, 0), q4, s3.set(t.crownD * 1.05 * stretch, t.crownD * 1.05, 1)); blobs.setMatrixAt(i, m4);
    });
    blobs.instanceMatrix.needsUpdate = true; blobs.computeBoundingSphere(); blobs.name = 'course-blobs'; blobs.renderOrder = 2;
    group.add(blobs); meshes.blobs = blobs;
  }

  buildZones(null);
  group.traverse((o) => { if (o.isMesh && !o.isInstancedMesh) o.updateMatrix(); });

  /* ---- api ---- */
  const triCount = () => {
    let t = 0;
    for (const m of Object.values(meshes)) {
      if (!m || !m.visible) continue;
      const g = m.geometry, n = (g.index ? g.index.count : g.attributes.position.count) / 3;
      t += n * (m.isInstancedMesh ? m.count : 1);
    }
    return Math.round(t);
  };
  return {
    group, meshes,
    textures: owned.texs.length,
    showRound(rid) { if (String(rid) !== String(zoneRound)) { buildZones(rid == null ? null : String(rid)); group.traverse((o) => { if (o.isMesh && !o.isInstancedMesh) o.updateMatrix(); }); } },
    // user layers: polygon | service | zones | start
    setLayer(name, on) { if (!(name in layerOn)) return false; layerOn[name] = !!on; applyVis(); return true; },
    // camera distance (mm): map mode beyond 150 m; props, trunks and boards hidden beyond 250 m
    setViewDistance(d) {
      const mm = d > 150000, nl = { props: d <= 250000, trunks: d <= 250000, boards: d <= 250000, blobs: d <= 1500000 };
      if (mm === mapMode && Object.keys(nl).every((k) => nl[k] === lod[k])) return;
      mapMode = mm; lod = nl; applyVis();
    },
    stats: () => ({ drawCalls: Object.values(meshes).filter((m) => m && m.visible).length, triangles: triCount(), textures: owned.texs.length, trees: NT, lite, mapMode }),
    // rendering-only animation (water ripples drift); dt in seconds
    animate(dt) { T.waterN.offset.x += dt * 0.012; T.waterN.offset.y += dt * 0.007; },
    dispose() {
      group.removeFromParent();
      for (const m of Object.values(meshes)) if (m && m.isInstancedMesh) m.dispose();
      owned.geos.forEach((g) => g.dispose()); owned.mats.forEach((m) => m.dispose()); owned.texs.forEach((t) => t.dispose());
      if (meshes.zones) meshes.zones.geometry.dispose();
    }
  };
}

function signedArea(ring) { let a = 0; for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) a += ring[j][0] * ring[i][1] - ring[i][0] * ring[j][1]; return a / 2; }

// Building heights (estimates; OSM has no height tags here): landmarks by name, else by footprint.
export function buildingHeight(a) {
  if (/Planet/.test(a.name)) return 9000;
  if (/Průmyslový palác/.test(a.name)) return 24000;
  if (/panorama/i.test(a.name)) return 12000;
  if (a.area_m2 > 1500) return 10000;
  if (a.area_m2 > 300) return 6500;
  return 4200;
}

export { AREA };
