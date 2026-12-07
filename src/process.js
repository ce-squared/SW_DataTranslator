// Classified LiDAR points -> clay context model.  Pure functions, no DOM: runs in the browser and in node.
// Input coordinates: x east, y north (local metres), z up.  Output meshes are Y-up for three.js: (x, z, -y).
import earcut from 'earcut';

export const ROOF_PRESETS = {
  fine: { planeTol: 0.25, minFacetArea: 3, mergeAngleDeg: 5, mergeGap: 0.25, mergeRms: 0.25 },
  medium: {},
  coarse: { planeTol: 0.6, minFacetArea: 15, mergeAngleDeg: 12, mergeGap: 0.7, mergeRms: 0.6 },
};
export const DEFAULTS = {
  cell: 0.5,          // m  working raster for ground + buildings
  vegCell: 1.0,       // m  raster for vegetation
  groundMesh: 1.0,    // m  terrain mesh spacing
  maxHag: 60,         // m  anything further above ground than this is noise
  bldMinH: 2.0,       // m  minimum roof height above ground
  bldMinArea: 8,      // m2 smaller roof patches dropped
  planeTol: 0.4,      // m  a return within this distance of a roof plane belongs to it
  roofMethod: 'points', nbrR: 1.25, roofRim: 0.7, regionAngleDeg: 15,
  mergeAngleDeg: 8,   // neighbouring facets whose pitch differs by less than this are one plane...
  mergeGap: 0.5,      // m  ...provided they meet within this height at their shared edge
  mergeRms: 0.4,      // m  ...and the merged plane still fits the returns this well
  flatRise: 0.6,      // m  a low-pitch facet is only levelled if it rises less than this end to end
  minPlaneArea: 3,    // m2 smallest patch that can start a roof plane
  minFacetArea: 8,    // m2 facets smaller than this are absorbed into a neighbour
  flatSlopeDeg: 4,    // roof planes flatter than this are made level (subject to flatRise)
  snapDist: 3,        // m  facet edges within this distance of where two roof planes cross are moved onto that line
  vegMode: 'trees',   // 'trees' = patches with high-vegetation returns, plus tree-like patches without (tall, porous); 'high' = only patches with high-vegetation returns; 'all'
  arcTol: 0.5,        // m  outline / ridge-line simplification
  verandahs: true,
  regularise: true, regulariseIoU: 0.85, // square up LiDAR-traced footprints where they are rectangular enough
  outlineMinCover: 0.3, // a supplied building outline needs LiDAR building returns over this share of its area to be built
  slabThickness: 0.3, // m  verandahs / balconies over the road are drawn as slabs this thick
  parapetMin: 0.3,    // m  wall tops are raised to parapet returns when they stand at least this far above the roof
  parapetThickness: 0.25, // m
  verandahMinDepth: 1.0, verandahMaxDepth: 6.5, verandahMaxDepthNoTitles: 4.5,   // m  with titles / LiDAR only (rear lean-tos read as canopies beyond 4.5 m)   // m  limits on the regularised verandah depth
  parapetCap: 2.5,    // m  ...and no more than this
  parapetMax: 3.0,    // m  'vegetation' returns on a building and less than this above its roof are parapets / roof structures
  planarVeg: true, planarVegRms: 0.10, planarVegMin: 3,   // 'vegetation' lying in one flat sheet (RMS m) over this many m2 is a roof
  treePatchMin: 8,    // m2 of a vegetation patch lying clear of buildings before the whole patch counts as a tree
  parapetFlatDeg: 12, // deg  roofs steeper than this need stronger evidence before a level parapet is drawn
  vegMinH: 2.0,       // m  vegetation returns lower than this are ignored (parked cars, shrubs)
  lowVegDropH: 2.5,   // m  vegetation cells no taller than this are removed (hedges, vans)
  treeMinH: 4.0,      // m  taller than this gets an under-canopy and trunk
  vegMinArea: 3,      // m2
  crownMinDist: 2.5,  // m  minimum spacing between tree tops
  embed: 0.3,         // m  walls and trunks pushed into the ground
  maxCells: 12e6,     // refuse rasters bigger than this (about 1.7 x 1.7 km at 0.5 m)
};

// ---------------------------------------------------------------- small raster toolkit
class MB {                                              // growable mesh buffer, emits Y-up
  constructor() { this.p = new Float32Array(3e4); this.i = new Uint32Array(3e4); this.np = 0; this.ni = 0; }
  v(x, y, z) { if (this.np + 3 > this.p.length) { const n = new Float32Array(this.p.length * 2); n.set(this.p); this.p = n; } const k = this.np; this.p[k] = x; this.p[k + 1] = z; this.p[k + 2] = -y; this.np += 3; return k / 3; }
  t(a, b, c) { if (this.ni + 3 > this.i.length) { const n = new Uint32Array(this.i.length * 2); n.set(this.i); this.i = n; } const k = this.ni; this.i[k] = a; this.i[k + 1] = b; this.i[k + 2] = c; this.ni += 3; }
  done() { return { pos: this.p.slice(0, this.np), idx: this.i.slice(0, this.ni) }; }
}
function dilate(m, W, H) { const o = new Uint8Array(W * H); for (let i = 0; i < H; i++) for (let j = 0; j < W; j++) { let v = 0; for (let a = Math.max(0, i - 1); a <= Math.min(H - 1, i + 1) && !v; a++) for (let b = Math.max(0, j - 1); b <= Math.min(W - 1, j + 1); b++) if (m[a * W + b]) { v = 1; break; } o[i * W + j] = v; } return o; }
function erode(m, W, H) { const o = new Uint8Array(W * H); for (let i = 1; i < H - 1; i++) for (let j = 1; j < W - 1; j++) { let v = 1; for (let a = i - 1; a <= i + 1 && v; a++) for (let b = j - 1; b <= j + 1; b++) if (!m[a * W + b]) { v = 0; break; } o[i * W + j] = v; } return o; }
const rep = (f, n, m, W, H) => { for (let k = 0; k < n; k++) m = f(m, W, H); return m; };
const closing = (m, W, H, n = 1) => rep(erode, n, rep(dilate, n, m, W, H), W, H);
const opening = (m, W, H, n = 1) => rep(dilate, n, rep(erode, n, m, W, H), W, H);
function fillHoles(m, W, H) {
  const out = new Uint8Array(W * H).fill(1), q = new Int32Array(W * H); let h = 0, t = 0;
  const push = (c) => { if (!m[c] && out[c]) { out[c] = 0; q[t++] = c; } };
  for (let j = 0; j < W; j++) { push(j); push((H - 1) * W + j); } for (let i = 0; i < H; i++) { push(i * W); push(i * W + W - 1); }
  while (h < t) { const c = q[h++], i = (c / W) | 0, j = c - i * W; if (j > 0) push(c - 1); if (j < W - 1) push(c + 1); if (i > 0) push(c - W); if (i < H - 1) push(c + W); }
  return out;
}
function label(m, W, H, eight = false) {                  // connected components; returns {lab, sizes}
  const lab = new Int32Array(W * H), q = new Int32Array(W * H), sizes = [0]; let n = 0;
  for (let s = 0; s < W * H; s++) {
    if (!m[s] || lab[s]) continue; n++; let h = 0, t = 0; q[t++] = s; lab[s] = n;
    while (h < t) {
      const c = q[h++], i = (c / W) | 0, j = c - i * W;
      for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) {
        if ((!a && !b) || (!eight && a && b)) continue; const y = i + a, x = j + b; if (y < 0 || x < 0 || y >= H || x >= W) continue;
        const k = y * W + x; if (m[k] && !lab[k]) { lab[k] = n; q[t++] = k; }
      }
    }
    sizes.push(t);
  }
  return { lab, sizes, n };
}
function removeSmall(m, W, H, minCells, eight = false) { const { lab, sizes } = label(m, W, H, eight); const o = new Uint8Array(W * H); for (let k = 0; k < W * H; k++) if (lab[k] && sizes[lab[k]] > minCells) o[k] = 1; return o; }
function nearestFill(v, valid, W, H) {                    // breadth-first nearest-value fill
  const o = Float32Array.from(v), done = Uint8Array.from(valid), q = new Int32Array(W * H); let h = 0, t = 0;
  for (let k = 0; k < W * H; k++) if (done[k]) q[t++] = k;
  while (h < t) { const c = q[h++], i = (c / W) | 0, j = c - i * W; const tryc = (k) => { if (!done[k]) { done[k] = 1; o[k] = o[c]; q[t++] = k; } }; if (j > 0) tryc(c - 1); if (j < W - 1) tryc(c + 1); if (i > 0) tryc(c - W); if (i < H - 1) tryc(c + W); }
  return o;
}
function pyramidFill(v, valid, W, H) {                    // smooth hole fill (push-pull)
  if (W <= 1 && H <= 1) return Float32Array.from(v);
  const w2 = (W + 1) >> 1, h2 = (H + 1) >> 1, cv = new Float32Array(w2 * h2), cn = new Float32Array(w2 * h2); let missing = 0;
  for (let i = 0; i < H; i++) for (let j = 0; j < W; j++) { const k = i * W + j; if (valid[k]) { const c = (i >> 1) * w2 + (j >> 1); cv[c] += v[k]; cn[c]++; } else missing++; }
  if (!missing) return Float32Array.from(v);
  const cval = new Uint8Array(w2 * h2); for (let c = 0; c < w2 * h2; c++) if (cn[c]) { cv[c] /= cn[c]; cval[c] = 1; }
  const cf = pyramidFill(cv, cval, w2, h2), o = Float32Array.from(v);
  for (let i = 0; i < H; i++) for (let j = 0; j < W; j++) {
    const k = i * W + j; if (valid[k]) continue;
    const gx = Math.min(Math.max((j - 0.5) / 2, 0), w2 - 1), gy = Math.min(Math.max((i - 0.5) / 2, 0), h2 - 1);
    const x0 = Math.floor(gx), y0 = Math.floor(gy), x1 = Math.min(x0 + 1, w2 - 1), y1 = Math.min(y0 + 1, h2 - 1), fx = gx - x0, fy = gy - y0;
    o[k] = cf[y0 * w2 + x0] * (1 - fx) * (1 - fy) + cf[y0 * w2 + x1] * fx * (1 - fy) + cf[y1 * w2 + x0] * (1 - fx) * fy + cf[y1 * w2 + x1] * fx * fy;
  }
  return o;
}
function medianFilter(v, W, H, r, only) {                 // (2r+1)^2 median, edge-clamped; optional mask of cells to compute
  const o = Float32Array.from(v), n = (2 * r + 1) ** 2, buf = new Float32Array(n);
  for (let i = 0; i < H; i++) for (let j = 0; j < W; j++) {
    if (only && !only[i * W + j]) continue; let k = 0;
    for (let a = -r; a <= r; a++) { const y = Math.min(H - 1, Math.max(0, i + a)) * W; for (let b = -r; b <= r; b++) buf[k++] = v[y + Math.min(W - 1, Math.max(0, j + b))]; }
    buf.sort(); o[i * W + j] = buf[n >> 1];
  }
  return o;
}
function gauss(v, W, H, sigma) {
  const r = Math.ceil(3 * sigma), ker = []; let s = 0; for (let k = -r; k <= r; k++) { const w = Math.exp(-k * k / (2 * sigma * sigma)); ker.push(w); s += w; }
  const tmp = new Float32Array(W * H), o = new Float32Array(W * H);
  for (let i = 0; i < H; i++) for (let j = 0; j < W; j++) { let a = 0; for (let k = -r; k <= r; k++) a += v[i * W + Math.min(W - 1, Math.max(0, j + k))] * ker[k + r]; tmp[i * W + j] = a / s; }
  for (let i = 0; i < H; i++) for (let j = 0; j < W; j++) { let a = 0; for (let k = -r; k <= r; k++) a += tmp[Math.min(H - 1, Math.max(0, i + k)) * W + j] * ker[k + r]; o[i * W + j] = a / s; }
  return o;
}
function chamfer(src, W, H) {                             // distance (cells) to nearest src cell
  const d = new Float32Array(W * H).fill(1e9), D = Math.SQRT2;
  for (let k = 0; k < W * H; k++) if (src[k]) d[k] = 0;
  for (let i = 0; i < H; i++) for (let j = 0; j < W; j++) { const k = i * W + j; let v = d[k]; if (j > 0) v = Math.min(v, d[k - 1] + 1); if (i > 0) { v = Math.min(v, d[k - W] + 1); if (j > 0) v = Math.min(v, d[k - W - 1] + D); if (j < W - 1) v = Math.min(v, d[k - W + 1] + D); } d[k] = v; }
  for (let i = H - 1; i >= 0; i--) for (let j = W - 1; j >= 0; j--) { const k = i * W + j; let v = d[k]; if (j < W - 1) v = Math.min(v, d[k + 1] + 1); if (i < H - 1) { v = Math.min(v, d[k + W] + 1); if (j < W - 1) v = Math.min(v, d[k + W + 1] + D); if (j > 0) v = Math.min(v, d[k + W - 1] + D); } d[k] = v; }
  return d;
}
function chamferIdx(src, W, H) {                           // distance (cells) to, and index of, the nearest src cell
  const d = new Float32Array(W * H).fill(1e9), ix = new Int32Array(W * H).fill(-1), D = Math.SQRT2;
  for (let k = 0; k < W * H; k++) if (src[k]) { d[k] = 0; ix[k] = k; }
  const rel = (k, q, w) => { if (d[q] + w < d[k]) { d[k] = d[q] + w; ix[k] = ix[q]; } };
  for (let i = 0; i < H; i++) for (let j = 0; j < W; j++) { const k = i * W + j; if (j > 0) rel(k, k - 1, 1); if (i > 0) { rel(k, k - W, 1); if (j > 0) rel(k, k - W - 1, D); if (j < W - 1) rel(k, k - W + 1, D); } }
  for (let i = H - 1; i >= 0; i--) for (let j = W - 1; j >= 0; j--) { const k = i * W + j; if (j < W - 1) rel(k, k + 1, 1); if (i < H - 1) { rel(k, k + W, 1); if (j < W - 1) rel(k, k + W + 1, D); if (j > 0) rel(k, k + W - 1, D); } }
  return { d, ix };
}
function dilate4(m, W, H, c, r) { const i = (c / W) | 0, j = c - i * W; for (let a = Math.max(0, i - r); a <= Math.min(H - 1, i + r); a++) for (let b = Math.max(0, j - r); b <= Math.min(W - 1, j + r); b++) if (m[a * W + b]) return true; return false; }
function bilinear(g, W, H, x, y, cell) {                  // values sit at cell centres
  const gx = Math.min(Math.max(x / cell - 0.5, 0), W - 1.001), gy = Math.min(Math.max(y / cell - 0.5, 0), H - 1.001);
  const j = gx | 0, i = gy | 0, fx = gx - j, fy = gy - i, k = i * W + j;
  return g[k] * (1 - fx) * (1 - fy) + g[k + 1] * fx * (1 - fy) + g[k + W] * (1 - fx) * fy + g[k + W + 1] * fx * fy;
}
function solvePlane(s) {                                  // least squares z = a x + b y + c from running sums
  const { n, x, y, z, xx, xy, yy, xz, yz } = s;
  const det = xx * (yy * n - y * y) - xy * (xy * n - y * x) + x * (xy * y - yy * x);
  if (Math.abs(det) < 1e-9) return null;
  const a = (xz * (yy * n - y * y) - xy * (yz * n - y * z) + x * (yz * y - yy * z)) / det;
  const b = (xx * (yz * n - z * y) - xz * (xy * n - y * x) + x * (xy * z - yz * x)) / det;
  const c = (xx * (yy * z - yz * y) - xy * (xy * z - yz * x) + xz * (xy * y - yy * x)) / det;
  return [a, b, c];
}
const newSums = () => ({ n: 0, x: 0, y: 0, z: 0, xx: 0, xy: 0, yy: 0, xz: 0, yz: 0, zz: 0 });
const addSum = (s, x, y, z) => { s.n++; s.x += x; s.y += y; s.z += z; s.xx += x * x; s.xy += x * y; s.yy += y * y; s.xz += x * z; s.yz += y * z; s.zz += z * z; };
const shiftSums = (s, dx, dy) => ({ n: s.n, z: s.z, zz: s.zz, x: s.x + s.n * dx, y: s.y + s.n * dy, xx: s.xx + 2 * dx * s.x + s.n * dx * dx, xy: s.xy + dx * s.y + dy * s.x + s.n * dx * dy, yy: s.yy + 2 * dy * s.y + s.n * dy * dy, xz: s.xz + dx * s.z, yz: s.yz + dy * s.z });
const plusSums = (a, b) => { const o = {}; for (const k in a) o[k] = a[k] + b[k]; return o; };

// polygons: [{rings: [Float64Array [x,y,...] in local metres]}]. Even-odd fill at cell centres. Returns 1-based polygon id per cell.
export function rasterise(polys, W, H, cell) {
  const out = new Int32Array(W * H);
  polys.forEach((poly, pi) => {
    let y0 = Infinity, y1 = -Infinity; for (const r of poly.rings) for (let k = 1; k < r.length; k += 2) { if (r[k] < y0) y0 = r[k]; if (r[k] > y1) y1 = r[k]; }
    for (let i = Math.max(0, Math.floor(y0 / cell - 0.5)); i <= Math.min(H - 1, Math.ceil(y1 / cell - 0.5)); i++) {
      const y = (i + 0.5) * cell, xs = [];
      for (const r of poly.rings) for (let n = r.length / 2, a = 0, b = n - 1; a < n; b = a++) { const ya = r[2 * a + 1], yb = r[2 * b + 1]; if ((ya > y) !== (yb > y)) xs.push(r[2 * a] + (y - ya) * (r[2 * b] - r[2 * a]) / (yb - ya)); }
      xs.sort((p, q) => p - q);
      for (let k = 0; k + 1 < xs.length; k += 2) for (let j = Math.max(0, Math.ceil(xs[k] / cell - 0.5)); j <= Math.min(W - 1, Math.floor(xs[k + 1] / cell - 0.5)); j++) out[i * W + j] = pi + 1;
    }
  });
  return out;
}

// ---------------------------------------------------------------- roof planes
// Every roof becomes a set of flat facets. A facet grows outward from a smooth patch for as long as returns stay
// within planeTol of its plane, so it stops at real changes in pitch (ridges, valleys) and at steps in height.
function segmentPlanes(mask, roof, W, H, P) {
  const solve = P.levelOnly ? (q) => (q.n ? [0, 0, q.z / q.n] : null) : solvePlane;
  const N = W * H, reg = new Int32Array(N), planes = [null], cell = P.cell;
  const pred = (p, j, i) => p.a * (j - p.j0) + p.b * (i - p.i0) + p.c;
  const resid = new Float32Array(N).fill(Infinity), seeds = [];
  for (let i = 1; i < H - 1; i++) for (let j = 1; j < W - 1; j++) {
    const k = i * W + j; if (!mask[k]) continue; const s = newSums();
    for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) { const q = k + a * W + b; if (mask[q]) addSum(s, b, a, roof[q]); }
    if (s.n < 6) continue; const f = solve(s); if (!f) continue; let r = 0;
    for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) { const q = k + a * W + b; if (mask[q]) r = Math.max(r, Math.abs(roof[q] - (f[0] * b + f[1] * a + f[2]))); }
    resid[k] = r; if (r < 0.1) seeds.push(k);
  }
  seeds.sort((a, b) => resid[a] - resid[b]);
  const q = new Int32Array(N), minCells = Math.max(6, Math.round(P.minPlaneArea / (cell * cell)));
  for (const seed of seeds) {
    if (reg[seed] !== 0) continue;
    const i0 = (seed / W) | 0, j0 = seed - i0 * W, id = planes.length, pl = { a: 0, b: 0, c: roof[seed], j0, i0 };
    { const s = newSums(); for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) { const k = seed + a * W + b; if (mask[k]) addSum(s, b, a, roof[k]); } const f = solve(s); if (f) { pl.a = f[0]; pl.b = f[1]; pl.c = f[2]; } }
    const s = newSums(); let h = 0, t = 0, refit = 12; q[t++] = seed; reg[seed] = id;
    while (h < t) {
      const c = q[h++], i = (c / W) | 0, j = c - i * W; addSum(s, j - j0, i - i0, roof[c]);
      if (s.n === refit) { const f = solve(s); if (f) { pl.a = f[0]; pl.b = f[1]; pl.c = f[2]; } refit *= 2; }
      const tryc = (k, jj, ii) => { if (mask[k] && reg[k] <= 0 && Math.abs(roof[k] - pred(pl, jj, ii)) < P.planeTol) { reg[k] = id; q[t++] = k; } };
      if (j > 0) tryc(c - 1, j - 1, i); if (j < W - 1) tryc(c + 1, j + 1, i); if (i > 0) tryc(c - W, j, i - 1); if (i < H - 1) tryc(c + W, j, i + 1);
    }
    if (t < minCells) { for (let k = 0; k < t; k++) reg[q[k]] = -1; continue; }
    const f = solve(s); if (f) { pl.a = f[0]; pl.b = f[1]; pl.c = f[2]; } planes.push(pl);
  }
  // leftovers: join the neighbouring facet that best explains them, otherwise become small level patches
  const NB = [-1, 1, -W, W];
  const adopt = (tol) => { for (let pass = 0; pass < 40; pass++) { const ch = []; for (let k = 0; k < N; k++) { if (!mask[k] || reg[k] > 0) continue; const i = (k / W) | 0, j = k - i * W; let best = 0, be = tol; for (const d of NB) { const n = k + d; if (n < 0 || n >= N || (d === 1 && j === W - 1) || (d === -1 && j === 0)) continue; const r = reg[n]; if (r > 0) { const e = Math.abs(roof[k] - pred(planes[r], j, i)); if (e < be) { be = e; best = r; } } } if (best) ch.push(k, best); } if (!ch.length) break; for (let c = 0; c < ch.length; c += 2) reg[ch[c]] = ch[c + 1]; } };
  adopt(0.5);
  { const left = new Uint8Array(N); for (let k = 0; k < N; k++) left[k] = mask[k] && reg[k] <= 0 ? 1 : 0;
    const { lab, sizes, n } = label(left, W, H); const minF = Math.round(P.minFacetArea / (cell * cell)); const vals = Array.from({ length: n + 1 }, () => []); const first = new Int32Array(n + 1).fill(-1);
    for (let k = 0; k < N; k++) if (lab[k]) { vals[lab[k]].push(roof[k]); if (first[lab[k]] < 0) first[lab[k]] = k; }
    const ids = new Int32Array(n + 1);
    for (let c = 1; c <= n; c++) if (sizes[c] >= minF) { vals[c].sort((a, b) => a - b); const k = first[c], i = (k / W) | 0; ids[c] = planes.length; planes.push({ a: 0, b: 0, c: vals[c][vals[c].length >> 1], j0: k - i * W, i0: i }); }
    for (let k = 0; k < N; k++) if (lab[k] && ids[lab[k]]) reg[k] = ids[lab[k]];
    adopt(Infinity);
    for (let k = 0; k < N; k++) if (mask[k] && reg[k] <= 0) { const i = (k / W) | 0; reg[k] = planes.length; planes.push({ a: 0, b: 0, c: roof[k], j0: k - i * W, i0: i }); adopt(Infinity); }
  }
  const slopeOK = (f) => f && Math.hypot(f[0], f[1]) / cell < 3;
  const refitAll = () => { const S = planes.map(() => newSums()); for (let k = 0; k < N; k++) { const r = reg[k]; if (r > 0) { const i = (k / W) | 0, j = k - i * W, p = planes[r]; addSum(S[r], j - p.j0, i - p.i0, roof[k]); } } for (let r = 1; r < planes.length; r++) { const s = S[r], p = planes[r]; p.n = s.n; p.S = s; if (!s.n) continue; const f = s.n >= 6 ? solve(s) : null; if (slopeOK(f)) { p.a = f[0]; p.b = f[1]; p.c = f[2]; } else { p.a = 0; p.b = 0; p.c = s.z / s.n; } } };
  refitAll();
  // Merge neighbours that are really one roof plane. Best-matching pairs first; a merge only stands if the
  // combined plane still fits the returns, which stops a curved roof collapsing into a single flat sheet.
  const cosMax = Math.cos(P.mergeAngleDeg * Math.PI / 180), sliver = Math.round(P.minFacetArea / (cell * cell));
  const merge = () => {
    const par = planes.map((_, i) => i), find = (x) => { while (par[x] !== x) { par[x] = par[par[x]]; x = par[x]; } return x; };
    const adj = new Map();
    for (let i = 0; i < H; i++) for (let j = 0; j < W; j++) { const k = i * W + j, A = reg[k]; if (A <= 0) continue; for (const [d, jj, ii] of [[1, j + 1, i], [W, j, i + 1]]) { if (jj >= W || ii >= H) continue; const B = reg[k + d]; if (B <= 0 || B === A) continue; const lo = Math.min(A, B), hi = Math.max(A, B), key = lo * 1e7 + hi; let e = adj.get(key); if (!e) { e = { lo, hi, n: 0, d: 0 }; adj.set(key, e); } e.n++; e.d += Math.abs(pred(planes[A], j, i) - pred(planes[B], j, i)) + Math.abs(pred(planes[A], jj, ii) - pred(planes[B], jj, ii)); } }
    const edges = [...adj.values()]; for (const e of edges) e.gap = e.d / (2 * e.n); edges.sort((p, q) => p.gap - q.gap);
    let merged = 0;
    const join = (a, b, f, comb) => { const A = planes[a]; par[b] = a; A.S = comb; A.n = comb.n; if (f) { A.a = f[0]; A.b = f[1]; A.c = f[2]; } merged++; };
    for (const e of edges) {
      const a = find(e.lo), b = find(e.hi); if (a === b) continue; const A = planes[a], B = planes[b];
      const comb = plusSums(A.S, shiftSums(B.S, B.j0 - A.j0, B.i0 - A.i0));
      if (Math.min(A.n, B.n) < sliver) { const [big, small] = A.n >= B.n ? [a, b] : [b, a], G = planes[big], Sm = planes[small]; join(big, small, null, plusSums(G.S, shiftSums(Sm.S, Sm.j0 - G.j0, Sm.i0 - G.i0))); continue; }      // slivers are absorbed whole
      if (e.n < 2 || e.gap > P.mergeGap) continue;
      const cos = (A.a * B.a + A.b * B.b + cell * cell) / (Math.hypot(A.a, A.b, cell) * Math.hypot(B.a, B.b, cell)); if (cos < cosMax) continue;
      const f = solve(comb); if (!slopeOK(f)) continue;
      const rss = comb.zz - f[0] * comb.xz - f[1] * comb.yz - f[2] * comb.z; if (Math.sqrt(Math.max(0, rss) / comb.n) > P.mergeRms) continue;
      join(a, b, f, comb);
    }
    if (merged) { for (let k = 0; k < N; k++) if (reg[k] > 0) reg[k] = find(reg[k]); refitAll(); }
    return merged;
  };
  for (let r = 0; r < 8; r++) if (!merge()) break;
  // level low-pitch facets, unless they are long enough for that pitch to add up to a real height difference
  const tanFlat = Math.tan(P.flatSlopeDeg * Math.PI / 180), lo = new Float32Array(planes.length).fill(1e9), hi = new Float32Array(planes.length).fill(-1e9); let count = 0;
  for (let k = 0; k < N; k++) { const r = reg[k]; if (r > 0) { const i = (k / W) | 0, v = pred(planes[r], k - i * W, i); if (v < lo[r]) lo[r] = v; if (v > hi[r]) hi[r] = v; } }
  for (let r = 1; r < planes.length; r++) { const p = planes[r]; if (!p.n) continue; count++; if (Math.hypot(p.a, p.b) / cell < tanFlat && hi[r] - lo[r] < P.flatRise) { p.a = 0; p.b = 0; p.c = p.S.z / p.S.n; } }
  // Ridges and valleys: where two facets belong to the same roof surface, the true edge between them is the line
  // where their planes cross. Move the raster boundary onto that line so ridges come out straight and without steps.
  const NB4 = [[-1, -1, 0], [1, 1, 0], [-W, 0, -1], [W, 0, 1]];
  for (let it = 0, lim = Math.ceil(P.snapDist / cell) + 2; it < lim; it++) {
    const adj = new Map();
    for (let i = 0; i < H; i++) for (let j = 0; j < W; j++) { const k = i * W + j, A = reg[k]; if (A <= 0) continue; for (const [d, jj, ii] of [[1, j + 1, i], [W, j, i + 1]]) { if (jj >= W || ii >= H) continue; const B = reg[k + d]; if (B <= 0 || B === A) continue; const lo2 = Math.min(A, B), hi2 = Math.max(A, B), key = lo2 * 1e7 + hi2; let e = adj.get(key); if (!e) { e = { lo: lo2, hi: hi2, n: 0, d: 0 }; adj.set(key, e); } e.n++; e.d += Math.abs(pred(planes[A], j + 0.5 * (jj - j), i + 0.5 * (ii - i)) - pred(planes[B], j + 0.5 * (jj - j), i + 0.5 * (ii - i))); } }
    const rule = new Map();
    for (const [key, e] of adj) {
      const A = planes[e.lo], B = planes[e.hi]; if (e.n < 3 || !A.n || !B.n) continue;
      const grad = Math.hypot(A.a - B.a, A.b - B.b) / cell; if (grad < 0.06) continue;                 // near-parallel: a step, not a ridge
      if ((e.d / e.n) / grad > P.snapDist) continue;                                                // boundary is far from where the planes cross
      const ca = [A.j0 + A.S.x / A.S.n, A.i0 + A.S.y / A.S.n], cb2 = [B.j0 + B.S.x / B.S.n, B.i0 + B.S.y / B.S.n];
      const dA = pred(B, ca[0], ca[1]) - pred(A, ca[0], ca[1]), dB = pred(A, cb2[0], cb2[1]) - pred(B, cb2[0], cb2[1]);
      if (dA > 0 && dB > 0) rule.set(key, -1); else if (dA < 0 && dB < 0) rule.set(key, 1);       // ridge: lower plane wins; valley: higher wins
    }
    if (!rule.size) break; const ch = [];
    for (let i = 0; i < H; i++) for (let j = 0; j < W; j++) { const k = i * W + j, A = reg[k]; if (A <= 0) continue; for (const [d, dj, di] of NB4) { const jj = j + dj, ii = i + di; if (jj < 0 || ii < 0 || jj >= W || ii >= H) continue; const B = reg[k + d]; if (B <= 0 || B === A) continue; const r = rule.get(Math.min(A, B) * 1e7 + Math.max(A, B)); if (!r) continue; const pa = pred(planes[A], j, i), pb = pred(planes[B], j, i); if (((r < 0 && pb < pa - 0.02) || (r > 0 && pb > pa + 0.02)) && Math.abs(roof[k] - pb) < 1.0) { ch.push(k, B); break; } } }
    if (!ch.length) break; for (let c = 0; c < ch.length; c += 2) reg[ch[c]] = ch[c + 1];
  }
  { const cnt = new Int32Array(planes.length); for (let k = 0; k < N; k++) if (reg[k] > 0) cnt[reg[k]]++; count = 0; for (let r = 1; r < planes.length; r++) { planes[r].n = cnt[r]; if (cnt[r]) count++; } }
  return { reg, planes, count, pred };
}

// ---------------------------------------------------------------- roof planes from the LiDAR returns themselves
// The returns are the measurement, so planes are found and fitted on the points, not on a gap-filled grid:
//  1. every return gets a local surface normal from its neighbours within nbrR;
//  2. planes grow outward from the smoothest returns while neighbours agree in direction and lie on the plane;
//  3. returns within roofRim of the wall line (parapets, gutters, wall hits) never start or extend a plane;
//  4. each footprint cell takes the plane its nearby returns belong to, so every plane reaches the walls;
//  5. near-identical neighbouring planes merge, near-flat ones level, and ridges/valleys move to where planes cross.
// Output matches segmentPlanes: a label raster plus planes in cell units, pred(p, j, i) = a(j-j0) + b(i-i0) + c.
function segmentPlanesPts(mask, roof, W, H, P, px, py, pz) {
  const cell = P.cell, N = W * H, n = px.length, r = P.nbrR, r2 = r * r, tol = P.regionTol ?? P.planeTol * 0.5;
  const cosMaxN = Math.cos(P.regionAngleDeg * Math.PI / 180);
  const comp = label(mask, W, H, true).lab;
  const inv = new Uint8Array(N); for (let k = 0; k < N; k++) inv[k] = mask[k] ? 0 : 1;
  const dOut = chamfer(inv, W, H), rimC = P.roofRim / cell;
  const pc = new Int32Array(n), pcomp = new Int32Array(n), rim = new Uint8Array(n);
  for (let q = 0; q < n; q++) { const k = Math.min(H - 1, (py[q] / cell) | 0) * W + Math.min(W - 1, (px[q] / cell) | 0); pc[q] = k; pcomp[q] = comp[k]; rim[q] = dOut[k] < rimC ? 1 : 0; }
  // spatial hash
  const HW = Math.ceil(W * cell / r) + 1, HH = Math.ceil(H * cell / r) + 1, hstart = new Int32Array(HW * HH + 1), hidx = new Int32Array(n), hcell = new Int32Array(n);
  for (let q = 0; q < n; q++) { hcell[q] = ((py[q] / r) | 0) * HW + ((px[q] / r) | 0); hstart[hcell[q] + 1]++; }
  for (let h = 0; h < HW * HH; h++) hstart[h + 1] += hstart[h];
  { const f = hstart.slice(0, HW * HH); for (let q = 0; q < n; q++) hidx[f[hcell[q]]++] = q; }
  const nb = new Int32Array(256);
  const neighbours = (q) => { let m = 0; const hx = (px[q] / r) | 0, hy = (py[q] / r) | 0; for (let a = Math.max(0, hy - 1); a <= Math.min(HH - 1, hy + 1); a++) for (let b = Math.max(0, hx - 1); b <= Math.min(HW - 1, hx + 1); b++) { const h = a * HW + b; for (let t = hstart[h]; t < hstart[h + 1]; t++) { const o = hidx[t]; if (o === q || pcomp[o] !== pcomp[q]) continue; const dx = px[o] - px[q], dy = py[o] - py[q]; if (dx * dx + dy * dy <= r2 && m < 256) nb[m++] = o; } } return m; };
  // 1. local normals (plane fit z = ax + by + c around each return)
  const nx = new Float32Array(n), ny = new Float32Array(n), rms = new Float32Array(n).fill(Infinity);
  for (let q = 0; q < n; q++) {
    if (!pcomp[q]) continue; const m = neighbours(q); if (m < 5) continue; const s = newSums(); addSum(s, 0, 0, pz[q]);
    for (let t = 0; t < m; t++) { const o = nb[t]; addSum(s, px[o] - px[q], py[o] - py[q], pz[o]); }
    const f = solvePlane(s); if (!f || Math.hypot(f[0], f[1]) > (P.maxSlope ?? 3)) continue;
    nx[q] = f[0]; ny[q] = f[1]; let e = (pz[q] - f[2]) ** 2; for (let t = 0; t < m; t++) { const o = nb[t]; e += (pz[o] - (f[0] * (px[o] - px[q]) + f[1] * (py[o] - py[q]) + f[2])) ** 2; } rms[q] = Math.sqrt(e / (m + 1));
  }
  const cosN = (a1, b1, a2, b2) => (a1 * a2 + b1 * b2 + 1) / (Math.hypot(a1, b1, 1) * Math.hypot(a2, b2, 1));
  // 2. region growing
  const plab = new Int32Array(n), pl = [null], q2 = new Int32Array(n);
  const area = (() => { let a = 0; for (let k = 0; k < N; k++) a += mask[k]; return a * cell * cell; })();
  const minPts = Math.max(8, Math.round(P.minPlaneArea * (n / Math.max(1, area)) * 0.8));
  const seeds = []; for (let q = 0; q < n; q++) if (!rim[q] && rms[q] < 0.08) seeds.push(q); seeds.sort((a, b) => rms[a] - rms[b]);
  for (const sd of seeds) {
    if (plab[sd] !== 0) continue; const id = pl.length; let A = nx[sd], B = ny[sd], C = pz[sd] - A * px[sd] - B * py[sd];
    const s = newSums(); let h = 0, t = 0, refit = 10; q2[t++] = sd; plab[sd] = id;
    while (h < t) {
      const q = q2[h++]; addSum(s, px[q], py[q], pz[q]);
      if (s.n === refit) { const f = solvePlane(s); if (f && Math.hypot(f[0], f[1]) < 3) { A = f[0]; B = f[1]; C = f[2]; } refit *= 2; }
      const m = neighbours(q);
      for (let u = 0; u < m; u++) { const o = nb[u]; if (plab[o] > 0 || rim[o]) continue; if (Math.abs(pz[o] - (A * px[o] + B * py[o] + C)) > tol) continue; if (rms[o] < Infinity && cosN(nx[o], ny[o], A, B) < cosMaxN) continue; plab[o] = id; q2[t++] = o; }
    }
    if (t < minPts) { for (let u = 0; u < t; u++) plab[q2[u]] = -1; continue; }
    const f = solvePlane(s); if (f) { A = f[0]; B = f[1]; C = f[2]; } pl.push({ A, B, C });
  }
  for (let q = 0; q < n; q++) if (plab[q] < 0) plab[q] = 0;
  // leftover non-rim returns join a neighbouring plane they fit
  for (let pass = 0; pass < 3; pass++) { let ch = 0; for (let q = 0; q < n; q++) { if (plab[q] || rim[q] || !pcomp[q]) continue; const m = neighbours(q); let best = 0, be = tol * 1.5; for (let u = 0; u < m; u++) { const L = plab[nb[u]]; if (!L) continue; const p = pl[L], e = Math.abs(pz[q] - (p.A * px[q] + p.B * py[q] + p.C)); if (e < be) { be = e; best = L; } } if (best) { plab[q] = best; ch++; } } if (!ch) break; }
  // 4. footprint cells take the plane of their returns (vote in a 3x3 neighbourhood), the rest fill from neighbours
  const reg = new Int32Array(N), votes = new Map();
  { const cellPts = new Int32Array(N + 1); for (let q = 0; q < n; q++) if (plab[q]) cellPts[pc[q] + 1]++; for (let k = 0; k < N; k++) cellPts[k + 1] += cellPts[k]; const lst = new Int32Array(cellPts[N]), f = cellPts.slice(0, N); for (let q = 0; q < n; q++) if (plab[q]) lst[f[pc[q]]++] = plab[q];
    for (let i = 0; i < H; i++) for (let j = 0; j < W; j++) {
      const k = i * W + j; if (!mask[k]) continue; votes.clear();
      for (let a = Math.max(0, i - 1); a <= Math.min(H - 1, i + 1); a++) for (let b = Math.max(0, j - 1); b <= Math.min(W - 1, j + 1); b++) { const kk = a * W + b; if (comp[kk] !== comp[k]) continue; const w = kk === k ? 3 : 1; for (let t = cellPts[kk]; t < cellPts[kk + 1]; t++) votes.set(lst[t], (votes.get(lst[t]) || 0) + w); }
      let best = 0, bv = 0; for (const [L, v] of votes) if (v > bv || (v === bv && Math.abs(roof[k] - (pl[L].A * (j + 0.5) * cell + pl[L].B * (i + 0.5) * cell + pl[L].C)) < Math.abs(roof[k] - (pl[best].A * (j + 0.5) * cell + pl[best].B * (i + 0.5) * cell + pl[best].C)))) { bv = v; best = L; }
      reg[k] = best;
    } }
  // fill unlabelled cells within the same building from labelled neighbours (breadth first)
  { const qq = new Int32Array(N); let h = 0, t = 0; for (let k = 0; k < N; k++) if (reg[k] > 0) qq[t++] = k;
    while (h < t) { const c = qq[h++], i = (c / W) | 0, j = c - i * W; for (const [d, ok] of [[-1, j > 0], [1, j < W - 1], [-W, i > 0], [W, i < H - 1]]) { if (!ok) continue; const o = c + d; if (mask[o] && !reg[o] && comp[o] === comp[c]) { reg[o] = reg[c]; qq[t++] = o; } } } }
  // smooth facet boundaries: each cell takes the most common label around it (twice), which removes the sawtooth
  for (let pass = 0; pass < 2; pass++) { const nr = Int32Array.from(reg); const cnt = new Map();
    for (let i = 1; i < H - 1; i++) for (let j = 1; j < W - 1; j++) { const k = i * W + j; if (!mask[k] || !reg[k]) continue; cnt.clear(); let edge = false;
      for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) { const L = reg[k + a * W + b]; if (L > 0 && comp[k + a * W + b] === comp[k]) { cnt.set(L, (cnt.get(L) || 0) + 1); if (L !== reg[k]) edge = true; } }
      if (!edge) continue; let best = reg[k], bv = cnt.get(reg[k]) || 0; for (const [L, v] of cnt) if (v > bv) { bv = v; best = L; } if (bv >= 5) nr[k] = best; }
    reg.set(nr); }
  // buildings with no plane at all (very few returns): one level plane at their median height
  { const left = new Map(); for (let k = 0; k < N; k++) if (mask[k] && !reg[k]) { const c = comp[k]; if (!left.has(c)) left.set(c, []); left.get(c).push(k); }
    for (const [, ks] of left) { const zs = ks.map(k => roof[k]).sort((a, b) => a - b), id = pl.length; pl.push({ A: 0, B: 0, C: zs[zs.length >> 1], fixed: true }); for (const k of ks) reg[k] = id; } }
  // convert to cell-unit planes; sums come from the returns (cell coordinates) so merging and levelling use measured heights
  const planes = pl.map((p, i) => i ? { a: p.A * cell, b: p.B * cell, c: p.C + 0.5 * cell * (p.A + p.B), j0: 0, i0: 0, n: 0, S: newSums(), fixed: p.fixed } : null);
  const pred = (p, j, i) => p.a * (j - p.j0) + p.b * (i - p.i0) + p.c;
  const pj = new Float32Array(n), pi = new Float32Array(n); for (let q = 0; q < n; q++) { pj[q] = px[q] / cell - 0.5; pi[q] = py[q] / cell - 0.5; }
  const slopeOK = (f) => f && Math.hypot(f[0], f[1]) / cell < (P.maxSlope ?? 3);
  const refitAll = () => {
    const S = planes.map(() => newSums()), cnt = new Int32Array(planes.length); for (let k = 0; k < N; k++) if (reg[k] > 0) cnt[reg[k]]++;
    for (let q = 0; q < n; q++) { const L = reg[pc[q]]; if (L <= 0 || rim[q]) continue; const p = planes[L]; if (Math.abs(pz[q] - pred(p, pj[q], pi[q])) > Math.max(0.5, 2 * tol)) continue; addSum(S[L], pj[q], pi[q], pz[q]); }
    for (let L = 1; L < planes.length; L++) { const p = planes[L], s = S[L]; p.n = cnt[L]; p.S = s; if (s.n < 3) { if (!s.n && cnt[L] && !p.fixed) { /* keep current plane */ } continue; } const f = s.n >= 6 ? solvePlane(s) : null; if (slopeOK(f) && !p.fixed) { p.a = f[0]; p.b = f[1]; p.c = f[2]; } else if (!p.fixed) { p.a = 0; p.b = 0; p.c = s.z / s.n; } }
  };
  refitAll();
  // 5a. merge neighbouring facets that are really one plane
  const cosMax = Math.cos(P.mergeAngleDeg * Math.PI / 180), sliver = Math.round(P.minFacetArea / (cell * cell));
  const merge = () => {
    const par = planes.map((_, i) => i), find = (x) => { while (par[x] !== x) { par[x] = par[par[x]]; x = par[x]; } return x; };
    const adj = new Map();
    for (let i = 0; i < H; i++) for (let j = 0; j < W; j++) { const k = i * W + j, A = reg[k]; if (A <= 0) continue; for (const [d, jj, ii] of [[1, j + 1, i], [W, j, i + 1]]) { if (jj >= W || ii >= H) continue; const B = reg[k + d]; if (B <= 0 || B === A) continue; const lo = Math.min(A, B), hi = Math.max(A, B), key = lo * 1e7 + hi; let e = adj.get(key); if (!e) { e = { lo, hi, n: 0, d: 0 }; adj.set(key, e); } e.n++; const mj = (j + jj) / 2, mi = (i + ii) / 2; e.d += Math.abs(pred(planes[A], mj, mi) - pred(planes[B], mj, mi)); } }
    const edges = [...adj.values()]; for (const e of edges) e.gap = e.d / e.n; edges.sort((p, q) => p.gap - q.gap);
    let merged = 0;
    for (const e of edges) {
      const a = find(e.lo), b = find(e.hi); if (a === b) continue; const A = planes[a], B = planes[b], comb = plusSums(A.S, B.S);
      const small = Math.min(A.n, B.n) < sliver;
      if (!small) {
        if (e.n < 2 || e.gap > P.mergeGap) continue;
        if (cosN(A.a / cell, A.b / cell, B.a / cell, B.b / cell) < cosMax) continue;
        const f = solvePlane(comb); if (!slopeOK(f)) continue;
        const rss = comb.zz - f[0] * comb.xz - f[1] * comb.yz - f[2] * comb.z; if (Math.sqrt(Math.max(0, rss) / comb.n) > P.mergeRms) continue;
      }
      const [big, sm] = A.n >= B.n ? [a, b] : [b, a]; par[sm] = big; planes[big].S = comb; planes[big].n = A.n + B.n; planes[big].fixed = planes[big].fixed && planes[sm].fixed; merged++;
    }
    if (merged) { for (let k = 0; k < N; k++) if (reg[k] > 0) reg[k] = find(reg[k]); refitAll(); }
    return merged;
  };
  for (let it = 0; it < 8; it++) if (!merge()) break;
  // 5b. level low-pitch facets unless that pitch adds up to a real rise across the facet
  const tanFlat = Math.tan(P.flatSlopeDeg * Math.PI / 180), lo = new Float32Array(planes.length).fill(1e9), hi = new Float32Array(planes.length).fill(-1e9); let count = 0;
  for (let k = 0; k < N; k++) { const L = reg[k]; if (L > 0) { const i = (k / W) | 0, v = pred(planes[L], k - i * W, i); if (v < lo[L]) lo[L] = v; if (v > hi[L]) hi[L] = v; } }
  for (let L = 1; L < planes.length; L++) { const p = planes[L]; if (!p.n) continue; count++; if (Math.hypot(p.a, p.b) / cell < tanFlat && hi[L] - lo[L] < P.flatRise && p.S.n) { p.a = 0; p.b = 0; p.c = p.S.z / p.S.n; } }
  // 5c. ridges and valleys onto plane intersections (same rule as the grid method)
  const NB4 = [[-1, -1, 0], [1, 1, 0], [-W, 0, -1], [W, 0, 1]];
  for (let it = 0, lim = Math.ceil(P.snapDist / cell) + 2; it < lim; it++) {
    const adj = new Map();
    for (let i = 0; i < H; i++) for (let j = 0; j < W; j++) { const k = i * W + j, A = reg[k]; if (A <= 0) continue; for (const [d, jj, ii] of [[1, j + 1, i], [W, j, i + 1]]) { if (jj >= W || ii >= H) continue; const B = reg[k + d]; if (B <= 0 || B === A) continue; const lo2 = Math.min(A, B), hi2 = Math.max(A, B), key = lo2 * 1e7 + hi2; let e = adj.get(key); if (!e) { e = { lo: lo2, hi: hi2, n: 0, d: 0 }; adj.set(key, e); } e.n++; const mj = (j + jj) / 2, mi = (i + ii) / 2; e.d += Math.abs(pred(planes[A], mj, mi) - pred(planes[B], mj, mi)); } }
    const rule = new Map();
    for (const [key, e] of adj) {
      const A = planes[e.lo], B = planes[e.hi]; if (e.n < 3 || !A.n || !B.n || !A.S.n || !B.S.n) continue;
      const grad = Math.hypot(A.a - B.a, A.b - B.b) / cell; if (grad < 0.06) continue;
      if ((e.d / e.n) / grad > P.snapDist) continue;
      const ca = [A.S.x / A.S.n, A.S.y / A.S.n], cb2 = [B.S.x / B.S.n, B.S.y / B.S.n];
      const dA = pred(B, ca[0], ca[1]) - pred(A, ca[0], ca[1]), dB = pred(A, cb2[0], cb2[1]) - pred(B, cb2[0], cb2[1]);
      if (dA > 0 && dB > 0) rule.set(key, -1); else if (dA < 0 && dB < 0) rule.set(key, 1);
    }
    if (!rule.size) break; const ch = [];
    for (let i = 0; i < H; i++) for (let j = 0; j < W; j++) { const k = i * W + j, A = reg[k]; if (A <= 0) continue; for (const [d, dj, di] of NB4) { const jj = j + dj, ii = i + di; if (jj < 0 || ii < 0 || jj >= W || ii >= H) continue; const B = reg[k + d]; if (B <= 0 || B === A) continue; const rr = rule.get(Math.min(A, B) * 1e7 + Math.max(A, B)); if (!rr) continue; const pa = pred(planes[A], j, i), pb = pred(planes[B], j, i); if ((rr < 0 && pb < pa - 0.02) || (rr > 0 && pb > pa + 0.02)) { ch.push(k, B); break; } } }
    if (!ch.length) break; for (let c = 0; c < ch.length; c += 2) reg[ch[c]] = ch[c + 1];
  }
  { const cnt = new Int32Array(planes.length); for (let k = 0; k < N; k++) if (reg[k] > 0) cnt[reg[k]]++; count = 0; for (let L = 1; L < planes.length; L++) { planes[L].n = cnt[L]; if (cnt[L]) count++; } }
  let fit = 0, fitN = 0; for (let q = 0; q < n; q++) { const L = reg[pc[q]]; if (L <= 0 || rim[q]) continue; const e = Math.abs(pz[q] - pred(planes[L], pj[q], pi[q])); if (e < 1) { fit += e * e; fitN++; } }
  return { reg, planes, count, pred, rmsFit: fitN ? Math.sqrt(fit / fitN) : 0, planesFromPoints: pl.length - 1 };
}

// Shared outline network: facet edges, ridges and footprints are simplified once so neighbours always meet exactly.
function keptVertices(L, W, H, tolCells, corners) {
  const VW = W + 1, VH = H + 1, NV = VW * VH, keep = new Uint8Array(NV);
  const lab = (i, j) => (i < 0 || j < 0 || i >= H || j >= W) ? 0 : L[i * W + j];
  const hE = new Uint8Array(NV), vE = new Uint8Array(NV), deg = new Uint8Array(NV);      // edge starting at vertex going +x / +y
  for (let i = 0; i <= H; i++) for (let j = 0; j <= W; j++) { const v = i * VW + j; if (j < W && lab(i - 1, j) !== lab(i, j)) { hE[v] = 1; deg[v]++; deg[v + 1]++; } if (i < H && lab(i, j - 1) !== lab(i, j)) { vE[v] = 1; deg[v]++; deg[v + VW]++; } }
  if (corners) for (let c = 0; c < corners.length; c += 2) {            // pin supplied outline corners to the nearest boundary vertex
    const cx = corners[c], cy = corners[c + 1]; let best = -1, bd = 2.3;
    for (let i = Math.max(0, Math.floor(cy) - 1); i <= Math.min(H, Math.ceil(cy) + 1); i++) for (let j = Math.max(0, Math.floor(cx) - 1); j <= Math.min(W, Math.ceil(cx) + 1); j++) { const v = i * VW + j; if (!deg[v]) continue; const d = Math.hypot(j - cx, i - cy); if (d < bd) { bd = d; best = v; } }
    if (best >= 0 && deg[best] === 2) deg[best] = 5;
  }
  const step = (v, from) => {                               // an unvisited edge leaving v; consumes it; returns next vertex or -1
    const j = v % VW; let n;
    if (hE[v] === 1 && (n = v + 1) !== from) { hE[v] = 2; return n; }
    if (j > 0 && hE[v - 1] === 1 && (n = v - 1) !== from) { hE[v - 1] = 2; return n; }
    if (vE[v] === 1 && (n = v + VW) !== from) { vE[v] = 2; return n; }
    if (v >= VW && vE[v - VW] === 1 && (n = v - VW) !== from) { vE[v - VW] = 2; return n; }
    return -1;
  };
  const dp = (arc) => {                                     // Douglas-Peucker on an open arc of vertex ids; marks kept
    const st = [[0, arc.length - 1]]; keep[arc[0]] = 1; keep[arc[arc.length - 1]] = 1;
    while (st.length) { const [a, b] = st.pop(); if (b - a < 2) continue; const ax = arc[a] % VW, ay = (arc[a] / VW) | 0, bx = arc[b] % VW, by = (arc[b] / VW) | 0, dx = bx - ax, dy = by - ay, len = Math.hypot(dx, dy) || 1; let md = -1, mk = -1; for (let k = a + 1; k < b; k++) { const px = arc[k] % VW - ax, py = ((arc[k] / VW) | 0) - ay; const d = len === 1 && !dx && !dy ? Math.hypot(px, py) : Math.abs(px * dy - py * dx) / len; if (d > md) { md = d; mk = k; } } if (md > tolCells) { keep[arc[mk]] = 1; st.push([a, mk], [mk, b]); } }
  };
  const walk = (v0) => { for (;;) { let prev = v0, cur = step(v0, -1); if (cur < 0) return; const arc = [v0, cur]; while (deg[cur] === 2 && cur !== v0) { const nx = step(cur, -1); if (nx < 0) break; prev = cur; cur = nx; arc.push(cur); }
      if (cur === v0 && deg[v0] === 2) { let far = 0, fd = -1; for (let k = 1; k < arc.length - 1; k++) { const d = Math.hypot(arc[k] % VW - v0 % VW, ((arc[k] / VW) | 0) - ((v0 / VW) | 0)); if (d > fd) { fd = d; far = k; } } dp(arc.slice(0, far + 1)); dp(arc.slice(far)); } else dp(arc); } };
  for (let v = 0; v < NV; v++) if (deg[v] && deg[v] !== 2) { keep[v] = 1; walk(v); }
  for (let v = 0; v < NV; v++) if (deg[v] === 2) walk(v);
  return keep;
}
function traceRings(L, W, H, keep) {                        // -> Map label -> [{pts:[x,y..] in cells, right:[label per segment]}]
  const VW = W + 1, lab = (i, j) => (i < 0 || j < 0 || i >= H || j >= W) ? 0 : L[i * W + j];
  const seen = new Uint8Array(4 * VW * (H + 1)), out = new Map(), DX = [1, 0, -1, 0], DY = [0, 1, 0, -1];
  const FL = (d, vi, vj) => d === 0 ? lab(vi, vj) : d === 1 ? lab(vi, vj - 1) : d === 2 ? lab(vi - 1, vj - 1) : lab(vi - 1, vj);
  const FR = (d, vi, vj) => d === 0 ? lab(vi - 1, vj) : d === 1 ? lab(vi, vj) : d === 2 ? lab(vi, vj - 1) : lab(vi - 1, vj - 1);
  for (let i = 0; i < H; i++) for (let j = 0; j < W; j++) {
    const A = L[i * W + j]; if (A <= 0 || lab(i - 1, j) === A || seen[(i * VW + j) * 4]) continue;
    let vi = i, vj = j, d = 0; const verts = [], rights = [];
    do {
      seen[(vi * VW + vj) * 4 + d] = 1; verts.push(vi * VW + vj); rights.push(FR(d, vi + DY[d] * (d === 3 ? 0 : 0), vj) );
      // right-hand label of the edge leaving (vi,vj) with heading d
      rights[rights.length - 1] = d === 0 ? lab(vi - 1, vj) : d === 1 ? lab(vi, vj) : d === 2 ? lab(vi, vj - 1) : lab(vi - 1, vj - 1);
      vj += DX[d]; vi += DY[d];
      if (FL(d, vi, vj) !== A) d = (d + 1) & 3; else if (FR(d, vi, vj) === A) d = (d + 3) & 3;
    } while (!(vi === i && vj === j && d === 0));
    const pts = [], right = [], ids = []; let start = verts.findIndex(v => keep[v]); if (start < 0) continue;
    for (let n = 0; n < verts.length; n++) { const k = (start + n) % verts.length; if (keep[verts[k]]) { pts.push(verts[k] % VW, (verts[k] / VW) | 0); right.push(rights[k]); ids.push(verts[k]); } }
    if (right.length < 3) continue;
    let area = 0; for (let n = 0, m = right.length; n < m; n++) { const o = (n + 1) % m; area += pts[2 * n] * pts[2 * o + 1] - pts[2 * o] * pts[2 * n + 1]; }
    if (!out.has(A)) out.set(A, []); out.get(A).push({ pts, right, ids, area: area / 2 });
  }
  return out;
}
function pip(pts, x, y) { let c = false; for (let n = pts.length / 2, a = 0, b = n - 1; a < n; b = a++) { const xa = pts[2 * a], ya = pts[2 * a + 1], xb = pts[2 * b], yb = pts[2 * b + 1]; if ((ya > y) !== (yb > y) && x < (xb - xa) * (y - ya) / (yb - ya) + xa) c = !c; } return c; }

// Square up a LiDAR-traced footprint: find its dominant wall direction (smallest bounding rectangle), resample it on a
// grid aligned to that direction, remove notches under 0.5 m, and trace it back as a polygon with right-angled corners.
// Kept only if it still covers the traced shape closely (IoU >= minIoU); curved or splayed buildings keep their trace.
function regulariseFootprints(m, W, H, cell, minIoU) {
  const { lab, n } = label(m, W, H, true), out = [], cellsOf = Array.from({ length: n + 1 }, () => []);
  for (let k = 0; k < W * H; k++) if (lab[k]) cellsOf[lab[k]].push(k);
  for (let L = 1; L <= n; L++) {
    const cs = cellsOf[L]; if (cs.length < 8) continue;
    // hull-free orientation search over cell centres (1 degree steps)
    let best = 0, bestA = Infinity;
    for (let d = 0; d < 90; d++) { const t = d * Math.PI / 180, c = Math.cos(t), s2 = Math.sin(t); let u0 = 1e9, u1 = -1e9, v0 = 1e9, v1 = -1e9; for (const k of cs) { const i = (k / W) | 0, j = k - i * W, x = j + 0.5, y = i + 0.5, u = x * c + y * s2, v = -x * s2 + y * c; if (u < u0) u0 = u; if (u > u1) u1 = u; if (v < v0) v0 = v; if (v > v1) v1 = v; } const a = (u1 - u0) * (v1 - v0); if (a < bestA) { bestA = a; best = t; } }
    const c = Math.cos(best), s2 = Math.sin(best); let u0 = 1e9, u1 = -1e9, v0 = 1e9, v1 = -1e9;
    for (const k of cs) { const i = (k / W) | 0, j = k - i * W, x = j + 0.5, y = i + 0.5, u = x * c + y * s2, v = -x * s2 + y * c; if (u < u0) u0 = u; if (u > u1) u1 = u; if (v < v0) v0 = v; if (v > v1) v1 = v; }
    u0 -= 2; v0 -= 2; const RW = Math.ceil(u1 - u0 + 2), RH = Math.ceil(v1 - v0 + 2); let R = new Uint8Array(RW * RH);
    for (let a = 0; a < RH; a++) for (let b = 0; b < RW; b++) { const u = u0 + b + 0.5, v = v0 + a + 0.5, x = u * c - v * s2, y = u * s2 + v * c, j = Math.floor(x), i = Math.floor(y); if (j >= 0 && i >= 0 && j < W && i < H && lab[i * W + j] === L) R[a * RW + b] = 1; }
    R = opening(closing(R, RW, RH, 1), RW, RH, 1); if (!R.some(v => v)) continue;
    const keep = keptVertices(R, RW, RH, 0.01, null), rings = traceRings(R, RW, RH, keep).get(1); if (!rings) continue;
    const poly = { rings: rings.map(r => { const o = new Float64Array(r.pts.length); for (let q = 0; q < r.pts.length; q += 2) { const u = u0 + r.pts[q], v = v0 + r.pts[q + 1]; o[q] = (u * c - v * s2) * cell; o[q + 1] = (u * s2 + v * c) * cell; } return o; }) };
    const ras = rasterise([poly], W, H, cell); let inter = 0, uni = 0; for (const k of cs) if (ras[k]) inter++; let tot = 0; for (let k = 0; k < W * H; k++) if (ras[k]) tot++; uni = cs.length + tot - inter;
    if (uni && inter / uni >= minIoU) out.push({ label: L, poly, cells: cs });
  }
  return out;
}

// ---------------------------------------------------------------- main
export async function buildClay(pts, opts = {}, progress = async () => {}) {
  const P = { ...DEFAULTS, ...opts, outlines: undefined, titles: undefined, osm: undefined }, cell = P.cell, report = {}; const { x, y, z, n } = pts; let cls = pts.cls;
  report.points_in = n; const cc = {}; for (let k = 0; k < n; k++) cc[cls[k]] = (cc[cls[k]] || 0) + 1; report.classes = cc;
  report.noise_classified = (cc[7] || 0) + (cc[18] || 0);
  if (!cc[2]) throw new Error('No ground-classified points (class 2) in this file, so there is nothing to build the terrain from.');
  let maxx = 0, maxy = 0; for (let k = 0; k < n; k++) { if (cls[k] === 7 || cls[k] === 18) continue; if (x[k] > maxx) maxx = x[k]; if (y[k] > maxy) maxy = y[k]; }
  const W = Math.ceil(maxx / cell) + 1, H = Math.ceil(maxy / cell) + 1, N = W * H;
  if (N > P.maxCells) throw new Error(`This tile is ${Math.round(W * cell)} × ${Math.round(H * cell)} m, which is too large for now. Crop it to about 1.5 km or less.`);
  const cellOf = new Int32Array(n);
  for (let k = 0; k < n; k++) cellOf[k] = (cls[k] === 7 || cls[k] === 18 || x[k] < 0 || y[k] < 0) ? -1 : ((y[k] / cell) | 0) * W + ((x[k] / cell) | 0);

  await progress('Building the ground surface…');
  const dsum = new Float32Array(N), dcnt = new Uint16Array(N);
  for (let k = 0; k < n; k++) if (cls[k] === 2 && cellOf[k] >= 0) { dsum[cellOf[k]] += z[k]; dcnt[cellOf[k]]++; }
  const known = new Uint8Array(N); for (let c = 0; c < N; c++) if (dcnt[c]) { dsum[c] /= dcnt[c]; known[c] = 1; }
  const dem = medianFilter(pyramidFill(dsum, known, W, H), W, H, 1);
  let hNoise = 0; for (let k = 0; k < n; k++) { const c = cellOf[k]; if (c < 0) continue; const hg = z[k] - dem[c]; if (hg > P.maxHag || hg < -2) { cellOf[k] = -1; hNoise++; } }
  report.noise_height_filter = hNoise;
  // Roofs classed as vegetation. Foliage scatters the laser through a depth of leaves; a roof returns one flat sheet.
  // Around every 1 m cell, the vegetation returns 2 m or more above ground in the 3 m x 3 m around it are fitted with a
  // plane. Ten or more returns lying within planarVegRms (0.10 m) of that plane, with few multiple returns, is a roof
  // surface. Patches of planarVegMin (3 m2) or more are reclassified as building before anything else is built.
  if (P.planarVeg) {
    const f = Math.max(1, Math.round(1 / cell)), w1 = Math.ceil(W / f), h1 = Math.ceil(H / f), n1 = w1 * h1, start = new Int32Array(n1 + 1), q1 = new Int32Array(n).fill(-1);
    for (let k = 0; k < n; k++) { const c = cellOf[k], cl = cls[k]; if (c < 0 || (cl !== 3 && cl !== 4 && cl !== 5) || z[k] - dem[c] < 2) continue; const i = (c / W) | 0, j = c - i * W, q = ((i / f) | 0) * w1 + ((j / f) | 0); q1[k] = q; start[q + 1]++; }
    for (let q = 0; q < n1; q++) start[q + 1] += start[q];
    const fill = Int32Array.from(start.subarray(0, n1)), list = new Int32Array(start[n1]); for (let k = 0; k < n; k++) if (q1[k] >= 0) list[fill[q1[k]]++] = k;
    const flat = new Uint8Array(n1), pa = new Float32Array(n1), pb = new Float32Array(n1), pc = new Float32Array(n1), nr = pts.nret;
    for (let i = 0; i < h1; i++) for (let j = 0; j < w1; j++) {
      const q = i * w1 + j; if (start[q + 1] === start[q]) continue; let m = 0, multi = 0, sx = 0, sy = 0, sz = 0, sxx = 0, sxy = 0, syy = 0, sxz = 0, syz = 0; const cx = (j + 0.5) * f * cell, cy = (i + 0.5) * f * cell;
      for (let di = -1; di <= 1; di++) for (let dj = -1; dj <= 1; dj++) { const ii = i + di, jj = j + dj; if (ii < 0 || jj < 0 || ii >= h1 || jj >= w1) continue; const r = ii * w1 + jj; for (let t = start[r]; t < start[r + 1]; t++) { const k = list[t], X = x[k] - cx, Y = y[k] - cy, Z = z[k]; m++; if (nr && nr[k] > 1) multi++; sx += X; sy += Y; sz += Z; sxx += X * X; sxy += X * Y; syy += Y * Y; sxz += X * Z; syz += Y * Z; } }
      if (m < 10 || multi > 0.15 * m) continue; const pl = solvePlane({ n: m, x: sx, y: sy, z: sz, xx: sxx, xy: sxy, yy: syy, xz: sxz, yz: syz }); if (!pl || Math.hypot(pl[0], pl[1]) > 1.2) continue;
      let e2 = 0; for (let di = -1; di <= 1; di++) for (let dj = -1; dj <= 1; dj++) { const ii = i + di, jj = j + dj; if (ii < 0 || jj < 0 || ii >= h1 || jj >= w1) continue; const r = ii * w1 + jj; for (let t = start[r]; t < start[r + 1]; t++) { const k = list[t], d = pl[0] * (x[k] - cx) + pl[1] * (y[k] - cy) + pl[2] - z[k]; e2 += d * d; } }
      if (Math.sqrt(e2 / m) <= P.planarVegRms) { flat[q] = 1; pa[q] = pl[0]; pb[q] = pl[1]; pc[q] = pl[2]; }
    }
    const lab = new Int32Array(n1), size = [0], stack = []; let nl = 0;
    for (let q0 = 0; q0 < n1; q0++) { if (!flat[q0] || lab[q0]) continue; lab[q0] = ++nl; size.push(0); stack.push(q0); while (stack.length) { const q = stack.pop(), i = (q / w1) | 0, j = q - i * w1; size[nl]++; for (let di = -1; di <= 1; di++) for (let dj = -1; dj <= 1; dj++) { const ii = i + di, jj = j + dj; if (ii < 0 || jj < 0 || ii >= h1 || jj >= w1) continue; const r = ii * w1 + jj; if (flat[r] && !lab[r]) { lab[r] = nl; stack.push(r); } } } }
    let moved = 0, m2 = 0; const c2 = Uint8Array.from(cls), need = P.planarVegMin / (f * cell * f * cell);
    for (let q = 0; q < n1; q++) if (flat[q] && size[lab[q]] >= need) { m2++; const i = (q / w1) | 0, j = q - i * w1, cx = (j + 0.5) * f * cell, cy = (i + 0.5) * f * cell; for (let t = start[q]; t < start[q + 1]; t++) { const k = list[t]; if (Math.abs(pa[q] * (x[k] - cx) + pb[q] * (y[k] - cy) + pc[q] - z[k]) < 0.3) { c2[k] = 6; moved++; } } }
    cls = c2; report.vegetation_reclassified_as_roof_points = moved; report.vegetation_reclassified_as_roof_m2 = Math.round(m2 * f * cell * f * cell);
    if (P.debug) report._flat = Array.from(flat, (v, q) => v && size[lab[q]] >= need ? 1 : 0), report._flatW = w1;
  }
  const M = { ground: new MB(), roofs: new MB(), walls: new MB(), canopy: new MB(), trunks: new MB() };
  { const s = Math.max(1, Math.round(P.groundMesh / cell)), w2 = Math.ceil(W / s), h2 = Math.ceil(H / s), g = M.ground;
    for (let i = 0; i < h2; i++) for (let j = 0; j < w2; j++) g.v((j * s + 0.5) * cell, (i * s + 0.5) * cell, dem[Math.min(H - 1, i * s) * W + Math.min(W - 1, j * s)]);
    for (let i = 0; i < h2 - 1; i++) for (let j = 0; j < w2 - 1; j++) { const a = i * w2 + j; g.t(a, a + 1, a + w2 + 1); g.t(a, a + w2 + 1, a + w2); } }

  await progress('Finding buildings…');
  // per-cell median of building returns (resists stray points) and per-cell highest return (parapets)
  const bcnt = new Uint32Array(N + 1); for (let k = 0; k < n; k++) if (cls[k] === 6 && cellOf[k] >= 0) bcnt[cellOf[k] + 1]++;
  for (let c = 0; c < N; c++) bcnt[c + 1] += bcnt[c];
  const bz = new Float32Array(bcnt[N]), fillp = bcnt.slice(0, N); for (let k = 0; k < n; k++) if (cls[k] === 6 && cellOf[k] >= 0) bz[fillp[cellOf[k]]++] = z[k];
  const roof0 = new Float32Array(N), hasData = new Uint8Array(N), rimTop = new Float32Array(N).fill(-1e9);
  for (let c = 0; c < N; c++) { const a = bcnt[c], b = bcnt[c + 1]; if (b > a) { const s = bz.subarray(a, b); s.sort(); roof0[c] = s[(b - a - 1) >> 1]; hasData[c] = 1; rimTop[c] = s[b - a - 1]; } }
  // footprint from the LiDAR alone
  let lmask = closing(hasData, W, H, 2);
  { const fh = fillHoles(lmask, W, H), holes = new Uint8Array(N); for (let c = 0; c < N; c++) holes[c] = fh[c] && !lmask[c] ? 1 : 0; const big = opening(holes, W, H, 2); for (let c = 0; c < N; c++) lmask[c] = fh[c] && !big[c] ? 1 : 0; }
  lmask = opening(lmask, W, H, 1);
  const roofS = medianFilter(nearestFill(roof0, hasData, W, H), W, H, 2, null);
  for (let c = 0; c < N; c++) if (lmask[c] && roofS[c] - dem[c] < P.bldMinH) lmask[c] = 0;
  lmask = removeSmall(lmask, W, H, Math.round(P.bldMinArea / (cell * cell)));
  let mask = lmask, corners = null;
  // Building outlines, in order of preference: LINZ, then OpenStreetMap where LINZ has nothing, then (further down) the
  // LiDAR's own footprint squared up. An OSM outline is used only where it overlaps no LINZ outline (under 20% of its area).
  let outlines = opts.outlines && opts.outlines.length ? opts.outlines : null;
  if (opts.osm && opts.osm.length) {
    if (!outlines) { outlines = opts.osm; report.outlines_from_osm = opts.osm.length; }
    else {
      const linz = rasterise(outlines, W, H, cell), oo = rasterise(opts.osm, W, H, cell), tot = new Int32Array(opts.osm.length + 1), ov = new Int32Array(opts.osm.length + 1);
      for (let c = 0; c < N; c++) { const o = oo[c]; if (o) { tot[o]++; if (linz[c]) ov[o]++; } }
      const add = opts.osm.filter((p, i) => tot[i + 1] >= 4 && ov[i + 1] < 0.2 * tot[i + 1]); outlines = outlines.concat(add); report.osm_outlines_added = add.length;
    }
  }
  let oidR = null;
  if (outlines) {
    // Supplied building outlines (LINZ) give the wall lines; the LiDAR gives the heights. An outline is only built
    // where the LiDAR actually shows a building under it, and LiDAR buildings with no outline are kept as they were.
    const oid = oidR = rasterise(outlines, W, H, cell), nO = outlines.length, tot = new Int32Array(nO + 1), hit = new Int32Array(nO + 1);
    for (let c = 0; c < N; c++) { const o = oid[c]; if (o) { tot[o]++; if (lmask[c]) hit[o]++; } }
    const use = new Uint8Array(nO + 1); let used = 0, empty = 0, inTile = 0;
    for (let o = 1; o <= nO; o++) { if (tot[o] < 4) continue; inTile++; if (hit[o] >= P.outlineMinCover * tot[o]) { use[o] = 1; used++; } else empty++; }
    const om = new Uint8Array(N); for (let c = 0; c < N; c++) om[c] = oid[c] && use[oid[c]] ? 1 : 0;
    const anyO = new Uint8Array(N); for (let c = 0; c < N; c++) anyO[c] = oid[c] ? 1 : 0; const nearO = dilate(dilate(dilate(anyO, W, H), W, H), W, H);
    let extra = new Uint8Array(N); for (let c = 0; c < N; c++) extra[c] = lmask[c] && !nearO[c] ? 1 : 0; extra = removeSmall(extra, W, H, Math.round(P.bldMinArea / (cell * cell)));
    let regPolys = [];
    if (P.regularise) { regPolys = regulariseFootprints(extra, W, H, cell, P.regulariseIoU); if (regPolys.length) { const ras = rasterise(regPolys.map(r => r.poly), W, H, cell); for (const r of regPolys) for (const k of r.cells) extra[k] = 0; for (let c = 0; c < N; c++) if (ras[c]) extra[c] = 1; } }
    report.lidar_only_squared = regPolys.length;
    mask = new Uint8Array(N); for (let c = 0; c < N; c++) mask[c] = om[c] || extra[c] ? 1 : 0;
    report.outlines_in_tile = inTile; report.outlines_built = used; report.outlines_without_lidar_building = empty; report.lidar_only_buildings = label(extra, W, H).n;
    const cs = []; outlines.forEach((p, i) => { if (use[i + 1]) for (const r of p.rings) for (let k = 0; k < r.length; k += 2) cs.push(r[k] / cell, r[k + 1] / cell); }); for (const rp of regPolys) for (const r of rp.poly.rings) for (let k = 0; k < r.length; k += 2) cs.push(r[k] / cell, r[k + 1] / cell); corners = cs;
  } else if (P.regularise) {
    // no outlines supplied: square up every LiDAR footprint that is rectangular enough, keep the trace for the rest
    const regPolys = regulariseFootprints(lmask, W, H, cell, P.regulariseIoU);
    if (regPolys.length) { mask = Uint8Array.from(lmask); for (const r of regPolys) for (const k of r.cells) mask[k] = 0; const ras = rasterise(regPolys.map(r => r.poly), W, H, cell); for (let c = 0; c < N; c++) if (ras[c]) mask[c] = 1; const cs = []; for (const rp of regPolys) for (const r of rp.poly.rings) for (let k = 0; k < r.length; k += 2) cs.push(r[k] / cell, r[k + 1] / cell); corners = cs; }
    report.lidar_footprints_squared = regPolys.length;
  }
  const roadLike = (p) => { const a = p.attrs || {}; if (/road|street|hydro|rail|streambed/i.test(a.parcel_intent || a.PARCEL_INT || a.topology_type || '')) return true;
    let A2 = 0, Pm = 0; for (const r of p.rings) for (let m = r.length / 2, q = 0, o = m - 1; q < m; o = q++) { A2 += r[2 * o] * r[2 * q + 1] - r[2 * q] * r[2 * o + 1]; Pm += Math.hypot(r[2 * q] - r[2 * o], r[2 * q + 1] - r[2 * o + 1]); }
    const Ar = Math.abs(A2) / 2; return Ar > 3000 && 4 * Math.PI * Ar / (Pm * Pm) < 0.04; };       // long thin parcels with no attributes: road
  const titles0 = opts.titles && opts.titles.length ? opts.titles.filter(p => !roadLike(p)) : null; if (opts.titles) report.road_parcels_excluded = opts.titles.length - (titles0 ? titles0.length : 0);
  let titles = titles0 && titles0.length ? titles0 : null, tid = titles ? rasterise(titles, W, H, cell) : null;
  // Open land counts like road reserve: a parcel whose name says so (reserve, road, esplanade, accessway, walkway, rail,
  // hydro), or whose interior (more than 7 m in from its edges) has LiDAR buildings over less than 10% of it, at least
  // 100 m2 of interior. Canopies may hang over open land; titled land with buildings on it stays private.
  if (titles) {
    const OPEN = /\b(road|street|hydro|railway|rail|reserve|esplanade|accessway|access way|walkway|pedestrian|domain|streambed|marginal strip)\b/i;
    const txt = (p) => Object.values(p.attrs || {}).filter(v => typeof v === 'string').join(' ');
    const edge = new Uint8Array(N); for (let i = 0; i < H; i++) for (let j = 0; j < W; j++) { const c = i * W + j, t = tid[c]; if ((j > 0 && tid[c - 1] !== t) || (j < W - 1 && tid[c + 1] !== t) || (i > 0 && tid[c - W] !== t) || (i < H - 1 && tid[c + W] !== t)) edge[c] = 1; }
    const dE = chamfer(edge, W, H), nT = titles.length, tot = new Int32Array(nT + 1), bc = new Int32Array(nT + 1);
    for (let c = 0; c < N; c++) { const t = tid[c]; if (!t || dE[c] * cell <= 7) continue; tot[t]++; if (lmask[c]) bc[t]++; }
    const open = titles.map((p, i) => OPEN.test(txt(p)) || (tot[i + 1] * cell * cell >= 100 && bc[i + 1] < 0.1 * tot[i + 1]));
    report.open_land_parcels = open.filter(Boolean).length; report.open_land_by_name = titles.filter((p, i) => open[i] && OPEN.test(txt(p))).length;
    if (open.some(Boolean)) { titles = titles.filter((p, i) => !open[i]); tid = titles.length ? rasterise(titles, W, H, cell) : null; if (!tid) titles = null; }
  }
  const baseMask = outlines ? Uint8Array.from(mask) : null;
  if (titles && outlines) { const m2 = Uint8Array.from(mask); for (let c = 0; c < N; c++) if (lmask[c] && !tid[c]) m2[c] = 1; mask = m2; }   // LiDAR building cover over the road reserve is kept even where the outline stops short
  let roofExt = nearestFill(roofS, mask, W, H);
  // Parapets, eaves and verandah edges are often classed as vegetation by the supplier. A "vegetation" return on or
  // within a metre of a building, and less than parapetMax above its roof, is treated as part of the building.
  // ...unless it belongs to a tree. Vegetation returns are grouped into patches (1 m cells, touching). A patch with 8 m2
  // or more lying further than a metre from any building is a tree that happens to overhang or touch the building: its
  // returns stay vegetation, so they are not turned into parapets and are not lost from the foliage.
  const treeCell = new Uint8Array(N);
  { const near0 = dilate(dilate(mask, W, H), W, H), f = Math.max(1, Math.round(1 / cell)), w1 = Math.ceil(W / f), h1 = Math.ceil(H / f), n1 = w1 * h1, has = new Uint8Array(n1), far = new Uint16Array(n1), lab = new Int32Array(n1);
    for (let k = 0; k < n; k++) { const c = cellOf[k], cl = cls[k]; if (c < 0 || (cl !== 3 && cl !== 4 && cl !== 5) || z[k] - dem[c] < P.vegMinH) continue; const i = (c / W) | 0, j = c - i * W, q = ((i / f) | 0) * w1 + ((j / f) | 0); has[q] = 1; if (!near0[c] && far[q] < 65535) far[q]++; }
    const stack = [], farArea = [0]; let nl = 0;
    for (let q0 = 0; q0 < n1; q0++) { if (!has[q0] || lab[q0]) continue; lab[q0] = ++nl; farArea.push(0); stack.push(q0);
      while (stack.length) { const q = stack.pop(), i = (q / w1) | 0, j = q - i * w1; if (far[q]) farArea[nl]++; for (let di = -1; di <= 1; di++) for (let dj = -1; dj <= 1; dj++) { const ii = i + di, jj = j + dj; if (ii < 0 || jj < 0 || ii >= h1 || jj >= w1) continue; const r = ii * w1 + jj; if (has[r] && !lab[r]) { lab[r] = nl; stack.push(r); } } } }
    let tc = 0; for (let c = 0; c < N; c++) { const i = (c / W) | 0, j = c - i * W, l = lab[((i / f) | 0) * w1 + ((j / f) | 0)]; if (l && farArea[l] >= P.treePatchMin) { treeCell[c] = 1; if (near0[c]) tc++; } }
    report.tree_cover_kept_beside_buildings_m2 = Math.round(tc * cell * cell); }
  { const near0 = dilate(dilate(mask, W, H), W, H), add = new Uint8Array(N); let par = 0, any = 0;
    for (let k = 0; k < n; k++) { const c = cellOf[k], cl = cls[k]; if (c < 0 || (cl !== 3 && cl !== 4 && cl !== 5) || !near0[c] || treeCell[c]) continue; if (z[k] - dem[c] >= P.bldMinH && z[k] < roofExt[c] + P.parapetMax) { par++; if (z[k] > rimTop[c]) rimTop[c] = z[k]; if (!mask[c]) { add[c] = 1; any++; } } }
    report.vegetation_points_reclassified_as_building = par;
    if (any && !outlines) { let m2 = new Uint8Array(N); for (let c = 0; c < N; c++) m2[c] = mask[c] || add[c] ? 1 : 0; m2 = closing(m2, W, H, 1); let grown = 0; for (let c = 0; c < N; c++) { m2[c] = m2[c] && near0[c] ? 1 : 0; if (m2[c] && !mask[c]) { roofS[c] = roofExt[c]; grown++; } } mask = m2; roofExt = nearestFill(roofS, mask, W, H); report.footprint_m2_added_from_parapets = Math.round(grown * cell * cell); } }
  // Roof heights within a metre of the wall line are unreliable (parapets, gutters, mixed returns), so the planes
  // are fitted to the interior and carried out to the edge. Parapets are added back afterwards as raised wall tops.
  const roofRaw = Float32Array.from(roofS);
  { const inner = erode(erode(mask, W, H), W, H), dIn = chamfer(inner, W, H), fill = nearestFill(roofS, inner, W, H); for (let c = 0; c < N; c++) if (mask[c] && !inner[c] && dIn[c] <= 3.5) roofS[c] = fill[c]; roofExt = nearestFill(roofS, mask, W, H); }
  report.buildings = label(mask, W, H).n; let area = 0; for (let c = 0; c < N; c++) area += mask[c]; report.building_footprint_m2 = Math.round(area * cell * cell);
  // ---- Verandahs and canopies (vector).
  // Each outer building edge is sampled every 0.5 m. At each station a 10 m profile is read across the edge (5 m in, 5 m out)
  // from the LiDAR building returns. A verandah station shows, going outward: a roof or facade, a step DOWN of at least 1 m
  // to a strip at canopy height (2.2-6 m above ground, 1-4.5 m deep), then open ground. With property boundaries the strip
  // must hang over land with no title (the road reserve); without them, the ground beyond must stay open for 3 m.
  // Stations are grouped into runs along the edge, and each run becomes one straight rectangle: facade line, constant depth
  // (median, to 0.25 m), and a plane fitted to its returns (sloped canopies stay sloped, capped at about 27 degrees).
  const ovh = new Uint8Array(N), vRuns = []; let vCorners = 0;
  if (P.verandahs) {
    await progress('Finding verandahs…');
    const E = new Float32Array(N).fill(-1);                 // height above ground of building returns (median per cell)
    for (let c = 0; c < N; c++) if (hasData[c]) E[c] = roof0[c] - dem[c];
    { const near = dilate(dilate(dilate(dilate(mask, W, H), W, H), W, H), W, H);   // canopy returns the supplier classed as vegetation
      for (let k = 0; k < n; k++) { const c = cellOf[k], cl = cls[k]; if (c < 0 || hasData[c] || !near[c] || (cl !== 3 && cl !== 4 && cl !== 5)) continue; const h = z[k] - dem[c]; if (h >= 2.2 && h <= 6 && h > E[c]) E[c] = h; } }
    { const E2 = Float32Array.from(E); for (let i = 1; i < H - 1; i++) for (let j = 1; j < W - 1; j++) { const c = i * W + j; if (E[c] >= 0) continue; const v = []; for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) { const q = E[c + a * W + b]; if (q >= 0) v.push(q); } if (v.length >= 3) { v.sort((u, w) => u - w); E2[c] = v[v.length >> 1]; } } E.set(E2); }   // empty cells (sparse returns) take the median of their neighbours
    const omask = baseMask;                                  // supplied outlines (facade lines), when there are any
    // verandah edges are found on the whole footprint: building mask plus all LiDAR building cover, gaps of 1 m closed
    const vmask = (() => { const u = new Uint8Array(N); for (let c = 0; c < N; c++) u[c] = mask[c] || lmask[c] ? 1 : 0; return closing(u, W, H, 1); })();
    const lab = label(vmask, W, H).lab, keepV = keptVertices(lab, W, H, 1.0, corners), ringsV = traceRings(lab, W, H, keepV);
    const at = (arr, px, py, d) => { const j = Math.floor(px), i = Math.floor(py); return (j < 0 || i < 0 || j >= W || i >= H) ? d : arr[i * W + j]; };
    const NS = 28, step = 0.5;                               // profile: +-28 samples of 0.25 m (7 m each side)
    const isGnd = (h) => h < 1.8, isCan = (h) => h >= 2.2 && h <= 6;
    const maxNT = P.verandahMaxDepthNoTitles;
    const profile = (px, py, nx, ny) => {                    // px,py,nx,ny in cells, n outward
      const h = new Float32Array(2 * NS + 1); for (let k = -NS; k <= NS; k++) h[k + NS] = at(E, px + nx * k * step, py + ny * k * step, -1);
      const beyond = titles ? 6 : 12;                        // samples of open ground needed past the canopy edge (1.5 m / 3 m)
      for (let e = NS - 4; e <= 2 * NS - beyond; e++) {      // outer edge: first canopy-to-open-ground transition outward of -1 m
        if (!isCan(h[e - 1])) continue; let bad = 0; for (let q = e; q < e + beyond; q++) if (!isGnd(h[q]) || (!titles && at(vmask, px + nx * (q - NS) * step, py + ny * (q - NS) * step, 0) && h[q] >= 0)) bad++;
        if (bad > 1) continue;
        // walk inward across the canopy to the step up
        const can = []; let miss = 0, f = -1, last = h[e - 1];
        for (let q = e - 1; q >= 0; q--) {
          const v = h[q]; if (v < 0) { if (++miss > 3) break; continue; } miss = 0;
          if (isGnd(v)) break;
          if (v >= last + 0.6 || (can.length && v >= Math.max(...can.slice(-4)) + 0.7)) { f = q + 1; break; }
          if (!isCan(v)) break; can.push(v); last = v;
        }
        if (f < 0 || can.length < 3) return null;
        const inner = []; for (let q = f - 1; q >= Math.max(0, f - 5); q--) if (h[q] >= 0) inner.push(h[q]); if (inner.length < 2) return null;
        inner.sort((a, b) => a - b); const near = can.slice(-4).sort((a, b) => a - b), canNear = near[near.length >> 1]; if (inner[inner.length >> 1] < canNear + 0.6 - 1e-3) return null;
        const fs = (f - NS - 0.5) * step * cell, es = (e - NS - 0.5) * step * cell;      // metres from the edge, + outward
        if (es - fs < 0.9 || es - fs > maxNT + 0.3) return null;
        if (titles && at(tid, px + nx * ((e - 4) - NS) * step, py + ny * ((e - 4) - NS) * step, 1)) return null;   // must hang over the road reserve
        let fo = null;                                       // facade from the supplied outline, if one sits within 1 m of the LiDAR step
        if (omask) for (let q = Math.max(1, f - 4); q <= Math.min(2 * NS, f + 4); q++) if (at(omask, px + nx * (q - 1 - NS) * step, py + ny * (q - 1 - NS) * step, 0) && !at(omask, px + nx * (q - NS) * step, py + ny * (q - NS) * step, 0)) { fo = (q - NS - 0.5) * step * cell; break; }
        return { f: fs, e: es, fo };
      }
      return null;
    };
    const med = (arr) => { const v = arr.slice().sort((u, w) => u - w); return v[v.length >> 1]; };
    const X2 = (P1, d1, P2, d2) => { const den = d1[0] * d2[1] - d1[1] * d2[0]; if (Math.abs(den) < 1e-6) return null; const t = ((P2[0] - P1[0]) * d2[1] - (P2[1] - P1[1]) * d2[0]) / den; return [P1[0] + d1[0] * t, P1[1] + d1[1] * t]; };
    if (titles) {
      // With property titles loaded: LiDAR roof cover over untitled land (the road reserve) next to a title is a canopy.
      // Each road-facing title edge is sampled every 0.5 m. At each station: the facade is the first building cell within
      // 1.5 m inside the title edge, and the canopy runs outward from the edge for as long as building returns continue
      // over untitled land (gaps up to 0.5 m bridged). Cover running on past verandahMaxDepth (6.5 m) is a building on untitled land, not a canopy.
      const bld = Uint8Array.from(mask), cov = (px, py) => at(E, px, py, -1) >= 2.0 && !at(tid, px, py, 1);
      for (const tp of titles) for (const ring of tp.rings) {
        const V0 = []; for (let k = 0; k + 1 < ring.length; k += 2) V0.push([ring[k], ring[k + 1]]);
        if (V0.length > 2 && Math.hypot(V0[0][0] - V0[V0.length - 1][0], V0[0][1] - V0[V0.length - 1][1]) < 1e-6) V0.pop();
        const m0 = V0.length; if (m0 < 3) continue;
        let ar = 0; for (let q = 0; q < m0; q++) { const a = V0[q], b = V0[(q + 1) % m0]; ar += a[0] * b[1] - b[0] * a[1]; } const ccw = ar > 0;
        // straight edges: merge vertices within 0.3 m of the line
        const keepI = [0]; let a0 = 0;
        for (let b = 2; b <= m0; b++) { const A = V0[a0], B = V0[b % m0], L = Math.hypot(B[0] - A[0], B[1] - A[1]) || 1; let ok = true; for (let q = a0 + 1; q < b; q++) { const C = V0[q]; if (Math.abs((B[0] - A[0]) * (C[1] - A[1]) - (B[1] - A[1]) * (C[0] - A[0])) / L > 0.3) { ok = false; break; } } if (!ok) { keepI.push(b - 1); a0 = b - 1; } }
        const S = keepI.map(q => V0[q]), ns = S.length; if (ns < 3) continue;
        const edges = [];
        for (let q = 0; q < ns; q++) {
          const A = S[q], B = S[(q + 1) % ns], L = Math.hypot(B[0] - A[0], B[1] - A[1]); if (L < 2) { edges.push(null); continue; }
          const d = [(B[0] - A[0]) / L, (B[1] - A[1]) / L], n = ccw ? [d[1], -d[0]] : [-d[1], d[0]];     // n points out of the title
          const mid = [(A[0] + B[0]) / 2 / cell, (A[1] + B[1]) / 2 / cell]; if (mid[0] < 0 || mid[1] < 0 || mid[0] >= W || mid[1] >= H) { edges.push(null); continue; }
          const st = [];
          for (let t = 0.25; t < L; t += 0.5) {
            const px = (A[0] + d[0] * t) / cell, py = (A[1] + d[1] * t) / cell, s = 0.25 / cell; let r = null;
            if (!at(tid, px + n[0] * 2 * s, py + n[1] * 2 * s, 1)) {                       // the far side is untitled
              let f = null; for (let k = 0; k <= 6; k++) if (at(bld, px - n[0] * k * s, py - n[1] * k * s, 0)) { f = -k * 0.25; break; }
              if (f != null) { const KM = Math.ceil((P.verandahMaxDepth + 0.25) / 0.25); let last = 0, gap = 0, k = 1; for (; k <= KM; k++) { if (cov(px + n[0] * (k - 0.5) * s, py + n[1] * (k - 0.5) * s)) { last = k; gap = 0; } else if (++gap > 2) break; }
                if (k > KM && last >= KM - 1) r = null; else if (last * 0.25 >= 0.75) {
                  // step-down test: the canopy must sit at least 0.6 m below the building just inside the facade. Cover at roof
                  // height over the boundary is the building's own roof or eaves (misaligned outline or cadastre), not a canopy.
                  const cz = [], rz = []; for (let q = 1; q <= last; q++) { const v = at(E, px + n[0] * (q - 0.5) * s, py + n[1] * (q - 0.5) * s, -1); if (v >= 2.0) cz.push(v); }
                  const fi = Math.round(-f / 0.25); for (let q = fi + 2; q <= fi + 8; q++) { const v = at(E, px - n[0] * q * s, py - n[1] * q * s, -1); if (v >= 0) rz.push(v); }
                  const md = (a) => { const v = a.slice().sort((u, w) => u - w); return v[v.length >> 1]; };
                  if (cz.length >= 2 && rz.length >= 3 && md(rz) - md(cz) >= 0.6) r = { f, e: last * 0.25 };
                  // A low canopy well out over the road reserve is a verandah even when it is level with the shop roof behind it
                  // (single-storey shops). Buildings do not stand on the road, and eaves crossing a misaligned boundary are
                  // rarely 1.75 m deep.
                  else if (cz.length >= 3 && md(cz) <= 4.5 && last * 0.25 >= 1.75) r = { f, e: last * 0.25, level: true }; } }
            }
            st.push({ t, r });
          }
          const out = []; let q0 = -1, lastG = -1;
          const flush = () => { if (q0 < 0) return; const span = st.slice(q0, lastG + 1), good = span.filter(s2 => s2.r); if (span.length * 0.5 >= 2 && good.length >= 0.5 * span.length) {
              const med = (arr) => { const v = arr.slice().sort((u, w) => u - w); return v[v.length >> 1]; };
              const f = Math.round(med(good.map(s2 => s2.r.f)) * 4) / 4, e = Math.min(P.verandahMaxDepth, Math.max(0.75, Math.round(med(good.map(s2 => s2.r.e)) * 4) / 4));
              let t0 = span[0].t - 0.25, t1 = span[span.length - 1].t + 0.25; if (t0 < 1) t0 = 0; if (L - t1 < 1) t1 = L; out.push({ t0, t1, f, e }); } };
          st.forEach((s2, k) => { if (!s2.r) return; if (q0 >= 0 && k - lastG > 4) { flush(); q0 = -1; } if (q0 < 0) q0 = k; lastG = k; }); flush();
          for (let k = out.length - 1; k > 0; k--) { const a = out[k - 1], b = out[k]; if (b.t0 - a.t1 <= 3 && Math.abs(a.e - b.e) <= 0.75 && Math.abs(a.f - b.f) <= 0.5) { a.t1 = b.t1; a.e = Math.max(a.e, b.e); out.splice(k, 1); } }
          edges.push({ A, B, d, n, L, runs: out });
        }
        for (let q = 0; q < ns; q++) { const e1 = edges[q], e2 = edges[(q + 1) % ns]; if (!e1 || !e2 || !e1.runs.length || !e2.runs.length) continue; const r1 = e1.runs[e1.runs.length - 1], r2 = e2.runs[0]; if (e1.L - r1.t1 <= 2 && r2.t0 <= 2) { r1.t1 = e1.L; r2.t0 = 0; } }
        const runPolys = [];
        for (const ed of edges) if (ed) for (const ru of ed.runs) {
          const p0 = [ed.A[0] + ed.d[0] * ru.t0, ed.A[1] + ed.d[1] * ru.t0], p1 = [ed.A[0] + ed.d[0] * ru.t1, ed.A[1] + ed.d[1] * ru.t1], N2 = ed.n;
          ru.quad = [[p0[0] + N2[0] * ru.f, p0[1] + N2[1] * ru.f], [p1[0] + N2[0] * ru.f, p1[1] + N2[1] * ru.f], [p1[0] + N2[0] * ru.e, p1[1] + N2[1] * ru.e], [p0[0] + N2[0] * ru.e, p0[1] + N2[1] * ru.e]];
          ru.ed = ed; vRuns.push(ru); runPolys.push(ru.quad);
        }
        for (let q = 0; q < ns; q++) {                        // corner pieces at street corners
          const e1 = edges[q], e2 = edges[(q + 1) % ns]; if (!e1 || !e2) continue; const r1 = e1.runs[e1.runs.length - 1], r2 = e2.runs[0]; if (!r1 || !r2 || !r1.quad || !r2.quad || r1.t1 < e1.L - 1e-6 || r2.t0 > 1e-6) continue;
          const X = (P1, d1, P2, d2) => { const den = d1[0] * d2[1] - d1[1] * d2[0]; if (Math.abs(den) < 0.1) return null; const t = ((P2[0] - P1[0]) * d2[1] - (P2[1] - P1[1]) * d2[0]) / den; return [P1[0] + d1[0] * t, P1[1] + d1[1] * t]; };
          const Oc = X(r1.quad[2], e1.d, r2.quad[3], e2.d), Fc = X(r1.quad[1], e1.d, r2.quad[0], e2.d); if (!Oc || !Fc) continue;
          if ((Oc[0] - Fc[0]) * e1.n[0] + (Oc[1] - Fc[1]) * e1.n[1] <= 0 || (Oc[0] - Fc[0]) * e2.n[0] + (Oc[1] - Fc[1]) * e2.n[1] <= 0 || Math.hypot(Oc[0] - Fc[0], Oc[1] - Fc[1]) > 9) continue;
          vRuns.push({ corner: true, a: r1, b: r2 });
        }
      }
    } else
    for (const [, list] of ringsV) for (const r of list) {
      if (r.area <= 0) continue; const m0 = r.pts.length / 2; if (m0 < 3) continue;
      // stations every 0.5 m around the outline (metres); direction smoothed over +-3 m so shop-to-shop jogs don't swing it
      const ST = [];
      for (let q = 0; q < m0; q++) { const ax = r.pts[2 * q] * cell, ay = r.pts[2 * q + 1] * cell, e2 = (q + 1) % m0, bx = r.pts[2 * e2] * cell, by = r.pts[2 * e2 + 1] * cell, L = Math.hypot(bx - ax, by - ay); if (L < 1e-6) continue;
        const ts = L < 0.5 ? [L / 2] : Array.from({ length: Math.round(L / 0.5) }, (_, k) => (k + 0.5) * L / Math.round(L / 0.5)); for (const t of ts) ST.push({ p: [ax + (bx - ax) * t / L, ay + (by - ay) * t / L], d: [(bx - ax) / L, (by - ay) / L], w: L / ts.length }); }
      const ns = ST.length; if (ns < 6) continue;
      for (let q = 0; q < ns; q++) { let sx = 0, sy = 0; for (let k = -6; k <= 6; k++) { const o = ST[(q + k + ns) % ns]; sx += o.d[0] * o.w; sy += o.d[1] * o.w; } const l = Math.hypot(sx, sy) || 1; const st = ST[q]; st.sd = [sx / l, sy / l];
        let nx = -st.sd[1], ny = st.sd[0]; const cx = st.p[0] / cell, cy = st.p[1] / cell; if (at(vmask, cx + nx * 0.8, cy + ny * 0.8, 0) && !at(vmask, cx - nx * 0.8, cy - ny * 0.8, 0)) { nx = -nx; ny = -ny; } st.n = [nx, ny]; st.r = profile(cx, cy, nx, ny); if (!st.r) { const r2 = profile(cx, cy, -nx, -ny); if (r2) { st.r = r2; st.n = [-nx, -ny]; } } if (P.debugSt2 && Math.hypot(st.p[0] - P.debugSt2[0], st.p[1] - P.debugSt2[1]) < 6) { const hh = [], tt = [], mm = []; for (let k = -NS; k <= NS; k += 1) { hh.push(+at(E, cx + nx * k * step, cy + ny * k * step, -1).toFixed(1)); tt.push(titles ? (at(tid, cx + nx * k * step, cy + ny * k * step, 0) ? 1 : 0) : '-'); mm.push(at(mask, cx + nx * k * step, cy + ny * k * step, 0)); } (report._st2 ||= []).push({ p: st.p.map(v => +v.toFixed(1)), n: [+nx.toFixed(2), +ny.toFixed(2)], r: st.r, hh: hh.join(' '), tid: tt.join(''), mask: mm.join('') }); } }
      // runs: consecutive good stations, gaps up to 2 m bridged, split where the outline turns by more than 25 degrees
      let s0 = ST.findIndex(st => !st.r); if (s0 < 0) s0 = 0;
      const order = Array.from({ length: ns }, (_, k) => (s0 + k) % ns), raw = []; let cur = null, miss = 0;
      for (const q of order) { const st = ST[q];
        if (st.r) { if (cur && (miss > 4 || cur.last.sd[0] * st.sd[0] + cur.last.sd[1] * st.sd[1] < Math.cos(25 * Math.PI / 180))) { raw.push(cur); cur = null; } if (!cur) cur = { sts: [], last: st }; cur.sts.push(...cur.pend || [], st); cur.pend = []; cur.last = st; miss = 0; }
        else if (cur) { miss++; (cur.pend ||= []).push(st); } }
      if (cur) raw.push(cur);
      const fitRun = (sts, outRuns) => {
        const good = sts.filter(st => st.r), span = sts.length * 0.5; if (span < (titles ? 2.5 : 3) || good.length < 0.6 * sts.length) return;
        // facade points: the LiDAR step, or the supplied outline where it sits within 1 m of the step
        const fp = (st) => { const s2 = st.r.fo != null && Math.abs(st.r.fo - st.r.f) <= 1 ? st.r.fo : st.r.f; return [st.p[0] + st.n[0] * s2, st.p[1] + st.n[1] * s2]; };
        const FP = good.map(fp); let mx = 0, my = 0; for (const q of FP) { mx += q[0]; my += q[1]; } mx /= FP.length; my /= FP.length;
        let sxx = 0, sxy = 0, syy = 0; for (const q of FP) { const u = q[0] - mx, v = q[1] - my; sxx += u * u; sxy += u * v; syy += v * v; }
        const th = 0.5 * Math.atan2(2 * sxy, sxx - syy); let d = [Math.cos(th), Math.sin(th)]; let sdx = 0, sdy = 0; for (const st of sts) { sdx += st.sd[0]; sdy += st.sd[1]; } if (d[0] * sdx + d[1] * sdy < 0) d = [-d[0], -d[1]];
        let n = [-d[1], d[0]]; let snx = 0, sny = 0; for (const st of sts) { snx += st.n[0]; sny += st.n[1]; } if (n[0] * snx + n[1] * sny < 0) n = [-n[0], -n[1]];
        // a bent facade (a point more than 1 m off the fitted line) is split at its furthest point
        let far = -1, fd = 1.0; FP.forEach((q, k) => { const dv = Math.abs((q[0] - mx) * n[0] + (q[1] - my) * n[1]); if (dv > fd) { fd = dv; far = sts.indexOf(good[k]); } });
        if (far > 0 && far < sts.length - 1) { fitRun(sts.slice(0, far), outRuns); fitRun(sts.slice(far), outRuns); return; }
        // the fitted facade must run parallel to the outline it came from: within 1.25 m and 20 degrees, else split (or trim an end)
        { const res = sts.map(st => (st.p[0] - mx) * n[0] + (st.p[1] - my) * n[1]), rm = med(res); let fr = -1, fdv = 1.25; res.forEach((v, k) => { if (Math.abs(v - rm) > fdv) { fdv = Math.abs(v - rm); fr = k; } });
          if (fr > 0 && fr < sts.length - 1) { fitRun(sts.slice(0, fr), outRuns); fitRun(sts.slice(fr), outRuns); return; }
          if (fr === 0) { fitRun(sts.slice(1), outRuns); return; } if (fr === sts.length - 1) { fitRun(sts.slice(0, -1), outRuns); return; }
          const sl = Math.hypot(sdx, sdy) || 1; if ((d[0] * sdx + d[1] * sdy) / sl < Math.cos(20 * Math.PI / 180)) { const h = sts.length >> 1; fitRun(sts.slice(0, h), outRuns); fitRun(sts.slice(h), outRuns); return; } }
        const off = (st, s) => (st.p[0] + st.n[0] * s - mx) * n[0] + (st.p[1] + st.n[1] * s - my) * n[1];
        let fac = med(good.map(st => off(st, st.r.f))); const fo = good.filter(st => st.r.fo != null); if (fo.length >= 0.5 * good.length) { const f2 = med(fo.map(st => off(st, st.r.fo))); if (Math.abs(f2 - fac) <= 1.0) fac = f2; }
        const depth = Math.min(maxNT, Math.max(P.verandahMinDepth, Math.round((med(good.map(st => off(st, st.r.e))) - fac) * 4) / 4));
        const ts = sts.map(st => (st.p[0] - mx) * d[0] + (st.p[1] - my) * d[1]); const c = [mx + n[0] * fac, my + n[1] * fac];
        if (P.debugSt && Math.hypot(mx - P.debugSt[0], my - P.debugSt[1]) < 25) (report._st ||= []).push({ mx: +mx.toFixed(1), my: +my.toFixed(1), d: d.map(v => +v.toFixed(2)), n: n.map(v => +v.toFixed(2)), fac: +fac.toFixed(2), depth, ng: good.length, ns: sts.length, f: good.map(st => +off(st, st.r.f).toFixed(1)).join(' '), fo: fo.map(st => +off(st, st.r.fo).toFixed(1)).join(' '), e: good.map(st => +off(st, st.r.e).toFixed(1)).join(' '), dev: sts.map(st => +((st.p[0] - mx) * n[0] + (st.p[1] - my) * n[1]).toFixed(1)).join(' ') });
        outRuns.push({ c, d, n, depth, t0: Math.min(...ts) - 0.25, t1: Math.max(...ts) + 0.25, i0: sts[0], i1: sts[sts.length - 1] });
      };
      const runs = []; for (const rr of raw) fitRun(rr.sts, runs);
      const idx = new Map(ST.map((st, k) => [st, k])), pos = (st) => (idx.get(st) - s0 + ns) % ns;
      runs.sort((a, b) => pos(a.i0) - pos(b.i0));
      const P0 = (ru, t) => [ru.c[0] + ru.d[0] * t, ru.c[1] + ru.d[1] * t];
      // neighbouring runs less than 3 m apart along the outline meet: at the facade corner where the outline turns, or halfway along otherwise
      const corners2 = [];
      for (let q = 0; q < runs.length; q++) {
        const a = runs[q], b = runs[(q + 1) % runs.length]; if (a === b) continue; let gap = (pos(b.i0) - pos(a.i1) + ns) % ns; if (gap * 0.5 > 3) continue;
        const cosA = a.d[0] * b.d[0] + a.d[1] * b.d[1];
        if (cosA > Math.cos(6 * Math.PI / 180)) { const pa = P0(a, a.t1), pb = P0(b, b.t0), mid = [(pa[0] + pb[0]) / 2, (pa[1] + pb[1]) / 2]; a.t1 = (mid[0] - a.c[0]) * a.d[0] + (mid[1] - a.c[1]) * a.d[1]; b.t0 = (mid[0] - b.c[0]) * b.d[0] + (mid[1] - b.c[1]) * b.d[1]; continue; }
        const Fc = X2(a.c, a.d, b.c, b.d); if (!Fc) continue; const ta = (Fc[0] - a.c[0]) * a.d[0] + (Fc[1] - a.c[1]) * a.d[1], tb = (Fc[0] - b.c[0]) * b.d[0] + (Fc[1] - b.c[1]) * b.d[1];
        if (Math.abs(ta - a.t1) > 4 || Math.abs(tb - b.t0) > 4) continue; a.t1 = ta; b.t0 = tb;
        const Oa = [a.c[0] + a.n[0] * a.depth, a.c[1] + a.n[1] * a.depth], Ob = [b.c[0] + b.n[0] * b.depth, b.c[1] + b.n[1] * b.depth], Oc = X2(Oa, a.d, Ob, b.d);
        if (Oc && (Oc[0] - Fc[0]) * a.n[0] + (Oc[1] - Fc[1]) * a.n[1] > 0 && (Oc[0] - Fc[0]) * b.n[0] + (Oc[1] - Fc[1]) * b.n[1] > 0 && Math.hypot(Oc[0] - Fc[0], Oc[1] - Fc[1]) < 8) corners2.push({ a, b, Oc, Fc });
      }
      const runPolys = [];
      for (const ru of runs) { if (ru.t1 - ru.t0 < 1) continue; const Fa = P0(ru, ru.t0), Fb = P0(ru, ru.t1); ru.quad = [Fa, Fb, [Fb[0] + ru.n[0] * ru.depth, Fb[1] + ru.n[1] * ru.depth], [Fa[0] + ru.n[0] * ru.depth, Fa[1] + ru.n[1] * ru.depth]]; vRuns.push(ru); runPolys.push(ru.quad); }
      for (const cn of corners2) if (cn.a.quad && cn.b.quad) vRuns.push({ corner: true, a: cn.a, b: cn.b });
    }
    // ---- link runs along a frontage, then corner pieces, then the cells they cover
    const runsN = vRuns.filter(r => !r.corner);
    for (const ru of runsN) { const q = ru.quad, dep = Math.hypot(q[3][0] - q[0][0], q[3][1] - q[0][1]) || 1; ru.nn = [(q[3][0] - q[0][0]) / dep, (q[3][1] - q[0][1]) / dep]; ru.dd = [-ru.nn[1], ru.nn[0]]; ru.dep = dep;
      let Fa = [...q[0]], Fb = [...q[1]]; if ((Fb[0] - Fa[0]) * ru.dd[0] + (Fb[1] - Fa[1]) * ru.dd[1] < 0) [Fa, Fb] = [Fb, Fa]; ru.Fa = Fa; ru.Fb = Fb; ru.chain = ru; }
    const root = (r) => { while (r.chain !== r) r = r.chain; return r; };
    const projA = (P, r) => (P[0] - r.Fa[0]) * r.dd[0] + (P[1] - r.Fa[1]) * r.dd[1], latA = (P, r) => (P[0] - r.Fa[0]) * r.nn[0] + (P[1] - r.Fa[1]) * r.nn[1];
    let links = 0;
    // b continues a when it faces the same way (within 10 degrees), its facade starts within 3.5 m of a's end, and the two
    // facade lines are within 0.75 m of each other. Linked runs meet halfway across the gap, so the canopy is continuous.
    for (const a of runsN) {
      let best = null, bd = 3.5;
      for (const b of runsN) { if (b === a || a.nn[0] * b.nn[0] + a.nn[1] * b.nn[1] < 0.985) continue; const gap = Math.hypot(b.Fa[0] - a.Fb[0], b.Fa[1] - a.Fb[1]); if (gap > bd) continue; if (Math.abs(latA(b.Fa, a)) > 0.75 || projA(b.Fa, a) < projA(a.Fb, a) - 1.0) continue; best = b; bd = gap; }
      if (!best) continue; const b = best, M = [(a.Fb[0] + b.Fa[0]) / 2, (a.Fb[1] + b.Fa[1]) / 2], pa = projA(M, a), pb = projA(M, b);
      a.Fb = [a.Fa[0] + a.dd[0] * pa, a.Fa[1] + a.dd[1] * pa]; b.Fa = [b.Fa[0] + b.dd[0] * pb, b.Fa[1] + b.dd[1] * pb];
      a.next = b; b.prev = a; const ra = root(a), rb = root(b); if (ra !== rb) rb.chain = ra; links++;
    }
    // one depth along a linked frontage, unless a shop's canopy is clearly deeper or shallower (more than 0.75 m)
    const chains = new Map(); for (const r of runsN) { const k = root(r); if (!chains.has(k)) chains.set(k, []); chains.get(k).push(r); }
    for (const [, list] of chains) { if (list.length < 2) continue; const ds = list.map(r => r.dep).sort((u, w) => u - w), md = ds[ds.length >> 1]; for (const r of list) if (Math.abs(r.dep - md) <= 0.75) r.dep = md; }
    for (const ru of runsN) ru.quad = [ru.Fa, ru.Fb, [ru.Fb[0] + ru.nn[0] * ru.dep, ru.Fb[1] + ru.nn[1] * ru.dep], [ru.Fa[0] + ru.nn[0] * ru.dep, ru.Fa[1] + ru.nn[1] * ru.dep]];
    report.verandah_links = links;
    { const X = (P1, d1, P2, d2) => { const den = d1[0] * d2[1] - d1[1] * d2[0]; if (Math.abs(den) < 0.1) return null; const t = ((P2[0] - P1[0]) * d2[1] - (P2[1] - P1[1]) * d2[0]) / den; return [P1[0] + d1[0] * t, P1[1] + d1[1] * t]; };
      for (let q = vRuns.length - 1; q >= 0; q--) { const cn = vRuns[q]; if (!cn.corner) continue; const a = cn.a, b = cn.b; let ok = a.quad && b.quad && a.dd && b.dd;
        const Fc = ok && X(a.Fa, a.dd, b.Fa, b.dd), Oc = ok && X(a.quad[3], a.dd, b.quad[3], b.dd); ok = ok && Fc && Oc && Math.hypot(Oc[0] - Fc[0], Oc[1] - Fc[1]) < 9 && (Oc[0] - Fc[0]) * a.nn[0] + (Oc[1] - Fc[1]) * a.nn[1] > 0 && (Oc[0] - Fc[0]) * b.nn[0] + (Oc[1] - Fc[1]) * b.nn[1] > 0;
        if (!ok) { vRuns.splice(q, 1); continue; }
        const near = (r) => { const o = [r.quad[2], r.quad[3]]; return Math.hypot(o[0][0] - Oc[0], o[0][1] - Oc[1]) < Math.hypot(o[1][0] - Oc[0], o[1][1] - Oc[1]) ? o[0] : o[1]; };
        cn.poly = [Fc, near(a), Oc, near(b)]; cn.of = a; }
      vCorners = vRuns.filter(r => r.corner).length; }
    if (vRuns.length) { const ras = rasterise(vRuns.map(ru => ({ rings: [Float64Array.from((ru.corner ? ru.poly : ru.quad).flat())] })), W, H, cell); for (let c = 0; c < N; c++) if (ras[c]) ovh[c] = 1; }
    // heights: canopies are LEVEL unless their own returns show a clear fall across the depth (0.3 m or more, falling to
    // the gutter or back to the building). Returns within 0.4 m of the facade, and returns more than 0.4 m above or 0.6 m
    // below the run's median (signs, parapets, facade hits, things underneath) are left out. Canopies never slope along the street.
    if (vRuns.length) {
      const rid = rasterise(vRuns.map(ru => ({ rings: [Float64Array.from((ru.corner ? ru.poly : ru.quad).flat())] })), W, H, cell), acc = vRuns.map(() => []);
      for (let k = 0; k < n; k++) { const c = cellOf[k]; if (c < 0 || !rid[c]) continue; const cl = cls[k]; if (cl !== 6 && cl !== 3 && cl !== 4 && cl !== 5) continue; const h = z[k] - dem[c]; if (h >= 2.0 && h <= 7.5) acc[rid[c] - 1].push(x[k], y[k], z[k]); }
      let sloped = 0; const med = (arr) => { const v = arr.slice().sort((u, w) => u - w); return v[v.length >> 1]; };
      vRuns.forEach((ru, qi) => {
        if (ru.corner) return; const s = acc[qi], zs = []; for (let q = 2; q < s.length; q += 3) zs.push(s[q]);
        const mx = (ru.Fa[0] + ru.Fb[0]) / 2 + ru.nn[0] * ru.dep / 2, my = (ru.Fa[1] + ru.Fb[1]) / 2 + ru.nn[1] * ru.dep / 2;
        const zmed = zs.length ? med(zs) : bilinear(dem, W, H, mx, my, cell) + 3, kept = [];
        for (let q = 0; q < s.length; q += 3) { const sd = (s[q] - ru.Fa[0]) * ru.nn[0] + (s[q + 1] - ru.Fa[1]) * ru.nn[1], zz = s[q + 2]; if (sd < 0.4 || sd > ru.dep || zz > zmed + 0.4 || zz < zmed - 0.6) continue; kept.push(sd, zz); }
        const kz = []; for (let q = 1; q < kept.length; q += 2) kz.push(kept[q]); const level = kz.length ? med(kz) : zmed; let g = 0, c0 = level;
        if (kept.length >= 40) { let m = 0, ss = 0, sz = 0, sss = 0, ssz = 0, lo = 1e9, hi = -1e9; for (let q = 0; q < kept.length; q += 2) { const sd = kept[q], zz = kept[q + 1]; m++; ss += sd; sz += zz; sss += sd * sd; ssz += sd * zz; lo = Math.min(lo, sd); hi = Math.max(hi, sd); }
          const den = m * sss - ss * ss; if (den > 1e-6 && hi - lo >= 0.5 * (ru.dep - 0.4)) { const g1 = (m * ssz - ss * sz) / den, c1 = (sz - g1 * ss) / m; if (Math.abs(g1) * (ru.dep - 0.4) >= 0.3) { g = Math.max(-0.5, Math.min(0.5, g1)); c0 = c1; sloped++; } } }
        ru.plane = { a: g * ru.nn[0], b: g * ru.nn[1], c: c0, cx: ru.Fa[0], cy: ru.Fa[1] }; ru.level = g ? null : level;
      });
      // along a linked frontage, neighbouring level canopies within 0.25 m of each other share one height (steps stay where they are real)
      for (const [, list] of chains) { let first = list.find(r => !r.prev) || list[0]; const seq = []; for (let r = first, guard = 0; r && guard < 500; r = r.next, guard++) seq.push(r);
        let grp = []; const close = () => { if (grp.length > 1) { const h = med(grp.map(r => r.level)); for (const r of grp) { r.level = h; r.plane.c = h; } } grp = []; };
        for (const r of seq) { if (r.level == null) { close(); continue; } if (grp.length && Math.abs(r.level - med(grp.map(o => o.level))) > 0.25) close(); grp.push(r); } close(); }
      for (const ru of vRuns) if (ru.corner) ru.plane = ru.of.plane;
      report.verandah_planes_sloped = sloped;
    }
    // the building stops at the facade: rectangle cells leave the building mask, and the facade ends are pinned as corners
    let a2 = 0; for (let c = 0; c < N; c++) if (ovh[c]) { a2++; mask[c] = 0; }
    // canopy remnants just outside a rectangle (within 1 m, at the slab's height) leave the building too
    if (vRuns.length) { const vt = new Float32Array(N), rid2 = rasterise(vRuns.map(ru => ({ rings: [Float64Array.from((ru.corner ? ru.poly : ru.quad).flat())] })), W, H, cell);
      for (let c = 0; c < N; c++) if (rid2[c]) { const ru = vRuns[rid2[c] - 1], pl = ru.plane; if (pl) { const i = (c / W) | 0, X = (c - i * W + 0.5) * cell, Y = (i + 0.5) * cell; vt[c] = pl.a * (X - pl.cx) + pl.b * (Y - pl.cy) + pl.c; } }
      const has = new Uint8Array(N); for (let c = 0; c < N; c++) has[c] = vt[c] ? 1 : 0; const vtf = nearestFill(vt, has, W, H), near2 = dilate(dilate(has, W, H), W, H); let rem = 0;
      for (let c = 0; c < N; c++) if (mask[c] && near2[c] && !has[c] && Math.abs(roofRaw[c] - vtf[c]) < 0.6 && (!baseMask || !baseMask[c])) { mask[c] = 0; rem++; } report.verandah_remnant_m2 = Math.round(rem * cell * cell); }
    const cs = corners ? Array.from(corners) : []; for (const ru of vRuns) if (!ru.corner) cs.push(ru.quad[0][0] / cell, ru.quad[0][1] / cell, ru.quad[1][0] / cell, ru.quad[1][1] / cell); corners = cs;
    // low LiDAR cover over the road reserve that is not a verandah (and so would draw as a low building) is dropped
    // Without outlines, keep a 1 m margin of titled land so facades on a slightly misaligned cadastre are not cut.
    if (titles) { let near = null; if (!baseMask) { near = new Uint8Array(N); for (let c = 0; c < N; c++) near[c] = tid[c] ? 1 : 0; near = dilate(dilate(near, W, H), W, H); }
      let drop = 0; for (let c = 0; c < N; c++) if (mask[c] && !(baseMask ? baseMask[c] : near[c]) && !tid[c] && roofRaw[c] - dem[c] < 6) { mask[c] = 0; drop++; } report.low_cover_over_road_dropped_m2 = Math.round(drop * cell * cell); }
    // Fragments of building left along a verandah's outer edge (gutters, fascias, signs: often one cell each) would stand as
    // thin roof-high fins, so pieces under 2 m² are dropped. No real building is that small.
    { const { lab: fl, n: fn } = label(mask, W, H, false), sz = new Int32Array(fn + 1); for (let c = 0; c < N; c++) if (fl[c]) sz[fl[c]]++; const minC = Math.ceil(2 / (cell * cell)); let dropF = 0;
      for (let c = 0; c < N; c++) if (fl[c] && sz[fl[c]] < minC && (!baseMask || !baseMask[c])) { mask[c] = 0; dropF++; } report.fragments_dropped_m2 = Math.round(dropF * cell * cell * 10) / 10; }
    roofExt = nearestFill(roofS, mask, W, H);
    report.verandah_m2 = Math.round(a2 * cell * cell); report.verandah_runs = vRuns.filter(r => !r.corner).length; report.verandah_corners = vCorners;
  }

  await progress('Fitting roof planes…');
  const mainMask = new Uint8Array(N); for (let c = 0; c < N; c++) mainMask[c] = mask[c] && !ovh[c] ? 1 : 0;
  let seg;
  if (P.roofMethod === 'points') {
    const bx = [], by = [], bzz = []; for (let k = 0; k < n; k++) { const c = cellOf[k]; if (cls[k] === 6 && c >= 0 && mainMask[c]) { bx.push(x[k]); by.push(y[k]); bzz.push(z[k]); } }
    seg = segmentPlanesPts(mainMask, roofS, W, H, P, Float32Array.from(bx), Float32Array.from(by), Float32Array.from(bzz)); report.roof_fit_rms_m = Math.round(seg.rmsFit * 100) / 100;
  } else seg = segmentPlanes(mainMask, roofS, W, H, P);
  const reg = seg.reg, planes = seg.planes, pred = seg.pred; let facets = seg.count;
  report.roof_facets = facets;
  const keep = keptVertices(reg, W, H, P.arcTol / cell, corners), rings = traceRings(reg, W, H, keep);
  // Straight ridges, valleys and hips: a corner where two roof facets meet moves onto the line where their planes cross,
  // and a corner where three meet moves to the point where all three planes cross. Moves over 1.5 m are refused (those
  // are steps between levels, not ridges). Every ring shares the same moved corner, so facets still meet exactly.
  { const VW = W + 1, moved = new Map(), lim = 1.5 / cell, slab0 = (r) => r > 0 && planes[r].slab;
    const lab = (i, j) => (i < 0 || j < 0 || i >= H || j >= W) ? 0 : reg[i * W + j];
    const seen = new Set();
    for (const [, list] of rings) for (const r of list) for (const v of r.ids) {
      if (seen.has(v)) continue; seen.add(v); const i = (v / VW) | 0, j = v % VW;
      const L4 = [lab(i - 1, j - 1), lab(i - 1, j), lab(i, j - 1), lab(i, j)]; if (L4.some(l => l <= 0 || slab0(l))) continue;
      const L = [...new Set(L4)]; if (L.length < 2 || L.length > 3) continue;
      const P0 = (l) => planes[l], f = (A, B, x2, y2) => pred(P0(A), x2 - 0.5, y2 - 0.5) - pred(P0(B), x2 - 0.5, y2 - 0.5);
      if (L.length === 2) {
        const [A, B] = L, ga = P0(A).a - P0(B).a, gb = P0(A).b - P0(B).b, g2 = ga * ga + gb * gb; if (Math.sqrt(g2) / cell < 0.06) continue;
        const fv = f(A, B, j, i); const nxp = j - fv * ga / g2, nyp = i - fv * gb / g2; if (Math.hypot(nxp - j, nyp - i) <= lim) moved.set(v, [nxp, nyp]);
      } else {
        const [A, B, C] = L, a1 = P0(A).a - P0(B).a, b1 = P0(A).b - P0(B).b, a2 = P0(A).a - P0(C).a, b2 = P0(A).b - P0(C).b, det = a1 * b2 - a2 * b1; if (Math.abs(det) < 1e-4) continue;
        const r1 = -f(A, B, j, i), r2 = -f(A, C, j, i), dx = (r1 * b2 - r2 * b1) / det, dy = (a1 * r2 - a2 * r1) / det; if (Math.hypot(dx, dy) <= lim) moved.set(v, [j + dx, i + dy]);
      }
    }
    for (const [, list] of rings) for (const r of list) r.ids.forEach((v, q) => { const m = moved.get(v); if (m) { r.pts[2 * q] = m[0]; r.pts[2 * q + 1] = m[1]; } });
    report.ridge_corners_aligned = moved.size;
    // Outer walls onto the outline: the building area is the outline drawn on a 0.5 m grid, so on a street at an angle to
    // the grid its edge is a staircase, and steps of 1 m or more survive simplification as short walls (fins). Corners on
    // a building's outer edge within 1 m of an outline line are moved onto that line (or onto the outline's corner).
    if (outlines) { const segs = [], B = 20, grid = new Map(), tol = 1.0 / cell, key = (gx, gy) => gx * 100003 + gy;
      for (const p of outlines) for (const rg of p.rings) for (let k = 0; k + 3 < rg.length + 2; k += 2) { const n2 = rg.length; const x0 = rg[k] / cell, y0 = rg[k + 1] / cell, x1 = rg[(k + 2) % n2] / cell, y1 = rg[(k + 3) % n2] / cell; if (Math.hypot(x1 - x0, y1 - y0) < 1e-6) continue; const id = segs.length; segs.push([x0, y0, x1, y1]);
        for (let gx = Math.floor((Math.min(x0, x1) - tol) / B); gx <= Math.floor((Math.max(x0, x1) + tol) / B); gx++) for (let gy = Math.floor((Math.min(y0, y1) - tol) / B); gy <= Math.floor((Math.max(y0, y1) + tol) / B); gy++) { const kk = key(gx, gy); if (!grid.has(kk)) grid.set(kk, []); grid.get(kk).push(id); } }
      const snap = new Map(), seen2 = new Set();
      for (const [, list] of rings) for (const r of list) for (let q = 0; q < r.ids.length; q++) { const v = r.ids[q]; if (seen2.has(v)) continue; seen2.add(v); const i = (v / VW) | 0, j = v % VW;
        const L4 = [lab(i - 1, j - 1), lab(i - 1, j), lab(i, j - 1), lab(i, j)]; if (!L4.some(l => l <= 0 || slab0(l)) || !L4.some(l => l > 0 && !slab0(l))) continue;
        const px = r.pts[2 * q], py = r.pts[2 * q + 1], cand = grid.get(key(Math.floor(px / B), Math.floor(py / B))); if (!cand) continue; let best = null, bd = tol, bc = null, bcd = tol * 0.75;
        for (const id of cand) { const [x0, y0, x1, y1] = segs[id], dx = x1 - x0, dy = y1 - y0, t = Math.max(0, Math.min(1, ((px - x0) * dx + (py - y0) * dy) / (dx * dx + dy * dy))), qx = x0 + t * dx, qy = y0 + t * dy, dd = Math.hypot(px - qx, py - qy); if (dd < bd) { bd = dd; best = [qx, qy]; }
          for (const [cx2, cy2] of [[x0, y0], [x1, y1]]) { const dc = Math.hypot(px - cx2, py - cy2); if (dc < bcd) { bcd = dc; bc = [cx2, cy2]; } } }
        const to = bc || best; if (to) snap.set(v, to); }
      for (const [, list] of rings) for (const r of list) r.ids.forEach((v, q) => { const m = snap.get(v); if (m) { r.pts[2 * q] = m[0]; r.pts[2 * q + 1] = m[1]; } });
      report.wall_corners_on_outline = snap.size; }
  }
  M.verandah = new MB(); const PM = M.roofs;          // parapets are drawn as part of the roofs layer
  const slab = (r) => r > 0 && !!planes[r].slab, ground = (vx, vy) => bilinear(dem, W, H, vx * cell, vy * cell, cell) - P.embed;
  const zOf = (r, vx, vy) => r > 0 ? pred(planes[r], vx - 0.5, vy - 0.5) : ground(vx, vy);   // vertex (cells) -> height
  // a planar quad (metres, Z up) wound so its normal points along `out`
  const face = (mb, q, out) => { const ids = q.map(p => mb.v(p[0], p[1], p[2])), [a, b, c] = q, ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2], wx = c[0] - a[0], wy = c[1] - a[1], wz = c[2] - a[2];
    const d = (uy * wz - uz * wy) * out[0] + (uz * wx - ux * wz) * out[1] + (ux * wy - uy * wx) * out[2]; if (d >= 0) { mb.t(ids[0], ids[1], ids[2]); mb.t(ids[0], ids[2], ids[3]); } else { mb.t(ids[0], ids[2], ids[1]); mb.t(ids[0], ids[3], ids[2]); } };
  // ---- verandah slabs, straight from the rectangles
  for (const ru of vRuns) {
    const poly = ru.corner ? ru.poly : ru.quad, pl = ru.plane; if (!pl) continue;
    const zt = (p) => pl.a * (p[0] - pl.cx) + pl.b * (p[1] - pl.cy) + pl.c, T = poly.map(p => [p[0], p[1], zt(p)]), Bm = T.map(p => [p[0], p[1], p[2] - P.slabThickness]);
    face(M.verandah, T, [0, 0, 1]); face(M.verandah, Bm, [0, 0, -1]);
    const cx = poly.reduce((s, p) => s + p[0], 0) / 4, cy = poly.reduce((s, p) => s + p[1], 0) / 4;
    const sides = ru.corner ? [1, 2] : [1, 2, 3];               // quad side 0 is the facade; a corner piece [Fc, a, Oc, b] shows its two fronts
    for (const i of sides) { const j = (i + 1) % 4; face(M.verandah, [T[i], T[j], Bm[j], Bm[i]], [(T[i][0] + T[j][0]) / 2 - cx, (T[i][1] + T[j][1]) / 2 - cy, 0]); }
  }
  // ---- parapets
  // Stations every 1 m along each outer wall (and each wall between two roofs). At each station the highest return in a
  // window 1 m along the wall and from 0.5 m outside to 1 m inside it is compared with the roof plane there. A parapet
  // return stands 0.3-3 m clear of the roof. A run of at least 3 stations with returns at half of them or more is a
  // parapet; its top is LEVEL (median of its returns), and the run is split into level pieces wherever the top steps by
  // more than 0.35 m. At typical town-centre densities (about 5 points/m2) a 200 mm parapet catches only about one return
  // per metre, which is why the test is per run, not per cell.
  const PI = new Map(); let parapetLen = 0, partyLen = 0, rakedN = 0, pitchedSkipped = 0;
  const ringList = []; for (const [A, list] of rings) list.forEach((r, ri) => ringList.push([A, ri, r]));
  const inward = (A, x0, y0, x1, y1, len) => { let nx = -(y1 - y0) / len, ny = (x1 - x0) / len; const mx = (x0 + x1) / 2, my = (y0 + y1) / 2, j = Math.floor(mx + nx * 0.7), i = Math.floor(my + ny * 0.7); if (!(i >= 0 && j >= 0 && i < H && j < W && reg[i * W + j] === A)) { nx = -nx; ny = -ny; } return [nx, ny]; };
  for (const [A, ri, r] of ringList) {
    if (A <= 0 || slab(A)) continue; const m = r.right.length, seq = [];
    for (let s = 0; s < m; s++) {
      const B = r.right[s], type = B === 0 ? 0 : (B > 0 && A < B && !slab(B) ? B : -1); if (type < 0) { seq.push(null); continue; }
      const e = (s + 1) % m, x0 = r.pts[2 * s], y0 = r.pts[2 * s + 1], x1 = r.pts[2 * e], y1 = r.pts[2 * e + 1], len = Math.hypot(x1 - x0, y1 - y0); if (len < 1e-6) continue;
      const [nx, ny] = inward(A, x0, y0, x1, y1, len), ux = (x1 - x0) / len, uy = (y1 - y0) / len, sp = 1 / cell;      // 1 m in cells
      const ts = len < sp ? [len / 2] : Array.from({ length: Math.round(len / sp) }, (_, q) => (q + 0.5) * len / Math.round(len / sp));
      const dIns = type === 0 ? [-1, -0.5, 0, 0.5, 1, 1.5, 2] : [-2, -1.5, -1, -0.5, 0, 0.5, 1, 1.5, 2];
      ts.forEach((t, q) => {
        let best = -1e9, top = null; const px = x0 + ux * t, py = y0 + uy * t;
        for (const al of [-1, -0.5, 0, 0.5, 1]) for (const dIn of dIns) {
          const qx = px + ux * al + nx * dIn, qy = py + uy * al + ny * dIn, cj = Math.floor(qx), ci = Math.floor(qy); if (cj < 0 || ci < 0 || cj >= W || ci >= H) continue;
          const c = ci * W + cj, rr = reg[c]; if (type === 0 ? (rr > 0 && rr !== A && !slab(rr)) : (rr !== A && rr !== type)) continue; if (rimTop[c] < -1e8) continue;
          const ref = type === 0 ? zOf(A, qx, qy) : Math.max(zOf(A, qx, qy), zOf(type, qx, qy)), d = rimTop[c] - ref; if (d > P.parapetMax) continue; if (d > best) { best = d; top = rimTop[c]; }
        }
        const ref = type === 0 ? zOf(A, px + nx * 0.5, py + ny * 0.5) : Math.max(zOf(A, px + nx * 0.5, py + ny * 0.5), zOf(type, px - nx * 0.5, py - ny * 0.5));
        seq.push({ s, type, ta: q === 0 ? 0 : (ts[q - 1] + t) / 2, tb: q === ts.length - 1 ? len : (t + ts[q + 1]) / 2, hit: best >= P.parapetMin, top, ref, clear: best });
      });
    }
    // runs of the same wall type, gaps of up to two stations bridged
    let g0 = 0;
    while (g0 < seq.length) {
      if (!seq[g0]) { g0++; continue; } let g1 = g0; while (g1 + 1 < seq.length && seq[g1 + 1] && seq[g1 + 1].type === seq[g0].type) g1++;
      const G = seq.slice(g0, g1 + 1); g0 = g1 + 1;
      let a = 0;
      while (a < G.length) {
        if (!G[a].hit) { a++; continue; } let b = a, miss = 0; for (let q = a + 1; q < G.length; q++) { if (G[q].hit) { b = q; miss = 0; } else if (++miss > 2) break; }
        const run = G.slice(a, b + 1), hits = run.filter(st => st.hit); a = b + 1;
        if (run.length < 3 || hits.length < 0.5 * run.length) continue;
        // A pitched roof normally ends in an eave, ridge, hip or valley, not a parapet. Where either roof at this wall is
        // steeper than parapetFlatDeg, a parapet needs returns at 70% of stations standing a median 0.6 m clear.
        { const sl = (r) => Math.atan(Math.hypot(planes[r].a, planes[r].b) / cell) * 180 / Math.PI, t0 = run[0].type, steep = sl(A) > P.parapetFlatDeg || (t0 > 0 && sl(t0) > P.parapetFlatDeg);
          if (steep) { const cl = hits.map(h => h.clear).sort((u, w) => u - w); if (hits.length < 0.7 * run.length || cl[cl.length >> 1] < 0.6) { pitchedSkipped += run.reduce((s2, st) => s2 + (st.tb - st.ta), 0) * cell; continue; } } }
        const med = (arr) => { const v = arr.slice().sort((u, w) => u - w); return v[v.length >> 1]; };
        // raked parapets (gable ends, Gothic fronts): parapets are level unless their tops follow a straight rake, or two
        // rakes meeting at an apex, within 0.15 m RMS, steeper than 14 degrees and rising at least 1 m, with returns at 70% of
        // stations standing a median 0.5 m clear of the roof. Then the measured rake is drawn. Gentler changes stay as level steps.
        { let acc2 = 0; for (const st of run) { st.u0 = acc2; acc2 += (st.tb - st.ta) * cell; st.u1 = acc2; st.um = (st.u0 + st.u1) / 2; } }
        const fitL = (arr) => { let m = 0, su = 0, sz = 0, suu = 0, suz = 0; for (const st of arr) { m++; su += st.um; sz += st.top; suu += st.um * st.um; suz += st.um * st.top; } const den = m * suu - su * su; if (den < 1e-9) return null; const k1 = (m * suz - su * sz) / den, b1 = (sz - k1 * su) / m; let e2 = 0; for (const st of arr) e2 += (st.top - k1 * st.um - b1) ** 2; return { k: k1, b: b1, rms: Math.sqrt(e2 / m), span: arr[arr.length - 1].um - arr[0].um }; };
        const rakeOK = (f2) => f2 && f2.rms <= 0.15 && Math.abs(f2.k) >= 0.25 && Math.abs(f2.k) * f2.span >= 1.0;     // steeper than 14 degrees, at least 1 m of rise
        let Hf = null;
        const clearMed = med(hits.map(h => h.clear));
        if (hits.length >= 5 && hits.length >= 0.7 * run.length && clearMed >= 0.5) { const f1 = fitL(hits); if (rakeOK(f1)) Hf = (u) => f1.k * u + f1.b;
          else { let best = null; for (let k2 = 3; k2 <= hits.length - 3; k2++) { const fa = fitL(hits.slice(0, k2)), fb = fitL(hits.slice(k2)); if (rakeOK(fa) && rakeOK(fb) && Math.sign(fa.k) !== Math.sign(fb.k)) { const e3 = fa.rms + fb.rms; if (!best || e3 < best.e) best = { e: e3, fa, fb }; } }
            if (best) { const { fa, fb } = best, peak = fa.k > 0; Hf = (u) => peak ? Math.min(fa.k * u + fa.b, fb.k * u + fb.b) : Math.max(fa.k * u + fa.b, fb.k * u + fb.b); } } }
        if (Hf) {
          const above = run.map(st => Hf(st.um) - st.ref), mAbove = above.reduce((x2, y2) => x2 + y2, 0) / above.length;
          if (mAbove >= 0.15) { rakedN++; if (P.debug) { const st0 = run[0], st1 = run[run.length - 1]; (report._raked ||= []).push({ n: run.length, hits: hits.length, rise: +(Math.max(...hits.map(h => Hf(h.um))) - Math.min(...hits.map(h => Hf(h.um)))).toFixed(2), above: +mAbove.toFixed(2), type: st0.type, tops: hits.map(h => +h.top.toFixed(2)).join(' '), refs: run.map(h => +h.ref.toFixed(2)).join(' ') }); }
            for (const st of run) { const key = `${A}|${ri}|${st.s}`; let L = PI.get(key); if (!L) PI.set(key, L = []); L.push({ ta: st.ta, tb: st.tb, z0: Hf(st.u0), z1: Hf(st.u1), type: st.type }); }
            const lenM = run.reduce((s2, st) => s2 + (st.tb - st.ta), 0) * cell; if (run[0].type === 0) parapetLen += lenM; else partyLen += lenM; continue; }
        }
        // level pieces: a new piece starts where the top moves by more than 0.35 m and stays moved
        const pieces = [[]]; let cur = [];
        for (let q = 0; q < run.length; q++) {
          const st = run[q]; if (st.hit && cur.length >= 2) { const mm = med(cur), nxt = run.slice(q + 1).find(o => o.hit); if (Math.abs(st.top - mm) > 0.35 && (!nxt || Math.sign(nxt.top - mm) === Math.sign(st.top - mm) && Math.abs(nxt.top - mm) > 0.35)) { pieces.push([]); cur = []; } }
          pieces[pieces.length - 1].push(st); if (st.hit) cur.push(st.top);
        }
        for (const pc of pieces) {
          const tops = pc.filter(st => st.hit).map(st => st.top); if (tops.length < 2) continue;
          const refHi = Math.max(...pc.map(st => st.ref)); let level = Math.min(med(tops), refHi + P.parapetCap); if (level < refHi + 0.15) continue;
          for (const st of pc) { const key = `${A}|${ri}|${st.s}`; let L = PI.get(key); if (!L) PI.set(key, L = []); const lastI = L[L.length - 1]; if (lastI && lastI.z0 === level && lastI.z1 === level && Math.abs(lastI.tb - st.ta) < 1e-6) lastI.tb = st.tb; else L.push({ ta: st.ta, tb: st.tb, z0: level, z1: level, type: st.type }); }
          const lenM = pc.reduce((s2, st) => s2 + (st.tb - st.ta), 0) * cell; if (pc[0].type === 0) parapetLen += lenM; else partyLen += lenM;
        }
      }
    }
  }
  // ---- roofs, walls and parapet geometry
  for (const [A, ri, r] of ringList) {
    const isSlab = slab(A), top = M.roofs;
    if (r.area > 0) {
      const outers = rings.get(A).filter(o => o.area > 0), holes = rings.get(A).filter(h => h.area < 0), o = r;
      const hs = outers.length === 1 ? holes : holes.filter(h => pip(o.pts, h.pts[0] + 1e-3, h.pts[1] + 1e-3));
      const flat = [...o.pts], hidx = []; for (const h of hs) { hidx.push(flat.length / 2); flat.push(...h.pts); }
      const tri = earcut(flat, hidx), base = []; for (let k = 0; k < flat.length; k += 2) base.push(top.v(flat[k] * cell, flat[k + 1] * cell, zOf(A, flat[k], flat[k + 1])));
      for (let k = 0; k < tri.length; k += 3) { let a = tri[k], b = tri[k + 1], c = tri[k + 2]; const cr = (flat[2 * b] - flat[2 * a]) * (flat[2 * c + 1] - flat[2 * a + 1]) - (flat[2 * b + 1] - flat[2 * a + 1]) * (flat[2 * c] - flat[2 * a]); if (cr < 0) { const t = b; b = c; c = t; } top.t(base[a], base[b], base[c]); }
    }
    if (isSlab) continue;
    const m = r.right.length;
    for (let s = 0; s < m; s++) {
      const B = r.right[s], e = (s + 1) % m, x0 = r.pts[2 * s], y0 = r.pts[2 * s + 1], x1 = r.pts[2 * e], y1 = r.pts[2 * e + 1], len = Math.hypot(x1 - x0, y1 - y0); if (len < 1e-6) continue;
      const toGround = B === 0 || slab(B), [nx, ny] = inward(A, x0, y0, x1, y1, len), ux = (x1 - x0) / len, uy = (y1 - y0) / len, out = [-nx, -ny, 0];
      const ivs = PI.get(`${A}|${ri}|${s}`) || [], at = (t) => [x0 + ux * t, y0 + uy * t], LvAt = (iv, t) => iv.tb - iv.ta < 1e-9 ? iv.z0 : iv.z0 + (iv.z1 - iv.z0) * (t - iv.ta) / (iv.tb - iv.ta);
      const brk = new Set([0, len]); const stp = 2 / cell; for (let t = stp; t < len; t += stp) brk.add(t); for (const iv of ivs) { brk.add(iv.ta); brk.add(iv.tb); }
      const tl = [...brk].sort((u, w) => u - w);
      for (let q = 0; q + 1 < tl.length; q++) {
        const u = tl[q], w = tl[q + 1]; if (w - u < 1e-6) continue; const [ax, ay] = at(u), [bx, by] = at(w);
        const ta = zOf(A, ax, ay), tb = zOf(A, bx, by), ba = toGround ? ground(ax, ay) : zOf(B, ax, ay), bb = toGround ? ground(bx, by) : zOf(B, bx, by);
        if (ta + tb > ba + bb + (toGround ? 0.04 : 0.24)) face(toGround ? M.walls : M.roofs, [[ax * cell, ay * cell, ta], [ax * cell, ay * cell, Math.min(ba, ta)], [bx * cell, by * cell, Math.min(bb, tb)], [bx * cell, by * cell, tb]], out);
        const iv = toGround ? ivs.find(v => (u + w) / 2 >= v.ta && (u + w) / 2 <= v.tb) : null;
        if (iv) { const La = LvAt(iv, u), Lb = LvAt(iv, w); if (La > ta || Lb > tb) face(PM, [[ax * cell, ay * cell, Math.max(La, ta)], [ax * cell, ay * cell, Math.min(ta, La)], [bx * cell, by * cell, Math.min(tb, Lb)], [bx * cell, by * cell, Math.max(Lb, tb)]], out); }
      }
      for (const iv of ivs) {
        const [ax, ay] = at(iv.ta), [bx, by] = at(iv.tb), La = iv.z0, Lb = iv.z1, X = (p) => [p[0] * cell, p[1] * cell];
        if (P.debug) (report._par ||= []).push([ax * cell, ay * cell, bx * cell, by * cell, +(La - zOf(A, ax + nx * 0.5, ay + ny * 0.5)).toFixed(2), iv.type ? 1 : 0, +(Math.atan(Math.hypot(planes[A].a, planes[A].b) / cell) * 180 / Math.PI).toFixed(0)]);
        if (iv.type === 0) {                                  // outer parapet: cap and inner face, ends closed
          const th = P.parapetThickness / cell, o0 = [ax, ay], o1 = [bx, by], i0 = [ax + nx * th, ay + ny * th], i1 = [bx + nx * th, by + ny * th];
          const z0 = zOf(A, i0[0], i0[1]) - 0.05, z1 = zOf(A, i1[0], i1[1]) - 0.05;
          face(PM, [[...X(o0), La], [...X(o1), Lb], [...X(i1), Lb], [...X(i0), La]], [0, 0, 1]);
          if (La > z0 || Lb > z1) face(PM, [[...X(i0), La], [...X(i1), Lb], [...X(i1), Math.min(z1, Lb)], [...X(i0), Math.min(z0, La)]], [nx, ny, 0]);
          face(PM, [[...X(o0), La], [...X(i0), La], [...X(i0), Math.min(z0, La)], [...X(o0), Math.min(zOf(A, o0[0], o0[1]), La)]], [-ux, -uy, 0]);
          face(PM, [[...X(o1), Lb], [...X(i1), Lb], [...X(i1), Math.min(z1, Lb)], [...X(o1), Math.min(zOf(A, o1[0], o1[1]), Lb)]], [ux, uy, 0]);
        } else {                                              // wall between two roofs: a free-standing parapet centred on the line
          const B2 = iv.type, h2 = P.parapetThickness / 2 / cell, a0 = [ax + nx * h2, ay + ny * h2], a1 = [bx + nx * h2, by + ny * h2], b0 = [ax - nx * h2, ay - ny * h2], b1 = [bx - nx * h2, by - ny * h2];
          const za0 = Math.min(La, zOf(A, a0[0], a0[1]) - 0.05), za1 = Math.min(Lb, zOf(A, a1[0], a1[1]) - 0.05), zb0 = Math.min(La, zOf(B2, b0[0], b0[1]) - 0.05), zb1 = Math.min(Lb, zOf(B2, b1[0], b1[1]) - 0.05);
          face(PM, [[...X(a0), La], [...X(a1), Lb], [...X(b1), Lb], [...X(b0), La]], [0, 0, 1]);
          face(PM, [[...X(a0), La], [...X(a1), Lb], [...X(a1), za1], [...X(a0), za0]], [nx, ny, 0]);
          face(PM, [[...X(b0), La], [...X(b1), Lb], [...X(b1), zb1], [...X(b0), zb0]], [-nx, -ny, 0]);
          face(PM, [[...X(a0), La], [...X(b0), La], [...X(b0), Math.min(za0, zb0)], [...X(a0), Math.min(za0, zb0)]], [-ux, -uy, 0]);
          face(PM, [[...X(a1), Lb], [...X(b1), Lb], [...X(b1), Math.min(za1, zb1)], [...X(a1), Math.min(za1, zb1)]], [ux, uy, 0]);
        }
      }
    }
  }
  report.parapet_wall_m = Math.round(parapetLen); report.parapet_between_roofs_m = Math.round(partyLen); report.parapet_raked_runs = rakedN; report.parapet_candidates_on_pitched_roofs_dropped_m = Math.round(pitchedSkipped);
  // property boundaries draped on the ground, for display
  let titleLines = null;
  if (titles) { const L = []; for (const p of titles) for (const r of p.rings) for (let n2 = r.length / 2, a = 0; a < n2 - 1; a++) { const xa = r[2 * a], ya = r[2 * a + 1], xb = r[2 * a + 2], yb = r[2 * a + 3], parts = Math.max(1, Math.ceil(Math.hypot(xb - xa, yb - ya) / 2)); for (let q = 0; q < parts; q++) { const p0 = [xa + (xb - xa) * q / parts, ya + (yb - ya) * q / parts], p1 = [xa + (xb - xa) * (q + 1) / parts, ya + (yb - ya) * (q + 1) / parts]; if (p0[0] < 0 || p0[1] < 0 || p0[0] > W * cell || p0[1] > H * cell || p1[0] < 0 || p1[1] < 0 || p1[0] > W * cell || p1[1] > H * cell) continue; L.push(p0[0], bilinear(dem, W, H, p0[0], p0[1], cell) + 0.12, -p0[1], p1[0], bilinear(dem, W, H, p1[0], p1[1], cell) + 0.12, -p1[1]); } } titleLines = new Float32Array(L); }

  await progress('Shaping trees…');
  const vc = P.vegCell, rr = Math.round(vc / cell), Wv = Math.ceil(W / rr) + 1, Hv = Math.ceil(H / rr) + 1, Nv = Wv * Hv;
  const nearB = dilate(dilate(mask, W, H), W, H);
  const chm = new Float32Array(Nv), vlow = new Float32Array(Nv).fill(1e9), vdat = new Uint8Array(Nv), vcell = new Int32Array(n).fill(-1); let droppedRoof = 0;
  for (let k = 0; k < n; k++) {
    const c = cellOf[k], cl = cls[k]; if (c < 0 || (cl !== 3 && cl !== 4 && cl !== 5)) continue; const hg = z[k] - dem[c]; if (hg < P.vegMinH) continue;
    if (nearB[c] && !treeCell[c] && z[k] < roofExt[c] + P.parapetMax) { droppedRoof++; continue; }
    const v = ((y[k] / vc) | 0) * Wv + ((x[k] / vc) | 0); vcell[k] = v; vdat[v] = 1; if (hg > chm[v]) chm[v] = hg; if (hg < vlow[v]) vlow[v] = hg;
  }
  report.veg_points_dropped_at_buildings = droppedRoof;
  for (let c = 0; c < Nv; c++) if (vdat[c] && chm[c] <= P.lowVegDropH) { vdat[c] = 0; chm[c] = 0; }      // low cells: vans, hedges
  let vmask = removeSmall(closing(vdat, Wv, Hv, 1), Wv, Hv, Math.max(2, Math.round(P.vegMinArea / (vc * vc))), true);
  let ch = nearestFill(chm, vdat, Wv, Hv); for (let c = 0; c < Nv; c++) if (!vmask[c]) ch[c] = 0;
  { const mx = new Float32Array(Nv), mn = new Float32Array(Nv);   // grey closing 3x3 plugs pin-holes
    for (let i = 0; i < Hv; i++) for (let j = 0; j < Wv; j++) { let m = -1e9; for (let a = Math.max(0, i - 1); a <= Math.min(Hv - 1, i + 1); a++) for (let b = Math.max(0, j - 1); b <= Math.min(Wv - 1, j + 1); b++) m = Math.max(m, ch[a * Wv + b]); mx[i * Wv + j] = m; }
    for (let i = 0; i < Hv; i++) for (let j = 0; j < Wv; j++) { let m = 1e9; for (let a = Math.max(0, i - 1); a <= Math.min(Hv - 1, i + 1); a++) for (let b = Math.max(0, j - 1); b <= Math.min(Wv - 1, j + 1); b++) m = Math.min(m, mx[a * Wv + b]); mn[i * Wv + j] = m; } ch = mn; }
  const chs = gauss(ch, Wv, Hv, 1.0); for (let c = 0; c < Nv; c++) chs[c] = vmask[c] ? Math.max(chs[c], P.vegMinH) : 0;
  const g2 = gauss(ch, Wv, Hv, 1.5), md = Math.max(1, Math.floor(P.crownMinDist / vc)), crowns = new Int32Array(Nv), peaks = [];
  for (let i = 0; i < Hv; i++) for (let j = 0; j < Wv; j++) { const k = i * Wv + j; if (!vmask[k] || g2[k] < P.vegMinH) continue; let top = true; for (let a = Math.max(0, i - md); a <= Math.min(Hv - 1, i + md) && top; a++) for (let b = Math.max(0, j - md); b <= Math.min(Wv - 1, j + md); b++) { const q = a * Wv + b; if (q !== k && vmask[q] && (g2[q] > g2[k] || (g2[q] === g2[k] && q < k))) { top = false; break; } } if (top) { peaks.push(k); crowns[k] = peaks.length; } }
  { const order = []; for (let c = 0; c < Nv; c++) if (vmask[c]) order.push(c); order.sort((a, b) => chs[b] - chs[a]);     // crowns grow downhill from each tree top
    for (let pass = 0; pass < 6; pass++) { let ch2 = 0; for (const c of order) { if (crowns[c]) continue; const i = (c / Wv) | 0, j = c - i * Wv; let best = 0, bh = -1; for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) { const yy = i + a, xx = j + b; if (yy < 0 || xx < 0 || yy >= Hv || xx >= Wv) continue; const q = yy * Wv + xx; if (crowns[q] && chs[q] > bh) { bh = chs[q]; best = crowns[q]; } } if (best) { crowns[c] = best; ch2++; } } if (!ch2) break; }
    const rest = new Uint8Array(Nv); for (let c = 0; c < Nv; c++) rest[c] = vmask[c] && !crowns[c] ? 1 : 0; const rl = label(rest, Wv, Hv, true); for (let c = 0; c < Nv; c++) if (rl.lab[c]) crowns[c] = peaks.length + rl.lab[c]; var nl = peaks.length + rl.n; }
  // Decide which vegetation patches are real trees. The supplier's "medium vegetation" class also catches eaves,
  // verandahs and parked cars, so by default a patch must contain high-vegetation returns to be kept.
  { const any = new Uint8Array(Nv); for (let c = 0; c < Nv; c++) any[c] = crowns[c] ? 1 : 0; const bl = label(any, Wv, Hv, true), B = bl.n + 1;
    const bh = new Float32Array(B), nHigh = new Int32Array(B), nAll = new Int32Array(B), nMulti = new Int32Array(B), nearC = new Int32Array(B), onB = new Int32Array(B);
    const far = dilate(dilate(nearB, W, H), W, H);                                   // within about 2 m of a building
    for (let c = 0; c < Nv; c++) { const b = bl.lab[c]; if (!b) continue; if (chs[c] > bh[b]) bh[b] = chs[c]; const i = (c / Wv) | 0, j = c - i * Wv, fc = Math.min(H - 1, Math.round((i + 0.5) * rr)) * W + Math.min(W - 1, Math.round((j + 0.5) * rr)); if (far[fc]) nearC[b]++; if (nearB[fc]) onB[b]++; }
    for (let k = 0; k < n; k++) { const v = vcell[k]; if (v < 0) continue; const b = bl.lab[v]; if (!b) continue; nAll[b]++; if (cls[k] === 5) nHigh[b]++; if (pts.nret && pts.nret[k] > 1) nMulti[b]++; }
    const keepB = new Uint8Array(B); let low = 0, noHigh = 0, loose = 0, roofTop = 0;
    for (let b = 1; b < B; b++) {
      if (bh[b] <= P.lowVegDropH) { low++; continue; }
      if (onB[b] > 0.5 * bl.sizes[b]) { roofTop++; continue; }                         // mostly on a building: roof plant, signage, aerials
      if (P.vegMode === 'all' || nHigh[b] >= 3) { keepB[b] = 1; continue; }
      const area = bl.sizes[b] * vc * vc;
      // Some surveys class most tree returns as medium vegetation. A patch with no high-vegetation returns is still a tree if it
      // is 3 m or taller, covers 6 m2 or more, and at least 30% of its returns are multiple returns (foliage lets the laser
      // through; eaves, cars and verandah edges do not).
      if (P.vegMode === 'trees' && bh[b] >= 3 && area >= 6 && nMulti[b] >= 0.3 * nAll[b]) { keepB[b] = 1; loose++; continue; }
      noHigh++;
    }
    for (let c = 0; c < Nv; c++) if (bl.lab[c] && !keepB[bl.lab[c]]) { crowns[c] = 0; vmask[c] = 0; }
    report.low_vegetation_patches_removed = low; report.patches_without_high_vegetation_removed = noHigh; report.freestanding_small_trees_kept = loose; report.rooftop_patches_removed = roofTop; }
  const cH = new Float32Array(nl + 1); for (let c = 0; c < Nv; c++) if (crowns[c] && chs[c] > cH[crowns[c]]) cH[crowns[c]] = chs[c];
  const lists = Array.from({ length: nl + 1 }, () => null);
  for (let k = 0; k < n; k++) { const v = vcell[k]; if (v < 0) continue; const L = crowns[v]; if (!L) continue; (lists[L] || (lists[L] = [])).push(z[k] - dem[cellOf[k]]); }
  const cb = new Float32Array(nl + 1), isTree = new Uint8Array(nl + 1); let trees = 0, mounds = 0, canopyCells = 0;
  for (let L = 1; L <= nl; L++) { const h = cH[L]; if (!h) continue; isTree[L] = h >= P.treeMinH ? 1 : 0; if (isTree[L]) { trees++; let b = 0.35 * h; const a = lists[L]; if (a && a.length) { a.sort((p, q) => p - q); b = a[Math.floor(0.10 * (a.length - 1))]; } cb[L] = Math.min(Math.max(b, 0.25 * h), 0.6 * h); } else mounds++; }
  for (let c = 0; c < Nv; c++) canopyCells += crowns[c] ? 1 : 0;
  report.trees = trees; report.small_tree_mounds = mounds; report.canopy_m2 = Math.round(canopyCells * vc * vc);
  // Underside of each crown, cell by cell: where the laser got through the canopy, the lowest return marks the
  // bottom of the foliage. Cells with no penetration borrow from their neighbours, or from the tree's overall figure.
  const under = new Float32Array(Nv), uknown = new Uint8Array(Nv), hasU = new Uint8Array(nl + 1);
  for (let c = 0; c < Nv; c++) { const L = crowns[c]; if (L && isTree[L] && vdat[c] && chm[c] - vlow[c] > 1.0) { under[c] = vlow[c]; uknown[c] = 1; hasU[L] = 1; } }
  let ub = nearestFill(under, uknown, Wv, Hv); for (let c = 0; c < Nv; c++) { const L = crowns[c]; if (L && !hasU[L]) ub[c] = cb[L]; }
  ub = gauss(ub, Wv, Hv, 1.0);
  for (let c = 0; c < Nv; c++) { const L = crowns[c]; if (L && isTree[L]) ub[c] = Math.min(Math.max(ub[c], 0.15 * cH[L]), Math.max(chs[c] - 0.5, 0.15 * cH[L])); }
  report.crown_underside_measured_pct = Math.round(100 * uknown.reduce((a, b) => a + b, 0) / Math.max(1, canopyCells));
  { const edge = new Uint8Array(Nv); for (let i = 0; i < Hv; i++) for (let j = 0; j < Wv; j++) { const k = i * Wv + j, L = crowns[k]; if ((j > 0 && crowns[k - 1] !== L) || (j < Wv - 1 && crowns[k + 1] !== L) || (i > 0 && crowns[k - Wv] !== L) || (i < Hv - 1 && crowns[k + Wv] !== L)) edge[k] = 1; }
    const dist = chamfer(edge, Wv, Hv), VW = Wv + 1, vmap = new Map(), acc = [];           // acc: [sumTop, sumDist, count, label, vi, vj]
    const quads = [];
    for (let i = 0; i < Hv; i++) for (let j = 0; j < Wv; j++) { const k = i * Wv + j, L = crowns[k]; if (!L) continue; const q = [L]; for (const [a, b] of [[0, 0], [0, 1], [1, 1], [1, 0]]) { const key = L * (VW * (Hv + 1)) + (i + a) * VW + (j + b); let id = vmap.get(key); if (id === undefined) { id = acc.length; vmap.set(key, id); acc.push([0, 0, 0, L, i + a, j + b, 0]); } const e = acc[id]; e[0] += chs[k]; e[1] += (dist[k] + 0.5) * vc; e[2]++; e[6] += ub[k]; q.push(id); } quads.push(q); }
    const top = new Int32Array(acc.length), bot = new Int32Array(acc.length), C = M.canopy;
    for (let id = 0; id < acc.length; id++) { const [st, sd, cnt, L, vi, vj, su] = acc[id], bnd = cnt < 4, lb = su / cnt, px = vj * vc, py = vi * vc, zg = bilinear(dem, W, H, px, py, cell), tree = isTree[L];
      let th = st / cnt; if (bnd && !tree) th = 0; if (tree) th = Math.max(th, lb + 0.4);
      top[id] = C.v(px, py, zg + th);
      if (tree && !bnd) { const ramp = Math.sqrt(Math.min(1, (sd / cnt) / 1.5)), bl = Math.min(lb, th - 0.5); bot[id] = C.v(px, py, zg + th - (th - bl) * ramp); } else bot[id] = top[id]; }
    for (const q of quads) { C.t(top[q[1]], top[q[2]], top[q[3]]); C.t(top[q[1]], top[q[3]], top[q[4]]); if (isTree[q[0]]) { C.t(bot[q[1]], bot[q[3]], bot[q[2]]); C.t(bot[q[1]], bot[q[4]], bot[q[3]]); } }
    const T = M.trunks;
    peaks.forEach((pk, idx) => { const L = idx + 1; if (!isTree[L] || crowns[pk] !== L) return; const i = (pk / Wv) | 0, j = pk - i * Wv, cx = (j + 0.5) * vc, cy = (i + 0.5) * vc, rad = Math.min(Math.max(0.025 * cH[L], 0.12), 0.6), z0 = bilinear(dem, W, H, cx, cy, cell), ids = [];
      for (let a = 0; a < 8; a++) { const an = a * Math.PI / 4; ids.push(T.v(cx + rad * Math.cos(an), cy + rad * Math.sin(an), z0 + ub[pk] + 0.6), T.v(cx + rad * Math.cos(an), cy + rad * Math.sin(an), z0 - P.embed)); }
      for (let a = 0; a < 8; a++) { const b = (a + 1) % 8; T.t(ids[2 * a], ids[2 * a + 1], ids[2 * b + 1]); T.t(ids[2 * a], ids[2 * b + 1], ids[2 * b]); } }); }

  // Tree returns as points (measured foliage). shade = relative height within the crown, for depth cueing.
  let tn = 0; for (let k = 0; k < n; k++) if (vcell[k] >= 0 && crowns[vcell[k]] && vdat[vcell[k]]) tn++;
  const tpos = new Float32Array(tn * 3), tshade = new Float32Array(tn);
  for (let k = 0, o = 0; k < n; k++) { const v = vcell[k]; if (v < 0) continue; const L = crowns[v]; if (!L || !vdat[v]) continue; tpos[o * 3] = x[k]; tpos[o * 3 + 1] = z[k]; tpos[o * 3 + 2] = -y[k]; tshade[o++] = Math.min(1, Math.max(0, (z[k] - dem[cellOf[k]]) / Math.max(cH[L], 1))); }
  report.tree_points = tn;
  await progress('Finishing…');
  const meshes = {}; report.triangles = {}; for (const k in M) { meshes[k] = M[k].done(); report.triangles[k] = meshes[k].idx.length / 3; }
  let kept = 0; for (let k = 0; k < n; k++) if (cellOf[k] >= 0) kept++;
  const ppos = new Float32Array(kept * 3), pcls = new Uint8Array(kept); for (let k = 0, o = 0; k < n; k++) if (cellOf[k] >= 0) { ppos[o * 3] = x[k]; ppos[o * 3 + 1] = z[k]; ppos[o * 3 + 2] = -y[k]; pcls[o++] = cls[k]; }
  let debug; if (P.debug) { const pz = new Float32Array(N).fill(NaN); for (let c = 0; c < N; c++) if (reg[c] > 0) { const i = (c / W) | 0; pz[c] = pred(planes[reg[c]], c - i * W, i); } debug = { W, H, cell, mask, lmask, reg, dem, rimTop, pz, tid, ovh, roofRaw, vRuns, slabReg: Uint8Array.from(reg, r => r > 0 && planes[r].slab ? 1 : 0) }; }
  // which building each cell belongs to (connected building area), so the viewer can pick and hide one building
  // one id per LINZ (or OSM) outline where there is one; the rest by connected area. Joined shops stay separate buildings.
  const blab = new Int32Array(N); { let nO = 0; if (oidR) { for (let c = 0; c < N; c++) if (mask[c] && oidR[c]) { blab[c] = oidR[c]; if (oidR[c] > nO) nO = oidR[c]; } }
    const rest = new Uint8Array(N); for (let c = 0; c < N; c++) rest[c] = mask[c] && !blab[c] ? 1 : 0; const lr = label(rest, W, H, true).lab; for (let c = 0; c < N; c++) if (lr[c]) blab[c] = nO + lr[c]; }
  return { debug, meshes, report, params: P, extent: [W * cell, H * cell], points: { pos: ppos, cls: pcls }, treePoints: { pos: tpos, shade: tshade }, titleLines, buildings: { lab: blab, W, H, cell } };
}

export function toOBJ(meshes, header = '') {                 // Z-up OBJ text for CAD
  const out = [`# ${header}`, '# local metres, Z up, X east, Y north']; let base = 1;
  for (const name in meshes) { const { pos, idx } = meshes[name]; if (!idx.length) continue; out.push(`o ${name}`, `g ${name}`); for (let k = 0; k < pos.length; k += 3) out.push(`v ${pos[k].toFixed(3)} ${(-pos[k + 2]).toFixed(3)} ${pos[k + 1].toFixed(3)}`); for (let k = 0; k < idx.length; k += 3) out.push(`f ${idx[k] + base} ${idx[k + 1] + base} ${idx[k + 2] + base}`); base += pos.length / 3; }
  return out.join('\n') + '\n';
}
